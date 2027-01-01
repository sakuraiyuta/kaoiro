# Find eligible builder and runner images on Docker Hub. We use Ubuntu/Debian
# instead of Alpine to avoid DNS resolution issues in production.
#
# https://hub.docker.com/r/hexpm/elixir/tags?name=ubuntu
# https://hub.docker.com/_/ubuntu/tags
#
# This file is based on these images:
#
#   - https://hub.docker.com/r/hexpm/elixir/tags - for the build image
#   - https://hub.docker.com/_/debian/tags?name=trixie-20260610-slim - for the release image
#   - https://pkgs.org/ - resource for finding needed packages
#   - Ex: docker.io/hexpm/elixir:1.20.1-erlang-29.0.2-debian-trixie-20260610-slim
#
# Keep these in step with the Elixir/OTP the CI `server` job runs the suite on
# (.github/workflows/ci.yml) — they diverged once, and OTP 26 turned out to be
# unable to compile this suite's Japanese test names at all (issue #143).
ARG ELIXIR_VERSION=1.20.1
ARG OTP_VERSION=29.0.2
ARG DEBIAN_VERSION=trixie-20260610-slim

ARG BUILDER_IMAGE="docker.io/hexpm/elixir:${ELIXIR_VERSION}-erlang-${OTP_VERSION}-debian-${DEBIAN_VERSION}"
ARG RUNNER_IMAGE="docker.io/debian:${DEBIAN_VERSION}"

# The build context is the REPOSITORY ROOT, not server/ — the dashboard
# was moved out to ../dashboard (issue #44) and has to stay reachable.
# docker-compose.yaml sets `context: ..` + `dockerfile: server/Dockerfile`;
# a bare `docker build` must be run as `docker build -f server/Dockerfile .`
# from the repo root. Hence every COPY below is repo-root relative.
#
# Dashboard build (Svelte 5 + Vite, pnpm via corepack — version pinned
# by dashboard/package.json packageManager). vite.config.ts outputs to
# ../server/priv/static, i.e. /app/server/priv/static here.
FROM docker.io/node:22-slim AS dashboard

WORKDIR /app/dashboard

# The same build identity args are used by the dashboard's Vite build and by
# the server release below. Keeping the values at the image boundary prevents
# the client from silently displaying a different artifact identity.
ARG KAOIRO_BUILD_REVISION=unknown
ARG KAOIRO_BUILD_DIRTY=false
ARG KAOIRO_BUILD_VERSION=unknown
ARG KAOIRO_BUILD_CHANNEL=dev
ARG KAOIRO_BUILD_BRANCH=unknown
ARG KAOIRO_BUILD_IDENTITY_JSON
ENV KAOIRO_BUILD_REVISION=${KAOIRO_BUILD_REVISION}
ENV KAOIRO_BUILD_DIRTY=${KAOIRO_BUILD_DIRTY}
ENV KAOIRO_BUILD_VERSION=${KAOIRO_BUILD_VERSION}
ENV KAOIRO_BUILD_CHANNEL=${KAOIRO_BUILD_CHANNEL}
ENV KAOIRO_BUILD_BRANCH=${KAOIRO_BUILD_BRANCH}
ENV KAOIRO_BUILD_IDENTITY_JSON=${KAOIRO_BUILD_IDENTITY_JSON}

RUN corepack enable

COPY scripts/build-identity.mjs scripts/serialize-build-identity.mjs scripts/child-process-environment.mjs /app/scripts/
COPY runner/deploy/child-process-environment.mjs /app/runner/deploy/child-process-environment.mjs

# pnpm-workspace.yaml carries the build-script approval (esbuild), so it
# has to be in the deps layer alongside the manifest and lockfile.
COPY dashboard/package.json dashboard/pnpm-lock.yaml dashboard/pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

COPY dashboard ./
RUN node /app/scripts/serialize-build-identity.mjs /app/build-info.json
ENV KAOIRO_BUILD_IDENTITY_FILE=/app/build-info.json
RUN pnpm build

# The release pin is a placeholder until kaoiro-client.web is published.
FROM docker.io/node:22-slim AS web
ADD --checksum=sha256:0000000000000000000000000000000000000000000000000000000000000000 \
  https://github.com/sakuraiyuta/kaoiro-client.web/releases/download/REPLACE_TAG/kaoiro-client.web-REPLACE_VERSION.tar.gz /tmp/web.tar.gz
RUN mkdir /out && tar -xzf /tmp/web.tar.gz -C /out \
  && test -s /out/index.html && test -s /out/icon.svg \
  && test -s /out/build-info.json && test -s /out/LICENSE \
  && test -s /out/THIRD-PARTY-NOTICES.txt \
  && test -s /out/manifest.webmanifest && test -d /out/assets \
  && for name in icon-192 icon-512 icon-maskable-192 icon-maskable-512 apple-touch-icon; do \
       test -s "/out/icons/$name.png" || exit 1; \
     done

