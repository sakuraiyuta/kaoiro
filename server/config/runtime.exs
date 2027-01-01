import Config

# config/runtime.exs is executed for all environments, including
# during releases. It is executed after compilation and before the
# system starts, so it is typically used to load production configuration
# and secrets from environment variables or elsewhere. Do not define
# any compile-time configuration in here, as it won't be applied.
# The block below contains prod specific runtime configuration.

# ## Using releases
#
# If you use `mix release`, you need to explicitly enable the server
# by passing the PHX_SERVER=true when you start it:
#
#     PHX_SERVER=true bin/kaoiro_server start
#
# Alternatively, you can use `mix phx.gen.release` to generate a `bin/server`
# script that automatically sets the env var above.
if System.get_env("PHX_SERVER") do
  config :kaoiro_server, KaoiroServerWeb.Endpoint, server: true
end

config :kaoiro_server, KaoiroServerWeb.Endpoint,
  http: [port: String.to_integer(System.get_env("PORT", "4000"))]

default_client =
  case System.get_env("KAOIRO_DEFAULT_CLIENT") do
    value when value in [nil, ""] ->
      if config_env() == :prod, do: :web, else: :dashboard

    "dashboard" ->
      :dashboard

    "web" ->
      :web

    _ ->
      raise "KAOIRO_DEFAULT_CLIENT must be dashboard or web"
  end

config :kaoiro_server, :default_client, default_client

# Persona pack ingest directory (ADR-0029, phase-10). Server scans it
# for `*.zip` packs and rebuilds the manifest on every filesystem
# change. READ-ONLY as of ADR-0046: extraction goes to
# KAOIRO_PERSONA_CACHE_DIR (below), so this may be a `:ro` mount. A
# missing dir warns, serves an empty manifest, and disables the watcher
# — the server never creates it. Unset falls back to
# `priv/persona-packs/` bundled with the app dir so a fresh `mix
# phx.server` still ships the reference 4 packs.
# Env override guard (issue #116): only overwrite compile-time config when
# the corresponding env is actually set, so `config/test.exs` (loaded
# earlier) is not silently clobbered with nil. Same pattern as the three
# `if path = System.get_env(...)` blocks below (commit a0b49ab).
if v = System.get_env("KAOIRO_PERSONA_DIR") do
  config :kaoiro_server, :persona_dir, v
end

# Footer file directory (ADR-0045 F1). Server reads `system-footer.md` /
# `user-footer.md` directly under it and watches them for changes; it
# never writes here and never creates the directory, so a `:ro` mount is
# the intended shape. UNSET DISABLES file-based footers entirely — the
# built-in default (`priv/footers/system-footer.md`, embedded at compile
# time) is used and no user footer is appended. Deliberately separate
# from KAOIRO_PERSONA_DIR — that root's default sits inside the repo, so
# operational footers placed there would land in git and the docker
# build context — and because pack distribution and prompt policy are
# different concerns with different edit cadences.
if v = System.get_env("KAOIRO_FOOTER_DIR") do
  config :kaoiro_server, :footer_dir, v
end

# Persona pack extraction cache root (ADR-0046 F1). Kept OUT of the
# ingest dir so that dir can be mounted `:ro`. Unset falls back to a tmp
# path namespaced by the ingest dir's hash (KaoiroServer.PersonaAssets);
# the cache is regenerated from the zips, so losing it costs one
# re-extraction. Point it at a persistent volume to skip that on every
# container recreation. One cache root per server process — sharing a
# root across processes is not supported (ADR-0046 F5).
if v = System.get_env("KAOIRO_PERSONA_CACHE_DIR") do
  config :kaoiro_server, :persona_cache_dir, v
end

# Socket auth (ADR-0011). Unset lists disable enforcement (dev mode —
# clients then act as operator); always set all in production. Formats:
# wrapper "agent_id:token,...", runner "host_id:token,..." (ADR-0023),
# client "token:role,...".
if v = System.get_env("KAOIRO_WRAPPER_TOKENS") do
  config :kaoiro_server, :wrapper_tokens, v
end

if v = System.get_env("KAOIRO_RUNNER_TOKENS") do
  config :kaoiro_server, :runner_tokens, v
end

config :kaoiro_server, :standalone, System.get_env("KAOIRO_STANDALONE") == "true"

