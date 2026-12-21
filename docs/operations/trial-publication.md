---
title: Publish a standalone trial
description: Build, accept and publish the standalone trial candidate.
status: implemented
last_updated: 2026-12-21
---

# Publish a standalone trial

To test an engine with a real account before it lands, use a
[preview build](#preview-build-for-owner-acceptance) first.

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
server health, then publishes the draft with `make_latest=false`. The job
`decide-latest` then decides the latest release.
It does not create a `latest` image tag; after publication, inspect the package
tag list in the registry UI. The `trial-v*` tag cannot be deleted or moved
under the tag ruleset, so its version number cannot be reused. A public image
may already be visible if a later step fails: the draft is a completion marker,
not an atomic
registry transaction. A `contents: write` actor can replace both an asset and
its checksum, and other workflows with package write access are outside the
environment's protection.

After publication, download the archive and its checksum from the fixed address
(`https://github.com/<owner>/<repo>/releases/latest/download/<name>`) on a
machine that has not held these images, without signing in to GHCR, and complete
one start. The acceptance machine can resolve the GHCR digest references from
its local tags, so it does not establish that the public images can be pulled.

Every trial release after `trial-v2026.12.18.1` has the same two asset names,
`kaoiro-trial.tar.gz` and `kaoiro-trial.tar.gz.sha256`, so the fixed address
always gives the newest trial. The job `decide-latest` runs after the publish job, needs no approval
and runs one at a time. It reads the releases, picks the published trial with
the highest version number (numbers, not text; drafts and prereleases are
skipped), makes it the latest release if it is not, and checks that the fixed
address gives the bytes of its two assets. It then shows as "Latest" on the
repository's front page. If the job fails, do not guess which release is the
latest: look at `releases/latest` and run the job again, which decides from the
current state. To go back to an earlier trial, mark the faulty release as a
prerelease and run the job again; do not set the latest by hand, because the
next run would change it back. This works only if an earlier release has the
two fixed names. If the first release with them is faulty, publish a fixed
version instead. `trial-v2026.12.18.1` and earlier keep their versioned names.

If a draft exists, stop: do not reuse or delete it automatically. The operator
inspects it and decides whether to delete the draft before rerunning. If an
anonymous pull fails, leave the draft, inspect the package visibility, and
obtain the operator's decision before changing it. A version tag whose readable
digest differs from the candidate stops publication; an unreadable digest does
not establish that the tag is absent. If the artifacts expire or a rebuild
changes a digest, repeat acceptance and approval for a new version. Environment
approval, the run and artifact retention have separate time limits; a run
waiting near the retention limit is not guaranteed to retain its artifacts.

## Preview build for owner acceptance

A preview build lets the operator test an unlanded commit with their own
accounts, without publishing anything. It is a rehearsal and proves nothing
about the published images: those are built again, with another identity. The
operator therefore also checks the candidate itself. The scripts that build
and start a preview are disposable and stay out of the repository.

The tests take three seats, each a sitting of the operator at one computer:

| Seat | Computer | Build | What to check |
| --- | --- | --- | --- |
| 1 | First | Preview build | Every engine and every sign-in method, before the change lands |
| 2 | First, after seat 1 | Publication candidate, through the launcher's version change | The sign-ins are kept, and each engine answers once |
| 3 | Second | Publication candidate | Sign-in and one answer for each engine and method |

Leave an engine that fails out of the release, or fix it and repeat the seat.
Before seat 2, read the whole source difference between the preview's commit
and the candidate's, including the root dependencies and the workflows, and
record it.

### Build and start

Use a clean, untagged commit. On the build host, export its source with
`git archive`, and build the runner bundle with
`scripts/build-runner-tarball.sh --image-linux-arm64` for a Mac or
`--target linux-x64` for Linux. The rest runs on the test computer as one
script. Every check that fails stops it before the next step:

1. Before creating anything, check that port 4000 and the registry's port are
   free, that no container, volume, network or image of a trial exists, and
   that `~/.kaoiro-trial` is absent or empty. A preview uses the same names as
   a published trial, so the two cannot coexist.
2. Create a labelled registry container on `127.0.0.1` and a separate buildx
   builder. Read the registry's digest from `publish-trial.yml`.
3. Build both images from the exported source, the server with the workflow's
   build arguments. The runner's Dockerfile refuses an untagged commit, so use
   a copy whose only difference is `--allow-dirty` on the
   `kaoiro-runner-switch.sh` line.
4. Push both images, and check that the server's revision label and the
   runner's `build-info.json` name the commit.
5. Copy the launcher and replace only its three publisher fields: a version
   such as `0.0.0-preview.<commit>` and the two images by digest. Record the
   diff. Use `compose.yaml` and `kaoiro-trial-windows.cmd` unchanged.
6. Check again that no container, volume or network of a trial exists and that
   `~/.kaoiro-trial` is absent or empty. The two images from steps 3 and 4 are
   expected now. Check that the registry is the one created in step 2 and
   serves both digests. Only then start the launcher.

Record the version, both image references, the registry's address and the names
of the registry, the builder and the copied files. The registry's label must be
unique to this preview.

### Clean up

Sign out and revoke keys at the providers first. Before
`sh ./kaoiro-trial remove`, compare the current trial with the record:

1. `~/.kaoiro-trial/release` holds exactly the preview's version.
2. List the containers with the label
   `com.docker.compose.project=kaoiro-trial`, stopped ones included. The list
   must be read without an error. There is one for the service `server`, and
   its `.Config.Image` is exactly the recorded server reference. Every other
   container, `runner` included, uses exactly one of the two recorded
   references; `runner` uses the runner's. A missing `runner` is normal only if
   you know that the launcher stopped before it started the runner, for example
   because setup was stopped or the engines could not be prepared.

The version alone is not enough: another preview of the same commit has the
same one. The label `org.kaoiro.standalone` is not either, because every trial
has it. If a check fails or cannot be made, do not run `remove` and do not
delete anything of the trial by hand. Inspect the computer instead.

Check the registry, the builder and the copied files separately. Remove each
one only by its recorded name, and the registry only if it also has this
preview's own label. If one does not match, leave it.
