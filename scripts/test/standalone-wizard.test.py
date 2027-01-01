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
import termios
import time
import unittest

RUNNER = Path(__file__).resolve().parents[2] / "standalone/runner"
PAIR = "trial-" + "a" * 16 + "\n" + "1" * 64 + "\n"
FOLDER = "/host/shared folder"
ARCH = {"x86_64": "x64", "aarch64": "arm64"}[os.uname().machine]
ENGINE_IDS = ["claude-code", "codex", "antigravity", "grok", "muse"]
NAMES = dict(zip(ENGINE_IDS, (
    "Claude Code", "Codex", "Antigravity", "Grok", "Muse Code")))
# How many numbered questions follow a yes.
NUMBERS = {"claude-code": 1, "codex": 1, "antigravity": 1, "grok": 1,
           "muse": 3}

ACCEPT = "Do you accept and continue?"
GO = "Continue with these choices?"
NUMBER = "Enter a number"
START = "Press Enter to start."
AGAIN = "Press Enter to start the sign-in again."
KEEP = "Use this sign-in?"
RETRY = "Try again?"
KEY_PROMPT = "Gemini API key"
COMPLETE = "Setup is complete\n\nEngines you can use:"
NO_ENGINE = "No engine is selected."
NOT_CONFIRMED = "The sign-in could not be confirmed.\n"
STOPPED_EARLY = re.compile(
    "Setup was stopped before the end|setup を途中で止めました")
# A question with y and n, a numbered one, the Enter before a sign-in, and the
# hidden key.
PROMPT = re.compile(
    r"(?P<yes>[^\n]*\?) \[(?:Y/n|y/N)\] |"
    r"(?P<number>Enter a number|番号を入力してください) \[1\]: |"
    r"^(?P<enter>(?:Press Enter to start|Enter を押すと)[^\n]*)\n"
    r"\([^\n]*\)\n|"
    r"(?P<key>(?:Gemini|OpenAI|xAI|Meta) API (?:key|キー)): ", re.MULTILINE)
COUNTER = re.compile(r"^\((\d+)/(\d+)\) (.+)$", re.MULTILINE)


def use(engine):
    return f"Use {NAMES[engine]}?"


def plain(text):
    """The text without the terminal's sequences, of which the last one can
    still be incomplete."""
    return re.sub(r"\x1b\[[0-9;?]*[A-Za-z]|\x1b(?:\[[0-9;?]*)?$", "", text)


def counters(screen):
    """The step lines of a wizard screen, as (number, total, title)."""
    return [(int(number), int(total), title)
            for number, total, title in COUNTER.findall(screen)]


def assert_counters(test, screen, chosen=None, done=0):
    """Check the step numbers of one wizard screen without a way back (issue
    #1806). They run on from done + 1 without a gap. The total assumes every
    offered engine until the choice is confirmed, and then the chosen ones: 3
    steps, a sign-in for each and the end. A run that stopped passes None."""
    found = counters(screen)
    test.assertTrue(found, screen)
    numbers = [number for number, _, _ in found]
    test.assertEqual(numbers, list(range(done + 1, done + 1 + len(found))),
                     found)
    test.assertEqual({total for _, total, _ in found[:3]},
                     {done + 4 + len(test.engines)}, found)
    if chosen is not None:
        test.assertEqual({total for _, total, _ in found[3:]},
                         {done + 4 + chosen}, found)
        test.assertEqual(numbers[-1], done + 4 + chosen, found)


# It takes everything on its standard input, which must never be a key.
INSTALL = """#!/bin/sh
cat > /dev/null
echo install >> "$KAOIRO_TRIAL_ROOT/calls"
wait=$KAOIRO_TRIAL_ROOT/wait
if [ -f "$wait" ]; then
  stty "$(cat "$wait")" < /dev/tty
  printf 'Fake download? [y/N] '
  while [ -f "$wait" ]; do sleep 0.01; done
  stty sane < /dev/tty
fi
if [ -f "$KAOIRO_TRIAL_ROOT/offline" ]; then
  rm "$KAOIRO_TRIAL_ROOT/offline"
  if [ -f "$KAOIRO_TRIAL_ROOT/damage" ]; then
    echo '{' > "$HOME/runner.config.json"
  fi
  echo "download error" >&2
  exit 1
fi
"""
# Acquisition itself is tested in standalone-acquire.test.mjs.
ACQUIRE = """import { appendFileSync } from "node:fs";
appendFileSync(process.env.KAOIRO_TRIAL_ROOT + "/calls",
  ["acquire", ...process.argv.slice(2)].join(" ") + "\\n");
"""

# Every fake notes where its streams go: a sign-in owns the terminal, and a
# status that the wizard only reads must not touch it.
STREAMS = """root=$KAOIRO_TRIAL_ROOT
streams() {
  for fd in 0 1 2; do
    if test -t "$fd"; then found=terminal; else found=none; fi
    test "$found" = "$1" || echo "$2: stream $fd is $found" >> "$root/calls"
  done
}
"""

# The real CLI owns the terminal and can leave it in raw mode.
CLI = "#!/bin/sh\n" + STREAMS + """
if test -t 1; then shown=" shown"; else shown=; fi
echo "$*$shown" >> "$root/calls"
saved=$(cat "$HOME/login" 2>/dev/null || true)
case "$2 $3" in
  "status --json")
    streams none claude-status
    if [ -f "$root/status" ]; then
      echo "the reason" >&2; exit "$(cat "$root/status")"
    fi
    if [ -f "$root/claude-json" ]; then cat "$root/claude-json"; exit 0; fi
    case "$saved" in
      "") echo '{"loggedIn":false,"authMethod":"none"}'; exit 1 ;;
      console*) echo '{"loggedIn":true,"authMethod":"api_key",' \\
        '"apiKeySource":"/login managed key","email":"secret-account"}' ;;
      *) echo '{"loggedIn":true,"authMethod":"claude.ai",' \\
        '"email":"secret-account"}' ;;
    esac ;;
  "status --text") echo "signed in" ;;
  "logout ")
    if [ -f "$root/logout" ]; then echo "logout error" >&2; exit 1; fi
    rm -f "$HOME/login" ;;
  "login "*)
    streams terminal login
    stty raw -echo
    printf 'private-terminal-output\\r\\n'
    if [ -f "$root/login" ]; then
      result=$(cat "$root/login"); rm "$root/login"
      printf 'provider error\\r\\n'; exit "$result"
    fi
    # A new sign-in stays beside one of the other kind.
    case "$3 $saved" in
      "--claudeai ") echo plan > "$HOME/login" ;;
      "--console ") echo console > "$HOME/login" ;;
      "--claudeai console"*) echo "plan console" > "$HOME/login" ;;
    esac ;;
  *) exit 2 ;;
esac
"""
# What the tests tell the fake of an engine that keeps one method (issue
# #1870): `<engine>-status` replaces its answer about what is saved, with the
# exit status on the first line, then the lines on its standard error and any
# JSON, which goes to standard output;
# `<engine>-next` becomes that file at the next command that changes something;
# `<engine>-fail` names a command, as in ONE, that fails and changes nothing;
# `<engine>-wait` names one that waits while the file is there, after a prompt
# that only the test answers.
ONE_METHOD = STREAMS + """
waits() {
  if [ "$(cat "$root/$1-wait" 2>/dev/null)" = "$2" ]; then
    printf 'Fake %s? [y/N] ' "$2" > /dev/tty
    while [ -f "$root/$1-wait" ]; do sleep 0.01; done
  fi
}
answered() {
  waits "$1" status
  if [ -f "$root/$1-status" ]; then
    sed 1d "$root/$1-status" | grep -v '^{' >&2
    sed 1d "$root/$1-status" | grep '^{'
    exit "$(sed -n 1p "$root/$1-status")"
  fi
}
changes() {
  waits "$1" "$2"
  if [ "$(cat "$root/$1-fail" 2>/dev/null)" = "$2 INT" ]; then kill -INT $$; fi
  if [ "$(cat "$root/$1-fail" 2>/dev/null)" = "$2" ]; then
    # The output of a sign-in belongs on the screen, and only that.
    if [ "$2" = login ]; then exit 7; fi
    echo "secret-account $key"; echo "secret-account $key" >&2; exit 7
  fi
  if [ -f "$root/$1-next" ]; then mv "$root/$1-next" "$root/$1-status"; fi
}
# A new key arrives on standard input and nowhere else.
read_key() {
  key=$(cat)
  if tr '\\0' '\\n' < /proc/$$/environ | grep -qF "$key"; then
    echo "$1: key in the environment" >> "$root/calls"
  fi
}
umask 077
key=
"""

# As measured with 0.180.0: every answer is on standard error, a key is shown
# in part, and a sign-in removes what is saved as soon as it starts.
CODEX_CLI = "#!/bin/sh\n" + ONE_METHOD + """
auth=$HOME/.codex/auth.json
echo "codex $*" >> "$root/calls"
case "$*" in
  "login status")
    streams none codex-status
    echo "secret-account"
    answered codex
    if [ ! -e "$auth" ]; then echo "Not logged in" >&2; exit 1; fi
    case "$(cat "$auth")" in
      account|"{}") echo "Logged in using ChatGPT" >&2 ;;
      ""|broken) echo "Error checking login status: bad file" >&2; exit 1 ;;
      *) echo "API key configured - $(cat "$auth")" >&2
        echo "Authentication is checked when you send a request." >&2 ;;
    esac ;;
  "login --device-auth")
    streams terminal codex-login
    rm -f "$auth"
    changes codex login
    mkdir -p "$HOME/.codex"; echo account > "$auth" ;;
  "login --with-api-key")
    read_key codex
    changes codex save
    mkdir -p "$HOME/.codex"; printf %s "$key" > "$auth" ;;
  logout) changes codex clear; rm -f "$auth" ;;
  *) exit 2 ;;
esac
"""

SECRET = re.compile(r"secret-account|hasAccessToken|hasRefreshToken|"
                    r"isAuthenticated|private-terminal")

# Each answer of the status command. Only "true" is a sign-in.
GROK_CLI = "#!/bin/sh\n" + ONE_METHOD + """
auth=$HOME/.grok/auth.json
echo "grok $*" >> "$root/calls"
case "$*" in
  "whoami --format json")
    streams none grok-status
    echo "secret-account on stderr" >&2
    answered grok
    mode=$(cat "$root/grok-mode" 2>/dev/null || true)
    if [ -z "$mode" ]; then
      if grep -qs account "$auth"; then mode=true; else mode=false; fi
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
    streams terminal grok-login
    printf 'private-terminal-output\\r\\n'
    if [ -f "$root/grok-login-result" ]; then
      result=$(cat "$root/grok-login-result"); rm "$root/grok-login-result"
      exit "$result"
    fi
    changes grok login
    mkdir -p "$HOME/.grok"; echo account > "$auth" ;;
  # As measured, it also succeeds and leaves "{}" when nothing is saved.
  logout) changes grok clear; mkdir -p "$HOME/.grok"; echo '{}' > "$auth" ;;
  *) exit 2 ;;
esac
"""

MUSE_AUTH = ".config/muse/auth.json"
# What `muse logout` leaves, as measured. It counts as nothing saved.
MUSE_NOTHING = '{"schema_version":1,"providers":{}}'
MUSE_SECRET = re.compile(r"secret-account|api_key|allowance|"
                         r"private-terminal")

# Each answer of the usage command. An account's answer is a sign-in. As
# measured (issue #1778), an API key from META_API_KEY or `muse auth set`
# also succeeds, with the reason "api_key", and the interactive CLI saves
# the user's trust in its working directory to trust.json.
MUSE_CLI = "#!/bin/sh\n" + ONE_METHOD + f"nothing='{MUSE_NOTHING}'" + """
echo "muse $*" >> "$root/calls"
echo "judge=${MUSE_DISABLE_APPROVAL_JUDGE-unset}" \\
  "training=${MUSE_CONTRIBUTOR_MODE-unset}" >> "$root/muse-env"
account='"hint":null,"schemaVersion":1,"user":"secret-account"'
auth=$HOME/.config/muse/auth.json
case "$*" in
  "usage --json")
    streams none muse-status
    echo "secret-account on stderr" >&2
    answered muse
    mode=$(cat "$root/muse-mode" 2>/dev/null || true)
    if [ -z "$mode" ]; then
      # A damaged file gets the same words as a missing one.
      if [ -n "$META_API_KEY" ]; then mode=api_key
      else case "$(cat "$auth" 2>/dev/null)" in
        account) mode=allowance ;; expired) mode=terminal ;;
        ""|broken|"$nothing") mode=none ;; *) mode=api_key ;;
      esac; fi
    fi
    case "$mode" in
      allowance) echo '{"allowance":{"weekly":{"used_percent":3}},' \\
        '"reason":null,'"$account}" ;;
      no_allowance) echo '{"allowance":null,"reason":"no_allowance",' \\
        "$account}" ;;
      no_usage) echo '{"allowance":null,"reason":"server_sent_no_usage",' \\
        "$account}" ;;
      none) echo 'muse usage: not logged in: run `muse login` first' >&2
        exit 1 ;;
      terminal|transient|credential_rejected)
        echo "muse usage: usage refresh failed ($mode)" >&2; exit 1 ;;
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
    streams terminal muse-login
    printf 'private-terminal-output\\r\\n'
    if [ -f "$root/muse-login-result" ]; then
      result=$(cat "$root/muse-login-result"); rm "$root/muse-login-result"
      exit "$result"
    fi
    if [ "$(cat "$auth" 2>/dev/null)" = broken ]; then exit 1; fi
    changes muse login
    mkdir -p "${auth%/*}"; echo account > "$auth" ;;
  "auth set --api-key-stdin")
    read_key muse
    # As measured, this and a sign-in leave a damaged file and fail.
    if [ "$(cat "$auth" 2>/dev/null)" = broken ]; then exit 1; fi
    changes muse save
    mkdir -p "${auth%/*}"; printf %s "$key" > "$auth" ;;
  logout)
    changes muse clear
    mkdir -p "${auth%/*}"; echo "$nothing" > "$auth" ;;
  "--provider echo")
    mkdir -p "$HOME/.config/muse"
    printf '{"schema_version":1,"projects":{"%s":' "$PWD" \\
      > "$HOME/.config/muse/trust.json"
    echo '{"decision":"trusted"}}}' >> "$HOME/.config/muse/trust.json" ;;
  *) exit 2 ;;
esac
"""

AGY_CODE = "Fake code? [y/N]"
EMAIL = b"trial-user@example.invalid"

# As measured (issue #1803): the status prints the account's address, exits
# with 0 or 1, and a failed login exits with 1 and keeps an earlier sign-in.
AGY_CLI = "#!/bin/sh\n" + STREAMS + f"""
echo "agy $*" >> "$root/calls"
case "$*" in
  "login --status")
    streams none agy-status
    echo "Signed in as {EMAIL.decode()}"
    echo "Signed in as {EMAIL.decode()}" >&2
    if [ -f "$root/agy-status" ]; then
      mode=$(cat "$root/agy-status")
      if [ "$mode" = INT ]; then trap - INT; kill -INT $$; fi
      exit "$mode"
    fi
    test -f "$HOME/agy-login" || exit 1 ;;
  "login --no-browser")
    streams terminal agy-login
    echo own-terminal-output
    mode=$(cat "$root/agy-login-result" 2>/dev/null || echo 0)
    rm -f "$root/agy-login-result"
    case "$mode" in
      INT) kill -INT $$ ;;
      cooked) trap 'exit 1' INT; printf '{AGY_CODE} '; read -r code ;;
      asks) printf '{AGY_CODE} '; read -r code; mode=0
        echo "agy got $code" >> "$root/calls" ;;
      raw) stty -icanon -isig -echo; printf '{AGY_CODE} '
        dd bs=1 count=1 of=/dev/null 2>/dev/null; stty sane; mode=1 ;;
    esac
    test "$mode" = 0 || exit "$mode"
    touch "$HOME/agy-login" ;;
  *) exit 2 ;;
esac
"""

