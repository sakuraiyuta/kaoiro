import codecs
import errno
import hashlib
import itertools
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
import termios
import time
import unittest

RUNNER = Path(__file__).resolve().parents[2] / "standalone/runner"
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
STOPPED_EARLY = "Setup was stopped before the end. Finished sign-ins are\nkept."
PROMPT = re.compile(r"([^\n]*\?) \[([yY])/([nN])\] ")

COUNTER = re.compile(r"^\((\d+)/(\d+)\) (.+)$", re.MULTILINE)


def counters(screen):
    """The step lines of a wizard screen, as (number, total, title)."""
    return [(int(number), int(total), title)
            for number, total, title in COUNTER.findall(screen)]


def assert_counters(test, screen, offered, chosen=None, done=0):
    """Check the step numbers of one wizard screen (issue #1806).

    The numbers run on from done + 1 without a gap, a total never grows and
    what is left after a step never grows. The first total assumes every
    offered engine: done + 4 steps + a sign-in for each + the start. A run
    that completed (chosen is the number of engines it kept) also ends on
    N/N, and its total is what the chosen engines leave. A run that stopped
    passes chosen=None.
    """
    found = counters(screen)
    test.assertTrue(found, screen)
    numbers = [number for number, _, _ in found]
    test.assertEqual(numbers, list(range(done + 1, done + 1 + len(found))),
                     found)
    totals = [total for _, total, _ in found]
    test.assertEqual(totals, sorted(totals, reverse=True), found)
    left = [total - number for number, total, _ in found]
    test.assertEqual(left, sorted(left, reverse=True), found)
    test.assertEqual(totals[0], done + 5 + offered, found)
    if chosen is not None:
        test.assertEqual(numbers[-1], totals[-1], found)
        test.assertEqual(totals[-1], done + 5 + chosen, found)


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


def set_available(bin, ids):
    """Make exactly these engines available in a copy of the runner,
    whichever of them the trial offers. Importing the copy proves it."""
    engines = bin / "engines.mjs"
    engines.write_text(engines.read_text() + f"""
for (const engine of engines) {{
  if ({json.dumps(ids)}.includes(engine.id)) delete engine.unavailable;
  else engine.unavailable = unavailable;
}}
""")
    found = node_json(
        "const { engines } = await import(process.argv[1]);"
        "console.log(JSON.stringify(engines.filter(engine =>"
        " !engine.unavailable).map(engine => engine.id)));", engines.as_uri())
    if sorted(found) != sorted(ids):
        raise AssertionError(f"available: {found}, expected: {ids}")


