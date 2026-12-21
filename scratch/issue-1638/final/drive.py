"""Run the launcher on a terminal and answer its questions.

usage: drive.py <folder answer> <text to stop at, or -> [launcher argument]"""
import os
import pty
import re
import select
import signal
import sys
import time

folder, stop, *arguments = sys.argv[1:]
pid, fd = pty.fork()
if pid == 0:
    os.execvp("sh", ["sh", "./kaoiro-trial", *arguments])
RULES = [(r"Shared folder \[[^\]]*\]: ", folder), (r"Use Codex\? \[Y/n\] ", "n"),
         (r"sign-in now\? \[Y/n\] ", "n"), (r'Type "remove" to continue: ', "remove"),
         (r"\[y/N\] ", "y"), (r"\[Y/n\] ", "y")]
seen, shown, start = "", "", time.time()
while time.time() - start < 420:
    if not select.select([fd], [], [], 1)[0]:
        continue
    try:
        data = os.read(fd, 65536)
    except OSError:
        break
    if not data:
        break
    seen += data.decode(errors="replace")
    shown += data.decode(errors="replace")
    if stop != "-" and stop in shown:
        os.kill(pid, signal.SIGINT)
        stop = "-"
        RULES.clear()
        print("stopped at the text")
        continue
    found = [(m.start(), m, answer) for rule, answer in RULES
             if (m := re.search(rule, seen))]
    if found:
        _, match, answer = min(found, key=lambda item: item[0])
        question = seen[:match.end()].splitlines()[-1]
        print(f"asked: {question[-70:]!r} answered: {answer!r}", flush=True)
        seen = seen[match.end():]
        os.write(fd, answer.encode() + b"\n")
else:
    print("took too long, ended here")
    os.kill(pid, signal.SIGTERM)
status = os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])
shown = re.sub(r"\x1b\[[0-9;?]*[A-Za-z]", "", shown).replace("\r", "")
shown = re.sub(r"launch_ticket=[\w-]+", "launch_ticket=<hidden>", shown)
print(f"exit={status} after {time.time() - start:.1f} s, last lines:")
print("\n".join("  | " + line for line in shown.strip().splitlines()[-4:]))
