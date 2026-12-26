"""Run a command and count what it costs with everything it starts: clock, processor time, peak memory, processes.

Linux: each command gets a cgroup of its own (the workflow makes /sys/fs/cgroup/meas and puts this script in
/sys/fs/cgroup/meas/main), so the processor time is the kernel's own sum, the processes that ended early included.
macOS: libproc, asked every few milliseconds, plus what the kernel says the waited-for children used.
Windows: each command in a job of its own (injob.py puts it there), so the processor time is the system's own sum.
Which programs ran is read by asking every 2 to 4 ms, so a program that lives shorter than that can be missed."""
import collections, ctypes, itertools, os, signal, struct, subprocess, sys, threading, time

if os.name != "nt":
    import resource

LINUX = sys.platform.startswith("linux")
BASE = "/sys/fs/cgroup/meas"
_n = itertools.count()


def role(cmdline, comm=""):
    a = cmdline
    first = a.split(" -")[0]
    if "crashpad" in first:
        return "crash handler"
    if "--type=" in a:
        kind = a.split("--type=", 1)[1].split(" ", 1)[0]
        return "browser " + kind
    if "chrome" in first.lower() and "/" in first:
        return "browser"
    if "esbuild" in first:
        return "esbuild"
    if "ffprobe" in first:
        return "ffprobe"
    if "ffmpeg" in first:
        return "ffmpeg"
    x = a.split(" ")[0].rsplit("/", 1)[-1].lower()
    if x.startswith("node"):
        return "node"
    if "python" in x:
        return "python"
    return x or comm or "?"


# ---- Linux -------------------------------------------------------------------------------------------------------

class _Linux:
    def __init__(self, cmd, env, cwd=None, stdin=None, wrap=(), stderr=subprocess.PIPE):
        self.cg = f"{BASE}/c{next(_n)}"
        os.mkdir(self.cg)
        self.roles, self.seen, self.mem, self.stop = {}, {}, 0, False
        self.t0, self.at0 = time.monotonic(), time.time()
        self.p = subprocess.Popen([*wrap, *cmd], env={**env, "PROBE_CG": self.cg}, cwd=cwd, stdin=stdin, stdout=subprocess.PIPE,
                                  stderr=stderr, text=True, preexec_fn=self._join, start_new_session=True)
        self.th = threading.Thread(target=self._poll, daemon=True)
        self.th.start()

    def _join(self):
        with open(self.cg + "/cgroup.procs", "w") as f:
            f.write("0")

    def _read(self, name):
        try:
            with open(f"{self.cg}/{name}") as f:
                return f.read()
        except OSError:
            return ""

    def pids(self):
        return [int(x) for x in self._read("cgroup.procs").split()]

    def _poll(self):
        k = 0
        while not self.stop:
            now = time.monotonic()
            for pid in self.pids():
                first = self.seen.setdefault(pid, now)
                if now - first < 0.06 or pid not in self.roles:   # between fork and exec a child still has its parent's name
                    try:
                        with open(f"/proc/{pid}/cmdline", "rb") as f:
                            a = f.read().replace(b"\0", b" ").decode("utf8", "replace").strip()
                    except OSError:
                        continue
                    if a:
                        self.roles[pid] = role(a)
            if k % 5 == 0:
                self.mem = max(self.mem, self._anon())
            k += 1
            time.sleep(0.002)

    def _anon(self):
        got = dict(line.split() for line in self._read("memory.stat").splitlines() if line)
        return int(got.get("anon", 0)) + int(got.get("shmem", 0))

    def mem_now(self):
        return self._anon()

    def cpu(self):
        for line in self._read("cpu.stat").splitlines():
            if line.startswith("usage_usec"):
                return int(line.split()[1]) / 1e6
        return 0.0

    def finish(self, settle=0.0):
        """After the command ended: what it cost, and what it left running (which is then ended)."""
        t = time.monotonic()
        while time.monotonic() - t < settle and self.pids():
            time.sleep(0.02)
        left = [self.roles.get(p, "?") for p in self.pids()]
        cpu, peak = self.cpu(), int(self._read("memory.peak") or 0)
        self.stop = True
        self.th.join()
        if left:
            try:
                with open(self.cg + "/cgroup.kill", "w") as f:
                    f.write("1")
            except OSError:
                pass
        for _ in range(100):
            try:
                os.rmdir(self.cg)
                break
            except OSError:
                time.sleep(0.02)
        return dict(cpu=cpu, mem=self.mem / 1e6, mem_all=peak / 1e6, procs=dict(collections.Counter(self.roles.values())), left=left)


# ---- macOS -------------------------------------------------------------------------------------------------------

