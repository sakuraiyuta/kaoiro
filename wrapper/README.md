# Wrapper — kaoiro agent adapters (six pnpm packages)

The TypeScript wrapper packages host agent CLIs, derive kaoiro state from
engine events, and translate them into the common envelope. The workspace
contains seven packages ([ADR-0017](../docs/adr/0017-wrapper-multientity-packages.md),
[ADR-0032](../docs/adr/0032-codex-adapter.md), [ADR-0057](../docs/adr/0057-antigravity-adapter.md),
[ADR-0078](../docs/adr/0078-antigravity-over-acp.md)).

## Packages

| Package | Directory | Role |
|---|---|---|
| `@kaoiro/wrapper-core` | `core/` | Engine-independent foundation: server transport (`ServerLink`), config loading and validation, and CLI argument parsing |
| `@kaoiro/agent-common` | `agent-common/` | Shared state machine (`stepState`), envelope creation, `EngineAdapter`, permission and question brokers, and tool descriptors |
| `@kaoiro/claude-code` | `claude-code/` | Claude Code adapter: SDK event mapping, file uploads, inter-agent tools, and CLI |
| `@kaoiro/codex` | `codex/` | Codex adapter: thread and turn event mapping, tool host bridge, session restore, model catalog, file uploads, and CLI |
| `@kaoiro/antigravity` | `antigravity/` | Antigravity adapter: ACP host with one `agy` process per prompt, hook gate, kaoiro tools over the shared HTTP tool host, and CLI |
| `@kaoiro/grok` | `grok/` | Grok Build adapter: resident ACP session, authenticated HTTP MCP server, cancellation and CLI |
| `@kaoiro/muse` | `muse/` | Experimental resident ACP adapter for Muse Code ([engine reference](../docs/reference/engines/muse-acp.md)) |

Dependency graph (arrows point to dependencies):

```mermaid
graph TD
  CC["@kaoiro/claude-code"] --> AC["@kaoiro/agent-common"]
  CX["@kaoiro/codex"] --> AC
  AG["@kaoiro/antigravity"] --> AC
  GK["@kaoiro/grok"] --> AC
  MU["@kaoiro/muse"] --> AC
  MU --> CORE
  GK --> CORE
  AC --> CORE["@kaoiro/wrapper-core"]
  CC --> CORE
  CX --> CORE
  AG --> CORE
  AC -. types .-> P["@kaoiro/protocol"]
  CORE -. types .-> P
```