push_key_path = System.get_env("KAOIRO_PUSH_VAPID_KEY_PATH")

if push_key_path not in [nil, ""] do
  config :kaoiro_server, :push_vapid, {push_key_path, System.get_env("KAOIRO_PUSH_CONTACT")}
end

if v = System.get_env("KAOIRO_CLIENT_TOKENS") do
  config :kaoiro_server, :client_tokens, v
end

# Whether the peer directory (`directory_request`) includes the "users"
# projection (issue #187 段階2, ADR-0021 F6-8). Config DEFAULT is
# `true` — unset takes the default branch — because "原則見える" (issue
# #187 制約節) is realized as a config default, not an implementation
# default. Only an explicit "false" opts out; any other malformed value
# stays closed. `WrapperChannel`'s own read-site fallback (`false`)
# exists only to keep that call fail-closed if this key is somehow
# absent entirely (config not loaded), not as the everyday default —
# see `KaoiroServer.Users.expose_to_agents_default/1`'s own doc (ふじ M1
# レビュー指摘, issue #187 段階2: this block previously only configured
# a value when the env was SET, so unset env left the key unconfigured
# and WrapperChannel's fallback silently closed ordinary boot).
config :kaoiro_server,
       :expose_users_to_agents,
       KaoiroServer.Users.expose_to_agents_default(
         System.get_env("KAOIRO_EXPOSE_USERS_TO_AGENTS")
       )

# Origins whose web clients may log in and connect (issue #2027). Unset is an
# empty list; a malformed entry stops the boot.
trusted_web_origins =
  KaoiroServerWeb.TrustedWebOrigins.parse!(System.get_env("KAOIRO_TRUSTED_WEB_ORIGINS"))

config :kaoiro_server, :trusted_web_origins, trusted_web_origins

# Refuses every device access token first issued up to this time (issue #2027).
config :kaoiro_server,
       :device_tokens_revoked_up_to,
       KaoiroServer.DeviceAccessToken.parse_revoked_up_to!(
         System.get_env("KAOIRO_REVOKE_DEVICE_TOKENS_UP_TO"),
         System.os_time(:second)
       )

# Dashboard OAuth login (ADR-0042). A provider is offered only when its
# whole set is present, so a half-filled pair silently disables it —
# KaoiroServer.OAuth.warn_config/0 says so at boot. Google additionally
# requires an https redirect URI off localhost, so it cannot be used
# together with KAOIRO_PLAIN_HTTP=true.
if v = System.get_env("KAOIRO_OAUTH_GOOGLE_CLIENT_ID") do
  config :kaoiro_server, :oauth_google_client_id, v
end

if v = System.get_env("KAOIRO_OAUTH_GOOGLE_CLIENT_SECRET") do
  config :kaoiro_server, :oauth_google_client_secret, v
end

if v = System.get_env("KAOIRO_OAUTH_GITHUB_CLIENT_ID") do
  config :kaoiro_server, :oauth_github_client_id, v
end

if v = System.get_env("KAOIRO_OAUTH_GITHUB_CLIENT_SECRET") do
  config :kaoiro_server, :oauth_github_client_secret, v
end

if v = System.get_env("KAOIRO_OAUTH_NEXTCLOUD_CLIENT_ID") do
  config :kaoiro_server, :oauth_nextcloud_client_id, v
end

if v = System.get_env("KAOIRO_OAUTH_NEXTCLOUD_CLIENT_SECRET") do
  config :kaoiro_server, :oauth_nextcloud_client_secret, v
end

if v = System.get_env("KAOIRO_OAUTH_NEXTCLOUD_BASE_URL") do
  config :kaoiro_server, :oauth_nextcloud_base_url, v
end

# Text file mapping OAuth identities to roles (`provider:identifier[:role]`,
# KaoiroServer.OAuthAllowlist). Unset or unreadable rejects every OAuth
# login (fail-closed). Re-read on every lookup, so removing a line takes
# effect at that identity's next connect/refresh without a restart.
if path = System.get_env("KAOIRO_OAUTH_ALLOWLIST_PATH") do
  config :kaoiro_server, :oauth_allowlist_path, path
end