if sys.platform == "darwin":
    _lib = ctypes.CDLL("/usr/lib/libproc.dylib", use_errno=True)
    _libc = ctypes.CDLL("/usr/lib/libSystem.dylib", use_errno=True)

    class _TB(ctypes.Structure):
        _fields_ = [("n", ctypes.c_uint32), ("d", ctypes.c_uint32)]
    _tb = _TB()
    _libc.mach_timebase_info(ctypes.byref(_tb))
    _TICK = _tb.n / _tb.d / 1e9
    _pidbuf = (ctypes.c_int * 16384)()
    _bsd = ctypes.create_string_buffer(136)
    _ru = (ctypes.c_uint64 * 64)()

    def _all_pids():
        n = _lib.proc_listallpids(_pidbuf, ctypes.sizeof(_pidbuf))
        return _pidbuf[:n]

    def _parent(pid):
        if _lib.proc_pidinfo(pid, 3, ctypes.c_uint64(0), _bsd, 136) != 136:
            return None
        raw = _bsd.raw
        return struct.unpack_from("<I", raw, 16)[0], raw[48:64].split(b"\0")[0].decode("utf8", "replace")

    def _usage(pid):
        if _lib.proc_pid_rusage(pid, 4, ctypes.byref(_ru)) != 0:
            return None
        u = _ru[2:40]
        return (u[0] + u[1]) * _TICK, u[7]   # seconds, footprint now

    def _args(pid):
        mib = (ctypes.c_int * 3)(1, 49, pid)
        size = ctypes.c_size_t(262144)
        b = ctypes.create_string_buffer(262144)
        if _libc.sysctl(mib, 3, b, ctypes.byref(size), None, 0) != 0:
            return ""
        raw = b.raw[:size.value]
        if len(raw) < 4:
            return ""
        argc = struct.unpack_from("<I", raw, 0)[0]
        rest = raw[4:]
        j = rest.find(b"\0")
        while j < len(rest) and rest[j] == 0:
            j += 1
        return " ".join(x.decode("utf8", "replace") for x in rest[j:].split(b"\0")[:argc])


class _Mac:
    def __init__(self, cmd, env, cwd=None, stdin=None, wrap=(), stderr=subprocess.PIPE):
        self.other = set(_all_pids())
        self.t, self.mem, self.stop, self.lock = {}, 0, False, threading.Lock()
        self.ru0 = resource.getrusage(resource.RUSAGE_CHILDREN)
        self.t0, self.at0 = time.monotonic(), time.time()
        self.p = subprocess.Popen([*wrap, *cmd], env=env, cwd=cwd, stdin=stdin, stdout=subprocess.PIPE, stderr=stderr,
                                  text=True, start_new_session=True)
        self.th = threading.Thread(target=self._poll, daemon=True)
        self.th.start()

    def sweep(self):
        with self.lock:
            now = time.monotonic()
            for pid in _all_pids():
                if pid in self.other or pid in self.t:
                    continue
                i = _parent(pid)
                if i is None:
                    continue
                if pid == self.p.pid or i[0] in self.t:
                    self.t[pid] = dict(cpu=0.0, foot=0, role=i[1], live=True, first=now)
                else:
                    self.other.add(pid)
            total = 0
            for pid, r in self.t.items():
                if not r["live"]:
                    continue
                u = _usage(pid)
                if u is None:
                    r["live"], r["foot"] = False, 0
                    continue
                r["cpu"], r["foot"] = u
                total += u[1]
                if now - r["first"] < 0.06 or not r.get("named"):
                    a = _args(pid)
                    if a:
                        r["role"], r["named"] = role(a, r["role"]), True
            self.mem = max(self.mem, total)

    def _poll(self):
        while not self.stop:
            self.sweep()
            time.sleep(0.004)

    def pids(self):
        return [p for p in self.t if p != self.p.pid and _parent(p) is not None and _usage(p) is not None]

    def mem_now(self):
        self.sweep()
        return sum(r["foot"] for r in self.t.values() if r["live"])

    def cpu(self):
        self.sweep()
        return sum(r["cpu"] for r in self.t.values())

    def finish(self, settle=0.0):
        t = time.monotonic()
        while time.monotonic() - t < settle and self.pids():
            time.sleep(0.02)
        left_pids = self.pids()
        left = [self.t[p]["role"] for p in left_pids]
        self.stop = True
        self.th.join()
        ru = resource.getrusage(resource.RUSAGE_CHILDREN)
        waited = (ru.ru_utime + ru.ru_stime) - (self.ru0.ru_utime + self.ru0.ru_stime)
        cpu = max(sum(r["cpu"] for r in self.t.values()), waited)
        for p in left_pids:
            try:
                os.kill(p, signal.SIGKILL)
            except OSError:
                pass
        return dict(cpu=cpu, mem=self.mem / 1e6, mem_all=None, procs=dict(collections.Counter(r["role"] for r in self.t.values())), left=left)


