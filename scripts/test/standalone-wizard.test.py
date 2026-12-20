import codecs
import errno
import hashlib
import json
import os
from pathlib import Path
import pty
import re
import select
import shutil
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
        self.env.pop("KAOIRO_LANG", None)
        self.entry = ENTRY
        self.assertEqual(self.command("provision", PAIR), 0)

    def command(self, name, text=""):
        return subprocess.run(
            [self.entry, name], input=text, text=True, env=self.env,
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

    def wizard(self, *steps, env=None):
        """Answer the expected prompts. Return the status and the screen.

        self.prompts lists where each answered prompt ends on the screen.
        """
        self.prompts = []
        pid, terminal = pty.fork()
        if pid == 0:
            os.execve(self.entry, [str(self.entry), "wizard"],
                      env or self.env)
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
                    self.prompts.append(start)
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


GROK = "Use Grok?"
GROK_TERMS = "Use Grok on these terms?"
GROK_OPEN = "Open the Grok sign-in now?"
SECRET = re.compile(r"secret-account|hasAccessToken|hasRefreshToken|"
                    r"isAuthenticated|private-terminal")

# Each answer of the status command. Only "true" is a sign-in.
GROK_CLI = """#!/bin/sh
root=$KAOIRO_TRIAL_ROOT
echo "grok $*" >> "$root/calls"
case "$*" in
  "whoami --format json")
    for fd in 0 1 2; do
      test ! -t "$fd" || echo "status on a terminal: $fd" >> "$root/calls"
    done
    echo "secret-account on stderr" >&2
    mode=$(cat "$root/grok-status" 2>/dev/null || true)
    if [ -z "$mode" ]; then
      if [ -f "$HOME/grok-login" ]; then mode=true; else mode=false; fi
    fi
    case "$mode" in
      true) echo '{"isAuthenticated":true,"user":"secret-account",' \\
        '"hasAccessToken":true,"hasRefreshToken":true}' ;;
      false) echo '{"isAuthenticated":false,"hasAccessToken":false}' ;;
      string) echo '{"isAuthenticated":"true","user":"secret-account"}' ;;
      number) echo '{"isAuthenticated":1,"user":"secret-account"}' ;;
      malformed) echo '{"isAuthenticated":true,"user":"secret-account"' ;;
      missing) echo '{"user":"secret-account","hasAccessToken":true}' ;;
      empty) ;;
      fail) echo '{"isAuthenticated":true,"user":"secret-account"}'; exit 3 ;;
      *) exit "$mode" ;;
    esac ;;
  "login --device-auth")
    for fd in 0 1 2; do
      test -t "$fd" || echo "not a terminal: $fd" >> "$root/calls"
    done
    printf 'private-terminal-output\\r\\n'
    if [ -f "$root/grok-login-result" ]; then
      result=$(cat "$root/grok-login-result"); rm "$root/grok-login-result"
      exit "$result"
    fi
    touch "$HOME/grok-login" ;;
  *) exit 2 ;;
esac
"""


class GrokTest(unittest.TestCase):
    """Grok is not offered yet (issues #1774 and #1782), so a copy of the
    runner offers it with its draft terms. Antigravity and Muse stay
    unavailable."""

    command = WizardTest.command
    called = WizardTest.called
    wizard = WizardTest.wizard
    selected = WizardTest.selected

    def setUp(self):
        WizardTest.setUp(self)
        bin = self.root / "bin"
        shutil.copytree(RUNNER, bin)
        self.entry = bin / "standalone-runner"
        engines = bin / "engines.mjs"
        text = engines.read_text()
        old = 'record: "grok", consent: "grok", unavailable }'
        self.assertEqual(text.count(old), 1)
        engines.write_text(text.replace(
            old, 'record: "grok", consent: "grok" }'))
        # Acquisition itself is tested in standalone-acquire.test.mjs.
        (bin / "acquire.mjs").write_text(
            'import { appendFileSync } from "node:fs";\n'
            'appendFileSync(process.env.KAOIRO_TRIAL_ROOT + "/calls",\n'
            '  ["acquire", ...process.argv.slice(2)].join(" ") + "\\n");\n')
        arch = {"x86_64": "x64", "aarch64": "arm64"}[os.uname().machine]
        payload = self.root / f"engines/grok-1-linux-{arch}/payload/bin"
        payload.mkdir(parents=True)
        (payload / "grok").write_text(GROK_CLI)
        (payload / "grok").chmod(0o755)
        self.status = self.root / "grok-status"

    def grok_calls(self):
        return [line for line in self.called() if line.startswith("grok ")]

    def private(self):
        """Fail if any output reached the record or another written file.

        Only the fakes themselves, under bin and engines, hold these words.
        """
        files = [path for path in self.root.rglob("*") if path.is_file() and
                 path.relative_to(self.root).parts[0] not in
                 ("bin", "engines")]
        if self.choice.exists():
            self.assertIn(self.choice, files)
        for path in files:
            self.assertNotRegex(path.read_text(errors="replace"), SECRET,
                                path)

    start = [(ACCEPT, "y\r")] * 2

    def test_grok_alone_completes_with_its_own_sign_in(self):
        status, screen = self.wizard(
            *self.start, (ENGINE, "n\r"), (CODEX, "n\r"), (GROK, "\r"),
            (GROK_TERMS, "y\r"), (GROK_OPEN, "\r"), (KEEP, "\r"))
        self.assertEqual(status, 0, screen)
        self.assertIn(COMPLETE + "Grok.", screen)
        self.assertIn("Grok is not signed in.", screen)
        self.assertIn("Grok is signed in.", screen)
        self.assertLess(screen.index("Grok decides when to ask here"),
                        screen.index(GROK_TERMS))
        self.assertEqual(self.choice.read_text(), "grok\n")
        self.assertEqual(self.selected(), ["grok"])
        self.assertEqual(self.command("check"), 0)
        called = self.called()
        self.assertIn("acquire install --root " + str(self.root) +
                      " --engine grok", called)
        self.assertEqual(self.grok_calls(), [
            "grok whoami --format json", "grok login --device-auth",
            "grok whoami --format json"])
        # Neither Claude Code nor Codex starts, and no status is on a terminal.
        self.assertEqual(
            [line for line in called
             if not line.startswith(("grok ", "acquire ", "install"))], [])
        self.assertNotRegex(screen, SECRET.pattern.replace(
            "|private-terminal", ""))
        self.private()

    def test_an_unselected_or_declined_grok_keeps_the_existing_paths(self):
        # Claude Code only, Grok not selected.
        status, screen = self.wizard(
            *self.start, (ENGINE, "\r"), (CODEX, "n\r"), (GROK, "n\r"),
            (OPEN, "\r"), (KEEP, "\r"), (TERMS, "y\r"))
        self.assertEqual(status, 0, screen)
        self.assertIn(COMPLETE + "Claude Code.", screen)
        self.assertEqual(self.choice.read_text(), "manual\n")
        self.assertEqual(self.selected(), ["claude-code"])
        # Codex only, Grok's consent declined.
        status, screen = self.wizard(
            *self.start, (ENGINE, "n\r"), (CODEX, "\r"), (CODEX_TERMS, "y\r"),
            (GROK, "\r"), (GROK_TERMS, "\r"), (CODEX_OPEN, "\r"),
            (KEEP, "\r"))
        self.assertEqual(status, 0, screen)
        self.assertIn(COMPLETE + "Codex.", screen)
        self.assertEqual(self.choice.read_text(), "codex\n")
        self.assertEqual(self.selected(), ["codex"])
        self.assertEqual(self.grok_calls(), [])
        self.assertFalse(any("--engine grok" in line
                             for line in self.called()))
        # Only a declined Grok leaves no engine.
        status, screen = self.wizard(
            *self.start, (ENGINE, "n\r"), (CODEX, "n\r"), (GROK, "\r"),
            (GROK_TERMS, "n\r"))
        self.assertEqual(status, 78, screen)
        self.assertIn("No engine selected", screen)

    def test_only_a_boolean_true_with_success_completes(self):
        unknown = ("string", "number", "malformed", "missing", "empty",
                   "fail", "5")
        for mode in ("false", *unknown):
            with self.subTest(mode=mode):
                self.status.write_text(mode)
                status, screen = self.wizard(
                    *self.start, (ENGINE, "n\r"), (CODEX, "n\r"),
                    (GROK, "\r"), (GROK_TERMS, "y\r"), (GROK_OPEN, "\r"),
                    (GROK_OPEN, "n\r"))
                self.assertEqual(status, 78, screen)
                self.assertNotIn(COMPLETE, screen)
                self.assertFalse(self.choice.exists())
                self.assertEqual(self.command("check"), 78)
                if mode == "false":
                    self.assertIn("Grok is not signed in.", screen)
                    self.assertIn("Grok is not signed in, so setup stopped",
                                  screen)
                    self.assertNotIn("could not", screen)
                else:
                    self.assertEqual(screen.count(
                        "kaoiro could not tell whether Grok is signed in."),
                        2)
                    self.assertIn("could not confirm the Grok sign-in, so",
                                  screen)
                    self.assertNotIn("Grok is not signed in", screen)
                self.assertEqual(self.grok_calls()[-3:], [
                    "grok whoami --format json", "grok login --device-auth",
                    "grok whoami --format json"])
                self.assertNotRegex(screen, SECRET.pattern.replace(
                    "|private-terminal", ""))
                self.private()
                self.calls.unlink()

    def test_a_failing_grok_blocks_completion_of_every_engine(self):
        (self.home / "login").write_text("account\n")
        self.status.write_text("string")
        status, screen = self.wizard(
            *self.start, (ENGINE, "\r"), (CODEX, "n\r"), (GROK, "\r"),
            (GROK_TERMS, "y\r"), (KEEP, "\r"), (TERMS, "y\r"),
            (GROK_OPEN, "n\r"))
        self.assertEqual(status, 78, screen)
        self.assertFalse(self.choice.exists())
        self.assertEqual(self.selected(), ["claude-code", "grok"])
        self.assertEqual(self.command("check"), 78)
        self.status.unlink()
        status, screen = self.wizard(
            *self.start, (ENGINE, "\r"), (CODEX, "n\r"), (GROK, "\r"),
            (GROK_TERMS, "y\r"), (KEEP, "\r"), (TERMS, "y\r"),
            (GROK_OPEN, "\r"), (KEEP, "\r"))
        self.assertEqual(status, 0, screen)
        self.assertIn(COMPLETE + "Claude Code, Grok.", screen)
        self.assertEqual(self.choice.read_text(), "manual\ngrok\n")
        self.assertEqual(self.command("check"), 0)

    def test_eof_interrupt_and_cancelled_login_never_complete(self):
        path = [*self.start, (ENGINE, "n\r"), (CODEX, "n\r"), (GROK, "\r"),
                (GROK_TERMS, "y\r"), (GROK_OPEN, "\r"), (KEEP, None)]
        for index in (4, 5, 6, 7):
            for answer in ("\x03", "\x04"):
                with self.subTest(index=index, answer=answer):
                    (self.home / "grok-login").unlink(missing_ok=True)
                    status, screen = self.wizard(
                        *path[:index], (path[index][0], answer))
                    self.assertEqual(status, 130, screen)
                    self.assertFalse(self.choice.exists())
                    self.assertEqual(self.command("check"), 78)
        # An interrupted status or login stops with the same status.
        for name, steps in (("grok-status", path[:6]),
                            ("grok-login-result", path[:7])):
            with self.subTest(child=name):
                (self.home / "grok-login").unlink(missing_ok=True)
                (self.root / name).write_text("130")
                status, screen = self.wizard(*steps)
                self.assertEqual(status, 130, screen)
                self.assertFalse(self.choice.exists())
                (self.root / name).unlink(missing_ok=True)
        # A login that fails or saves nothing asks again and never completes.
        (self.home / "grok-login").unlink(missing_ok=True)
        (self.root / "grok-login-result").write_text("1")
        status, screen = self.wizard(*path[:7], (GROK_OPEN, "n\r"))
        self.assertEqual(status, 78, screen)
        self.assertFalse(self.choice.exists())
        self.assertNotIn("not a terminal", "\n".join(self.called()))
        # The existing sign-in survives every stop.
        (self.home / "grok-login").touch()
        status, screen = self.wizard(*path[:6], (KEEP, "\r"))
        self.assertEqual(status, 0, screen)
        self.assertTrue((self.home / "grok-login").exists())


MUSE = "Use Muse?"
MUSE_TERMS = "Use Muse on these terms?"
MUSE_JUDGE = "Set MUSE_DISABLE_APPROVAL_JUDGE=1 for Muse?"
JUDGE = "muse-approval-judge-disabled-v1"
MUSE_TRUST = "Let Muse trust this folder?"
MUSE_OPEN = "Open the Muse sign-in now?"
FOLDER = "/host/shared folder"
MUSE_SECRET = re.compile(r"secret-account|api_key|allowance|"
                         r"private-terminal")

# Each answer of the usage command. An account's answer is a sign-in. As
# measured (issue #1778), an API key from META_API_KEY or `muse auth set`
# also succeeds, with the reason "api_key", and the interactive CLI saves
# the user's trust in its working directory to trust.json.
MUSE_CLI = """#!/bin/sh
root=$KAOIRO_TRIAL_ROOT
echo "muse $*" >> "$root/calls"
echo "judge=${MUSE_DISABLE_APPROVAL_JUDGE-unset}" >> "$root/muse-env"
account='"hint":null,"schemaVersion":1,"user":"secret-account"'
key=$HOME/.config/muse/auth-key
case "$*" in
  "usage --json")
    for fd in 0 1 2; do
      test ! -t "$fd" || echo "status on a terminal: $fd" >> "$root/calls"
    done
    echo "secret-account on stderr" >&2
    mode=$(cat "$root/muse-status" 2>/dev/null || true)
    if [ -z "$mode" ]; then
      if [ -n "$META_API_KEY" ] || [ -f "$key" ]; then mode=api_key
      elif [ -f "$HOME/muse-login" ]; then mode=allowance; else mode=none; fi
    fi
    case "$mode" in
      allowance) echo '{"allowance":{"weekly":{"used_percent":3}},' \\
        '"reason":null,'"$account}" ;;
      no_allowance) echo '{"allowance":null,"reason":"no_allowance",' \\
        "$account}" ;;
      no_usage) echo '{"allowance":null,"reason":"server_sent_no_usage",' \\
        "$account}" ;;
      none) echo "muse usage: not logged in" >&2; exit 1 ;;
      api_key) echo '{"allowance":null,"reason":"api_key",'"$account}" ;;
      api_key_quota) echo '{"allowance":{"weekly":1},"reason":"api_key",' \\
        "$account}" ;;
      other) echo '{"allowance":null,"reason":"enterprise",'"$account}" ;;
      no_reason) echo '{"allowance":{"weekly":1},'"$account}" ;;
      null_both) echo '{"allowance":null,"reason":null,'"$account}" ;;
      list) echo '{"allowance":[],"reason":null,'"$account}" ;;
      text_quota) echo '{"allowance":"secret","reason":null,'"$account}" ;;
      quota_reason) echo '{"allowance":{"weekly":1},' \\
        '"reason":"no_allowance",'"$account}" ;;
      version) echo '{"allowance":{"weekly":1},"reason":null,' \\
        '"schemaVersion":2}' ;;
      version_text) echo '{"allowance":{"weekly":1},"reason":null,' \\
        '"schemaVersion":"1"}' ;;
      malformed) echo '{"allowance":{"weekly":1},"reason":null' ;;
      plain) echo "No subscription allowance (api_key)" ;;
      empty) ;;
      null) echo null ;;
      fail) echo '{"allowance":{"weekly":1},"reason":null,'"$account}"
        exit 3 ;;
      *) exit "$mode" ;;
    esac ;;
  login)
    for fd in 0 1 2; do
      test -t "$fd" || echo "not a terminal: $fd" >> "$root/calls"
    done
    printf 'private-terminal-output\\r\\n'
    if [ -f "$root/muse-login-result" ]; then
      result=$(cat "$root/muse-login-result"); rm "$root/muse-login-result"
      exit "$result"
    fi
    touch "$HOME/muse-login" ;;
  "auth set --api-key-stdin")
    cat > /dev/null
    mkdir -p "${key%/*}"; echo stored > "$key" ;;
  logout) rm -f "$key" "$HOME/muse-login" ;;
  "--provider echo")
    mkdir -p "$HOME/.config/muse"
    printf '{"schema_version":1,"projects":{"%s":' "$PWD" \\
      > "$HOME/.config/muse/trust.json"
    echo '{"decision":"trusted"}}}' >> "$HOME/.config/muse/trust.json" ;;
  *) exit 2 ;;
esac
"""


class MuseTest(unittest.TestCase):
    """Muse is not offered yet (issues #1778 and #1782), so a copy of the
    runner offers it with its draft terms. Antigravity and Grok stay
    unavailable."""

    command = WizardTest.command
    called = WizardTest.called
    wizard = WizardTest.wizard
    selected = WizardTest.selected
    private = GrokTest.private

    def setUp(self):
        WizardTest.setUp(self)
        self.env["KAOIRO_TRIAL_HOST_FOLDER"] = FOLDER
        bin = self.root / "bin"
        shutil.copytree(RUNNER, bin)
        self.entry = bin / "standalone-runner"
        engines = bin / "engines.mjs"
        text = engines.read_text()
        old = f'judge: "{JUDGE}", unavailable }}'
        self.assertEqual(text.count(old), 1)
        engines.write_text(text.replace(old, f'judge: "{JUDGE}" }}'))
        # Acquisition itself is tested in standalone-acquire.test.mjs.
        (bin / "acquire.mjs").write_text(
            'import { appendFileSync } from "node:fs";\n'
            'appendFileSync(process.env.KAOIRO_TRIAL_ROOT + "/calls",\n'
            '  ["acquire", ...process.argv.slice(2)].join(" ") + "\\n");\n')
        arch = {"x86_64": "x64", "aarch64": "arm64"}[os.uname().machine]
        payload = self.root / f"engines/muse-1-linux-{arch}/payload/bin"
        payload.mkdir(parents=True)
        (payload / "muse").write_text(MUSE_CLI)
        (payload / "muse").chmod(0o755)
        self.status = self.root / "muse-status"
        self.trusted = f"muse\nmuse-trust={FOLDER}\n{JUDGE}\n"

    def muse_calls(self):
        return [line for line in self.called() if line.startswith("muse ")]

    def check(self, folder=FOLDER):
        env = {**self.env, "KAOIRO_TRIAL_HOST_FOLDER": folder}
        return subprocess.run(
            [self.entry, "check"], env=env, capture_output=True,
            timeout=60).returncode

    def hidden(self, screen):
        """Fail if the status output or a key reached the screen or a file.

        The trust record is allowed: only engine answers and this folder.
        """
        self.assertNotRegex(screen, MUSE_SECRET)
        # The fakes and the answer they are told to give hold these words.
        files = [path for path in self.root.rglob("*") if path.is_file() and
                 path.relative_to(self.root).parts[0] not in
                 ("bin", "engines", "muse-status", "muse-env")]
        for path in files:
            self.assertNotRegex(path.read_text(errors="replace"),
                                MUSE_SECRET, path)
        if self.choice.exists():
            for line in self.choice.read_text().splitlines():
                self.assertIn(line, ("manual", "codex", "muse",
                                     "muse-trust=" + FOLDER, JUDGE))

    start = [(ACCEPT, "y\r")] * 2
    muse = [(ENGINE, "n\r"), (CODEX, "n\r"), (MUSE, "\r"),
            (MUSE_TERMS, "y\r"), (MUSE_JUDGE, "y\r"), (MUSE_TRUST, "y\r")]

    def test_muse_alone_completes_with_trust_for_the_exact_folder(self):
        status, screen = self.wizard(
            *self.start, *self.muse, (MUSE_OPEN, "\r"), (KEEP, "\r"))
        self.assertEqual(status, 0, screen)
        self.assertIn(COMPLETE + "Muse.", screen)
        self.assertIn("kaoiro could not tell whether Muse is signed in.",
                      screen)
        self.assertIn("Muse is signed in.", screen)
        self.assertNotIn("Muse is not signed in", screen)
        # The setting and then the opt-in, which names the exact folder,
        # come after the consent.
        self.assertIn("\n  " + FOLDER + "\n", screen)
        self.assertLess(screen.index(
            "Muse needs your choice of its approval setting"),
            screen.index(MUSE_TERMS))
        self.assertLess(screen.index(MUSE_TERMS), screen.index(MUSE_JUDGE))
        self.assertLess(screen.index(MUSE_JUDGE),
                        screen.index("Muse trusts your shared folder"))
        self.assertLess(screen.index("Muse trusts your shared folder"),
                        screen.index(MUSE_TRUST))
        self.assertEqual(self.choice.read_text(), self.trusted)
        self.assertEqual(self.selected(), ["muse"])
        self.assertEqual(self.check(), 0)
        for other in (FOLDER + "/", "/host/Shared folder", "/host/other"):
            self.assertEqual(self.check(other), 78, other)
        called = self.called()
        self.assertIn("acquire install --root " + str(self.root) +
                      " --engine muse", called)
        self.assertEqual(self.muse_calls(), [
            "muse usage --json", "muse login", "muse usage --json"])
        # Neither Claude Code nor Codex starts, and no status is on a terminal.
        self.assertEqual(
            [line for line in called
             if not line.startswith(("muse ", "acquire ", "install"))], [])
        self.hidden(screen.replace("private-terminal-output", ""))
        self.private()

    def test_an_unselected_declined_or_untrusted_muse_keeps_other_paths(self):
        # Claude Code only, Muse not selected.
        status, screen = self.wizard(
            *self.start, (ENGINE, "\r"), (CODEX, "n\r"), (MUSE, "n\r"),
            (OPEN, "\r"), (KEEP, "\r"), (TERMS, "y\r"))
        self.assertEqual(status, 0, screen)
        self.assertEqual(self.choice.read_text(), "manual\n")
        self.assertEqual(self.selected(), ["claude-code"])
        # Codex only, Muse's consent declined: no trust question.
        status, screen = self.wizard(
            *self.start, (ENGINE, "n\r"), (CODEX, "\r"), (CODEX_TERMS, "y\r"),
            (MUSE, "\r"), (MUSE_TERMS, "n\r"), (CODEX_OPEN, "\r"),
            (KEEP, "\r"))
        self.assertEqual(status, 0, screen)
        self.assertNotIn("trusts your shared folder", screen)
        self.assertEqual(self.choice.read_text(), "codex\n")
        self.assertEqual(self.selected(), ["codex"])
        # Claude Code with Muse's trust declined: Muse is left out.
        status, screen = self.wizard(
            *self.start, (ENGINE, "\r"), (CODEX, "n\r"), (MUSE, "\r"),
            (MUSE_TERMS, "y\r"), (MUSE_JUDGE, "y\r"), (MUSE_TRUST, "\r"),
            (KEEP, "\r"),
            (TERMS, "y\r"))
        self.assertEqual(status, 0, screen)
        self.assertIn(COMPLETE + "Claude Code.", screen)
        self.assertEqual(self.choice.read_text(), "manual\n")
        self.assertEqual(self.selected(), ["claude-code"])
        self.assertEqual(self.muse_calls(), [])
        self.assertFalse(any("--engine muse" in line
                             for line in self.called()))
        # Only Muse, with its trust declined, leaves no engine.
        status, screen = self.wizard(
            *self.start, *self.muse[:-1], (MUSE_TRUST, "n\r"))
        self.assertEqual(status, 78, screen)
        self.assertIn("No engine selected", screen)
        self.assertEqual(self.check(), 78)

    def test_declining_the_setting_leaves_muse_out(self):
        """No other setting takes its place and no trust is asked."""
        status, screen = self.wizard(
            *self.start, (ENGINE, "\r"), (CODEX, "n\r"), (MUSE, "\r"),
            (MUSE_TERMS, "y\r"), (MUSE_JUDGE, "\r"), (OPEN, "\r"),
            (KEEP, "\r"), (TERMS, "y\r"))
        self.assertEqual(status, 0, screen)
        self.assertIn(COMPLETE + "Claude Code.", screen)
        self.assertNotIn("trusts your shared folder", screen)
        self.assertEqual(self.choice.read_text(), "manual\n")
        self.assertEqual(self.selected(), ["claude-code"])
        self.assertEqual(self.muse_calls(), [])
        self.assertFalse(any("--engine muse" in line
                             for line in self.called()))
        # Only Muse, with the setting declined, leaves no engine.
        status, screen = self.wizard(
            *self.start, *self.muse[:4], (MUSE_JUDGE, "n\r"))
        self.assertEqual(status, 78, screen)
        self.assertIn("No engine selected", screen)
        self.assertFalse(self.choice.exists())
        self.assertEqual(self.check(), 78)

    def test_each_setup_records_the_setting_only_when_chosen(self):
        """A later setup that declines leaves no earlier choice behind, and
        neither the wizard nor its sign-in passes an inherited value on."""
        env = {**self.env, "MUSE_DISABLE_APPROVAL_JUDGE": "1",
               "KAOIRO_MUSE_TRUST_WORKSPACE": "on"}
        status, screen = self.wizard(
            *self.start, *self.muse, (MUSE_OPEN, "\r"), (KEEP, "\r"),
            env=env)
        self.assertEqual(status, 0, screen)
        self.assertEqual(self.choice.read_text(), self.trusted)
        self.assertEqual(self.check(), 0)
        env_lines = (self.root / "muse-env").read_text().splitlines()
        self.assertEqual(set(env_lines), {"judge=unset"})
        self.assertEqual(len(env_lines), len(self.muse_calls()))
        status, screen = self.wizard(
            *self.start, (ENGINE, "\r"), (CODEX, "n\r"), (MUSE, "\r"),
            (MUSE_TERMS, "y\r"), (MUSE_JUDGE, "n\r"), (OPEN, "\r"),
            (KEEP, "\r"), (TERMS, "y\r"), env=env)
        self.assertEqual(status, 0, screen)
        self.assertEqual(self.choice.read_text(), "manual\n")
        self.assertEqual(self.selected(), ["claude-code"])
        self.assertEqual(self.check(), 0)

    def test_without_a_usable_folder_muse_is_left_out(self):
        for folder in (None, "", "host/shared folder"):
            with self.subTest(folder=folder):
                env = dict(self.env)
                env.pop("KAOIRO_TRIAL_HOST_FOLDER")
                if folder is not None:
                    env["KAOIRO_TRIAL_HOST_FOLDER"] = folder
                status, screen = self.wizard(
                    *self.start, *self.muse[:-1], env=env)
                self.assertEqual(status, 78, screen)
                self.assertIn("kaoiro cannot tell which folder Muse would "
                              "trust, so it does not use Muse.", screen)
                self.assertIn("No engine selected", screen)
                self.assertFalse(self.choice.exists())
        self.assertEqual(self.muse_calls(), [])

    def test_only_an_account_answer_completes(self):
        for mode in ("allowance", "no_allowance", "no_usage"):
            with self.subTest(mode=mode):
                self.choice.unlink(missing_ok=True)
                self.status.write_text(mode)
                status, screen = self.wizard(
                    *self.start, *self.muse, (KEEP, "\r"))
                self.assertEqual(status, 0, screen)
                self.assertEqual(self.choice.read_text(), self.trusted)
                self.hidden(screen)
        unknown = ("none", "api_key", "api_key_quota", "other", "no_reason",
                   "null_both", "list", "text_quota", "quota_reason",
                   "version", "version_text", "malformed", "plain", "empty",
                   "null", "fail", "5")
        for mode in unknown:
            with self.subTest(mode=mode):
                self.choice.unlink(missing_ok=True)
                self.status.write_text(mode)
                status, screen = self.wizard(
                    *self.start, *self.muse, (MUSE_OPEN, "\r"),
                    (MUSE_OPEN, "n\r"))
                self.assertEqual(status, 78, screen)
                self.assertNotIn(COMPLETE, screen)
                self.assertFalse(self.choice.exists())
                self.assertEqual(self.check(), 78)
                self.assertEqual(screen.count(
                    "kaoiro could not tell whether Muse is signed in."), 2)
                self.assertIn("could not confirm the Muse sign-in, so",
                              screen)
                self.assertNotIn("Muse is not signed in", screen)
                self.assertEqual(self.muse_calls()[-3:], [
                    "muse usage --json", "muse login", "muse usage --json"])
                self.hidden(screen.replace("private-terminal-output", ""))
                self.calls.unlink()

    def test_an_api_key_from_either_source_never_completes(self):
        (self.home / "muse-login").touch()
        path = [*self.start, *self.muse, (MUSE_OPEN, "\r"),
                (MUSE_OPEN, "n\r")]
        fake = "kaoiro-fake-not-a-secret"
        # A key in the environment wins over the saved sign-in.
        status, screen = self.wizard(
            *path, env={**self.env, "META_API_KEY": fake})
        self.assertEqual(status, 78, screen)
        self.assertFalse(self.choice.exists())
        self.assertEqual(screen.count(
            "kaoiro could not tell whether Muse is signed in."), 2)
        self.assertNotIn(fake, screen)
        self.hidden(screen.replace("private-terminal-output", ""))
        # So does a key saved with the CLI's own command.
        saved = subprocess.run(
            [self.entry, "cli", "muse", "auth", "set", "--api-key-stdin"],
            input=fake + "\n", text=True, env=self.env, capture_output=True,
            timeout=60)
        self.assertEqual(saved.returncode, 0, saved.stderr)
        status, screen = self.wizard(*path)
        self.assertEqual(status, 78, screen)
        self.assertFalse(self.choice.exists())
        self.hidden(screen.replace("private-terminal-output", ""))
        # Without a key, the account sign-in completes.
        self.assertEqual(subprocess.run(
            [self.entry, "cli", "muse", "logout"], env=self.env,
            capture_output=True, timeout=60).returncode, 0)
        status, screen = self.wizard(
            *self.start, *self.muse, (MUSE_OPEN, "\r"), (KEEP, "\r"))
        self.assertEqual(status, 0, screen)
        self.assertEqual(self.choice.read_text(), self.trusted)

    def test_a_trust_saved_by_muse_itself_changes_nothing(self):
        """Muse saves the trust accepted in its own CLI. kaoiro neither
        reads nor changes it: setup asks anyway and a refusal still leaves
        Muse out."""
        arch = {"x86_64": "x64", "aarch64": "arm64"}[os.uname().machine]
        workspace = self.root / "workspace"
        workspace.mkdir()
        subprocess.run(
            [self.root / f"engines/muse-1-linux-{arch}/payload/bin/muse",
             "--provider", "echo"],
            cwd=workspace, env={**self.env, "HOME": str(self.home)},
            check=True, timeout=60)
        saved = self.home / ".config/muse/trust.json"
        before, stamp = saved.read_bytes(), saved.stat().st_mtime_ns
        self.assertIn(f'"{workspace}":{{"decision":"trusted"}}'.encode(),
                      before)
        status, screen = self.wizard(
            *self.start, *self.muse[:-1], (MUSE_TRUST, "n\r"))
        self.assertEqual(status, 78, screen)
        self.assertIn("No engine selected", screen)
        status, screen = self.wizard(
            *self.start, (ENGINE, "\r"), (CODEX, "n\r"), (MUSE, "\r"),
            (MUSE_TERMS, "y\r"), (MUSE_JUDGE, "y\r"), (MUSE_TRUST, "n\r"),
            (OPEN, "\r"),
            (KEEP, "\r"), (TERMS, "y\r"))
        self.assertEqual(status, 0, screen)
        self.assertEqual(self.choice.read_text(), "manual\n")
        self.assertEqual(self.selected(), ["claude-code"])
        self.assertEqual(self.muse_calls(), ["muse --provider echo"])
        # Accepting records kaoiro's own answer for the launcher's path.
        status, screen = self.wizard(
            *self.start, *self.muse, (MUSE_OPEN, "\r"), (KEEP, "\r"))
        self.assertEqual(status, 0, screen)
        self.assertEqual(self.choice.read_text(), self.trusted)
        self.assertEqual(self.check(str(workspace)), 78)
        self.assertEqual((saved.read_bytes(), saved.stat().st_mtime_ns),
                         (before, stamp))

    def test_a_failing_muse_blocks_completion_of_every_engine(self):
        (self.home / "login").write_text("account\n")
        self.status.write_text("api_key")
        path = [*self.start, (ENGINE, "\r"), (CODEX, "n\r"), (MUSE, "\r"),
                (MUSE_TERMS, "y\r"), (MUSE_JUDGE, "y\r"),
                (MUSE_TRUST, "y\r"), (KEEP, "\r"),
                (TERMS, "y\r")]
        status, screen = self.wizard(*path, (MUSE_OPEN, "n\r"))
        self.assertEqual(status, 78, screen)
        self.assertFalse(self.choice.exists())
        self.assertEqual(self.selected(), ["claude-code", "muse"])
        self.assertEqual(self.check(), 78)
        self.status.unlink()
        status, screen = self.wizard(*path, (MUSE_OPEN, "\r"), (KEEP, "\r"))
        self.assertEqual(status, 0, screen)
        self.assertIn(COMPLETE + "Claude Code, Muse.", screen)
        self.assertEqual(self.choice.read_text(), "manual\n" + self.trusted)
        self.assertEqual(self.check(), 0)

    def test_eof_interrupt_and_cancelled_login_never_complete(self):
        path = [*self.start, *self.muse, (MUSE_OPEN, "\r"), (KEEP, None)]
        for index in (4, 5, 6, 7, 8, 9):
            for answer in ("\x03", "\x04"):
                with self.subTest(index=index, answer=answer):
                    (self.home / "muse-login").unlink(missing_ok=True)
                    status, screen = self.wizard(
                        *path[:index], (path[index][0], answer))
                    self.assertEqual(status, 130, screen)
                    self.assertFalse(self.choice.exists())
                    self.assertEqual(self.check(), 78)
        # An interrupted status or login stops with the same status.
        for name, steps in (("muse-status", path[:8]),
                            ("muse-login-result", path[:9])):
            with self.subTest(child=name):
                (self.home / "muse-login").unlink(missing_ok=True)
                (self.root / name).write_text("130")
                status, screen = self.wizard(*steps)
                self.assertEqual(status, 130, screen)
                self.assertFalse(self.choice.exists())
                (self.root / name).unlink(missing_ok=True)
        # A login that fails or saves nothing asks again and never completes.
        (self.home / "muse-login").unlink(missing_ok=True)
        (self.root / "muse-login-result").write_text("1")
        status, screen = self.wizard(*path[:9], (MUSE_OPEN, "n\r"))
        self.assertEqual(status, 78, screen)
        self.assertFalse(self.choice.exists())
        self.assertNotIn("not a terminal", "\n".join(self.called()))
        # The existing sign-in survives every stop.
        (self.home / "muse-login").touch()
        status, screen = self.wizard(*path[:8], (KEEP, "\r"))
        self.assertEqual(status, 0, screen)
        self.assertTrue((self.home / "muse-login").exists())


CONSENTS = Path(__file__).resolve().parent / "fixtures/trial-consents"
# The operator approved these bytes: the consent screen from its header to
# the hint, with one final newline. en-codex.txt is the Q372 approval file.
# <lang>-manual.txt holds the Claude Code billing terms and their question,
# and <lang>-preamble.txt the preamble before the first consent. The
# Japanese files and both preambles are the Q381 approval files.
APPROVED = {
    "en-consent-1.txt":
        "35ca50885fac952658bf746efb7a5739811b67ed24e75199e42c71248ee10ee6",
    "en-consent-2.txt":
        "2c95abf06856b0f86ebdc9adfabd07634cc14e632f880c9e6fd1e823a8cfe4f4",
    "en-codex.txt":
        "516f68d06941570dac40fe0ba2a10c8290fccd3ec1c142c810bd8430b924dda5",
    "en-manual.txt":
        "be5c9bad55fdea716991d5901be58975ae08cee32f2872e854d02b7c00276a49",
    "en-preamble.txt":
        "4cf3dc75c1d0db4aa9978587a86e68d81c4a1897139142f8b8f0dcb30b850dfa",
    "ja-consent-1.txt":
        "7f4b8675616ef07afa47e00edf9c4aa05e3d55c101ff1e8d925f7caa7b8de3a4",
    "ja-consent-2.txt":
        "1e1bc3cc947ec4f2a75cbe05571334651303b82306ad35b7ad9a63dee8535251",
    "ja-codex.txt":
        "5f4e5344d1e2321d74ac3a1abc8b93e5c708ffcd9459b5ec09e44f33b11fdd5c",
    "ja-manual.txt":
        "f180a6278490f53ca81f0364c50686a0c393577847b9eb209a21f519cb04257b",
    "ja-preamble.txt":
        "6e68271b8720230a51f834b53b97e013effd066da749ef4a6aac77a21bcd9ae2",
}
SCREENS = {
    language: tuple(f"{language}-{name}.txt" for name in (
        "preamble", "consent-1", "consent-2", "codex", "manual"))
    for language in ("en", "ja")
}


def message(language, key, *args):
    """Read one wizard message from the catalogs the wizard itself uses."""
    script = (
        "const { tables, translator } = await import(process.argv[1]);"
        "const [language, key, ...args] = process.argv.slice(2);"
        "process.stdout.write(translator(tables[language])(key, "
        "...args.map(a => /^[0-9]+$/.test(a) ? Number(a) : a)));")
    return subprocess.run(
        ["node", "--input-type=module", "-e", script,
         (RUNNER / "i18n.mjs").as_uri(), language, key, *map(str, args)],
        capture_output=True, text=True, check=True).stdout


class LanguageTest(unittest.TestCase):
    """The wizard follows KAOIRO_LANG only and keeps the approved texts."""

    setUp = WizardTest.setUp
    command = WizardTest.command
    finished = WizardTest.finished
    wizard = WizardTest.wizard

    def language_env(self, language):
        return self.env | {"KAOIRO_LANG": language}

    def consent_regions(self, language, screen, steps):
        """Cut the preamble and each consent screen and normalize them.

        The preamble runs from the end of the intro to the newline before the
        first consent's header; its one final newline is kept. A consent runs
        from the end of the previous output (the preamble, or the echo of the
        previous answer) to the end of the question's hint. The
        terminal's carriage returns and CSI sequences are dropped, so a
        change that only adds those is not caught; every printed character
        is. The prompt pattern stops at the hint's first space, so the rest
        of that line must be exactly the echo of the answer sent.
        """
        intro = message(language, "intro", 2) + "\n"
        self.assertEqual(screen.count(intro), 1, screen)
        header = "\n" + message(language, "consentHeader", 1, 2,
                                 message(language, "consentSharedTitle"))
        self.assertEqual(screen.count(header), 1, screen)
        start = screen.index(intro) + len(intro)
        boundary = screen.index(header, start)
        preamble = screen[start:boundary]
        self.assertTrue(preamble.startswith("\n") and
                        not preamble.startswith("\n\n"), repr(preamble))
        regions = [preamble[1:]]
        starts = [boundary]
        for previous in (0, 3, 5):
            starts.append(screen.index("\n", self.prompts[previous]) + 1)
        for start, index in zip(starts, (0, 1, 4, 6)):
            end = self.prompts[index]
            echo = screen[end:screen.index("\n", end)]
            self.assertEqual(echo, steps[index][1].rstrip("\r"), repr(echo))
            region = screen[start:end]
            self.assertTrue(region.startswith("\n") and
                            not region.startswith("\n\n"), repr(region))
            self.assertTrue(region.endswith("] ") and
                            not region.endswith("]  "), repr(region))
            regions.append(region[1:-1] + "\n")
        return regions

    def steps(self, language):
        ask = {name: message(language, key, *args) for name, key, *args in (
            ("accept", "consentQuestion"),
            ("engine", "useEngine", "Claude Code"),
            ("codex", "useEngine", "Codex"), ("codex_terms", "codexQuestion"),
            ("keep", "useSignIn"), ("terms", "manualQuestion"))}
        return [(ask["accept"], "y\r"), (ask["accept"], "y\r"),
                (ask["engine"], "\r"),
                (ask["codex"], "\r"), (ask["codex_terms"], "n\r"),
                (ask["keep"], "\r"), (ask["terms"], "y\r")]

    def test_consent_screens_match_the_approved_bytes(self):
        for name, digest in APPROVED.items():
            data = (CONSENTS / name).read_bytes()
            self.assertEqual(hashlib.sha256(data).hexdigest(), digest, name)
        for language, names in SCREENS.items():
            with self.subTest(language=language):
                self.finished()
                steps = self.steps(language)
                status, screen = self.wizard(
                    *steps, env=self.language_env(language))
                self.assertEqual(status, 0, screen)
                for region, name in zip(
                        self.consent_regions(language, screen, steps), names):
                    expected = (CONSENTS / name).read_text()
                    self.assertTrue(expected.endswith("\n") and
                                    not expected.endswith("\n\n"), name)
                    self.assertEqual(region, expected, name)

    def test_japanese_screen(self):
        self.finished()
        status, screen = self.wizard(
            *self.steps("ja"), env=self.language_env("ja"))
        self.assertEqual(status, 0, screen)
        self.assertIn(message("ja", "intro", 2), screen)
        self.assertIn(message("ja", "complete", "Claude Code"), screen)
        self.assertRegex(screen, "Grok +" + message("ja", "engineUnavailable"))

    def test_the_container_locale_is_not_read(self):
        status, screen = self.wizard(
            (ACCEPT, "n\r"), env=self.env | {"LANG": "ja_JP.UTF-8",
                                             "LC_ALL": "ja_JP.UTF-8"})
        self.assertEqual(status, 78, screen)
        self.assertIn(message("en", "intro", 2), screen)

    def test_only_listed_answers_are_accepted(self):
        status, screen = self.wizard(
            *[(message("ja", "consentQuestion"), answer)
              for answer in ("はい\r", "ｙ\r", "n\r")],
            env=self.language_env("ja"))
        self.assertEqual(status, 78, screen)
        self.assertEqual(len(self.prompts), 3)
        self.assertEqual(self.command("check"), 78)


# Drafts for the operator's approval (issue #1782), not approved yet: the
# Grok and Muse screens from the terms to the hint, with one final newline,
# the setting's question, the trust screen for FOLDER, and the guide's help
# from "### Grok" to the line before the next "## " heading. The approval
# names these files and hashes, and the owner's acceptance test is bound to
# the same hashes. Any change to the bytes needs both again.
DRAFTS = {
    "en-grok.txt":
        "03eb7dc211c7c748ecf528db19b9c5d615724f8177284fa7b54ed6ac8adb3448",
    "en-muse.txt":
        "9391577cbc3c7096444ba22c080b9cbbc8c45420d389fc3a3919014a7df399de",
    "en-muse-setting.txt":
        "659da7cb292c2daa307cd006e38e06216414553e5ad2b93905ba076062fa745e",
    "en-muse-trust.txt":
        "704ac2268c2a12900a1480070f16921f0b3a0f0f811e1d8f001c99817504d9c4",
    "ja-grok.txt":
        "e04ad2d7404959a6812135c224298d17879fd98760d3ff3717c550c99c7ef93d",
    "ja-muse.txt":
        "74c8d1a27fc04563a9225b6217dad9eb22c88165230e793a53f00ec529bee34e",
    "ja-muse-setting.txt":
        "bde001d62f2ce53974763da3d6f5acbe4d49ffeefbc95de59ca9fadee9ffe962",
    "ja-muse-trust.txt":
        "1d4a4a6e3c10533b58fd851adeddf204b1f9e9c99475099fdd1aba6b307a3cea",
    "en-help.txt":
        "0f1d8115054b64667ef9a6e71df434217ff2a7e86a6bdc0e490469df2b5164e7",
}
GUIDE = RUNNER.parents[1] / "docs/operations/standalone-trial.md"


class DraftTest(unittest.TestCase):
    """A copy of the runner offers Grok and Muse with their draft texts."""

    command = WizardTest.command
    wizard = WizardTest.wizard

    def setUp(self):
        WizardTest.setUp(self)
        self.env["KAOIRO_TRIAL_HOST_FOLDER"] = FOLDER
        bin = self.root / "bin"
        shutil.copytree(RUNNER, bin)
        self.entry = bin / "standalone-runner"
        engines = bin / "engines.mjs"
        text = engines.read_text()
        for old in ('consent: "grok", unavailable }',
                    f'judge: "{JUDGE}", unavailable }}'):
            self.assertEqual(text.count(old), 1)
            text = text.replace(old, old.replace(", unavailable", ""))
        engines.write_text(text)

    def region(self, screen, previous, index):
        """The output after the echo of one answer to the end of the next
        question's hint, as consent_regions cuts it."""
        start = screen.index("\n", self.prompts[previous]) + 1
        region = screen[start:self.prompts[index]]
        if region.startswith("\n"):
            region = region[1:]
        self.assertFalse(region.startswith("\n"), repr(region))
        self.assertTrue(region.endswith("] ") and
                        not region.endswith("]  "), repr(region))
        return region[:-1] + "\n"

    def test_grok_and_muse_screens_match_the_draft_bytes(self):
        for name, digest in DRAFTS.items():
            data = (CONSENTS / name).read_bytes()
            self.assertEqual(hashlib.sha256(data).hexdigest(), digest, name)
        for language in ("en", "ja"):
            with self.subTest(language=language):
                ask = lambda key, *args: message(language, key, *args)
                accept = ask("consentQuestion")
                steps = [
                    (accept, "y\r"), (accept, "y\r"),
                    (ask("useEngine", "Claude Code"), "n\r"),
                    (ask("useEngine", "Codex"), "n\r"),
                    (ask("useEngine", "Grok"), "y\r"),
                    (ask("grokQuestion"), "n\r"),
                    (ask("useEngine", "Muse"), "y\r"),
                    (ask("museQuestion"), "y\r"),
                    (ask("museJudgeQuestion"), "y\r"),
                    (ask("trustQuestion", "Muse"), "n\r")]
                status, screen = self.wizard(
                    *steps, env={**self.env, "KAOIRO_LANG": language})
                self.assertEqual(status, 78, screen)
                for name, previous, index in (
                        ("grok", 4, 5), ("muse", 6, 7),
                        ("muse-setting", 7, 8), ("muse-trust", 8, 9)):
                    expected = (CONSENTS / f"{language}-{name}.txt") \
                        .read_text()
                    self.assertEqual(self.region(screen, previous, index),
                                     expected, name)
                self.assertEqual(self.command("check"), 78)

    def test_the_guide_matches_the_draft_help(self):
        guide = GUIDE.read_text()
        start = guide.index("\n### Grok\n") + 1
        end = guide.index("\n\n## ", start) + 1
        self.assertEqual(guide[start:end],
                         (CONSENTS / "en-help.txt").read_text())


if __name__ == "__main__":
    unittest.main()