# Stands in for state.mjs to record each step and to stop the wizard at a
# chosen boundary: "before:<step>", "after:<step>", "readonly:<step>" or
# "slow:<step>".
STATE_SHIM = """import { appendFileSync, chmodSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
const args = process.argv.slice(2);
// Whether the terminal shows input again by the time the step runs.
const tty = spawnSync("stty", ["-a"], { stdio: ["inherit", "pipe", "pipe"] });
const echo = tty.status === 0 ? !/(^|\\s)-(echo|icanon)\\b/.test(tty.stdout)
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


def node_json(script, *args):
    """Run a module script that prints one JSON value."""
    return json.loads(subprocess.run(
        ["node", "--input-type=module", "-e", script, *args],
        capture_output=True, text=True, check=True).stdout)


class Setup(unittest.TestCase):
    """Runs a copy of the runner with only the class's `engines` available and
    a fake program for every engine."""

    engines = ENGINE_IDS
    # Whether state.mjs is replaced by the shim that records its steps.
    shim = False

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.home = self.root / "home"
        self.choice = self.home / "claude-choice"
        self.config = self.home / "runner.config.json"
        self.key = self.home / KEY_NAME
        self.calls = self.root / "calls"
        self.package = self.root / "engines/claude-agent-sdk-linux-x64@1"
        store = self.root / "engines"
        for path, text in (
            (self.root / "current/deploy/kaoiro-runner-engines.sh", INSTALL),
            (self.package / "claude", CLI),
            (store / "codex-linux-x64@1/vendor" /
             (os.uname().machine + "-unknown-linux-musl") / "bin/codex",
             CODEX_CLI),
            *((store / f"{id}-1-linux-{ARCH}/payload/bin/{id}", text)
              for id, text in (("antigravity", AGY_CLI), ("grok", GROK_CLI),
                               ("muse", MUSE_CLI))),
        ):
            path.parent.mkdir(parents=True)
            path.write_text(text)
            path.chmod(0o755)
        # The screens are read without their color, which every test turns on.
        self.env = {**os.environ, "TMPDIR": temp.name, "TERM": "xterm",
                    "KAOIRO_COLOR": "1",
                    "KAOIRO_TRIAL_HOST_FOLDER": FOLDER,
                    "KAOIRO_TRIAL_STATE": temp.name,
                    "KAOIRO_TRIAL_ROOT": temp.name}
        self.env.pop("KAOIRO_LANG", None)
        self.env.pop("KAOIRO_STEPS_DONE", None)
        bin = self.root / "bin"
        shutil.copytree(RUNNER, bin)
        (bin / "acquire.mjs").write_text(ACQUIRE)
        if self.shim:
            (bin / "state.mjs").rename(bin / "state-real.mjs")
            (bin / "state.mjs").write_text(STATE_SHIM)
        set_available(bin, self.engines)
        self.entry = bin / "standalone-runner"
        self.assertEqual(self.command("provision", PAIR), 0)
        (self.root / "steps").unlink(missing_ok=True)
        self.addCleanup(self.home.chmod, 0o700)

    def command(self, name, text="", env=None):
        return subprocess.run(
            [self.entry, name], input=text, text=True, env=env or self.env,
            capture_output=True, timeout=60).returncode

    def called(self, prefix=""):
        """The calls of the fakes, without those of the two installers."""
        if not self.calls.exists():
            return []
        return [line for line in self.calls.read_text().splitlines()
                if line != "install" and not line.startswith("acquire ") and
                line.startswith(prefix)]

    def selected(self):
        return json.loads(self.config.read_text())["capabilities"]

    def records(self):
        return self.choice.read_text().splitlines()

    def steps(self, field="args"):
        path = self.root / "steps"
        return [json.loads(line)[field] for line in
                path.read_text().splitlines()] if path.exists() else []

    def choose(self, *wanted, numbers=None):
        """A y to these engines and Enter, which is no, to the others.
        `numbers` gives the numbers for an engine instead of Enter."""
        steps = []
        for id in filter(self.engines.__contains__, ENGINE_IDS):
            steps.append((use(id), "y\r" if id in wanted else "\r"))
            if id in wanted:
                answers = (numbers or {}).get(id, [""] * NUMBERS.get(id, 0))
                steps += [(NUMBER, answer + "\r") for answer in answers]
        return steps

    def begin(self, *wanted, numbers=None):
        """Everything up to the download."""
        return [(ACCEPT, "y\r"), *self.choose(*wanted, numbers=numbers),
                (GO, "\r")]

    def wizard(self, *steps, args=("wizard",), env=None, ahead=b""):
        """Answer the expected prompts. Return the status and the screen
        without its color, which self.raw keeps. `ahead` is typed before the
        wizard starts.

        An answer is text, bytes, a signal to send to the wizard, a function
        that returns one of these, or a list of parts written one by one:
        bytes, a pause in seconds, a function to call, or "echo" to record in
        self.later whether echo is on at that point. self.echo lists whether
        echo went off at each hidden prompt.
        """
        self.echo, self.later, self.raw = [], [], ""
        pid, terminal = pty.fork()
        if pid == 0:
            os.execve(self.entry, [str(self.entry), *args], env or self.env)
        os.write(terminal, ahead)
        status = None
        # A read can end inside a character or a sequence.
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
                self.raw += decoder.decode(data).replace("\r", "")
                screen = plain(self.raw)
                prompt = PROMPT.search(screen, start)
                if not prompt:
                    continue
                start = prompt.end()
                self.assertTrue(pending, "extra prompt:\n" + screen)
                question, answer = pending.pop(0)
                self.assertEqual(prompt[prompt.lastgroup], question, screen)
                if prompt.lastgroup == "key":
                    self.echo.append(self.echo_off_soon(terminal))
                if callable(answer):
                    answer = answer()
                if isinstance(answer, signal.Signals):
                    os.kill(pid, answer)
                    continue
                for part in answer if isinstance(answer, list) else [answer]:
                    if part == "echo":
                        self.later.append(bool(
                            termios.tcgetattr(terminal)[3] & termios.ECHO))
                    elif isinstance(part, float):
                        time.sleep(part)
                    elif callable(part):
                        part()
                    else:
                        os.write(terminal, part if isinstance(part, bytes)
                                 else part.encode())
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

    def echo_off_soon(self, terminal):
        """Whether echo goes off after the key prompt, within 5 seconds."""
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            if not termios.tcgetattr(terminal)[3] & termios.ECHO:
                return True
            time.sleep(0.01)
        return False

    def completes(self, *steps, **options):
        status, screen = self.wizard(*steps, **options)
        self.assertEqual(status, 0, screen)
        self.assertIn(COMPLETE, screen)
        self.assertEqual(self.command("check"), 0)
        return screen

    def stops(self, expected, *steps, **options):
        """A setup that stops records nothing and starts nothing."""
        status, screen = self.wizard(*steps, **options)
        self.assertEqual(status, expected, screen)
        self.assertEqual(bool(STOPPED_EARLY.search(screen)), expected == 130,
                         screen)
        self.assertNotIn(COMPLETE, screen)
        self.assertFalse(self.choice.exists())
        self.assertEqual(self.command("check"), 78)
        return screen

    def private(self, pattern=None):
        """Fail if an engine's answer reached the record or another file.
        Only the fakes, and what the tests tell them, hold these words."""
        for path in self.root.rglob("*"):
            if path.is_file() and path.relative_to(self.root).parts[0] not in (
                    "bin", "engines", "grok-mode", "muse-mode",
                    "muse-env"):
                self.assertNotRegex(path.read_text(errors="replace"),
                                    pattern or SECRET, path)

    def put(self, id, state):
        """Save this state, and forget what an earlier case left. "in" is what
        a sign-in of the fake leaves, and "new" a key entered in setup."""
        for path in self.root.glob(id + "-*"):
            path.unlink()
        self.calls.unlink(missing_ok=True)
        parts = {ONE[id]["file"]: state}
        if "sign_in" in ONE[id]:
            # Grok's program and kaoiro each keep one of the two.
            parts = {ONE[id]["file"]: {"account": "none", "in": "none",
                                       "both": "key"}.get(state, state),
                     ONE[id]["sign_in"]: {"account": "account", "in": "in",
                                          "both": "account"}.get(
                                              state, "none")}
        for name, part in parts.items():
            path = self.home / name
            if path.is_dir() and not path.is_symlink():
                path.rmdir()
            path.unlink(missing_ok=True)
            if part != "none":
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes({
                    "key": KEY, "new": NEW_KEY, "in": b"account\n",
                    "empty": b"", "two lines": b"one\ntwo\n",
                }.get(part, part.encode()))
                path.chmod(0o600)

    def held(self, id):
        """What is saved now, without what Grok and Muse leave after a
        removal."""
        paths = [self.home / ONE[id][name] for name in ("file", "sign_in")
                 if name in ONE[id]]
        found = [path.read_bytes() if path.exists() else None
                 for path in paths]
        nothing = (b"{}\n", MUSE_NOTHING.encode() + b"\n")
        return [None if data in nothing else data for data in found]

    def leaks(self, value, screen, saved=None):
        """Every surface that shows the value: the screen, and each file
        outside the copies of the runner and the engines, other than the
        key file itself. The step log holds each step's argv and env."""
        found = ["screen"] if value.decode() in screen else []
        for path in sorted(self.root.rglob("*")):
            if (path.is_file() and not path.is_symlink() and
                    path != (saved or self.key) and path.relative_to(
                        self.root).parts[0] not in ("bin", "engines")):
                if value in path.read_bytes():
                    found.append(str(path.relative_to(self.root)))
        return found


class WizardTest(Setup):
    engines = ["claude-code", "codex"]

    def signed_in(self):
        (self.home / "login").write_text("plan\n")

    def test_failed_sign_in_starts_again_before_completion(self):
        (self.root / "login").write_text("5")
        screen = self.completes(
            (ACCEPT, "maybe\r"), (ACCEPT, "YES\r"), *self.choose("claude-code"),
            (GO, "\r"), (START, "\r"), (AGAIN, "\r"), (KEEP, "\r"))
        self.assertIn(COMPLETE + " Claude Code\n", screen)
        # The status stays off the screen until there is a sign-in to keep.
        self.assertEqual(self.called(), [
            "auth status --json", "auth login --claudeai shown",
            "auth status --json", "auth login --claudeai shown",
            "auth status --json", "auth status --text shown"])
        self.assertNotIn("loggedIn", screen)
        self.assertNotIn("secret-account", screen)
        self.assertLess(screen.index("provider error"),
                        screen.index(NOT_CONFIRMED + "\n" + AGAIN))
        # The terminal content must not reach the private state.
        for path in self.home.rglob("*"):
            if path.is_file():
                self.assertNotIn("private-terminal", path.read_text())
        for id in ("antigravity", "grok", "muse"):
            self.assertIn(NAMES[id] + ": not supported in this version",
                          screen)

    def test_every_stop_leaves_setup_incomplete_and_keeps_the_sign_in(self):
        path = [*self.begin("claude-code", "codex"), (KEEP, "\r"),
                (START, "\r"), (KEEP, None)]
        for index, (question, _) in enumerate(path):
            refusals = {"\x03": 130, "\x04": 130}
            if question == ACCEPT:
                refusals |= {"n\r": 78, "\r": 78}
            for answer, expected in refusals.items():
                with self.subTest(index=index, answer=answer):
                    self.signed_in()
                    (self.home / CODEX_AUTH).unlink(missing_ok=True)
                    self.choice.write_text("claude-code-v2\n")
                    self.choice.chmod(0o600)
                    self.calls.unlink(missing_ok=True)
                    login = (self.home / "login").stat()
                    settings = json.loads(self.config.read_text())
                    screen = self.stops(expected, *path[:index],
                                        (question, answer))
                    assert_counters(self, screen)
                    if index < 6:
                        self.assertEqual(self.called(), [])
                    else:
                        settings["capabilities"] = ["claude-code", "codex"]
                    after = (self.home / "login").stat()
                    self.assertEqual((after.st_ino, after.st_mtime_ns),
                                     (login.st_ino, login.st_mtime_ns))
                    self.assertEqual(
                        json.loads(self.config.read_text()), settings)
                    settings["capabilities"] = ["claude-code"]
                    self.config.write_text(json.dumps(settings))

    def test_setup_can_replace_the_sign_in(self):
        self.signed_in()
        self.completes(*self.begin("claude-code"), (KEEP, "n\r"),
                       (START, "\r"), (KEEP, "n\r"), (AGAIN, "\r"),
                       (KEEP, "\r"))
        self.assertEqual(
            self.called().count("auth login --claudeai shown"), 2)

    def test_a_y_typed_before_setup_starts_accepts_nothing(self):
        for ahead in (b"y\r", b"y"):
            with self.subTest(ahead=ahead):
                self.stops(78, (ACCEPT, "\r"), ahead=ahead)

    def test_only_an_empty_line_starts_a_sign_in(self):
        screen = self.completes(
            *self.begin("codex"), (START, "n\r"), (START, "y\r"),
            (START, "  \r"), (KEEP, "\r"))
        self.assertEqual(screen.count(START), 3)
        self.assertEqual(self.called(), [
            "codex login status", "codex login --device-auth",
            "codex login status"])

    def test_download_failure_can_be_retried(self):
        self.signed_in()
        offline = self.root / "offline"
        offline.touch()
        screen = self.stops(78, *self.begin("claude-code"), (RETRY, "n\r"))
        self.assertIn("download error", screen)
        offline.touch()
        self.completes(*self.begin("claude-code"), (RETRY, "\r"),
                       (KEEP, "\r"))

    def test_damage_is_not_a_download_failure(self):
        for name in ("offline", "damage"):
            (self.root / name).touch()
        status, screen = self.wizard(*self.begin("claude-code"),
                                     (RETRY, "\r"))
        self.assertEqual(status, 1, screen)
        self.assertIn("cannot read runner.config.json", screen)
        self.assertFalse(self.choice.exists())

    def test_an_unexpected_status_is_not_a_missing_sign_in(self):
        self.signed_in()
        (self.root / "status").write_text("7")
        status, screen = self.wizard(*self.begin("claude-code"))
        self.assertEqual(status, 1, screen)
        self.assertIn("the reason", screen)
        (self.package / "claude").chmod(0o600)
        status, screen = self.wizard(*self.begin("claude-code"))
        self.assertEqual(status, 1, screen)
        self.assertIn("replace only the engine-cache volume", screen)
        self.assertFalse(self.choice.exists())

    def test_interrupted_children_stop_with_the_same_status(self):
        (self.root / "login").write_text("130")
        self.stops(130, *self.begin("claude-code"), (START, "\r"))
        (self.root / "status").write_text("130")
        self.stops(130, *self.begin("claude-code"))

    def test_each_engine_needs_its_own_yes_and_sign_in(self):
        self.signed_in()
        both = [*self.begin("claude-code", "codex"), (KEEP, "\r")]
        screen = self.completes(*both, (START, "\r"), (KEEP, "\r"))
        self.assertIn(COMPLETE + " Claude Code, Codex\n", screen)
        self.assertNotIn("secret-account", screen)
        for answer in ("n\r", "\r"):
            with self.subTest(answer=answer):
                self.assertEqual(self.records(),
                                 ["claude-code-v2", "codex-v3", PLAN,
                                  CODEX_PLAN])
                self.assertEqual(self.selected(), ["claude-code", "codex"])
                self.calls.unlink()
                screen = self.completes(
                    (ACCEPT, "y\r"), (use("claude-code"), "y\r"),
                    (NUMBER, "\r"), (use("codex"), answer), (GO, "\r"),
                    (KEEP, "\r"))
                self.assertIn(COMPLETE + " Claude Code\n", screen)
                self.assertEqual(self.records(), ["claude-code-v2", PLAN])
                self.assertEqual(self.selected(), ["claude-code"])
                self.assertEqual(self.called("codex"), [])
                # Leaving an engine out keeps what it saved.
                self.assertTrue((self.home / CODEX_AUTH).exists())
                self.completes(*both, (KEEP, "\r"))

    def test_setup_without_a_terminal_changes_nothing(self):
        self.choice.write_text(f"claude-code-v2\n{PLAN}\n")
        self.choice.chmod(0o600)
        self.assertEqual(self.command("wizard", "y\ny\n"), 1)
        self.assertEqual(self.command("check"), 0)
        self.assertEqual(self.called(), [])

    def test_the_container_locale_is_not_read(self):
        screen = self.stops(78, (ACCEPT, "n\r"), env=self.env | {
            "LANG": "ja_JP.UTF-8", "LC_ALL": "ja_JP.UTF-8"})
        self.assertIn(message("en", "noticeHeading"), screen)

    # An object of JavaScript has names like the last two from the start.
    refused = ("はい", "ｙ", "ye", "yess", "constructor", "__proto__")

    def test_only_listed_answers_are_accepted(self):
        japanese = {"env": self.env | {"KAOIRO_LANG": "ja"}}
        accept = message("ja", "noticeQuestion")
        only = message("ja", "yesNoOnly")
        screen = self.stops(78, *((accept, f"{answer}\r")
                                  for answer in (*self.refused, "n")),
                            **japanese)
        self.assertEqual(screen.count(only), len(self.refused))
        claude, codex = (message("ja", "engineQuestion", NAMES[id])
                         for id in self.engines)
        screen = self.stops(
            130, (accept, "y\r"),
            *((claude, f"{answer}\r") for answer in (*self.refused, "")),
            (codex, "\x03"), **japanese)
        self.assertEqual(screen.count(only), len(self.refused))
        self.assertIn(message("ja", "engineSkipped", "Claude Code"), screen)


RECORDS = {"claude-code": "claude-code-v2", "codex": "codex-v3",
           "grok": "grok-v3", "muse": "muse-v3"}
CODEX_AUTH = ".codex/auth.json"
CODEX_PLAN = "codex-method-plan-v1"
CODEX_KEY = "codex-method-key-v2"
GROK_ACCOUNT = "grok-method-account-v1"
GROK_KEY = "grok-method-key-v2"
MUSE_ACCOUNT = "muse-method-account-v1"
MUSE_KEY = "muse-method-key-v2"
JUDGE_ON = "muse-approval-judge-enabled-v4"
JUDGE_OFF = "muse-approval-judge-disabled-v4"
TRAINING_OFF = "muse-contributor-mode-off-v3"
TRAINING_ON = "muse-contributor-mode-on-v3"
PLAN = "claude-code-method-plan-v1"
CONSOLE = "claude-code-method-console-v2"
REMOVE = "Remove the current sign-in?"


