---
title: Trial stack on Linux and Apple silicon
description: Recreate the two services and check registration, state and access.
status: recorded
last_updated: 2026-12-17
related: [deployment]
---

# Trial stack on Linux and Apple silicon

Measured 2026-12-17. Use the [stack contract](../../reference/deployment/standalone-trial.md)
and [Compose file](../../../standalone/compose.yaml) at
`ef735589a75c2dca9a39dfa33cfb96a652a49a2b`. The file's SHA-256 was
`f0eafc9b6e93425824f5e74d88ef18e7598b54a19ed1347aac1e27779b067423`.

## Build

Use separate checkouts for the stack and for the tagged runner bundle.
Build the server with the trial HTTP setting, then the derived image.

```sh
docker build -f server/Dockerfile --build-arg KAOIRO_PLAIN_HTTP=true \
  -t trial:base .
docker build --build-arg BASE=trial:base -t trial:server standalone/server
```

Follow the [runner build](../../../standalone/runner/README.md) with
`v2026.12.16.2` (`ef7c9b6aa1c4ed87d8d2911b414c04311ce78eb9`).
The deploy trees matched. The Linux probe checked the exact tag commit
before building and used the normal switch check. It omitted the README's
`--require-tagged` build flag. Build natively for each architecture.
Use a fresh project, empty named volumes, a temporary workspace and a
non-root uid. Do not supply account credentials.

- Apple silicon, macOS 26.5.2, Docker Desktop 4.103.0, Engine 29.10.2,
  Compose 5.8.1. The server base used the same Dockerfile and release
  inputs at `4a44ff55`. The only subsequent regular server change was
  a Compose comment. The derived image used the final server entry point.
- Linux x64, Engine 29.4.2, Compose 5.1.3. The
  [disposable measurement](https://github.com/sakuraiyuta/kaoiro/actions/runs/49877718820/job/153704684991)
  used the same standalone tree. The
  [measurement script](https://github.com/sakuraiyuta/kaoiro/blob/3c31f54d3d7be6cff39941ffc79c56ea0a45b90f/.github/workflows/ci.yml#L133)
  is separate from the release and regression checks.

## Checks and results

1. Empty each required variable in turn. Compose failed before creating
   containers. With both regular deployment address overrides set to the
   IPv4 wildcard, the trial still published only `127.0.0.1:4000`.
   Start the server and wait for `GET /api/health`. Pipe the private
   pairing record into a one-off runner. Sending a different token for
   that host then exited 78. Start both services and match the runner's
   registration acknowledgment to the host ID.
2. Read both TCP tables in each container. Excluding Docker's internal
   DNS address, the only listening port was 4000 on the server. From the
   runner, HTTP worked and TCP 4369 refused the connection. Check the host
   listener with `lsof` or `ss`. Each showed one listener on 127.0.0.1. Loopback worked. Local connection
   attempts to non-loopback addresses failed (Linux 2 IPv4 and 4 IPv6, Mac 3 IPv4 and 15 IPv6). This did not
   exercise a second physical host.
3. Check the actual mounts and users. Neither container ran as root or
   mounted the Docker socket. The runner saw the marker inside the
   workspace and could write a host-owned file. The adjacent marker was
   absent. Only the server mounted its state volume.
4. Send an invalid token and the runner token to `POST /session/new`.
   Both returned 401. An admin login returned 204. Exchange the cookie
   for a ticket and try the same ticket from both loopback origins, a
   different port and a foreign origin. The first two upgraded to
   WebSockets. Both negative cases and a client without credentials got
   403. Runner and wrapper joins with missing or invalid tokens returned
   `unauthorized`.
5. Compare SHA-256 digests of lowercase hex strings in readable regular
   files, process environments and mount information inside the runner.
   On each system there were two runner token matches. No admin token or signing key matched
   in that scan. Check both services' logs for all three exact values.
   Registration and login lines were present, the values were absent.
   This checks the generated values in this run. It does not establish
   isolation between agents sharing a uid.
6. Stop the runner under its init process. It exited zero. Recreate both
   containers, then repeat after removing just the engine cache. Both
   times the server identity was byte-identical, the runner registered
   and a marker in the runner state volume survived. With fresh server
   storage all four identity fields changed and the old runner was
   refused.

## Controls and limits

The Linux image exports contained the expected entry points. The inventory
did not find the checked CLI names, credential filenames or the generated
identity. The [runner probe](https://github.com/sakuraiyuta/kaoiro/actions/runs/49874726126/job/153694132653)
found both executables in the populated cache. This file list alone cannot
rule out arbitrary embedded values.

The [engine acquisition check](https://github.com/sakuraiyuta/kaoiro/issues/1671#issuecomment-7782014873)
also ran on both architectures. A blocked initial download left an empty
cache. The retry installed the CLIs and reuse worked offline. Hiding
the certificate directory prevented Codex device login instructions.
With system trust they appeared. On arm64 a restrictive build umask
initially made the root-owned code unreadable. The corrected image ran
the same archive as the workspace owner.

On Apple silicon, issue a single-use code via the
[private command](../../reference/security/authentication-authorization.md#standalone-dashboard-entry).
The redirect stripped the query and set `no-store`. The session ticket
request returned 200 and the dashboard socket connected. Reusing the URL
without cookies yielded 401 on the ticket request. The server log contained
the startup marker and no copy of the code.

These tests used generated trial identities and placeholder state.
They did not exercise a browser history, a provider account on the named
volume, a successful wrapper join on this stack, a live agent restart
or a working Codex sandbox. See
[authentication follow-up](https://github.com/sakuraiyuta/kaoiro/issues/1633)
and [release acceptance](https://github.com/sakuraiyuta/kaoiro/issues/1637).
