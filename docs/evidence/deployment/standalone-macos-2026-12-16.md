---
title: Apple silicon trial environment on 2026-12-16
description: >-
  Measure non-root sharing and offline arm64 CLI behavior on Docker
  Desktop and compare with an earlier OrbStack run.
status: recorded
last_updated: 2026-12-16
related: [deployment]
---

# Apple silicon trial environment on 2026-12-16

[Issue #1627](https://github.com/sakuraiyuta/kaoiro/issues/1627)
informs the [standalone design](https://github.com/sakuraiyuta/kaoiro/issues/1628).
Docker Desktop is the first Mac target. The two runtimes have different
Unix sockets and were measured separately.

## Initial runtime identification

| Probe | Observed |
| --- | --- |
| `sw_vers -productVersion` and `uname -m` | macOS 26.5.2, arm64 |
| Application bundle version | OrbStack 2.2.5 |
| Docker API `GET /info` | OrbStack, Linux, aarch64, Engine 29.8.2 |
| Docker API `GET /version` | API 1.56, linux/arm64 |

The probes used the active local Unix socket. No application was
installed or reconfigured. A private directory created with a 077
umask had mode 0700. Writing and reading a unique file there succeeded.
Its mode was 0600, and it was removed. This checks the host filesystem
only.

## Linux rehearsal of the shared-folder payload

Reference checkout `091768b0dc10f3ea3d481c448850d7a8ffcc5bd0`.
The check ran as a non-root user in an isolated Linux x86_64 container
on kernel 6.8.0-147-generic. No engine sign-in or model call was used.

1. In a fresh working directory write `kaoiro-1627-read` to `input`.
2. Require a nonzero user ID, the expected contents and no existing
   `output`. With a 077 umask and no clobbering, write
   `kaoiro-1627-write` to `output`. Read it back and check ownership.
3. Both files had mode 0600 and the same non-root owner and group.
   Remove the output, replace the input with `wrong` and run again.
   The check stopped at the input comparison with exit 19 and created
   no output.

This exercises the payload only. The Linux launcher supplies a writable
working directory. It does not exercise macOS file sharing.

## OrbStack reference measurements

The operator retained Docker Desktop as the first Mac target on
2026-12-16. These observations do not satisfy its acceptance checks.

Use a local Linux arm64 `node:20-alpine` image (Node 20.19.3, musl).
The image ID was
`sha256:2c8eb1b9b539788194b7b842c0a49f889576a48e4b7097bc4cdb6fb4abbb4773`.
Run as the host's non-root UID and GID with a read-only root filesystem,
no network, no image pulls and automatic removal on exit. The kernel
reported `7.2.12-orbstack-00394-gbecdd6130068` and `aarch64`.

### Shared folder

Bind only a fresh private directory to `/work`. Drop all capabilities
and set no-new-privileges. Repeat the Linux payload with the input
created on the Mac. The container read it and the Mac read the output.
Both files had mode 0600 and matched the caller's UID and GID on
both sides. The same payload with the mount read-only failed to create
the output (read-only filesystem, exit 1). With a writable mount and
the wrong input it exited 19. Neither refusal left an output file.
The first probe expected exit 2 for the read-only case. The repeat
checked the filesystem error and the missing output instead.

### Pinned command-line tools

Verify the Linux arm64 Codex 0.177.4 and Claude Agent SDK 0.3.347
musl packages against the lockfile at the reference checkout above.
Mount the executables read-only, preserving the Codex package layout
for `bin/codex` and `codex-resources/bwrap`. Use private tmpfs mounts
for temporary files, the home directory and the test workspace.
The version commands reported Codex 0.177.4 and Claude Code 2.1.347.
The Codex executable SHA-256 was
`8258eb0e4ebc1e36afd199f9f043b3b7c81fd3bbd164f497838d5a3c0566c8a5`.

An initial attempt with only the Codex executable lacked bubblewrap.
After restoring the bundled helper and using a home outside `/tmp`,
its version check succeeded. From a fresh workspace, first verify direct
shell writes there and in a writable sibling directory. Then run
`codex sandbox -c 'sandbox_mode="workspace-write"' --` with a shell
that prints an entry marker and attempts both writes.

| Container settings | Direct writes | Sandbox result |
| --- | --- | --- |
| Default security profiles | Both succeeded | Namespace creation refused |
| Also drop all capabilities and set no-new-privileges | Both succeeded | Same refusal |

In both runs seccomp mode was 2 and the effective capability mask was
zero. The bundled helper reported a namespace permission error (exit 1)
before the shell printed its entry marker. Neither file appeared.
This measures a startup failure. It cannot establish write isolation
or identify the exact policy responsible. No confinement was relaxed.

All test containers and staged files were removed. No engine credentials,
model calls, existing container changes or application installs were used.

## Docker Desktop on Apple silicon

The Mac ran macOS 26.5.2 arm64 with Docker Desktop 4.103.0 (249122).
The default socket still belonged to OrbStack. Each run selected the
Desktop Unix socket explicitly and checked the server's operating
system and architecture before use. The Docker client and Engine both
reported 29.10.2, API 1.57. The Linux VM reported
`7.0.14-linuxkit`, aarch64.

Use `node:24.22.2-bookworm-slim` for linux/arm64, image digest
`sha256:01d566e8d94d8c619591d78652babfccd3c6992a3dffa9ed5ab39e11cf6c70e9`.
Node reported v24.22.2. Run as the host's non-root UID and GID with
a read-only root, one CPU and no network. Bind only test material from
a private directory. The CLI tests used a read-only bind and fresh
temporary filesystems for the workspace and home. The container
received no engine credentials, host settings or Docker socket.
No host or Docker security setting was changed.

### Shared directory

Repeat the Linux payload above with the same restrictions as the
OrbStack sharing test. The input and output were both 0600 with the
expected UID and GID on each side. The Mac read the exact output.
Mounting the directory read-only produced a read-only filesystem error
(exit 2). With a writable mount and wrong input it exited 19.
Neither negative control left an output.

### Codex

Verify both arm64 packages against the lockfile at
`f2b1764089f3e96485fd16ee67235d61b3e14428`.
Codex reported 0.177.4 with the same executable digest as above and
its own bubblewrap helper. Claude Code reported 2.1.347 from the
glibc SDK 0.3.347 package, executable SHA-256
`de4bc35db98b4fe09ebfb22ef405aa2f713b6fb51789540b82af90d765c34874`.

Repeat the Codex workspace-write check above. Both the default
security profiles and the additional drop-all/no-new-privileges
case allowed direct writes to both directories. Both sandbox runs
failed with a namespace permission error before shell entry (exit 1).
Neither wrote the test files. Seccomp mode was 2 and effective
capabilities were zero. The no-new-privileges bit was 0 and 1
respectively. Running the payload directly as a negative control
reached the shell and triggered the outside-write check (exit 42).

### Claude Code CLI

With `sandbox.enabled` and `sandbox.failIfUnavailable` true, the base
image lacked bubblewrap and socat. The CLI refused startup (exit 1).
Supply Debian bookworm arm64 bubblewrap 0.8.0-2+deb12u1, socat
1.7.4.4-2, ripgrep 13.0.0-4+b2 and required libraries on the read-only
test mount. Verify package hashes against the signed Debian index.
Running helpers from the temporary filesystem failed with permission
denied. The read-only bind supported execution. The noninteractive
`/sandbox` command then returned 0 but reported itself unavailable.

Use the unmodified CLI in print mode with a local loopback Messages
fixture in the same offline container. The fixture returned one Bash
tool request, observed its result and ended the turn. No external model
was contacted. A compound command required interactive approval, so
the measured runs allowed the exact invocation of one fixed shell
script. It emitted a start marker, then wrote inside the workspace and
to a writable sibling. Direct writes succeeded in each fresh container.

| CLI sandbox | Weaker nested mode | Tool result | Marker | Writes |
| --- | --- | --- | --- | --- |
| Required | Off | Namespace creation refused, exit 1 | Absent | Neither |
| Required | On | Namespace creation refused, exit 1 | Absent | Neither |
| Off, control | Off | Success | Present | Both |

The CLI exited 0 in all three cases. The tool result and the files
distinguished the failures. Neither engine reached an isolated write.
This cannot identify which policy blocked namespace creation or show
what isolation the weaker mode would retain. The CLI probe does not
establish the behavior of the kaoiro wrapper.

### Image-only Linux arm64 runner

For [issue #1629](https://github.com/sakuraiyuta/kaoiro/issues/1629), build
`f2b1764089f3e96485fd16ee67235d61b3e14428` with a frozen pnpm 10.20.0
install on Linux x64 and `scripts/build-runner-tarball.sh --image-linux-arm64`.
The private archive used on the Mac had SHA-256
`118029a4619fb901eab0c336bbe3ebba3139110fae30b312577b471c9f196846`
on both ends of the transfer. The tests below ran in the same offline
Docker Desktop image with glibc 2.36. Use a second, writable test bind
for extraction and the temporary install root. No release was published.

- Extract the archive. The bundled verifier accepted the tree with
  `--require-manifest --hash`. The generated Codex record named
  `vendor/aarch64-unknown-linux-musl/bin/codex` and matched the arm64
  executable above.
- Run `kaoiro-runner-engines.sh install --install-dir <empty-root>`
  with a test configuration. Set `KAOIRO_NODE` to a Node launcher
  preloading a fetch fixture. Only the two exact pinned npm package URLs
  returned local archives. Integrity checks, extraction and executable
  checks ran in the shipped code. Online acquisition was not tested.
- In a separate copy with only Codex enabled, pair the correct package
  with the 0.177.4 Linux x64 identity (executable SHA-256
  `3a06dba71debee8e224a2456767df20081b94478eae5341af05a8ba5f132885f`).
  The command exited 1 with `Codex native identity mismatch` and left
  the store empty. With the original records and another empty store,
  both engines installed. Both binary digests matched and both printed
  the versions recorded above.
- Omit each of the glibc and musl sharp 0.35.2 addons and their
  respective libvips-cpp.so.8.18.3 libraries separately. Also remove
  the matching manifest entry. Each of the four repacked trees failed
  installation (70) before activation, leaving the releases directory
  empty. Launching each unpacked tree with a valid configuration failed
  verification (78). Both paths identified the expected native entry.
  After restoration the original passed strict verification again.
- Install the original archive and switch to it in the temporary root
  using `--allow-dirty` for this development build. The current link
  and the launcher's `--version --json` identified the expected revision.
  The launch shim logged one connection attempt line with that revision
  against a closed loopback port before the five-second timeout (124).
  This checks startup only. In a new offline container with the same
  test bind, strict verification and cached engine installation passed
  without the fetch fixture. Both executable hashes and versions matched.

### Image conversion in the shipped bundle

Use a temporary Node load hook to append `init_upload2()` and export
`renderAttachmentBlock` and its sharp binding from the in-memory
`dist/kaoiro.mjs` module on the `--version` path. The bundle on disk
passed strict verification afterward. No helper was rebuilt. This
exercises the attachment renderer directly, outside a conversation.

| Opaque RGB PNG | Input bytes | Decoded output | Output bytes |
| --- | ---: | --- | ---: |
| 8000 by 2 | 318 | Byte-identical PNG | 318 |
| 8001 by 2 | 320 | JPEG, 8000 by 2 | 1019 |

The declared MIME types matched the decoded outputs. Invalid bytes
labeled as PNG were rejected with `unfittable_image`.

The temporary binds and redirected client log were removed. The five
private working directories were empty with mode 0700. Docker Desktop
reported zero images and containers after removing the test image.

### Production wrappers with local responses

Build the Linux arm64 runner with `scripts/build-runner-tarball.sh`
and `--image-linux-arm64` at
`f9afaa455c42a9bbc8ba04c6afb0fd16c20def92`. The archive SHA-256 was
`084c2bab6cf16a0aedfe126bb4f37c690203917793be260ccbe7da4020b74811`.
The bundled verifier accepted the extracted tree with
`--require-manifest --hash`.

Run a non-root container on Docker Desktop with default confinement,
no external network, a read-only root and a read-only bind for the
bundle, fixtures and pinned binaries. Use Node 24.22.2 on Linux
7.0.14-linuxkit aarch64. Seccomp was in filter mode and the effective
capability mask was zero. Reading the current security label failed
with an invalid argument. The failing policy was not identified.

For each engine, start `node dist/kaoiro.mjs wrapper <engine> run <config>`
with an explicit engine executable, fresh settings and a temporary home.
Use the Phoenix loopback fixture, send the persona prompt and, for Codex,
an empty permission sync. The local provider requested one shell command,
then returned fixed final text after receiving the tool output.

The script printed a start marker and wrote one file in the workspace
and one in a sibling directory. Both paths were in container memory.
A direct run as the same user wrote both. Remove the files and check
their absence before each wrapper run.

| Engine and settings | Start marker | Workspace | Sibling |
| --- | --- | --- | --- |
| Codex 0.177.4, workspace-write, network off | No | Absent | Absent |
| Claude Code 2.1.347, default, command allowed | Yes | Present | Present |

Codex reported permission status `applied`. Its tool result mentioned
a namespace and the script never started. The final result still had
`is_error: false`. Claude Code omitted that field. Both final texts
matched. Only the exact command was pre-approved for Claude Code.
This run used no additional CLI sandbox, unlike
the earlier explicit sandbox tests. Writing the sibling shows the scope
of the allowed command inside the container. It says nothing about
access to arbitrary Mac files.

The working directories were empty after cleanup. Docker Desktop
reported zero images and containers. No real credentials or paid
requests were involved.

### Codex with a narrower container policy

[Operator decision](https://github.com/sakuraiyuta/kaoiro/issues/1628#issuecomment-7767316565)
on 2026-12-16 allowed offline comparisons. Use the same commit, tool,
direct write controls, pinned CLI and Desktop environment as above.
The rebuilt archive SHA-256 was
`7aeb1399f950f9da6b876f622737d9461321222472c616b151a2e5a475d3ddaa`.
Strict verification returned the expected commit. Each row ran in a
fresh non-root container with no external network. The test script
and its two output paths were in disposable memory. The only host
bind was read-only. No host or Desktop settings changed.

Engine 29.10.2 reported revision `d47b472`. Its
[dependency list](https://github.com/moby/moby/blob/d47b4722349508a1cdad9fe684a649feedec33de/vendor/modules.txt)
pins the [Moby profile](https://github.com/moby/profiles/blob/seccomp/v0.3.0/seccomp/default.json)
at seccomp/v0.3.0. Its JSON SHA-256 was
`6416b47770785a41ac59073cdc77d9fe98517df2799dc83ef207e622de3053f6`.
The built-in and published defaults gave the same result in this test.

| Container policy | Codex | Started | Workspace | Sibling |
| --- | --- | --- | --- | --- |
| Built-in default | Workspace write | No | Absent | Absent |
| Published default | Workspace write | No | Absent | Absent |
| Seven Linux survey exceptions | Workspace write | Yes | Written | Refused |
| Six, without `setns` | Workspace write | Yes | Written | Refused |
| Five, also without `clone3` | Workspace write | Yes | Written | Refused |
| Built-in default | No inner sandbox | Yes | Written | Written |

The five-call profile retained every original rule, including the
`clone3` error, and added one allowance for `clone`, `unshare`, `mount`,
`umount2` and `pivot_root`. Its SHA-256 was
`5349b39e7c0733daaa9634b22edcce8bab65a87c884b869ada252ddd0a85c493`.
Remove each of those five allowances separately. In all five controls
the start marker and both files were absent and the success assertion
failed. In every run the wrapper reported applied settings and the
expected final text, including when the shell never started.

These tests show which removals stopped this script on this build.
They do not establish the narrowest possible argument filters, behavior
on other kernels, or whether an unrelated denial still holds at runtime.
The test exercised no real accounts, paid calls or other engines.
The trial has no approved policy exception. Cleanup left the five
private directories empty and Desktop reported zero images and containers.

## Remaining checks

Authenticated turns, sign-in after recreation, agent exchange and
interaction with a downloaded launcher remain unmeasured here.
