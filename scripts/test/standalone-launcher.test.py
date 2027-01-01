#!/usr/bin/env python3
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
import socket
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
import unittest


SOURCE = Path(__file__).resolve().parents[2] / "standalone/kaoiro-trial"
SERVER_IMAGE = "trial.example/kaoiro/server"
RUNNER_IMAGE = "trial.example/kaoiro/runner"
OLD_DIGEST = "sha256:" + "0" * 64
OLD_REF = f"{SERVER_IMAGE}@{OLD_DIGEST}"
CODE = "A" * 43
RUNNER = SOURCE.parent / "runner"
# The two lines that the operator approved for a numbered folder question when
# setup is already complete (issue #1806).
ALREADY = {
    "en": ("Setup is already complete.", "(2/2) Starting kaoiro"),
    "ja": ("setup は済んでいます。", "(2/2) kaoiro を起動します"),
}
STEP_LINE = re.compile(r"\(\d+/\d+\)")
CONSENTS = Path(__file__).resolve().parent / "fixtures/trial-consents"
# The text of the failure of the engines step, by the sha256 of its file
# (issue #1819). A changed byte needs a new approval.
ENGINES_FAILED = {
    "en": "69a3ef5ba4de571853ba48277b717f7faac11be7891af662b8963e35373a3a60",
    "ja": "54e399cc17b6f80d55e3b18ff739e611b180867af804d6d3c7ff7e77ad21ff06",
}
# The text for a step whose image is not confirmed (issue #1827), likewise.
IMAGE_UNCONFIRMED = {
    "en": "64092cc7a46ed220bf88ec2f180a9f01fda8964e9d38141c69f6bf6181ecbe10",
    "ja": "730c59a97d11eb05a50a5223dcd83a5c4ec9032c3ea1bb6acb8a91dfe2bff610",
}
# The texts for a dashboard that Windows cannot reach (issue #1858), likewise.
WINDOWS_UNREACHABLE = {
    "en-windows-unreachable":
        "444075c12cf85ec7d5a84e6da83125d7cf41f3efd04f831cf693a12292f92b81",
    "en-windows-unreachable-link":
        "1ade178957260ec5a4829fd6381aa78c1b42f43bde3520492c389da2a12059f2",
    "ja-windows-unreachable":
        "88f54b35b97ad3ee35cf217f88eaf6cd89b855ad6c4c0993604f66f5aaa5df75",
    "ja-windows-unreachable-link":
        "261bbd78904aa3a07d580be840bbba651a87255c0efcd7678cb629f4863cc330",
}
# The Windows entry, its texts and the text of the launcher's window action,
# as the operator approved them (issue #1638).
ENTRY = SOURCE.with_name("kaoiro-trial-windows.cmd")
ENTRY_TEXT = [
    "Extract the whole downloaded archive first.",
    "Then open this file in the extracted folder.",
    "The trial could not start in WSL.",
    "Check the message above and the Windows section of the guide:",
    "https://github.com/sakuraiyuta/kaoiro/blob/develop/docs/operations/"
    "standalone-trial.md#windows-and-wsl",
]
KEEP_WINDOW = {
    "en": "232809bd995e54af1f75b6d0739d9b3d699d198ae8157ff801ca0da6e86959eb",
    "ja": "e17a04e00ed194c6d892144da5541baed1ba0935a509009d411fd529c988f9c0",
}


def approved(language, name):
    """A page that the operator approved (issue #1868). The wizard test binds
    the files to their hash."""
    return (CONSENTS / f"{language}-{name}.txt").read_text()


def styled(text):
    """What screen.mjs writes with color for an expression on its exports."""
    return subprocess.run(
        ["node", "--input-type=module", "-e",
         "const { heading, page, question } = await import(process.argv[1]);"
         "const text = process.argv[2];"
         f"process.stdout.write({text});", (RUNNER / "screen.mjs").as_uri()],
        env=os.environ | {"KAOIRO_COLOR": "1"}, capture_output=True,
        text=True, check=True).stdout


def folder_step():
    """The folder question's number. A test ties its total to the wizard's
    steps, so the others hold for any set of available engines."""
    total, = re.findall(r"^setup_steps=(\d+)$", SOURCE.read_text(), re.M)
    return f"(1/{total})"


def fake_docker():
    args = sys.argv[1:]
    operation = args[0]
    fixture = Path(os.environ["TRIAL_TEST_ROOT"])
    scenario = os.environ.get("TRIAL_TEST_CASE", "")
    with (fixture / "calls").open("a") as log:
        log.write(json.dumps(args) + "\n")
    if operation == "context":
        if scenario == "remote":
            print("ssh://remote")
        else:
            print("unix:///unavailable-for-tests.sock")
    elif operation == "version":
        if scenario == "offline":
            return 1
        print({"old": "27.9.9", "version": "unknown"}.get(scenario, "28.0.0"))
    elif operation == "image":
        if args[1] == "inspect":
            # The images this computer has, by name; unset means both.
            have = os.environ.get("TRIAL_TEST_IMAGES", "runner server").split()
            name = "runner" if args[-1].startswith(RUNNER_IMAGE) else "server"
            if os.environ.get("TRIAL_TEST_DOCKER_DOWN") or name not in have:
                print("Error: No such image", file=sys.stderr)
                return 1
            return 0
        # An image kept only by a digest is listed by the containerd store
        # always, and by the classic (overlay2) store only with -a. Measured
        # on x64 with Docker 29.10.2 (issue #1823).
        listed = (os.environ.get("TRIAL_TEST_STORE") == "containerd" or
                  "-a" in args)
        if (scenario in {"retained", "old-image"} and listed and
                args[1] == "ls" and args[-1] == SERVER_IMAGE and
                not (fixture / "removed").exists()):
            print(f"{SERVER_IMAGE} <none> {OLD_DIGEST}")
        if args[1] == "rm" and scenario == "old-image" and args[-1] == OLD_REF:
            (fixture / "removed").touch()
    elif operation == "volume":
        if args[1] == "inspect":
            owned = "false" if scenario == "foreign-volume" else "true"
            print(f"{owned}:kaoiro-trial")
        elif args[1] == "rm":
            if scenario == "volume-error":
                print("fixture volume failure", file=sys.stderr)
                return 1
            print(args[-1])
            (fixture / "cache").touch()
        elif scenario in {"update", "volume-error"} and args[-1].endswith("_engine-cache$"):
            print("kaoiro-trial_engine-cache")
        elif (scenario == "foreign-volume" and
              args[-1].endswith("_runner-state$")):
            print("kaoiro-trial_runner-state")
    elif operation == "network":
        if scenario == "foreign-network":
            if args[1] == "inspect":
                print("false:kaoiro-trial")
            elif args[-1] == "name=^kaoiro-trial_default$":
                print("kaoiro-trial_default")
    elif operation == "container":
        if args[1] == "inspect":
            if args[3] == "{{.Name}}":
                print("/actual-trial-runner")
            elif args[3] == "{{.State.StartedAt}}":
                print("2026-12-17T00:00:00Z")
            else:
                owned = "false" if scenario == "foreign" else "true"
                print(f"{owned}:kaoiro-trial")
        elif scenario == "foreign":
            print("foreign")
        elif (
            (scenario == "orphan" or (fixture / "wizard-pid").exists())
            and not (fixture / "cleaned").exists()
            and args[-1].endswith("=setup")
        ):
            print("setup-id")
    elif operation == "logs":
        if scenario == "exited-runner":
            print("private runner diagnostic")
        else:
            print("runner: registered host=trial-" + "a" * 16)
    elif operation == "compose":
        if args[1] == "version":
            return 0
        if args[1] == "up" and "--help" in args:
            print("      --wait   Wait")
            return 0
        args = args[9:]
        if args[:2] == ["--profile", "setup"]:
            args = args[2:]
        if args[0] == "up" and args[-1] == "server" and scenario == "up-fail":
            return 1
        if args[0] == "up" and os.environ.get("TRIAL_TEST_MARK_UP"):
            print("fixture: up", args[-1], file=sys.stderr)
        if args[0] == "pull":
            return 1 if scenario == "pull-error" else 0
        if args[0] == "down":
            if scenario == "down-error":
                return 1
            (fixture / "cleaned").touch()
        if args[0] == "port":
            mapping_missing = not (fixture / "cleaned").exists()
            if scenario == "missing-port" and mapping_missing:
                return 0
            if scenario != "port":
                print("127.0.0.1:4000")
        if args[0] == "run" and args[-1] == "check":
            if scenario == "hang-check":
                print("check-ready", flush=True)
                time.sleep(10)
                return 1
            incomplete = scenario in {
                "first", "sender", "receiver", "hang", "decline",
            }
            if incomplete:
                print("standalone-runner: setup has not started",
                      file=sys.stderr)
                print("Debug with Gordon", file=sys.stderr)
            elif scenario in {"bad-check", "docker-check"}:
                print("check failed:", scenario, file=sys.stderr)
            else:
                print("fixture billing warning", file=sys.stderr)
            return {"bad-check": 1, "docker-check": 125}.get(
                scenario, 78 if incomplete else 0)
        if args[0] == "run" and "-ec" in args and scenario == "probe-fail":
            return 1
        if args[0] == "run" and "-ec" in args:
            probe = Path(os.environ["KAOIRO_WORKSPACE"]) / args[-1]
            with (probe / "host").open("a") as shared:
                shared.write("container\n")
            (probe / "runner").write_text("runner\n")
        if args[0] == "run" and args[-1] == "provision":
            assert sys.stdin.read() == "private pairing fixture\n"
            if scenario == "receiver":
                print("private provision diagnostic", file=sys.stderr)
                return 1
        if args[0] == "run" and args[-1] == "engines":
            if scenario == "engine-error":
                print("fixture engine error", file=sys.stderr)
                return 1
            (fixture / "engines").touch()
        if args[0] == "run" and args[-1] == "wizard":
            assert sys.stdin.isatty()
            print("fixture: wizard", flush=True)
            if scenario == "hang":
                signal.signal(signal.SIGHUP, signal.SIG_IGN)
                signal.signal(signal.SIGTERM, signal.SIG_IGN)
                (fixture / "wizard-pid").write_text(str(os.getpid()))
                print("wizard-ready", flush=True)
                while True:
                    signal.pause()
            return 78 if scenario == "decline" else 0
        if args[0] == "ps":
            if scenario == "exited-runner":
                if "--all" in args:
                    print("runner-id")
            elif ("--status" not in args or
                  scenario not in {"new-runner", "engine-error"}):
                print("runner")
        if args[-1] == "runner-identity":
            print("private pairing fixture")
            return 1 if scenario == "sender" else 0
        if args[0] == "exec" and args[-2] == "eval":
            print("bad" if scenario == "bad-ticket" else CODE)
    return 0


