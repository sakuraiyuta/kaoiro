---
title: Publish a standalone trial
status: implemented
last_updated: 2026-12-17
---

# Publish a standalone trial

The trial has a separate publisher and release from the regular runner. First
land the launcher and notices work, publish a regular release containing both,
then dispatch `publish-trial.yml` on `develop` with that regular release tag.
The workflow builds native amd64 and arm64 candidates and retains the registry
and launcher archive for 30 days. Use the same run and its exact archive and
image digests for the acceptance in [issue #1637](https://github.com/sakuraiyuta/kaoiro/issues/1637).
Do not rebuild between acceptance and publication.

The image scan stops on any unregistered finding. Its only exceptions are
public Phoenix 1.8.18 authentication templates, each matched by image path
and file hash in `standalone/trial-scan-allow.sha256`. A changed registered file stops the run;
review its source and the finding before changing an exception.

The local-registry launcher copy differs only in its two image references. On
a host with a containerd image store, pull the local images and tag them under
the digest references embedded in the distribution launcher; use the copy for
version-change pulls. On another image store use the copy throughout. Confirm
the actual store and the copy before acceptance. Docker Desktop on macOS must
be checked as part of that acceptance.

Before publication, re-read the engine vendors' sign-in terms and record the
result. Include the unresolved redistribution terms for the bundled Claude
Agent SDK JavaScript in the approval request. Obtain the operator's separate
approval, including the possibility that the first registry push is immediately
public. The operator pushes an annotated `trial-vYYYY.MM.DD.N` tag at the
accepted revision before approving the waiting `trial-publication` job. The
environment is a waiting place, not a registry permission boundary.

The publish job checks its protection and the tag, creates a draft and verifies
its two assets, copies the accepted image digests, tests anonymous pulls and
server health, then publishes the draft without changing the latest release.
It does not create a `latest` image tag. A public image may already be visible
if a later step fails: the draft is a completion marker, not an atomic
registry transaction. A `contents: write` actor can replace both an asset and
its checksum, and other workflows with package write access are outside the
environment's protection.

If a draft exists, stop: do not reuse or delete it automatically. The operator
inspects it and decides whether to delete the draft before rerunning. If an
anonymous pull fails, leave the draft, inspect the package visibility, and
obtain the operator's decision before changing it. A version tag whose readable
digest differs from the candidate stops publication; an unreadable digest does
not establish that the tag is absent. If the artifacts expire or a rebuild
changes a digest, repeat acceptance and approval for a new version. Environment
approval, the run and artifact retention have separate time limits; a run
waiting near the retention limit is not guaranteed to retain its artifacts.
