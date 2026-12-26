"""A copy that takes no time and no space.

On an APFS disk (macOS) a file can be cloned: the clone is a file of its own
that shares the original's blocks until one of the two changes, and changing or
deleting either leaves the other whole. It is not a link.

Only a sure case is cloned. Anywhere else, and wherever anything goes wrong,
nothing is made and the caller copies the bytes as it always did.
"""
import errno
import os
import shutil
import stat
import sys
import time
import uuid

from lib.disk_space import create_new, remove_partial

# A clone's name until it is finished. serve/save_media.py sweeps up what a
# crash left.
TEMP_PREFIX = ".copying-"

# A file written to less than this many seconds ago may still be being written
# (a download, a card being read out), so it is copied: a clone is the file as
# it is at that one moment. Every write sets the modification time to now; the
# change time would count a new name or a tag too. A camera's wrong clock may
# have left a time in the future: that is no write of now either.
SETTLED_SECONDS = 10

# The flags a clone may take along: nodump, tracked, hidden. A file with any
# other is copied: a locked one, a compressed one, one that is only in the cloud.
_PLAIN_FLAGS = 0x1 | 0x40 | 0x8000

_CLONEFILE = []  # [fn or None] once looked up


def _clonefile_fn():
    """macOS clonefile(2) through ctypes, or None where there is none (another
    OS, or a libc without it). Looked up once. Tests patch this to force the
    plain-copy path."""
    if not _CLONEFILE:
        fn = None
        if sys.platform == "darwin":
            try:
                import ctypes
                fn = ctypes.CDLL(None, use_errno=True).clonefile
                fn.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint32]
                fn.restype = ctypes.c_int
            except (OSError, AttributeError):
                fn = None
        _CLONEFILE.append(fn)
    return _CLONEFILE[0]


def try_clone(src: str, dest: str) -> bool:
    """APFS-clone *src* to the new file *dest* (instant, no extra space until
    either side changes; keeps mode and timestamps, like copy2). True when it
    cloned; False where there is no clone (another OS) or it failed (not APFS,
    another volume, ...), having made nothing. Never overwrites: a *dest* that
    exists raises FileExistsError. But it writes through a dangling symlink, so
    *dest* has to be a name nobody else can have made (`_temp_name`)."""
    fn = _clonefile_fn()
    if fn is None:
        return False
    if fn(os.fsencode(src), os.fsencode(dest), 0) == 0:
        return True
    import ctypes
    err = ctypes.get_errno()
    if err == errno.EEXIST:
        raise FileExistsError(err, os.strerror(err), dest)
    return False


def _temp_name(folder: str) -> str:
    return os.path.join(folder, f"{TEMP_PREFIX}{uuid.uuid4().hex}")


def _is_sure(src: str, finished: bool) -> bool:
    """Whether a clone of *src* would be the copy it stands in for."""
    if _clonefile_fn() is None:
        return False
    try:
        st = os.stat(src)
        return (stat.S_ISREG(st.st_mode) and not getattr(st, "st_flags", 0) & ~_PLAIN_FLAGS
                and (finished or abs(time.time() - st.st_mtime) > SETTLED_SECONDS))
    except OSError:
        return False


def _drop_attributes(path: str) -> None:
    """Take off the extended attributes a clone brought along, as copy2 does on
    macOS: one of them would keep the project's copy out of backups. The mark
    of a downloaded file stays. A copy has one too, on newer systems with a
    content of its own."""
    if sys.platform != "darwin":
        return
    import ctypes
    libc, name = ctypes.CDLL(None), os.fsencode(path)
    libc.listxattr.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_size_t, ctypes.c_int]
    libc.listxattr.restype = ctypes.c_ssize_t
    libc.removexattr.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_int]
    size = libc.listxattr(name, None, 0, 0)
    if size > 0:
        os.chmod(path, 0o600)  # a read-only file would keep them
        names = ctypes.create_string_buffer(size)
        size = libc.listxattr(name, names, size, 0)
        for attribute in names.raw[:max(size, 0)].split(b"\0"):
            if attribute and attribute != b"com.apple.quarantine":
                libc.removexattr(name, attribute, 0)


def clone_new(src: str, dest_dir: str, name: str, alternative, taken=None, finished: bool = False) -> str | None:
    """`disk_space.create_new` and `shutil.copy2` in one: *src* cloned into
    *dest_dir* under the first free name. The clone is finished under a name of
    its own, then takes the reserved file's place in one step, so it is never
    seen half made and never written through a link. Returns the new file's
    path; None, with nothing made, where *src* is not a sure case or anything
    fails. *finished*: the caller knows that nobody is still writing *src*."""
    if not _is_sure(src, finished):
        return None
    clone, dest = _temp_name(dest_dir), None
    try:
        if not try_clone(src, clone):
            return None
        _drop_attributes(clone)
        shutil.copystat(src, clone)  # copy2's own second half
        dest = create_new(dest_dir, name, alternative, taken=taken)
        os.replace(clone, dest)
        return dest
    except BaseException as e:
        remove_partial(clone)
        remove_partial(dest)
        if isinstance(e, OSError):
            return None
        raise


def can_clone(src: str, folder: str, finished: bool = False) -> bool:
    """Whether `clone_new` will clone *src* onto *folder*'s disk: tried there,
    and taken away again."""
    trial = _temp_name(folder)
    try:
        return _is_sure(src, finished) and try_clone(src, trial)
    except OSError:
        return False
    finally:
        remove_partial(trial)


def _try_clone_open(fd: int, dest: str) -> bool:
    """`try_clone` for the file open as *fd*, which may have no name (fclonefileat(2))."""
    import ctypes
    fn = ctypes.CDLL(None).fclonefileat
    fn.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint32]
    return fn(fd, -2, os.fsencode(dest), 0) == 0  # -2: AT_FDCWD


def clone_over(file, size: int, dest: str) -> bool:
    """Clone the open *file*, *size* bytes long, into the place of *dest*, a new
    file of the caller's, in one step. False, with *dest* as it was, where that
    can't be done."""
    if _clonefile_fn() is None:
        return False
    clone = _temp_name(os.path.dirname(dest))
    try:
        if not _try_clone_open(file.fileno(), clone) or os.path.getsize(clone) != size:
            return False
        os.chmod(clone, stat.S_IMODE(os.stat(dest).st_mode))  # a temp file is its owner's only
        os.replace(clone, dest)
        return True
    except OSError:
        return False
    finally:
        remove_partial(clone)