class LauncherTests(unittest.TestCase):
    def setUp(self):
        self.scratch = TemporaryDirectory(prefix="trial-launcher-")
        self.addCleanup(self.scratch.cleanup)
        self.root = Path(self.scratch.name).resolve()
        self.state = self.root / ".kaoiro-trial"
        self.state.mkdir()
        self.workspace = self.root / "workspace"
        self.workspace.mkdir()
        (self.state / "workspace").write_text(str(self.workspace) + "\n")
        launcher = Path(os.environ.get("TRIAL_TEST_SOURCE", SOURCE)).read_text()
        self.entry = self.root / "kaoiro-trial"
        for placeholder, value in {
            "@TRIAL_VERSION@": "v2",
            "@TRIAL_SERVER_IMAGE@": SERVER_IMAGE + "@sha256:" + "a" * 64,
            "@TRIAL_RUNNER_IMAGE@": RUNNER_IMAGE + "@sha256:" + "b" * 64,
        }.items():
            launcher = launcher.replace(placeholder, value)
        self.entry.write_text(launcher)
        compose = SOURCE.parent / "compose.yaml"
        shutil.copyfile(compose, self.root / compose.name)
        docker = self.root / "docker"
        shutil.copyfile(__file__, docker)
        docker.chmod(0o755)
        opener = self.root / "xdg-open"
        opener.write_text(
            "#!/bin/sh\n"
            "printf '%s\\n' opened >> \"$TRIAL_TEST_ROOT/opener\"\n"
        )
        opener.chmod(0o755)
        # The kernel's name decides whether the launcher is on WSL. Keep the
        # real one out, so that the tests are the same on a WSL machine.
        kernel = self.root / "uname"
        kernel.write_text(
            "#!/bin/sh\n"
            '[ "$*" = -r ] || exec ' + shutil.which("uname") + ' "$@"\n'
            'echo "$TRIAL_TEST_KERNEL"\n')
        kernel.chmod(0o755)
        self.env = {
            "PATH": f"{self.root}:{os.environ['PATH']}",
            "HOME": str(self.root),
            "TRIAL_TEST_ROOT": str(self.root),
            "TRIAL_TEST_KERNEL": "6.8.0-generic",
        }

    def calls(self):
        return [
            json.loads(row)
            for row in (self.root / "calls").read_text().splitlines()
        ]

    def run_launcher(self, scenario="", *args, shell=("/bin/sh",)):
        return subprocess.run([*shell, str(self.entry), *args], env=self.env | {
            "TRIAL_TEST_CASE": scenario}, text=True, capture_output=True,
            timeout=12, cwd=self.root)

    def terminal_launcher(self, scenario, *args, answers=b"", disconnect=False,
                          readonly_stdin=False, streams=False):
        """Run the launcher in a terminal and return its status and output.
        With `streams`, its standard output and error go to files instead."""
        pid, fd = pty.fork()
        if pid == 0:
            os.chdir(self.root)
            for number, name in enumerate(("stdout", "stderr"), 1):
                if streams:
                    with open(self.root / name, "wb") as stream:
                        os.dup2(stream.fileno(), number)
            if readonly_stdin:
                with open(os.ttyname(0), "rb") as terminal:
                    os.dup2(terminal.fileno(), 0)
            os.execve("/bin/sh", ["sh", str(self.entry), *args], self.env | {
                "TRIAL_TEST_CASE": scenario})
        deadline = time.monotonic() + 12
        output = bytearray()
        exit_status = None
        try:
            if answers:
                os.write(fd, answers)
            while time.monotonic() < deadline:
                if exit_status is None:
                    result, status = os.waitpid(pid, os.WNOHANG)
                    if result:
                        exit_status = os.waitstatus_to_exitcode(status)
                if fd is None and exit_status is not None:
                    return exit_status, bytes(output)
                if fd is None or not select.select([fd], [], [], 0.05)[0]:
                    time.sleep(0.01)
                    continue
                try:
                    chunk = os.read(fd, 4096)
                except OSError as error:
                    if error.errno != errno.EIO:
                        raise
                    chunk = b""
                if not chunk:
                    os.close(fd)
                    fd = None
                    continue
                output.extend(chunk)
                if disconnect and b"wizard-ready" in output:
                    os.close(fd)
                    fd = None
            self.fail(f"launcher timed out: {bytes(output)!r}")
        finally:
            if fd is not None:
                os.close(fd)
            if exit_status is None:
                os.kill(pid, signal.SIGKILL)
                os.waitpid(pid, 0)
            fake = self.root / "wizard-pid"
            if fake.exists():
                try:
                    os.kill(int(fake.read_text()), signal.SIGKILL)
                except ProcessLookupError:
                    pass

    def test_first_start_and_repeat(self):
        (self.state / "workspace").unlink()
        status, output = self.terminal_launcher("first", answers=b"\n")
        self.assertEqual(status, 0, output)
        self.assertEqual((self.state / "workspace").read_text().strip(),
                         str(self.root / "kaoiro-workspace"))
        self.assertNotIn(b"private pairing fixture", output)
        self.assertNotIn(b"setup has not started", output)
        self.assertNotIn(b"Gordon", output)
        repeat = self.run_launcher()
        self.assertEqual(repeat.returncode, 0)
        self.assertIn("fixture billing warning", repeat.stderr)
        self.assertEqual(list(self.state.glob(".check.*")), [])
        self.assertEqual(sum(row[-1] == "wizard" for row in self.calls()), 1)
        self.assertNotIn(["image", "inspect"],
                         [row[:2] for row in self.calls()])

    def set_saved_folder(self, folder):
        record = self.state / "workspace"
        record.unlink(missing_ok=True)
        if folder:
            record.write_text(f"{folder}\n")

    def test_a_failed_step_gives_its_own_message_only_with_its_image(self):
        folder = b"Choose a folder writable by your user and Docker."
        setup = b"Setup state unavailable"
        server = b"Server start failed."
        unconfirmed = b"Could not prepare the trial. The download may have"
        both = "runner server"
        for scenario, own, other in (
            ("probe-fail", folder, "server"), ("bad-check", setup, "server"),
            ("up-fail", server, "runner"),
        ):
            # The step's own message needs its image, confirmed; the other
            # image, no image and a Docker that cannot be asked do not do.
            for images, wanted in ((both, own), (other, None), ("", None),
                                   ("docker down", None)):
                with self.subTest(scenario=scenario, images=images):
                    down = images == "docker down"
                    self.env["TRIAL_TEST_IMAGES"] = both if down else images
                    self.env["TRIAL_TEST_DOCKER_DOWN"] = "1" if down else ""
                    first = scenario == "probe-fail"  # asks for the folder
                    self.set_saved_folder(None if first else self.workspace)
                    status, output = self.terminal_launcher(
                        scenario, answers=b"\n" if first else b"")
                    self.assertEqual(status, 69, output)
                    if first:
                        self.assertFalse((self.state / "workspace").exists())
                    for text in (folder, setup, server, unconfirmed):
                        self.assertEqual(text in output,
                                         text == (wanted or unconfirmed),
                                         (text, output))

    def wizard_rows(self):
        return [row for row in self.calls() if row[-1] == "wizard"]

    def steps_done(self, row):
        return [value for flag, value in zip(row, row[1:])
                if flag == "-e" and value.startswith("KAOIRO_STEPS_DONE=")]

    def intros(self, text, language="en"):
        return text.count(approved(language, "intro"))

    def test_a_first_start_shows_the_approved_pages(self):
        for language in ("en", "ja"):
            with self.subTest(language=language):
                self.setUp()
                (self.state / "workspace").unlink()
                self.env["KAOIRO_LANG"] = language
                status, output = self.terminal_launcher("first", answers=b"\n")
                self.assertEqual(status, 0, output)
                text = output.decode().replace("\r", "")
                folder = approved(language, "folder").rstrip("\n").replace(
                    "/home/you", str(self.root))
                # The answer, an empty line, was echoed before the first page.
                self.assertIn(
                    approved(language, "intro") + "\n" + folder_step() + " " +
                    folder + " ", text)
                self.assertIn(
                    "\n" + approved(language, "link") +
                    f"http://127.0.0.1:4000/?launch_ticket={CODE}\n", text)

    def test_the_pages_have_the_look_of_the_wizard(self):
        (self.state / "workspace").unlink()
        self.env["TERM"] = "xterm-256color"
        status, output = self.terminal_launcher("first", answers=b"\n")
        self.assertEqual(status, 0, output)
        text = output.decode().replace("\r", "")
        catalogs = catalog("en")
        prompt = catalogs["shared_folder_prompt"] % (
            self.root / "kaoiro-workspace")
        for wanted in (
            styled(f"heading({json.dumps(catalogs['intro_heading'])})"),
            styled(f"page({json.dumps(catalogs['intro'])})"),
            styled(f"heading({json.dumps(folder_step() + ' Shared folder')})"),
            styled(f"page({json.dumps(catalogs['folder_page'])})"),
            styled(f"question({json.dumps(prompt)}) + ' '"),
            styled(f"page({json.dumps(catalogs['open_link'])})"),
        ):
            self.assertIn(wanted, text)
        self.assertIn("\x1b[1;38;5;166mit would not matter if files\x1b[0m",
                      text)
        link = f"http://127.0.0.1:4000/?launch_ticket={CODE}"
        self.assertIn(f"\x1b[4m{link}\x1b[0m\n", text)
        plain = re.sub(r"\x1b\[[0-9;]*[mK]", "", text)
        self.assertNotIn("\x1b", plain)
        for page in ("intro", "link"):
            self.assertIn(approved("en", page), plain)

    def test_only_a_terminal_that_wants_color_gets_it(self):
        for variables, streams, color in (
            ({"TERM": "xterm"}, False, "1"),
            ({"TERM": "xterm", "NO_COLOR": ""}, False, "1"),
            ({"TERM": "xterm", "NO_COLOR": "1"}, False, "0"),
            ({"TERM": "dumb"}, False, "0"), ({}, False, "0"),
            ({"TERM": "xterm"}, True, "0"),
        ):
            with self.subTest(**variables, streams=streams):
                self.setUp()
                self.env |= variables
                status, output = self.terminal_launcher("first",
                                                        streams=streams)
                self.assertEqual(status, 0, output)
                row, = self.wizard_rows()
                self.assertIn(f"KAOIRO_COLOR={color}", row)
                shown = output
                if streams:
                    shown += (self.root / "stderr").read_bytes()
                self.assertEqual(b"\x1b[" in shown, color == "1", shown)

    def test_the_link_goes_to_the_terminal_before_the_browser_opens(self):
        link = approved("en", "link") + \
            f"http://127.0.0.1:4000/?launch_ticket={CODE}\n"
        for case, terminal, status in (
            ("opens", True, 0), ("fails", True, 0), ("missing", True, 0),
            ("opens", False, 0), ("fails", False, 69), ("missing", False, 69),
        ):
            with self.subTest(case=case, terminal=terminal):
                self.setUp()
                opener = self.root / "xdg-open"
                opener.write_text(
                    "#!/bin/sh\n: > \"$TRIAL_TEST_ROOT/opener\"\n"
                    "echo opener ran 2>/dev/null >/dev/tty\n"
                    f"exit {int(case == 'fails')}\n")
                if case == "missing":
                    script = self.entry.read_text()
                    self.assertEqual(script.count("opener=xdg-open"), 1)
                    self.entry.write_text(script.replace(
                        "opener=xdg-open", "opener=no-such-opener"))
                if terminal:
                    code, output = self.terminal_launcher("", streams=True)
                    text = output.decode().replace("\r", "")
                    streams = "".join((self.root / name).read_text()
                                      for name in ("stdout", "stderr"))
                    self.assertEqual(text.count(link), 1, text)
                    if case != "missing":
                        self.assertLess(text.index(CODE),
                                        text.index("opener ran"))
                else:
                    # A new session has no terminal to fall back to.
                    run = subprocess.run(
                        ["/bin/sh", str(self.entry)], env=self.env,
                        stdin=subprocess.DEVNULL, capture_output=True,
                        text=True, timeout=12, cwd=self.root,
                        start_new_session=True)
                    code, streams = run.returncode, run.stdout + run.stderr
                self.assertEqual(code, status, streams)
                self.assertNotIn(CODE, streams)
                self.assertEqual((self.root / "opener").exists(),
                                 case != "missing")

    def test_a_numbered_folder_question_with_setup_complete_ends_on_the_start(
            self):
        # Review path 1 of issue #1806: the saved folder is gone, setup is
        # complete, so no wizard follows and only the start is left.
        for language, variables in (
                ("en", {}), ("ja", {"LANG": "ja_JP.UTF-8"})):
            with self.subTest(language=language):
                self.setUp()
                (self.state / "workspace").unlink()
                self.env |= variables | {"TRIAL_TEST_MARK_UP": "1"}
                status, output = self.terminal_launcher("", answers=b"\n")
                self.assertEqual(status, 0, output)
                text = output.decode().replace("\r", "")
                already, start = ALREADY[language]
                self.assertEqual(self.intros(text, language), 1, text)
                self.assertIn(already + "\n" + start + "\n", text)
                self.assertLess(text.index(folder_step()), text.index(already))
                # The start itself is unchanged and comes after the lines.
                self.assertLess(text.index(start),
                                text.index("fixture: up server"))
                self.assertEqual(self.wizard_rows(), [])
                self.assertEqual(STEP_LINE.findall(text),
                                 [folder_step(), "(2/2)"])
                for old in ("no steps remain", "残りの段階はありません"):
                    self.assertNotIn(old, text)

    def test_a_numbered_folder_question_before_a_wizard_passes_the_step(self):
        # Review path 2: the folder was lost after a first start got past the
        # check, so a release record exists, and the wizard still has to run.
        (self.state / "workspace").unlink()
        (self.state / "release").write_text("v2\n")
        status, output = self.terminal_launcher("first", answers=b"\n")
        self.assertEqual(status, 0, output)
        text = output.decode().replace("\r", "")
        self.assertEqual(self.intros(text), 1, text)
        self.assertEqual(STEP_LINE.findall(text), [folder_step()])
        self.assertNotIn(ALREADY["en"][0], text)
        rows = self.wizard_rows()
        self.assertEqual(len(rows), 1)
        self.assertEqual(self.steps_done(rows[0]), ["KAOIRO_STEPS_DONE=1"])

    def test_setup_numbers_the_folder_question_whatever_the_environment_says(
            self):
        self.env["KAOIRO_STEPS_DONE"] = "9"
        status, output = self.terminal_launcher("", "setup", answers=b"\n")
        self.assertEqual(status, 0, output)
        text = output.decode().replace("\r", "")
        self.assertEqual(self.intros(text), 1, text)
        self.assertEqual(STEP_LINE.findall(text), [folder_step()])
        self.assertNotIn(ALREADY["en"][0], text)
        rows = self.wizard_rows()
        self.assertEqual(len(rows), 1)
        self.assertEqual(self.steps_done(rows[0]), ["KAOIRO_STEPS_DONE=1"])

    def test_no_number_without_the_folder_question(self):
        # A saved folder and an incomplete setup: the wizard numbers itself.
        self.env["KAOIRO_STEPS_DONE"] = "1"
        status, output = self.terminal_launcher("first")
        self.assertEqual(status, 0, output)
        self.assertEqual(STEP_LINE.findall(output.decode()), [])
        # Without the folder question, the introduction comes before the wizard.
        self.assertEqual(self.intros(output.decode().replace("\r", "")), 1)
        self.assertLess(output.index(b"kaoiro trial setup"),
                        output.index(b"fixture: wizard"))
        rows = self.wizard_rows()
        self.assertEqual(len(rows), 1)
        self.assertEqual(self.steps_done(rows[0]), ["KAOIRO_STEPS_DONE=0"])
        # A start, a stop and a removal show no number and no page.
        (self.root / "calls").unlink()
        run = self.run_launcher()
        self.assertEqual(run.returncode, 0, run)
        stop = self.run_launcher("", "stop")
        self.assertEqual(stop.returncode, 0, stop)
        status, removed = self.terminal_launcher(
            "", "remove", answers=b"remove\n")
        self.assertEqual(status, 0, removed)
        shown = run.stdout + run.stderr + stop.stdout + stop.stderr + \
            removed.decode()
        self.assertEqual(STEP_LINE.findall(shown), [])
        self.assertEqual(self.intros(shown), 0)
        for text in ALREADY["en"]:
            self.assertNotIn(text, shown)
        self.assertEqual(self.wizard_rows(), [])

    def test_the_fixed_step_count_is_one_more_than_the_wizards_steps(self):
        found = re.findall(r"^setup_steps=(\d+)$", SOURCE.read_text(), re.M)
        self.assertEqual(len(found), 1)
        count = subprocess.run(
            ["node", "--input-type=module", "-e",
             "const { engines } = await import(process.argv[1]);"
             "const { initialSteps } = await import(process.argv[2]);"
             "process.stdout.write(String(1 + initialSteps("
             "engines.filter(engine => !engine.unavailable)).length));",
             (RUNNER / "engines.mjs").as_uri(),
             (RUNNER / "steps.mjs").as_uri()],
            capture_output=True, text=True, check=True).stdout
        self.assertEqual(found[0], count)

    def test_sender_failure(self):
        status, output = self.terminal_launcher("sender")
        self.assertEqual(status, 69, output)
        self.assertFalse(any(row[-1] == "wizard" for row in self.calls()))

    def test_receiver_failure(self):
        status, output = self.terminal_launcher("receiver")
        self.assertEqual(status, 69, output)
        self.assertIn(b"Cannot pair the trial runner.", output)
        self.assertIn(b"Run the same command to retry.", output)
        self.assertNotIn(b"private provision diagnostic", output)
        self.assertNotIn(b"private pairing fixture", output)
        calls = self.calls()
        self.assertTrue(any(row[-1] == "provision" for row in calls))
        self.assertFalse(any(row[-1] in {"wizard", "engines", "runner"}
                             for row in calls))

    def test_alias(self):
        alias = "//" + str(self.root).lstrip("/")
        (self.state / "workspace").write_text(alias + "\n")
        run = self.run_launcher(shell=("bash", "--posix"))
        self.assertEqual(run.returncode, 69, run)
        self.assertIn("overlaps a private path", run.stderr)

    def test_bad_ticket(self):
        run = self.run_launcher("bad-ticket")
        self.assertEqual(run.returncode, 69, run)
        self.assertFalse((self.root / "opener").exists())

    def test_private_folders(self):
        for location in (".ssh", ".docker"):
            with self.subTest(location=location):
                (self.workspace / location).mkdir()
                (self.root / location).symlink_to(self.workspace / location)
                run = self.run_launcher()
                self.assertEqual(run.returncode, 69, run)
                self.assertIn("overlaps a private path", run.stderr)
                self.assertFalse(any("run" in row for row in self.calls()))
                (self.root / location).unlink()

    def test_private_path_without_symlinks(self):
        self.env["DOCKER_CONFIG"] = str(self.root / "alternate-docker")
        for name in (".ssh", ".docker"):
            with self.subTest(name=name):
                private = self.root / name
                private.mkdir()
                (self.state / "workspace").write_text(str(private) + "\n")
                run = self.run_launcher()
                self.assertEqual(run.returncode, 69, run)
                self.assertIn("overlaps a private path", run.stderr)

    def test_bundle_paths(self):
        for path in (self.root / "compose.yaml", self.entry):
            with self.subTest(path=path.name):
                target = path.rename(self.workspace / path.name)
                path.symlink_to(target)
                run = self.run_launcher()
                self.assertEqual(run.returncode, 69, run)
                self.assertIn("overlaps a private path", run.stderr)
                path.unlink()
                target.rename(path)

    def test_private_socket(self):
        with socket.socket(socket.AF_UNIX) as listener:
            address = self.workspace / "socket"
            listener.bind(str(address))
            alias = self.root / "socket-link"
            alias.symlink_to("workspace/socket")
            self.env["DOCKER_HOST"] = f"unix://{alias}"
            run = self.run_launcher()
            self.assertEqual(run.returncode, 69, run)
            self.assertIn("overlaps a private path", run.stderr)
            self.assertFalse(any("run" in row for row in self.calls()))

    def assert_private_path_rejected(self):
        run = self.run_launcher()
        self.assertEqual(run.returncode, 69, run)
        self.assertIn("overlaps a private path", run.stderr)
        self.assertFalse(any(row[-1] in {"provision", "runner"}
                             for row in self.calls()))

    def test_private_directory_path_components(self):
        outside = self.root / "outside"
        outside.mkdir()
        (outside / "config").mkdir()
        (self.workspace / "hop").symlink_to(outside, target_is_directory=True)
        (self.workspace / "sub").mkdir()
        private = self.root / ".ssh"
        for target in ("workspace/hop", "workspace/hop/config",
                       "workspace/sub/../../outside", "workspace/missing"):
            with self.subTest(target=target):
                private.symlink_to(target)
                try:
                    self.assert_private_path_rejected()
                finally:
                    private.unlink()

    def test_private_bundle_file_path_components(self):
        config = self.root / "compose.yaml"
        outside = config.rename(self.root / "compose-copy.yaml")
        (self.workspace / "hop").symlink_to(outside)
        config.symlink_to("workspace/hop")
        self.assert_private_path_rejected()

    def test_private_socket_path_components(self):
        with socket.socket(socket.AF_UNIX) as listener:
            address = self.root / "socket"
            listener.bind(str(address))
            (self.workspace / "hop").symlink_to(address)
            alias = self.root / "socket-link"
            alias.symlink_to("workspace/hop")
            self.env["DOCKER_HOST"] = f"unix://{alias}"
            self.assert_private_path_rejected()

    def test_missing_private_config_inside_workspace(self):
        self.env["DOCKER_CONFIG"] = str(self.workspace / "config")
        self.assert_private_path_rejected()

    def test_private_config_link_inside_workspace(self):
        outside = self.root / "outside"
        outside.mkdir()
        config = self.workspace / "config"
        config.symlink_to(outside, target_is_directory=True)
        self.env["DOCKER_CONFIG"] = str(config)
        self.assert_private_path_rejected()

    def test_workspace_inside_private_directory(self):
        private = self.root / ".ssh"
        private.mkdir()
        workspace = self.workspace.rename(private / "workspace")
        (self.state / "workspace").write_text(str(workspace) + "\n")
        self.assert_private_path_rejected()

    def test_disjoint_private_paths(self):
        config = self.root / "outside" / "config"
        self.env["DOCKER_CONFIG"] = str(config)
        for missing in (True, False):
            with self.subTest(missing=missing):
                if not missing:
                    config.mkdir(parents=True)
                opener = self.root / "opener"
                opener.unlink(missing_ok=True)
                run = self.run_launcher()
                self.assertEqual(run.returncode, 0, run)
                self.assertEqual(opener.read_text(), "opened\n")

    def test_unresolvable_private_paths(self):
        loop = self.root / "loop"
        loop.symlink_to("loop")
        regular = self.root / "file"
        regular.touch()
        unsearchable = self.root / "unsearchable"
        unsearchable.mkdir(mode=0o600)
        self.addCleanup(unsearchable.chmod, 0o700)
        paths = [loop, regular / "config", self.root / "missing/../config"]
        if not os.access(unsearchable, os.X_OK):
            paths.append(unsearchable / "config")
        for path in paths:
            with self.subTest(path=path):
                self.env["DOCKER_CONFIG"] = str(path)
                run = self.run_launcher()
                self.assertEqual(run.returncode, 69, run)
                self.assertIn("Cannot resolve a private path", run.stderr)
                self.assertFalse(any(row[-1] in {"provision", "runner"}
                                     for row in self.calls()))

    def use_ipc_fixtures(self, uname=None):
        # Point the fixed host IPC paths at this test's scratch directory so
        # no test shares the real runtime directory or /tmp.
        self.env.pop("XDG_RUNTIME_DIR", None)
        self.run_user = self.root / "run-user"
        self.user_runtime = self.run_user / str(os.getuid())
        self.user_runtime.mkdir(parents=True)
        (self.root / "tmp").mkdir()
        (self.root / "tmp-link").symlink_to("tmp")
        self.x11 = self.root / "tmp" / ".X11-unix"
        script = self.entry.read_text()
        for fixed, fake in {
            "/run/user/$KAOIRO_UID": f"{self.run_user}/$KAOIRO_UID",
            "/tmp/.X11-unix": f"{self.root}/tmp-link/.X11-unix",
        }.items():
            self.assertEqual(script.count(fixed), 1, fixed)
            script = script.replace(fixed, fake)
            self.assertNotIn(fixed, script)
        self.entry.write_text(script)
        # Successful starts wait for the browser; skip that wait.
        sleep = self.root / "sleep"
        sleep.write_text("#!/bin/sh\nexit 0\n")
        sleep.chmod(0o755)
        if uname is not None:
            for name, body in {
                "uname": "exit 1" if uname == "" else f"echo {uname}",
                "open": "printf '%s\\n' opened >> \"$TRIAL_TEST_ROOT/opener\"",
            }.items():
                tool = self.root / name
                tool.write_text(f"#!/bin/sh\n{body}\n")
                tool.chmod(0o755)

    def assert_sharing(self, folder, allowed, message=None, setup=True):
        for saved in (True, False) if setup else (True,):
            with self.subTest(folder=str(folder), saved=saved):
                (self.root / "calls").unlink(missing_ok=True)
                if saved:
                    (self.state / "workspace").write_text(f"{folder}\n")
                    run = self.run_launcher()
                    status, output = run.returncode, run.stderr.encode()
                    expected = "overlaps a private path"
                else:
                    status, output = self.terminal_launcher(
                        "", "setup", answers=f"{folder}\n".encode())
                    expected = "Choose a dedicated folder"
                if allowed:
                    self.assertEqual(status, 0, output)
                    continue
                self.assertEqual(status, 69, output)
                self.assertIn((message or expected).encode(), output)
                self.assertFalse(any(row[-1] in {"provision", "runner"}
                                     for row in self.calls()))

    def use_wsl(self, kernel="6.18.58.1-microsoft-standard-WSL2"):
        # Stand-ins for the commands of WSL. Their answers and exit codes are
        # those measured on Windows Server 2025 with WSL 3.0.5 (issue #1638).
        self.use_ipc_fixtures()
        self.drive = self.root / "drive"
        self.profile = self.drive / "Users" / "日本 me"
        (self.profile / "Documents" / "shared").mkdir(parents=True)
        self.env |= {"TRIAL_TEST_KERNEL": kernel,
                     "TRIAL_TEST_LINUX": r"\\wsl.localhost",
                     "TRIAL_TEST_PROFILE": "C:\\Users\\日本 me"}
        for name, body in {
            "powershell.exe": r"""
printf '%s\n' "$*" >> "$TRIAL_TEST_ROOT/powershell"
case $* in
  *api/health*)
    head -n 1 >> "$TRIAL_TEST_ROOT/health-stdin"
    grep -c LaunchTicket "$TRIAL_TEST_ROOT/calls" \
      >> "$TRIAL_TEST_ROOT/health-after-ticket"
    printf %b "${TRIAL_TEST_HEALTH-}"
    exit "${TRIAL_TEST_HEALTH_CODE-0}" ;;
  *Start-Process*)
    cat >> "$TRIAL_TEST_ROOT/windows-opener"
    exit "${TRIAL_TEST_OPEN-0}" ;;
  *UTF8Encoding*) printf %s "$TRIAL_TEST_PROFILE" ;;
  *) printf %s 'C:\Users\?? me' ;;
esac
exit "${TRIAL_TEST_ASK-0}"
""",
            "wslpath": r"""
printf '%s\n' "$*" >> "$TRIAL_TEST_ROOT/wslpath-calls"
[ -z "${TRIAL_TEST_WSLPATH+set}" ] || {
  printf '%s\n' "$TRIAL_TEST_WSLPATH"
  exit 1
}
case "$1 $2" in
  "-w $TRIAL_TEST_ROOT/drive"*) printf '%s\n' 'C:\shared' ;;
  '-w '*) printf '%s\n' "$TRIAL_TEST_LINUX\\Ubuntu\\folder" ;;
  '-u C:\'*)
    printf '%s/' "$TRIAL_TEST_ROOT/drive"
    printf '%s\n' "${2#???}" | tr '\\' / ;;
  '-u ') echo . ;;
  *) exit 1 ;;
esac
""",
        }.items():
            tool = self.root / name
            tool.write_text("#!/bin/sh" + body)
            tool.chmod(0o755)

    def use_windows(self, health=r"unreachable\r\n", code="0", language="en"):
        """A WSL whose PowerShell answers the health check as told."""
        self.setUp()
        self.use_wsl()
        self.env |= {"TRIAL_TEST_HEALTH": health,
                     "TRIAL_TEST_HEALTH_CODE": code, "KAOIRO_LANG": language}

    def assert_ticket_kept_on_the_terminal(self, *texts):
        for name in ("calls", "powershell"):
            self.assertNotIn(CODE, (self.root / name).read_text(), name)
        for text in texts:
            self.assertNotIn(CODE, text)

    def test_wsl_stops_when_windows_cannot_reach_the_dashboard(self):
        link = f"http://127.0.0.1:4000/?launch_ticket={CODE}"
        for language in ("en", "ja"):
            with self.subTest(language=language):
                self.use_windows(language=language)
                status, output = self.terminal_launcher(
                    "", answers=b"typed\n", streams=True)
                self.assertEqual(status, 69, output)
                text = output.decode().replace("\r", "")
                self.assertIn(
                    "\n" + approved(language, "windows-unreachable-link") +
                    link + "\n", text)
                errors = (self.root / "stderr").read_text()
                self.assertIn(approved(language, "windows-unreachable"),
                              errors)
                self.assert_ticket_kept_on_the_terminal(
                    errors, (self.root / "stdout").read_text())
                self.assertFalse((self.root / "windows-opener").exists())
                self.assertFalse((self.root / "opener").exists())
                # Asked before the ticket, without reading what was typed.
                self.assertEqual(
                    (self.root / "health-after-ticket").read_text(), "0\n")
                self.assertEqual(
                    (self.root / "health-stdin").read_text(), "")

    def test_wsl_stops_without_a_terminal_and_shows_no_link(self):
        self.use_windows()
        run = subprocess.run(
            ["/bin/sh", str(self.entry)], env=self.env,
            stdin=subprocess.DEVNULL, capture_output=True, text=True,
            timeout=12, cwd=self.root, start_new_session=True)
        self.assertEqual(run.returncode, 69, run)
        self.assertIn(approved("en", "windows-unreachable"), run.stderr)
        self.assert_ticket_kept_on_the_terminal(run.stdout, run.stderr)

    def test_wsl_stops_only_on_the_exact_answer(self):
        url = f"http://127.0.0.1:4000/?launch_ticket={CODE}\n"
        for health, code, stops in (
            (r"unreachable\r\n", "0", True), (r"unreachable\n", "0", True),
            (r"unreachable\r\n", "1", False), ("", "0", False),
            ("", "1", False), (r"unknown\r\n", "0", False),
            (r"note\r\nunreachable\r\n", "0", False),
            (r"unreachable elsewhere\r\n", "0", False),
        ):
            with self.subTest(health=health, code=code):
                self.use_windows(health, code)
                run = self.run_launcher()
                self.assertEqual(run.returncode, 69 if stops else 0, run)
                self.assertEqual(
                    (self.root / "windows-opener").exists(), not stops)
                if not stops:
                    self.assertEqual(
                        (self.root / "windows-opener").read_text(), url)
                self.assert_ticket_kept_on_the_terminal(run.stdout, run.stderr)

    def test_wsl_starts_again_and_stops_after_an_unreachable_dashboard(self):
        self.use_windows()
        self.assertEqual(self.run_launcher().returncode, 69)
        self.assertFalse((self.state / "lock").is_symlink())
        self.env["TRIAL_TEST_HEALTH"] = ""
        self.assertEqual(self.run_launcher().returncode, 0)
        self.assertEqual(self.run_launcher("", "stop").returncode, 0)
        self.assertEqual(self.calls()[-1][-1], "stop")

    def test_wsl_refuses_the_windows_profile(self):
        self.use_wsl()
        elsewhere = self.drive / "elsewhere"
        (elsewhere / "keys").mkdir(parents=True)
        (self.profile / ".ssh").symlink_to(elsewhere / "keys")
        (self.profile / ".docker" / "inside").mkdir(parents=True)
        (self.drive / "plain").mkdir()
        for folder in (self.drive, self.profile.parent, self.profile,
                       self.profile / ".docker" / "inside", elsewhere,
                       elsewhere / "keys"):
            self.assert_sharing(folder, allowed=False)
        for folder in (self.profile / "Documents" / "shared",
                       self.drive / "plain"):
            self.assert_sharing(folder, allowed=True)

    def test_wsl_refuses_a_windows_folder_it_cannot_check(self):
        self.use_wsl()
        plain = self.drive / "plain"
        plain.mkdir()
        unresolved = "Cannot resolve a private path"
        for variables in ({"TRIAL_TEST_ASK": "1"}, {"TRIAL_TEST_PROFILE": ""},
                          {"TRIAL_TEST_PROFILE": r"Q:\nowhere"},
                          {"TRIAL_TEST_PROFILE": r"C:\Users\nobody"},
                          {"TRIAL_TEST_WSLPATH": ""},
                          # The answer of a failed command counts for nothing.
                          {"TRIAL_TEST_WSLPATH": r"\\wsl.localhost\U\plain"}):
            with self.subTest(**variables):
                before = self.env
                self.env = before | variables
                self.assert_sharing(plain, allowed=False, message=unresolved)
                self.env = before
        # Without wslpath, no folder is known to be the distribution's own.
        self.env["TRIAL_TEST_WSLPATH"] = ""
        self.assert_sharing(self.workspace, allowed=False, message=unresolved)

    def test_wsl_does_not_ask_about_its_own_folders(self):
        self.use_wsl()
        self.env["TRIAL_TEST_ASK"] = "1"
        for name in (r"\\wsl.localhost", r"\\wsl$"):
            self.env["TRIAL_TEST_LINUX"] = name
            self.assert_sharing(self.workspace, allowed=True, setup=False)
        self.assertNotIn("USERPROFILE",
                         (self.root / "powershell").read_text())

    def test_wsl_opens_the_browser_of_windows(self):
        for kernel in ("6.18.58.1-microsoft-standard-WSL2",
                       "4.4.0-19041-Microsoft", "6.6.0-custom-WSL"):
            with self.subTest(kernel=kernel):
                self.setUp()
                self.use_wsl(kernel)
                run = self.run_launcher()
                self.assertEqual(run.returncode, 0, run)
                self.assertNotIn(CODE, run.stdout + run.stderr)
                url = f"http://127.0.0.1:4000/?launch_ticket={CODE}\n"
                self.assertEqual(
                    (self.root / "windows-opener").read_text(), url)
                # The Windows event log keeps the arguments.
                self.assertNotIn(CODE, (self.root / "powershell").read_text())
                self.assertFalse((self.root / "opener").exists())

    def test_wsl_shows_the_link_whether_windows_opens_it_or_not(self):
        self.use_wsl()
        for answer in ("0", "1"):
            with self.subTest(answer=answer):
                self.env["TRIAL_TEST_OPEN"] = answer
                status, output = self.terminal_launcher("")
                self.assertEqual(status, 0, output)
                self.assertIn(f"launch_ticket={CODE}".encode(), output)
                self.assertFalse((self.root / "opener").exists())

    def test_wsl_keeps_the_linux_browser_when_asked_or_without_windows(self):
        for case in ("BROWSER", "no powershell.exe"):
            with self.subTest(case=case):
                self.setUp()
                self.use_wsl()
                # A check here would stop the launcher.
                self.env["TRIAL_TEST_HEALTH"] = r"unreachable\r\n"
                if case == "BROWSER":
                    self.env["BROWSER"] = "firefox"
                else:
                    (self.root / "powershell.exe").unlink()
                    # Nor the real one of a WSL machine.
                    self.env["PATH"] = ":".join(
                        folder for folder in self.env["PATH"].split(":")
                        if not Path(folder, "powershell.exe").exists())
                run = self.run_launcher()
                self.assertEqual(run.returncode, 0, run)
                self.assertEqual(
                    (self.root / "opener").read_text(), "opened\n")
                self.assertFalse((self.root / "windows-opener").exists())

    def test_other_systems_never_call_the_commands_of_wsl(self):
        self.use_wsl(kernel="6.8.0-generic")
        self.assert_sharing(self.drive, allowed=True, setup=False)
        self.assertEqual((self.root / "opener").read_text(), "opened\n")
        for name in ("powershell", "wslpath-calls"):
            self.assertFalse((self.root / name).exists(), name)

    def test_runtime_directory(self):
        self.use_ipc_fixtures()
        runtime = self.root / "xdg" / "runtime"
        (runtime / "child").mkdir(parents=True)
        (self.root / "xdg" / "sibling").mkdir()
        alias = self.root / "xdg-link"
        alias.symlink_to("xdg/runtime")
        for value in (runtime, alias):
            self.env["XDG_RUNTIME_DIR"] = str(value)
            for folder in (runtime, runtime.parent, runtime / "child"):
                self.assert_sharing(folder, allowed=False)
            self.assert_sharing(self.root / "xdg" / "sibling", allowed=True)
        self.assert_sharing(self.workspace, allowed=True)

    def test_runtime_directory_unset_or_elsewhere(self):
        self.use_ipc_fixtures()
        runtime = self.root / "xdg" / "runtime"
        runtime.mkdir(parents=True)
        (self.root / "elsewhere").mkdir()
        for value in (None, "", str(self.root / "elsewhere")):
            with self.subTest(value=value):
                self.env.pop("XDG_RUNTIME_DIR", None)
                if value is not None:
                    self.env["XDG_RUNTIME_DIR"] = value
                self.assert_sharing(runtime, allowed=True, setup=False)

    def test_missing_runtime_directory(self):
        self.use_ipc_fixtures()
        (self.root / "xdg").mkdir()
        self.env["XDG_RUNTIME_DIR"] = str(self.root / "xdg" / "missing")
        self.assert_sharing(self.workspace, allowed=True)
        self.assert_sharing(self.root / "xdg", allowed=False)

    def test_unusable_runtime_directory(self):
        self.use_ipc_fixtures()
        loop = self.root / "loop"
        loop.symlink_to("loop")
        for value in ("runtime", "./workspace", str(loop)):
            with self.subTest(value=value):
                self.env["XDG_RUNTIME_DIR"] = value
                self.assert_sharing(
                    self.workspace, allowed=False, setup=value == "runtime",
                    message="Cannot resolve a private path")

    def test_per_user_runtime_directory(self):
        self.use_ipc_fixtures()
        (self.user_runtime / "child").mkdir()
        (self.run_user / "sibling").mkdir()
        (self.root / "elsewhere").mkdir()
        for value in (None, str(self.root / "elsewhere")):
            with self.subTest(value=value):
                self.env.pop("XDG_RUNTIME_DIR", None)
                if value is not None:
                    self.env["XDG_RUNTIME_DIR"] = value
                for folder in (self.user_runtime, self.run_user,
                               self.user_runtime / "child"):
                    self.assert_sharing(folder, allowed=False)
                self.assert_sharing(self.run_user / "sibling", allowed=True)

    def test_per_user_runtime_directory_by_os(self):
        for uname, allowed in (("Darwin", True), ("", False)):
            with self.subTest(uname=uname):
                self.setUp()
                self.use_ipc_fixtures(uname=uname)
                self.assert_sharing(self.user_runtime, allowed=allowed,
                                    setup=False)
                # The OS alone never stops the launcher.
                self.assert_sharing(self.workspace, allowed=True, setup=False)

    def test_x11_socket_directory(self):
        self.use_ipc_fixtures()
        (self.x11 / "child").mkdir(parents=True)
        (self.root / "tmp" / "sibling").mkdir()
        for folder in (self.x11, self.root / "tmp", self.x11 / "child"):
            self.assert_sharing(folder, allowed=False)
        self.assert_sharing(self.root / "tmp" / "sibling", allowed=True)

    def test_missing_x11_socket_directory(self):
        self.use_ipc_fixtures()
        (self.root / "tmp" / "sibling").mkdir()
        self.assert_sharing(self.root / "tmp", allowed=False)
        self.assert_sharing(self.root / "tmp" / "sibling", allowed=True)

    def test_relative_docker_config(self):
        config = self.root / "docker-config"
        config.mkdir()
        self.env["DOCKER_CONFIG"] = config.name
        run = self.run_launcher()
        self.assertEqual(run.returncode, 69, run)
        self.assertIn("absolute directory path", run.stderr)
        self.assertFalse((self.root / "calls").exists())

    def test_invalid_image_references(self):
        script = self.entry.read_text()
        for name in (f"{SERVER_IMAGE}:tag", "docker.io/a/b",
                     "index.docker.io/a/b", "trial.example/server",
                     "kaoiro/a/b"):
            with self.subTest(name=name):
                self.entry.write_text(script.replace(SERVER_IMAGE, name))
                run = self.run_launcher()
                self.assertEqual(run.returncode, 69, run)
                self.assertIn("release bundle", run.stderr)
        self.assertFalse((self.root / "calls").exists())

    def test_declining_nonempty_folder(self):
        (self.state / "workspace").unlink()
        (self.workspace / "notes").touch()
        status, output = self.terminal_launcher(
            "", answers=b"~/workspace\nn\n", readonly_stdin=True
        )
        self.assertEqual(status, 78, output)
        self.assertIn(b"Use this folder?", output)
        self.assertFalse((self.state / "workspace").exists())
        self.assertFalse(any("run" in row for row in self.calls()))

    def test_setup_reselects_shared_folder(self):
        moved = self.workspace.rename(self.root / "moved")
        self.workspace.symlink_to(moved, target_is_directory=True)
        replacement = self.root / "replacement"
        replacement.mkdir()
        run = self.run_launcher()
        self.assertEqual(run.returncode, 69, run)
        self.assertIn("Run setup to choose again", run.stderr)
        status, output = self.terminal_launcher(
            "", "setup", answers=b"~/replacement\n"
        )
        self.assertEqual(status, 0, output)
        self.assertEqual((self.state / "workspace").read_text(),
                         str(replacement) + "\n")
        self.assertFalse(any("volume" == row[0] and "rm" == row[1]
                             for row in self.calls()))
        self.assertFalse(any("down" in row and "-v" in row
                             for row in self.calls()))

    def test_port_and_daemon_failures(self):
        for scenario, diagnostic in [
            ("port", "port"), ("offline", "Start Docker"), ("old", "28.0.0"),
            ("version", "version"), ("remote", "Docker on this computer"),
        ]:
            run = self.run_launcher(scenario)
            self.assertEqual(run.returncode, 69, run)
            self.assertIn(diagnostic, run.stderr)
        self.assertFalse(any("eval" in row for row in self.calls()))

    def test_recovers_missing_port_mapping(self):
        run = self.run_launcher("missing-port")
        self.assertEqual(run.returncode, 0, run)
        lifecycle = [
            next(action for action in ("up", "port", "down") if action in row)
            for row in self.calls()
            if row[0] == "compose" and "--help" not in row and
            any(action in row for action in ("up", "port", "down"))
        ]
        self.assertEqual(lifecycle, ["up", "port", "down", "up", "port"])

    def test_check_failure_does_not_open_wizard(self):
        for scenario in ("bad-check", "docker-check"):
            with self.subTest(scenario=scenario):
                status, output = self.terminal_launcher(scenario)
                self.assertEqual(status, 69, output)
                self.assertIn(f"check failed: {scenario}".encode(), output)
                self.assertIn(b"Setup state unavailable", output)
                self.assertEqual(list(self.state.glob(".check.*")), [])
        self.assertFalse(any(row[-1] in {"wizard", "engines", "runner"}
                             for row in self.calls()))

    def test_interrupt_during_setup_check(self):
        with subprocess.Popen(
            ["/bin/sh", str(self.entry)], cwd=self.root, text=True,
            env=self.env | {"TRIAL_TEST_CASE": "hang-check"},
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        ) as launcher:
            self.assertTrue(select.select([launcher.stdout], [], [], 12)[0])
            self.assertEqual(launcher.stdout.readline(), "check-ready\n")
            launcher.terminate()
            _, stderr = launcher.communicate(timeout=12)
            self.assertEqual(launcher.returncode, 130, stderr)
            self.assertIn("Trial interrupted.", stderr)
            self.assertEqual(list(self.state.glob(".check.*")), [])

    def test_wizard_decline_does_not_start_runner(self):
        status, output = self.terminal_launcher("decline")
        self.assertEqual(status, 78, output)
        calls = self.calls()
        down = next((i for i, row in enumerate(calls) if "down" in row), None)
        wizard = next(i for i, row in enumerate(calls) if row[-1] == "wizard")
        self.assertIsNotNone(down, calls)
        self.assertLess(down, wizard)
        self.assertFalse(any(row[-1] == "runner" and "up" in row
                             for row in calls))
        self.assertFalse(any(row[-1] == "engines" for row in calls))
        self.assertFalse(any("eval" in row for row in calls))

    def test_terminal_close_then_recovery(self):
        status, output = self.terminal_launcher("hang", disconnect=True)
        self.assertEqual(status, 130, output)
        self.assertFalse((self.state / "lock").is_symlink())
        (self.root / "cleaned").unlink(missing_ok=True)
        self.assertEqual(self.run_launcher().returncode, 0)
        self.assertTrue((self.root / "cleaned").exists())

    def test_stale_lock_is_reread(self):
        lock = self.state / "lock"
        lock.symlink_to("99999999")
        live = subprocess.Popen(["sh", "-c", "read hold", "kaoiro-trial"],
                                stdin=subprocess.PIPE)
        try:
            mkdir = self.root / "mkdir"
            mkdir.write_text(
                "#!/bin/sh\n/bin/mkdir \"$@\" || exit $?\n"
                "case \"$*\" in *lock.reclaim) \n"
                f"  unlink '{lock}' && ln -s {live.pid} '{lock}' ;;\nesac\n"
            )
            mkdir.chmod(0o755)
            run = self.run_launcher()
            self.assertEqual(run.returncode, 75, run)
            self.assertEqual(os.readlink(lock), str(live.pid))
        finally:
            live.communicate(timeout=3)

    def test_orphan_cleanup(self):
        self.assertEqual(self.run_launcher("orphan").returncode, 0)
        self.assertTrue((self.root / "cleaned").exists())

    def test_version_change(self):
        (self.state / "release").write_text("v1\n")
        run = self.run_launcher()
        self.assertEqual(run.returncode, 78, run)
        self.assertIn("version change from a terminal", run.stderr)
        declined, _ = self.terminal_launcher("update", answers=b"n\n")
        self.assertEqual(declined, 78)
        self.assertFalse((self.root / "cache").exists())
        status, output = self.terminal_launcher("update", answers=b"y\n")
        self.assertEqual(status, 0, output)
        self.assertTrue((self.root / "cache").exists())
        self.assertEqual((self.state / "release").read_text(), "v2\n")

    def test_version_volume_output_and_failure(self):
        (self.state / "release").write_text("v1\n")
        status, output = self.terminal_launcher("update", answers=b"y\n")
        self.assertEqual(status, 0, output)
        self.assertNotIn(b"kaoiro-trial_engine-cache", output)
        (self.state / "release").write_text("v1\n")
        status, output = self.terminal_launcher("volume-error", answers=b"y\n")
        self.assertEqual(status, 69, output)
        self.assertIn(b"fixture volume failure", output)
        self.assertIn(b"Docker operation failed", output)

    def test_failure_guidance_matches_entry_and_language(self):
        sleep = self.root / "sleep"
        sleep.write_text("#!/bin/sh\nexit 0\n")
        sleep.chmod(0o755)
        for lang in ("en", "ja"):
            for marker in ("1", "0", ""):
                for scenario in ("engine-error", "exited-runner"):
                    with self.subTest(lang=lang, marker=marker, scenario=scenario):
                        self.env["KAOIRO_LANG"] = lang
                        self.env["KAOIRO_TRIAL_WINDOWS"] = marker
                        run = self.run_launcher(scenario)
                        self.assertEqual(run.returncode, 69, run.stderr)
                        cmd = (r".\kaoiro-trial-windows.cmd" if marker == "1"
                               else "sh ./kaoiro-trial")
                        key = ("engines_failed" if scenario == "engine-error"
                               else "runner_review")
                        arguments = (cmd, cmd) if scenario == "engine-error" else cmd
                        text = catalog(lang)[key] % arguments
                        self.assertIn(text, run.stderr)
                        for line in text.split("\n"):
                            self.assertLessEqual(
                                len(line) + sum(char > "~" for char in line),
                                80, line)
                        where = catalog(lang)["windows_where"]
                        if marker == "1":
                            self.assertIn(where, run.stderr)
                        else:
                            self.assertNotIn(where, run.stderr)
                        if scenario == "exited-runner":
                            prefix = "wsl " if marker == "1" else ""
                            self.assertIn(prefix + "docker logs actual-trial-runner",
                                          run.stderr)

    def test_windows_entry_forwards_marker(self):
        source = ENTRY.read_text()
        self.assertIn('set "KAOIRO_TRIAL_WINDOWS=1"', source)
        self.assertRegex(source, r'WSLENV=KAOIRO_TRIAL_WINDOWS/u:')
        self.assertLess(source.index('set "KAOIRO_TRIAL_WINDOWS=1"'),
                        source.index('wsl.exe --cd'))

    def test_engine_before_registration(self):
        self.assertEqual(self.run_launcher("new-runner").returncode, 0)
        calls = self.calls()
        self.assertTrue(any(row[-1] == "engines" for row in calls))
        engines = next(i for i, row in enumerate(calls) if row[-1] == "engines")
        registration = next(
            i for i, row in enumerate(calls) if row[0] == "logs"
        )
        self.assertLess(engines, registration)

    def test_engine_failure(self):
        run = self.run_launcher("engine-error")
        self.assertEqual(run.returncode, 69, run)
        for line in ("fixture engine error", "Read the error above",
                     "check the network", "sh ./kaoiro-trial remove",
                     "Removal deletes saved sign-ins."):
            self.assertIn(line, run.stderr)
        self.assertFalse(any(row[0] == "logs" or "eval" in row or
                             ("up" in row and row[-1] == "runner")
                             for row in self.calls()))

    def test_runner_registration_failure_points_at_the_named_container(self):
        sleep = self.root / "sleep"
        sleep.write_text("#!/bin/sh\nexit 0\n")
        sleep.chmod(0o755)
        run = self.run_launcher("exited-runner")
        self.assertEqual(run.returncode, 69, run)
        self.assertIn("docker logs actual-trial-runner\n", run.stderr)
        self.assertIn("sh ./kaoiro-trial setup", run.stderr)
        self.assertNotIn("private runner diagnostic", run.stderr + run.stdout)
        self.assertFalse(any("eval" in row for row in self.calls()))

    def test_delete_confirmation_and_ownership(self):
        self.assertEqual(self.run_launcher("", "remove").returncode, 78)
        declined, _ = self.terminal_launcher("", "remove", answers=b"no\n")
        self.assertEqual(declined, 78)
        for scenario in ("foreign", "foreign-volume", "foreign-network"):
            with self.subTest(scenario=scenario):
                status, output = self.terminal_launcher(
                    scenario, "remove", answers=b"remove\n"
                )
                self.assertEqual(status, 69, output)
        self.assertFalse(any("down" in row for row in self.calls()))
        self.assertTrue(self.workspace.exists())

    def test_old_images_and_leftovers_in_the_classic_store(self):
        self.old_images_and_leftovers("classic")

    def test_old_images_and_leftovers_in_the_containerd_store(self):
        self.old_images_and_leftovers("containerd")

    def old_images_and_leftovers(self, store):
        # One test method per store: each has its own fixture directory, so
        # the fake's record of a removed image never reaches the other store.
        # Each scenario is a subtest, so a failure in one does not hide the
        # other.
        self.env["TRIAL_TEST_STORE"] = store
        with self.subTest(scenario="retained"):
            status, output = self.terminal_launcher(
                "retained", "remove", answers=b"remove\n"
            )
            self.assertEqual(status, 69, output)
            self.assertIn(b"Some trial resources remain", output)
        with self.subTest(scenario="old-image"):
            status, output = self.terminal_launcher(
                "old-image", "remove", answers=b"remove\n"
            )
            self.assertEqual(status, 0, output)
            self.assertIn(OLD_REF.encode(), output)
            self.assertIn(["image", "rm", "--no-prune", OLD_REF], self.calls())
            self.assertTrue(self.workspace.exists())


