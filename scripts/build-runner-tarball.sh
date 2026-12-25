#!/usr/bin/env bash
# Build a bundled runner and wrapper tarball (ADR-0018).
#
# The deployment host needs Node. Bootstrap and update fetch enabled managed
# engine CLIs into the engine store. The archive contains the JS bundle,
# native image libraries, release metadata and deploy tools.
#
#   scripts/build-runner-tarball.sh [--target <os>-<arch> | --image-linux-arm64]
#                                   [--require-tagged] [--out <dir>]
#
#   --target  darwin-arm64 | linux-x64   (default: this host)
#   --image-linux-arm64  Build only for a Linux arm64 container image.
#                        Never selected by default or via --target.
#   --require-tagged     Require an exact landing or release tag.
#   --out     output directory (default: <repo>/dist-tarball). A RELATIVE path
#             is resolved against the repository root, not the caller's cwd,
#             because the script cds to the root first.
#
# Cross-building works because pnpm can fetch another platform's optional
# dependencies (`supportedArchitectures`), which this script injects into
# pnpm-workspace.yaml for the duration of the build and then reverts. A
# darwin host can therefore produce the linux-x64 archive.
#
# NOT SAFE TO RUN CONCURRENTLY. That injection mutates a tracked file in the
# working tree, so two builds would race on it (and on the staging dir), and a
# lost revert would leave the tree dirty. A lock dir enforces one build at a
# time — build targets sequentially.
#
# On INT or TERM the script waits for the running step to end, restores
# pnpm-workspace.yaml, removes its lock and exits 130 or 143.
#
# Three pnpm quirks are handled here so callers never see them:
#   1. `pnpm deploy` needs `--legacy` unless the workspace sets
#      inject-workspace-packages=true.
#   2. Its output path is resolved relative to the workspace, so an absolute
#      target silently breaks (it tried to mkdir /Users/tmp for /tmp/x).
#   3. runner's package.json files list keeps dist/ in the build input.
set -euo pipefail

root=$(cd -- "$(dirname -- "$0")/.." && pwd)
cd "$root"

host_os=$(uname -s | tr '[:upper:]' '[:lower:]')
case "$(uname -m)" in
  arm64 | aarch64) host_cpu=arm64 ;;
  x86_64 | amd64) host_cpu=x64 ;;
  *) host_cpu=$(uname -m) ;;
esac

target=
image_linux_arm64=false
out="$root/dist-tarball"
require_tagged=false

while [[ $# -gt 0 ]]; do
  case "$1" in
    --require-tagged)
      require_tagged=true
      shift
      ;;
    --target)
      target="${2:?--target needs a value}"
      shift 2
      ;;
    --image-linux-arm64)
      image_linux_arm64=true
      shift
      ;;
    --out)
      out="${2:?--out needs a value}"
      shift 2
      ;;
    -h | --help)
      # Print the header block, whatever its length: everything between the
      # shebang and `set -`.
      awk 'NR > 1 && /^set -/ { exit } NR > 1' "$0"
      exit 0
      ;;
    *)
      echo "build-runner-tarball: unknown option: $1" >&2
      exit 64 # EX_USAGE
      ;;
  esac
done

# The image build is opt-in even on Linux arm64 (ADR-0018).
if $image_linux_arm64; then
  if [[ -n "$target" ]]; then
    echo "build-runner-tarball: --image-linux-arm64 excludes --target" >&2
    exit 64
  fi
  target=linux-arm64
else
  target=${target:-$host_os-$host_cpu}
  case "$target" in
    darwin-arm64 | linux-x64) ;;
    *)
      echo "build-runner-tarball: unsupported target: $target" >&2
      echo "  expected darwin-arm64 | linux-x64" >&2
      exit 64
      ;;
  esac
