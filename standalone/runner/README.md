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
  download failure.
- `run` (default) requires a writable workspace mount and configuration,
  installs missing engines and starts the existing runner launch script.

`provision` records the requested selection. Both `engines` and `run` exclude
Codex and explain why. Its command sandbox could not start under Docker's
default restrictions. Include `claude-code` to run the trial.
See [engine selection](../../docs/reference/deployment/standalone-trial.md#engine-selection).

This is the provisional provisioning interface for the trial stack.
It does not sign in to a provider or configure a sandbox.
