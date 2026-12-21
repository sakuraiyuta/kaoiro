"""Answer the published launcher's questions on a terminal."""
import os
import pty
import re
import select
import sys
import time

pid, fd = pty.fork()
if pid == 0:
    os.execvp("sh", ["sh", "./kaoiro-trial"])
answers = [(rb"Shared folder \[[^\]]*\]: ", b"\n"),
           (rb"Do you accept this\? \[y/N\] ", b"\n")]
seen, start = b"", time.time()
while time.time() - start < 420:
    if not select.select([fd], [], [], 1)[0]:
        continue
    try:
        data = os.read(fd, 65536)
    except OSError:
        break
    if not data:
        break
    seen += data
    for pattern, answer in answers:
        found = re.search(pattern, seen)
        if found:
            print("answered:", found.group(0).decode()[:40], flush=True)
            seen = seen[found.end():]
            os.write(fd, answer)
status = os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])
print(f"launcher exit={status} after {time.time() - start:.1f} s")
if status != 78:
    print(re.sub(rb"\x1b\[[0-9;?]*[A-Za-z]", b"", seen)[-1500:].decode(errors="replace"))
    sys.exit(1)