See the [envelope contract](../docs/reference/protocol/envelope.md#envelope-v0),
[Claude events](../docs/reference/engines/claude-events.md), and
[Codex app-server events](../docs/reference/engines/codex-app-server-events.md).

## Development

```sh
pnpm install    # from the repository root
cd wrapper
pnpm test       # runs every wrapper package (vitest)
pnpm typecheck  # runs every wrapper package (tsc --noEmit)
pnpm build      # builds dist/ in dependency order
```

`wrapper/package.json` is a fan-out shim outside the workspace. Run a command
for one package from that package's directory.

- **Typecheck and tests do not require a build**: package TypeScript paths
  and Vitest aliases point to sibling `src/` directories.
- **Runtime uses `dist/`**: the runner starts
  `kaoiro wrapper <engine> run <launch file>`, and the kaoiro entry imports
  that engine's package from its `dist/`
  ([ADR-0076](../docs/adr/0076-single-kaoiro-entry-point.md)).

GitHub Actions runs `pnpm install`, `pnpm build`, and the package tests in two
lanes of the `wrapper` job (`grok`, and `rest` for the other packages);
`pnpm typecheck` runs once, in the `grok` lane
([workflow](../.github/workflows/ci.yml)).

## 設定(kaoiro.config.json)

The wrapper reads the config file named in `run <launch file>`; there is no
default file name. Per-engine examples:
[kaoiro.config.claude-code.example.json](kaoiro.config.claude-code.example.json)
and [kaoiro.config.codex.example.json](kaoiro.config.codex.example.json).
`agent.*.json` / example は従来どおり本ディレクトリ直下に置く(live
config は gitignore 済み)。スキーマと読み込みは `core/src/persona.ts`。

### 共通フィールド

| キー | 必須 | 意味 |
|---|---|---|
| `agent_id` | ✓ | 安定 ID(再起動をまたいで同一)。文字種は `[A-Za-z0-9._-]`、1〜256 文字 |
| `persona` | ✓ | `{ id, name, sprite_set }`。表示名・立ち絵セット |
| `server_url` | ✓ | サーバの wrapper ソケット(例 `ws://localhost:4000/wrapper`)。ADR-0029 F3 で必須(server 集約 SoT + fail-closed) |
| `server_token` | | wrapper 認証トークン。サーバで `KAOIRO_WRAPPER_TOKENS` を設定した時に必要(下記) |
| `permission_timeout_ms` | | ツール許可の無応答 deny と、operator への質問の取り消しまでの時間(ms)。**省略時の既定は consumer ごとに違う** ([runner の設定](../docs/reference/configuration/runner.md)。多くは期限なしで operator の決定まで待つが、Codex の bridge は 300 秒、Grok と Muse の session reset の承認はそれぞれの上限、[ADR-0022](../docs/adr/0022-pending-permission-authoritative-source.md) F6)。`1..2147483647` の整数を与えたときだけ fail-closed deny になる |
| `context_work_budget_percent` | | Claude の SDK context window に対する soft 作業予算の割合。`0 < 値 <= 100` の有限数、既定 `60`。wrapper は各 reading の `maxTokens` から token 分母を導出し、`ext.context_budget` と context 通知へ生窓比と併記する(issue #254)。runner 経由では `runner.config.json` の同名 top-level field から渡る |

### engine × config field 対応

engine が違えば効く config field も違う。「無視」欄は
[phase-15 D3](../docs/plans/phase-15-wrapper-ux-parity.md) の loud warn
対象で、起動時 stderr に `config warn: <field> is <engine>-only, ignored
on <other>` を 1 行出す。

| キー | claude-code | codex | 意味 |
|---|---|---|---|
| `model` | ✓(catalog 値) | 起動時未指定推奨 | 起動時 model pick。Codex は ChatGPT-plan で account default 委任のため空推奨([codex/src/catalog.ts](codex/src/catalog.ts)) |
| `effort` | ✓(catalog 値) | ✓(catalog 値) | 起動時 effort pick。閉じ列挙は engine catalog 側 |
| `permission_mode` | ✓(6 値、[ADR-0033 F4 追補](../docs/adr/0033-permission-model-dual-axis.md)) | 無視(stderr warn) | 起動時 mode。Codex は launch-fixed(ADR-0033 F3) |
| `allowed_tools` | ✓ | 無視(stderr warn) | 確認なしで通す tool の一覧(local の設定だけで決まり、サーバからは広げられない)。一覧の外の tool も実行でき、`permission_mode` に従って承認を求めるか自動承認する。省略=読み取り専用の tool |
| `sandbox` | 無視(stderr warn) | ✓(3 値) | OS sandbox 軸(ADR-0033 F3)。閉じ列挙:`read-only` / `workspace-write` / `danger-full-access` |
| `network_access` | 無視(stderr warn) | ✓(bool) | `workspace-write` 内でネットワーク許可するか。既定 `false` |

### env による default

engine 別 env の解決順は `launch > env > config > default`
([ADR-0032 F4bc 追補](../docs/adr/0032-codex-adapter.md))。値そのものが
env 経由で流れるのは model のみ。

| 環境変数 | claude-code | codex | 意味 |
|---|---|---|---|
| `KAOIRO_CLAUDE_CODE_DEFAULT_MODEL` | ✓ | 無視 | Claude CLI の起動時既定 model |
| `KAOIRO_CODEX_DEFAULT_MODEL` | 無視 | ✓ | Codex CLI の起動時既定 model |

## 手動起動

```sh
pnpm build                          # 各パッケージの dist/ を生成
pnpm demo                           # カレントの agent.*.json を全て並列 spawn
# または明示的に(単一 wrapper 起動。runner の build も要る):
node ../runner/dist/kaoiro.js wrapper claude-code run <configPath>
```

wrapper は常駐モードで動作する。起動後、server の join に成功すると
`persona_prompt` push を待って SDK セッションを開き、以降はダッシュボード
からの指示・承認要求を仲介する。10 秒以内に `persona_prompt` を受信できない
場合は fail-closed でプロセスを異常終了させる(ADR-0029 F3)。設定ファイルに
`initial_prompt` が無いときは idle で起動し最初の指示を待つ。手動起動よりも実運用では
[runner](../runner/README.md) から spawn する経路(ADR-0023)を推奨する。

### 認証(運用時)

サーバでトークンを設定した場合:

- **ラッパー**: `server_token` を設定し、サーバ側 `KAOIRO_WRAPPER_TOKENS` の
  `agent_id:token` と一致させる。サーバ側未設定時の挙動は `MIX_ENV` 依存で、
  `:dev` / `:test` はラッパー認証が無効(トークン不要)、**`:prod` は
  fail-closed**(ただし runner の spawn 経路が注入するサーバ署名トークンは
  通るため、runner 一本化の配備ならペア登録は不要 — issue #133)。
- **ダッシュボード(クライアント)**: `KAOIRO_CLIENT_TOKENS` 未設定だと
  トークン認証は成立しない(fail-closed、issue #28)。トークンを設定する
  場合は `http://localhost:4000/?token=<token>` で開く。トークンを使わない
  運用は OAuth ログイン([ADR-0042](../docs/adr/0042-oauth-allowlist-login.md))
  が代替経路。手順は [server/README.md](../server/README.md) を参照。

## Grok ACP package

`grok/` separates the resident process, ACP transport, session and event
mapping. Its ToolHost (the shared one in `agent-common`) serves the common
descriptors to Grok as an authenticated loopback HTTP MCP server.
Signal tests run in a PID namespace whose init reaps adopted children;
Linux `unshare` and `setsid` are required for that suite. Live acceptance is
opt-in with `KAOIRO_LIVE_GROK=1` and consumes the provider's account quota.
See the [engine reference](../docs/reference/engines/grok-acp.md).