class ConsoleTest(Setup):
    """The two ways to sign in to Claude Code (issue #1869)."""

    engines = ["claude-code"]
    methods = {"plan": ("", PLAN, "--claudeai", "a Claude plan"),
               "console": ("2", CONSOLE, "--console", "a Console account")}

    def setUp(self):
        super().setUp()
        self.login = self.home / "login"
        self.json = self.root / "claude-json"

    def start(self, method):
        return self.begin("claude-code",
                          numbers={"claude-code": [self.methods[method][0]]})

    def logins(self):
        return [line for line in self.called() if "status" not in line]

    def test_each_method_signs_in_and_is_recorded(self):
        for method, (_, line, flag, _) in self.methods.items():
            with self.subTest(method=method):
                self.login.unlink(missing_ok=True)
                self.calls.unlink(missing_ok=True)
                screen = self.completes(*self.start(method), (START, "\r"),
                                        (KEEP, "\r"))
                self.assertEqual(self.logins(), [f"auth login {flag} shown"])
                self.assertEqual(self.records(), ["claude-code-v2", line])
                self.assertNotIn("secret-account", screen)
                # The same sign-in is offered the next time.
                self.completes(*self.start(method), (KEEP, "\r"))
                self.assertEqual(len(self.logins()), 1)

    def test_another_sign_in_goes_only_after_a_yes(self):
        for saved, wanted in (("plan", "console"), ("console", "plan"),
                              ("plan console", "console")):
            _, line, flag, name = self.methods[wanted]
            now = self.methods[saved.split()[0]][3]
            keeps = {"\r": 78, "n\r": 78, "\x03": 130, "\x04": 130}
            for answer, expected in keeps.items():
                with self.subTest(saved=saved, answer=answer):
                    self.login.write_text(saved + "\n")
                    screen = self.stops(
                        expected, *self.start(wanted), (REMOVE, "yess\r"),
                        (REMOVE, "constructor\r"), (REMOVE, answer))
                    self.assertIn(f"You are signed in with {now} now.\n"
                                  f"To use your choice ({name})", screen)
                    self.assertEqual(self.logins(), [])
                    self.assertEqual(self.login.read_text(), saved + "\n")
            with self.subTest(saved=saved, answer="y"):
                self.completes(*self.start(wanted), (REMOVE, "y\r"),
                               (START, "\r"), (KEEP, "\r"))
                self.assertEqual(self.logins(), [
                    "auth logout shown", f"auth login {flag} shown"])
                self.assertEqual(self.login.read_text(), wanted + "\n")
                self.assertEqual(self.records(), ["claude-code-v2", line])
                self.calls.unlink()
                self.choice.unlink()

    def test_a_y_typed_during_the_download_removes_nothing(self):
        """Such keys wait in the terminal. None of them answers the question
        that follows, and a Ctrl-C among them still stops setup."""
        self.login.write_text("plan\n")
        wait = self.root / "wait"
        for mode, typed, rest, expected in (
                ("sane", "y\r", [(REMOVE, "\r")], 78),
                ("sane", "y", [(REMOVE, "\r")], 78),
                ("raw", "\x03", [], 130)):
            with self.subTest(typed=typed):
                wait.write_text(mode)
                self.stops(expected, *self.start("console"),
                           ("Fake download?", [typed, wait.unlink]), *rest)
                self.assertEqual(self.logins(), [])
        wait.write_text("sane")
        self.completes(
            *self.start("console"), ("Fake download?", ["n\r", wait.unlink]),
            (REMOVE, "y\r"), (START, "\r"), (KEEP, "\r"))
        self.assertEqual(self.logins(), [
            "auth logout shown", "auth login --console shown"])

    def test_a_failed_removal_stops_before_a_new_sign_in(self):
        self.login.write_text("plan\n")
        (self.root / "logout").touch()
        status, screen = self.wizard(*self.start("console"), (REMOVE, "y\r"))
        self.assertEqual(status, 1, screen)
        self.assertIn("logout error", screen)
        self.assertEqual(self.logins(), ["auth logout shown"])
        self.assertFalse(self.choice.exists())

    def test_only_the_known_answers_count(self):
        """What the pinned version says, and near misses. An answer that does
        not fit never completes either method."""
        plan = {"loggedIn": True, "authMethod": "claude.ai"}
        key = {"loggedIn": True, "authMethod": "api_key",
               "apiKeySource": "/login managed key"}
        other = "You are signed in with another method now."
        for answer, shown in (
            (plan | {"apiKeySource": "/login managed key"}, "a Claude plan"),
            (key | {"apiKeySource": "ANTHROPIC_API_KEY"}, other),
            (key | {"apiKeySource": None}, other),
            (plan | {"authMethod": "constructor"}, other),
            (plan | {"authMethod": "Claude.ai"}, other),
            (plan | {"authMethod": None}, other),
            ({"loggedIn": True}, other),
            (key | {"loggedIn": "true"}, None), (key | {"loggedIn": 1}, None),
            ({"authMethod": "claude.ai"}, None), ({"loggedIn": False}, None),
            ([], None), (None, None), ("", None),
        ):
            with self.subTest(answer=answer):
                self.json.write_text(
                    json.dumps(answer) if answer != "" else "{")
                if shown:
                    screen = self.stops(78, *self.start("console"),
                                        (REMOVE, "\r"))
                    self.assertIn(shown, screen)
                    continue
                for method in self.methods:
                    screen = self.stops(130, *self.start(method),
                                        (START, "\r"), (AGAIN, "\x03"))
                    self.assertIn(NOT_CONFIRMED, screen)
                    self.assertNotIn("is signed in", screen)

    def test_the_kind_is_checked_again_after_the_sign_in(self):
        """The user can choose the other account in the browser."""
        self.json.write_text('{"loggedIn":true,"authMethod":"claude.ai"}')
        path = [*self.start("console"), (REMOVE, "y\r"), (START, "\r")]
        screen = self.stops(78, *path, (REMOVE, "n\r"))
        self.assertEqual(screen.count(NAMES["claude-code"] + " is signed in"),
                         0)
        self.assertEqual(self.logins(), [
            "auth logout shown", "auth login --console shown"])


class ChoiceTest(Setup):
    """Choosing with all five engines, going back, and the numbers."""

    shim = True

    def test_nothing_is_saved_or_fetched_before_the_last_yes(self):
        self.choice.write_text("claude-code-v2\n")
        self.choice.chmod(0o600)
        config = self.config.read_bytes()
        seen = []

        def untouched(answer):
            def check():
                seen.append(answer)
                self.assertEqual(self.steps(), [["begin"]])
                self.assertFalse(self.calls.exists())
                self.assertEqual(self.config.read_bytes(), config)
                return answer
            return check
        choice = self.choose(*ENGINE_IDS)
        self.stops(130, (ACCEPT, untouched("y\r")), *choice,
                   (GO, untouched("n\r")), *choice, (GO, untouched("\x03")))
        self.assertEqual(seen, ["y\r", "n\r", "\x03"])
        self.assertEqual(self.config.read_bytes(), config)

    def test_going_back_keeps_none_of_the_earlier_answers(self):
        first = self.choose("claude-code", "antigravity", "grok", "muse",
                            numbers={"claude-code": ["2"],
                                     "antigravity": ["2"],
                                     "muse": ["1", "2", "2"]})
        second = self.choose("claude-code", "antigravity", "muse")
        none = self.choose()
        screen = self.completes(
            (ACCEPT, "y\r"), *none, *first, (GO, "n\r"), *none, *second,
            (GO, "\r"), *[(START, "\r"), (KEEP, "\r")], (START, "\r"),
            *[(START, "\r"), (KEEP, "\r")])
        self.assertEqual(screen.count(NO_ENGINE), 2)
        self.assertEqual(screen.count(message("en", "reviewBack")), 1)
        self.assertEqual(self.selected(),
                         ["claude-code", "antigravity", "muse"])
        self.assertEqual(self.records(), [
            "claude-code-v2", "antigravity-v2", "muse-v3",
            f"muse-v3-trust={FOLDER}", DN, PLAN, MUSE_ACCOUNT, TRAINING_OFF,
            JUDGE_ON, ACCOUNT_RECORD])
        self.assertEqual(json.loads(self.config.read_text())["antigravity"],
                         {"auth": "personal-sign-in"})
        self.assertEqual(self.called("grok"), [])
        self.assertFalse(self.key.exists())
        # The engines keep their number, and the total shrinks only once.
        found = [(number, total) for number, total, _ in counters(screen)]
        self.assertEqual(found, [
            (1, 9), (2, 9), (2, 9), (3, 9), (2, 9), (2, 9), (3, 9),
            (4, 7), (5, 7), (6, 7), (7, 7)])

    def test_numbers_accept_only_a_listed_one(self):
        only = message("en", "numberOnly", 2)
        wrong = ("0", "3", "12", "a", "y", "②", "-1", "1.0", "１２",
                 "constructor", "__proto__")
        for answer, *lines in (
                ("", TRAINING_OFF, JUDGE_ON), ("1", TRAINING_OFF, JUDGE_ON),
                ("2", TRAINING_ON, JUDGE_OFF), ("２", TRAINING_ON, JUDGE_OFF),
                (" 2 ", TRAINING_ON, JUDGE_OFF)):
            with self.subTest(answer=answer):
                self.put("muse", "account")
                screen = self.completes(
                    *self.begin("muse", numbers={
                        "muse": ["", *wrong, answer, *wrong, answer]}),
                    (KEEP, "\r"))
                self.assertEqual(screen.count(only), 2 * len(wrong))
                self.assertEqual(self.records()[3:], lines)

    def test_every_selection_keeps_the_numbers_honest(self):
        found = node_json(
            "const { createSteps } = await import(process.argv[1]);"
            "const ids = JSON.parse(process.argv[2]);"
            "const offered = ids.map(id => ({ id }));"
            "const out = [];"
            "for (const done of [0, 1]) for (let mask = 1; mask < 32; mask++) {"
            "  const chosen = ids.filter((_, i) => mask & (1 << i));"
            "  const steps = createSteps(done, offered);"
            "  const early = ['notice', 'engines', 'review', 'engines',"
            "    'review'].map(steps.label);"
            "  steps.keep(chosen);"
            "  const late = [...chosen.map(id => 'signin:' + id), 'done']"
            "    .map(steps.label);"
            "  out.push({ done, chosen, early, late });"
            "}"
            "process.stdout.write(JSON.stringify(out));",
            STEPS.as_uri(), json.dumps(ENGINE_IDS))
        self.assertEqual(len(found), 62)
        for case in found:
            done, chosen = case["done"], case["chosen"]
            with self.subTest(done=done, chosen=chosen):
                self.assertEqual(case["early"], [
                    f"({done + n}/{done + 9})" for n in (1, 2, 3, 2, 3)])
                total = done + 4 + len(chosen)
                self.assertEqual(case["late"], [
                    f"({n}/{total})" for n in range(done + 4, total + 1)])

    def test_an_unknown_step_is_refused(self):
        run = subprocess.run(
            ["node", "--input-type=module", "-e",
             "const { createSteps } = await import(process.argv[1]);"
             "createSteps(0, [{ id: 'codex' }]).label('signin:grok');",
             STEPS.as_uri()], capture_output=True, text=True)
        self.assertNotEqual(run.returncode, 0)
        self.assertIn("no such step: signin:grok", run.stderr)

    def test_only_0_and_1_count_as_the_launchers_steps(self):
        values = {"0": 0, "1": 1, "2": 0, "9": 0, "01": 0, "-1": 0, "x": 0,
                  "": 0, "100": 0, " 1": 0}
        for value, done in (*values.items(), (None, 0)):
            with self.subTest(value=value):
                env = dict(self.env)
                if value is not None:
                    env["KAOIRO_STEPS_DONE"] = value
                screen = self.stops(78, (ACCEPT, "n\r"), env=env)
                self.assertEqual(counters(screen)[0][:2],
                                 (done + 1, done + 9), screen)


STEPS = RUNNER / "steps.mjs"
GUIDE = RUNNER.parents[1] / "docs/operations/standalone-trial.md"
SECURITY = RUNNER.parents[1] / "SECURITY.md"
CONSENTS = Path(__file__).resolve().parent / "fixtures/trial-consents"
# The operator approved every byte of these pages (issue #1868), of
# *-engines-failed.txt (issue #1819), *-image-unconfirmed.txt (issue #1827),
# *-windows-unreachable*.txt (issue #1858) and en-help.txt, the guide's section
# on the engines that setup acquires (issue #1752). Each is one digest over the
# names and hashes of a language's files. A changed byte needs a new approval.
APPROVED = {
    "en": "f88447acb4134264cdd5503a4a73a80f35377e335356cfa7a06c4f7215d05b44",
    "ja": "bcd41fa850c61c151936b7afb71e5d75b16d5bf6f035ca6774586b9255b35b62",
}
# The line that setup records for a yes or an answer, and a digest over the
# pages that the user then has read, in both languages. Change the name of the
# line together with its text, so that every user is asked again. The -plan-v1
# and -account-v1 lines kept their names on purpose when the text about the
# other answer changed: these users are not asked again (issue #2203).
BOUND = {
    "claude-code-v2":
        "c8f2f864ebceca5ca6ae0188f823505b2622b81d8accc390e1867b000b4e9f60",
    "codex-v3":
        "57d8fbf262de736de14010d8e5aad3fbc9cfb225601ef31b249c74cbf0cb8d2b",
    "antigravity-v2":
        "45a90d68db2a91e629717eb304f1e5d029db679881f6fdf74ea39711cf7d32ce",
    "grok-v3":
        "a64c59e4c4e545888dfcf301354b1ea3bb9f5b8cc98ae147ff89301d4d4e2bff",
    "muse-v3":
        "5feecbb774ad7a8e92d5374e4210f7b6437841810453a1adae2fa4d9c3b1546f",
    "antigravity-dn-consent-v2":
        "45a90d68db2a91e629717eb304f1e5d029db679881f6fdf74ea39711cf7d32ce",
    "antigravity-personal-sign-in-v2":
        "e2e2772ba1723bd24c1fceb2a01cbc0916761c6f1030d01bf6fdcdf99027b4cb",
    "antigravity-gemini-api-key-v2":
        "e2e2772ba1723bd24c1fceb2a01cbc0916761c6f1030d01bf6fdcdf99027b4cb",
    "claude-code-method-plan-v1":
        "a2d8df2e3107bad5e1e23c7dd43a5d93b0f74a8de309ce7630bf61aa2cce9a97",
    "claude-code-method-console-v2":
        "a2d8df2e3107bad5e1e23c7dd43a5d93b0f74a8de309ce7630bf61aa2cce9a97",
    "codex-method-plan-v1":
        "b3ee161794237ff12c4af72eb4d33eef2775bf4afc0cf0577806a49c05d54abd",
    "codex-method-key-v2":
        "b3ee161794237ff12c4af72eb4d33eef2775bf4afc0cf0577806a49c05d54abd",
    "grok-method-account-v1":
        "2be65e77c397a0cfb52c12ba0b887b5b6c9239d9b12fd2897afb9f5e526598c7",
    "grok-method-key-v2":
        "2be65e77c397a0cfb52c12ba0b887b5b6c9239d9b12fd2897afb9f5e526598c7",
    "muse-method-account-v1":
        "168ddc3582268bcdfe457af1f35703b58279078a0e0e074b2dc81a5a19bc1afb",
    "muse-method-key-v2":
        "168ddc3582268bcdfe457af1f35703b58279078a0e0e074b2dc81a5a19bc1afb",
    "muse-contributor-mode-off-v3":
        "c5acd0640af4761996ba21ab4e51adaa2c6ed89abfd04cecca69e721fe7b17c4",
    "muse-contributor-mode-on-v3":
        "c5acd0640af4761996ba21ab4e51adaa2c6ed89abfd04cecca69e721fe7b17c4",
    "muse-approval-judge-enabled-v4":
        "ebd3ba0f8cfa350249c94bba7837a0451d4c9be0ce5ec454511e6cf6e8d8269b",
    "muse-approval-judge-disabled-v4":
        "ebd3ba0f8cfa350249c94bba7837a0451d4c9be0ce5ec454511e6cf6e8d8269b",
}


def digest(names):
    lines = [f"{hashlib.sha256((CONSENTS / name).read_bytes()).hexdigest()}"
             f"  {name}\n" for name in sorted(names)]
    return hashlib.sha256("".join(lines).encode()).hexdigest()


def approved(language, name):
    return (CONSENTS / f"{language}-{name}.txt").read_text()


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


def section(path, heading):
    """The body of a level 2 section up to the line before the next one."""
    text = path.read_text()
    start = text.index(f"\n## {heading}\n") + 1
    return text[start:text.index("\n\n## ", start) + 1]


