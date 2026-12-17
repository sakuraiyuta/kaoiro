---
title: Gemini API key terms and ACP evidence
status: measured
last_updated: 2026-12-17
---

# Gemini API key authentication (`issue #1333`)

## Terms and FAQ excerpts

The official Antigravity CLI (`agy`) documentation states that `agy` does not
persist a Gemini API key to disk (`install.md#using-a-gemini-api-key`: *"The
CLI reads the credential only from `GEMINI_API_KEY` in the environment, and does
not load `.env` files"* and *"/logout has no effect because there is no stored
session to clear"*). Consequently, kaoiro reads the operator-provisioned `0600`
key file per turn and supplies the key to `agy acp` over ACP `authenticate`
`_meta.apiKey`, so it neither stores the key elsewhere nor sets `GEMINI_API_KEY`
for `agy acp`. `agy` itself sets that variable for the processes it starts; see
[Exposure to the processes `agy` starts](#exposure-to-the-processes-agy-starts).

Key excerpts checked on `2026-12-17` (UTC):

1. **Gemini API Additional Terms of Service** (`Effective March 23, 2026`, redirected to `https://aistudio.google.com/docs/terms` / `terms.md`):
   - **Developer-only / Regional Paid Services requirement**:
     > "Use of Google AI Studio and Gemini API is for developers building with Google AI models for professional or business purposes, not for consumer use."
     > "You may only access the Services (or make API Clients available to users) within an available region. **You may use only Paid Services when making API Clients available to users in the European Economic Area, Switzerland, or the United Kingdom.**"
   - **Unpaid Services training & human review**:
     > "When you use Unpaid Services, including, for example, Google AI Studio and the unpaid quota on Gemini API, Google uses the content you submit to the Services and any generated responses to provide, improve, and develop Google products and services and machine learning technologies..."
     > "To help with quality and improve our products, human reviewers may read, annotate, and process your API input and output... **Do not submit sensitive, confidential, or personal information to the Unpaid Services.**"
   - **Paid Services definition & processing**:
     > "Your access to Gemini API is a "Paid Service" only when accessing the API through a Cloud Project associated with an active billing account."
     > "When you use Paid Services, including, for example, the paid quota of the Gemini API, Google doesn't use your prompts (including associated system instructions, cached content, and files such as images, videos, or documents) or responses to improve our products, and will process your prompts and responses in accordance with the Data Processing Addendum for Products Where Google is a Data Processor."
   - **Agentic human confirmation**:
     > "You will not automatically bypass any requests for human confirmation." (As documented in [Antigravity tools and permissions](../../reference/engines/antigravity-tools-permissions.md), `agy`'s own mode enforces approvals and kaoiro does not guarantee confirmation gates for native modes.)
2. **Google Antigravity Additional Terms of Service & FAQ**:
   - **Section 6 (Permitted unmodified harness over ACP)**:
     > "However, running the unmodified Antigravity harness through its supported interfaces—such as wrapping it with a third-party user interface (e.g., via agent client protocol), calling it as a tool or subagent from another harness, using the Antigravity CLI in headless mode, or configuring it through supported customization and extension mechanisms (such as custom agents, MCP servers, skills, rules, hooks, plugins, or supported prompt extensions)—is permitted."
   - **FAQ, "Can I use third-party software ... with my Antigravity account?"** (third-party apps reaching Gemini models directly; this paragraph does not mention ACP, and the one that permits the unmodified harness over ACP does not mention an API key):
     > "If you don’t have a Google AI Ultra plan, you can subscribe on Google One, or connect directly to Gemini models using a Gemini API key from Google AI Studio or the Gemini Platform API."

| Source | Retrieved (UTC) | SHA-256 of raw response |
|---|---|---|
| [Gemini API Additional Terms](https://ai.google.dev/gemini-api/terms) (`terms.md`, 22,452 bytes) | `2026-12-17T07:21:39.223224+00:00` | `497c234d42c4755bf06e3ced9c61b123e0643f4e8305bd43c4fde89f0b0a9dc7` |
| [Antigravity Additional Terms](https://antigravity.google/terms) (140,648 bytes) | `2026-12-17T07:21:39.534825+00:00` | `6e2daa594e5678f57f894309311111560c1cd6f82bc61af6417dad79b0394716` |
| [Antigravity FAQ](https://antigravity.google/docs/faq/) (`faq.md`, 17,532 bytes) | `2026-12-17T07:21:39.625037+00:00` | `5102e83b7ac1ca267f7bd7a16d8c063e9cb947d76e3f0a3fe0a820f6e2292805` |

## Offline CLI & ACP behavior (`agy 1.5.32`, Linux x64)

Measured on `2026-12-17` UTC inside an offline network namespace (`unshare -r -n`,
loopback only), disposable `HOME` / `XDG_CONFIG_HOME`, synthetic dummy key
strings, and a local loopback HTTP mock (`GOOGLE_GEMINI_BASE_URL`). No real API
key or paid billing was used.

| Probe / ACP sequence | Settings / CLI flags | `GEMINI_API_KEY` env | Coexisting auth condition | Observed result |
|---|---|---|---|---|
| `agy acp`: `initialize` → `session/new` | None | Present (`dummy-env`) | `DBUS` blocked | `-32000 Authentication required` (env alone does not authenticate ACP without `authenticate` or `modelProvider: "gemini"`) |
| `agy acp`: `initialize` → `authenticate("gemini-api-key", { _meta: { apiKey } })` → `session/new` → `session/prompt` | None | Absent | `DBUS` blocked | Succeeds (`{}`), returns 25 Gemini models, delivers prompt with `x-goog-api-key` to loopback mock. `/proc/<pid>/environ` has no `GEMINI_API_KEY`; `~/.gemini/antigravity-cli/cache/acp-auth-state.json` is not created |
| Same `_meta.apiKey` sequence → `session/resume` → `session/prompt` | None | Absent | `DBUS` blocked | Succeeds on prior session ID, zero `cache/acp-auth-state.json` created |
| Subsequent process `session/resume` without `authenticate` | None | Absent | `DBUS` blocked | `-32000 Authentication required` (proving no persisted key state in `HOME`) |
| `_meta.apiKey` → `session/set_config_option("model", "claude-opus-5-5")` | None | Absent | `DBUS` blocked | `-32602 Unknown model ID: claude-opus-5-5` (stops as `antigravity_model_not_applied`) |
| `_meta.apiKey` with live host `DBUS` keyring (personal login present) | None | Absent | Host D-Bus active | `authenticate` overrides keyring, offers only the 25 Gemini models, calls loopback mock with `x-goog-api-key` |
| `agy acp --settings '{"modelProvider":"gemini"}'` | `--settings` | Present | `DBUS` blocked | Exit 1 (`acp` does not accept `--settings`) |
| `agy --settings '{"modelProvider":"gemini"}' models` | `--settings` | Dummy `kaoiro-probe-dummy` | Fake OAuth/ADC + host D-Bus | Exit 0, returns 25 Gemini models matching ACP `availableModels` with zero network requests |
| `agy --settings '{"modelProvider":"gemini"}' -p /hooks` | `--settings` | Dummy `kaoiro-probe-dummy` | Fake OAuth/ADC | Exit 0, returns JSON registered hooks |
| `agy --settings '{"modelProvider":"gemini"}' models` (no key) | `--settings` | Absent | Host D-Bus active | Exit 1 (`GEMINI_API_KEY environment variable is not set`), does not fall back to personal keyring |
| `agy usage --json` | `settings.json` `"gemini"` | Present | `DBUS` blocked | Exit 2 (`usage is not available with a Gemini API key`) |
| Loopback mock returning HTTP `401 UNAUTHENTICATED` on `session/prompt` | None | Absent (`_meta.apiKey`) | `DBUS` blocked | `agy acp` emits `agent_message_chunk` (`⚠ agent executor error: ... Error 401 ...`) and finishes `session/prompt` with `stopReason: "end_turn"` |
| Built `AntigravityHost` (`dist/host.js`) + `agy 1.5.32` (`danger-full-access`, `never`), turn 1 `session/new` + turn 2 `session/resume` | None (`0600` `api_key_file`) | Absent in `agy acp` | `DBUS` blocked | Both turns complete (`terminal: true`), 3 loopback HTTP calls carry matching `x-goog-api-key`, zero `cache/acp-auth-state.json` created, zero key bytes in host logs |

## Live endpoint (`agy 1.5.32`, Linux x64)

Measured once on `2026-12-17` (09:30 UTC) with the built wrapper at
`bfe5227904ca20738be139d5718cbe8d4bd2f828`, a real key supplied by the operator,
the model `gemini-3.6-flash-low`, a disposable `HOME`, no MCP server besides
kaoiro's own and no `GOOGLE_GEMINI_BASE_URL`. Each turn ran in a new wrapper
process and asked for a one-word reply.

| Turn | Outcome | `stopReason` | Input tokens (uncached) | From cache | Output tokens |
|---|---|---|---|---|---|
| 1, `session/new` | Replied as asked | `end_turn` | 10,822 | 0 | 1 |
| 2, `session/resume` of the same session | Replied as asked | `end_turn` | 2,288 | 8,780 | 1 |
| 3, `session/new` with a made-up key | Message chunk with HTTP `400`, no reply | `end_turn` | Not reported | Not reported | Not reported |

- No RPC error and no tool call occurred. In each turn, the key it used
  appeared 0 times in the envelopes for the server and in the process output. The
  real key appeared 0 times in the files left in the disposable directory. A
  rehearsal with a fake key repeated in the reply
  showed that the count finds one.
- For a new session `agy` also sends one short request to
  `gemini-3.1-flash-lite`. This was seen in the offline rehearsal, and its tokens
  are not reported.
- The two turns cost about USD 0.01 at the published prices. The cost of the
  `gemini-3.1-flash-lite` request is unknown, and the bill was not checked.

## Exposure to the processes `agy` starts

Measured on `2026-12-17` with `agy 1.5.32` (Linux x64, SHA-256
`810cd92324540c2299b72c291ff4fb10c2f688aa7cfbd4291be5ec030aec41a0`), a fake key
and the same offline setup. Each process recorded its own `GEMINI_API_KEY`.

| Process started by `agy acp` | After `authenticate` with `_meta.apiKey` |
|---|---|
| A command the agent runs (`run_command`) | Holds the key |
| A stdio MCP server given in `session/new` | Holds the key |
| An MCP server from the user's `mcp_config.json` | Started twice: without the key before `authenticate`, with it after |
| kaoiro's Stop hook (built wrapper) | Holds the key |
| Control: the user's MCP server when no key is given | No key |

- The first three rows and the control were measured on `agy` alone, without
  kaoiro. `agy acp` with the key in its environment, and `agy -p`, expose it to
  commands and MCP servers in the same way.
- `/proc/<pid>/environ` of `agy acp` does not show the key, because it holds only
  the environment the process started with. It is no evidence about the
  children.

## Unmeasured premises

- Cloud billing attribution of a real key, and the HTTP status for a revoked or
  expired one.
- Cross-method `session/resume` compatibility of real SQLite conversation DBs
  between personal/Cloud OAuth and Gemini API key sessions (beyond `-32602` for
  non-Gemini model slugs).
- Any of this on macOS, including the Keychain coexistence order for
  `--settings '{"modelProvider":"gemini"}'` and ACP `authenticate("gemini-api-key")`.
