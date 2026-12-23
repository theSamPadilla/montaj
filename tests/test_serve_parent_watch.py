"""serve ends with the app that started it (cli/parent_watch.py): real processes."""
import os
import signal
import socket
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

import pytest

from cli import parent_watch

ROOT = Path(__file__).resolve().parents[1]
pytestmark = pytest.mark.skipif(sys.platform == "win32", reason="no parent to watch on Windows")


def _alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False


def _until(check, seconds=20):
    end = time.monotonic() + seconds
    while not check():
        assert time.monotonic() < end, "timed out"
        time.sleep(0.05)


def _host(child, env):
    """A host process that starts `child` (python source or args), prints its pid and stays."""
    code = ("import subprocess, sys, time, os\n"
            f"env = dict(os.environ, **{env!r})\n"
            "env = {k: (str(os.getpid()) if v == 'ME' else v) for k, v in env.items()}\n"
            f"p = subprocess.Popen([sys.executable] + {child!r}, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)\n"
            "print(p.pid, flush=True)\ntime.sleep(600)\n")
    host = subprocess.Popen([sys.executable, "-c", code], cwd=ROOT, stdout=subprocess.PIPE, text=True)
    return host, int(host.stdout.readline())


def _end(host, pid):
    host.kill()
    host.wait()
    if _alive(pid):
        os.kill(pid, signal.SIGKILL)


def test_serve_ends_after_its_host_is_killed_and_not_before(tmp_path):
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    env = {"MONTAJ_PARENT_PID": "ME", "HOME": str(tmp_path), "MONTAJ_WORKSPACE_DIR": str(tmp_path / "ws")}
    host, pid = _host(["-m", "cli.main", "serve", "--port", str(port), "--headless"], env)
    try:
        def up():
            assert _alive(pid)
            try:
                return urllib.request.urlopen(f"http://127.0.0.1:{port}/api/info", timeout=2).status == 200
            except OSError:
                return False
        _until(up, 60)
        time.sleep(2.5)
        assert _alive(pid)
        host.kill()
        host.wait()
        _until(lambda: not _alive(pid))
    finally:
        _end(host, pid)


def test_one_that_ignores_the_shutdown_ends_all_the_same():
    child = ("import signal, time\nfrom cli import parent_watch as w\nsignal.signal(signal.SIGTERM, lambda *a: None)\n"
             "w.POLL_SECONDS = w.GRACE_SECONDS = 0.1\nw.watch_parent()\ntime.sleep(600)\n")
    host, pid = _host(["-c", child], {"MONTAJ_PARENT_PID": "ME"})
    try:
        time.sleep(0.5)
        host.kill()
        host.wait()
        _until(lambda: not _alive(pid))
    finally:
        _end(host, pid)


@pytest.mark.parametrize("value", [None, "", "1", "x", "-5"])
def test_nothing_is_watched_without_a_host(monkeypatch, value):
    monkeypatch.delenv("MONTAJ_PARENT_PID", raising=False)
    if value is not None:
        monkeypatch.setenv("MONTAJ_PARENT_PID", value)
    assert parent_watch.watch_parent() is None
    assert "MONTAJ_PARENT_PID" not in os.environ