USAGE_EN = "Usage: sh kaoiro-trial [setup|stop|remove]"
USAGE_JA = "使い方: sh kaoiro-trial [setup|stop|remove]"
# The only catalog keys used as printf formats.
FORMAT_KEYS = {
    "lock_persist", "lock_reclaim", "shared_folder_prompt", "version_change",
    "runner_review", "engines_failed",
}


def catalog(language):
    """Return the launcher's catalog for one language as {key: value}."""
    source = SOURCE.read_text()
    body = re.search(rf"^msg_{language}\(\) {{\n(.*?)^}}\n", source,
                     re.M | re.S)
    keys = re.findall(r"^    ([a-z0-9_]+)\)", body[1], re.M)
    script = body[0] + 'for key; do msg_%s "$key"; printf "\\0"; done' % (
        language)
    values = subprocess.run(
        ["sh", "-c", script, "catalog", *keys], capture_output=True,
        check=True, env={"LC_ALL": "C"}).stdout.decode().split("\0")[:-1]
    return dict(zip(keys, values, strict=True))


def called_keys(pattern):
    lines = [line for line in SOURCE.read_text().splitlines()
             if not line.lstrip().startswith("#")]
    return set(re.findall(pattern, "\n".join(lines)))


class LanguageTests(unittest.TestCase):
    """The launcher's language follows KAOIRO_LANG, then the POSIX locale."""

    setUp = LauncherTests.setUp
    calls = LauncherTests.calls
    run_launcher = LauncherTests.run_launcher
    terminal_launcher = LauncherTests.terminal_launcher

    def usage(self, **variables):
        self.env = {key: value for key, value in self.env.items()
                    if key not in {"LANG", "LC_ALL", "LC_MESSAGES",
                                   "KAOIRO_LANG"}} | variables
        run = self.run_launcher("", "extra", "arguments")
        self.assertEqual(run.returncode, 64, run)
        return run.stderr.strip()

    def test_japanese_locales(self):
        for variables in (
            {"LANG": "ja_JP.UTF-8"}, {"LANG": "ja_JP.utf8"},
            {"LANG": "ja_JP.eucJP"}, {"LC_ALL": "ja_JP.UTF-8", "LANG": "C"},
            {"LC_MESSAGES": "ja_JP.UTF-8"},
            {"LANG": "C", "KAOIRO_LANG": "ja"},
            # An empty KAOIRO_LANG is skipped, as the user guide says.
            {"KAOIRO_LANG": "", "LANG": "ja_JP.UTF-8"},
        ):
            with self.subTest(**variables):
                self.assertEqual(self.usage(**variables), USAGE_JA)

    def test_other_locales(self):
        # Without any variable this also proves set -u does not stop it.
        for variables in (
            {}, {"LANG": "C"}, {"LANG": "C.UTF-8"}, {"LANG": "en_US.UTF-8"},
            {"LC_ALL": "C", "LANG": "ja_JP.UTF-8"},
            {"LC_MESSAGES": "", "LANG": "en_US.UTF-8", "LC_ALL": ""},
            {"LANG": "ja_JP.UTF-8", "KAOIRO_LANG": "en"},
        ):
            with self.subTest(**variables):
                self.assertEqual(self.usage(**variables), USAGE_EN)

    def test_docker_failure_in_japanese(self):
        self.env["LANG"] = "ja_JP.UTF-8"
        run = self.run_launcher("offline")
        self.assertEqual(run.returncode, 69, run)
        self.assertEqual(run.stderr.strip(), catalog("ja")["docker_unreachable"])

    def test_wizard_receives_the_language(self):
        for variables, expected in (({}, "en"), ({"LANG": "ja_JP.UTF-8"}, "ja")):
            with self.subTest(expected=expected):
                (self.root / "calls").unlink(missing_ok=True)
                self.env = {key: value for key, value in self.env.items()
                            if key != "LANG"} | variables
                status, output = self.terminal_launcher("first")
                self.assertEqual(status, 0, output)
                wizard = [row for row in self.calls() if row[-1] == "wizard"]
                self.assertEqual(len(wizard), 1)
                self.assertIn(f"KAOIRO_LANG={expected}", wizard[0])

    def test_engines_step_receives_the_language(self):
        for variables, expected in (({}, "en"), ({"LANG": "ja_JP.UTF-8"}, "ja")):
            with self.subTest(expected=expected):
                (self.root / "calls").unlink(missing_ok=True)
                self.env = {key: value for key, value in self.env.items()
                            if key != "LANG"} | variables
                self.assertEqual(self.run_launcher("new-runner").returncode, 0)
                engines = [row for row in self.calls() if row[-1] == "engines"]
                self.assertEqual(len(engines), 1)
                self.assertIn(f"KAOIRO_LANG={expected}", engines[0])

    def test_engines_failure_text_is_the_approved_one(self):
        for language, digest in ENGINES_FAILED.items():
            with self.subTest(language=language):
                data = (CONSENTS / f"{language}-engines-failed.txt").read_bytes()
                self.assertEqual(hashlib.sha256(data).hexdigest(), digest)
                text = catalog(language)["engines_failed"] % (
                    "sh ./kaoiro-trial", "sh ./kaoiro-trial")
                self.assertEqual((text + "\n").encode(), data)

    def test_unconfirmed_image_text_is_the_approved_one(self):
        for language, digest in IMAGE_UNCONFIRMED.items():
            with self.subTest(language=language):
                data = (CONSENTS /
                        f"{language}-image-unconfirmed.txt").read_bytes()
                self.assertEqual(hashlib.sha256(data).hexdigest(), digest)
                text = catalog(language)["image_unconfirmed"]
                self.assertEqual((text + "\n").encode(), data)

    def test_windows_unreachable_texts_are_the_approved_ones(self):
        marks = {"en": "{{within 3 minutes}}", "ja": "{{3 分以内}}"}
        for name, digest in WINDOWS_UNREACHABLE.items():
            with self.subTest(name=name):
                language, key = name.split("-", 1)
                data = (CONSENTS / f"{name}.txt").read_bytes()
                self.assertEqual(hashlib.sha256(data).hexdigest(), digest)
                text = catalog(language)[key.replace("-", "_")]
                if key.endswith("-link"):
                    self.assertIn(marks[language], text)
                    text = text.replace("{{", "").replace("}}", "")
                self.assertEqual((text + "\n").encode(), data)

    def test_missing_japanese_message_falls_back_to_english(self):
        source = self.entry.read_text()
        line = "    usage) printf '%s' '" + USAGE_JA + "' ;;\n"
        self.assertEqual(source.count(line), 1)
        self.entry.write_text(source.replace(line, ""))
        self.assertEqual(self.usage(LANG="ja_JP.UTF-8"), USAGE_EN)

    def test_values_are_not_formats(self):
        for language in ("en", "ja"):
            with self.subTest(language=language):
                self.env["LANG"] = f"{language}_JP.UTF-8"
                # The saved folder's name is a printf argument, never a format.
                folder = self.root / "w%d\\n%s"
                folder.mkdir(exist_ok=True)
                (self.state / "workspace").write_text(str(folder) + "\n")
                (self.root / "calls").unlink(missing_ok=True)
                status, output = self.terminal_launcher(
                    "first", "setup", answers=b"\n")
                self.assertEqual(status, 0, output)
                prompt = catalog(language)["shared_folder_prompt"]
                self.assertIn((prompt % str(folder)).encode(), output)
                # So is the lock path, under a home with the same characters.
                home = self.root / "h%d\\n%s"
                (home / ".kaoiro-trial").mkdir(parents=True, exist_ok=True)
                lock = home / ".kaoiro-trial/lock"
                if not lock.is_symlink():
                    lock.symlink_to("99999999")
                (home / ".kaoiro-trial/lock.reclaim").mkdir(exist_ok=True)
                run = subprocess.run(
                    ["/bin/sh", str(self.entry)], env=self.env | {
                        "HOME": str(home)}, text=True, capture_output=True,
                    timeout=12, cwd=self.root)
                self.assertEqual(run.returncode, 75, run)
                reclaim = catalog(language)["lock_reclaim"]
                self.assertIn(reclaim % f"{lock}.reclaim", run.stderr)

    def test_only_exact_answers_confirm(self):
        (self.state / "workspace").unlink()
        (self.workspace / "notes").touch()
        self.env["LANG"] = "ja_JP.UTF-8"
        for answer in ("はい", "ｙ"):
            with self.subTest(answer=answer):
                status, output = self.terminal_launcher(
                    "", answers=b"~/workspace\n" + answer.encode() + b"\n",
                    readonly_stdin=True)
                self.assertEqual(status, 78, output)
                self.assertIn(catalog("ja")["folder_confirm"].encode(), output)
                self.assertFalse((self.state / "workspace").exists())


