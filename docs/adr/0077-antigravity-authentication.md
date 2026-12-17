---
title: Declare Antigravity authentication before launch
status: accepted
date: 2026-11-22
related_adrs: [57]
---

# ADR-0077 — Declare Antigravity authentication before launch

## Decision

The runner requires an explicit Google Cloud authentication method before
launching an Antigravity wrapper or requesting its model catalog. Personal
sign-in and AI Studio keys are outside the supported methods.
The operator chose Cloud ADC and sign-in with a selected Google Cloud project
in [issue #1181](https://github.com/sakuraiyuta/kaoiro/issues/1181).
The [Antigravity Additional Terms](https://antigravity.google/terms) restrict
access through third-party software and distinguish administrator-governed
Cloud offerings. The operator deferred AI Studio key support pending
clarification of the business API key provision.

The Antigravity team confirmed this boundary in
[antigravity-cli#1802](https://github.com/google-antigravity/antigravity-cli/issues/1802#issuecomment-7276404256)
(2026-11-30). A setup where another agent sends prompts to `agy acp` is not
supported on a consumer personal sign-in. Google Cloud credentials or a
Gemini API key remain the supported path, and no consumer-plan exception is
committed. The record is on
[issue #1261](https://github.com/sakuraiyuta/kaoiro/issues/1261), and Gemini
API key support stays deferred in
[issue #1333](https://github.com/sakuraiyuta/kaoiro/issues/1333).

## Consequences

The runner checks the declaration, environment markers and accessibility of
the ADC source. It does not open credentials or infer the account or project.
Project-selected sign-in is an operator declaration: the runner cannot
distinguish it from a cached personal sign-in. The same limit applies to the
model catalog probe. Credential precedence with both sign-ins present has
not been measured. See the [measurement](../evidence/antigravity/agy-1.5.14-authentication.md)
and [host setup](../operations/runner-install.md#antigravity-authentication).

The check applies to each new wrapper. A refused restart retains its existing
child, which can still start engine processes. Stop that agent explicitly
when withdrawing authorization. A refused automatic crash restart has no
request to correlate and reports the diagnostic in the runner journal.
The separate version probe remains available.

## Amendment, 2026-12-01

The operator approved explicit `personal-sign-in` for a deployment used
only by the individual subscriber ([issue #1335][opt-in]). The decision
uses the revised Section 6 and FAQ. It preserves the requirement for a
declaration and leaves the two Cloud methods intact. kaoiro delegates
login to the official CLI and cannot identify the payer or enforce
subscriber-only access. See the [terms and authentication evidence][evidence]
and the [setup procedure](../operations/runner-install.md#antigravity-authentication).

## Amendment, 2026-12-17: gemini-api-key

The operator approved explicit `gemini-api-key` support ([issue #1333][issue-1333])
for Gemini API keys such as those from Google AI Studio. Keys for Google Cloud
Express Mode or Agent Platform are not covered:

- **Single `0600` file source, env rejected across all methods**: declare
  `"auth": "gemini-api-key"` together with an absolute path `antigravity.api_key_file`
  pointing to an owned `0600` regular file holding a single-line API key.
  `GEMINI_API_KEY` in the runner environment remains refused across all four
  authentication methods (`"unset GEMINI_API_KEY (use antigravity.api_key_file instead)"`
  when `gemini-api-key` is selected); `api_key_file` is refused under the other
  three methods. Cloud ADC variables (`AGY_ADC_AUTH=true` and non-empty
  `GOOGLE_APPLICATION_CREDENTIALS`) are mutually excluded just as for
  `personal-sign-in`.
- **Path relay and descriptor-checked reads**: `runner` passes only the
  validated `antigravity_api_key_file` path through `WrapperConfig` (never
  accepted from server payloads) and never exports `GEMINI_API_KEY` into the
  wrapper or sibling engine environments. Before stopping an existing wrapper on
  `spawn`, `restart`, `switch_session`, or `reset`, `#launchRefusal` calls the
  shared `readAntigravityApiKey` helper, which opens the file once with
  `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` and checks `fstatSync(fd)` (`isFile()`,
  owner UID, `(mode & 0o077) === 0`, `0 < size <= 4096`) before reading,
  omitting file contents from any error output.
- **ACP `_meta.apiKey` per turn and placeholder probes**: at each turn's
  `Host.#start`, the wrapper re-reads `antigravity_api_key_file` (failing
  closed as `antigravity_auth_required` without exposing contents), omits
  `GEMINI_API_KEY` from `agy acp`'s child environment, and authenticates after
  `initialize` and before `session/new` or `session/resume` via
  `authenticate("gemini-api-key", { _meta: { apiKey } })`. Non-ACP subcommands
  (`agy models` and `agy -p /hooks`) receive `--settings '{"modelProvider":"gemini"}'`
  and the fixed non-secret placeholder `GEMINI_API_KEY="kaoiro-probe-dummy"` so
  global MCP servers started during probes never inherit the real key. On `agy
  1.5.32`, `_meta.apiKey` overrides existing keyring/ADC state and does not
  persist `cache/acp-auth-state.json`.
- **`agy` passes the key on during a conversation**: after `authenticate`, `agy`
  1.5.32 exports the key as `GEMINI_API_KEY` to the commands, hooks and MCP
  servers it starts, with or without kaoiro. The operator decided that an
  exposure caused by the CLI gets a warning to users
  ([setup](../operations/runner-install.md#antigravity-authentication),
  [security boundaries](../architecture/security-boundaries.md)) and one caused
  by kaoiro gets fixed. kaoiro therefore masks the key in the `agy` error text
  it reports as `error_detail` or `switch_error.reason`. Conversation text, which
  includes the model endpoint errors `agy` writes as a message, is not masked.
- **Terms and operational limits**: `agy usage --json` is unsupported with an
  API key (`antigravity_usage_read` stays limited to `personal-sign-in`), and only
  Gemini models are available. Under the Gemini API Additional Terms, clients
  made available to users in the EEA, Switzerland, or the UK and workloads
  containing sensitive, confidential, or personal information require Paid
  Services (`Unpaid Services` allow product improvement and human review).
  Antigravity Section 6 and the FAQ permit running the unmodified harness over
  ACP. A different FAQ paragraph names a Gemini API key as a way for third-party
  apps to connect directly to Gemini models; neither source mentions the key
  together with ACP. When switching an agent across auth
  methods, run `session_reset` (`new`) or switch to a compatible Gemini model, as
  non-Gemini models are rejected (`-32602`). Approval enforcement remains governed
  by `agy`'s native mode, and invalid API keys fail during conversation turns
  with a message chunk that carries the upstream HTTP error, such as 400 or 401
  (`stopReason: "end_turn"`). See the
  [Gemini API key evidence note][gemini-evidence].

[opt-in]: https://github.com/sakuraiyuta/kaoiro/issues/1335#issuecomment-7314027623
[evidence]: ../evidence/antigravity/personal-sign-in.md
[gemini-evidence]: ../evidence/antigravity/gemini-api-key.md
[issue-1333]: https://github.com/sakuraiyuta/kaoiro/issues/1333