class PageTest(Setup):
    """The whole screen of a setup is the approved pages, and nothing else."""

    def test_the_approved_pages_are_unchanged(self):
        for language, expected in APPROVED.items():
            names = [path.name for path in CONSENTS.glob(language + "-*.txt")]
            self.assertGreater(len(names), 20)
            self.assertEqual(digest(names), expected, language)

    def test_each_record_is_bound_to_the_pages_it_stands_for(self):
        lines = node_json(
            "const { antigravityMethods, choices, choiceLine, engines } ="
            "  await import(process.argv[1]);"
            "process.stdout.write(JSON.stringify(["
            "  ...engines.map(({ id, record }) => [record, [id]]),"
            "  ...engines.filter(e => e.judge).map(e => [e.judge, [e.id]]),"
            "  ...choices.flatMap(c => c.words.map(w =>"
            "    [choiceLine(c, w), [c.engine, c.text]])),"
            "  ...Object.values(antigravityMethods).map(line =>"
            "    [line, ['antigravity', 'antigravityMethod']])]));",
            (RUNNER / "engines.mjs").as_uri())
        question = {"antigravityMethod": "antigravity-method",
                    "claudeMethod": "claude-code-method",
                    "codexMethod": "codex-method",
                    "grokMethod": "grok-method", "museMethod": "muse-method",
                    "museTraining": "muse-training",
                    "museJudge": "muse-judge"}
        found = {}
        for line, (engine, *text) in lines:
            pages = ["notice", engine, *(question[name] for name in text)]
            found[line] = digest(f"{language}-{page}.txt" for page in pages
                                 for language in ("en", "ja"))
        self.assertEqual(found, BOUND)

    def expected(self, language, done):
        """The screen of a setup that takes every engine, with an API key for
        Antigravity, as `answers` gives the input."""
        def page(name, number=None, text=""):
            label = f"({number}) " if number else ""
            return "\n" + label + approved(language, name).rstrip("\n") + text
        say = lambda key, *args: message(language, key, *args) + "\n"
        answered = {"claude-code": [("claude-code-method", "2")],
                    "codex": [("codex-method", "")],
                    "grok": [("grok-method", "")],
                    "antigravity": [("antigravity-method", "2")],
                    "muse": [("muse-method", ""), ("muse-training", ""),
                             ("muse-judge", "")]}
        early, late = f"/{done + 9}", f"/{done + 9}"
        screen = page("notice", f"{done + 1}{early}", " y\n")
        screen += page("engines", f"{done + 2}{early}", "\n")
        for id in ENGINE_IDS:
            screen += page(id, text=" y\n") + say("engineUsed", NAMES[id])
            for name, number in answered.get(id, []):
                screen += page(name, text=f" {number}\n")
        rows = zip(ENGINE_IDS, (("claudeConsole",), ("codexUse",),
                                ("antigravityKey",), ("grokUse",),
                                ("museAccount",)))
        screen += page("review", f"{done + 3}{early}", " \n").replace(
            "<choices>", "\n".join(
                "  " + NAMES[id].ljust(14) + message(language, *row)
                for id, row in rows) + "\n" + " " * 16 +
            message(language, "museUse", 0, 1))
        screen += "\n" + say("downloadStarted")
        output = {"claude-code": "private-terminal-output\n", "codex": "",
                  "grok": "private-terminal-output\n",
                  "muse": "private-terminal-output\n"}
        for index, id in enumerate(ENGINE_IDS):
            number = f"{done + 4 + index}{late}"
            if id == "antigravity":
                screen += page("key", number, " \n") + \
                    message(language, "keyConfirm") + " \n"
                continue
            # readline writes one space where a question has no text.
            screen += page("sign-in-" + id, number, "\n \n") + output[id] + \
                "\n"
            if id == "claude-code":
                screen += "signed in\n"
            screen += say("signedIn", NAMES[id]) + \
                message(language, "useSignIn") + " [Y/n] \n"
        names = [NAMES[id] for id in ENGINE_IDS]
        screen += page("done", f"{done + 9}{late}", "\n").replace(
            " " + message(language, "separator").join(
                ("Claude Code", "Antigravity")),
            "\n  " + message(language, "separator").join(names))
        return screen

    def test_a_whole_setup_shows_only_the_approved_pages(self):
        for language, done in (("en", 1), ("ja", 0)):
            with self.subTest(language=language):
                self.setUp()
                ask = lambda key, *args: message(language, key, *args)
                number = (ask("chooseNumber"), "\r")
                start = (ask("signInStart").split("\n")[0], "\r")
                keep = (ask("useSignIn"), "\r")
                uses = {id: [(ask("engineQuestion", NAMES[id]), "y\r")]
                        for id in ENGINE_IDS}
                for id in ("claude-code", "antigravity"):
                    uses[id].append((number[0], "2\r"))
                uses["codex"].append(number)
                uses["grok"].append(number)
                uses["muse"] += [number] * 3
                steps = [(ask("noticeQuestion"), "y\r"),
                         *(step for id in ENGINE_IDS for step in uses[id]),
                         (ask("reviewQuestion"), "\r"), start, keep, start,
                         keep, (ask("keyPrompt").rstrip(":"), KEY + b"\ry\r"),
                         start, keep, start, keep]
                env = self.env | {"KAOIRO_LANG": language,
                                  "KAOIRO_STEPS_DONE": str(done)}
                screen = None
                for color in ("1", ""):
                    status, shown = self.wizard(
                        *steps, env=env | {"KAOIRO_COLOR": color})
                    self.assertEqual(status, 0, shown)
                    # The second setup asks about what the first one saved.
                    if screen is None:
                        screen, colored = shown, self.raw
                        self.maxDiff = None
                        self.assertEqual(shown, self.expected(language, done))
                        for saved in ("login", CODEX_AUTH, ".grok/auth.json",
                                      MUSE_AUTH, KEY_NAME):
                            (self.home / saved).unlink()
                self.assertEqual(shown, screen)
                self.assertNotIn("\x1b[1;38", self.raw)
                self.assertNotRegex(screen, r"\{\{|\}\}|(?m:^## )")
                self.look(colored, language)

    def look(self, raw, language):
        """Each style is there, and the marks of the catalogs choose it."""
        for name in ("noticeHeading", "reviewHeading", "doneHeading"):
            title = re.escape(message(language, name))
            self.assertRegex(raw, r"\x1b\[1;38;5;231;48;5;25m\(\d+/\d+\) " +
                             title + r"\x1b\[K\x1b\[0m\n")
        for text in (message(language, "noticeQuestion") + " [y/N]",
                     message(language, "chooseNumber") + " [1]:",
                     message(language, "keyPrompt")):
            self.assertIn(f"\x1b[1;38;5;16;48;5;153m{text}\x1b[0m ", raw)
        page = message(language, "noticePage")
        for mark, code in ((r"\{\{([^}]*)\}\}", "1;38;5;166"),
                           (r"(?m)^## (.*)$", "1"),
                           (r"(?m)^(https:\S+)$", "4")):
            found = re.findall(mark, page)
            self.assertTrue(found, mark)
            for text in found:
                for line in text.split("\n"):
                    self.assertIn(f"\x1b[{code}m{line.strip()}\x1b[0m", raw)

    def test_the_short_texts_are_the_approved_ones(self):
        for language in ("en", "ja"):
            with self.subTest(language=language):
                say = lambda key, *args: message(language, key, *args)
                rows = "\n".join("  " + name.ljust(14) + say(key)
                                 for name, key in (
                    ("Codex", "codexUse"), ("Codex", "codexKey"),
                    ("Antigravity", "antigravityAccount"),
                    ("Antigravity", "antigravityKey"), ("Grok", "grokUse"),
                    ("Grok", "grokKey"), ("Grok", "notUsed")))
                row = "\n  Muse Code     {}\n" + " " * 16 + "{}"
                rows += row.format(say("museAccount"), say("museUse", 0, 1))
                rows += row.format(say("museKey"), say("museJudgeUse", 1))
                texts = [
                    say("yesNoOnly"), say("numberOnly", 2), say("noEngineYet"),
                    say("reviewBack"), rows, say("engineUsed", "Grok"),
                    say("engineSkipped", "Grok"), say("downloadStarted"),
                    say("signInFailed"), say("signInAgain"),
                    say("signedIn", "Grok"), say("useSignIn") + " [Y/n]",
                    say("interrupted"), say("stopped"), say("consentDeclined"),
                    say("trustUnavailable", "Muse Code"),
                    say("downloadFailed"), say("retry") + " [Y/n]",
                    say("keyConfirm"), say("keySaved", "codex"),
                    say("keyRemoved", "codex"), say("keySaveFailed", "codex"),
                    say("signInReplaces")]
                self.assertEqual("\n\n".join(texts) + "\n",
                                 approved(language, "messages"))
                self.assertEqual(
                    say("downloading", "Claude Code, Grok") + "\n",
                    approved(language, "download"))

    def test_the_pages_about_one_method_are_the_approved_ones(self):
        """The wizard's runs compare the English ones on the screen."""
        for language in ("en", "ja"):
            say = lambda key, *args: re.sub(
                r"\{\{|\}\}", "", message(language, key, *args))
            for id in ONE:
                head, tail = say("keyHeading", id), say("keyPrompt", id)
                pages = {"key": f"{head}\n\n{say('keyPage', id)}\n\n{tail}"}
                if id == "codex":
                    pages |= {
                        "key-new": f"{head}\n\n{say('keyPage', id, 1)}\n\n"
                                   + tail,
                        "change": say("change", id, "account", 1) + "\n\n" +
                        say("changeQuestion") + " [y/N]",
                        "again": say("codexAgain") + "\n\n" +
                        say("codexAgainQuestion") + " [y/N]",
                        "unsure": say("unsure", id)}
                for name, text in pages.items():
                    with self.subTest(language=language, id=id, page=name):
                        self.assertEqual(text + "\n",
                                         approved(language, f"{id}-{name}"))

    def test_no_line_is_wider_than_60_columns(self):
        """An address stands alone and may be longer. Japanese characters take
        two columns. Texts with names are filled in with every set of them."""
        texts = node_json(
            "const { tables } = await import(process.argv[1]);"
            "const [names, one] = process.argv.slice(2).map(JSON.parse);"
            "const keys = ['antigravity', ...one];"
            "const sets = Array.from({ length: 31 }, (_, m) =>"
            "  names.filter((_, i) => (m + 1) >> i & 1));"
            "const out = [];"
            "for (const [language, t] of Object.entries(tables)) {"
            "  const fill = { donePage: sets.map(s =>"
            "      [s.join(t.separator), s.length > 3]),"
            "    downloading: sets.map(s => [s.join(', ')]),"
            "    engineHeading: [['Claude Code', 'Anthropic']],"
            "    museUse: [[true, true], [true, false], [false, true],"
            "      [false, false]], museJudgeUse: [[true], [false]],"
            "    numberOnly: [[2]],"
            "    claudeChange: [t.claudePlanShort, t.claudeConsoleShort,"
            "      t.claudeOtherShort].flatMap((now, _, all) =>"
            "      all.map(wanted => [now, wanted])),"
            "    keyUnsafe: [['/x']], keyLeftover: [['/x']],"
            "    change: one.flatMap(id => ['account', 'key', 'both'].flatMap("
            "      now => [[id, now, true], [id, now, false]])),"
            "    fix: one.map(id => [id]), unsure: one.map(id => [id]) };"
            "  for (const key of ['Heading', 'Prompt', 'Saved', 'Removed',"
            "      'SaveFailed']) fill['key' + key] = keys.map(id => [id]);"
            "  fill.keyPage = keys.flatMap(id => [[id, false], [id, true]]);"
            "  for (const [key, value] of Object.entries(t)) {"
            "    if (typeof value === 'string')"
            "      out.push([language + ' ' + key, value]);"
            "    else for (const args of fill[key] ?? names.map(n => [n]))"
            "      out.push([language + ' ' + key, value(...args)]);"
            "  }"
            "}"
            "process.stdout.write(JSON.stringify(out));",
            (RUNNER / "i18n.mjs").as_uri(), json.dumps(list(NAMES.values())),
            json.dumps(list(ONE)))
        self.assertGreater(len(texts), 300)
        wide = re.compile(r"[\u3000-\u303f\u3041-\u30ff\u4e00-\u9fff]")
        for key, text in texts:
            text = re.sub(r"\{\{|\}\}|(?m:^## )", "", text)
            if key.endswith("Heading"):
                text = "(10/10) " + text
            if text.endswith("?"):
                text += " [y/N]"
            for line in text.split("\n"):
                self.assertNotRegex(
                    line, r"[^\x20-\x7e\u3000-\u303f\u3041-\u30ff"
                    r"\u4e00-\u9fff]", key)
                if not line.startswith("https:"):
                    self.assertLessEqual(len(line) + len(wide.findall(line)),
                                         60, (key, line))

    def test_each_choice_of_a_method_fits_24_rows(self):
        """The choices, the terms and the prompt are on the screen at once."""
        pages = sorted(CONSENTS.glob("*-method.txt"))
        self.assertEqual(len(pages), 2 * len(ENGINE_IDS))
        for page in pages:
            rows = page.read_text().strip("\n").split("\n")
            self.assertLessEqual(len(rows), 24, page.name)

    def test_the_guide_matches_the_approved_help(self):
        self.assertEqual(section(GUIDE, "Grok, Muse and Antigravity"),
                         approved("en", "help"))

    def test_the_guide_quotes_the_warning_that_decides_the_repair(self):
        """In each language, so that nobody who saw the warning signs out."""
        steps = section(GUIDE, "If setup cannot check what is saved")
        either, neither = steps.split("**If it showed neither**")
        self.assertNotIn("logout", either)
        self.assertIn("logout", neither)
        lines = re.findall(r"(?m)^   - `(.+)`$", either)
        self.assertEqual(len(lines), 2)
        for language, line in zip(("en", "ja"), lines):
            path = "/state/home/file"
            self.assertIn(line, message(language, "keyUnsafe", path))
            self.assertNotIn(line, message(language, "keyLeftover", path))
            for engine in ONE:
                self.assertNotIn(line, message(language, "unsure", engine))

    def test_the_security_policy_has_the_notes_of_the_wizard(self):
        """The same words. Only the marks of Markdown and the line breaks
        differ, and the last sentence, which is about setup, is left out."""
        notes = approved("en", "notice").split("\n\n", 1)[1]
        policy = section(SECURITY, "Trying kaoiro on your own machine")
        policy = re.sub(r"(?m)^###? .*own machine$|^### |[<>]", "", policy)
        self.assertEqual(
            policy.split(),
            notes[:notes.index("If you do not accept")].split())


CHANGE = "Remove what is saved now and change?"
SIGN_IN_AGAIN = "Sign in again?"
FIX = "If it happens again, see:\n"
# The engines that keep one method (issue #1870): where a sign-in or a key is
# saved, the commands, the lines of the record and the texts.
ONE = {
    "codex": {
        "file": CODEX_AUTH, "status": "codex login status",
        "login": "codex login --device-auth",
        "save": "codex login --with-api-key", "clear": "codex logout",
        "account": CODEX_PLAN, "key": CODEX_KEY, "ask": "OpenAI API key",
        "names": ("Sign-in with a ChatGPT plan", "OpenAI API key"),
    },
    "grok": {
        "file": "grok-api-key", "sign_in": ".grok/auth.json",
        "status": "grok whoami --format json",
        "login": "grok login --device-auth", "clear": "grok logout",
        "account": GROK_ACCOUNT, "key": GROK_KEY, "ask": "xAI API key",
        "names": ("Sign-in with a Grok account", "xAI API key"),
    },
    "muse": {
        "file": ".config/muse/auth.json", "status": "muse usage --json",
        "login": "muse login", "save": "muse auth set --api-key-stdin",
        "clear": "muse logout", "account": MUSE_ACCOUNT, "key": MUSE_KEY,
        "ask": "Meta API key",
        "names": ("Sign-in with a Meta account", "Meta API key"),
    },
}
# What each engine answers about a state, for a state that it does not hold.
SAYS = {
    "codex": {"none": (1, "Not logged in"),
              "account": (0, "Logged in using ChatGPT"),
              "key": (0, "API key configured - fake***-0001"),
              "unknown": (1, "Error checking login status: offline")},
    # Only about the sign-in: nothing here knows kaoiro's file with the key.
    "grok": {"none": (0, '{"isAuthenticated":false}'),
             "account": (0, '{"isAuthenticated":true}'),
             "unknown": (3, '{"isAuthenticated":true}')},
    "muse": {"none": (1, "muse usage: not logged in: run `muse login` first"),
             "account": (0, '{"schemaVersion":1,"allowance":null,'
                         '"reason":"server_sent_no_usage"}'),
             "key": (0, '{"schemaVersion":1,"allowance":null,'
                     '"reason":"api_key"}'),
             "expired": (1, "muse usage: usage refresh failed (terminal)"),
             "unknown": (1, "muse usage: usage refresh failed (transient)")},
}