class WizardTest(unittest.TestCase):
    """Each class runs a copy of the runner with only its `engines`
    available."""

    engines = ["claude-code", "codex"]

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
        # The pages are read without their color, which every test turns on.
        self.env = {**os.environ, "TMPDIR": temp.name, "TERM": "xterm",
                    "KAOIRO_COLOR": "1",
                    "KAOIRO_TRIAL_STATE": temp.name,
                    "KAOIRO_TRIAL_ROOT": temp.name}
        self.env.pop("KAOIRO_LANG", None)
        self.env.pop("KAOIRO_STEPS_DONE", None)
        bin = self.root / "bin"
        shutil.copytree(RUNNER, bin)
        set_available(bin, self.engines)
        self.entry = bin / "standalone-runner"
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
                    self.assertEqual(STOPPED_EARLY in screen, expected == 130)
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
        self.assertLess(screen.index("without its command sandbox"),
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
    """Grok with its approved terms. Antigravity and Muse are unavailable."""

    engines = ["claude-code", "codex", "grok"]
    command = WizardTest.command
    called = WizardTest.called
    wizard = WizardTest.wizard
    selected = WizardTest.selected

    def setUp(self):
        WizardTest.setUp(self)
        bin = self.entry.parent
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
        assert_counters(self, screen, offered=3, chosen=1)
        self.assertIn("Grok is not signed in.", screen)
        self.assertIn("Grok is signed in.", screen)
        self.assertLess(screen.index("Grok decides when to ask;"),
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
        assert_counters(self, screen, offered=3, chosen=1)
        self.assertEqual(self.choice.read_text(), "manual\n")
        self.assertEqual(self.selected(), ["claude-code"])
        # Codex only, Grok's consent declined.
        status, screen = self.wizard(
            *self.start, (ENGINE, "n\r"), (CODEX, "\r"), (CODEX_TERMS, "y\r"),
            (GROK, "\r"), (GROK_TERMS, "\r"), (CODEX_OPEN, "\r"),
            (KEEP, "\r"))
        self.assertEqual(status, 0, screen)
        self.assertIn(COMPLETE + "Codex.", screen)
        assert_counters(self, screen, offered=3, chosen=1)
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
        assert_counters(self, screen, offered=3)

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
MUSE_JUDGE_TERMS = "The provider's automatic judge may allow or refuse"
MUSE_JUDGE = "Turn off the automatic judge?"
JUDGE_ON = "muse-approval-judge-enabled-v2"
JUDGE_OFF = "muse-approval-judge-disabled-v2"
MUSE_TRUST_TERMS = "Muse will trust this shared folder"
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
    """Muse with its approved terms. Antigravity and Grok are unavailable."""

    engines = ["claude-code", "codex", "muse"]
    command = WizardTest.command
    called = WizardTest.called
    wizard = WizardTest.wizard
    selected = WizardTest.selected
    private = GrokTest.private

    def setUp(self):
        WizardTest.setUp(self)
        self.env["KAOIRO_TRIAL_HOST_FOLDER"] = FOLDER
        bin = self.entry.parent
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
        # What `muse`, which turns the judge off, records.
        self.trusted = f"muse\nmuse-trust={FOLDER}\n{JUDGE_OFF}\n"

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
                                     "muse-trust=" + FOLDER, JUDGE_OFF))

    start = [(ACCEPT, "y\r")] * 2
    muse = [(ENGINE, "n\r"), (CODEX, "n\r"), (MUSE, "\r"),
            (MUSE_TERMS, "y\r"), (MUSE_JUDGE, "y\r"), (MUSE_TRUST, "y\r")]

    def test_muse_alone_completes_with_trust_for_the_exact_folder(self):
        status, screen = self.wizard(
            *self.start, *self.muse, (MUSE_OPEN, "\r"), (KEEP, "\r"))
        self.assertEqual(status, 0, screen)
        self.assertIn(COMPLETE + "Muse.", screen)
        assert_counters(self, screen, offered=3, chosen=1)
        self.assertIn("kaoiro could not tell whether Muse is signed in.",
                      screen)
        self.assertIn("Muse is signed in.", screen)
        self.assertNotIn("Muse is not signed in", screen)
        # The setting and then the opt-in, which names the exact folder,
        # come after the consent.
        self.assertIn("\n  " + FOLDER + "\n", screen)
        self.assertLess(screen.index("Muse decides when to ask;"),
                        screen.index(MUSE_TERMS))
        self.assertLess(screen.index(MUSE_TERMS),
                        screen.index(MUSE_JUDGE_TERMS))
        self.assertLess(screen.index(MUSE_JUDGE_TERMS),
                        screen.index(MUSE_JUDGE))
        self.assertLess(screen.index(MUSE_JUDGE),
                        screen.index(MUSE_TRUST_TERMS))
        self.assertLess(screen.index(MUSE_TRUST_TERMS),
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
        # Codex only, Muse's consent declined: neither later question.
        status, screen = self.wizard(
            *self.start, (ENGINE, "n\r"), (CODEX, "\r"), (CODEX_TERMS, "y\r"),
            (MUSE, "\r"), (MUSE_TERMS, "n\r"), (CODEX_OPEN, "\r"),
            (KEEP, "\r"))
        self.assertEqual(status, 0, screen)
        self.assertNotIn(MUSE_JUDGE_TERMS, screen)
        self.assertNotIn(MUSE_TRUST_TERMS, screen)
        self.assertEqual(self.choice.read_text(), "codex\n")
        self.assertEqual(self.selected(), ["codex"])
        # Claude Code with Muse's trust declined: Muse is left out.
        status, screen = self.wizard(
            *self.start, (ENGINE, "\r"), (CODEX, "n\r"), (MUSE, "\r"),
            (MUSE_TERMS, "y\r"), (MUSE_JUDGE, "\r"), (MUSE_TRUST, "\r"),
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

    def test_every_judge_answer_keeps_muse_and_is_recorded(self):
        """Enter means no. Each setup replaces the earlier answer, and
        neither the wizard nor its sign-in passes an inherited value on."""
        env = {**self.env, "MUSE_DISABLE_APPROVAL_JUDGE": "1",
               "KAOIRO_MUSE_TRUST_WORKSPACE": "on"}
        (self.home / "muse-login").touch()
        for answer, line in (("y\r", JUDGE_OFF), ("n\r", JUDGE_ON),
                             ("yes\r", JUDGE_OFF), ("\r", JUDGE_ON)):
            with self.subTest(answer=answer):
                status, screen = self.wizard(
                    *self.start, *self.muse[:4], (MUSE_JUDGE, answer),
                    (MUSE_TRUST, "y\r"), (KEEP, "\r"), env=env)
                self.assertEqual(status, 0, screen)
                self.assertIn(COMPLETE + "Muse.", screen)
                assert_counters(self, screen, offered=3, chosen=1)
                self.assertEqual(self.choice.read_text(),
                                 f"muse\nmuse-trust={FOLDER}\n{line}\n")
                self.assertEqual(self.selected(), ["muse"])
                self.assertEqual(self.check(), 0)
        env_lines = (self.root / "muse-env").read_text().splitlines()
        self.assertEqual(set(env_lines), {"judge=unset"})
        self.assertEqual(len(env_lines), len(self.muse_calls()))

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
# The operator approved these bytes: the Claude Code billing terms from their
# first line to the question's hint, with one final newline.
APPROVED = {
    "en-manual.txt":
        "be5c9bad55fdea716991d5901be58975ae08cee32f2872e854d02b7c00276a49",
    "ja-manual.txt":
        "f180a6278490f53ca81f0364c50686a0c393577847b9eb209a21f519cb04257b",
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
    """The wizard follows KAOIRO_LANG only and shows the fixture texts."""

    engines = WizardTest.engines
    setUp = WizardTest.setUp
    command = WizardTest.command
    finished = WizardTest.finished
    wizard = WizardTest.wizard

    def language_env(self, language):
        return self.env | {"KAOIRO_LANG": language}

    def consent_regions(self, language, screen, steps):
        """Cut the preamble and each consent screen and normalize them.

        The wizard here starts without KAOIRO_STEPS_DONE, so its intro ends
        with the sentence about the step total. The preamble runs from the
        end of the intro to the newline before the first consent's header
        (its number and title); its one final newline is kept. A consent runs
        from the end of the previous output (the preamble, or the echo of the
        previous answer) to the end of the question's hint. The
        terminal's carriage returns and CSI sequences are dropped, so a
        change that only adds those is not caught; every printed character
        is. The prompt pattern stops at the hint's first space, so the rest
        of that line must be exactly the echo of the answer sent.

        Each consent's first line starts with its step number, which is
        removed from that one line only and kept in self.counters.
        """
        intro = (message(language, "intro", 2) + "\n" +
                 message(language, "stepsNote") + "\n")
        self.assertEqual(screen.count(intro), 1, screen)
        header = re.compile(r"\n\(\d+/\d+\) " + re.escape(
            message(language, "consentSharedTitle")) + "\n")
        self.assertEqual(len(header.findall(screen)), 1, screen)
        start = screen.index(intro) + len(intro)
        boundary = header.search(screen, start).start()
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
        self.counters = []
        for index in (1, 2):
            number = re.match(r"\((\d+)/(\d+)\) ", regions[index])
            self.assertIsNotNone(number, regions[index])
            self.counters.append(number.groups())
            regions[index] = regions[index][number.end():]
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

    def test_consent_screens_match_the_fixture_bytes(self):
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
                regions = self.consent_regions(language, screen, steps)
                # Claude Code only (Codex is declined): 7 steps at the start.
                self.assertEqual(self.counters, [("1", "7"), ("2", "7")])
                for region, name in zip(regions, names):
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
        # An object of JavaScript has names like the last two from the start.
        refused = ("はい", "ｙ", "ye", "yess", "constructor", "__proto__")
        status, screen = self.wizard(
            *[(message("ja", "consentQuestion"), answer + "\r")
              for answer in (*refused, "n")],
            env=self.language_env("ja"))
        self.assertEqual(status, 78, screen)
        self.assertEqual(len(self.prompts), len(refused) + 1)
        self.assertEqual(screen.count(message("ja", "yesNoOnly")),
                         len(refused))
        self.assertEqual(self.command("check"), 78)


STEPS = RUNNER / "steps.mjs"
ENGINE_IDS = ["claude-code", "codex", "antigravity", "grok", "muse"]


def node_json(script, *args):
    """Run a module script that prints one JSON value."""
    return json.loads(subprocess.run(
        ["node", "--input-type=module", "-e", script, *args],
        capture_output=True, text=True, check=True).stdout)


class StepNumberTest(unittest.TestCase):
    """Every step starts with its number and the total only shrinks (issue
    #1806). The steps are defined in steps.mjs."""

    engines = WizardTest.engines
    setUp = WizardTest.setUp
    command = WizardTest.command
    finished = WizardTest.finished
    wizard = WizardTest.wizard

    def test_every_selection_of_the_five_engines_keeps_the_numbers_honest(self):
        # The wizard's own order of calls: three steps, then the choice, then
        # a download, a sign-in for each chosen engine and the start.
        found = node_json(
            "const { createSteps } = await import(process.argv[1]);"
            "const ids = JSON.parse(process.argv[2]);"
            "const offered = ids.map(id => ({ id }));"
            "const out = [];"
            "for (const done of [0, 1]) for (let mask = 1; mask < 32; mask++) {"
            "  const chosen = ids.filter((_, i) => mask & (1 << i));"
            "  const steps = createSteps(done, offered);"
            "  const labels = [steps.next('risk-shared'),"
            "    steps.next('risk-network'), steps.next('engines')];"
            "  steps.keep(chosen);"
            "  labels.push(steps.next('download'));"
            "  for (const id of chosen) labels.push(steps.next('signin:' + id));"
            "  labels.push(steps.next('start'));"
            "  out.push({ done, chosen, labels });"
            "}"
            "process.stdout.write(JSON.stringify(out));",
            STEPS.as_uri(), json.dumps(ENGINE_IDS))
        self.assertEqual(len(found), 62)
        for case in found:
            done, chosen = case["done"], case["chosen"]
            pairs = [tuple(map(int, re.fullmatch(r"\((\d+)/(\d+)\)", label)
                               .groups())) for label in case["labels"]]
            numbers = [number for number, _ in pairs]
            totals = [total for _, total in pairs]
            with self.subTest(done=done, chosen=chosen):
                self.assertEqual(
                    numbers, list(range(done + 1, done + 1 + len(pairs))))
                self.assertEqual(totals, sorted(totals, reverse=True))
                left = [total - number for number, total in pairs]
                self.assertEqual(left, sorted(left, reverse=True))
                # Everything is assumed until the choice, then what is left.
                self.assertEqual(totals[0], done + 5 + len(ENGINE_IDS))
                self.assertEqual(numbers[-1], totals[-1])
                self.assertEqual(totals[-1], done + 5 + len(chosen))

    def test_a_step_that_is_not_next_is_refused(self):
        run = subprocess.run(
            ["node", "--input-type=module", "-e",
             "const { createSteps } = await import(process.argv[1]);"
             "createSteps(0, [{ id: 'codex' }]).next('download');",
             STEPS.as_uri()], capture_output=True, text=True)
        self.assertNotEqual(run.returncode, 0)
        self.assertIn("step download is not next", run.stderr)

    def sequence(self, language, selection, done):
        """The step lines that a setup of `selection` must print."""
        names = {"claude": "Claude Code", "codex": "Codex"}
        kept = [names[engine] for engine in selection]
        titles = [message(language, key) for key in (
            "consentSharedTitle", "consentNetworkTitle", "enginesHeading",
            "downloadHeading")]
        titles += [message(language, "signInHeading", name) for name in kept]
        titles.append(message(language, "startHeading"))
        last = done + 5 + len(kept)
        return [(done + index + 1, done + 7 if index < 3 else last, title)
                for index, title in enumerate(titles)]

    def answers(self, language, selection):
        ask = {name: message(language, key, *args) for name, key, *args in (
            ("accept", "consentQuestion"),
            ("engine", "useEngine", "Claude Code"),
            ("codex", "useEngine", "Codex"), ("codex_terms", "codexQuestion"),
            ("codex_open", "openSignIn", "Codex"), ("keep", "useSignIn"),
            ("terms", "manualQuestion"))}
        claude = [(ask["keep"], "\r"), (ask["terms"], "y\r")]
        codex = [(ask["codex_open"], "\r"), (ask["keep"], "\r")]
        accepted = [(ask["codex"], "\r"), (ask["codex_terms"], "y\r")]
        return [(ask["accept"], "y\r")] * 2 + {
            "both": [(ask["engine"], "\r"), *accepted, *claude, *codex],
            "claude": [(ask["engine"], "\r"), (ask["codex"], "n\r"), *claude],
            "claude, codex declined at its terms": [
                (ask["engine"], "\r"), (ask["codex"], "\r"),
                (ask["codex_terms"], "n\r"), *claude],
            "codex": [(ask["engine"], "n\r"), *accepted, *codex],
        }[selection]

    def test_the_real_wizard_numbers_each_choice_in_both_languages(self):
        selections = {
            "both": ["claude", "codex"], "claude": ["claude"],
            "claude, codex declined at its terms": ["claude"],
            "codex": ["codex"]}
        for language in ("en", "ja"):
            for done in (0, 1):
                for selection, kept in selections.items():
                    with self.subTest(language=language, done=done,
                                      selection=selection):
                        # A fresh trial: a run leaves its selection behind.
                        self.setUp()
                        self.finished()
                        env = self.env | {"KAOIRO_LANG": language,
                                          "KAOIRO_STEPS_DONE": str(done)}
                        status, screen = self.wizard(
                            *self.answers(language, selection), env=env)
                        self.assertEqual(status, 0, screen)
                        expected = self.sequence(language, kept, done)
                        self.assertEqual(counters(screen), expected, screen)
                        assert_counters(self, screen, offered=2,
                                        chosen=len(kept), done=done)
                        # One heading for each step, whichever path it took,
                        # and no second one without its number.
                        lines = screen.split("\n")
                        for _, _, title in expected:
                            shown = [line for line in lines if line == title
                                     or re.fullmatch(r"\(\d+/\d+\) " +
                                                     re.escape(title), line)]
                            self.assertEqual(len(shown), 1, (title, shown))
                        # The sentence about the total is the wizard's only
                        # when the launcher did not number its folder question.
                        note = message(language, "stepsNote")
                        self.assertEqual(screen.count(note), 0 if done else 1)

    def test_a_stop_keeps_the_numbers_honest(self):
        status, screen = self.wizard((ACCEPT, "y\r"), (ACCEPT, "n\r"))
        self.assertEqual(status, 78, screen)
        assert_counters(self, screen, offered=2)
        self.assertEqual([n for n, _, _ in counters(screen)], [1, 2])

    def test_only_0_and_1_count_as_the_launchers_steps(self):
        values = {"0": 0, "1": 1, "2": 0, "9": 0, "01": 0, "-1": 0, "x": 0,
                  "": 0, "100": 0, " 1": 0}
        for value, done in (*values.items(), (None, 0)):
            with self.subTest(value=value):
                env = dict(self.env)
                if value is not None:
                    env["KAOIRO_STEPS_DONE"] = value
                status, screen = self.wizard((ACCEPT, "n\r"), env=env)
                self.assertEqual(status, 78, screen)
                self.assertEqual(counters(screen)[0][:2],
                                 (done + 1, done + 7), screen)
                self.assertNotIn("NaN", screen)


# The operator approved the text of every file here: issue #1788 for all but
# the first line of the four consents (issue #1806), the four Muse terms and
# setting files, the two Muse trust files and one word of ja-grok.txt (issue
# #1805), the two *-antigravity-personal.txt files (issue #1803), and
# en-help.txt and the two *-download.txt files (issue #1752). The preamble runs
# from its first line to its last. A consent, an engine's terms, its setting
# and the trust screen for FOLDER run from the header or the terms to the
# question's hint. en-help.txt is the guide's section on the engines that setup
# acquires, and *-download.txt names two engines. Each file ends with one
# newline. The owner's acceptance test is bound to the same hashes. Any change
# to the bytes needs a new approval and that test again.
DRAFTS = {
    "en-preamble.txt":
        "3b107846c6b54d43d22e14e5e35487b4e6bd22dbf4b67b2ed245b2f34ee8d174",
    "en-consent-1.txt":
        "d65fd55052477172a9af5063efc239a9db1225165acbec1da020b3c433f346a2",
    "en-consent-2.txt":
        "a5496121ba38171978c392d3a5da0bebcaafb84d1e395db7c1ffad3464a9d247",
    "en-codex.txt":
        "57080fceaa2fce05a4bae14db8c5929ef21e844f81ce95ec34a171084e88792b",
    "en-grok.txt":
        "4a4223a05a6bc11dd88f71f7528ed35665fcde57b78445db10dcd51e5b7d3cb8",
    "en-muse.txt":
        "ce3abba72243dd62590017b858468b0111293361019a36f533fcfa72af603404",
    "en-muse-setting.txt":
        "70de30082e83f8ba4aa4c3ac036bb7d8d78414eb2bcdd191a13ece1be5a7e887",
    "en-muse-trust.txt":
        "d36351e8636f3e90f32597c272022adbd9e7fde2cf407392f9b266be01ada4a1",
    "en-antigravity.txt":
        "03646d309ad2d4498ba64be5489c0ba03360cd885f68a8d70935be8bcd2fb05d",
    "en-antigravity-personal.txt":
        "1b1583526dedeaf23e96b2c887368bf3b0eacbbb28a354c9fd51e5538a976fee",
    "en-antigravity-setting.txt":
        "dbe51f16fde8a33c24100dea80d0cbe03669c412c2cbcd5615a16992633bd377",
    "en-download.txt":
        "e768913fe9383f8f52e8271e2600757f10baa769d0ff41120606e327885c5000",
    "ja-download.txt":
        "c307779fdfcfdd75c456cf7d780d2b4ac1452b0b281b7a25129ebd2fb7d0c0d4",
    "ja-preamble.txt":
        "8703a063ecbbf7bb5464a8622fe8d9ad5350c1baba641a783357cc6567b34294",
    "ja-consent-1.txt":
        "dced81cc309bddaca45478c9969a837a3c24a781e6121e96684979f7595beabc",
    "ja-consent-2.txt":
        "605e231a2be6d55c1883300a657b8d5fe67c3ee5f9b5c005144c08f43f8ad121",
    "ja-codex.txt":
        "e80ba46435937f936ac2d83282c6d6121f93cd91d9d6107a906a65e96556839d",
    "ja-grok.txt":
        "c18efb61ea8b9009f2b4c66b9745c9ed5fedb05ff9debe45dd21d6593dca6707",
    "ja-muse.txt":
        "26608f63cd576d158d3f3f0da64d866579e5f073df3d612922c8efcbe8714a01",
    "ja-muse-setting.txt":
        "150572319d71354fb5ecfa62abd4f678a9269a31164a3795ff12705c60bd3cb3",
    "ja-muse-trust.txt":
        "f907e2ebbe0b6ed6acb2097160220b207cfef1bdeee10e3af3e5aab7615a5a9a",
    "ja-antigravity.txt":
        "7bca163219643993f90aa17eb80eab4fa2f23b15651140467efda14639c10bce",
    "ja-antigravity-personal.txt":
        "1a5e678846113cb9b1137b96c60eb9b77efc3c53489125c6967493713c708b70",
    "ja-antigravity-setting.txt":
        "4f025b46ff0c2ece2d5cbf1f94efc94c442057491aa02fcac333dcc988992a23",
    "en-help.txt":
        "703800ebfcb74e575065cc5f738170e0727142032254675021c184938a746952",
}
GUIDE = RUNNER.parents[1] / "docs/operations/standalone-trial.md"
SECURITY = RUNNER.parents[1] / "SECURITY.md"


def section(path, heading):
    """A level 2 section up to the line before the next one."""
    text = path.read_text()
    start = text.index(f"\n## {heading}\n") + 1
    return text[start:text.index("\n\n## ", start) + 1]


class DraftTest(unittest.TestCase):
    """Grok and Muse with their approved texts."""

    engines = ["claude-code", "codex", "grok", "muse"]
    command = WizardTest.command
    wizard = WizardTest.wizard

    def setUp(self):
        WizardTest.setUp(self)
        self.env["KAOIRO_TRIAL_HOST_FOLDER"] = FOLDER

    def region(self, screen, previous, index):
        """The output after the echo of one answer to the end of the next
        question's hint, as consent_regions cuts it."""
        start = screen.index("\n", self.prompts[previous]) + 1
        region = screen[start:self.prompts[index]]
        self.assertTrue(region.startswith("\n") and
                        not region.startswith("\n\n"), repr(region))
        self.assertTrue(region.endswith("] ") and
                        not region.endswith("]  "), repr(region))
        return region[1:-1] + "\n"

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

    def test_antigravity_screens_match_the_draft_bytes(self):
        set_available(self.entry.parent, ENGINE_IDS)
        for language, name in itertools.product(
                ("en", "ja"), ("antigravity", "antigravity-personal")):
            with self.subTest(language=language, name=name):
                ask = lambda key, *args: message(language, key, *args)
                method = [(ask("antigravityAccountQuestion"), "\r")]
                if name == "antigravity":
                    method = [(ask("antigravityAccountQuestion"), "n\r"),
                              (ask("antigravityKeyQuestion"), "\r")]
                accept = ask("consentQuestion")
                steps = [
                    (accept, "y\r"), (accept, "y\r"),
                    (ask("useEngine", "Claude Code"), "n\r"),
                    (ask("useEngine", "Codex"), "n\r"),
                    (ask("useEngine", "Antigravity"), "y\r"),
                    *method,
                    (ask("antigravityQuestion"), "y\r"),
                    (ask("antigravityJudgeQuestion"), "n\r"),
                    (ask("useEngine", "Grok"), "n\r"),
                    (ask("useEngine", "Muse"), "n\r")]
                status, screen = self.wizard(
                    *steps, env={**self.env, "KAOIRO_LANG": language})
                self.assertEqual(status, 78, screen)
                last = 4 + len(method)
                for file, previous, index in (
                        (name, last, last + 1),
                        ("antigravity-setting", last + 1, last + 2)):
                    expected = (CONSENTS / f"{language}-{file}.txt") \
                        .read_text()
                    self.assertEqual(self.region(screen, previous, index),
                                     expected, file)
                self.assertFalse(self.choice.exists())

    def test_the_download_text_matches_the_approved_bytes(self):
        for language in ("en", "ja"):
            self.assertEqual(
                message(language, "downloading", "Claude Code, Grok") + "\n",
                (CONSENTS / f"{language}-download.txt").read_text(), language)

    def test_the_guide_matches_the_draft_help(self):
        self.assertEqual(section(GUIDE, "Grok, Muse and Antigravity"),
                         (CONSENTS / "en-help.txt").read_text())

    def test_the_security_policy_matches_the_english_preamble(self):
        # LanguageTest compares the wizard's preamble with the same file.
        self.assertEqual(section(SECURITY, "Trying kaoiro on your own machine"),
                         "## " + (CONSENTS / "en-preamble.txt").read_text())



AGY = "Use Antigravity?"
AGY_ACCOUNT = "Sign in to Antigravity with your own Google account?"
AGY_BY_KEY = "Use a Gemini API key instead?"
AGY_TERMS = "Use Antigravity on these terms?"
AGY_SETTING = "Run Antigravity in this setting?"
DN = "antigravity-dn-consent-v1"
KEY_PROMPT = "Gemini API key: "
KEY_HEADING = "Gemini API key for Antigravity"
KEY_INVALID = "This key was not saved."
KEEP_KEY = "Keep using the saved key?"
REPLACE_KEY = "Replace it with a new key?"
REMOVE_KEY = "Remove the saved key?"
KEY_NAME = "antigravity-gemini-api-key"
KEY_RECORD = "antigravity-gemini-api-key"
# Synthetic values only. No real key is ever used here.
KEY = b"fake-gemini-key-0123456789abcdef"
NEW_KEY = b"fake-gemini-key-fedcba9876543210"

# Stands in for state.mjs to record each step and to stop the wizard at a
# chosen boundary: "before:<step>", "after:<step>", "readonly:<step>" or
# "slow:<step>".
STATE_SHIM = """import { appendFileSync, chmodSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
const args = process.argv.slice(2);
// Whether the terminal shows input again by the time the step runs.
const tty = spawnSync("stty", ["-a"], { stdio: ["inherit", "pipe", "pipe"] });
const echo = tty.status === 0 ? !/(^|\\s)-echo(\\s|;|$)/.test(tty.stdout)
  : null;
appendFileSync(process.env.KAOIRO_TRIAL_ROOT + "/steps",
  JSON.stringify({ args, echo, env: process.env }) + "\\n");
const [when, at] = (process.env.STEP_HOOK ?? ":").split(":");
const stop = () => process.kill(process.ppid, "SIGKILL");
// "slow": a step that a hangup does not stop and that outlives its wizard.
const slow = at === args[0] && when === "slow";
const mark = word => appendFileSync(process.env.KAOIRO_TRIAL_ROOT + "/slow",
  `${word} ${process.pid}\\n`);
if (slow) {
  process.on("SIGHUP", () => {});
  mark("start");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);
}
if (at === args[0] && when === "before") {
  stop();
  process.exit(137);
}
const real = fileURLToPath(new URL("./state-real.mjs", import.meta.url));
const result = spawnSync(process.execPath, [real, ...args],
  { stdio: "inherit" });
if (at === args[0] && when === "after") stop();
if (slow) mark("done");
if (at === args[0] && when === "readonly") {
  chmodSync(process.env.HOME, 0o500);
}
process.exit(result.status ?? 1);
"""


class AntigravityKeyTest(unittest.TestCase):
    """Antigravity with its approved consent. The key is read with echo off.
    Grok and Muse are unavailable."""

    engines = ["claude-code", "codex", "antigravity"]
    command = WizardTest.command
    called = WizardTest.called
    selected = WizardTest.selected

    def setUp(self):
        WizardTest.setUp(self)
        bin = self.entry.parent
        (bin / "state.mjs").rename(bin / "state-real.mjs")
        (bin / "state.mjs").write_text(STATE_SHIM)
        (bin / "acquire.mjs").write_text(
            'import { appendFileSync } from "node:fs";\n'
            'appendFileSync(process.env.KAOIRO_TRIAL_ROOT + "/calls",\n'
            '  ["acquire", ...process.argv.slice(2)].join(" ") + "\\n");\n')
        self.key = self.home / KEY_NAME
        self.addCleanup(self.home.chmod, 0o700)

    def drive(self, *steps, args=("wizard",), env=None):
        """Answer prompts and the hidden key prompt. Return the status, the
        screen, and whether echo was on at each key prompt and at the end.

        A key step's answer is bytes, a signal to send to the wizard, or a
        list of parts written one by one: bytes, a pause in seconds, or
        "echo" to record in self.later whether echo is on at that point.
        """
        self.echo, self.later = [], []
        pid, terminal = pty.fork()
        if pid == 0:
            os.execve(self.entry, [str(self.entry), *args], env or self.env)
        status = None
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
                    if error.errno != errno.EIO:
                        raise
                    data = b""
                if not data:
                    break
                screen += re.sub(r"\x1b\[[0-9;?]*[A-Za-z]", "",
                                 decoder.decode(data)).replace("\r", "")
                prompt = PROMPT.search(screen, start)
                key = screen.find(KEY_PROMPT, start)
                if key >= 0 and (not prompt or key < prompt.start()):
                    start = key + len(KEY_PROMPT)
                    self.assertTrue(pending, "extra key prompt:\n" + screen)
                    question, answer = pending.pop(0)
                    self.assertEqual(question, KEY_PROMPT, screen)
                    self.echo.append(self.echo_off_soon(terminal))
                    if isinstance(answer, bytes):
                        os.write(terminal, answer)
                    elif isinstance(answer, list):
                        self.write_parts(terminal, answer)
                    else:
                        os.kill(pid, answer)
                elif prompt:
                    start = prompt.end()
                    self.assertTrue(pending, "extra prompt:\n" + screen)
                    question, answer = pending.pop(0)
                    self.assertEqual(prompt[1], question, screen)
                    os.write(terminal, answer.encode())
            status = os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])
            mode = termios.tcgetattr(terminal)[3]
            self.restored = bool(mode & termios.ECHO and
                                 mode & termios.ICANON)
        finally:
            if status is None:
                os.kill(pid, signal.SIGKILL)
                os.waitpid(pid, 0)
            os.close(terminal)
        self.assertEqual(pending, [], screen)
        return status, screen

    def write_parts(self, terminal, parts):
        """Shape the input into separate reads. Only the test waits."""
        for part in parts:
            if isinstance(part, bytes):
                os.write(terminal, part)
            elif part == "echo":
                self.later.append(bool(
                    termios.tcgetattr(terminal)[3] & termios.ECHO))
            else:
                time.sleep(part)

    def echo_off_soon(self, terminal):
        """Whether echo goes off after the key prompt, within 5 seconds."""
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            if not termios.tcgetattr(terminal)[3] & termios.ECHO:
                return True
            time.sleep(0.01)
        return False

    start = [(ACCEPT, "y\r")] * 2 + [
        (ENGINE, "n\r"), (CODEX, "n\r"), (AGY, "\r"), (AGY_ACCOUNT, "n\r"),
        (AGY_BY_KEY, "\r"), (AGY_TERMS, "y\r"), (AGY_SETTING, "y\r")]

    def setup_key(self, value=KEY):
        status, screen = self.drive(*self.start,
                                    (KEY_PROMPT, value + b"\ry\r"))
        self.assertEqual(status, 0, screen)
        return screen

    def config_antigravity(self):
        return json.loads(self.config.read_text()).get("antigravity")

    def steps(self, field="args"):
        path = self.root / "steps"
        return [json.loads(line)[field] for line in
                path.read_text().splitlines()] if path.exists() else []

    def leaks(self, value, screen):
        """Every surface that shows the value: the screen, and each file
        outside the copies of the runner and the engines, other than the
        key file itself. The step log holds each step's argv and env."""
        found = ["screen"] if value.decode() in screen else []
        for path in sorted(self.root.rglob("*")):
            if (path.is_file() and not path.is_symlink() and
                    path != self.key and path.relative_to(self.root).parts[0]
                    not in ("bin", "engines")):
                if value in path.read_bytes():
                    found.append(str(path.relative_to(self.root)))
        return found

    def test_each_surface_shows_the_key_when_it_is_there(self):
        # Positive controls through the same collection and search.
        status, screen = self.drive(
            (ACCEPT, KEY.decode() + "\r"), (ACCEPT, "n\r"),
            env=self.env | {"PLANTED": KEY.decode()})
        self.assertEqual(status, 78, screen)
        found = self.leaks(KEY, screen)
        self.assertIn("screen", found)
        self.assertIn("steps", found)
        self.key.write_bytes(KEY)
        planted = self.home / "planted"
        planted.write_bytes(KEY)
        self.assertIn("home/planted", self.leaks(KEY, ""))

    def test_first_setup_saves_exactly_the_hidden_line(self):
        screen = self.setup_key()
        self.assertEqual(self.echo, [True])
        self.assertTrue(self.restored)
        # Echo is back on before the key is saved and the steps run.
        self.assertEqual(set(self.steps("echo")[3:]), {True})
        self.assertIn(COMPLETE + "Antigravity.", screen)
        assert_counters(self, screen, offered=3, chosen=1)
        self.assertEqual(len(re.findall(
            r"^\(\d+/\d+\) %s$" % KEY_HEADING, screen, re.MULTILINE)), 1)
        self.assertIn("Antigravity uses your Gemini API key", screen)
        self.assertLess(screen.index("Google may charge its owner"),
                        screen.index(AGY_TERMS))
        self.assertEqual(self.key.read_bytes(), KEY)
        stat = self.key.lstat()
        self.assertEqual((stat.st_mode & 0o777, stat.st_nlink,
                          stat.st_uid), (0o600, 1, os.getuid()))
        self.assertEqual(self.config_antigravity(), {
            "auth": "gemini-api-key", "api_key_file": str(self.key)})
        self.assertEqual(self.choice.read_text(),
                         "antigravity\n" + DN + "\n" + KEY_RECORD + "\n")
        self.assertEqual(self.selected(), ["antigravity"])
        self.assertEqual(self.command("check"), 0)
        self.assertEqual(self.leaks(KEY, screen), [])
        # The key file comes last, and only after the selection is saved.
        self.assertEqual([step[0] for step in self.steps()
                          if step[0] != "acquired"],
                         ["begin", "select", "acquire", "key-clear",
                          "key-set", "manual", "check"])
        self.assertIn("acquire install --root " + str(self.root) +
                      " --engine antigravity", self.called())

    def test_setup_can_keep_replace_remove_or_keep_out_the_key(self):
        self.setup_key()
        before = self.key.stat()
        status, screen = self.drive(*self.start, (KEEP_KEY, "\r"))
        self.assertEqual(status, 0, screen)
        # A kept key never reaches the key prompt, and its step still has its
        # number and heading, printed once by the main loop.
        assert_counters(self, screen, offered=3, chosen=1)
        self.assertEqual(len(re.findall(
            r"^\(\d+/\d+\) %s$" % KEY_HEADING, screen, re.MULTILINE)), 1)
        self.assertEqual(self.echo, [])
        self.assertEqual(self.key.stat().st_ino, before.st_ino)
        self.assertEqual(self.command("check"), 0)
        # Replace.
        status, screen = self.drive(
            *self.start, (KEEP_KEY, "n\r"), (REPLACE_KEY, "\r"),
            (KEY_PROMPT, NEW_KEY + b"\ry\r"))
        self.assertEqual(status, 0, screen)
        self.assertEqual(self.key.read_bytes(), NEW_KEY)
        self.assertEqual(self.command("check"), 0)
        self.assertEqual(self.leaks(KEY, screen), [])
        self.assertEqual(self.leaks(NEW_KEY, screen), [])
        # Cancel keeps the key and stops setup.
        status, screen = self.drive(
            *self.start, (KEEP_KEY, "n\r"), (REPLACE_KEY, "n\r"),
            (REMOVE_KEY, "\r"))
        self.assertEqual(status, 78, screen)
        self.assertIn("The saved key was not changed", screen)
        self.assertEqual(self.key.read_bytes(), NEW_KEY)
        self.assertEqual(self.command("check"), 78)
        # Declining the consent leaves Antigravity out but keeps the key.
        status, screen = self.drive(
            *self.start[:-2], (AGY_TERMS, "n\r"))
        self.assertEqual(status, 78, screen)
        assert_counters(self, screen, offered=3)
        self.assertEqual(self.key.read_bytes(), NEW_KEY)
        # Remove needs its own yes, and then setup stops.
        status, screen = self.drive(
            *self.start, (KEEP_KEY, "n\r"), (REPLACE_KEY, "n\r"),
            (REMOVE_KEY, "y\r"))
        self.assertEqual(status, 78, screen)
        self.assertIn("does not revoke it", screen)
        self.assertFalse(self.key.exists())
        self.assertIsNone(self.config_antigravity())
        self.assertFalse(self.choice.exists())

    def test_unusable_input_is_refused_without_saving_or_showing_it(self):
        # Each refused key asks again, still hidden; y enters another key.
        cases = [b"   \r", b"Qz7\rWv8\r", b"Qz7\nWv8\r", b"Qz7\x00Wv8\r",
                 b"k" * 4097 + b"\r"]
        steps = [(KEY_PROMPT, case + b"y\r") for case in cases]
        # Backspace removes characters before the key is taken.
        status, screen = self.drive(
            *self.start, *steps,
            (KEY_PROMPT, b"Jx\x7f\x7f" + KEY + b"\ry\r"))
        self.assertEqual(status, 0, screen)
        self.assertEqual(screen.count(KEY_INVALID), len(cases))
        self.assertEqual(self.echo, [True] * (len(cases) + 1))
        self.assertEqual(self.key.read_bytes(), KEY)
        for shown in ("Qz7", "Wv8", "kkkk", "Jx"):
            self.assertNotIn(shown, screen)
        # A 4096-byte key is the longest one accepted, and Backspace first
        # removes what went past the limit.
        status, screen = self.drive(
            *self.start, (KEEP_KEY, "n\r"), (REPLACE_KEY, "\r"),
            (KEY_PROMPT, b"k" * 4096 + b"zz\x7f\x7f\ry\r"))
        self.assertEqual(status, 0, screen)
        self.assertEqual(self.key.read_bytes(), b"k" * 4096)
        # Giving up saves nothing and stops.
        self.key.unlink()
        status, screen = self.drive(*self.start, (KEY_PROMPT, b" \rn\r"))
        self.assertEqual(status, 78, screen)
        self.assertTrue(self.restored)
        self.assertFalse(self.key.exists())
        self.assertFalse(self.choice.exists())

    def refused(self, parts, key=None):
        """Enter parts at the key prompt, then n. Check that nothing was
        saved or shown and that echo was still off before the n."""
        status, screen = self.drive(
            *self.start, (KEY_PROMPT, [*parts, 0.2, "echo", b"n\r"]))
        self.assertEqual(status, 78, screen)
        self.assertEqual(self.later[-1], False)
        self.assertTrue(self.restored)
        self.assertFalse(self.key.exists())
        self.assertFalse(self.choice.exists())
        hidden = screen[screen.index(KEY_PROMPT):]
        for shown in ("first-part", "second-part", "third-part", "yes"):
            self.assertNotIn(shown, hidden)
        if key:
            self.assertNotIn(key.decode(), screen)
        self.assertIn(KEY_INVALID, screen)
        return screen

    def test_a_second_line_in_a_later_read_is_never_shown(self):
        # fuji's case: the second line arrives 50 ms after the first.
        self.refused([b"first-part\r", 0.05, b"second-part\r"])
        status, screen = self.drive(
            *self.start,
            (KEY_PROMPT, [b"first-part\r", 0.05, b"second-part\r", 0.05,
                          b"y\r"]),
            (KEY_PROMPT, KEY + b"\ry\r"))
        self.assertEqual(status, 0, screen)
        self.assertEqual(self.echo, [True, True])
        self.assertEqual(self.key.read_bytes(), KEY)

    def test_a_crlf_saves_the_key_however_it_arrives(self):
        for parts in ([KEY + b"\r", 0.05, b"\n", 0.05, b"y\r"],
                      [KEY + b"\r\ny\r\n"]):
            with self.subTest(parts=parts):
                self.key.unlink(missing_ok=True)
                status, screen = self.drive(*self.start, (KEY_PROMPT, parts))
                self.assertEqual(status, 0, screen)
                self.assertTrue(self.restored)
                self.assertEqual(self.key.read_bytes(), KEY)
                self.assertEqual(self.leaks(KEY, screen), [])

    def test_after_a_refusal_other_lines_keep_echo_off(self):
        self.refused([b"   \r", 0.05, b"\r", 0.05, b"\r", 0.1, "echo",
                      b"third-part\r"])
        self.assertEqual(self.later, [False, False])

    def test_a_blank_line_in_a_paste_does_not_split_it(self):
        self.refused([b"first-part\r\rsecond-part\r"])
        self.refused([b"first-part\r", 0.05, b"\r", 0.05, b"second-part\r"])

    def test_only_a_bare_y_confirms(self):
        for answer in (b"yes\r", b"y \r", b"Y\r"):
            with self.subTest(answer=answer):
                self.refused([KEY + b"\r", 0.05, answer], key=KEY)

    def test_eof_interrupt_and_signals_restore_the_terminal(self):
        replace = [(KEEP_KEY, "n\r"), (REPLACE_KEY, "\r")]
        for saved in (False, True):
            for answer, expected in (
                    (b"\x04", 130), (b"\x03", 130), (b"Qz7\x03", 130),
                    # While confirming, and after a refusal.
                    (b"Qz7\r\x03", 130), (b" \r\x04", 130),
                    (signal.SIGINT, 130), (signal.SIGTERM, 143),
                    (signal.SIGHUP, 129)):
                with self.subTest(saved=saved, answer=answer):
                    if saved:
                        self.key.write_bytes(KEY)
                        self.key.chmod(0o600)
                    status, screen = self.drive(
                        *self.start, *(replace if saved else []),
                        (KEY_PROMPT, answer))
                    self.assertEqual(status, expected, screen)
                    self.assertEqual(self.echo, [True])
                    self.assertTrue(self.restored)
                    self.assertFalse(self.choice.exists())
                    if saved:
                        self.assertEqual(self.key.read_bytes(), KEY)
                    else:
                        self.assertFalse(self.key.exists())
                    self.assertNotIn("Qz7", screen)

    def test_a_failed_save_keeps_the_previous_key(self):
        self.setup_key()
        status, screen = self.drive(
            *self.start, (KEEP_KEY, "n\r"), (REPLACE_KEY, "\r"),
            (KEY_PROMPT, NEW_KEY + b"\ry\r"),
            env=self.env | {"STEP_HOOK": "readonly:key-clear"})
        self.home.chmod(0o700)
        self.assertEqual(status, 78, screen)
        self.assertIn("The key could not be saved.", screen)
        self.assertEqual(self.key.read_bytes(), KEY)
        self.assertEqual(sorted(p.name for p in self.home.iterdir()
                                if KEY_NAME in p.name), [KEY_NAME])
        self.assertEqual(self.command("check"), 78)
        self.assertEqual(self.leaks(NEW_KEY, screen), [])

    def test_an_interrupted_setup_never_completes_key_mode(self):
        for hook in ("before:key-clear", "after:key-clear", "before:key-set",
                     "after:key-set", "before:manual"):
            with self.subTest(hook=hook):
                self.key.unlink(missing_ok=True)
                self.key.write_bytes(KEY)
                self.key.chmod(0o600)
                status, screen = self.drive(
                    *self.start, (KEEP_KEY, "n\r"), (REPLACE_KEY, "\r"),
                    (KEY_PROMPT, NEW_KEY + b"\ry\r"),
                    env=self.env | {"STEP_HOOK": hook})
                self.assertEqual(status, -signal.SIGKILL, screen)
                self.assertNotEqual(self.command("check"), 0)
                self.assertIn(self.key.read_bytes(), (KEY, NEW_KEY))
                self.assertEqual(self.key.stat().st_mode & 0o777, 0o600)

    def test_a_leftover_temporary_file_is_reported_and_kept(self):
        leftover = self.home / ("." + KEY_NAME + ".interrupted")
        leftover.write_bytes(KEY)
        status, screen = self.drive(*self.start,
                                    (KEY_PROMPT, NEW_KEY + b"\ry\r"))
        self.assertEqual(status, 0, screen)
        self.assertIn(str(leftover), screen)
        self.assertEqual(leftover.read_bytes(), KEY)

    def test_an_unexpected_key_file_is_never_used_or_changed(self):
        outside = self.root / "outside"
        outside.write_bytes(KEY)
        outside.chmod(0o600)
        for name, make in (
                ("link", lambda: self.key.symlink_to(outside)),
                ("open", lambda: (self.key.write_bytes(KEY),
                                  self.key.chmod(0o644))),
                ("directory", lambda: self.key.mkdir()),
                ("second link", lambda: os.link(outside, self.key))):
            for args, steps in (
                    (("wizard",), self.start),
                    (("antigravity-key",), [])):
                with self.subTest(name=name, args=args):
                    if self.key.is_dir() and not self.key.is_symlink():
                        self.key.rmdir()
                    else:
                        self.key.unlink(missing_ok=True)
                    make()
                    status, screen = self.drive(*steps, args=args)
                    self.assertEqual(status, 78, screen)
                    self.assertIn("is\nnot a private file of this user",
                                  screen)
                    self.assertEqual(outside.read_bytes(), KEY)
                    self.assertEqual(outside.stat().st_mode & 0o777, 0o600)
                    self.assertTrue(self.key.is_symlink() or
                                    self.key.exists())
                    self.assertEqual(self.echo, [])

    def test_the_key_operation_shows_its_heading_without_a_step_number(self):
        self.setup_key()
        status, screen = self.drive(
            (REPLACE_KEY, "y\r"), (KEY_PROMPT, NEW_KEY + b"\ry\r"),
            args=("antigravity-key",))
        self.assertEqual(status, 0, screen)
        self.assertEqual(counters(screen), [], screen)
        self.assertEqual(len(re.findall(
            "^" + KEY_HEADING + "$", screen, re.MULTILINE)), 1, screen)
        self.assertEqual(self.key.read_bytes(), NEW_KEY)

    def test_a_key_change_keeps_every_other_record(self):
        self.setup_key()
        # Records of other engines and their trust, which a key change keeps.
        others = ["manual", "codex", "grok", "muse", "muse-trust=/host/x"]
        self.choice.write_text("\n".join(["antigravity", DN, *others,
                                          KEY_RECORD]) + "\n")
        config = json.loads(self.config.read_text())
        config["codex"] = {"auth_mode": "api"}
        config["antigravity"]["sandbox"] = "read-only"
        self.config.write_text(json.dumps(config))
        kept = ["antigravity", DN, *others]

        def records():
            return self.choice.read_text().splitlines()

        status, screen = self.drive(
            (REPLACE_KEY, "\r"), (REMOVE_KEY, "\r"), args=("antigravity-key",))
        self.assertEqual(status, 0, screen)
        self.assertIn("The saved key was not changed.", screen)
        self.assertEqual(records(), [*kept, KEY_RECORD])
        self.assertEqual(self.key.read_bytes(), KEY)
        # EOF while entering the new key changes nothing.
        status, screen = self.drive(
            (REPLACE_KEY, "y\r"), (KEY_PROMPT, b"\x04"),
            args=("antigravity-key",))
        self.assertEqual(status, 130, screen)
        self.assertTrue(self.restored)
        self.assertEqual(records(), [*kept, KEY_RECORD])
        self.assertEqual(self.command("check"), 0)
        status, screen = self.drive(
            (REPLACE_KEY, "y\r"), (KEY_PROMPT, NEW_KEY + b"\ry\r"),
            args=("antigravity-key",))
        self.assertEqual(status, 0, screen)
        self.assertEqual(self.echo, [True])
        self.assertEqual(self.steps("echo")[-3:], [True] * 3)
        self.assertIn("The new key is saved.", screen)
        self.assertEqual(self.key.read_bytes(), NEW_KEY)
        self.assertEqual(records(), [*kept, KEY_RECORD])
        self.assertEqual(json.loads(self.config.read_text()), config)
        self.assertEqual(self.command("check"), 0)
        self.assertNotIn("begin", [step[0] for step in self.steps()][-5:])
        self.assertEqual(self.leaks(NEW_KEY, screen), [])
        # An interrupted change keeps the rest and never completes key mode.
        for hook in ("after:key-clear", "before:key-set", "after:key-set",
                     "before:key-done"):
            with self.subTest(hook=hook):
                status, screen = self.drive(
                    (REPLACE_KEY, "y\r"), (KEY_PROMPT, KEY + b"\ry\r"),
                    args=("antigravity-key",),
                    env=self.env | {"STEP_HOOK": hook})
                self.assertEqual(status, -signal.SIGKILL, screen)
                self.assertEqual(records(), kept)
                # No method is complete, so the next start asks for setup.
                self.assertEqual(self.command("check"), 78)
                self.assertIn(self.key.read_bytes(), (KEY, NEW_KEY))
                self.choice.write_text("\n".join([*kept, KEY_RECORD]) + "\n")
                self.config.write_text(json.dumps(config))
        # Remove keeps every other record and setting.
        status, screen = self.drive(
            (REPLACE_KEY, "n\r"), (REMOVE_KEY, "y\r"),
            args=("antigravity-key",))
        self.assertEqual(status, 0, screen)
        self.assertFalse(self.key.exists())
        self.assertIn("Start kaoiro again to set up Antigravity.", screen)
        self.assertEqual(records(), kept)
        self.assertEqual(self.command("check"), 78)
        del config["antigravity"]["auth"], config["antigravity"]["api_key_file"]
        self.assertEqual(json.loads(self.config.read_text()), config)
        # Without a saved key there is nothing to change.
        status, screen = self.drive(args=("antigravity-key",))
        self.assertEqual(status, 78, screen)
        self.assertIn("No Gemini API key for Antigravity is saved.", screen)

    def lock_free(self):
        return subprocess.run(["flock", "-n", str(self.home / "trial.lock"),
                               "true"]).returncode == 0

    def test_a_state_step_keeps_the_lock_after_its_wizard_dies(self):
        self.setup_key()
        slow = self.root / "slow"
        steps = [*self.start, (KEEP_KEY, "n\r"), (REPLACE_KEY, "\r")]
        pid, terminal = pty.fork()
        if pid == 0:
            os.execve(self.entry, [str(self.entry), "wizard"],
                      self.env | {"STEP_HOOK": "slow:key-clear"})
        try:
            screen, start = "", 0
            deadline = time.monotonic() + 60
            while not slow.exists():
                self.assertGreater(deadline - time.monotonic(), 0, screen)
                if not select.select([terminal], [], [], 0.1)[0]:
                    continue
                screen += re.sub(r"\x1b\[[0-9;?]*[A-Za-z]", "", os.read(
                    terminal, 65536).decode(errors="replace")).replace("\r", "")
                prompt = PROMPT.search(screen, start)
                key = screen.find(KEY_PROMPT, start)
                if key >= 0 and not steps:
                    start = key + len(KEY_PROMPT)
                    self.echo_off_soon(terminal)
                    os.write(terminal, NEW_KEY + b"\ry\r")
                elif prompt and steps:
                    start = prompt.end()
                    question, answer = steps.pop(0)
                    self.assertEqual(prompt[1], question, screen)
                    os.write(terminal, answer.encode())
        finally:
            os.kill(pid, signal.SIGKILL)
            os.waitpid(pid, 0)
            os.close(terminal)
        step = int(slow.read_text().split()[1])
        self.assertTrue(os.path.exists(f"/proc/{step}"))
        # The step still holds the lock, so another setup changes nothing.
        self.assertFalse(self.lock_free())
        other = subprocess.run([self.entry, "wizard"], env=self.env,
                               capture_output=True, text=True, timeout=60)
        self.assertEqual(other.returncode, 75, other.stderr)
        deadline = time.monotonic() + 30
        while "done" not in slow.read_text():
            self.assertGreater(deadline - time.monotonic(), 0)
            time.sleep(0.05)
        while os.path.exists(f"/proc/{step}"):
            self.assertGreater(deadline - time.monotonic(), 0)
            time.sleep(0.05)
        self.assertTrue(self.lock_free())

    def test_a_wizard_without_the_lock_runs_no_state_step(self):
        self.setup_key()
        choice, config = self.choice.read_text(), self.config.read_text()
        wizard = self.entry.parent / "wizard.mjs"
        env = self.env | {"HOME": str(self.home)}
        other = os.open(self.root / "other", os.O_WRONLY | os.O_CREAT, 0o600)
        self.addCleanup(os.close, other)
        for case in ("closed", "other file"):
            with self.subTest(case=case):
                before = len(self.steps())
                pid, terminal = pty.fork()
                if pid == 0:
                    if case == "closed":
                        os.closerange(3, 256)
                    else:
                        os.dup2(other, 9)
                    os.execve(shutil.which("node"),
                              ["node", str(wizard)], env)
                screen, status = b"", None
                try:
                    while True:
                        if not select.select([terminal], [], [], 10)[0]:
                            break
                        try:
                            data = os.read(terminal, 65536)
                        except OSError:
                            data = b""
                        if not data:
                            break
                        screen += data
                    # A wizard that went on waits for an answer. Stop it.
                    deadline = time.monotonic() + 5
                    while status is None and time.monotonic() < deadline:
                        done, code = os.waitpid(pid, os.WNOHANG)
                        if done:
                            status = os.waitstatus_to_exitcode(code)
                        else:
                            time.sleep(0.05)
                finally:
                    if status is None:
                        os.kill(pid, signal.SIGKILL)
                        os.waitpid(pid, 0)
                    os.close(terminal)
                self.assertEqual(status, 1, screen)
                self.assertIn(b"does not hold the trial lock", screen)
                self.assertEqual(len(self.steps()), before)
                self.assertEqual(self.choice.read_text(), choice)
                self.assertEqual(self.config.read_text(), config)

    def test_the_lock_is_held_from_before_begin_until_setup_ends(self):
        self.setup_key()
        choice = self.choice.read_text()
        # A running wizard keeps a runner from starting.
        pid, terminal = pty.fork()
        if pid == 0:
            os.execve(self.entry, [str(self.entry), "wizard"], self.env)
        try:
            screen = ""
            deadline = time.monotonic() + 30
            while ACCEPT not in screen:
                self.assertGreater(deadline - time.monotonic(), 0, screen)
                if select.select([terminal], [], [], 1)[0]:
                    screen += os.read(terminal, 65536).decode(errors="replace")
            started = subprocess.run(
                [self.entry, "run"], env=self.env | {
                    "KAOIRO_TRIAL_WORKSPACE": "/dev/shm"},
                capture_output=True, text=True, timeout=60)
            self.assertEqual(started.returncode, 75, started.stderr)
            self.assertNotIn("launch", "\n".join(self.called()))
        finally:
            os.kill(pid, signal.SIGKILL)
            os.waitpid(pid, 0)
            os.close(terminal)
        # The wizard ran begin only after it took the lock.
        self.assertFalse(self.choice.exists())
        # A wizard that cannot take the lock never runs begin.
        self.choice.write_text(choice)
        self.choice.chmod(0o600)
        # The holder says when it has the lock. Probing the lock instead
        # could take it for a moment and make the holder's attempt fail.
        holder = subprocess.Popen(
            ["flock", str(self.home / "trial.lock"), "sh", "-c",
             "echo ready; exec sleep 60"], stdout=subprocess.PIPE, text=True)
        self.addCleanup(holder.wait)
        self.addCleanup(holder.kill)
        self.addCleanup(holder.stdout.close)
        self.assertTrue(select.select([holder.stdout], [], [], 10)[0])
        self.assertEqual(holder.stdout.readline(), "ready\n")
        steps = len(self.steps())
        status, screen = self.drive(args=("wizard",))
        self.assertEqual(status, 75, screen)
        self.assertIn("another setup, key change or runner", screen)
        self.assertEqual(self.choice.read_text(), choice)
        self.assertEqual(len(self.steps()), steps)

    # Issue #1753: Antigravity's one setting needs its own yes after the key
    # terms. Only that yes writes the line, in the same final replacement.
    def test_only_a_yes_to_the_setting_records_it(self):
        screen = self.setup_key()
        self.assertEqual(self.choice.read_text().splitlines(),
                         ["antigravity", DN, KEY_RECORD])
        # The setting comes after the key terms and before the key.
        self.assertLess(screen.index(AGY_TERMS),
                        screen.index('"danger-full-access"'))
        self.assertLess(screen.index(AGY_SETTING), screen.index(KEY_PROMPT))
        steps = [step[0] for step in self.steps()]
        self.assertEqual(steps.count("manual"), 1)
        self.assertIn(DN, self.steps()[steps.index("manual")])
        # Declined alone: no engine, no key question, no state written.
        before = len(self.steps())
        status, screen = self.drive(*self.start[:-1], (AGY_SETTING, "n\r"))
        self.assertEqual(status, 78, screen)
        self.assertNotIn(KEY_PROMPT, screen)
        self.assertFalse(self.choice.exists())
        self.assertEqual([step[0] for step in self.steps()[before:]],
                         ["begin"])
        self.assertEqual(self.key.read_bytes(), KEY)
        # Interrupted at the question: nothing is recorded either.
        status, screen = self.drive(*self.start[:-1], (AGY_SETTING, "\x03"))
        self.assertEqual(status, 130, screen)
        self.assertFalse(self.choice.exists())
        self.assertEqual(self.command("check"), 78)

    def test_declining_the_setting_keeps_the_other_engines(self):
        (self.home / "login").write_text("account\n")
        status, screen = self.drive(
            (ACCEPT, "y\r"), (ACCEPT, "y\r"), (ENGINE, "\r"), (CODEX, "n\r"),
            (AGY, "\r"), (AGY_ACCOUNT, "n\r"), (AGY_BY_KEY, "\r"),
            (AGY_TERMS, "y\r"), (AGY_SETTING, "n\r"),
            (KEEP, "\r"), (TERMS, "y\r"))
        self.assertEqual(status, 0, screen)
        self.assertNotIn(KEY_PROMPT, screen)
        self.assertEqual(self.choice.read_text(), "manual\n")
        self.assertEqual(self.selected(), ["claude-code"])
        self.assertEqual(self.command("check"), 0)
        # Choosing it again needs the yes again, and then records it.
        status, screen = self.drive(
            (ACCEPT, "y\r"), (ACCEPT, "y\r"), (ENGINE, "\r"), (CODEX, "n\r"),
            (AGY, "\r"), (AGY_ACCOUNT, "n\r"), (AGY_BY_KEY, "\r"),
            (AGY_TERMS, "y\r"), (AGY_SETTING, "y\r"),
            (KEEP, "\r"), (TERMS, "y\r"), (KEY_PROMPT, KEY + b"\ry\r"))
        self.assertEqual(status, 0, screen)
        self.assertEqual(self.choice.read_text().splitlines(),
                         ["manual", "antigravity", DN, KEY_RECORD])
        self.assertEqual(self.command("check"), 0)


ACCOUNT_RECORD = "antigravity-personal-sign-in"
AGY_OPEN = "Open the Antigravity sign-in now?"
AGY_FAILED = "The sign-in could not be confirmed.\n"
AGY_STOPPED = "The sign-in could not be confirmed, so setup stopped."
AGY_CODE = "Fake code? [y/N]"
EMAIL = b"trial-user@example.invalid"

# As measured (issue #1803): the status prints the account's address, exits
# with 0 or 1, and a failed login exits with 1 and keeps an earlier sign-in.
AGY_CLI = f"""#!/bin/sh
root=$KAOIRO_TRIAL_ROOT
echo "agy $*" >> "$root/calls"
case "$*" in
  "login --status")
    test ! -t 0 || echo "status reads the terminal" >> "$root/calls"
    echo "Signed in as {EMAIL.decode()}"
    echo "Signed in as {EMAIL.decode()}" >&2
    if [ -f "$root/agy-status" ]; then
      mode=$(cat "$root/agy-status")
      if [ "$mode" = INT ]; then trap - INT; kill -INT $$; fi
      exit "$mode"
    fi
    test -f "$HOME/agy-login" || exit 1 ;;
  "login --no-browser")
    for fd in 0 1 2; do
      test -t "$fd" || echo "not a terminal: $fd" >> "$root/calls"
    done
    echo own-terminal-output
    mode=$(cat "$root/agy-login-result" 2>/dev/null || echo 0)
    rm -f "$root/agy-login-result"
    case "$mode" in
      INT) kill -INT $$ ;;
      cooked) trap 'exit 1' INT; printf '{AGY_CODE} '; read -r code ;;
      raw) stty -icanon -isig -echo; printf '{AGY_CODE} '
        dd bs=1 count=1 of=/dev/null 2>/dev/null; stty sane; mode=1 ;;
    esac
    test "$mode" = 0 || exit "$mode"
    touch "$HOME/agy-login" ;;
  *) exit 2 ;;
esac
"""


class AntigravityAccountTest(unittest.TestCase):
    """The Google account as the other method (issue #1803)."""

    engines = AntigravityKeyTest.engines
    command = WizardTest.command
    called = WizardTest.called
    selected = WizardTest.selected
    drive = AntigravityKeyTest.drive
    write_parts = AntigravityKeyTest.write_parts
    echo_off_soon = AntigravityKeyTest.echo_off_soon
    config_antigravity = AntigravityKeyTest.config_antigravity
    steps = AntigravityKeyTest.steps
    leaks = AntigravityKeyTest.leaks
    by_key = AntigravityKeyTest.start

    def setUp(self):
        AntigravityKeyTest.setUp(self)
        arch = {"x86_64": "x64", "aarch64": "arm64"}[os.uname().machine]
        payload = self.root / f"engines/antigravity-1-linux-{arch}/payload/bin"
        payload.mkdir(parents=True)
        (payload / "antigravity").write_text(AGY_CLI)
        (payload / "antigravity").chmod(0o755)
        self.login = self.home / "agy-login"
        self.result = self.root / "agy-login-result"

    start = [(ACCEPT, "y\r")] * 2 + [
        (ENGINE, "n\r"), (CODEX, "n\r"), (AGY, "\r"), (AGY_ACCOUNT, "\r"),
        (AGY_TERMS, "y\r"), (AGY_SETTING, "y\r")]

    def agy_calls(self):
        return [line[4:] for line in self.called() if line.startswith("agy ")]

    def save_key(self):
        self.key.write_bytes(KEY)
        self.key.chmod(0o600)

    def setup_account(self):
        status, screen = self.drive(*self.start, (AGY_OPEN, "\r"))
        self.assertEqual(status, 0, screen)
        return screen

    def never_complete(self):
        self.assertFalse(self.choice.exists())
        self.assertNotIn("manual", [step[0] for step in self.steps()])
        self.assertEqual(self.command("check"), 78)

    def test_a_first_sign_in_completes_the_account_method(self):
        screen = self.setup_account()
        self.assertIn(COMPLETE + "Antigravity.", screen)
        assert_counters(self, screen, offered=3, chosen=1)
        self.assertEqual(len(re.findall(
            r"^(?:\(\d+/\d+\) )?Sign in to Antigravity$", screen,
            re.MULTILINE)), 1, screen)
        self.assertNotIn(KEY_HEADING, screen)
        self.assertNotIn("Antigravity uses your Gemini API key", screen)
        self.assertIn("Open the address it shows in your browser", screen)
        self.assertIn("Antigravity is not signed in.", screen)
        self.assertIn("own-terminal-output", screen)
        self.assertEqual(self.config_antigravity(),
                         {"auth": "personal-sign-in"})
        self.assertEqual(self.choice.read_text(),
                         f"antigravity\n{DN}\n{ACCOUNT_RECORD}\n")
        self.assertEqual(self.command("check"), 0)
        self.assertEqual(self.agy_calls(),
                         ["login --status", "login --no-browser"])
        # One replacement records everything, after the sign-in.
        self.assertEqual([step[0] for step in self.steps()
                          if step[0] != "acquired"],
                         ["begin", "select", "acquire", "cli", "cli",
                          "account-set", "manual", "check"])
        self.assertNotIn("terminal", " ".join(self.called()))

    def test_the_status_output_with_the_address_goes_nowhere(self):
        # Positive control: the same search finds the address on this screen
        # and in a file when the user runs the status.
        status, screen = self.drive(
            args=("cli", "antigravity", "login", "--status"))
        self.assertEqual(status, 1, screen)
        self.assertEqual(self.leaks(EMAIL, screen), ["screen"])
        (self.home / "planted").write_bytes(EMAIL)
        self.assertEqual(self.leaks(EMAIL, ""), ["home/planted"])
        (self.home / "planted").unlink()
        # Signed out, signed in, and unknown.
        screens = [self.setup_account()]
        for mode, answers, expected in (
                (None, [(KEEP, "\r")], 0),
                ("7", [(AGY_OPEN, "n\r")], 78)):
            if mode:
                (self.root / "agy-status").write_text(mode)
            status, screen = self.drive(*self.start, *answers)
            self.assertEqual(status, expected, screen)
            screens.append(screen)
        self.assertEqual(self.agy_calls().count("login --status"), 4)
        self.assertEqual(self.leaks(EMAIL, "".join(screens)), [])

    def test_a_saved_sign_in_is_used_only_after_a_yes(self):
        self.login.touch()
        status, screen = self.drive(*self.start, (KEEP, "\r"))
        self.assertEqual(status, 0, screen)
        self.assertIn("Antigravity is signed in.", screen)
        self.assertEqual(self.agy_calls(), ["login --status"])
        self.assertEqual(self.command("check"), 0)
        self.calls.unlink()
        status, screen = self.drive(*self.start, (KEEP, "n\r"))
        self.assertEqual(status, 0, screen)
        self.assertEqual(self.agy_calls(),
                         ["login --status", "login --no-browser"])

    def test_a_failed_login_never_counts_an_earlier_sign_in(self):
        self.login.touch()
        for mode in ("1", "3"):
            with self.subTest(mode=mode):
                (self.root / "steps").unlink(missing_ok=True)
                self.calls.unlink(missing_ok=True)
                self.result.write_text(mode)
                status, screen = self.drive(
                    *self.start, (KEEP, "n\r"), (AGY_OPEN, "n\r"))
                self.assertEqual(status, 78, screen)
                self.assertIn(AGY_FAILED, screen)
                self.assertIn(AGY_STOPPED, screen)
                self.assertEqual(self.agy_calls(),
                                 ["login --status", "login --no-browser"])
                self.assertTrue(self.login.exists())
                self.never_complete()
        # Opening it again can still succeed.
        self.result.write_text("1")
        status, screen = self.drive(
            *self.start, (KEEP, "n\r"), (AGY_OPEN, "\r"))
        self.assertEqual(status, 0, screen)
        self.assertEqual(screen.count(AGY_FAILED), 1)
        self.assertEqual(self.command("check"), 0)

    def test_an_unknown_or_missing_sign_in_stops_when_declined(self):
        for mode, shown, stopped in (
                ("1", "Antigravity is not signed in.",
                 "Antigravity is not signed in, so"),
                ("7", "could not tell whether Antigravity is signed in.",
                 "could not confirm the Antigravity sign-in, so")):
            with self.subTest(mode=mode):
                (self.root / "agy-status").write_text(mode)
                status, screen = self.drive(*self.start, (AGY_OPEN, "n\r"))
                self.assertEqual(status, 78, screen)
                self.assertIn(shown, screen)
                self.assertIn(stopped, screen)
                self.never_complete()

    def test_an_interrupted_sign_in_never_completes(self):
        self.login.touch()
        opened = [*self.start, (KEEP, "n\r")]
        for mode in ("130", "INT"):
            with self.subTest(status=mode):
                (self.root / "agy-status").write_text(mode)
                status, screen = self.drive(*self.start)
                self.assertEqual(status, 130, screen)
                self.never_complete()
        (self.root / "agy-status").unlink()
        for mode in ("130", "INT"):
            with self.subTest(login=mode):
                self.result.write_text(mode)
                status, screen = self.drive(*opened)
                self.assertEqual(status, 130, screen)
                self.never_complete()
        # Ctrl-C typed at the program's own prompt. In the usual terminal
        # mode it reaches the wizard too; a program that reads it as a
        # character exits with 1, as a failure does.
        prompt = AGY_CODE.removesuffix(" [y/N]")
        self.result.write_text("cooked")
        status, screen = self.drive(*opened, (prompt, "\x03"))
        self.assertEqual(status, 130, screen)
        self.assertIn(STOPPED_EARLY, screen)
        self.never_complete()
        self.result.write_text("raw")
        status, screen = self.drive(*opened, (prompt, "\x03"),
                                    (AGY_OPEN, "n\r"))
        self.assertEqual(status, 78, screen)
        self.assertIn(AGY_STOPPED, screen)
        self.never_complete()

    def test_declining_either_method_or_its_terms_leaves_it_out(self):
        head = self.start[:5]
        for name, answers in (
                ("both methods", [(AGY_ACCOUNT, "n\r"), (AGY_BY_KEY, "n\r")]),
                ("account terms", [(AGY_ACCOUNT, "\r"), (AGY_TERMS, "n\r")]),
                ("setting", [(AGY_ACCOUNT, "maybe\r"), (AGY_ACCOUNT, "y\r"),
                             (AGY_TERMS, "y\r"), (AGY_SETTING, "n\r")])):
            with self.subTest(name=name):
                status, screen = self.drive(*head, *answers)
                self.assertEqual(status, 78, screen)
                self.assertIn("No engine selected", screen)
                assert_counters(self, screen, offered=3)
                self.assertEqual(self.agy_calls(), [])
                self.never_complete()
        for answer, status in (("\x03", 130), ("\x04", 130)):
            for answers in ([(AGY_ACCOUNT, answer)],
                            [(AGY_ACCOUNT, "n\r"), (AGY_BY_KEY, answer)]):
                self.assertEqual(self.drive(*head, *answers)[0], status)
                self.never_complete()

    def test_switching_keeps_the_saved_key_and_the_saved_sign_in(self):
        self.save_key()
        status, screen = self.drive(*self.by_key, (KEEP_KEY, "\r"))
        self.assertEqual(status, 0, screen)
        config = json.loads(self.config.read_text())
        config["antigravity"]["sandbox"] = "read-only"
        self.config.write_text(json.dumps(config))
        # To the account: the key file stays, but nothing names it.
        self.setup_account()
        self.assertEqual(self.config_antigravity(), {
            "auth": "personal-sign-in", "sandbox": "read-only"})
        self.assertEqual(self.key.read_bytes(), KEY)
        self.assertEqual(self.choice.read_text().splitlines(),
                         ["antigravity", DN, ACCOUNT_RECORD])
        self.assertEqual(self.command("check"), 0)
        # Back to the key: the sign-in stays, and agy is not asked.
        self.calls.unlink()
        status, screen = self.drive(*self.by_key, (KEEP_KEY, "\r"))
        self.assertEqual(status, 0, screen)
        self.assertEqual(self.config_antigravity(), {
            "auth": "gemini-api-key", "api_key_file": str(self.key),
            "sandbox": "read-only"})
        self.assertTrue(self.login.exists())
        self.assertEqual(self.choice.read_text().splitlines(),
                         ["antigravity", DN, KEY_RECORD])
        self.assertEqual(self.command("check"), 0)
        self.assertEqual(self.agy_calls(), [])

    def test_an_interrupted_switch_never_starts_with_either_method(self):
        self.save_key()
        self.login.touch()
        to_account = [*self.start, (KEEP, "\r")]
        to_key = [*self.by_key, (KEEP_KEY, "\r")]
        for before, after, hooks in (
                (to_key, to_account, ("before:account-set",
                                      "after:account-set", "before:manual")),
                (to_account, to_key, ("before:key-set", "after:key-set",
                                      "before:manual"))):
            for hook in hooks:
                with self.subTest(hook=hook):
                    status, screen = self.drive(*before)
                    self.assertEqual(status, 0, screen)
                    self.assertEqual(self.command("check"), 0)
                    status, screen = self.drive(
                        *after, env=self.env | {"STEP_HOOK": hook})
                    self.assertEqual(status, -signal.SIGKILL, screen)
                    self.assertFalse(self.choice.exists())
                    self.assertEqual(self.command("check"), 78)

    def test_a_key_change_without_key_mode_changes_only_the_file(self):
        self.login.touch()
        account = [*self.start, (KEEP, "\r")]
        claude = [(ACCEPT, "y\r")] * 2 + [
            (ENGINE, "\r"), (CODEX, "n\r"), (AGY, "n\r"), (KEEP, "\r"),
            (TERMS, "y\r")]
        (self.home / "login").write_text("account\n")
        self.save_key()
        signs_in = "Antigravity still signs in with your\nGoogle account."
        # Leaving Antigravity out keeps the earlier method in the
        # configuration, but nothing uses the key then.
        for name, setups, replaced, removed in (
                ("account", [account], "set to sign in\nwith your Google",
                 signs_in),
                ("left out after the key",
                 [[*self.by_key, (KEEP_KEY, "\r")], claude],
                 "not set to use\na key.", "copies, such as backups.\n"),
                ("left out after the account", [account, claude],
                 "not set to use\na key.", "copies, such as backups.\n"),
                ("left out without a method", [claude],
                 "not set to use\na key.", "copies, such as backups.\n")):
            with self.subTest(name=name):
                self.save_key()
                for answers in setups:
                    status, screen = self.drive(*answers)
                    self.assertEqual(status, 0, screen)
                method = {"account": "personal-sign-in",
                          "left out after the key": "gemini-api-key",
                          "left out after the account": "personal-sign-in",
                          "left out without a method": None}[name]
                if method is None:
                    config = json.loads(self.config.read_text())
                    del config["antigravity"]
                    self.config.write_text(json.dumps(config))
                self.assertEqual((self.config_antigravity() or {}).get("auth"),
                                 method)
                files = (self.choice, self.config)
                before = [(path.read_bytes(), path.stat().st_ino)
                          for path in files]
                status, screen = self.drive(
                    (REPLACE_KEY, "y\r"), (KEY_PROMPT, NEW_KEY + b"\ry\r"),
                    args=("antigravity-key",))
                self.assertEqual(status, 0, screen)
                self.assertIn(replaced, screen)
                self.assertEqual(self.key.read_bytes(), NEW_KEY)
                self.assertEqual(self.leaks(NEW_KEY, screen), [])
                status, screen = self.drive(
                    (REPLACE_KEY, "\r"), (REMOVE_KEY, "y\r"),
                    args=("antigravity-key",))
                self.assertEqual(status, 0, screen)
                self.assertTrue(screen.endswith(removed + "\n") or
                                screen.endswith(removed), screen)
                self.assertNotIn("Start kaoiro again", screen)
                self.assertFalse(self.key.exists())
                self.assertEqual([(path.read_bytes(), path.stat().st_ino)
                                  for path in files], before)
                self.assertEqual(self.command("check"), 0)
                self.assertTrue(self.login.exists())

    def test_a_key_change_without_the_lock_changes_nothing(self):
        self.setup_account()
        self.save_key()
        wizard = self.entry.parent / "wizard.mjs"
        self.entry = self.root / "without-lock"
        self.entry.write_text(
            f'#!/bin/sh\nexec node "{wizard}" antigravity-key\n')
        self.entry.chmod(0o755)
        status, screen = self.drive(env=self.env | {"HOME": str(self.home)})
        self.assertEqual(status, 1, screen)
        self.assertIn("does not hold the trial lock", screen)
        self.assertEqual(self.key.read_bytes(), KEY)


if __name__ == "__main__":
    unittest.main()
