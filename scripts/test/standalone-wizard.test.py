import codecs
import errno
import json
import os
from pathlib import Path
import pty
import re
import select
import signal
import subprocess
import tempfile
import time
import unittest

RUNNER = Path(__file__).resolve().parents[2] / "standalone/runner"
ENTRY = RUNNER / "standalone-runner"
PAIR = "trial-" + "a" * 16 + "\n" + "1" * 64 + "\n"

ACCEPT = "Do you accept this?"
ENGINE = "Use Claude Code?"
RETRY = "Try again?"
OPEN = "Open the Claude Code sign-in now?"
KEEP = "Use this sign-in?"
TERMS = "Use Claude Code on these terms?"
CODEX = "Use Codex?"
CODEX_TERMS = "Use Codex on these terms?"
CODEX_OPEN = "Open the Codex sign-in now?"
COMPLETE = "Setup is complete. Ready to use: "
PROMPT = re.compile(r"([^\n]*\?) \[([yY])/([nN])\] ")

INSTALL = """#!/bin/sh
echo install >> "$KAOIRO_TRIAL_ROOT/calls"
if [ -f "$KAOIRO_TRIAL_ROOT/offline" ]; then
  rm "$KAOIRO_TRIAL_ROOT/offline"
  if [ -f "$KAOIRO_TRIAL_ROOT/damage" ]; then
    echo '{' > "$HOME/runner.config.json"
  fi
  echo "download error" >&2
  exit 1
fi
"""

# The real CLI owns the terminal and can leave it in raw mode.
CLI = """#!/bin/sh
root=$KAOIRO_TRIAL_ROOT
echo "$*" >> "$root/calls"
for fd in 0 1 2; do
  test -t "$fd" || echo "not a terminal: $fd" >> "$root/calls"
done
case "$2" in
  status)
    if [ -f "$root/status" ]; then exit "$(cat "$root/status")"; fi
    if [ -f "$HOME/login" ]; then echo "signed in"; exit 0; fi
    echo "signed out"; exit 1 ;;
  login)
    stty raw -echo
    printf 'private-terminal-output\\r\\n'
    if [ -f "$root/login" ]; then
      result=$(cat "$root/login"); rm "$root/login"
      printf 'provider error\\r\\n'; exit "$result"
    fi
    test -f "$HOME/login" || echo account > "$HOME/login" ;;
esac
"""
CODEX_CLI = """#!/bin/sh
echo "codex $*" >> "$KAOIRO_TRIAL_ROOT/calls"
test -t 0 || echo "not a terminal" >> "$KAOIRO_TRIAL_ROOT/calls"
case "$*" in
  "login status") test -f "$HOME/codex-login" ;;
  "login --device-auth") echo account > "$HOME/codex-login" ;;
  *) exit 2 ;;
esac
"""


class WizardTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.home = self.root / "home"
        self.choice = self.home / "claude-choice"
        self.config = self.home / "runner.config.json"
        self.calls = self.root / "calls"
        self.package = self.root / "engines/claude-agent-sdk-linux-x64@1"
        deploy = self.root / "current/deploy"
        codex = (self.root / "engines/codex-linux-x64@1/vendor" /
                 (os.uname().machine + "-unknown-linux-musl") / "bin")
        for directory in (deploy, self.package, codex):
            directory.mkdir(parents=True)
        for path, text in (
            (deploy / "kaoiro-runner-engines.sh", INSTALL),
            (self.package / "claude", CLI),
            (codex / "codex", CODEX_CLI),
        ):
            path.write_text(text)
            path.chmod(0o755)
        self.env = {**os.environ, "TMPDIR": temp.name, "TERM": "xterm",
                    "KAOIRO_TRIAL_STATE": temp.name,
                    "KAOIRO_TRIAL_ROOT": temp.name}
        self.assertEqual(self.command("provision", PAIR), 0)

    def command(self, name, text=""):
        return subprocess.run(
            [ENTRY, name], input=text, text=True, env=self.env,
            capture_output=True, timeout=60).returncode

    def finished(self):
        """Start from completed setup with a saved sign-in."""
        (self.home / "login").write_text("account\n")
        self.choice.write_text("manual\n")
        self.choice.chmod(0o600)
        self.assertEqual(self.command("check"), 0)

    def called(self):
        return self.calls.read_text().splitlines() if self.calls.exists() \
            else []

    def wizard(self, *steps):
        """Answer the expected prompts. Return the status and the screen."""
        pid, terminal = pty.fork()
        if pid == 0:
            os.execve(ENTRY, [str(ENTRY), "wizard"], self.env)
        status = None
        # A read can end inside a multi-byte character.
        decoder = codecs.getincrementaldecoder("utf-8")()
        screen, start = "", 0
        pending = list(steps)
        deadline = time.monotonic() + 60
        try:
            while True:
                left = deadline - time.monotonic()
                self.assertGreater(left, 0, "no progress after:\n" + screen)
                if not select.select([terminal], [], [], left)[0]:
                    continue
                try:
                    data = os.read(terminal, 65536)
                except OSError as error:
                    # Linux reports a closed terminal this way.
                    if error.errno != errno.EIO:
                        raise
                    data = b""
                if not data:
                    break
                text = re.sub(r"\x1b\[[0-9;?]*[A-Za-z]", "",
                              decoder.decode(data))
                screen += text.replace("\r", "")
                prompt = PROMPT.search(screen, start)
                if prompt:
                    start = prompt.end()
                    self.assertTrue(pending, "extra prompt:\n" + screen)
                    question, answer = pending.pop(0)
                    self.assertEqual(prompt[1], question)
                    os.write(terminal, answer.encode())
            status = os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])
        finally:
            if status is None:
                os.kill(pid, signal.SIGKILL)
                os.waitpid(pid, 0)
            os.close(terminal)
        self.assertEqual(pending, [], screen)
        return status, screen

    def test_failed_sign_in_returns_to_the_question_before_completion(self):
        (self.root / "login").write_text("5")
        status, screen = self.wizard(
            (ACCEPT, "y\r"), (ACCEPT, "maybe\r"), (ACCEPT, "YES\r"),
            (ENGINE, "\r"), (CODEX, "n\r"), (OPEN, "\r"), (OPEN, "y\r"),
            (KEEP, "\r"), (TERMS, "y\r"))
        self.assertEqual(status, 0, screen)
        self.assertIn(COMPLETE + "Claude Code.", screen)
        self.assertEqual(self.command("check"), 0)
        login = ["auth login"]
        state = ["auth status --text"]
        called = [line for line in self.called() if line != "install"]
        self.assertEqual(called, state + login + state + login + state)
        self.assertIn("signed out", screen)
        self.assertLess(screen.index("provider error"),
                        screen.rindex(OPEN))
        # The terminal content must not reach the private state.
        for path in self.home.rglob("*"):
            if path.is_file():
                self.assertNotIn("private-terminal", path.read_text())
        for reason in ("Antigravity", "Grok", "Muse"):
            self.assertRegex(screen, reason + " +not supported in this version")
        for name in ("Claude Code", "Codex"):
            self.assertRegex(screen, name + " +available")

    def test_every_stop_leaves_setup_incomplete_and_keeps_the_sign_in(self):
        accept = [(ACCEPT, "y\r")] * 2
        path = [*accept, (ENGINE, "\r"), (CODEX, "\r"),
                (CODEX_TERMS, "y\r"), (KEEP, "\r"), (TERMS, None)]
        for index, (question, _) in enumerate(path):
            refusals = {"n\r": 78, "\x03": 130, "\x04": 130}
            if question in (ACCEPT, TERMS):
                refusals["\r"] = 78
            if question in (ENGINE, CODEX, CODEX_TERMS, KEEP):
                # Declining here leaves one engine out or opens a sign-in.
                del refusals["n\r"]
            for answer, expected in refusals.items():
                with self.subTest(index=index, answer=answer):
                    self.finished()
                    self.calls.unlink(missing_ok=True)
                    login = (self.home / "login").stat()
                    settings = json.loads(self.config.read_text())
                    status, screen = self.wizard(
                        *path[:index], (question, answer))
                    self.assertEqual(status, expected, screen)
                    self.assertNotIn(COMPLETE, screen)
                    self.assertFalse(self.choice.exists())
                    if index < 5:
                        self.assertEqual(self.called(), [])
                    self.assertEqual(self.command("check"), 78)
                    after = (self.home / "login").stat()
                    self.assertEqual((after.st_ino, after.st_mtime_ns),
                                     (login.st_ino, login.st_mtime_ns))
                    if index > 4:
                        settings["capabilities"] = ["claude-code", "codex"]
                    self.assertEqual(
                        json.loads(self.config.read_text()), settings)
                    settings["capabilities"] = ["claude-code"]
                    self.config.write_text(json.dumps(settings))

    def test_setup_can_replace_the_sign_in_or_refuse_without_one(self):
        self.finished()
        begin = [(ACCEPT, "y\r")] * 2 + [(ENGINE, "\r"), (CODEX, "n\r")]
        status, screen = self.wizard(
            *begin, (KEEP, "n\r"), (KEEP, "\r"), (TERMS, "y\r"))
        self.assertEqual(status, 0, screen)
        self.assertEqual(self.called().count("auth login"), 1)
        (self.home / "login").unlink()
        status, screen = self.wizard(*begin, (OPEN, "n\r"))
        self.assertEqual(status, 78, screen)
        self.assertIn("not signed in", screen)
        self.assertEqual(self.command("check"), 78)

    def test_download_failure_can_be_retried(self):
        self.finished()
        begin = [(ACCEPT, "y\r")] * 2 + [(ENGINE, "\r"), (CODEX, "n\r")]
        offline = self.root / "offline"
        offline.touch()
        status, screen = self.wizard(*begin, (RETRY, "n\r"))
        self.assertEqual(status, 78, screen)
        self.assertIn("download error", screen)
        offline.touch()
        status, screen = self.wizard(
            *begin, (RETRY, "\r"), (KEEP, "\r"), (TERMS, "y\r"))
        self.assertEqual(status, 0, screen)

    def test_damage_is_not_a_download_failure(self):
        self.finished()
        for name in ("offline", "damage"):
            (self.root / name).touch()
        status, screen = self.wizard(
            (ACCEPT, "y\r"), (ACCEPT, "y\r"), (ENGINE, "\r"), (CODEX, "n\r"),
            (RETRY, "\r"))
        self.assertEqual(status, 1, screen)
        self.assertIn("cannot read runner.config.json", screen)
        self.assertFalse(self.choice.exists())

    def test_damage_is_not_a_missing_sign_in(self):
        begin = [(ACCEPT, "y\r")] * 2 + [(ENGINE, "\r"), (CODEX, "n\r")]
        self.finished()
        (self.package / "claude").chmod(0o600)
        status, screen = self.wizard(*begin)
        self.assertEqual(status, 1, screen)
        self.assertIn("replace only the engine-cache volume", screen)
        self.assertFalse(self.choice.exists())

    def test_interrupted_children_stop_with_the_same_status(self):
        begin = [(ACCEPT, "y\r")] * 2 + [(ENGINE, "\r"), (CODEX, "n\r")]
        (self.root / "login").write_text("130")
        status, screen = self.wizard(*begin, (OPEN, "\r"))
        self.assertEqual(status, 130, screen)
        (self.root / "status").write_text("130")
        status, screen = self.wizard(*begin)
        self.assertEqual(status, 130, screen)
        self.assertFalse(self.choice.exists())

    def selected(self):
        return json.loads(self.config.read_text())["capabilities"]

    def test_codex_needs_its_own_acceptance_and_sign_in(self):
        self.finished()
        begin = [(ACCEPT, "y\r")] * 2 + [(ENGINE, "\r"), (CODEX, "\r")]
        accept = (CODEX_TERMS, "y\r")
        claude = [(KEEP, "\r"), (TERMS, "y\r")]
        status, screen = self.wizard(
            *begin, accept, *claude, (CODEX_OPEN, "n\r"))
        self.assertEqual(status, 78, screen)
        self.assertIn("Codex is not signed in", screen)
        self.assertEqual(self.command("check"), 78)
        status, screen = self.wizard(
            *begin, accept, *claude, (CODEX_OPEN, "\r"), (KEEP, "\r"))
        self.assertEqual(status, 0, screen)
        self.assertIn(COMPLETE + "Claude Code, Codex.", screen)
        self.assertLess(screen.index("without its own command sandbox"),
                        screen.index(CODEX_TERMS))
        called = [line for line in self.called() if line != "install"]
        self.assertEqual(called[-3:], [
            "codex login status", "codex login --device-auth",
            "codex login status"])
        self.assertNotIn("not a terminal", called)
        # Repeated setup forgets the acceptance unless the user types yes.
        for answer in ("n\r", "\r"):
            with self.subTest(answer=answer):
                self.assertEqual(self.choice.read_text(), "manual\ncodex\n")
                self.assertEqual(self.selected(), ["claude-code", "codex"])
                self.assertEqual(self.command("check"), 0)
                self.calls.unlink()
                status, screen = self.wizard(
                    *begin, (CODEX_TERMS, answer), *claude)
                self.assertEqual(status, 0, screen)
                self.assertIn(COMPLETE + "Claude Code.", screen)
                self.assertEqual(self.choice.read_text(), "manual\n")
                self.assertEqual(self.selected(), ["claude-code"])
                self.assertNotIn("codex", self.calls.read_text())
                status, screen = self.wizard(
                    *begin, accept, *claude, (KEEP, "\r"))
                self.assertEqual(status, 0, screen)

    def test_codex_alone_or_no_engine(self):
        begin = [(ACCEPT, "y\r")] * 2 + [(ENGINE, "n\r"), (CODEX, "\r")]
        status, screen = self.wizard(*begin, (CODEX_TERMS, "\r"))
        self.assertEqual(status, 78, screen)
        self.assertIn("No engine selected", screen)
        status, screen = self.wizard(
            *begin, (CODEX_TERMS, "y\r"), (CODEX_OPEN, "\r"), (KEEP, "\r"))
        self.assertEqual(status, 0, screen)
        self.assertEqual(self.choice.read_text(), "codex\n")
        self.assertEqual(self.selected(), ["codex"])

    def test_setup_without_a_terminal_changes_nothing(self):
        self.finished()
        self.assertEqual(self.command("wizard", "y\ny\n"), 1)
        self.assertEqual(self.command("check"), 0)
        self.assertEqual(self.called(), [])


if __name__ == "__main__":
    unittest.main()