class OneMethod:
    """Setup keeps a sign-in or a key, never both, and removes neither without
    a yes. The states and what follows each are a closed table, which holds
    for each engine that has a class below."""

    shim = True
    # Whether a new sign-in loses the saved one as soon as it starts.
    loses = False
    # The states that only this engine has, as rows of the first table.
    more = ()
    # The states with which a sign-in can go on after it ran.
    after_sign_in = ("none", "account")
    # The same after a key was saved or kept.
    after_key = ("key",)
    # The numbered questions after the method, by method.
    rest = {"account": 0, "key": 0}

    def setUp(self):
        super().setUp()
        self.one = ONE[self.engine]
        self.unsure = "\n\n" + message("en", "unsure", self.engine) + "\n"
        self.new = (self.one["ask"], NEW_KEY + b"\ry\r")

    def begins(self, method):
        return self.begin(self.engine, numbers={self.engine: [
            "2" if method == "key" else "1", *[""] * self.rest[method]]})

    def recorded(self, method):
        return [RECORDS[self.engine], self.one[method]]

    def tells(self, name, *lines):
        """See ONE_METHOD about these files."""
        (self.root / f"{self.engine}-{name}").write_text(
            "\n".join(map(str, lines)) + "\n")

    def ran(self):
        """The commands of the engine, as the names in ONE."""
        names = {self.one.get(name): name
                 for name in ("status", "login", "save", "clear")}
        return " ".join(names[line] for line in
                        self.called(self.engine + " "))

    def expected(self, state, ran):
        """The commands of a row of the tables for this engine."""
        return ran

    def ended(self, name, status):
        """The one line about a command, as in ONE, that failed."""
        command = self.one[name].split()[1]
        return (f"standalone-runner: {self.engine} {command} ended with "
                f"{status}")

    def early(self, name, typed):
        """Type this while a command runs, as in ONE, before any prompt."""
        wait = self.root / f"{self.engine}-wait"
        return f"Fake {name}?", [typed, 0.1, "echo", wait.unlink]

    def never(self, status, *steps, **options):
        before = len(self.steps())
        screen = self.stops(status, *steps, **options)
        self.assertNotIn("manual",
                         [step[0] for step in self.steps()[before:]])
        self.assertNotIn("secret-account", screen)
        return screen

    def test_every_saved_state_meets_every_choice(self):
        """The whole table of the start of the page: what is saved, the
        choice, the answers, the commands, what is saved after them and how
        setup ends."""
        sign_in = [(START, "\r"), (KEEP, "\r")]
        again = [(SIGN_IN_AGAIN, "y\r")] if self.loses else []
        other, change = (KEEP_KEY, "n\r"), (CHANGE, "y\r")
        for state, wanted, steps, ran, then, done in (
                ("none", "key", [self.new], "status save status", "new", 0),
                ("none", "account", sign_in, "status login status", "in", 0),
                ("account", "account", [(KEEP, "\r")], "status", "account", 0),
                ("account", "account", [(KEEP, "n\r"), *again, *sign_in],
                 "status login status", "in", 0),
                ("key", "key", [(KEEP_KEY, "\r")], "status status", "key", 0),
                ("key", "key", [other, (REPLACE_KEY, "\r"), self.new],
                 "status save status", "new", 0),
                ("key", "key", [other, (REPLACE_KEY, "n\r"),
                                (REMOVE_KEY, "y\r")],
                 "status clear status", "none", 78),
                ("key", "key", [other, (REPLACE_KEY, "n\r"),
                                (REMOVE_KEY, "\r")], "status", "key", 78),
                ("account", "key", [change, self.new],
                 "status clear status save status", "new", 0),
                ("key", "account", [change, *sign_in],
                 "status clear status login status", "in", 0),
                *self.more):
            with self.subTest(state=state, wanted=wanted, ran=ran):
                self.put(self.engine, state)
                path = [*self.begins(wanted), *steps]
                if done:
                    screen = self.never(done, *path)
                else:
                    screen = self.completes(*path)
                    self.assertEqual(self.records(), self.recorded(wanted))
                self.assertEqual(self.ran(), self.expected(state, ran))
                found = self.held(self.engine)
                self.put(self.engine, then)
                self.assertEqual(found, self.held(self.engine))
                self.assertRegex(screen, r"(?m)^\(4/5\) %s$" % (
                    message("en", "keyHeading", self.engine)
                    if wanted == "key" else
                    message("en", "signInHeading", NAMES[self.engine])))
                # Only the screen that replaces a key says what it removes.
                if self.new in steps:
                    page = message("en", "keyPage", self.engine,
                                   int(REPLACE_KEY in screen))
                    self.assertIn("\n\n" + re.sub(r"[{}]", "", page) +
                                  f"\n\n{self.one['ask']}: \n", screen)
                # Without a question, a line says what a sign-in replaces.
                self.assertEqual(
                    message("en", "signInReplaces") + "\n\nFrom here, " in
                    screen, not self.loses and state in ("account", "expired")
                    and wanted == "account" and "login" in ran)

    def test_only_a_yes_removes_what_is_saved(self):
        account, key = self.one["names"]
        rows = [("account", "key", [], CHANGE, message(
            "en", "change", self.engine, "account", 1), account),
                ("key", "account", [], CHANGE, message(
                    "en", "change", self.engine, "key", 0), key)]
        if self.loses:
            rows.append(("account", "account", [(KEEP, "n\r")], SIGN_IN_AGAIN,
                         message("en", "codexAgain"), "the current sign-in"))
        for state, wanted, before, question, text, name in rows:
            path = [*self.begins(wanted), *before]
            for answers, status in ((["\r"], 78), (["n\r"], 78),
                                    (["yess\r", "\x04"], 130),
                                    (["\x03"], 130)):
                with self.subTest(state=state, answers=answers):
                    self.put(self.engine, state)
                    saved = self.held(self.engine)
                    screen = self.never(status, *path, *(
                        (question, answer) for answer in answers))
                    text = re.sub(r"[{}]", "", text)
                    self.assertIn(name, text)
                    self.assertIn(f"\n\n{text}\n\n{question} [y/N] ", screen)
                    self.assertEqual(self.ran(), "status")
                    self.assertEqual(self.held(self.engine), saved)
            for answer in ("yes\r", "Y\r"):
                with self.subTest(state=state, answer=answer):
                    self.put(self.engine, state)
                    self.never(130, *path, (question, answer), (
                        self.one["ask"] if wanted == "key" else START, "\x03"))
                    self.assertEqual(self.ran(), "status" if before else
                                     self.expected(
                                         state, "status clear status"))

    def test_only_the_known_answers_name_a_state(self):
        """Each answer of the program, and near misses, which name none."""
        shown = {"none": self.one["ask"], "account": CHANGE, "key": KEEP_KEY}
        for state, *answer in self.answers:
            with self.subTest(answer=answer):
                self.put(self.engine, "none")
                self.tells("status", *answer)
                if state:
                    screen = self.never(130, *self.begins("key"),
                                        (shown[state], "\x03"))
                else:
                    screen = self.never(78, *self.begins("key"))
                    self.assertTrue(screen.endswith(self.unsure), screen)
                self.assertEqual(self.ran(), "status")
                # Of a failure, only the exit status is shown.
                failed = [] if state or answer[0] == 0 else [
                    self.ended("status", answer[0])]
                self.assertEqual(re.findall(
                    r"(?m)^standalone-runner: .* ended with .*$", screen),
                    failed)

    def test_the_japanese_screen_says_how_to_go_on(self):
        ask = lambda key, *args: message("ja", key, *args)
        self.put(self.engine, "none")
        self.tells("status", 7, "secret-account")
        screen = self.never(
            78, (ask("noticeQuestion"), "y\r"),
            (ask("engineQuestion", NAMES[self.engine]), "y\r"),
            *[(ask("chooseNumber"), "2\r")] * (1 + self.rest["key"]),
            (ask("reviewQuestion"), "\r"),
            env=self.env | {"KAOIRO_LANG": "ja"})
        self.assertTrue(screen.endswith(
            "\n" + self.ended("status", 7) + "\n\n" +
            ask("unsure", self.engine) + "\n"), screen)

    def test_a_failed_command_keeps_what_is_saved_and_shows_nothing(self):
        other, change = (KEEP_KEY, "n\r"), [(CHANGE, "y\r")]
        failed = message("en", "keySaveFailed", self.engine)
        for state, wanted, fail, steps in (
                ("none", "key", "save", [self.new]),
                ("key", "key", "save", [other, (REPLACE_KEY, "\r"), self.new]),
                ("key", "key", "clear", [other, (REPLACE_KEY, "n\r"),
                                         (REMOVE_KEY, "y\r")]),
                ("key", "account", "clear", change),
                ("account", "key", "clear", change)):
            if fail not in self.expected(state, fail):
                continue
            with self.subTest(state=state, fail=fail):
                self.put(self.engine, state)
                self.tells("fail", fail)
                saved = self.held(self.engine)
                screen = self.never(78, *self.begins(wanted), *steps)
                self.assertTrue(screen.endswith(
                    failed + "\n" if fail == "save" else self.unsure), screen)
                self.assertRegex(screen, r"(?m)^standalone-runner: %s \w+ "
                                 r"ended with 7$" % self.engine)
                self.assertEqual(self.ran(), "status " + fail)
                self.assertEqual(self.held(self.engine), saved)
                self.assertEqual(self.leaks(
                    NEW_KEY, screen, self.home / self.one["file"]), [])
                self.private()

    def test_what_is_saved_is_checked_after_every_change(self):
        """The other half of the table. Only the listed states go on."""
        def switch(answer):
            """For what no command changes: the program's answer changes while
            the question waits."""
            def act():
                (self.root / f"{self.engine}-next").rename(
                    self.root / f"{self.engine}-status")
                return answer
            return act
        change = [(CHANGE, "y\r")]
        for state, wanted, steps, ran, then, good in (
                ("account", "key", change, "clear", "none", ("none",)),
                ("key", "account", change, "clear", "none", ("none",)),
                ("none", "key", [self.new], "save", "new", self.after_key),
                ("key", "key", [(KEEP_KEY, "\r")], "", "key", self.after_key),
                # The second Enter must not start another sign-in.
                ("none", "account", [(START, "\r\r")], "login", "in",
                 self.after_sign_in)):
            ran = self.expected(state, ran)
            if not ran:
                steps = [(ask, switch(answer)) for ask, answer in steps]
            for after, answer in SAYS[self.engine].items():
                if after in good:
                    continue
                with self.subTest(after=after, wanted=wanted, ran=ran):
                    self.put(self.engine, state)
                    self.tells("next", *answer)
                    screen = self.never(78, *self.begins(wanted), *steps)
                    self.assertTrue(screen.endswith(self.unsure), screen)
                    self.assertEqual(self.ran(), " ".join(
                        ["status", *ran.split(), "status"]))
                    found = self.held(self.engine)
                    self.put(self.engine, then)
                    self.assertEqual(found, self.held(self.engine))

    def test_a_sign_in_that_saved_nothing_starts_again_with_a_hint(self):
        self.put(self.engine, "none")
        self.tells("fail", "login")
        path = [*self.begins("account"), (START, "\r")]
        screen = self.never(130, *path, (AGAIN, "\x03"))
        self.assertIn(NOT_CONFIRMED + message("en", "fix", self.engine) +
                      f"\n\n{AGAIN}\n", screen)
        self.put(self.engine, "none")
        self.completes(*path, (KEEP, "\r"))

    def test_a_failed_renewal_keeps_the_sign_in_unless_the_engine_drops_it(
            self):
        again = [(SIGN_IN_AGAIN, "y\r")] if self.loses else []
        path = [*self.begins("account"), (KEEP, "n\r"), *again]
        self.put(self.engine, "account")
        saved = self.held(self.engine)
        self.tells("fail", "login")
        self.never(130, *path, (START, "\x03"))
        self.assertEqual(self.held(self.engine), saved)
        self.never(130, *path, (START, "\r"),
                   (AGAIN if self.loses else KEEP, "\x03"))
        if self.loses:
            self.put(self.engine, "none")
        self.assertEqual(self.held(self.engine) == saved, not self.loses)

    def test_a_setup_stopped_after_the_removal_goes_on_from_nothing(self):
        for state, wanted, at in (("account", "key", self.one["ask"]),
                                  ("key", "account", START)):
            with self.subTest(state=state):
                self.put(self.engine, "none")
                nothing = self.held(self.engine)
                self.put(self.engine, state)
                self.never(130, *self.begins(wanted), (CHANGE, "y\r"),
                           (at, "\x03"))
                self.assertEqual(self.held(self.engine), nothing)
                self.never(130, *self.begins(wanted), (at, "\x03"))

    def test_ctrl_c_during_a_silent_command_stops_setup(self):
        """A removal can take 18 seconds without a network (issue #1872)."""
        for state, fail, step in (("account", "clear", (CHANGE, "y\r")),
                                  ("none", "save", self.new)):
            if fail not in self.expected(state, fail):
                continue
            with self.subTest(fail=fail):
                self.put(self.engine, state)
                self.tells("fail", fail + " INT")
                saved = self.held(self.engine)
                screen = self.never(130, *self.begins("key"), step)
                self.assertNotIn(FIX, screen)
                self.assertEqual(self.held(self.engine), saved)

    def test_the_key_reaches_only_the_file_that_keeps_it(self):
        self.put(self.engine, "none")
        saved = self.home / self.one["file"]
        screen = self.completes(*self.begins("key"), (
            self.one["ask"], NEW_KEY + b"\r\ny\r\n"))
        self.assertEqual(self.echo, [True])
        self.assertEqual(saved.read_bytes(), NEW_KEY)
        self.assertEqual(self.leaks(NEW_KEY, screen, saved), [])
        # The same search finds the key where it is.
        self.assertEqual(self.leaks(NEW_KEY, screen),
                         ["home/" + self.one["file"]])

    def test_a_key_typed_too_early_is_neither_shown_nor_used(self):
        """The commands can take seconds, and only a prompt takes a key."""
        def wait():
            self.tells("wait", "status")
            return self.new[1]
        key = EARLY_KEY + b"\ry\r"
        for state, waiting, then, steps in (
                ("none", "status", NEW_KEY,
                 [self.early("status", key), self.new]),
                ("account", "clear", NEW_KEY,
                 [(CHANGE, "y\r"), self.early("clear", key), self.new]),
                # Neither the answers nor the y after the key replace it.
                ("key", "status", KEY, [
                    self.early("status", b"n\r\r" + key), (KEEP_KEY, "\r")]),
                # After the last prompt of the step.
                ("none", None, NEW_KEY,
                 [(self.one["ask"], wait), self.early("status", key)])):
            with self.subTest(state=state, waiting=waiting):
                self.put(self.engine, state)
                self.tells("wait", waiting)
                before = len(self.steps())
                screen = self.completes(*self.begins("key"), *steps)
                self.assertEqual(self.later, [False])
                self.assertEqual(self.leaks(EARLY_KEY, screen), [])
                self.assertEqual(self.held(self.engine)[0], then)
                # A question still shows its answer, and after the step the
                # terminal shows again what is typed.
                if state == "account":
                    self.assertIn(f"\n{CHANGE} [y/N] y\n", screen)
                echo = dict(zip((args[0] for args in self.steps()[before:]),
                                self.steps("echo")[before:]))
                self.assertIs(echo["manual"], True)
        # Ctrl-C is still a signal, not something typed for later.
        self.put(self.engine, "none")
        self.tells("wait", "status")
        self.never(130, *self.begins("key"), ("Fake status?", "\x03"))
        self.assertEqual(self.ran(), "status")

    def test_a_file_that_is_not_private_stops_before_any_command(self):
        outside = self.root / "outside"
        path = self.home / self.one["file"]
        for name, make in (
                ("link", lambda: path.symlink_to(outside)),
                ("second link", lambda: os.link(outside, path)),
                ("open", lambda: (path.touch(), path.chmod(0o644))),
                ("directory", path.mkdir)):
            for method in ("key", "account"):
                with self.subTest(name=name, method=method):
                    self.put(self.engine, "none")
                    path.parent.mkdir(parents=True, exist_ok=True)
                    outside.write_bytes(KEY)
                    outside.chmod(0o600)
                    make()
                    screen = self.never(78, *self.begins(method))
                    self.assertTrue(screen.endswith(
                        message("en", "keyUnsafe", path) + "\n" +
                        message("en", "fix", self.engine) + "\n"), screen)
                    self.assertEqual(self.ran(), "")
                    self.assertEqual(outside.read_bytes(), KEY)


class CodexMethodTest(OneMethod, Setup):
    engine = "codex"
    engines = [engine]
    loses = True
    answers = (
        ("none", 1, "Not logged in"),
        ("none", 1, "standalone-runner: a line of the entry", "Not logged in"),
        ("account", 0, "Logged in using ChatGPT"),
        ("key", 0, "API key configured - fake***-0001", "Another line."),
        (None, 0, "Logged in using ChatGPT", "API key configured - fake***"),
        (None, 1, "Not logged in", "Logged in using ChatGPT"),
        (None, 0, "Not logged in"), (None, 1, "Logged in using ChatGPT"),
        (None, 1, "API key configured - fake***-0001"),
        (None, 0, "Logged in using a workspace"), (None, 0, ""),
        (None, 0, "Logged in using ChatGPT."), (None, 7, "Not logged in"),
        (None, 1, " Not logged in"), (None, 1, "not logged in"))

    def test_a_key_typed_while_another_is_saved_reaches_no_later_page(self):
        """The question of the next engine would show it."""
        set_available(self.root / "bin", ["codex", "grok"])
        self.engines = ["codex", "grok"]

        def save():
            self.tells("wait", "status")
            return self.new[1]
        screen = self.completes(
            *self.begin("codex", "grok", numbers={"codex": ["2"]}),
            (self.one["ask"], save),
            self.early("status", EARLY_KEY + b"\r"),
            (START, "\r"), (KEEP, "\r"))
        self.assertEqual(self.leaks(EARLY_KEY, screen), [])

    def test_a_damaged_file_is_never_taken_for_nothing(self):
        """`{}` counts as a sign-in, because Codex itself says so."""
        for state, method, status, steps in (
                *((state, method, 78, []) for state in ("empty", "broken")
                  for method in ("key", "account")),
                ("{}", "key", 78, [(CHANGE, "\r")]),
                ("{}", "account", 130, [(KEEP, "\x03")])):
            with self.subTest(state=state, method=method):
                self.put("codex", state)
                saved = self.held("codex")
                screen = self.never(status, *self.begins(method), *steps)
                self.assertEqual(screen.endswith(self.unsure), not steps)
                self.assertEqual(self.held("codex"), saved)
        # The words for nothing saved, while a file is there.
        self.tells("status", 1, "Not logged in")
        self.assertTrue(self.never(78, *self.begins("account"))
                        .endswith(self.unsure))