# ---- Windows -----------------------------------------------------------------------------------------------------

if os.name == "nt":
    import psutil
    from ctypes import wintypes
    _k = ctypes.WinDLL("kernel32", use_last_error=True)
    _k.CreateJobObjectW.restype = wintypes.HANDLE
    _k.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
    _k.QueryInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD, ctypes.c_void_p]
    _k.TerminateJobObject.argtypes = [wintypes.HANDLE, wintypes.UINT]
    _k.CloseHandle.argtypes = [wintypes.HANDLE]


class _Windows:
    def __init__(self, cmd, env, cwd=None, stdin=None, wrap=(), stderr=subprocess.PIPE):
        name = f"meas-{os.getpid()}-{next(_n)}"
        self.job = _k.CreateJobObjectW(None, name)
        self.roles, self.mem, self.stop = {}, 0, False
        self.t0, self.at0 = time.monotonic(), time.time()
        self.p = subprocess.Popen([sys.executable, os.path.join(os.path.dirname(os.path.abspath(__file__)), "injob.py"), name, *cmd], env=env, cwd=cwd,
                                  stdin=stdin, stdout=subprocess.PIPE, stderr=stderr, text=True, encoding="utf8", errors="replace")
        self.th = threading.Thread(target=self._poll, daemon=True)
        self.th.start()

    def pids(self):
        b = (ctypes.c_uint64 * 4097)()   # two counts of 4 bytes, then the ids
        if not _k.QueryInformationJobObject(self.job, 3, b, ctypes.sizeof(b), None):
            return []
        return [int(x) for x in b[1:1 + (b[0] >> 32)] if x != self.p.pid]

    def _poll(self):
        while not self.stop:
            total = 0
            for pid in self.pids():
                try:
                    q = psutil.Process(pid)
                    if pid not in self.roles:
                        self.roles[pid] = role(" ".join(q.cmdline()).replace("\\", "/"), q.name())
                    total += q.memory_info().private
                except (psutil.Error, OSError):
                    pass
            self.mem = max(self.mem, total)
            time.sleep(0.02)

    def cpu(self):
        b = (ctypes.c_int64 * 6)()
        return (b[0] + b[1]) / 1e7 if _k.QueryInformationJobObject(self.job, 1, b, ctypes.sizeof(b), None) else 0.0

    def count(self):
        b = (ctypes.c_uint32 * 12)()
        return b[9] - 1 if _k.QueryInformationJobObject(self.job, 1, b, ctypes.sizeof(b), None) else 0   # injob.py's own python left out

    def finish(self, settle=0.0):
        t = time.monotonic()
        while time.monotonic() - t < settle and self.pids():
            time.sleep(0.02)
        left = [self.roles.get(p, "?") for p in self.pids()]
        cpu, count = self.cpu(), self.count()
        self.stop = True
        self.th.join()
        _k.TerminateJobObject(self.job, 1)
        _k.CloseHandle(self.job)
        procs = dict(collections.Counter(self.roles.values()))
        return dict(cpu=cpu, mem=self.mem / 1e6, mem_all=None, procs=procs, left=left, count=count)


Started = _Linux if LINUX else _Mac if sys.platform == "darwin" else _Windows


def run(cmd, env, cwd=None, timeout=300, settle=0.0, wrap=()):
    """One command to its end: {rc, wall, at0, at1, cpu, mem, mem_all, procs, left, out, err}."""
    s = Started(cmd, env, cwd, wrap=wrap)
    try:
        out, err = s.p.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        s.p.kill() if os.name == "nt" else os.killpg(s.p.pid, signal.SIGKILL)
        out, err = s.p.communicate()
    wall, at1 = time.monotonic() - s.t0, time.time()
    return dict(rc=s.p.returncode, wall=wall, at0=s.at0, at1=at1, out=out, err=err, **s.finish(settle))


def names(procs):
    """The counts the task asks for: python, node, browser, ffmpeg (ffprobe counted with it), and how many in all."""
    # a browser has one graphics process; its first process can be counted twice (a copy of it lives until it becomes another)
    return dict(python=procs.get("python", 0), node=procs.get("node", 0), browser=procs.get("browser gpu-process", procs.get("browser", 0)),
                ffmpeg=procs.get("ffmpeg", 0) + procs.get("ffprobe", 0), all=sum(procs.values()))
