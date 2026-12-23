"""serve ends with the app that started it.

A host app that is quit stops serve itself; one that is force-quit or crashes cannot, and serve
would go on under launchd (or init) for good. So a host may name itself in MONTAJ_PARENT_PID:
serve looks once a second whether that is still its parent and shuts down when it is not.
Without the variable (a serve started from a terminal) nothing is watched. Windows keeps
answering the first parent's pid after it is gone, so nothing is watched there either.
"""
import os
import signal
import sys
import threading
import time

PARENT_ENV = "MONTAJ_PARENT_PID"
POLL_SECONDS = 1.0
# A shutdown waits for open requests; past this the process ends all the same.
GRACE_SECONDS = 5.0


def watch_parent():
    """Start the watch when a host named itself. The variable is taken out of the environment, so
    nothing serve starts inherits it. Returns the thread, or None when there is nothing to watch."""
    named = os.environ.pop(PARENT_ENV, "")
    if sys.platform == "win32" or not named.isdecimal() or int(named) <= 1:
        return None
    parent = int(named)

    def watch():
        while os.getppid() == parent:
            time.sleep(POLL_SECONDS)
        # The host is gone, so nobody reads stderr: a print could raise here, and must not stop this.
        os.kill(os.getpid(), signal.SIGTERM)
        time.sleep(GRACE_SECONDS)
        os._exit(0)

    thread = threading.Thread(target=watch, name="montaj-parent-watch", daemon=True)
    thread.start()
    return thread