# Restart-surviving stores (docs/reference/configuration/server.md).
# Walked from
# KaoiroServer.PersistencePaths rather than written out one `if` per store:
# the same list drives `mix kaoiro.env`, the cross-store tests and the deploy
# CLI's manifest, so a store can no longer reach one surface and silently
# miss another (issue #310). Each store's own rationale lives beside its
# entry there.
#
# Only a SET env overwrites, so config/test.exs (loaded earlier) is not
# silently clobbered with nil (issue #116).
for store <- KaoiroServer.PersistencePaths.stores() do
  if path = System.get_env(store.env) do
    config :kaoiro_server, store.config_key, path
  end
end

# Agent status line retention (issue 482). An out-of-range or non-numeric
# value raises at boot rather than reverting to the default: a change log
# sized by a value nobody chose is worse than a server that refuses to start.
if raw = System.get_env("KAOIRO_STATUS_LINE_RETENTION") do
  case Integer.parse(raw) do
    {value, ""} when value in 1..100 ->
      config :kaoiro_server, :agent_status_lines, retention: value

    _ ->
      raise "KAOIRO_STATUS_LINE_RETENTION must be an integer from 1 to 100, got #{inspect(raw)}"
  end
end

# ADR-0055 phase-33 Stage B — per-agent event cap for the session_lifecycle
# timeline. Same idiom as the PORT parse above: String.to_integer/1 raises
# (boot fails) on a non-numeric value rather than silently falling back,
# since a wrong cap silently changes how much history operators can see.
if cap = System.get_env("SESSION_LIFECYCLE_MAX_EVENTS_PER_AGENT") do
  config :kaoiro_server, :session_lifecycle_max_events_per_agent, String.to_integer(cap)
end