class GrokMethodTest(OneMethod, Setup):
    engine = "grok"
    engines = [engine]
    after_key = ("none",)
    # Every other answer is in GrokTest.
    answers = (("none", *SAYS["grok"]["none"]),
               ("account", *SAYS["grok"]["account"]),
               (None, *SAYS["grok"]["unknown"]))

    def setUp(self):
        super().setUp()
        sign_in = [(START, "\r"), (KEEP, "\r")]
        change = (CHANGE, "y\r")
        self.more = (
            ("two lines", "key", [(KEEP_KEY, "\r")], "status status",
             "two lines", 78),
            ("two lines", "key", [(KEEP_KEY, "n\r"), (REPLACE_KEY, "\r"),
                                  self.new], "status save status", "new", 0),
            ("two lines", "account", [change, *sign_in],
             "status clear status login status", "in", 0),
            ("both", "key", [change, self.new],
             "status clear status save status", "new", 0),
            ("both", "account", [change, *sign_in],
             "status clear status login status", "in", 0))

    def expected(self, state, ran):
        """kaoiro saves and removes the key itself."""
        no = {"save"} if state in ("account", "both") else {"save", "clear"}
        return " ".join(name for name in ran.split() if name not in no)

    def test_the_question_names_both_when_both_are_saved(self):
        for method in ("key", "account"):
            self.put("grok", "both")
            screen = self.never(78, *self.begins(method), (CHANGE, "\r"))
            self.assertIn("\n\nSaved now:\n  Sign-in with a Grok account\n"
                          "  xAI API key\n\nTo change", screen)
            self.assertEqual(self.held("grok"), [KEY, b"account"])

    def test_a_failed_save_keeps_the_previous_key(self):
        def locked():
            self.home.chmod(0o500)
            return self.new[1]
        for state, before in (("none", []), ("key", [
                (KEEP_KEY, "n\r"), (REPLACE_KEY, "\r")])):
            with self.subTest(state=state):
                self.put("grok", state)
                saved = self.held("grok")
                status, screen = self.wizard(*self.begins("key"), *before, (
                    self.one["ask"], locked))
                self.home.chmod(0o700)
                self.assertEqual(status, 78, screen)
                self.assertTrue(screen.endswith(
                    message("en", "keySaveFailed", "grok") + "\n"), screen)
                self.assertEqual(self.held("grok"), saved)
                self.assertEqual(self.leaks(NEW_KEY, screen), [])
                self.assertFalse(self.choice.exists())

    def test_a_key_that_cannot_be_removed_stops_with_the_same_page(self):
        def locked():
            self.home.chmod(0o500)
            return "y\r"
        for method, steps in (
                ("account", [(CHANGE, locked)]),
                ("key", [(KEEP_KEY, "n\r"), (REPLACE_KEY, "n\r"),
                         (REMOVE_KEY, locked)])):
            with self.subTest(method=method):
                self.put("grok", "key")
                status, screen = self.wizard(*self.begins(method), *steps)
                self.home.chmod(0o700)
                self.assertEqual(status, 78, screen)
                self.assertTrue(screen.endswith(self.unsure), screen)
                self.assertNotIn("ended with", screen)
                self.assertEqual(self.ran(), "status")
                self.assertEqual(self.held("grok"), [KEY, None])
                self.assertFalse(self.choice.exists())

    def test_an_interrupted_save_is_reported_and_kept(self):
        left = self.home / ".grok-api-key.interrupted"
        for method, at in (("key", self.one["ask"]), ("account", START)):
            self.put("grok", "none")
            left.write_bytes(KEY)
            screen = self.never(130, *self.begins(method), (at, "\x03"))
            self.assertIn(message("en", "keyLeftover", left) + "\n", screen)
            self.assertEqual(left.read_bytes(), KEY)


class MuseMethodTest(OneMethod, Setup):
    engine = "muse"
    engines = [engine]
    rest = {"account": 2, "key": 1}
    after_sign_in = ("none", "account", "expired")
    # Its answers with exit status 0 are in MuseTest.
    answers = (
        ("none", *SAYS["muse"]["none"]),
        ("none", 1, "standalone-runner: a line", SAYS["muse"]["none"][1]),
        ("account", *SAYS["muse"]["expired"]),
        ("account", 1,
         "muse usage: usage refresh failed (credential_rejected)"),
        (None, *SAYS["muse"]["unknown"]), (None, 1, ""),
        (None, 1, SAYS["muse"]["none"][1], SAYS["muse"]["expired"][1]),
        (None, 0, SAYS["muse"]["none"][1]),
        (None, 2, SAYS["muse"]["none"][1]),
        (None, 2, SAYS["muse"]["expired"][1]),
        (None, 1, "muse usage: not logged in"),
        (None, 1, "usage refresh failed (terminal)"),
        (None, 1, SAYS["muse"]["expired"][1] + " again"))

    def setUp(self):
        super().setUp()
        self.more = (
            ("expired", "account", [(START, "\r"), (KEEP, "\r")],
             "status login status", "in", 0),
            ("expired", "key", [(CHANGE, "y\r"), self.new],
             "status clear status save status", "new", 0))

    def recorded(self, method):
        record, line = super().recorded(method)
        return [record, f"{record}-trust={FOLDER}", line, TRAINING_OFF,
                JUDGE_ON]

    def test_a_sign_in_that_is_expired_at_once_can_start_again(self):
        self.put("muse", "none")
        self.tells("next", *SAYS["muse"]["expired"])
        screen = self.never(130, *self.begins("account"), (START, "\r"),
                            (AGAIN, "\x03"))
        self.assertIn(message("en", "signInReplaces") + f"\n\n{AGAIN}\n",
                      screen)
        self.assertNotIn(NOT_CONFIRMED, screen)

    def test_a_damaged_file_leads_to_the_page_with_the_repair(self):
        """Muse calls it nothing saved, but saves nothing over it."""
        for method, status, steps, text in (
                ("key", 78, [self.new], "keySaveFailed"),
                ("account", 130, [(START, "\r"), (AGAIN, "\x03")], "fix")):
            with self.subTest(method=method):
                self.put("muse", "broken")
                saved = self.held("muse")
                screen = self.never(status, *self.begins(method), *steps)
                self.assertIn(message("en", text, "muse"), screen)
                self.assertEqual(self.held("muse"), saved)


class GrokTest(Setup):
    engines = ["claude-code", "codex", "grok"]

    def setUp(self):
        super().setUp()
        self.status = self.root / "grok-mode"

    def test_grok_alone_completes_with_its_own_sign_in(self):
        screen = self.completes(*self.begin("grok"), (START, "\r"),
                                (KEEP, "\r"))
        self.assertIn(COMPLETE + " Grok\n", screen)
        assert_counters(self, screen, chosen=1)
        self.assertEqual(self.records(), ["grok-v3", GROK_ACCOUNT])
        self.assertEqual(self.selected(), ["grok"])
        self.assertIn(f"acquire install --root {self.root} --engine grok",
                      self.calls.read_text().splitlines())
        # Neither Claude Code nor Codex starts, and no status is on a terminal.
        self.assertEqual(self.called(), [
            "grok whoami --format json", "grok login --device-auth",
            "grok whoami --format json"])
        self.assertNotRegex(screen.replace("private-terminal-output", ""),
                            SECRET)
        self.private()

    def test_an_unselected_grok_keeps_the_existing_paths(self):
        for engine in ("claude-code", "codex"):
            screen = self.completes(*self.begin(engine), (START, "\r"),
                                    (KEEP, "\r"))
            self.assertIn(f"{COMPLETE} {NAMES[engine]}\n", screen)
            assert_counters(self, screen, chosen=1)
            self.assertEqual(self.records()[0], RECORDS[engine])
            self.assertEqual(len(self.records()), 1 + NUMBERS.get(engine, 0))
            self.assertEqual(self.selected(), [engine])
        self.assertNotIn("grok", self.calls.read_text())

    def test_only_a_boolean_with_success_names_a_state(self):
        for mode in ("string", "number", "malformed", "missing", "empty",
                     "fail", "5"):
            with self.subTest(mode=mode):
                self.status.write_text(mode)
                screen = self.stops(78, *self.begin("grok"))
                self.assertIn("could not check what is saved for Grok", screen)
                self.assertNotIn("Grok is signed in", screen)
                self.assertNotRegex(screen, SECRET)
                self.private()
        self.assertNotIn("stream", self.calls.read_text())

    def test_a_failing_grok_blocks_completion_of_every_engine(self):
        (self.home / "login").write_text("plan\n")
        self.status.write_text("string")
        path = [*self.begin("claude-code", "grok"), (KEEP, "\r")]
        self.stops(78, *path)
        self.assertEqual(self.selected(), ["claude-code", "grok"])
        self.status.unlink()
        screen = self.completes(*path, (START, "\r"), (KEEP, "\r"))
        self.assertIn(COMPLETE + " Claude Code, Grok\n", screen)
        self.assertEqual(self.records(), [
            "claude-code-v2", "grok-v3", PLAN, GROK_ACCOUNT])

    def test_eof_interrupt_and_cancelled_login_never_complete(self):
        path = [*self.begin("grok"), (START, "\r"), (KEEP, None)]
        for index in range(3, len(path)):
            for answer in ("\x03", "\x04"):
                with self.subTest(index=index, answer=answer):
                    self.put("grok", "none")
                    self.stops(130, *path[:index], (path[index][0], answer))
        # An interrupted status or login stops with the same status.
        for name, steps in (("grok-mode", path[:-2]),
                            ("grok-login-result", path[:-1])):
            with self.subTest(child=name):
                self.put("grok", "none")
                (self.root / name).write_text("130")
                self.stops(130, *steps)
                (self.root / name).unlink(missing_ok=True)
        # A login that fails and saves nothing never completes.
        self.put("grok", "none")
        (self.root / "grok-login-result").write_text("1")
        self.stops(130, *path[:-1], (AGAIN, "\x03"))
        self.assertNotIn("stream", self.calls.read_text())
        # The existing sign-in survives every stop.
        self.put("grok", "account")
        self.stops(130, *path[:-2], (KEEP, "\x03"))
        self.completes(*path[:-2], (KEEP, "\r"))
        self.assertEqual(self.held("grok"), [None, b"account"])


class MuseTest(Setup):
    engines = ["claude-code", "codex", "muse"]
    # What `muse`, which turns the judge off, records.
    trusted = ["muse-v3", f"muse-v3-trust={FOLDER}", MUSE_ACCOUNT,
               TRAINING_OFF, JUDGE_OFF]

    def setUp(self):
        super().setUp()
        self.status = self.root / "muse-mode"
        self.muse = self.begin("muse", numbers={"muse": ["", "", "2"]})

    def check(self, folder=FOLDER):
        return self.command("check", env={
            **self.env, "KAOIRO_TRIAL_HOST_FOLDER": folder})

    def hidden(self, screen):
        """Fail if the status output or a key reached the screen or a file."""
        self.assertNotRegex(screen.replace("private-terminal-output", ""),
                            MUSE_SECRET)
        self.private(MUSE_SECRET)

    def test_muse_alone_completes_with_trust_for_the_exact_folder(self):
        screen = self.completes(*self.muse, (START, "\r"), (KEEP, "\r"))
        self.assertIn(COMPLETE + " Muse Code\n", screen)
        assert_counters(self, screen, chosen=1)
        self.assertEqual(self.records(), self.trusted)
        self.assertEqual(self.selected(), ["muse"])
        for other in (FOLDER + "/", "/host/Shared folder", "/host/other"):
            self.assertEqual(self.check(other), 78, other)
        self.assertIn(f"acquire install --root {self.root} --engine muse",
                      self.calls.read_text().splitlines())
        # Neither Claude Code nor Codex starts, and no status is on a terminal.
        self.assertEqual(self.called(), [
            "muse usage --json", "muse login", "muse usage --json"])
        self.hidden(screen)

    def test_an_unselected_muse_keeps_other_paths(self):
        for engine in ("claude-code", "codex"):
            screen = self.completes(*self.begin(engine), (START, "\r"),
                                    (KEEP, "\r"))
            self.assertEqual(self.records()[0], RECORDS[engine])
            self.assertEqual(len(self.records()), 1 + NUMBERS.get(engine, 0))
            self.assertEqual(self.selected(), [engine])
        self.assertNotIn("muse", self.calls.read_text())

    def test_each_setup_replaces_both_answers(self):
        """Neither the wizard nor its sign-in passes an inherited value on."""
        env = {**self.env, "MUSE_DISABLE_APPROVAL_JUDGE": "1",
               "MUSE_CONTRIBUTOR_MODE": "1",
               "KAOIRO_MUSE_TRUST_WORKSPACE": "on"}
        self.put("muse", "account")
        rows = {"": ("no", "yes"), "1": ("no", "yes"), "2": ("yes", "no")}
        for training, judge, *lines in (
                ("2", "2", TRAINING_ON, JUDGE_OFF),
                ("1", "1", TRAINING_OFF, JUDGE_ON),
                ("2", "", TRAINING_ON, JUDGE_ON),
                ("", "2", TRAINING_OFF, JUDGE_OFF)):
            with self.subTest(training=training, judge=judge):
                screen = self.completes(
                    *self.begin("muse", numbers={
                        "muse": ["", training, judge]}),
                    (KEEP, "\r"), env=env)
                self.assertEqual(self.records(), [*self.trusted[:3], *lines])
                self.assertIn(f"Training: {rows[training][0]}. "
                              f"Automatic judge: {rows[judge][1]}\n", screen)
        env_lines = (self.root / "muse-env").read_text().splitlines()
        self.assertEqual(set(env_lines), {"judge=unset training=unset"})
        self.assertEqual(len(env_lines), len(self.called("muse ")))

    def test_with_a_key_the_question_about_training_is_not_asked(self):
        """Contributor mode belongs to the subscription (issue #1872). An
        answer from before the way back does not stay either."""
        self.put("muse", "key")
        for judge, line in (("", JUDGE_ON), ("2", JUDGE_OFF)):
            with self.subTest(judge=judge):
                first = self.begin("muse", numbers={"muse": ["1", "2", ""]})
                second = self.choose("muse", numbers={"muse": ["2", judge]})
                screen = self.completes(*first[:-1], (GO, "n\r"), *second,
                                        (GO, "\r"), (KEEP_KEY, "\r"))
                self.assertEqual(screen.count("May Meta use what you send"), 1)
                self.assertEqual(self.records(), [
                    *self.trusted[:2], MUSE_KEY, TRAINING_OFF, line])
                self.assertIn(
                    "\n  Muse Code     Meta API key\n                "
                    f"Automatic judge: {'no' if judge else 'yes'}\n", screen)

    def test_without_a_usable_folder_muse_is_left_out(self):
        others = [(use(id), "\r") for id in self.engines[:2]]
        for folder in (None, "", "host/shared folder"):
            with self.subTest(folder=folder):
                env = dict(self.env)
                env.pop("KAOIRO_TRIAL_HOST_FOLDER")
                if folder is not None:
                    env["KAOIRO_TRIAL_HOST_FOLDER"] = folder
                screen = self.stops(130, (ACCEPT, "y\r"), *others,
                                    (others[0][0], "\x03"), env=env)
                self.assertIn(
                    message("en", "trustUnavailable", "Muse Code"), screen)
                self.assertIn(NO_ENGINE, screen)
                self.assertNotIn("Muse Code (Meta)", screen)
        self.assertEqual(self.called(), [])

    def test_only_an_account_answer_completes(self):
        for mode in ("allowance", "no_allowance", "no_usage"):
            with self.subTest(mode=mode):
                self.status.write_text(mode)
                screen = self.completes(*self.muse, (KEEP, "\r"))
                self.assertEqual(self.records(), self.trusted)
                self.hidden(screen)
        self.choice.unlink()
        for mode, status, steps in (
                ("none", 130, [(START, "\r"), (AGAIN, "\x03")]),
                ("api_key", 78, [(CHANGE, "\r")]),
                *((mode, 78, []) for mode in (
                    "api_key_quota", "other", "no_reason", "null_both", "list",
                    "text_quota", "quota_reason", "version", "version_text",
                    "malformed", "plain", "empty", "null", "fail", "5"))):
            with self.subTest(mode=mode):
                self.status.write_text(mode)
                screen = self.stops(status, *self.muse, *steps)
                self.assertEqual("could not check" in screen, not steps)
                self.assertNotIn("Muse Code is signed in", screen)
                self.hidden(screen)
        self.assertNotIn("stream", self.calls.read_text())

    def test_a_key_from_elsewhere_never_completes_the_account(self):
        self.put("muse", "account")
        fake = "kaoiro-fake-not-a-secret"
        # Muse prefers a key in its environment to what is saved, so none from
        # outside may reach it.
        self.hidden(self.completes(
            *self.muse, (KEEP, "\r"),
            env={**self.env, "META_API_KEY": fake}))
        self.choice.unlink()
        # A key saved with the CLI's own command goes only after a yes.
        saved = subprocess.run(
            [self.entry, "cli", "muse", "auth", "set", "--api-key-stdin"],
            input=fake, text=True, env=self.env, capture_output=True,
            timeout=60)
        self.assertEqual(saved.returncode, 0, saved.stderr)
        self.hidden(self.stops(78, *self.muse, (CHANGE, "\r")))
        self.assertEqual(self.held("muse"), [fake.encode()])
        self.completes(*self.muse, (CHANGE, "y\r"), (START, "\r"),
                       (KEEP, "\r"))
        self.assertEqual(self.records(), self.trusted)

    def test_a_trust_saved_by_muse_itself_changes_nothing(self):
        """Muse saves the trust accepted in its own CLI. kaoiro neither
        reads nor changes it."""
        workspace = self.root / "workspace"
        workspace.mkdir()
        subprocess.run(
            [self.root / f"engines/muse-1-linux-{ARCH}/payload/bin/muse",
             "--provider", "echo"],
            cwd=workspace, env={**self.env, "HOME": str(self.home)},
            check=True, timeout=60)
        saved = self.home / ".config/muse/trust.json"
        before, stamp = saved.read_bytes(), saved.stat().st_mtime_ns
        self.assertIn(f'"{workspace}":{{"decision":"trusted"}}'.encode(),
                      before)
        self.completes(*self.begin("claude-code"), (START, "\r"), (KEEP, "\r"))
        self.assertEqual(self.records(), ["claude-code-v2", PLAN])
        self.assertEqual(self.called("muse "), ["muse --provider echo"])
        # Accepting records kaoiro's own answer for the launcher's path.
        self.completes(*self.muse, (START, "\r"), (KEEP, "\r"))
        self.assertEqual(self.records(), self.trusted)
        self.assertEqual(self.check(str(workspace)), 78)
        self.assertEqual((saved.read_bytes(), saved.stat().st_mtime_ns),
                         (before, stamp))

    def test_a_failing_muse_blocks_completion_of_every_engine(self):
        (self.home / "login").write_text("plan\n")
        self.status.write_text("malformed")
        path = [*self.begin("claude-code", "muse",
                            numbers={"muse": ["", "", "2"]}), (KEEP, "\r")]
        self.stops(78, *path)
        self.assertEqual(self.selected(), ["claude-code", "muse"])
        self.status.unlink()
        screen = self.completes(*path, (START, "\r"), (KEEP, "\r"))
        self.assertIn(COMPLETE + " Claude Code, Muse Code\n", screen)
        self.assertEqual(self.records(), [
            "claude-code-v2", *self.trusted[:2], PLAN, *self.trusted[2:]])

    def test_eof_interrupt_and_cancelled_login_never_complete(self):
        path = [*self.muse, (START, "\r"), (KEEP, None)]
        for index in range(3, len(path)):
            for answer in ("\x03", "\x04"):
                with self.subTest(index=index, answer=answer):
                    self.put("muse", "none")
                    self.stops(130, *path[:index], (path[index][0], answer))
        # An interrupted status or login stops with the same status.
        for name, steps in (("muse-mode", path[:-2]),
                            ("muse-login-result", path[:-1])):
            with self.subTest(child=name):
                self.put("muse", "none")
                (self.root / name).write_text("130")
                self.stops(130, *steps)
                (self.root / name).unlink(missing_ok=True)
        # A login that fails and saves nothing never completes, and the
        # existing sign-in survives every stop.
        self.put("muse", "none")
        (self.root / "muse-login-result").write_text("1")
        self.stops(130, *path[:-1], (AGAIN, "\x03"))
        self.assertNotIn("stream", self.calls.read_text())
        self.put("muse", "account")
        self.stops(130, *path[:-2], (KEEP, "\x03"))
        self.completes(*path[:-2], (KEEP, "\r"))
        self.assertEqual(self.held("muse"), [b"account"])


