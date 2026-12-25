---
title: Session capabilities contract
status: accepted
last_updated: 2026-12-25
description: The ext.session_capabilities shape, stamp timing, and per-engine advertised values.
---

# Session capabilities

#### `ext.session_capabilities` (2026-07-11, [ADR-0034](../../adr/0034-session-capabilities-advertisement.md) F1/F2)

An envelope field expressing feature availability per session. It absorbs
differences (auth mode, plan tier, wrapper implementation) that engine names
cannot represent.

- Shape (`SessionCapabilitiesExt`):
  - `supports_attachments: boolean` — whether attachments are accepted (false disables the Composer attach button and shows a “not supported in this session” tooltip).
  - `attachment_types?: ("image" | "text")[]` — optional attachment restriction. **Absent preserves legacy behavior with no type restriction**; when present, only listed types are allowed. SDK block names are not exposed. Codex advertises `supports_attachments: true, attachment_types: ["image"]`, limiting picker/paste/drop to images. Claude omits the field and accepts all
    legacy types. Muse derives its categories from native ACP prompt capabilities.
    `"text"` covers `text/*` and the application MIME types defined in
    [ADR-0034 F6][text-category]. Restricted Composer filtering uses the browser's
    reported MIME; a source file with an empty or unrecognized MIME is refused.
  - `supports_user_input_dialog: boolean` — availability of `ask_user_question`.
  - `user_input_modes?: string[]` — conditions when dialog firing is limited to a mode or sandbox (empty/absent = unconditional).