if config_env() == :prod do
  # `bin/kaoiro_server eval` runs this file through Config.Provider before it
  # evaluates the expression, so the deploy CLI's persistence-path probe
  # (docs/operations/server-update-and-rollback.md 4.3) — run with NO env,
  # against an image id —
  # would abort on the two raises below and be recorded as "issue #310 has
  # not landed on this image" forever. `eval` serves no traffic and signs
  # nothing, so it takes obviously-invalid placeholders instead. The release
  # launcher assigns RELEASE_COMMAND from its own argv (`RELEASE_COMMAND=$1`,
  # unconditionally), so `start` cannot be given this relaxation through the
  # environment.
  release_eval? = System.get_env("RELEASE_COMMAND") == "eval"

  # The secret key base is used to sign/encrypt cookies and other secrets.
  # A default value is used in config/dev.exs and config/test.exs but you
  # want to use a different value for prod and you most likely don't want
  # to check this value into version control, so we use an environment
  # variable instead.
  secret_key_base =
    case System.get_env("SECRET_KEY_BASE") do
      nil when release_eval? ->
        String.duplicate("0", 64)

      nil ->
        raise """
        environment variable SECRET_KEY_BASE is missing.
        You can generate one by calling: mix phx.gen.secret
        """

      # Plug's cookie store refuses a shorter key on each request, but token
      # signing does not check it. The message is fixed text: it must not show
      # the value or its length.
      value when byte_size(value) < 64 ->
        raise """
        environment variable SECRET_KEY_BASE is shorter than 64 bytes.
        You can generate one by calling: mix phx.gen.secret
        """

      value ->
        value
    end

  # A silently-wrong default here breaks URL generation and check_origin
  # without an obvious symptom (issue #134) — fail fast like
  # SECRET_KEY_BASE above instead of falling back to "example.com".
  host =
    case System.get_env("PHX_HOST") do
      nil when release_eval? ->
        "release-eval.invalid"

      nil ->
        raise """
        environment variable PHX_HOST is missing.
        Set it to the public hostname this server is reachable at (used for
        URL generation and WebSocket check_origin).
        """

      value ->
        value
    end

  config :kaoiro_server, :dns_cluster_query, System.get_env("DNS_CLUSTER_QUERY")

  # Bind IP override (issue #134). Unset keeps the default below (all
  # interfaces). Accepts any IPv4/IPv6 literal :inet.parse_address/1
  # understands (e.g. "0.0.0.0", "::", "192.168.1.10"). Deliberately
  # scoped to :prod only — config/dev.exs hardcodes both loopback
  # (127.0.0.1) AND a repo-committed, publicly-known secret_key_base, so
  # a KAOIRO_BIND_IP effective in :dev too would let a value in the
  # .env shared with the prod/docker flow (server/README.md) silently
  # expose that known key to the network the "dev is loopback-only"
  # warning above assumes never happens.
  bind_ip =
    case System.get_env("KAOIRO_BIND_IP") do
      nil ->
        # Enable IPv6 and bind on all interfaces.
        # Set it to {0, 0, 0, 0, 0, 0, 0, 1} for local network only access.
        # See https://hexdocs.pm/bandit/Bandit.html#t:options/0 for
        # IPv6 vs IPv4 and loopback vs public addresses.
        {0, 0, 0, 0, 0, 0, 0, 0}

      v ->
        case :inet.parse_address(String.to_charlist(v)) do
          {:ok, ip} -> ip
          {:error, _reason} -> raise "invalid KAOIRO_BIND_IP: #{inspect(v)}"
        end
    end

  # Plain-HTTP deployment (config/prod.exs): generated URLs and
  # check_origin must match the http://<host>:<port> the browser actually
  # uses. Requires an image BUILT with KAOIRO_PLAIN_HTTP=true as well —
  # KaoiroServer.Application.verify_plain_http_config!/0 raises at boot
  # when build and runtime disagree.
  plain_http? = System.get_env("KAOIRO_PLAIN_HTTP") == "true"
  port = String.to_integer(System.get_env("PORT", "4000"))

  url_config =
    if plain_http? do
      [host: host, port: port, scheme: "http"]
    else
      [host: host, port: 443, scheme: "https"]
    end

  # WebSocket origin allow-list. Phoenix's default (`true`) compares the
  # HOST ONLY — scheme and port are ignored — so any other service on the
  # same host (a different port, an XSS'd dev server) passes the check and
  # can open an operator socket riding the victim's session cookie, which
  # SameSite cannot stop because it is site- (not port-) scoped. Pinning
  # scheme+host+port closes that. Requests WITHOUT an Origin header (the
  # runner/wrapper ws clients) skip the check entirely and are unaffected.
  # Loopback is allowed in BOTH branches: config/prod.exs keeps
  # localhost/127.0.0.1 out of force_ssl, so a local release
  # (scripts/dogfood.sh) is reached over http and cannot match
  # `https://host`; and on the server host itself `http://localhost:PORT`
  # must not serve the page but 403 the socket.
  loopback_origins = ["http://localhost:#{port}", "http://127.0.0.1:#{port}"]

  dashboard_origins =
    if plain_http? do
      ["http://#{host}:#{port}" | loopback_origins]
    else
      ["https://#{host}" | loopback_origins]
    end

  # The CSP names the dashboard's own socket, so it reads the list without the
  # trusted web origins. The check itself applies to all three sockets.
  config :kaoiro_server, :dashboard_origins, dashboard_origins

  config :kaoiro_server, KaoiroServerWeb.Endpoint,
    url: url_config,
    check_origin: dashboard_origins ++ trusted_web_origins,
    http: [ip: bind_ip],
    secret_key_base: secret_key_base

  # ## SSL Support
  #
  # To get SSL working, you will need to add the `https` key
  # to your endpoint configuration:
  #
  #     config :kaoiro_server, KaoiroServerWeb.Endpoint,
  #       https: [
  #         ...,
  #         port: 443,
  #         cipher_suite: :strong,
  #         keyfile: System.get_env("SOME_APP_SSL_KEY_PATH"),
  #         certfile: System.get_env("SOME_APP_SSL_CERT_PATH")
  #       ]
  #
  # The `cipher_suite` is set to `:strong` to support only the
  # latest and more secure SSL ciphers. This means old browsers
  # and clients may not be supported. You can set it to
  # `:compatible` for wider support.
  #
  # `:keyfile` and `:certfile` expect an absolute path to the key
  # and cert in disk or a relative path inside priv, for example
  # "priv/ssl/server.key". For all supported SSL configuration
  # options, see https://hexdocs.pm/plug/Plug.SSL.html#configure/1
  #
  # We also recommend setting `force_ssl` in your config/prod.exs,
  # ensuring no data is ever sent via http, always redirecting to https:
  #
  #     config :kaoiro_server, KaoiroServerWeb.Endpoint,
  #       force_ssl: [hsts: true]
  #
  # Check `Plug.SSL` for all available options in `force_ssl`.
end