FROM docker.io/node:22-slim AS device-ui

WORKDIR /app/server/device-ui
RUN corepack enable
COPY server/device-ui/package.json server/device-ui/pnpm-lock.yaml \
     server/device-ui/pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY server/device-ui/device.html server/device-ui/svelte.config.js \
     server/device-ui/tsconfig.json server/device-ui/vite.config.ts ./
COPY server/device-ui/src ./src
RUN pnpm build

FROM ${BUILDER_IMAGE} AS builder

# install build dependencies
RUN apt-get update \
  && apt-get install -y --no-install-recommends build-essential git \
  && rm -rf /var/lib/apt/lists/*

# prepare build dir
WORKDIR /app

# install hex + rebar
RUN mix local.hex --force \
  && mix local.rebar --force

# set build ENV
ENV MIX_ENV="prod"

# Plain-HTTP deployment mode (config/prod.exs): compile-time toggle for
# force_ssl / Secure cookie. docker-compose.yaml wires this from the same
# .env value the release reads at runtime; the two must match (verified
# at boot).
ARG KAOIRO_PLAIN_HTTP=false
ENV KAOIRO_PLAIN_HTTP=${KAOIRO_PLAIN_HTTP}

# install mix dependencies
COPY server/mix.exs server/mix.lock ./
RUN mix deps.get --only $MIX_ENV
RUN mkdir config

# copy compile-time config files before we compile dependencies
# to ensure any relevant config change will trigger the dependencies
# to be re-compiled.
COPY server/config/config.exs server/config/${MIX_ENV}.exs config/
RUN mix deps.compile

# issue 1691: the notices stage reads the builder's OTP and Elixir versions
# (pins in scripts/notices/pins.json). The Windows-only inotify binary of
# file_system is not used on Linux, so it stays out of the release.
RUN printf 'otp %s\nelixir %s\n' \
      "$(cat /usr/local/lib/erlang/releases/*/OTP_VERSION)" \
      "$(elixir --short-version)" > /app/toolchain-versions.txt \
  && rm -f deps/file_system/priv/inotifywait.exe \
           _build/${MIX_ENV}/lib/file_system/priv/inotifywait.exe

# priv carries the bundled persona pack (ADR-0008) and favicon/robots;
# Dashboard, device approval, and the bundled web client are layered on top.
COPY server/priv priv
COPY --from=dashboard /app/server/priv/static priv/static
COPY --from=web /out priv/static/web
COPY --from=device-ui /app/server/priv/static/device-ui priv/static/device-ui

COPY server/lib lib

# Compile the release
RUN mix compile

# Changes to config/runtime.exs don't require recompiling the code
COPY server/config/runtime.exs config/

COPY server/rel rel
RUN mix release

# The dashboard, device UI and Hex dependency stores supply the notices
# for the final image (issue 1691).
FROM dashboard AS notices
COPY scripts/collect-notices.mjs /app/scripts/collect-notices.mjs
COPY scripts/notices /app/scripts/notices
COPY --from=device-ui /app/server/device-ui/node_modules \
     /app/notice-input/device-ui/node_modules
COPY --from=builder /app/deps /app/notice-input/deps
COPY --from=builder /app/toolchain-versions.txt /app/notice-input/toolchain-versions.txt
COPY --from=web /out/THIRD-PARTY-NOTICES.txt /app/notice-input/web-notices.txt
RUN mkdir -p /out && node /app/scripts/collect-notices.mjs server \
      --dashboard /app/dashboard --device-ui /app/notice-input/device-ui \
      --hex /app/notice-input/deps \
      --toolchain /app/notice-input/toolchain-versions.txt \
      --client-notices /app/notice-input/web-notices.txt \
      --out /out/THIRD-PARTY-NOTICES.txt

# start a new build stage so that the final image will only contain
# the compiled release and other runtime necessities
FROM ${RUNNER_IMAGE} AS final