DN = "antigravity-dn-consent-v2"
KEY_HEADING = "Gemini API key for Antigravity"
KEY_INVALID = "This key was not saved."
KEEP_KEY = "Keep using the saved key?"
REPLACE_KEY = "Replace it with a new key?"
REMOVE_KEY = "Remove the saved key?"
KEY_NAME = "antigravity-gemini-api-key"
KEY_RECORD = "antigravity-gemini-api-key-v2"
ACCOUNT_RECORD = "antigravity-personal-sign-in-v2"
# Synthetic values only. No real key is ever used here.
KEY = b"fake-gemini-key-0123456789abcdef"
NEW_KEY = b"fake-gemini-key-fedcba9876543210"
EARLY_KEY = b"fake-early-key-13579"


class Antigravity(Setup):
    """The key is read with echo off. The Google account is the first of the
    two ways and the key the second (issues #1781 and #1803)."""

    engines = ["claude-code", "codex", "antigravity"]
    shim = True

    def setUp(self):
        super().setUp()
        self.by_key = self.begin("antigravity", numbers={"antigravity": ["2"]})
        self.account = self.begin("antigravity")

    def setup_key(self, value=KEY):
        return self.completes(*self.by_key, (KEY_PROMPT, value + b"\ry\r"))

    def save_key(self):
        self.key.write_bytes(KEY)
        self.key.chmod(0o600)

    def config_antigravity(self):
        return json.loads(self.config.read_text()).get("antigravity")