class WindowsEntryTests(unittest.TestCase):
    """The entry for Windows, and the action of the launcher only it calls."""

    setUp = LauncherTests.setUp

    def launcher(self, *args, answer=""):
        return subprocess.run(
            ["/bin/sh", str(self.entry), *args], env=self.env, text=True,
            input=answer, capture_output=True, timeout=12, cwd=self.root)

    def test_window_shows_the_approved_text_and_waits(self):
        for language, digest in KEEP_WINDOW.items():
            for answer in ("\n", ""):
                with self.subTest(language=language, answer=answer):
                    self.env["KAOIRO_LANG"] = language
                    run = self.launcher("window", answer=answer)
                    self.assertEqual((run.returncode, run.stdout), (0, ""))
                    self.assertEqual(
                        hashlib.sha256(run.stderr.encode()).hexdigest(),
                        digest, run.stderr)
        waiting = subprocess.Popen(
            ["/bin/sh", str(self.entry), "window"], env=self.env,
            stdin=subprocess.PIPE, stderr=subprocess.PIPE)
        with waiting:
            self.assertTrue(waiting.stderr.readline())
            with self.assertRaises(subprocess.TimeoutExpired):
                waiting.wait(1)
            waiting.stdin.write(b"\n")
            waiting.stdin.close()
            self.assertEqual(waiting.wait(12), 0)

    def test_window_needs_neither_docker_nor_the_lock(self):
        (self.state / "lock").symlink_to(str(os.getpid()))
        self.env["HOME"] = str(self.root / "missing")
        run = self.launcher("window")
        self.assertEqual(run.returncode, 0, run)
        self.assertFalse((self.root / "calls").exists())
        self.assertFalse((self.root / "missing").exists())

    def test_other_arguments_still_show_the_usage(self):
        self.assertNotIn("window", USAGE_EN + USAGE_JA)
        for args in (("windows",), ("window", "extra"), ("start",)):
            with self.subTest(args=args):
                run = self.launcher(*args)
                self.assertEqual(run.returncode, 64, run)
                self.assertEqual(run.stderr.strip(), USAGE_EN)

    def test_the_entry_is_ascii_with_crlf(self):
        # cmd.exe lost its place in a file with Japanese text, and goto can
        # miss a label in a file with LF.
        data = ENTRY.read_bytes()
        self.assertTrue(data.isascii())
        self.assertTrue(data.endswith(b"\r\n"))
        self.assertEqual(data.count(b"\r"), data.count(b"\n"))
        self.assertEqual(data.count(b"\r\n"), data.count(b"\n"))

    def test_the_entry_shows_the_approved_texts(self):
        shown = [line[5:] for line in ENTRY.read_text().splitlines()
                 if line.startswith("echo ")]
        self.assertEqual(shown, ENTRY_TEXT)

    def test_the_entry_ends_on_the_line_that_waits(self):
        # An update can replace the file meanwhile, and cmd.exe would read on
        # in the middle of the new one.
        self.assertIn('"%~dp0." -e sh ./kaoiro-trial window || pause & '
                      "exit /b 0\n", ENTRY.read_text())