# inotify-tools backs :file_system, which watches the persona pack dir for
# live reloads. Without it the watcher fails to boot
# (fs_inotify_bootstrap_error) and pack changes only apply on restart —
# found on a real Linux host during issue #142's deployment check.
#
# libsctp1: OTP's esock NIF dlopen()s libsctp.so.1 during VM start and, when
# it is missing, prints "[UNIX-ESSIO] Failed open sctp dynamic library" ON
# STDOUT. That is not cosmetic here — the deploy CLI parses the whole stdout
# of `bin/kaoiro_server eval` as JSON (docs/operations/server-update-and-rollback.md
# 4.3), and a
# non-JSON prefix is treated as actively wrong, failing every update
# (measured 2026-09-07, issue #310).
RUN apt-get update \
  && apt-get install -y --no-install-recommends libstdc++6 openssl libncurses6 locales ca-certificates inotify-tools libsctp1 \
  && rm -rf /var/lib/apt/lists/*

# Set the locale
RUN sed -i '/en_US.UTF-8/s/^# //g' /etc/locale.gen \
  && locale-gen

ENV LANG=en_US.UTF-8
ENV LANGUAGE=en_US:en
ENV LC_ALL=en_US.UTF-8

WORKDIR "/app"
RUN chown nobody /app

# Build identity (issue #218, round 2 MF-1/MF-2 — ふじ 差し戻し), distinct
# from ADR-0015's wire protocol version (message-shape compatibility,
# stamped "0" per-message): the full 40-char git SHA the image was built
# from ("unknown" when the build ran outside a git checkout), whether that
# checkout was dirty, the project CalVer, and its release/dev channel. The
# compose/CI caller is responsible for
# actually exporting both before `docker compose build`, see
# docs/operations/server-update-and-rollback.md 4.3 (uses
# scripts/build-identity.mjs, the SAME
# computation runner/scripts/generate-build-info.mjs uses, so the two
# paths cannot silently diverge — MF-2).
#
# Baked into an IMAGE-BAKED FILE (issue #218 round 3 advisory 2, ふじ 差し
# 戻し: "image-baked", not "immutable" — /app is nobody-owned and this
# file is chown'd nobody:root, so it carries NO tamper-resistance against
# a compromised process inside the running container; this is not an
# attestation mechanism). What it DOES guarantee: independence from
# container-RUN-time env. Not exposed as a runtime-readable ENV (round 1's
# mistake, MF-1) — an ENV can be overridden at container-RUN time (`docker
# run -e`, or docker-compose's `env_file: .env`), letting the image's own
# identity claim diverge from what it was actually built from — the exact
# "identity that can drift from the running artifact" failure ADR-0053
# already rejected for the runner (a live `git rev-parse` at startup),
# just moved to env-at-runtime for the server. KAOIRO_PLAIN_HTTP's
# ARG->ENV pattern is deliberately NOT mirrored here for that reason
# (ADR-0053's Alternatives Considered). `KaoiroServerWeb.HealthController`
# reads this file, never System.get_env — see its own moduledoc.
ARG KAOIRO_BUILD_REVISION=unknown
ARG KAOIRO_BUILD_DIRTY=false
ARG KAOIRO_BUILD_VERSION=unknown
ARG KAOIRO_BUILD_CHANNEL=dev
ARG KAOIRO_BUILD_BRANCH=unknown
ARG KAOIRO_BUILD_IDENTITY_JSON
COPY --from=dashboard --chown=nobody:root /app/build-info.json /app/build-info.json
LABEL org.opencontainers.image.revision=${KAOIRO_BUILD_REVISION}
LABEL org.opencontainers.image.version=${KAOIRO_BUILD_VERSION}
# org.opencontainers.image.* is the reserved OCI-standard namespace (no
# "dirty" key exists in it), so this is a project-custom label, not an
# OCI-defined one. Round 2 (MF-2) baked dirty into build-info.json but
# never surfaced it here, leaving `docker inspect`-level provenance checks
# (docs/reference/deployment/transactions-and-identity.md) blind to it
# (issue #218 round 3 MF-1,
# ふじ 差し戻し).
LABEL com.kaoiro.build-dirty=${KAOIRO_BUILD_DIRTY}

# Persistence dir for restart-surviving DETS ledgers (session_pointers /
# agent_directory / permission_modes). A docker named volume mounted
# here inherits `nobody` ownership from this pre-created directory;
# without it the volume would land as root:root and the runtime user
# would fail to open the DETS file. See server/docker-compose.yaml
# `volumes:` and KAOIRO_*_PATH in config/runtime.exs.
RUN mkdir /var/lib/kaoiro && chown nobody /var/lib/kaoiro && chmod 700 /var/lib/kaoiro

# set runner ENV
ENV MIX_ENV="prod"

# Only copy the final release from the build stage
COPY --from=builder --chown=nobody:root /app/_build/${MIX_ENV}/rel/kaoiro_server ./
COPY --from=notices --chown=root:root /out/THIRD-PARTY-NOTICES.txt /app/THIRD-PARTY-NOTICES.txt

USER nobody

# If using an environment that doesn't automatically reap zombie processes, it is
# advised to add an init process such as tini via `apt-get install`
# above and adding an entrypoint. See https://github.com/krallin/tini for details
# ENTRYPOINT ["/tini", "--"]

CMD ["/app/bin/server"]