class AntigravityKeyTest(Antigravity):
    def test_each_surface_shows_the_key_when_it_is_there(self):
        # Positive controls through the same collection and search.
        screen = self.stops(
            78, (ACCEPT, KEY.decode() + "\r"), (ACCEPT, "n\r"),
            env=self.env | {"PLANTED": KEY.decode()})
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
        # The last step is the check that follows, without a terminal.
        self.assertEqual(set(self.steps("echo")[3:-1]), {True})
        self.assertIn(COMPLETE + " Antigravity\n", screen)
        assert_counters(self, screen, chosen=1)
        self.assertEqual(len(re.findall(
            r"^\(\d+/\d+\) %s$" % KEY_HEADING, screen, re.MULTILINE)), 1)
        self.assertEqual(self.key.read_bytes(), KEY)
        stat = self.key.lstat()
        self.assertEqual((stat.st_mode & 0o777, stat.st_nlink,
                          stat.st_uid), (0o600, 1, os.getuid()))
        self.assertEqual(self.config_antigravity(), {
            "auth": "gemini-api-key", "api_key_file": str(self.key)})
        self.assertEqual(self.records(), ["antigravity-v2", DN, KEY_RECORD])
        self.assertEqual(self.selected(), ["antigravity"])
        self.assertEqual(self.leaks(KEY, screen), [])
        # The key file comes last, and only after the selection is saved.
        self.assertEqual([step[0] for step in self.steps()
                          if step[0] != "acquired"],
                         ["begin", "select", "acquire", "key-clear",
                          "key-set", "manual", "check"])
        self.assertIn(
            f"acquire install --root {self.root} --engine antigravity",
            self.calls.read_text().splitlines())

    def test_what_is_typed_before_the_step_still_answers_it(self):
        """Only the keys of the engines that keep one method drop it."""
        wait = self.root / "wait"
        for prompt, typed in ((KEY_PROMPT, KEY + b"\ry\r"), (KEEP_KEY, b"\r")):
            with self.subTest(prompt=prompt):
                wait.write_text("sane")
                self.completes(
                    *self.by_key, ("Fake download?", [typed, 0.1, wait.unlink]),
                    (prompt, b""))
                self.assertEqual(self.key.read_bytes(), KEY)

    def test_setup_can_keep_replace_remove_or_keep_out_the_key(self):
        self.setup_key()
        before = self.key.stat()
        status, screen = self.wizard(*self.by_key, (KEEP_KEY, "\r"))
        self.assertEqual(status, 0, screen)
        # A kept key never reaches the key prompt, and its step still has its
        # number and heading, printed once by the main loop.
        assert_counters(self, screen, chosen=1)
        self.assertEqual(len(re.findall(
            r"^\(\d+/\d+\) %s$" % KEY_HEADING, screen, re.MULTILINE)), 1)
        self.assertEqual(self.echo, [])
        self.assertEqual(self.key.stat().st_ino, before.st_ino)
        self.assertEqual(self.command("check"), 0)
        # Replace.
        status, screen = self.wizard(
            *self.by_key, (KEEP_KEY, "n\r"), (REPLACE_KEY, "\r"),
            (KEY_PROMPT, NEW_KEY + b"\ry\r"))
        self.assertEqual(status, 0, screen)
        self.assertEqual(self.key.read_bytes(), NEW_KEY)
        self.assertEqual(self.command("check"), 0)
        self.assertEqual(self.leaks(KEY, screen), [])
        self.assertEqual(self.leaks(NEW_KEY, screen), [])
        # Cancel keeps the key and stops setup.
        status, screen = self.wizard(
            *self.by_key, (KEEP_KEY, "n\r"), (REPLACE_KEY, "n\r"),
            (REMOVE_KEY, "\r"))
        self.assertEqual(status, 78, screen)
        self.assertIn("The saved key was not changed", screen)
        self.assertEqual(self.key.read_bytes(), NEW_KEY)
        self.assertEqual(self.command("check"), 78)
        # Leaving Antigravity out keeps the key.
        self.stops(130, (ACCEPT, "y\r"), *self.choose(),
                   (use("claude-code"), "\x03"))
        self.assertEqual(self.key.read_bytes(), NEW_KEY)
        # Remove needs its own yes, and then setup stops.
        status, screen = self.wizard(
            *self.by_key, (KEEP_KEY, "n\r"), (REPLACE_KEY, "n\r"),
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
        status, screen = self.wizard(
            *self.by_key, *steps,
            (KEY_PROMPT, b"Jx\x7f\x7f" + KEY + b"\ry\r"))
        self.assertEqual(status, 0, screen)
        self.assertEqual(screen.count(KEY_INVALID), len(cases))
        self.assertEqual(self.echo, [True] * (len(cases) + 1))
        self.assertEqual(self.key.read_bytes(), KEY)
        for shown in ("Qz7", "Wv8", "kkkk", "Jx"):
            self.assertNotIn(shown, screen)
        # A 4096-byte key is the longest one accepted, and Backspace first
        # removes what went past the limit.
        status, screen = self.wizard(
            *self.by_key, (KEEP_KEY, "n\r"), (REPLACE_KEY, "\r"),
            (KEY_PROMPT, b"k" * 4096 + b"zz\x7f\x7f\ry\r"))
        self.assertEqual(status, 0, screen)
        self.assertEqual(self.key.read_bytes(), b"k" * 4096)
        # Giving up saves nothing and stops.
        self.key.unlink()
        status, screen = self.wizard(*self.by_key, (KEY_PROMPT, b" \rn\r"))
        self.assertEqual(status, 78, screen)
        self.assertTrue(self.restored)
        self.assertFalse(self.key.exists())
        self.assertFalse(self.choice.exists())

    def refused(self, parts, key=None):
        """Enter parts at the key prompt, then n. Check that nothing was
        saved or shown and that echo was still off before the n."""
        status, screen = self.wizard(
            *self.by_key, (KEY_PROMPT, [*parts, 0.2, "echo", b"n\r"]))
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
        status, screen = self.wizard(
            *self.by_key,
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
                status, screen = self.wizard(*self.by_key, (KEY_PROMPT, parts))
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
                    status, screen = self.wizard(
                        *self.by_key, *(replace if saved else []),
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
        status, screen = self.wizard(
            *self.by_key, (KEEP_KEY, "n\r"), (REPLACE_KEY, "\r"),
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
                status, screen = self.wizard(
                    *self.by_key, (KEEP_KEY, "n\r"), (REPLACE_KEY, "\r"),
                    (KEY_PROMPT, NEW_KEY + b"\ry\r"),
                    env=self.env | {"STEP_HOOK": hook})
                self.assertEqual(status, -signal.SIGKILL, screen)
                self.assertNotEqual(self.command("check"), 0)
                self.assertIn(self.key.read_bytes(), (KEY, NEW_KEY))
                self.assertEqual(self.key.stat().st_mode & 0o777, 0o600)

    def test_an_earlier_record_never_starts_and_sign_ins_stay(self):
        """A record of a version with other texts needs setup again, also
        after a key change or a setup that was killed (issue #1868)."""
        self.setup_key()
        saved = [self.home / name for name in (
            "login", CODEX_AUTH, "agy-login")]
        (self.home / ".codex").mkdir()
        for path in saved:
            path.write_text("account of " + path.name)
        new = self.choice.read_text()
        old = f"antigravity\nantigravity-dn-consent-v1\n{KEY_RECORD}\n"
        change = [(REPLACE_KEY, "y\r"), (KEY_PROMPT, KEY + b"\ry\r")]
        keep = [*self.by_key, (KEEP_KEY, "\r")]
        for record, status in ((old, 78), (new, 0)):
            for hook, steps, args, after in (
                    ("", change, ("antigravity-key",), status),
                    ("after:begin", [], ("wizard",), 78),
                    ("before:select", self.by_key, ("wizard",), 78),
                    ("before:manual", keep, ("wizard",), 78)):
                with self.subTest(record=record, hook=hook):
                    self.choice.write_text(record)
                    self.choice.chmod(0o600)
                    self.assertEqual(self.command("check"), status)
                    code, screen = self.wizard(
                        *steps, args=args, env=self.env | {"STEP_HOOK": hook})
                    self.assertEqual(code, -signal.SIGKILL if hook else 0,
                                     screen)
                    self.assertEqual(self.command("check"), after)
                    self.assertEqual(self.key.read_bytes(), KEY)
                    for path in saved:
                        self.assertEqual(path.read_text(),
                                         "account of " + path.name)

    def test_a_leftover_temporary_file_is_reported_and_kept(self):
        leftover = self.home / ("." + KEY_NAME + ".interrupted")
        leftover.write_bytes(KEY)
        status, screen = self.wizard(*self.by_key,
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
                    (("wizard",), self.by_key),
                    (("antigravity-key",), [])):
                with self.subTest(name=name, args=args):
                    if self.key.is_dir() and not self.key.is_symlink():
                        self.key.rmdir()
                    else:
                        self.key.unlink(missing_ok=True)
                    make()
                    status, screen = self.wizard(*steps, args=args)
                    self.assertEqual(status, 78, screen)
                    self.assertIn("is not a\nprivate file of this user",
                                  screen)
                    self.assertNotIn(FIX, screen)
                    self.assertEqual(outside.read_bytes(), KEY)
                    self.assertEqual(outside.stat().st_mode & 0o777, 0o600)
                    self.assertTrue(self.key.is_symlink() or
                                    self.key.exists())
                    self.assertEqual(self.echo, [])

    def test_the_key_operation_shows_its_heading_without_a_step_number(self):
        self.setup_key()
        status, screen = self.wizard(
            (REPLACE_KEY, "y\r"), (KEY_PROMPT, NEW_KEY + b"\ry\r"),
            args=("antigravity-key",))
        self.assertEqual(status, 0, screen)
        self.assertEqual(counters(screen), [], screen)
        self.assertEqual(len(re.findall(
            "^" + KEY_HEADING + "$", screen, re.MULTILINE)), 1, screen)
        self.assertEqual(self.key.read_bytes(), NEW_KEY)

    def replaces_only_the_file(self):
        """A key change that saves EARLY_KEY and completes nothing."""
        config = self.config.read_text()
        status, screen = self.wizard(
            (REPLACE_KEY, "y\r"), (KEY_PROMPT, EARLY_KEY + b"\ry\r"),
            args=("antigravity-key",))
        self.assertEqual(status, 0, screen)
        self.assertIn("The new key is saved.", screen)
        self.assertEqual(self.key.read_bytes(), EARLY_KEY)
        self.assertEqual(self.config.read_text(), config)
        self.assertEqual(self.command("check"), 78)
        return screen

    def test_a_key_change_never_answers_the_changed_question(self):
        """The key is configured, but the line has its earlier name or is
        missing (issue #2153). The user can still replace or remove the key,
        and the next start asks for setup."""
        self.setup_key()
        config = self.config.read_text()
        old = f"antigravity-v2\n{DN}\nantigravity-gemini-api-key\n"
        for name, record in (("earlier line", old), ("no record", None)):
            with self.subTest(name=name):
                self.save_key()
                self.choice.unlink(missing_ok=True)
                if record:
                    self.choice.write_text(record)
                    self.choice.chmod(0o600)
                screen = self.replaces_only_the_file()
                self.assertNotIn("It is not used", screen)
                self.assertEqual(self.choice.exists(), bool(record))
                if record:
                    self.assertEqual(self.choice.read_text(), record)
        self.choice.write_text(old)
        # A record that is not a private file stops it before any change.
        self.choice.chmod(0o644)
        status, screen = self.wizard(args=("antigravity-key",))
        self.assertEqual(status, 1, screen)
        self.assertIn("cannot use the setup answers", screen)
        self.assertEqual(self.key.read_bytes(), EARLY_KEY)
        self.assertEqual(self.config.read_text(), config)
        self.assertEqual(self.choice.read_text(), old)
        self.choice.chmod(0o600)
        status, screen = self.wizard(
            (REPLACE_KEY, "\r"), (REMOVE_KEY, "y\r"),
            args=("antigravity-key",))
        self.assertEqual(status, 0, screen)
        self.assertIn("Start kaoiro again to set\nup Antigravity.", screen)
        self.assertFalse(self.key.exists())
        self.assertIsNone(self.config_antigravity())
        self.assertEqual(self.command("check"), 78)

    def test_a_key_change_keeps_every_other_record(self):
        self.setup_key()
        # Records of other engines and their trust, which a key change keeps.
        others = ["claude-code-v2", "codex-v3", "grok-v3", "muse-v3",
                  "muse-v3-trust=/host/x"]
        self.choice.write_text("\n".join(["antigravity-v2", DN, *others,
                                          KEY_RECORD]) + "\n")
        config = json.loads(self.config.read_text())
        config["codex"] = {"auth_mode": "api"}
        config["antigravity"]["sandbox"] = "read-only"
        self.config.write_text(json.dumps(config))
        kept = ["antigravity-v2", DN, *others]
        status, screen = self.wizard(
            (REPLACE_KEY, "\r"), (REMOVE_KEY, "\r"), args=("antigravity-key",))
        self.assertEqual(status, 0, screen)
        self.assertIn("The saved key was not changed.", screen)
        self.assertEqual(self.records(), [*kept, KEY_RECORD])
        self.assertEqual(self.key.read_bytes(), KEY)
        # EOF while entering the new key changes nothing.
        status, screen = self.wizard(
            (REPLACE_KEY, "y\r"), (KEY_PROMPT, b"\x04"),
            args=("antigravity-key",))
        self.assertEqual(status, 130, screen)
        self.assertTrue(self.restored)
        self.assertEqual(self.records(), [*kept, KEY_RECORD])
        self.assertEqual(self.command("check"), 0)
        status, screen = self.wizard(
            (REPLACE_KEY, "y\r"), (KEY_PROMPT, NEW_KEY + b"\ry\r"),
            args=("antigravity-key",))
        self.assertEqual(status, 0, screen)
        self.assertEqual(self.echo, [True])
        self.assertEqual(self.steps("echo")[-3:], [True] * 3)
        self.assertIn("The new key is saved.", screen)
        self.assertEqual(self.key.read_bytes(), NEW_KEY)
        self.assertEqual(self.records(), [*kept, KEY_RECORD])
        self.assertEqual(json.loads(self.config.read_text()), config)
        self.assertEqual(self.command("check"), 0)
        self.assertNotIn("begin", [step[0] for step in self.steps()][-5:])
        self.assertEqual(self.leaks(NEW_KEY, screen), [])
        # An interrupted change keeps the rest and never completes key mode.
        for hook in ("after:key-clear", "before:key-set", "after:key-set",
                     "before:key-done"):
            with self.subTest(hook=hook):
                status, screen = self.wizard(
                    (REPLACE_KEY, "y\r"), (KEY_PROMPT, KEY + b"\ry\r"),
                    args=("antigravity-key",),
                    env=self.env | {"STEP_HOOK": hook})
                self.assertEqual(status, -signal.SIGKILL, screen)
                self.assertEqual(self.records(), kept)
                # No method is complete, so the next start asks for setup.
                self.assertEqual(self.command("check"), 78)
                self.assertIn(self.key.read_bytes(), (KEY, NEW_KEY))
                # The same change again saves the key, and only setup, which
                # asks the question, completes key mode.
                screen = self.replaces_only_the_file()
                self.assertEqual("It is not used" in screen,
                                 hook in ("after:key-clear", "before:key-set"))
                self.assertEqual(self.records(), kept)
                self.completes(*self.by_key, (KEEP_KEY, "\r"))
                self.assertEqual(self.key.read_bytes(), EARLY_KEY)
                self.choice.write_text("\n".join([*kept, KEY_RECORD]) + "\n")
                self.config.write_text(json.dumps(config))
        # Remove keeps every other record and setting.
        status, screen = self.wizard(
            (REPLACE_KEY, "n\r"), (REMOVE_KEY, "y\r"),
            args=("antigravity-key",))
        self.assertEqual(status, 0, screen)
        self.assertFalse(self.key.exists())
        self.assertIn("Start kaoiro again to set\nup Antigravity.", screen)
        self.assertEqual(self.records(), kept)
        self.assertEqual(self.command("check"), 78)
        del config["antigravity"]["auth"], config["antigravity"]["api_key_file"]
        self.assertEqual(json.loads(self.config.read_text()), config)
        # Without a saved key there is nothing to change.
        status, screen = self.wizard(args=("antigravity-key",))
        self.assertEqual(status, 78, screen)
        self.assertIn("No Gemini API key for Antigravity is saved.", screen)

    def lock_free(self):
        return subprocess.run(["flock", "-n", str(self.home / "trial.lock"),
                               "true"]).returncode == 0

    def test_a_state_step_keeps_the_lock_after_its_wizard_dies(self):
        self.setup_key()
        slow = self.root / "slow"
        steps = [(question, answer.encode()) for question, answer in (
            *self.by_key, (KEEP_KEY, "n\r"), (REPLACE_KEY, "\r"))]
        steps.append((KEY_PROMPT, NEW_KEY + b"\ry\r"))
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
                screen += os.read(terminal, 65536).decode(errors="replace")
                prompt = PROMPT.search(plain(screen.replace("\r", "")), start)
                if prompt:
                    start = prompt.end()
                    question, answer = steps.pop(0)
                    self.assertEqual(prompt[prompt.lastgroup], question)
                    if question == KEY_PROMPT:
                        self.echo_off_soon(terminal)
                    os.write(terminal, answer)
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
        status, screen = self.wizard(args=("wizard",))
        self.assertEqual(status, 75, screen)
        self.assertIn("another setup, key change or runner", screen)
        self.assertEqual(self.choice.read_text(), choice)
        self.assertEqual(len(self.steps()), steps)

    def test_the_yes_records_the_one_setting(self):
        """Antigravity starts only in the trial's setting (issue #1753). The
        yes to its page accepts it, and nothing is recorded before the end."""
        self.setup_key()
        steps = [step[0] for step in self.steps()]
        self.assertEqual(steps.count("manual"), 1)
        self.assertEqual(self.steps()[steps.index("manual")],
                         ["manual", DN, KEY_RECORD])
        before = len(steps)
        self.stops(130, *self.by_key[:-1], (GO, "\x03"))
        self.assertEqual([step[0] for step in self.steps()[before:]],
                         ["begin", "check"])
        self.assertEqual(self.key.read_bytes(), KEY)


class AskedAgainTest(Setup):
    """A question whose text changed is asked again (issues #2153, #2203)."""

    shim = True

    def test_the_same_answers_keep_what_is_saved(self):
        login = self.home / "agy-login"
        console = self.home / "login"
        codex, grok, muse = (self.home / ONE[id]["file"]
                             for id in ("codex", "grok", "muse"))
        login.write_bytes(b"account")
        console.write_bytes(b"console\n")
        self.key.write_bytes(KEY)
        self.key.chmod(0o600)
        for id, numbers, keep, saved, line, earlier in (
                ("antigravity", ["2"], KEEP_KEY, self.key, KEY_RECORD,
                 "antigravity-gemini-api-key"),
                ("antigravity", ["1"], KEEP, login, ACCOUNT_RECORD,
                 "antigravity-personal-sign-in"),
                ("muse", ["1", "2", ""], KEEP, muse, TRAINING_ON,
                 "muse-contributor-mode-on-v2"),
                ("muse", ["2", ""], KEEP_KEY, muse, TRAINING_OFF,
                 "muse-contributor-mode-off-v2"),
                ("claude-code", ["2"], KEEP, console, CONSOLE,
                 "claude-code-method-console-v1"),
                ("codex", ["2"], KEEP_KEY, codex, CODEX_KEY,
                 "codex-method-key-v1"),
                ("grok", ["2"], KEEP_KEY, grok, GROK_KEY,
                 "grok-method-key-v1"),
                ("muse", ["2", ""], KEEP_KEY, muse, MUSE_KEY,
                 "muse-method-key-v1")):
            with self.subTest(line=line, numbers=numbers):
                if id in ONE:
                    self.put(id, "key" if keep == KEEP_KEY else "account")
                before = saved.read_bytes()
                again = [*self.begin(id, numbers={id: numbers}), (keep, "\r")]
                self.completes(*again)
                complete = self.records()
                self.assertIn(line, complete)
                self.choice.write_text("".join(
                    (earlier if one == line else one) + "\n"
                    for one in complete))
                self.assertEqual(self.command("check"), 78)
                # Stopped just before the new record, then once more.
                status, screen = self.wizard(
                    *again, env=self.env | {"STEP_HOOK": "before:manual"})
                self.assertEqual(status, -signal.SIGKILL, screen)
                self.assertEqual(self.command("check"), 78)
                self.assertEqual(saved.read_bytes(), before)
                self.completes(*again)
                self.assertEqual(self.records(), complete)
                self.assertEqual(saved.read_bytes(), before)
                self.assertEqual(self.logouts(), [])
        # The same search finds the removal that another method needs.
        self.completes(*self.begin("muse", numbers={"muse": ["1", "", ""]}),
                       (CHANGE, "y\r"), (START, "\r"), (KEEP, "\r"))
        self.assertEqual(self.logouts(), [ONE["muse"]["clear"]])

    def test_a_new_gemini_key_answers_no_other_question(self):
        self.key.write_bytes(KEY)
        self.key.chmod(0o600)
        self.put("codex", "key")
        self.completes(*self.begin(
            "codex", "antigravity",
            numbers={"codex": ["2"], "antigravity": ["2"]}),
            (KEEP_KEY, "\r"), (KEEP_KEY, "\r"))
        earlier = self.choice.read_text().replace(CODEX_KEY,
                                                  "codex-method-key-v1")
        self.choice.write_text(earlier)
        self.assertEqual(self.command("check"), 78)
        status, screen = self.wizard(
            (REPLACE_KEY, "y\r"), (KEY_PROMPT, NEW_KEY + b"\ry\r"),
            args=("antigravity-key",))
        self.assertEqual(status, 0, screen)
        self.assertEqual(self.key.read_bytes(), NEW_KEY)
        self.assertEqual(self.choice.read_text(), earlier)
        self.assertEqual(self.command("check"), 78)

    def logouts(self):
        return [line for line in self.called() if "logout" in line]


class AntigravityAccountTest(Antigravity):
    def setUp(self):
        super().setUp()
        self.login = self.home / "agy-login"
        self.result = self.root / "agy-login-result"

    def agy_calls(self):
        return [line[4:] for line in self.called("agy ")]

    def setup_account(self):
        return self.completes(*self.account, (START, "\r"))

    def never(self, expected, *steps):
        screen = self.stops(expected, *steps)
        self.assertNotIn("manual", [step[0] for step in self.steps()])
        return screen

    def test_a_first_sign_in_completes_the_account_method(self):
        screen = self.setup_account()
        self.assertIn(COMPLETE + " Antigravity\n", screen)
        assert_counters(self, screen, chosen=1)
        self.assertEqual(len(re.findall(
            r"^(?:\(\d+/\d+\) )?Sign in to Antigravity$", screen,
            re.MULTILINE)), 1, screen)
        self.assertNotIn(KEY_HEADING, screen)
        self.assertIn("own-terminal-output", screen)
        self.assertEqual(self.config_antigravity(),
                         {"auth": "personal-sign-in"})
        self.assertEqual(self.records(),
                         ["antigravity-v2", DN, ACCOUNT_RECORD])
        self.assertEqual(self.agy_calls(),
                         ["login --status", "login --no-browser"])
        # One replacement records everything, after the sign-in.
        self.assertEqual([step[0] for step in self.steps()
                          if step[0] != "acquired"],
                         ["begin", "select", "acquire", "cli", "cli",
                          "account-set", "manual", "check"])
        self.assertNotIn("stream", " ".join(self.called()))

    def test_the_status_output_with_the_address_goes_nowhere(self):
        # Positive control: the same search finds the address on this screen
        # and in a file when the user runs the status.
        status, screen = self.wizard(
            args=("cli", "antigravity", "login", "--status"))
        self.assertEqual(status, 1, screen)
        self.assertEqual(self.leaks(EMAIL, screen), ["screen"])
        (self.home / "planted").write_bytes(EMAIL)
        self.assertEqual(self.leaks(EMAIL, ""), ["home/planted"])
        (self.home / "planted").unlink()
        # Signed out, signed in, and unknown.
        screens = [self.setup_account(),
                   self.completes(*self.account, (KEEP, "\r"))]
        (self.root / "agy-status").write_text("7")
        screens.append(self.stops(130, *self.account, (START, "\x03")))
        self.assertEqual(self.agy_calls().count("login --status"), 4)
        self.assertEqual(self.leaks(EMAIL, "".join(screens)), [])

    def test_a_saved_sign_in_is_used_only_after_a_yes(self):
        self.login.touch()
        self.completes(*self.account, (KEEP, "\r"))
        self.assertEqual(self.agy_calls(), ["login --status"])
        self.calls.unlink()
        self.completes(*self.account, (KEEP, "n\r"), (START, "\r"))
        self.assertEqual(self.agy_calls(),
                         ["login --status", "login --no-browser"])

    def test_a_failed_login_never_counts_an_earlier_sign_in(self):
        self.login.touch()
        for mode in ("1", "3"):
            with self.subTest(mode=mode):
                self.calls.unlink(missing_ok=True)
                self.result.write_text(mode)
                screen = self.never(130, *self.account, (KEEP, "n\r"),
                                    (START, "\r"), (AGAIN, "\x03"))
                self.assertIn(NOT_CONFIRMED, screen)
                self.assertEqual(self.agy_calls(),
                                 ["login --status", "login --no-browser"])
                self.assertTrue(self.login.exists())
        # Opening it again can still succeed.
        self.result.write_text("1")
        screen = self.completes(*self.account, (KEEP, "n\r"), (START, "\r"),
                                (AGAIN, "\r"))
        self.assertEqual(screen.count(NOT_CONFIRMED), 1)

    def test_only_a_known_sign_in_is_offered(self):
        for mode in ("1", "7"):
            with self.subTest(mode=mode):
                (self.root / "agy-status").write_text(mode)
                screen = self.never(130, *self.account, (START, "\x03"))
                self.assertNotIn("is signed in", screen)

    def test_the_program_gets_what_the_user_types(self):
        self.result.write_text("asks")
        self.completes(*self.account, (START, "\r"),
                       (AGY_CODE.removesuffix(" [y/N]"), "4/abc def\r"))
        self.assertEqual(self.agy_calls(), [
            "login --status", "login --no-browser", "got 4/abc def"])

    def test_an_interrupted_sign_in_never_completes(self):
        self.login.touch()
        opened = [*self.account, (KEEP, "n\r"), (START, "\r")]
        for mode in ("130", "INT"):
            with self.subTest(status=mode):
                (self.root / "agy-status").write_text(mode)
                self.never(130, *self.account)
        (self.root / "agy-status").unlink()
        for mode in ("130", "INT"):
            with self.subTest(login=mode):
                self.result.write_text(mode)
                self.never(130, *opened)
        # Ctrl-C typed at the program's own prompt. In the usual terminal
        # mode it reaches the wizard too, whatever the program's status says; a
        # program that reads it as a character just fails.
        prompt = AGY_CODE.removesuffix(" [y/N]")
        self.result.write_text("cooked")
        self.never(130, *opened, (prompt, "\x03"))
        self.result.write_text("raw")
        screen = self.never(130, *opened, (prompt, "\x03"), (AGAIN, "\x03"))
        self.assertIn(NOT_CONFIRMED, screen)

    def test_switching_keeps_the_saved_key_and_the_saved_sign_in(self):
        self.save_key()
        self.completes(*self.by_key, (KEEP_KEY, "\r"))
        config = json.loads(self.config.read_text())
        config["antigravity"]["sandbox"] = "read-only"
        self.config.write_text(json.dumps(config))
        # To the account: the key file stays, but nothing names it.
        self.setup_account()
        self.assertEqual(self.config_antigravity(), {
            "auth": "personal-sign-in", "sandbox": "read-only"})
        self.assertEqual(self.key.read_bytes(), KEY)
        self.assertEqual(self.records(),
                         ["antigravity-v2", DN, ACCOUNT_RECORD])
        # Back to the key: the sign-in stays, and agy is not asked.
        self.calls.unlink()
        self.completes(*self.by_key, (KEEP_KEY, "\r"))
        self.assertEqual(self.config_antigravity(), {
            "auth": "gemini-api-key", "api_key_file": str(self.key),
            "sandbox": "read-only"})
        self.assertTrue(self.login.exists())
        self.assertEqual(self.records(), ["antigravity-v2", DN, KEY_RECORD])
        self.assertEqual(self.agy_calls(), [])

    def test_an_interrupted_switch_never_starts_with_either_method(self):
        self.save_key()
        self.login.touch()
        to_account = [*self.account, (KEEP, "\r")]
        to_key = [*self.by_key, (KEEP_KEY, "\r")]
        for before, after, hooks in (
                (to_key, to_account, ("before:account-set",
                                      "after:account-set", "before:manual")),
                (to_account, to_key, ("before:key-set", "after:key-set",
                                      "before:manual"))):
            for hook in hooks:
                with self.subTest(hook=hook):
                    status, screen = self.wizard(*before)
                    self.assertEqual(status, 0, screen)
                    self.assertEqual(self.command("check"), 0)
                    status, screen = self.wizard(
                        *after, env=self.env | {"STEP_HOOK": hook})
                    self.assertEqual(status, -signal.SIGKILL, screen)
                    self.assertFalse(self.choice.exists())
                    self.assertEqual(self.command("check"), 78)

    def test_a_key_change_without_key_mode_changes_only_the_file(self):
        self.login.touch()
        account = [*self.account, (KEEP, "\r")]
        claude = [*self.begin("claude-code"), (KEEP, "\r")]
        (self.home / "login").write_text("plan\n")
        self.save_key()
        signs_in = "Antigravity still signs in\nwith your Google account."
        # Leaving Antigravity out keeps the earlier method in the
        # configuration, but nothing uses the key then.
        for name, setups, replaced, removed in (
                ("account", [account], "is\nset to sign in with your Google",
                 signs_in),
                ("left out after the key",
                 [[*self.by_key, (KEEP_KEY, "\r")], claude],
                 "is\nnot set to use a key.", "copies, such as backups.\n"),
                ("left out after the account", [account, claude],
                 "is\nnot set to use a key.", "copies, such as backups.\n"),
                ("left out without a method", [claude],
                 "is\nnot set to use a key.", "copies, such as backups.\n")):
            with self.subTest(name=name):
                self.save_key()
                for answers in setups:
                    status, screen = self.wizard(*answers)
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
                status, screen = self.wizard(
                    (REPLACE_KEY, "y\r"), (KEY_PROMPT, NEW_KEY + b"\ry\r"),
                    args=("antigravity-key",))
                self.assertEqual(status, 0, screen)
                self.assertIn(replaced, screen)
                self.assertEqual(self.key.read_bytes(), NEW_KEY)
                self.assertEqual(self.leaks(NEW_KEY, screen), [])
                status, screen = self.wizard(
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
        status, screen = self.wizard(env=self.env | {"HOME": str(self.home)})
        self.assertEqual(status, 1, screen)
        self.assertIn("does not hold the trial lock", screen)
        self.assertEqual(self.key.read_bytes(), KEY)


if __name__ == "__main__":
    unittest.main()
