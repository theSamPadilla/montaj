"""usage: utf8.py <folder with whisper-cli.exe>   Adds one setting to what the program's manifest already says: its code page is UTF-8 (Windows 10 1903 and later)."""
import glob, os, subprocess, sys

exe = os.path.join(sys.argv[1], "whisper-cli.exe")
MANIFEST = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">\n  <application xmlns="urn:schemas-microsoft-com:asm.v3">\n    <windowsSettings>\n'
            '      <activeCodePage xmlns="http://schemas.microsoft.com/SMI/2019/WindowsSettings">UTF-8</activeCodePage>\n    </windowsSettings>\n  </application>\n</assembly>\n')
with open("utf8.manifest", "w", encoding="utf-8") as f:
    f.write(MANIFEST)
mt = sorted(glob.glob(r"C:\Program Files (x86)\Windows Kits\10\bin\*\x64\mt.exe"))[-1]


def shown(when):
    r = subprocess.run([mt, "-nologo", f"-inputresource:{exe};#1", "-out:have.manifest"], capture_output=True, text=True)
    print("RESULT the program's manifest", when, "|", " ".join(open("have.manifest", encoding="utf-8").read().split()) if r.returncode == 0 else f"none: {r.stdout[-200:]}", flush=True)


shown("as built")
subprocess.run([mt, "-nologo", "-manifest", "utf8.manifest", f"-updateresource:{exe};#1"], check=True)
shown("now")
subprocess.run([exe, "--help"], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
print("RESULT the program still starts")
