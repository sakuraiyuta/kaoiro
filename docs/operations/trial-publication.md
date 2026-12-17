---
title: Publish a standalone trial
description: Build, accept and publish the standalone trial candidate.
status: implemented
last_updated: 2026-12-17
---

# Publish a standalone trial

The trial has a separate publisher and release from the regular runner. First
land the launcher and notices work, publish a regular release containing both,
then dispatch `publish-trial.yml` on `develop` with that regular release tag.
The workflow builds native amd64 and arm64 candidates. The per-architecture
registry artifacts are retained for 3 days; the combined registry and launcher
archive are retained for 30 days. Use the same run and its exact archive and
image digests for the acceptance in
[issue #1637](https://github.com/sakuraiyuta/kaoiro/issues/1637).
Do not rebuild between acceptance and publication.

The image scan stops on any unregistered finding. Its only exceptions are
public Phoenix 1.8.18 authentication templates, each matched by image path
and file hash in `standalone/trial-scan-allow.sha256`. A changed registered file
stops the run; review its source and the finding before changing an exception.
The scan covers
`/opt/kaoiro`, `/app`, image configuration and history across layers. The
scanner's defaults skip `node_modules/`, lock files and SVG files.

These artifacts are downloadable by anyone signed in to GitHub because the
repository is public. The per-architecture artifacts are uploaded before the
secret and notice checks. After a run stops on either check, delete each of its
artifact IDs using
`gh api --method DELETE repos/<owner>/<repo>/actions/artifacts/<id>`.

The local-registry launcher copy differs only in its two image references.
Extract `registry.tar` from the candidate artifact into an empty `registry`
directory and serve it on `127.0.0.1:5000`. If port 5000 is in use on macOS
12 or later, disabling AirPlay Receiver may free it before starting the
registry:

```sh
mkdir -p registry
tar -C registry -xf registry.tar
image=docker.io/library/registry@sha256:
image=$image'a3d8aaa63ed8681a604f1dea0aa03f100d5895b6a58ace528858a7b332415373'
docker run -d -p 127.0.0.1:5000:5000 \
  -v "$PWD/registry:/var/lib/registry" "$image"
```

Pull each local image by the digest recorded in the candidate summary. On a
host with a containerd image store, tag each local image under its matching
GHCR repository
and **version tag**, for example `docker tag <local-reference>@<digest>
ghcr.io/<owner>/kaoiro-trial-server:<version>`. The GHCR digest reference in
the unchanged launcher then resolves locally. Use the local-registry copy for
version-change pulls; on another image store, use it throughout. Start the
downloaded `local/kaoiro-trial` copy with `sh` or make it executable first.
Confirm the actual store and the copy before acceptance. Docker Desktop on
macOS must be checked as part of that acceptance. When acceptance ends, remove
the tags added above and the local registry container.

Before publication, re-read the engine vendors' sign-in terms and record the
result. Include the unresolved redistribution terms for the bundled Claude
Agent SDK JavaScript in the approval request. Obtain the operator's separate
approval, including the possibility that the first registry push is immediately
public. The operator pushes an annotated `trial-vYYYY.MM.DD.N` tag at the
accepted revision before approving the waiting `trial-publication` job. Compare
the candidate summary's revision, image digests and archive hash to the
acceptance record before approving. Re-run only failed jobs, not every job;
rebuilding a candidate changes the reviewed digests. The environment is a
waiting place, not a registry permission boundary.

The publish job checks its protection and the tag, creates a draft and verifies
its two assets, copies the accepted image digests, tests anonymous pulls and
server health, then publishes the draft without changing the latest release.
It does not create a `latest` image tag; after publication, inspect the package
tag list in the registry UI. The `trial-v*` tag cannot be deleted or moved
under the tag ruleset, so its version number cannot be reused. A public image
may already be visible if a later step fails: the draft is a completion marker,
not an atomic
registry transaction. A `contents: write` actor can replace both an asset and
its checksum, and other workflows with package write access are outside the
environment's protection.

After publication, download the archive and its checksum from the release on a
machine that has not held these images, without signing in to GHCR, and complete
one start. The acceptance machine can resolve the GHCR digest references from
its local tags, so it does not establish that the public images can be pulled.

If a draft exists, stop: do not reuse or delete it automatically. The operator
inspects it and decides whether to delete the draft before rerunning. If an
anonymous pull fails, leave the draft, inspect the package visibility, and
obtain the operator's decision before changing it. A version tag whose readable
digest differs from the candidate stops publication; an unreadable digest does
not establish that the tag is absent. If the artifacts expire or a rebuild
changes a digest, repeat acceptance and approval for a new version. Environment
approval, the run and artifact retention have separate time limits; a run
waiting near the retention limit is not guaranteed to retain its artifacts.