- **Stamp timing**: from the first `state_change` immediately after spawn (do not wait for a session-init event; Codex `thread.started` may not occur before the first turn, so waiting would show a false fail-closed default).
- Unstamped means conservatively “feature unavailable” (fail-closed); UI decisions use only this field, with two exceptions. While an envelope has no `session_capabilities` key, the rows that the server lists in `requests` for this agent on the current connection stand in for it ([channels](channels.md#action-needed-markers)): a listed `question` stays answerable, and a `permission_recovery` row gives the engine, launch limits and gate to the permission recovery prompts and to the sandbox, network and approval choices. A key with any value, null included, decides alone, and no other feature reads the list.
- `supports_model_switch: boolean` — whether mid-session `set_model` is accepted (phase 16, [ADR-0035](../../adr/0035-codex-model-catalog-and-mid-session-switch.md) F4).
- `supports_effort_switch: boolean` — whether mid-session `set_effort` is accepted. UI shows/hides model and effort selectors from each boolean, never from engine name (ADR-0034 F3).
- `supports_permission_switch?: boolean` — accepts the engine-neutral `set_permission` control and implements its synchronization/observation contract below. Absent or false means unsupported. Codex advertises true when the contract is implemented end to end; Claude does not implement runtime `set_permission`. This is independent of Claude's six-mode selector.
- `supports_permission_mode_switch?: boolean` — accepts the existing six-value `set_permission_mode` command. Claude advertises true from its first state_change, including an idle spawn/restore with no configured or observed permission_mode, and retains it after SDK metadata arrives. Codex and Antigravity advertise no legacy mode switch. This describes command availability, not the effective mode or fixed permission constraints. See [Claude mode switching](permission-state.md#claude-mode-switching) for the legacy compatibility rule and server admission.
- `supports_session_reset: boolean` / `session_reset_modes?: ("new" | "clear")[]` — whether the operator can run `session_reset` and which modes are available. This is separate from exposing the agent's `request_session_reset` tool, which the engines register behind per-call operator approval — Claude through canUseTool, Codex through the wrapper-side gate inside the bridge tool call (ADR-0043, 2026-09-14 amendment), Grok and Muse through a wrapper-side gate on every call (Antigravity also requires per-call approval). The same advertisement gates an agent as the **target** of a director's `request_peer_session_reset` ([ADR-0068](../../adr/0068-director-requested-peer-session-reset.md)): `false` answers `unsupported_session_reset` to the director as it does to the operator.
- `supports_context_usage: boolean` — whether this session provides an authoritative context-window snapshot in `ext.context` (phase 21, [ADR-0040](../../adr/0040-context-usage-capability.md)). UI has three states:
  - **absent** — the wrapper did not stamp a capability; hide the context row rather than treating it as unsupported.
  - **explicit `false`** — adapter cannot provide a context snapshot; show “unsupported”.
  - **explicit `true`** — adapter promises to stamp `ext.context`; show a meter when it arrives and a loading placeholder before then.
- Claude is `true`: SDK `getContextUsage()` can return exact `totalTokens`/`maxTokens`/`percentage` (best-effort even immediately after init; failures leave “loading”). Codex app-server is `true`: it publishes a qualified native response snapshot and omits `ext.context` while the reading is unknown. See [app-server events](../engines/codex-app-server-events.md). Antigravity is `true`: see [its context usage](../engines/antigravity-events.md#context-usage).

- **Stamp timing**: **from the first state_change** directly after spawn (do not
  wait for a session_init-equivalent event). Codex stamps static capabilities
  before lazy app-server thread setup. Waiting for thread setup would make a newly started Codex agent display falsely as
  “no capability” under the fail-closed default. Claude also stamps from its first
  state_change for symmetry.
- **UI decision principle**: The UI must not determine capability from the
  engine name (`ext.engine`) (review prohibition,
  [ADR-0034](../../adr/0034-session-capabilities-advertisement.md) F3). Look only
  at boolean / conditional arrays in `ext.session_capabilities`, apart from the
  listed rows described above.
- **Current advertised values**:
  - `wrapper/claude-code`: `supports_attachments: true` /
    `supports_user_input_dialog: true` (unconditional; omit
    `attachment_types` = no type restriction)
  - `wrapper/codex`: `supports_attachments: true` /
    `attachment_types: ["image"]` / `supports_user_input_dialog: true`. The UI
    limits picker / paste / drop to images (changed from the original planned
    `false` when attachments were added in phase-14)
  - `wrapper/antigravity`: question dialogs and turn-boundary model switching
    are available. Attachments, independent effort switching, context usage,
    and legacy permission mode switching are unavailable. It advertises
    [permission switching](../engines/antigravity-tools-permissions.md#constraints)
    after negotiation. Reset starts unavailable on each wrapper launch.
    It advertises `new` and `clear` after ACP model verification and a
    permission-sync observation. The server also validates the saved
    [model and raw permission snapshot](../inter-agent/session-tools.md#request_session_reset-phase-28-c2)
    at reset admission.
  - `wrapper/grok`: `supports_session_reset: true` /
    `session_reset_modes: ["new", "clear"]` (unconditional,
    [issue #658](https://github.com/sakuraiyuta/kaoiro/issues/658); both modes
    drive the same fresh relaunch — see the
    [engine reference](../engines/grok-acp.md#session-reset)) /
    `supports_attachments: true` (unconditional; omit `attachment_types` = no
    type restriction,
    [issue #1143](https://github.com/sakuraiyuta/kaoiro/issues/1143)). See the
    [Grok capabilities](../engines/grok-acp.md#capabilities) for switching,
    context, cold resume and display history.
  - `wrapper/muse`: `supports_attachments: false` /
    `attachment_types: []` until ready. On the first ready state, strict
    `true` ACP flags `image` and `embeddedContext` enable the `image` and
    `text` categories respectively. `supports_attachments` is true if
    at least one category is enabled. Muse also advertises reset modes
    `new` and `clear`; its own reset request requires operator approval. See
    [Muse session reset](../engines/muse-acp.md#session-reset).
- **`supports_model_switch` / `supports_effort_switch`** (implemented in
  phase-16, 2026-07-13, [ADR-0035](../../adr/0035-codex-model-catalog-and-mid-session-switch.md)
  F4): Advertise whether `set_model` / `set_effort` are accepted mid-session.
  Claude's model switch is always `true`; its effort switch is `true` when the
  active model has effort levels. Codex is `true` when
  the catalog resolver can return `EngineModelInfo[]` (auth mode and plan are
  known), and `false` when unknown / the catalog is empty. The engine updates
  the advertisement whenever catalog / auth mode changes.
- **`supports_permission_switch` / `permission_switch_axes`**: Codex advertises
  runtime permission selection after permission-sync negotiation. Its
  `permission_switch_axes` is present only
  with the approval opt-in:
  `approval: {max: "never", values: ["untrusted", "on-request", "never"]}`,
  with sandbox and network at their most permissive ceiling
  ([ADR-0064](../../adr/0064-codex-app-server-approval-requests.md)). `values`
  is optional; see [permission changes](permission-requests.md#permission-changes-at-an-execution-boundary).

The server's wrapper-channel join reply includes `conversation_tools: "v1"`
when it supports [agent conversation RPCs](../inter-agent/conversations.md#agent-conversation-tools-issue-382).
Wrappers re-evaluate support on each join.

## Related protocol topics

See [Protocol documentation](../../README.md#protocol-documentation) for the
full topic index.

- [Envelope contract](envelope.md).
- [Model and effort state](model-effort.md).
- [Session lifecycle](session-lifecycle.md).

## Input-bound inter-agent replies

See [the reply-basis contract](../inter-agent/reply-basis.md) for negotiated protection, native tool origin binding, inline recovery, and the staged rollout boundary.

[text-category]: ../../adr/0034-session-capabilities-advertisement.md#1303-addendum-2026-11-28-text-attachment-category