# Written out here: with the launcher's own catalog as the expectation, a test
# would not see two texts in each other's place or in the wrong language.
REMOVE_TEXTS = {
    ("en", "cancelled"):
        "Nothing was removed. To remove the trial, run the same command\n"
        'and type "remove" after the question appears.',
    ("en", "terminal"):
        "Nothing was removed. Run this command in a terminal, because it\n"
        "asks a question first.",
    ("en", "done"):
        "The removal of the trial is complete.\n"
        "Your shared folder was not deleted.",
    ("ja", "cancelled"):
        "何も消していません。お試し版を消すときは、同じコマンドを\n"
        "もう一度動かし、質問が出てから remove と入力してください。",
    ("ja", "terminal"):
        "何も消していません。先に質問をするので、このコマンドは端末で\n"
        "動かしてください。",
    ("ja", "done"):
        "お試し版の削除が終わりました。共有フォルダは消していません。",
}


class RemoveMessageTests(unittest.TestCase):
    """`remove` says that it removed nothing, or that it is done (issue
    #2169). Each message is the only one of them, and ends standard error."""

    calls = LauncherTests.calls
    terminal_launcher = LauncherTests.terminal_launcher

    def setUp(self):
        LauncherTests.setUp(self)
        self.keep_records()

    def keep_records(self):
        for name in ("workspace", "release"):
            (self.state / name).write_text("fixture\n")

    def records(self):
        return {path.name for path in self.state.iterdir()}

    def assert_says(self, expected, output, errors):
        for case, text in REMOVE_TEXTS.items():
            first = text.split("\n")[0]
            self.assertEqual(
                errors.count(first), int(case == expected), (case, errors))
            self.assertNotIn(first, output)
        if expected:
            self.assertTrue(
                errors.endswith(REMOVE_TEXTS[expected] + "\n"), errors)

    def assert_nothing_removed(self):
        self.assertEqual(self.records(), {"workspace", "release"})
        self.assertFalse(any("down" in row or row[:2] == ["image", "rm"]
                             for row in self.calls()))

    def answer(self, answers, scenario="", language="en"):
        self.env["KAOIRO_LANG"] = language
        status, _ = self.terminal_launcher(
            scenario, "remove", answers=answers, streams=True)
        return status, *((self.root / name).read_text()
                         for name in ("stdout", "stderr"))

    def without_terminal(self, errors=subprocess.PIPE):
        return subprocess.run(
            ["/bin/sh", str(self.entry), "remove"], env=self.env,
            cwd=self.root, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
            stderr=errors, text=True, timeout=12)

    def test_any_other_answer(self):
        for language in ("en", "ja"):
            case = (language, "cancelled")
            question = catalog(language)["remove_confirm"]
            for answers in (b"no\n", b"\n", b"\x04"):
                with self.subTest(language=language, answers=answers):
                    status, output, errors = self.answer(
                        answers, language=language)
                    self.assertEqual(status, 78, errors)
                    self.assert_says(case, output, errors)
                    # What the terminal echoes is not in the file, so this
                    # line break is the launcher's own.
                    self.assertIn(
                        f"{question} \n{REMOVE_TEXTS[case]}", errors)
                    self.assert_nothing_removed()

    def test_without_a_terminal(self):
        for language in ("en", "ja"):
            with self.subTest(language=language):
                self.env["KAOIRO_LANG"] = language
                run = self.without_terminal()
                self.assertEqual(run.returncode, 78, run)
                self.assert_says(
                    (language, "terminal"), run.stdout, run.stderr)
                self.assert_nothing_removed()

    def test_a_message_that_cannot_be_shown_does_not_change_the_end(self):
        reader, writer = os.pipe()
        os.close(reader)
        with open("/dev/full", "wb") as full, os.fdopen(writer, "wb") as pipe:
            for name, errors in (("full", full), ("closed pipe", pipe)):
                with self.subTest(errors=name):
                    run = self.without_terminal(errors)
                    self.assertEqual(run.returncode, 78, run)
                    # Also no lock, which is a link to no file.
                    self.assert_nothing_removed()

    def test_a_complete_removal(self):
        for language in ("en", "ja"):
            with self.subTest(language=language):
                self.keep_records()
                status, output, errors = self.answer(
                    b"remove\n", language=language)
                self.assertEqual(status, 0, errors)
                self.assert_says((language, "done"), output, errors)
                self.assertEqual(self.records(), set())

    def test_an_incomplete_removal_says_none_of_them(self):
        unlink = self.root / "unlink"
        unlink.write_text(
            "#!/bin/sh\n"
            '[ "$TRIAL_TEST_CASE:${1##*/}" != record-error:release ] ||'
            " exit 42\n"
            f'exec {shutil.which("unlink")} "$1"\n')
        unlink.chmod(0o755)
        for scenario, expected, left in (
            ("retained", 69, {"workspace", "release"}),
            ("down-error", 69, {"workspace", "release"}),
            ("record-error", 42, {"release"}),
        ):
            with self.subTest(scenario=scenario):
                self.keep_records()
                status, output, errors = self.answer(b"remove\n", scenario)
                self.assertEqual(status, expected, errors)
                self.assert_says(None, output, errors)
                self.assertEqual(self.records(), left)


