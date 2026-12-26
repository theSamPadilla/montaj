"""usage: injob.py <name of a job object> <command>...   (Windows) Runs the command inside that job, and ends as it does."""
import ctypes, subprocess, sys

k = ctypes.WinDLL("kernel32", use_last_error=True)
k.OpenJobObjectW.restype = k.GetCurrentProcess.restype = ctypes.c_void_p
k.AssignProcessToJobObject.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
job = k.OpenJobObjectW(0x1F001F, False, sys.argv[1])
if not job or not k.AssignProcessToJobObject(job, k.GetCurrentProcess()):
    raise SystemExit(f"no job: {ctypes.get_last_error()}")
k.CloseHandle(ctypes.c_void_p(job))
sys.exit(subprocess.call(sys.argv[2:]))
