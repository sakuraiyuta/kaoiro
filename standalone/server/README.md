# Standalone server image

Derived server image for the standalone trial edition ([ADR-0085](../../docs/adr/0085-standalone-trial.md), [issue #1670](https://github.com/sakuraiyuta/kaoiro/issues/1670)).

## Build

Pass an existing server image built from [server/Dockerfile](../../server/Dockerfile) with `KAOIRO_PLAIN_HTTP=true` as `BASE`, using `standalone/server` as the build context:

```sh
docker build --build-arg BASE=kaoiro-server:trial -t kaoiro-standalone-server:trial standalone/server
```

The image keeps `USER nobody` and sets `CMD ["/app/bin/standalone-server"]`.

## Entrypoint contract (`standalone-server`)

- **No arguments**: creates `/var/lib/kaoiro/standalone` (`0700`) when missing, generates and atomically commits `SECRET_KEY_BASE`, one admin client token, a `trial-<16 lowercase hex>` host ID, and a 64-character lowercase hex runner token into a `0600` private identity file on an empty first start, validates the four keys as data on every start, exports `SECRET_KEY_BASE`, `KAOIRO_CLIENT_TOKENS`, and `KAOIRO_RUNNER_TOKENS`, and `exec`s `/app/bin/server`.
- **`runner-identity`**: validates the committed identity file without modifying state and writes `<host_id>` and `<runner_token>` on two LF-terminated lines to stdout.

`KAOIRO_STANDALONE_STATE_DIR` (default `/var/lib/kaoiro`) and `KAOIRO_STANDALONE_SERVER_BIN` (default `/app/bin/server`) override the paths for non-Docker testing.