class CatalogTests(unittest.TestCase):
    def test_every_key_used_exists_in_english(self):
        english = catalog("en")
        used = called_keys(r"\bmsgf? ([a-z0-9_]+)")
        self.assertTrue(used)
        self.assertEqual(used - english.keys(), set())

    def test_formats_are_the_listed_keys(self):
        self.assertEqual(called_keys(r"\bmsgf ([a-z0-9_]+)"), FORMAT_KEYS)

    def test_the_pages_fit_60_columns(self):
        for language in ("en", "ja"):
            values = catalog(language)
            for key in ("intro_heading", "intro", "folder_heading",
                        "folder_page", "open_link", "windows_unreachable",
                        "windows_unreachable_link"):
                for line in values[key].split("\n"):
                    # A mark belongs to one line, for the sake of sed.
                    self.assertEqual(line.count("{{"), line.count("}}"), key)
                    line = line.replace("{{", "").replace("}}", "")
                    self.assertNotRegex(
                        line, r"[^\x20-\x7e\u3000-\u303f\u3041-\u30ff"
                        r"\u4e00-\u9fff]")
                    width = len(line) + sum(char > "~" for char in line)
                    self.assertLessEqual(width, 60, (key, line))

    def test_japanese_covers_english(self):
        self.assertEqual(catalog("en").keys() - catalog("ja").keys(), set())

    def test_values(self):
        for language in ("en", "ja"):
            for key, value in catalog(language).items():
                with self.subTest(language=language, key=key):
                    self.assertTrue(value)
                    self.assertNotIn("\\", value)
                    if key in FORMAT_KEYS:
                        # Consume %s and %% from the left; any other % is
                        # a printf error that stops the launcher.
                        tokens = re.findall(r"%%|%s|%", value)
                        self.assertNotIn("%", tokens)
                        english = re.findall(r"%%|%s|%", catalog("en")[key])
                        self.assertEqual(tokens.count("%s"),
                                         english.count("%s"))


if __name__ == "__main__":
    if Path(sys.argv[0]).name == "docker":
        raise SystemExit(fake_docker())
    unittest.main()
