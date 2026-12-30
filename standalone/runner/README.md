# Standalone runner image

Build from the repository root. Use a clean, tagged checkout and an empty
output directory. The deploy tools come from that same checkout, separately
from the archive they verify. Build on the target architecture.

```sh
out=$(mktemp -d)
scripts/build-runner-tarball.sh --require-tagged --target linux-x64 --out "$out"
docker build --build-context deploy=runner/deploy \
  --build-context bundle="$out" -t kaoiro-trial-runner:local standalone/runner
```

For Linux arm64 replace `--target linux-x64` with `--image-linux-arm64`.
The install and switch commands verify the bundle during the image build.
Engine binaries are downloaded at runtime.

Use the [trial trust boundary](../../docs/adr/0085-standalone-trial.md).
Run with the workspace owner's non-root uid and gid. Use separate fresh
volumes for `/state` and `/opt/kaoiro/engines`. For `run`, mount the shared
folder read-write at `/workspace`. Keep the server volume out of this container.
Never share the state and cache volumes with another installation.

Use the [one-off setup service](../../docs/reference/deployment/standalone-trial.md#startup-order)
for provisioning and download retries while the runner is stopped.
It uses this image with just the two private volumes. Docker does not
collect its output, but the caller still receives it.

- `provision [claude-code] [codex]` takes exactly two LF-terminated lines
  from the server's private output, a host ID and a runner token. Use a
  pipe without a TTY. Never log either stream. The default is Claude Code.
  Setup creates missing files under `/state/home` and preserves existing
  settings. A conflicting identity requires recovery of the matching set.
- `engines` installs the available engines you selected. Retry after a
  download failure. It takes the trial lock first and keeps it to the end.
  It also fetches each selected Grok, Muse or Antigravity build that has no
  directory in the engine cache, which is what a version change leaves. Only
  when it finds one, it first runs the same check as a start and stops with
  that check's message if setup would refuse the record, before the
  installation or any fetch. Before the installation it names, in the user's
  language (`KAOIRO_LANG`), every selected engine that is not in the engine
  cache, Claude Code and Codex included. After it, it fetches the missing
  ones of the three as `acquire` does. A directory of the three that is
  there, whatever it holds, is never touched, checked or fetched over.
- `acquire` runs the same installation, then fetches and verifies each
  selected Grok, Muse or Antigravity build with the acquisition entry point,
  one at a time. The first failure stops it with exit code 1 and names the
  engine: fix the cause and retry, or deselect it. The wizard downloads with
  this command. Only it, never `engines`, `cli` or `run`, checks a build
  that is already placed. `cli` and `run` fetch none of the three engines.
- `wizard` guides consent, engine selection, download and sign-in on the
  terminal. Only this command records setup completion, with one line for each
  accepted engine and one for each answer that a start needs. `KAOIRO_LANG=ja`
  shows its text in Japanese, and `KAOIRO_COLOR=1` adds color.
  `KAOIRO_STEPS_DONE=1` says that the launcher numbered its folder question
  already; any other value is 0. Each step starts with its number, such as
  `(2/10)`, from [`steps.mjs`](steps.mjs). The questions are in
  [`ask.mjs`](ask.mjs), the look is in [`screen.mjs`](screen.mjs) and the
  pages are in `messages/`
  ([setup wizard](../../docs/reference/deployment/standalone-trial.md#setup-wizard)).
  For Codex, Grok and Muse Code it takes a sign-in or an API key and
  [keeps one of them](../../docs/reference/deployment/standalone-trial.md#one-method-of-codex-grok-and-muse-code).
- `antigravity-key` replaces or removes the saved Gemini API key for
  Antigravity, asking for y and Enter before saving. It changes only the key
  file and, when the key is configured, the two key fields and the key-mode
  line of the completion record. The cases, the exit codes and when setup is
  needed again are in
  [Gemini API key](../../docs/reference/deployment/standalone-trial.md#gemini-api-key-for-antigravity).
- `check` reports through its exit code whether setup is complete. It
  writes nothing.
- `cli claude-code [arguments]` and `cli codex [arguments]` fetch the
  selected CLIs and run the named one in a temporary directory with the
  persistent trial home. `cli grok`, `cli muse` and `cli antigravity` run the
  build that `acquire` placed, as described below. For example, pass
  `auth logout` to Claude Code, or `logout` to Codex or Antigravity, to sign out. Never put
  credentials in the arguments. Use only the one-off setup service. The CLI controls its own output and files.
- `wizard`, `antigravity-key` and `run` first take the lock
  `/state/home/trial.lock` without waiting. If another holds it, they exit
  with code 75 and change nothing. The wizard passes it to its state steps;
  the runner's engine processes do not hold it and can run for a moment
  after the runner's main process ends ([trial lock](../../docs/reference/deployment/standalone-trial.md#setup-wizard)).
- `run` (default) requires a writable workspace mount and configuration,
  installs missing engines, checks the selection and starts the existing
  runner launch script only after completed setup. It then sets
  `KAOIRO_STANDALONE=true`, which fixes how Codex, Antigravity and Grok run.
  With Muse, the setup record must trust the exact shared folder path and hold
  one answer about Muse's automatic judge and one about its Contributor mode, or
  nothing starts. `run` then sets `KAOIRO_MUSE_TRUST_WORKSPACE=on`,
  `MUSE_CONTRIBUTOR_MODE` to `0` or `1`, and `MUSE_DISABLE_APPROVAL_JUDGE=1` only
  when the user turned the judge off. With Grok's API key it needs a usable key
  file and passes its path in `KAOIRO_GROK_API_KEY_FILE` ([engine selection](../../docs/reference/deployment/standalone-trial.md#engine-selection)).
  Every command first sets the first to `off` and removes an inherited value of
  the others.

[`engines.mjs`](engines.mjs) lists which engines this version offers. The
wizard and the runtime filter both use it. Select at least one of them to run
the trial. See [engine selection](../../docs/reference/deployment/standalone-trial.md#engine-selection).

See the [setup wizard](../../docs/reference/deployment/standalone-trial.md#setup-wizard)
for its exit codes and recovery. The scripts here ship with the image, not
with the runner bundle.

The standalone image includes a separate acquisition entry point for pinned
Grok, Muse and Antigravity builds. Only `acquire` calls it. It verifies the
published checksum, release digest or manifest against the pins,
checks the pinned size and hash when acquiring and placing files, and
checks the saved original and placed file again when acquisition is rerun.
A mismatch refuses reuse and preserves the existing files. The one exception
is Antigravity: differences of the form that its own update was seen to make
are accepted, whatever caused them, as described below.

To start one of these engines, the runner and `cli` look for exactly one
`engines/<engine>-*-linux-<arch>` directory, where `<arch>` is Node's
`process.arch` (`x64` or `arm64`), the name acquisition gives it. They start
`payload/bin/<engine>` in it: Grok and Muse through `engine_executable`, and
Antigravity through `antigravity_cli_path`, which the runner sets in the
trial in place of any configured path. The runner's Grok and Muse model list
and session probes use the same file. No directory, or several, fails with a message,
and nothing is looked up on `PATH`. Starting never checks the size, hash or
mode, so a file replaced after placement still starts. Rerunning `acquire`
on it fails without deleting or running anything. For Antigravity it succeeds
if the difference has the form that its own update was seen to make, even if
something else replaced the file. Outside the trial the runner keeps its
regular lookup.

Each metadata request has 30 seconds and each binary download 30 minutes,
from connecting to the end of the body, including redirects. The binary limit
needs about 2.2 Mbit/s for the largest pinned build. A binary body may not
exceed the pinned size, the checksum 4 KiB, and the manifest or release JSON
2 MiB. A body is rejected before an excess chunk is written. A failed or
interrupted download removes only its own staging directory and keeps the
existing cache. A staging directory left by a killed run is not removed,
because it may still be in use; a retry uses a new one. To reclaim it,
replace the engine cache as described under
[damaged engine cache](../../docs/reference/deployment/standalone-trial.md#damaged-engine-cache).

A rerun distinguishes "Saved original is missing", "Saved original differs
from pin" and "Placed files differ from verified original". None of them
says whether an update of Grok or Muse or a modification caused it. For
Antigravity, the last one means a difference that its own update was not seen
to make, or an update still in progress. For these, deselect
the engine or replace the engine cache. An interruption between creating the
version directory and moving the files in leaves an empty version directory,
reported as "Engine directory is empty". Stop setup and the runner, check that
the reported path is an empty directory and not a link, remove only that
directory and retry. Acquisition never deletes it.

Antigravity's archive is extracted with GNU tar, as shipped in the image,
under umask 022 without keeping the archive's owner, so callers with
different umasks get the same modes.

Grok may update itself after placement. Its wrapper passes `--no-auto-update`,
but the flag's effect could not be determined in the unauthenticated tests.
Muse may also update itself after placement. The wrapper does not add an
update-suppression setting to the session process environment; the usage probe
passes `MUSE_NO_AUTO_UPDATE=1`. That launcher setting does not establish the
direct binary's behavior. Muse's own update behavior has not been measured.

For all three engines, the pin describes files checked at acquisition and
reacquisition, not files used throughout a session. Starting does not
reacquire or check a build that is placed, so an update never blocks startup.
The one thing a start fetches is a build with no directory (`engines`).
Repeating setup after an update of Grok or Muse can fail reacquisition; then
deselect the engine or replace the engine cache.

Antigravity updates itself after placement
([issue #1836](https://github.com/sakuraiyuta/kaoiro/issues/1836)). On
2026-12-22, on Linux x64, one call of `antigravity models` replaced 1.5.32 with
1.6.1 within about 20 seconds. The wrapper does not add
`AGY_CLI_DISABLE_AUTO_UPDATE` to the child environment. With that variable set
to `true`, no replacement was seen in 60 seconds. Only `payload/bin` changed,
and every entry was a regular file with one link:

| Name | What it is | Modes seen (umask 022, 077) |
| --- | --- | --- |
| `antigravity` | The new program | 0755, 0700 |
| `antigravity.<digits>.old` | The earlier program, renamed | 0755, 0700 |
| `.new.tar.gz` | A download, in progress or stopped | 0644, 0600 |
| `.new` | The unpacked program, in progress or stopped | 0755, 0700 |

A rerun of `acquire` that finds Antigravity already placed accepts exactly
these differences. The saved original must still match the pin, `bin` must be a
directory with mode 0755, and every other file of the archive must be
unchanged. `bin`, the program and the entries above must belong to the user
that runs `acquire`. The files stay as they are. If the program's content
changed, `acquire` says so in the language of setup; it cannot tell an update
from another replacement of the same form. A rerun during an update can still
fail; retry when the update has ended. A new download, and one that another
acquisition placed first, must match exactly.

The check does not look at the directories above `bin`. It assumes that only
the trial's user and root in its containers can write the engine cache and
whatever those directories lead to.