fi
target_os=${target%-*}
target_cpu=${target##*-}

for cmd in pnpm node tar; do
  command -v "$cmd" >/dev/null 2>&1 || {
    echo "build-runner-tarball: $cmd not found in PATH" >&2
    exit 69 # EX_UNAVAILABLE
  }
done

# Freeze before the lock/staging directory can affect the dirty check.
identity_scratch=$(mktemp -d "${TMPDIR:-/tmp}/kaoiro-tarball-identity.XXXXXX")
trap 'rm -rf "$identity_scratch"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
if [[ -z "${KAOIRO_BUILD_IDENTITY_FILE:-}" ]]; then
  identity_args=()
  if $require_tagged; then identity_args+=(--require-tagged); fi
  node "$root/scripts/build-identity.mjs" ${identity_args[@]+"${identity_args[@]}"} --snapshot "$identity_scratch/identity.json"
  export KAOIRO_BUILD_IDENTITY_FILE="$identity_scratch/identity.json"
fi
export KAOIRO_BUILD_IDENTITY_SHA256
KAOIRO_BUILD_IDENTITY_SHA256=$(node -e 'console.log(require("crypto").createHash("sha256").update(require("fs").readFileSync(process.argv[1])).digest("hex"))' "$KAOIRO_BUILD_IDENTITY_FILE")
if $require_tagged; then
  node --input-type=module -e 'import {consumeBuildIdentity,parseLandingVersion} from "./scripts/build-identity.mjs"; const i=consumeBuildIdentity(); if(i.dirty || i.revision==="unknown" || i.branch==="unknown" || !parseLandingVersion(i.version) || (!i.landing && !i.release)) process.exit(78);'
fi
node --input-type=module -e 'import {consumeBuildIdentity,assertSourceIdentity} from "./scripts/build-identity.mjs"; assertSourceIdentity(process.cwd(),consumeBuildIdentity());'

# Serialise builds. mkdir is atomic, so it doubles as the lock; taking it
# BEFORE touching the working tree is what keeps two runs from racing on the
# pnpm-workspace.yaml injection.
lock="$root/.tarball-build.lock"
# No signal may end the run between taking the lock and the EXIT trap.
trap '' INT TERM
if ! mkdir "$lock" 2>/dev/null; then
  echo "build-runner-tarball: another build holds $lock" >&2
  echo "  builds mutate pnpm-workspace.yaml and cannot run in parallel —" >&2
  echo "  run the targets sequentially, or remove a stale lock dir." >&2
  exit 75 # EX_TEMPFAIL
fi

# Staging dir must be workspace-relative (quirk 2 above). The pid keeps the
# leftovers of a SIGKILLed run from colliding with a later build.
stage_rel=".tarball-build.$$"
stage="$root/$stage_rel"
ws="$root/pnpm-workspace.yaml"
ws_backup="$stage/pnpm-workspace.yaml.orig"

cleanup() {
  # Finish cleanup even if another termination signal arrives.
  trap '' INT TERM
  # Restore first: the backup lives inside the stage removed below.
  if [[ -f "$ws_backup" ]]; then
    cp "$ws_backup" "$ws"
  fi
  rm -rf "$stage" "$identity_scratch"
  rmdir "$lock" 2>/dev/null || true
}
# Exit on signals so EXIT cleanup runs once and the script does not go on.
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

rm -rf "$stage"
mkdir -p "$stage" "$out"

echo "build-runner-tarball: target=$target"

echo "build-runner-tarball: building TypeScript"
pnpm -C wrapper build >/dev/null
pnpm -C runner build >/dev/null

# issue #218: read the SAME build-info.json cli.ts itself reads at runtime
# (generated by runner/scripts/generate-build-info.mjs as the last step of
# `pnpm -C runner build` above) instead of a second, independent
# `git rev-parse` / dirty check here — two separate computations could
# disagree (e.g. a different dirty definition), silently making this
# archive's own VERSION file lie about what actually shipped in dist/.
# Single source of truth for both revision AND the dirty definition
# (director's steer, issue #218 query round 2). The `<rev>[-dirty]` string
# itself is formatted by the SAME scripts/build-identity.mjs `--format`
# call the server build script's docs point at, so this VERSION file and
# runner's own formatBuildRevision() cannot silently drift into two
# different formats either (issue #218 round 2 MF-5, ふじ 差し戻し).
build_info="$root/runner/dist/build-info.json"
[[ -f "$build_info" ]] || {
  echo "build-runner-tarball: $build_info missing after build" >&2
  exit 70 # EX_SOFTWARE
}
version_string=$(node "$root/scripts/build-identity.mjs" --format "$build_info")
name="kaoiro-runner-$version_string-$target"
echo "build-runner-tarball: rev=$version_string"

# Cross-target: ask pnpm for the other platform's optional dependencies. Note
# the archive then also carries that platform's musl variants — a `libc`
# filter does not exclude them — which is why the linux archive works on both
# glibc and musl hosts (at the cost of ~300 MB).
if [[ "$target" != "$host_os-$host_cpu" ]]; then
  echo "build-runner-tarball: fetching $target optional dependencies"
  cp "$ws" "$ws_backup"
  cat >>"$ws" <<YAML

# Injected by scripts/build-runner-tarball.sh (reverted after the build).
supportedArchitectures:
  os:
    - $target_os
  cpu:
    - $target_cpu
YAML
fi

echo "build-runner-tarball: staging build dependencies"
pnpm --filter=@kaoiro/runner --prod deploy "$stage_rel/input" --legacy >/dev/null

tree="$stage/$name"
mkdir -p "$tree/dist"
cp -R "$stage/input/deploy" "$tree/deploy"
cp "$stage/input/README.md" "$stage/input/runner.config.example.json" "$tree/"
cp "$build_info" "$tree/dist/"
printf '%s\n' "$version_string" >"$tree/VERSION"
node scripts/write-codex-native.mjs "$stage/input" "$target" "$tree"
# Licence texts of the third-party code in this archive (issue 1691). They
# must exist before build-release-bundle.mjs writes MANIFEST.json, which
# hashes every file in the tree.
node scripts/collect-notices.mjs runner --target "$target" \
  --workspace "$root" --stage "$stage/input" \
  --out "$tree/THIRD-PARTY-NOTICES.txt"
[[ -s "$tree/THIRD-PARTY-NOTICES.txt" ]] || {
  echo "build-runner-tarball: THIRD-PARTY-NOTICES.txt is missing or empty" >&2
  exit 70 # EX_SOFTWARE
}
node runner/scripts/build-release-bundle.mjs "$stage/input" "$tree" "$target"

# The workspace injection is restored before the final source check.
if [[ -f "$ws_backup" ]]; then cp "$ws_backup" "$ws"; fi
node --input-type=module -e 'import {consumeBuildIdentity,assertSourceIdentity} from "./scripts/build-identity.mjs"; assertSourceIdentity(process.cwd(),consumeBuildIdentity());'
echo "build-runner-tarball: archiving"
# COPYFILE_DISABLE=1 stops macOS bsdtar from embedding its copyfile
# metadata (resource forks / ACLs) as AppleDouble `._*` files, which a
# GNU tar extraction on the Linux deploy target otherwise unpacks as
# bogus top-level entries (issue #144, found in #142's real-host
# verification). A no-op on Linux, where GNU tar ignores the var.
COPYFILE_DISABLE=1 tar czf "$out/$name.tar.gz" -C "$stage" "$name"

echo "build-runner-tarball: done"
du -h "$out/$name.tar.gz"
