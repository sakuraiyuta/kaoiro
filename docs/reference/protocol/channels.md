---
title: Channels and directional messages
status: accepted
last_updated: 2027-01-02
description: Wrapper/server/client/runner channel events by direction, and the client's Phoenix Channels transport contract.
---

# Channels and directional messages

## Directional message types (v0 settled)

Channel event names and contents. Topics are `wrapper:<agent_id>` for wrappers and
`agents:lobby` for clients.

Before sending JSON, wrappers and runners replace each unpaired UTF-16
surrogate in a key or value with U+FFFD. Valid pairs, literal backslashes
and binary frames are unchanged. On all three sockets, Phoenix V1 and V2
decoder errors and invalid header text (including invalid UTF-8) cause
the server to drop only that frame without replying. The connection and
channel joins remain open. The server logs one line with the socket type,
byte count, error position if known and a single joined topic if available.
It omits the frame contents. Transport size and parser memory limits still apply.

An inbound name or payload shape that no clause accepts replies `{reason: "unknown_event"}`, runs nothing, and keeps the channel joined (agents: `missing_agent_id` for a non-map payload, which logs nothing). Each push that reaches the last clause logs the bounded event name at debug level for viewers on `agents:lobby` and warning level otherwise. The message omits the payload. There is no rate limit ([issue #146](https://github.com/sakuraiyuta/kaoiro/issues/146)).

**For the client → server, server → wrapper, and server → runner rows completed in stage 1,
`version` is a common flat outer key and is not repeated in each payload column**
([ADR-0015](../../adr/0015-protocol-version-stamping.md)); this is the same treatment as not
repeating envelope outer keys in every `type` row. A row explicitly mentioning `version`
does so only for a producer/domain-specific note; omission does not mean the stamp is absent.
The complete coverage and the permanent `attach_chunk` exception are normative in the
"version inventory" below.

| Direction | Event | Contents |
|---|---|---|
| wrapper → server | `envelope` | Full envelope. Accepted `inter_agent_message` replies carry `ingress_stamp: [us, seq]`, the same server-owned `delivery_authority` as the relayed payload, optional `work` and `work_control_result`, and `delivery.advisory` (`recipient_state`, `granted`, optional `downgrade`, `mechanism`, `unresolved_count`, `guidance: "accepted; do not resend"`). `unresolved_count` excludes submitted or retired entries above an earlier unresolved sequence; it is not the gap between issued and acknowledged sequence numbers. `mechanism` is `queue`, `fold`, `cut`, `steer`, `hook`, or `unknown`; receivers treat an unrecognized value as `unknown`. A receipt hit rejects with `work_operation_deduplicated`, `send_not_attempted: true`, stored `work_control_result` and delivery knowledge (`recorded`, `not_recorded`, or `unknown`), with no ingress stamp. An unknown work outcome rejects with `work_outcome_unknown`, `send_not_attempted: true`, and `details.operation_id` for an operation, or `details.work_id` and `details.conversation_id` for ordinary-message linking without an operation ID, also with no ingress stamp. A timed-out link may still commit; message delivery has not started. The tool projects these details beside `error` and directs ordinary sends to inspect work links rather than query an operation receipt. Other envelope types receive an empty reply. Causal ordering follows [directory event contracts](../../reference/inter-agent/directory.md#event-contracts); sidecar recording uses [ADR-0051](../../adr/0051-history-restart-resilience.md). |
| wrapper → server | `delivery_ack` | `{ delivery_seq: positive integer }`, the SDK-dispatch confirmation watermark. The server checks the current binding owner and generation. Duplicate or future values leave the watermark unchanged. |
| wrapper → server | `delivery_stage` | ADR-0063 negotiated v1: `{version: "0", incarnation, generation, delivery_seq, stage, mode?, handoff?, evidence?, reason?, yield_disposition?, at}`. `stage` is `queued`, `submitted`, `included`, `settled`, or `unknown`; the server records `accepted` and `lost`, and returns `expired` on query. Codex steer handoffs are `turn_steer_accepted`, `turn_steer_item_observed`, and `turn_steer_write_uncertain`; eligible unknown reports resolve a gap as uncertainty, not loss. `yield_disposition` is set once. The current owner and ledger identity are checked before recording. |
| wrapper → server | `yield_claim` | `{version: "0", incarnation, generation, yield_token, conversation_id, turn_number, work_id, authority_epoch}`. The serialized server decision returns `{granted: true, repeated?}` or `{granted: false, reason}`; a stale owner receives `stale_channel`. |
| wrapper → server | `work_transfer_ack` | Retired sender control; current wrappers do not emit it. The server retains the explicit error reply `{reason: "unsupported_work_operation"}` indefinitely for v1 compatibility; no removal is planned. |
| wrapper → server | `work_op_result_request` | `{version: "0", operation_id}`; reads the caller's receipt, `unknown_operation`, or `operation_id_expired`. |
| wrapper → server | `work_status_request` | `{version: "0", work_id?}`. Lists non-terminal work with `pending_transfers: []`, or reads a named full record for a director, assignee or operator. Legacy values can remain in the record but grant no access. A payload that is not an object receives `invalid_payload`. |
| wrapper → server | `work_check_request` | Retired sender control; current wrappers do not emit it. The server retains the explicit error reply `{reason: "unsupported_work_operation"}` indefinitely for v1 compatibility; no removal is planned. |
| wrapper → server | [`sheet_target` / `report_state` / `put_panel`](#wrapper-state-sheets) | Read the caller's target and revision or replace its own report or panel. Panels also require `panels: "v1"`. Requires the declared and echoed `state_sheet: "v1"`. |
| wrapper → server | [`operator_question_ask` / `operator_question_revise` / `operator_question_withdraw` / `operator_question_read` / `operator_question_claim` / `operator_question_accepted`](../inter-agent/operator-questions.md#wrapper-channel) | Claude Code and Codex app-server declare `operator_questions: "v1"` and require the server echo. Only the bound agent can use its questions. Exchanges and ordered answers require a separate `operator_question_exchanges: "v1"` echo. |
| server → wrapper | [`operator_question_waiting`](../inter-agent/operator-questions.md#wrapper-channel) | Version only. Check for a kept answer or counter-question at the next input opportunity. |
| wrapper → server | `wrapper_build_info` | `{ build_revision, build_dirty, build_version, build_channel, build_branch? }` reports the wrapper artifact immediately after each successful channel join. The server derives `agent_id` from the topic, validates the complete identity pair, keeps only the latest connected value, and broadcasts it to operator-capable clients. `build_version` is `"unknown"`, `"untagged"`, legacy `YYYY.M.PATCH`, or calendar-valid `YYYY.MM.DD.N` (zero-padded month/day, positive N up to 999999). The flat protocol `version` is added by the wrapper control-event funnel. |
| wrapper → server | `delivery_status_request` | `{conversation_id?, turn_number?}`; without a message pair, reads the sender's ledger watermark. With a pair, reads the sender-authorized stage set or `expired`. Absence of a watermark means unknown. |
| wrapper → server | `delivery_resync` | `{generation, request_id, cutoff, missing_ranges}` retires a bounded page of missing sequences under the current channel owner and generation. The join reply echoes `delivery_resync: "skip-v1"`. The resync reply echoes `request_id` and `skipped_ranges` with post-skip `delivery`; errors are `invalid_delivery_resync` or `stale_delivery_owner`. Version remains `"0"`. See [gap recovery](../../reference/inter-agent/delivery.md#negotiated-gap-recovery). |
| wrapper → server | `history_reset` | `{ replay_id }` starts replay. Use the server ID when the join verdict requires replay, otherwise a legacy wrapper ID. Clear display projection, retain IA for `replay_ia`, and acknowledge an absent entry as no-op ([ADR-0051](../../adr/0051-history-restart-resilience.md), [ADR-0014](../../adr/0014-session-resume-and-restore.md)). |
| wrapper → server | `history_replay_complete` | `{ replay_id }` follows the final JSONL/sidecar row. The server broadcasts it and CAS-transitions matching in-flight hydration ([ADR-0051](../../adr/0051-history-restart-resilience.md)). |
| wrapper → server | `replay_ia` | `{ replay_id, items: [{ envelope, ingress_stamp }] }` restores one pane from the sidecar. Bind to the topic agent, upsert only that pane, reject stale/malformed stamps, and broadcast `history_replay_envelope`; operator-only ([ADR-0051](../../adr/0051-history-restart-resilience.md)). |
| wrapper → server | `directory_request` | `{include_self?: true}` requests the peer directory, with the caller's [own row](../../reference/inter-agent/directory.md#the-callers-own-row) marked `self: true` only for a literal `true`; `{scope: "self"}` requests only `{self: {agent_id, display_name?}}`, bound to the authenticated wrapper socket. The self view shares peer name authority, omits unknown names, and returns `self_identity_too_large` if its encoded reply exceeds the frame budget. An explicit scope other than `"self"` returns `unsupported_scope`; legacy servers ignore scope and return the ordinary directory. For an ordinary request, the server allow-lists AgentStates, merges AgentDirectory-only disconnected entries, and then removes the sending wrapper's entry once, unless it asked for its own row and this connection reported the stored envelope. It replies with `{ agents: [...], users: [...] }` only when the complete production JSON reply fits the transport frame budget; otherwise its Phoenix error body is `{ reason: "directory_too_large" }`. It never returns a partial directory, so a wrapper cannot use incomplete data for peer name resolution. If a directory store does not answer, either scope returns `directory_unavailable`; the server log identifies the store, but the reply does not, and the request can be retried. Projection rules are normative in [peer directory](../../reference/inter-agent/directory.md). |
| wrapper → server | `status_line_set` | `{ version, text }` writes the caller's own status line (the agent id is the socket's; a payload id is never read). A supporting server advertises `status_line: "v1"` in the wrapper join reply, and the wrapper sends `status_line_set` only on a current supporting join (including after reconnect or rollback), otherwise returning wrapper-side `not_connected` or `status_line_unsupported` without pushing. Reply `{ status_line: { bytes, truncated, updated_at } }`, or `{ status_line: null }` for a clear; server errors `invalid_status_line`, `status_line_invalid_characters`, `status_line_too_large` (`max_bytes`, `bytes`) and `status_line_unavailable` ([status line](../inter-agent/status-line.md#writing-a-line)). |
| wrapper → server | `status_line_get` | `{ version, agent_id }` reads another agent's full latest line for `read_status_line`, under the `directory_request` membership rule. Shares the `status_line: "v1"` join capability requirement and wrapper-side `not_connected` / `status_line_unsupported` errors with `status_line_set`. Reply `{ agent_id, text, bytes, updated_at }` or `{ agent_id, status_line: null }`; server errors `invalid_agent_id`, `missing_agent_id`, `unknown_agent` and `status_line_unavailable`. |
| server → client | `snapshot` | `{ agents: { <agent_id>: envelope }, snapshot_incomplete?: true }` is pushed after join. The TransportLimits-bounded projection marks omission with `snapshot_incomplete`; compact entries may lose display-only fields while control state is unchanged. |
| server → client | `task_snapshot` | `{ tasks: { <agent_id>: { <task_id>: envelope } } }` is the active subagent/workflow set, separate from agents. Viewer joins always receive `tasks: {}` ([ADR-0048](../../adr/0048-task-aggregation-delivery.md)). |
| server → client | `delivery_snapshot` | `{ deliveries: { <agent_id>: { issued_seq, acked_seq, pending_since?, lost_count?, last_loss?, uncertain_count?, last_uncertain? } }, snapshot_incomplete?: true }` reports recipient-local confirmation gaps, not a resend queue; `uncertain_count` and `last_uncertain` persist for the ledger lifetime, while `lost_count` and `last_loss` reset on delivery-generation change (`InterAgentDeliveryStatus`). Connected or gapped entries are prioritized; viewers receive `{ deliveries: {} }` ([ADR-0048](../../adr/0048-task-aggregation-delivery.md)). |
| server → client | `delivery_status` | `{ agent_id, delivery?: { issued_seq, acked_seq, pending_since?, lost_count?, last_loss?, uncertain_count?, last_uncertain? } }` reports a ledger update; capability loss omits `delivery`. Operator-only. |
| server → client | `wrapper_build_info` | Join snapshot is `{ builds: { "<agent_id>": { build_revision, build_dirty, build_version, build_channel, build_branch? } }, build_info_incomplete?: true }`; live update is the same flat identity plus `agent_id`, and disconnect is `{ agent_id, cleared: true }`. Only currently connected wrappers appear in the snapshot. `build_info_incomplete: true` means the join snapshot omits one or more complete entries to fit the transport frame budget; live update semantics are unchanged. Operator-only. |
| server → client | `envelope` | The complete envelope, broadcast on each state change. |
| server → client | `history` | `{ agents: { "<pane_agent_id>": [...] }, clear_watermarks: { ... }, history_projection: "per-pane-v1", projection_epoch, history_incomplete?: true }` is pushed after join. The server sends history separately for each pane: a retained inter-agent row appears once in each participating pane where it remains visible, so a clear on one pane does not hide the row in the other. The bundled dashboard does not read `history_projection` and merges every `history` push as per-pane; the server still sends it for tabs opened before an update. `history_incomplete: true` means one or more oldest history entries or clear-watermark entries were omitted to fit the transport frame budget. Each retained pane remains chronological and contains a newest suffix; it does not alter the server's history or clear-watermark state. Operator-only. |
| server → client | `directory` | `{ entries: { "<agent_id>": { ... } }, directory_incomplete?: true }` is pushed after join and after a rename. Each entry may include `first_registered_at_ms` (server Unix milliseconds at the first spawn registration for the ID, null or absent if unknown). `directory_incomplete: true` means complete directory entries were omitted to fit the transport frame budget; it does not change the directory state used by wrapper peer-name resolution. Operator-only. |
| server → client | `agent_registered` | Operator/admin only. `{ version: "0", agent_id, first_registered_at_ms }` on first registration, before room placement or runner dispatch. |
| server → client | `status_line_snapshot` | `{ agents: { <agent_id>: row }, snapshot_incomplete?: true }` is pushed after the closed set of join snapshot frames (it is not one of them). Operators receive every row; a viewer receives the rows of agents in its own role-filtered snapshot. A row is `{ seq, head, truncated, bytes, updated_at }`, or `{ seq, cleared: true, updated_at }` for a clear. `snapshot_incomplete: true` with an empty map means the store is unavailable or the frame was too large ([status line](../inter-agent/status-line.md#wire-forms-for-dashboard-clients)). |
| server → client | `status_line` | A row plus `agent_id`, on each committed write or clear, and again when an agent becomes visible to a viewer. Filtered per recipient by the visibility rule. A client applies it only when `(updated_at, seq)` is newer than the row it holds. |
| server → client | `status_line_settings` | `{ retention, source, min, max }`: the change log retention in force. Operators and admins only; pushed on join, after a retention change and when the store restarts. |
| server → client | [`operator_questions_snapshot` / `operator_question_changed`](../inter-agent/operator-questions.md) | Operators and admins receive the complete list or an outage, then one row and removed IDs per change. |
| server → client | [`matters_snapshot`](../inter-agent/matters.md) | Operators and admins receive the complete open list or an unavailable indication on join, owner startup and changes. |
| server → client | [`state_sheet_snapshot` / `state_sheet_changed` / `panel_changed` / `state_sheet_reset`](#state-sheets) | Private baselines, updates and availability for operators and admins. |
| server → client | `rooms_snapshot` | `{ rooms: [{ id, name, created_at_ms?, representative_agent_id? }], memberships: { <agent_id>: <room_id> }, snapshot_incomplete?: true }` is pushed after the join snapshot frames and after every room change ([rooms](../inter-agent/rooms.md)). `rooms` lists every room, the lobby first (`name: null` until renamed). Only operators and admins get creation times (Unix ms, null or absent if unknown) and representative IDs (null for none, absent for unknown). An operator receives the membership of every live and directory-only agent, a viewer only of the agents in its own role-filtered snapshot. Memberships are cut to the transport frame budget and then marked `snapshot_incomplete: true`; a missing membership means unknown, not the lobby. Not pushed at join while the rooms cannot be read. |
| server → client | `open_conversations_snapshot` | `{ conversations: [{ participants, turns, tokens, started_at }], snapshot_incomplete?: true }`, the same shape for every role ([issue #536](https://github.com/sakuraiyuta/kaoiro/issues/536)). Only open conversations, newest first, without any id. An operator receives those among live and directory-only agents; a viewer only those whose participants are all agents it may see: the set `rooms_snapshot` is built from, before the frame budget cuts it. An id can therefore be one that the size-limited `snapshot` or `rooms_snapshot` left out. Pushed after the join frames, then compared once a second and sent again only when it changed. `snapshot_incomplete: true` means that rows are missing: more than 200 were visible, the frame budget was reached, or a store did not answer (the list is then empty until a later comparison; the conversation store is waited for one second at most). |
| server → client | `history_cleared` | `{ agent_id, session_id, clear_watermark }` follows operator `clear_history` and filters non-IA rows by session and IA rows by watermark. `/new` and `/clear` use session-reset lifecycle events instead. Missing start points warn and leave the watermark unchanged; operator-only. |
| server → client | `history_reset` | `{ agent_id, preserve_inter_agent: boolean, replay_id? }` is sent only for replay reconstruction. The bundled dashboard clears the agent's whole pane, inter-agent rows included, and the replay restores them through `replay_ia`; it does not read `preserve_inter_agent`. The server still sends it explicitly as `false` for tabs opened before an update. `/new` and `/clear` do not use this event. Operator-only ([ADR-0051](../../adr/0051-history-restart-resilience.md)). |
| server → client | `history_replay_complete` | `{ agent_id, replay_id }` marks the resume JSONL replay boundary; matching rows are excluded from new-message animation. Operator-only. |
| server → client | `history_replay_envelope` | `{ pane_agent_id, envelope }` delivers one restored IA row to the named pane only; it must not fan out by `agent_id ∪ payload.to` ([ADR-0051](../../adr/0051-history-restart-resilience.md), [IA sidecar and display restoration](../storage/inter-agent-sidecar.md)). Operator-only. |
| server → client | `agent_deleted` | `{ agent_id }` follows successful deletion and removes the agent from grid and display logs; viewers receive it for grid consistency ([ADR-0021](../../adr/0021-role-information-disclosure-policy.md)). |
| client → server | `attach_open` | `{ agent_id, upload_id, filename, mime, size, chunks }` announces an attachment. Operator-only; upload IDs are client-assigned and relayed to the wrapper, with unknown agents rejected. See the file-upload wire section. |
| client → server | `attach_chunk` | Binary V2 frame `<u32 upload_id_len><upload_id utf8><u32 chunk_index><chunk_bytes>`, relayed opaquely to the wrapper. This is the permanent `version` carve-out because no JSON object exists. |
| client → server | `attach_close` | `{ agent_id, upload_id }` completes one upload (optional chunk-complete acknowledgement). Operator-only; wrapper validates MIME, size, count, and TTL. |
| client → server | `instruction` | `{ agent_id, text, attachment_ids? }` is relayed without interpretation to a live agent; a known agent that is disconnected or in a planned wrapper cycle is refused with `agent_unavailable` ([reply contract](#instruction-recipient)). The wrapper renders completed uploads as SDK content blocks and rejects unknown agents or invalid attachments ([attachment wire contract](attachments.md), [ADR-0025](../../adr/0025-file-upload-wire-and-wrapper-rendering.md)). |
| client → server | `permission_decision` | `{ agent_id, request_id, allow, message?, remember? }`, operator-only. The optional [session offer ID](permission-requests.md#remembering-a-tool-approval) is a 1–64 byte string. |
| client → server | [`clear_action_marker`](#action-needed-markers) | `{ version, agent_id, id }` clears one manual marker. Operator/admin only. |
| client → server | `question_response` | `{ agent_id, request_id, answers, cancelled? }`, operator-only relay matched to AskUserQuestion; `cancelled` denies and answers use option labels ([ADR-0027](../../adr/0027-askuserquestion-envelope.md)). |
| client → server | `interrupt` | `{ agent_id }` requests an operator-only turn interrupt. Relay is fire-and-forget; SDK returns an error result and the wrapper drops pending upload bytes, emitting `attach_rejected{reason="interrupted"}` ([ADR-0025](../../adr/0025-file-upload-wire-and-wrapper-rendering.md)). |
| client → server | `set_model` | `{ agent_id, model }` selects an `ext.models[].value` alias and is relayed fire-and-forget; unknown agents are rejected (#54, [ADR-0020](../../adr/0020-dashboard-battery-included-client.md)). |
| client → server | `set_effort` | `{ agent_id, effort }` selects one of the model's `effort_levels` and is relayed fire-and-forget; unknown agents are rejected (#54, [ADR-0020](../../adr/0020-dashboard-battery-included-client.md), [ADR-0035](../../adr/0035-codex-model-catalog-and-mid-session-switch.md)). |
| client → server | `refresh_models` | `{ agent_id, request_id }` asks the wrapper to retry its supported-model catalog fetch ([ADR-0037](../../adr/0037-claude-model-catalog-live-refresh.md) F6). The server relays `request_id` unchanged, and the wrapper echoes it on `refresh_models_result` ([ADR-0039](../../adr/0039-engine-catalog-live-probe.md) F9 v2). An unknown agent is rejected with `unknown_agent`; when the agent has no connected wrapper, the relay reaches nobody and no `refresh_models_result` arrives. It rejects while `session_reset` is pending. |
| client → server | `set_permission_mode` | `{ agent_id, mode }` relays and saves a six-value SDK mode for a known agent whose mode axis is established. For an eligible disconnected agent, the saved choice is for the next launch. Unsupported mode axes return `unsupported_permission_switch`. Unknown mode/agent returns `invalid value: mode` / `unknown_agent`. See [mode-axis admission](permission-state.md#claude-mode-switching) ([#1271](https://github.com/sakuraiyuta/kaoiro/issues/1271)). |
| client → server | `set_permission` | `{ version, agent_id, sandbox?, network_access?, approval? }`; operator-only non-empty patch. `approval` is accepted only when the session advertises it mutable in `permission_switch_axes` (Antigravity, issue #359; opted-in Codex app-server, ADR-0064); each axis is clamped to its launch ceiling and, for approval, to `values` when advertised. Persists requested raw configuration and returns `{revision, status:"pending", requested}`; see [permission changes](permission-requests.md#permission-changes-at-an-execution-boundary). |
| client → server | [`get_restore_cwd`](#restore-directory) | Operator/admin only. Read the saved launch directory for one agent. |
| client → server | `status_line_history` | `{ version, agent_id }` returns `{ entries }`, the agent's status line change log, newest first, with the full text of each entry (`null` for a clear). Viewers, operators and admins; a viewer reaches only an agent in its own role-filtered snapshot, and a hidden and a nonexistent id both return `unknown_agent`. A reply over the transport budget is `status_line_history_too_large` ([status line](../inter-agent/status-line.md#wire-forms-for-dashboard-clients)). |
| client → server | `set_status_line_retention` | `{ version, retention }` sets how many entries of each agent's change log are kept (1 to 100). Operator-only, persisted, and applied to every agent at once; an out-of-range value, a non-integer or an absent key returns `invalid_status_line_retention`. The reply is `{ retention, source, min, max }`. |
| client → server | `clear_status_line` | `{ version, agent_id }` clears the agent's current status line and erases its change log, leaving one stamped clear entry (no-op when absent; `unknown_agent` when both absent and unknown). Operator/admin only ([status line](../inter-agent/status-line.md#operator-erase), [issue #519](https://github.com/sakuraiyuta/kaoiro/issues/519)). |
| client → server | `clear_history` | `{ agent_id }` purges prior-session display logs from the server ring buffer and broadcasts `history_cleared`; it never touches wrapper JSONL. Unknown agent/current session returns `unknown_agent` / `no_current_session` (#48). |
| client → server | `delete_agent` | `{ agent_id }` is accepted only for disconnected agents. Requiring the disconnected pre-check, revoking and fsyncing the token, broadcasting `revoked`, closing planned targets, purging all server stores, then broadcasting `agent_deleted` preserves fail-closed ordering ([ADR-0051](../../adr/0051-history-restart-resilience.md), [#14](https://github.com/sakuraiyuta/kaoiro/issues/14), [#72](https://github.com/sakuraiyuta/kaoiro/issues/72)). |
| client → server | `revoke_wrapper_token` | `{ agent_id }` immediately places the per-agent signed token on the denylist, fsyncs, and force-disconnects the wrapper. It is accepted for live or disconnected agents and survives restart ([ADR-0024](../../adr/0024-agent-instance-identity-and-spawn-auth.md), [#72](https://github.com/sakuraiyuta/kaoiro/issues/72)). |
| client → server | `rename_agent` | `{ version, agent_id, display_name }` renames the instance; `AgentDirectory.rename/2` is the sole write, returns a monotonic revision, relays `display_name_sync` to the wrapper, and updates operator directory projections. A name is at most 64 grapheme clusters and 256 UTF-8 bytes, with no control characters. Invalid names/revisions fail closed (issue #209, [ADR-0021](../../adr/0021-role-information-disclosure-policy.md)). |
| client → server | `rename_user` | `{ version, user_id, display_name }` synchronously renames an existing user and returns `{ id, kind, display_name }`; unknown users and invalid names return `unknown_user` / `invalid_name`. |
| client → server | [`answer_operator_question` / `ask_back_operator_question`](../inter-agent/operator-questions.md) | Operators and admins with `operator_questions: "v1"` answer once by ID and revision, with an option, an order or a comment. Asking back also requires `operator_question_exchanges: "v1"`. |
| client → server | `open_matter` / `update_matter` / `close_matter` / `list_matters` | Operators and admins with [`matters: "v1"`](../inter-agent/matters.md) manage current work and read closed history. |
| client → server | [`read_state_sheet` / `read_closed_sheet`](#state-sheets) | Request a room baseline or read a closed matter. |
| client → server | [`list_clients`](#connected-clients) | Operator/admin only. Sample registered lobby connections on this server. |
| client → server | `list_users` | `{ version }` is an operator-only read query returning an explicit `{ id, kind, display_name, role }` projection from `Users.all_with_role/1`; no live push or runner relay.  ([../adr/0021-role-information-disclosure-policy.md](../../adr/0021-role-information-disclosure-policy.md)) |
| server → wrapper | `attach_open` | `{ upload_id, filename, mime, size, chunks }` creates a five-minute pending upload. |
| server → wrapper | `attach_chunk` | Binary relay parsed by the wrapper into the upload chunk buffer; the binary frame is the permanent `version` exception. |
| server → wrapper | `attach_close` | `{ upload_id }` closes an upload; wrapper enforces MIME, 128 MB file size, 20 in-flight count, and emits `attach_rejected` when invalid. |
| server → wrapper | `instruction` | `{ text, attachment_ids? }` enters the input queue; completed attachments render as image/document/text blocks (Office via markitdown), with whole-instruction rejection reported by `instruction_rejected` ([attachment wire contract](attachments.md), [ADR-0025](../../adr/0025-file-upload-wire-and-wrapper-rendering.md)). |
| server → wrapper | `permission_decision` | `{ request_id, allow, message?, remember? }`. The wrapper matches the request and optional offer ID. |
| server → wrapper | `question_response` | `{ request_id, answers, cancelled? }` relays to the matching pending question; cancelled is deny and allowed answers are returned through SDK `updatedInput.answers` ([ADR-0027](../../adr/0027-askuserquestion-envelope.md)). |
| server → wrapper | `interrupt` | `{}` calls SDK `Query.interrupt()` and drops pending upload bytes, emitting interrupted attachment rejections when needed (#51, [ADR-0025](../../adr/0025-file-upload-wire-and-wrapper-rendering.md)). |
| server → wrapper | `set_model` | `{ model }` calls `Query.setModel(value)` for subsequent turns; absent sessions are a no-op (#54). |
| server → wrapper | `set_effort` | `{ effort }` calls `Query.applyFlagSettings({ effortLevel })` for subsequent turns; absent sessions are a no-op (#54). |
| server → wrapper | `refresh_models` | `{ request_id }` resets retry state and refetches the catalog, through the live SDK query when there is one and otherwise, as in a wrapper still waiting for its first input, through a short-lived probe process; it remains usable after a silent cap ([ADR-0037](../../adr/0037-claude-model-catalog-live-refresh.md) F6). The wrapper reports the outcome as `refresh_models_result` with the same `request_id`. A message without a string `request_id` is ignored ([ADR-0039](../../adr/0039-engine-catalog-live-probe.md) F9 v2). |
| server → wrapper | `set_permission_mode` | `{ mode }` relays an accepted choice. After join, the server also pushes the saved mode when the recorded engine is Claude. Before a session it updates internal state for the next query; `bypassPermissions` is accepted only when startup enabled `allowDangerouslySkipPermissions` (#58). |
| server → wrapper | `set_permission` | `{ version, revision, sandbox, network_access, approval? }`; complete raw configuration for the next execution, never the current exec. `approval` rides only for an engine carrying it as a mutable axis (Antigravity, issue #359). Unsupported adapters reject. |
| server → wrapper | `permission_sync` | `{ version, control, next }`; authoritative permission settings after every join, including explicit nulls when empty. Gates the first/successor exec; see [permission synchronization](permission-sync-audit.md#persistence-join-synchronization-and-resume). |
| server → wrapper | `display_name_sync` | `{ version, display_name, revision }` is pushed after every join and on a live rename. It updates only display_name and guards monotonic safe revisions; wrappers route it through `renameDisplayName` (issue #209). There is no `persona_sync` event; a wrapper that listens only for it receives no rename ([#1483](https://github.com/sakuraiyuta/kaoiro/issues/1483)). |
| server → wrapper | `delivery_status` | `{ issued_seq, acked_seq, pending_since?, lost_count?, last_loss?, uncertain_count?, last_uncertain?, version }`, flat (the topic already scopes `agent_id`) — same ledger fields as the `server → client` row below, but distinct: this copy drives the wrapper's own gap-recovery bookkeeping (`wrapper/core/src/transport.ts` `#bindServerEvent("delivery_status", ...)`), broadcast alongside the client-bound copy from the same `broadcast_delivery_status/1` call. |
| client → server | `session_reset` | `{ agent_id, mode: "new" \| "clear" }` is operator-only. Validate role, agent, mode, capability, idle state, and pending lock atomically, then broadcast `session_reset_started` and push runner `reset_session`; reserved literal commands are rejected ([ADR-0036](../../adr/0036-session-lifecycle-commands.md)). |
| wrapper → server | `session_reset_request` | `{ mode: "new" \| "clear", reason?: string }` is the agent-self deferred reset request. Bind agent_id to the connection, reuse SessionResets checks, and return `{ request_id }` as lock confirmation only; use existing lifecycle rejection vocabulary ([ADR-0043](../../adr/0043-agent-initiated-session-reset.md)). |
| wrapper → server | `peer_session_reset_request` | `{ version, agent_id, mode: "new" \| "clear", work_id, expected_authority_epoch, reason? }` asks the server to reset the session of the peer the sender directs ([ADR-0068](../../adr/0068-director-requested-peer-session-reset.md)). Requires a `work_control: "v1"` connection. The server authorizes from the work record alone (active, director = sender, assignee = `agent_id`, sender ≠ target, epoch match; any failure is `reset_not_authorized`), then applies the operator reset's gates plus `agent_in_conversation` (the target has an open conversation with a third agent) and the same-room rule, checked immediately before the lock and therefore before the lock's own state / cooldown / pending-reset gates ([rooms](../inter-agent/rooms.md#the-director-requested-peer-session-reset)), acquires the lock with origin `director`, and replies `{ request_id }`. The closed error reasons are `reset_not_authorized`, `work_control_unavailable`, `unknown_agent`, `unsupported_session_reset`, `agent_in_conversation`, `agent_busy`, `session_reset_pending`, `runner_unavailable`, `room_mismatch`, `rooms_unavailable`. |
| server → wrapper | `peer_session_reset_result` | `{ version, request_id, agent_id, mode, work_id, ok, reason?, to_session_id? }` is pushed to the **requester's** topic when a director-origin reset completes, fails or times out, independent of any conversation. Best effort like `work_notice`; `reason` uses the `session_reset_failed` vocabulary. |
| wrapper → server | `session_lifecycle` | `{ kind, trigger?, at, details? }` records one session-lifecycle transition (phase-33, [ADR-0055](../../adr/0055-compaction-resume-and-lifecycle-log.md)). `kind` — wrapper-produced: `compacting` \| `compact_boundary` \| `compact_failed` \| `resume_reserved` \| `resume_fired` \| `threshold_notice` \| `conversation_reset` plus `permission_applied` / `permission_failed` with typed [permission details](permission-sync-audit.md#permission-lifecycle-audit); server-only `permission_requested` uses the same timeline. Server-merged into the same per-agent timeline: `disconnected` \| `reconnecting` \| `reconnected` \| `session_reset_started` \| `session_reset_completed` (a reset-driven rejoin records only `session_reset_completed`, never also `reconnected`). A server-authored `disconnected` may carry `details {origin, reason}` using the closed disconnect pairs; wrapper ingress cannot author this shape. A server-authored `session_reset_started` carries `details {origin: "operator" \| "agent_self" \| "director", requested_by?, work_id?}` (`requested_by` / `work_id` exactly on `director`, [ADR-0068](../../adr/0068-director-requested-peer-session-reset.md)). Wrapper ingress accepts only the wrapper-produced kinds above: it logs and drops every server-merged kind and `permission_requested`, whatever the rest of the payload, with the same `:ok` reply ([issue #683](https://github.com/sakuraiyuta/kaoiro/issues/683)). `trigger` applies only to `compact_boundary`: `request_compact` when the wrapper's own FIFO reservation queue attributes this boundary to a `request_compact` call; otherwise the SDK's own account (`sdk_auto` for its `"auto"`, `manual` for its `"manual"` — which also covers an operator-typed `/compact` directly, indistinguishable from the SDK's side); omitted when neither is determinable. `at` is the wrapper's own observation timestamp, not server receipt time. Server retains up to `SESSION_LIFECYCLE_MAX_EVENTS_PER_AGENT` events per agent (default 10,000, oldest discarded first) and does not notify peers. |
| wrapper → server | `disconnect_intent` | `{ version, reason }`, where `reason` is `stop` \| `quota_exhausted` \| `crash`. The server stamps `origin=agent_self`, accepts only the channel that currently owns the agent entry, and acknowledges before the wrapper closes. A quota turn error that leaves the wrapper alive does not send this event. |
| runner → server | `stop_agent` | `{ version, agent_id }` records a 30-second `runner/stop` intent only when the authenticated runner host owns the agent id. The runner sends it before signaling the child. |
| client → server | `create_room` / `rename_room` | `{ version, name }` / `{ version, room_id, name }`. Operator-only. Reply `{ room: { id, name } }`; the name follows the agent display name rule. Errors `invalid_room_name`, `missing_room_id`, `unknown_room`, `rooms_unavailable` and `room_change_unconfirmed` ([rooms](../inter-agent/rooms.md#storage-and-failure)). |
| client → server | `set_room_representative` | `{ version, room_id, agent_id }` for operators and admins. Explicit null clears. Reply `{ room_id, representative_agent_id }` acknowledges this request. Use [room snapshots](../inter-agent/rooms.md#representatives) for current state. |
| client → server | `move_agent` / `delete_room` | `{ version, agent_id, room_id }` / `{ version, room_id }`. Operator-only. Saves the membership and closes the conversations the change splits; reply `{ closed_count, member_count }` (conversations closed, agents moved). A move to the agent's current room replies `{ closed_count: 0, member_count: 0 }`. Errors as above plus `lobby_protected`, `unknown_agent`, `invalid_agent_id` and `missing_agent_id`. After `room_change_unconfirmed`, rejoin the channel for a fresh `rooms_snapshot` and read `list_conversations` again; a late save publishes rooms but can leave split conversations open. |
| client → server | `preview_room_move` / `preview_room_delete` | Same payloads as the two requests above. Operator-only, changes nothing. Reply `{ closing_count, member_count }`, an advisory count of what the real request would close if it ran now. |
| client → server | `list_conversations` | `{ version, scope?: "room_cleanup" }` is an operator-only pull query. Omitting `scope` returns the ordinary list. `"room_cleanup"` [excludes open conversations with confirmed deleted participants](../inter-agent/rooms.md#room-cleanup) before applying the frame budget. Other supplied values return `invalid_payload`. If the scoped read cannot confirm its inputs, it returns `cleanup_targets_unavailable`. The reply is `{ conversations: [{ conversation_id, participants, status, started_at, turns, tokens, close_reason? }, ...], conversations_incomplete?: true }`, newest first. Here `close_reason` is present only for `peer_closed`. `conversations_incomplete: true` marks a prefix cut to the transport frame budget. |
| wrapper → server | `conversation_list_request` | `{ version: "0", include_closed?: boolean }`. Participant-scoped rows and optional `conversations_incomplete: true`. Errors `invalid_payload` (including extra keys) and `stale_channel`. See [conversation tool errors](../inter-agent/errors.md#conversation-tool-errors) for wrapper-side failures. |
| wrapper → server | `conversation_close_request` | `{ version: "0", conversation_id }`. Caller identity comes from the channel. On success, reply `{ status: "closed", conversation_id }` and issue the `peer_closed` terminal notice. Errors `invalid_payload`, `stale_channel`, `not_participant`, `conversation_closed`, `conversation_active`, `conversation_delivery_unconfirmed` and `conversation_changed`. See [conversation tool errors](../inter-agent/errors.md#conversation-tool-errors) for wrapper-side failures. |
| client → server | `list_session_events` | `{ version, agent_id }` is an operator-only pull query for one agent's `session_lifecycle` timeline, with the same `require_operator` gate as `list_conversations` / `list_users` (phase-33, [ADR-0055](../../adr/0055-compaction-resume-and-lifecycle-log.md)). `agent_id` is format-validated only (no existence check): `delete_agent` does not purge the `session_lifecycle` store, so a deleted agent's history stays queryable for post-hoc debugging — that retention is a deliberate decision, not an oversight, made together with this query (issue #200 closing note); an unknown/never-existed `agent_id` returns `{ "events": [] }`, whereas an unreachable or timed-out `SessionLifecycleEvents` store replies with error `session_lifecycle_unavailable` (issue #682). Replies `{ events: [{ kind, trigger, at, details? }, …], events_incomplete?: true }`, newest first; permission events retain their typed details, and `session_reset_started` entries with `details.origin: "director"` include a read-time `details.work_title` when the referenced work is still retained in `WorkStore` (omitted when expired/absent or when `WorkStore` is unavailable, falling back to `details.work_id`). `events_incomplete: true` means a newest-first prefix was returned because further complete entries would exceed the transport frame budget (`TransportLimits.max_frame_bytes/0`, 8,000,000 bytes minus 1,024-byte safety margin); the key is omitted when all events fit. |
| server → client | `session_reset_started` | `{ request_id, agent_id, mode, origin: "operator" \| "agent_self" \| "director", previous_session_id?, reason?, requested_by?, work_id? }` is operator-only; dashboard shows progress and disables Composer. `requested_by` (`{kind: "agent", id}`) and `work_id` are present exactly when `origin` is `director` ([ADR-0068](../../adr/0068-director-requested-peer-session-reset.md)). ([../adr/0021-role-information-disclosure-policy.md](../../adr/0021-role-information-disclosure-policy.md)) |
| server → client | `session_reset_completed` | `{ request_id, agent_id, mode, previous_session_id?, to_session_id: string \| null, clear_watermark?: string }` is emitted after fresh wrapper join confirms completion. `/clear` includes a SessionStarts-derived watermark used to filter panes. |
| server → client | `session_reset_failed` | `{ request_id, agent_id, mode, reason, ceiling_conflict? }` is operator-only with closed lifecycle vocabulary; dashboard displays a loud reason notice. `engine_auth_invalid` (unsupported declaration) or `engine_auth_unsupported` indicates a runner authentication refusal for Antigravity. `ceiling_conflict` (issue #397) is a `{ axis, current, ceiling }[]` present only for `reason: "permission_ceiling_conflict"` (Antigravity only), naming which axis to narrow. |
| server → wrapper | `session_reset_failed` | `{ request_id, reason }` is a private relay only to the old wrapper that reserved the matching reset; stale IDs and fresh wrappers are ignored. Never carries `ceiling_conflict` — the detail is operator-diagnostic only. |
| server → runner | `reset_session` | `{ version, agent_id, mode, request_id, previous_session_id?, resume_snapshot? }` terminates the old child, then fresh-launches or rolls back. It never double-starts after timeout and uses SessionPointers to apply the resume snapshot ([ADR-0036](../../adr/0036-session-lifecycle-commands.md), [ADR-0014](../../adr/0014-session-resume-and-restore.md)). |
| runner → server | `session_reset_result` | `{ version, host_id, agent_id, mode, request_id, ok, reason?, ceiling_conflict?, to_session_id?: string \| null }` reports fresh spawn/rollback after exact host binding. Success waits for wrapper join; failure broadcasts and releases the lock. `ceiling_conflict` mirrors the `session_reset_failed` field above (issue #397). |

A `session_reset_request` error reply has exactly four `reason` values: `agent_busy`,
`session_reset_pending`, `unsupported_session_reset`, and `runner_unavailable`.
A `peer_session_reset_request` error reply has its own closed set
(listed in its row above); `KaoiroServer.PeerSessionResetReplyReasons` is the
server source of truth and `server/scripts/check_peer_session_reset_reply_vocabulary.exs`
cross-checks the wrapper's copy in CI.
`timeout` never appears in this payload because the wrapper transport owns that result when a
request receives no reply.

### Operator session history

The dashboard's **Session history** button in agent detail and its agent-ID
lookup in Settings use `list_session_events`. Both entry points are restricted
to operators/admins; a viewer's connection does not enable them. To inspect a
deleted agent, the operator must know its ID. The lookup does not maintain an
index of deleted agents or extend retention.

Rows preserve the server's newest-first order. Director resets show the
requester's name/ID and `work_title (work_id)`, falling back to `work_id` when
no title is returned. Legacy rows do not invent an origin. An unknown or
unreadable row remains visible. A partial reply, retrieval failure, and a
successful empty reply have distinct presentations.

Automatic re-fetch on `session_reset_started` / `session_reset_completed` is
best-effort. These notifications may precede lifecycle recording, so the
triggering row may require the **Refresh** button to appear. Other lifecycle
records are read on opening the dialog or manual refresh. The separate
wrapper-to-server `session_lifecycle` event is not a dashboard broadcast or an
`Envelope.type`. No polling is added.

### ADR-0063 capability and event contract

A wrapper join requires `inter_agent_delivery_ack: "dispatch-v1"`,
`delivery_resync: "skip-v1"`, and a string `delivery_generation` of
1–128 bytes. Missing or invalid values reject the join with
`unsupported_delivery_negotiation` before delivery is bound or registered.

The wrapper join request may also declare
`inter_agent_delivery_modes: {version: "v1", early, yield, stage_reports}`
and independently `work_control: "v1"` and
`notice_attribution: "v1"` (sequence-scoped failure notices), and
`operator_input_modes: {version: "v1", early}` (`early` is `fold`, `steer`,
`hook` or `none`). The operator-input declaration is echoed as
`operator_input_modes: "v1"` when well formed, has no prerequisite, and never
changes inter-agent early admission. Delivery modes are echoed as
`inter_agent_delivery_modes: "v1"` only with `inter_agent_delivery_ack: "dispatch-v1"`,
`delivery_resync: "skip-v1"`, `inter_agent_reply_basis: "v1"`, and stage
reports enabled when an early or yield mechanism is declared. Work control
has no delivery-mode prerequisite and is echoed as `work_control: "v1"`.
Wrappers supporting work control and protected replies (Claude Code, Codex
and Antigravity) also declare `work_done_waits: "v1"` for
[ending waits on earlier conversations](../inter-agent/work.md#ending-waits-on-earlier-conversations).
This is a one-way declaration with no echo. A missing declaration on either
side keeps ordinary notifications.
The server echoes `notice_attribution: "v1"` independently when the wrapper
declares it; Codex IA steering requires this echo in addition to delivery
modes and the server-granted early intent. Older receivers retain conservative
CID-only failure notices.
An absent echo means the corresponding control is unavailable.
An acknowledged delivery join also echoes
`inter_agent_delivery_incarnation`, the server's current ledger incarnation.
The wrapper copies that value into `delivery_stage` and `yield_claim`; a stale
incarnation is refused with `stale_channel`. Every reconnect receives the
current value, including a reconnect in the same generation.

| Direction | Event | Contents |
|---|---|---|
| client → server | `instruction` | Gains optional `delivery_intent`: `normal`, `early`, or `yield`. An explicit value is relayed unchanged. When omitted, the recipient's `operator_input_modes` declaration decides alone if present (`early` unless it declared `none`); otherwise `early` when the recipient declared an inter-agent early mechanism, else `normal`. |
| client → server | `work_control` | Operator-only `{version: "0", work_control}`. The server applies the same reducer used for inter-agent operations and sends notices to affected agents. |
| client → server | `work_yield_status` | Operator-only `{version: "0", work_id, yield_token?}`. Reads claimed tokens for the work and each token's `cut`, `downgraded`, `unknown`, or `expired` disposition. |
| server → wrapper | `work_notice` | `{version: "0", work, op, reason}`. A full record, including preserved legacy values, sent only to the current director and assignee. Best-effort ordinary input, without a conversation, turn, or reply basis. |
| server → client | `work_changed` | Operator-only `{version: "0", work}` after an applied operation. |
| server → client | `work_scope_overlap` | Operator-only `{version: "0", work_id, other_work_id, scopes}` when active grants overlap by declared scope. |

The matching shared MCP tools are `send_to_agent` with optional
`delivery_intent`, `work_id`, `expected_authority_epoch`, and
`work_control` (five basic operations);
`work_op_result({operation_id})`; `work_status({work_id?})`;
and
`delivery_status({conversation_id, turn_number})`. These names specify
the v0 wire surface; their availability follows the negotiated wrapper
implementation.

### Client transport

Client ↔ server connections use **Phoenix Channels exclusively**
([ADR-0009](../../adr/0009-client-transport.md)); no raw WebSocket endpoint or SSE is added.

- The wire format is fixed to the Channels V2 serializer and requires query `vsn=2.0.0`.
  Frame shape (`[join_ref, ref, topic, event, payload]`) follows the official guide
  [Writing a Channels Client](https://hexdocs.pm/phoenix/writing_a_channels_client.html)
  as specified.
- kaoiro defines only topics, event names, and payloads (the type/payload and directional
  message tables above).

## Related protocol topics

See [Protocol documentation](../../README.md#protocol-documentation) for the
full topic index.

- [Envelope contract](envelope.md).
- [Event types and payloads](events.md).
- [Versioning policy](versioning.md).

## State sheets

Only operator and admin joins on `agents:lobby` advertise `state_sheet: "v1"`.
Without it, omit both requests. Send `version: "0"` and only the fields
below. Unknown fields (including `agent_id`) and malformed IDs return
`invalid_payload` with `field` set to the invalid ID's field name or
`unknown_field` for extra keys. The server checks access before parsing and again
before sending private data. A denied request returns `forbidden`.

- `read_state_sheet` takes `room_id` (`lobby` or a UUID) and a fresh
  `request_id` (lowercase UUIDv4). The reply acknowledges receipt only.
  A `state_sheet_snapshot` push carries both IDs, `target` and `rows`.
  Replace the room's baseline, even when the list is empty. Match only the
  latest request on this join for the room and its current open matter.
  Unknown rooms and deleted rooms without an open matter return the same
  `unavailable` push with both IDs as a failed read. Check the room list too.
- `state_sheet_changed` carries `room_id`, `target`, `removed` (agent IDs)
  and `row`. Ignore changes until the baseline arrives. On the same target
  remove those IDs then replace the author's row. On a mismatch invalidate
  and reload just that room. The subscriber requests the baseline directly
  from the owner so subsequent changes arrive after it.
- `read_closed_sheet` takes `matter_id`. Its private reply contains
  `room_id`, `target` and final `rows`, or an error (`unknown_matter`,
  `matter_open` or `sheet_unavailable`). A deleted room retains its open
  matter's sheet under its original ID until closure, then this private
  read still works.

The target is the open or requested matter's UUID. Without an open matter
it is `none:closed:<last_closed_matter_id>` or, before any closure,
`none:room:<room_id>`. Each row includes `agent_id`, `display_name`,
`reported_at`, `revision`, `reached`, optional `next`, `course` (steps with
`name`, `state` and optional `note`) and a plain-text rendering in `text`.

A snapshot with `unavailable: true` invalidates the matching request
(`room_id`, `request_id`), the affected sheet (`room_id`, `target`), or
all live sheets (neither pair) on owner loss or absence at join. Frames
over 7,998,976 bytes also report unavailability. An owner restart or a
failure to process a sheet notice triggers `state_sheet_reset` (version
only). Clear live views and request new baselines. A failed read reports
`unavailable` for that request without another reset.

### Read-only panels

Operator and admin joins also advertise `panels: "v1"`. Live snapshots
and closed replies include `panels`, a list of rows or the literal
`"unavailable"` if just that file cannot be read. Each panel row has
`agent_id`, UTC `reported_at`, independent `revision`, `title`, `surface` and
`text`. Show panels even if the report list is empty. If the report file
is corrupt, sheet reads cannot show even intact panels, though panel
writes can still succeed.

A `panel_changed` push follows the same ordering, removal and replacement
rules as `state_sheet_changed`, for panels alone. With `unavailable: true`
instead of `row` and `removed`, invalidate just those panels until a new
baseline.
Reset both lists together on sheet reset, logout or loss of access.

Check each surface against its `catalogId` before rendering it. Use the
[v1 catalog](../../adr/0093-read-only-panels.md) or the
[v2 assignment catalog](panels-v2.md). Reject extra keys and deviations
from the exact root and ordered leaf references. Use the complete `text`
for an unsupported catalog or invalid surface. Never interpret markup,
fetch a catalog or share the surface context between rows or revisions.

### Wrapper state sheets

On `wrapper:<agent_id>` declare `state_sheet: "v1"` at join and require
the same echo. The server checks the joining process on each request
and reply. It rejects extra fields, including `agent_id`.
The [state sheet tools](../inter-agent/state-sheets.md#tools) of the
bundled wrappers use these events.

- `sheet_target` returns `target` and the caller's `revision` (0 if absent).
  Only `include_row: true` adds `row` (without `text`, or null if absent).
- `report_state` takes that `target`, `revision` and `sheet_content`.
  Send `reached` (768 UTF-8 bytes), optional `next` (384) and optional
  `course` (up to seven steps). Each step has `name` (96 bytes), `state`
  (`done`, `active` or `planned`) and optional `note` (96 bytes). Omission
  clears `next` but preserves the course. Send `[]` to clear it. Null is
  invalid. Success returns the new `revision`, which may skip numbers
  between matters. Reports never update the public status line.

To read the [matter](../inter-agent/state-sheets.md#reading-the-matter) also
declare `sheet_matter: "v1"` and require the echo on the first and current
join. Then `include_matter: true` on `sheet_target` adds `matter`
(`{title, goal}`, or null if none is open). It always belongs to the
returned `target`. If the last check finds another room or target, the
reply is `stale_target`. A move or close after that check
[can go unnoticed](../inter-agent/matters.md#what-agents-can-read).
On a join with state sheets but without this capability the server returns
`invalid_payload` with the `field` `unknown_field`.

For panels also declare and require `panels: "v1"` on both the first and
current join. Without state sheets the server returns `sheet_unavailable`.
With sheets but no panel support it returns `panel_unavailable` for
`put_panel` and for `sheet_target` with an `include_panel` key.

For [assignments](panels-v2.md), also declare `panel_catalog: "v2"`.
The server echoes it only on successful registration with both v1
capabilities and that exact declaration. Check the echo on every join.
Older servers ignore the extra declaration. A request body cannot add
or change the catalog. If the first join lacked v2, keep using v1 until
restart. If a later join loses v2, stop sending assignments.

- Without v2, the server refuses assignment input and any replacement
  of the author's own v2 panel with `panel_unavailable` before comparing
  revisions. On a read with `include_panel: true` that saved v2 panel
  adds only `panel_unavailable: true` to the report result. Other
  authors can still use their own v1 panels in the same file.
- With v2, a panel containing assignments uses v2. A replacement with
  only v1 blocks returns to v1 and its 3,072-byte limit. Both use the
  same panel revision. Author reads return the input form, including
  `since` for author times and plain states for server times.

The following rules apply to both catalogs.

- Add `include_panel: true` to `sheet_target` for `panel_revision` and
  `panel` (0 and null if absent) plus `drawn`. A panel file failure adds
  only `panel_unavailable: true` to the regular report result instead.
- `put_panel` requires `target`, `panel_revision` and `panel_content`
  ([title and blocks](../../adr/0093-read-only-panels.md)). It replaces
  the caller's entire panel and returns `panel_revision` and `drawn`.
  Stale replies use `panel_revision` in place of `revision`. A failed
  panel file returns `panel_unavailable`. Errors index fields from zero
  and can include the `expected` shape. Read back with `include_panel`
  after a stale, busy or unconfirmed save. Never retarget automatically.
- `drawn` is advice from the last recorded instruction for the fixed room
  (`panels.v1`). True does not guarantee assignment rendering. Unknown
  or expired means false. It never conditions a save.
- The wrapper serializes all three requests per join. Up to four wait
  behind the active one. Further calls return `sheet_busy`. A queued write
  cancelled or disconnected before transmission returns `sheet_not_saved`.
  The transport timeout starts at transmission.

A `too_large` error includes `field`, `actual`, `limit` and `unit` (`bytes`
or `items`). A `stale_target` or `stale_revision` refusal includes the
current target and own revision only after successful revalidation.
Never redirect a report automatically. One request can be pending per
join (`sheet_busy`). An absent owner returns `sheet_unavailable`. On
owner loss after dispatch or a nine-second timeout a read is unavailable
and a write returns `sheet_change_unconfirmed`. It may still commit.
Read back the row before deciding what to do.

- `agent_leaving`: the server cannot confirm the current join. If the
  registration process alone restarts, this persists until the wrapper
  reconnects.
- `agent_revoked`: access was revoked. Stop and contact the operator.
- `sheet_busy` or `check_expired`: another request is pending, the set of
  rows to save changed, or the final checks took too long. This request
  made no change. Refresh the target and revision before trying again.
- `sheet_full`: the sheet already has 128 authors. Only existing authors
  can replace rows while it is full.
- `revision_exhausted`: the next revision would exceed the safe integer
  limit. Stop reporting to this target and notify the operator.
- `sheet_not_saved`: saving failed before file replacement. The previous
  state stands. Have the operator check storage before trying again.

## Connected clients

Any client can include a self-reported product in the `agents:lobby` join
payload. Keep it out of the URL, login and instructions. Rejoin to change it.
Send only public product metadata. Older servers may log the join parameters.

```json
{"client_declaration":{"name":"example","version":"1.2.0","features":[]}}
```

- Name and product version each match `[A-Za-z0-9][A-Za-z0-9._+-]{0,63}`
  over the entire string (1 to 64 ASCII bytes, case preserved). Never send
  free text or account, device or installation identifiers.
- Missing or invalid declarations, names or versions give an unnamed
  text-only connection. Unknown keys are ignored. Neither case blocks join.
- Missing or non-array features mean none. Keep each known name once, in
  vocabulary order, if it matches a string in the first 16 positions.
  Other entries still consume positions. Plain text is implicit.
- The known names in order are `panels.v1` and `panels.v2`. Declare each
  catalog the client can render in full for the operator's current room.
  Keep the v1 declaration when adding [v2](panels-v2.md). A client with
  only a frame for a catalog shows its text. One without a panel frame
  shows nothing. Neither declares that catalog. Declarations never grant
  access or change the join reply.
- For each accepted `instruction` the server remembers what its sender
  declared, to answer one question from an agent
  ([contract](../inter-agent/rooms.md#what-the-operators-client-draws)).
  The frame to the wrapper stays the same. `features` or similar keys in an
  instruction are never read.
- Future entries must define display behaviour and a text fallback here.
  Use 1 to 32 ASCII bytes matching `[a-z][a-z0-9_]*[.]v[1-9][0-9]*`.
  Change the major for incompatible semantics.

Only operators and admins receive `client_list: "v1"` in the join reply.
Without it, omit the query. Send `list_clients` with `{"version":"0"}` on
demand. The server rechecks the role and replies only to the caller.
A viewer gets `forbidden`. A successful sample looks like this.

```json
{
  "clients": [
    {"self":true,"declaration":null},
    {"self":false,"declaration":{"name":"example","version":"1.2.0","features":[]}}
  ]
}
```

Each registered live channel contributes one row, including viewers and
duplicates. The caller comes first with the only true `self`, then named
rows by name and version in ascending byte order, then unnamed rows.
Ties have no fixed order. A racing join or exit may appear in either sample.
An undetected disconnect can still appear. There are no change notifications.

Registration failure leaves a working channel out until rejoin. If the
registry or caller row is unavailable the query returns `clients_unavailable`.
Losing the registry partition can force all registered channels to rejoin.
The reply is a single message. A large reply may not arrive. Treat a timeout
or disconnect as a failed refresh.

## Creation order

Cache `agent_registered` by ID until deletion or disconnect. The agent may
never appear if the launch fails. A hint alone creates no roster entry.
Rename, reconnect, reset and restore with the same ID preserve the time.
A new ID gets a new time, even when resuming a session.

If adding times would exceed the frame budget, the server omits all times
from that snapshot, keeping the original entries and truncation marker.
Keep known hints across omissions. Treat missing or null times without a
hint as unknown. Sort unknowns first, then by time, breaking ties by ID.
Server clock adjustments can reverse the observed order.

## Restore directory

An operator or admin joining `agents:lobby` receives `restore_cwd: "v1"`.
Clear support on channel loss and require this exact marker on the current
join before requesting a path. Older servers may not handle the request.

`get_restore_cwd` takes `{version: "0", agent_id}`. It returns only
`{restore_cwd}`, the nonempty launch path from the session pointer. A
directly connected wrapper without a directory entry, a missing pointer or
an absent or empty path yields `{}`. Viewers receive `forbidden` before
agent lookup. An unknown agent returns `unknown_agent`.

## Per-agent delivery policy

A successful `agents:lobby` join returns `delivery_policy_control: "v1"`.
Clients clear readiness on disconnect/rejoin and require this exact marker
before read/write actions; an absent or unknown marker does not authorize
probing an older server.

`get_delivery_policy` accepts exactly `{version: "0", agent_id}` and returns
`{agent_id, delivery_policy}`. It is operator/admin-only, with role rejection
before agent lookup. Unknown IDs return `unknown_agent`; a known agent with
no readable policy returns an unknown view. It never creates a row, increments
a counter or pushes to the wrapper. `invalid_payload`, `forbidden` and
`policy_unknown` are the other bounded errors.

`set_delivery_policy` on `agents:lobby` accepts exactly
`{version: "0", agent_id, policy: "on" | "off", expected_revision}` from a
server-authenticated operator or admin. The role is checked again inside
per-agent acceptance; payload roles confer no authority. A known disconnected
agent may acquire its first row with expected revision 0. Unknown agents and
malformed, floating-point, negative or unsafe revisions are refused.

Accepted writes return `{revision, status: "pending"}` after counter and row
sync. A conflict returns `revision_conflict`, `current_revision` and the
current policy. Other closed write reasons are `forbidden`, `invalid_payload`,
`unknown_agent`, `policy_unknown`, `persistence_failed` and
`revision_exhausted`. Setting the same value again still advances revision.
For a supporting wrapper this temporarily produces `policy_unconfirmed`
until that incarnation acknowledges the new revision; C2 can show pending.
An accepted reply does not acknowledge wrapper application.

Claude and Codex declare delivery policy support. The wrapper
installs each valid current-join policy synchronously before sending the
two-field acknowledgement. A supporting join without a valid row stays
fenced; a reconnect does not restore readiness from a cached row. Invalid
fields and equal-revision conflicts close live admission. Lower revisions
are ignored and diagnosed as `delivery_policy_revision_below_high_water`.
See [policy recovery](../../operations/server-update-and-rollback.md#delivery-policy-revision-recovery).

An absent policy echo is an old server: the wrapper follows its launch-time
mechanism only when it has no valid policy history or its last valid policy
was on. Remembered off remains fenced. A present unsupported echo stays
fenced. Antigravity and Grok do not declare policy support.

Older wrappers discard unknown policy downgrade reasons while retaining
delivery authority, so granted normal input remains usable without those
diagnostics.

A wrapper declares `delivery_policy: "v1"` in its join request. Only that exact
support declaration is echoed. After subscription the server pushes
`delivery_policy {version: "0", revision, policy}` and repeats the latest
readable row after a durable change, including a change whose client reply
was lost. The wrapper replies with `delivery_policy_applied {version: "0",
revision}` on its authenticated topic. Only the current supporting owner and
current stored revision can confirm. Rejoin clears the transient ack; no owner
or applied revision is persisted. Older wrappers get no echo, push or ack
requirement. A current old owner with stored on is the sole no-ack exception;
an absent registration is not a legacy owner.

Server-authored `ext.delivery_policy` and the versioned
`delivery_policy_changed {agent_id, delivery_policy}` event expose policy,
revision when known, applied revision when known, `confirmed`, `pending` and
`wrapper_support`, plus optional `mechanisms: {operator_early,
inter_agent_early, inter_agent_yield}` from the same current-owner WorkStore
snapshot. Early enums are `fold`, `steer`, `hook`, `none`; yield is
`tool_boundary` or `none`. Explicit operator none is authoritative; only an
absent operator declaration falls back to the inter-agent mode. Inconsistent
or absent owner snapshots omit mechanisms. Viewer snapshots retain only this
safe ext field and these closed mechanism enums; live
updates use the existing agent-visibility predicate. Wrapper ext cannot author
this field. The [dashboard control](../ui/delivery-controls.md) separates
stored preference, exact wrapper acknowledgement and current-owner mechanism.
An accepted save remains pending. CAS conflicts require a fresh read and
explicit reselection; lost or malformed replies are uncertain, never retried
silently. The client does not queue policy writes while disconnected.

Every envelope stored as the agent's latest state (all types except `log`,
`result`, `task`, `refresh_models_result` and `inter_agent_message`) retains
the AgentStates policy view without a policy-store read. The initial envelope
uses the view already read by the join handshake or current ack. Storage
selects an existing view ahead of that initial seed and returns the same
envelope for broadcast; wrapper policy fields are discarded. This display cache can lag a policy change or
store outage. Fresh snapshots and non-normal admission read the current store
and owner state; a cached on view never grants delivery permission.

Unknown, off and supporting-but-unconfirmed deny non-normal grants with,
respectively, `policy_unknown`, `recipient_policy_off` and
`policy_unconfirmed`. Operator instruction replies identify the resulting
`delivery_intent` and a `downgrade_reason` when clamped to normal. Explicit
intent obeys both policy and mechanism checks; operator instruction has no
yield mechanism and queues that intent. An operator declaration of none
remains authoritative over the IA declaration. IA retains requested intent,
returns the final normal grant/reason, reserves no early quota on denial and
drops any unused yield token. Ordinary delivery continues during store outage.
Explicit-normal operator input and omitted/normal IA intent do not read the
policy store. IA still performs its existing work-authority checks and work
stamp; this is not independence from WorkStore.
The ordering and work-authority rules of the fixed implementation base still
apply after policy permission; policy never authorizes an otherwise refused send.

An accepted `instruction` reply is an object `{delivery_intent}` with an
optional `downgrade_reason`, rather than a bare success. Reserved commands,
reset requirements and intent syntax are checked first, followed by server
role, agent existence and text fields. The server resolves the intent, strips
client downgrade metadata and adds the version before checking the final
relayed payload's size. Error precedence can therefore differ from checking
the original payload first. The recipient check below comes last.
C2 must use policy-write replies and authoritative
policy events/snapshots for policy state; an instruction reply neither applies
nor acknowledges a delivery-policy revision.

<a id="instruction-recipient"></a>
The server refuses an `instruction` it cannot hand to a lasting wrapper
([issue #1593](https://github.com/sakuraiyuta/kaoiro/issues/1593)). Nothing is
relayed or queued and no action marker is cleared, so the client may send it
again once the agent reports a live state:

| Recipient | Reply |
|---|---|
| Unknown ID, including a new agent before its first envelope | `unknown_agent` |
| Session reset pending | `session_reset_pending`, also when a row below applies |
| Known, with a [planned wrapper cycle](session-lifecycle.md#planned-wrapper-cycle-issue-256) in progress | `agent_unavailable` |
| Known and `disconnected`, until the joined wrapper sends its first state | `agent_unavailable` |

`ok` means relayed, not executed: a disconnect right after the check, or one the
server has not observed, can still lose the instruction. A refused instruction
starts the same two-second reset cooldown as an accepted one.

Fresh spawn optionally accepts `delivery_policy: "on" | "off"`, consumed by
the server before runner broadcast. The seed precedence is explicit choice,
registered engine default, then on. Runner register optionally declares
`in_flight_defaults`, a map from bundled engine keys (`claude-code`, `codex`,
`antigravity`, `grok`) or spawn-capable external engine IDs to strict booleans. Legacy authenticated join backfills on;
existing rows, including off, survive restore, reset and re-registration.
The C1W wrapper implementation and C3 producer/flag retirement are separate
children of [the rollout plan](../../plans/issue-463-default-inflight-delivery.md).
Server-only enforcement does not retract a grant already delivered to an old
wrapper. A server rollback cannot enforce policy rows it does not understand.

## Build branch compatibility

`build_branch` is optional for legacy builds and required for the landing-version
and `untagged` forms. It is a non-empty, control-free Git ref of at most 256
UTF-8 bytes. New builds report it in runner register/hosts, wrapper build info
and peer build snapshots. Keep `build_channel` and the full revision/dirty pair;
protocol version remains 0. Install the reader bridge before a new-format
runner or wrapper connects. Health advertises `build_identity_formats`; the
deploy compatibility guard reads a fresh bounded connected-fleet snapshot before
STOPPING and before either rollback path. See
[ADR-0066](../../adr/0066-tag-derived-lockstep-build-identity.md).

## Work capacity errors

Work-control capacity errors on both operator and wrapper channels keep
`reason:"work_capacity"` and may include `details.capacity:{limit,scope,maximum}`.
The transport and MCP preserve validated diagnostics; old replies without them
and unknown future details remain refusals. See [capacity vocabulary](../inter-agent/work.md#capacity).

## Action-needed markers

A wrapper join declares `action_marker: "v1"` when the two marker operations
are supported. An operator/admin dashboard join declares the same capability,
and `action_marker_clear: "v1"` when the operator can clear a marker.
The wrapper must have a current supporting join before it sends either marker
operation, including after rollback or reconnect.

| Hop | Event | Payload |
| --- | --- | --- |
| Wrapper to server | `action_marker_raise` | `{version, reason}` raises for the authenticated wrapper only. Success is `{id, updated_at, markers}`. |
| Wrapper to server | `action_marker_withdraw` | `{version, id}` withdraws one of the caller's rows. Success is `{id, markers}`. |
| Operator/admin to server | `clear_action_marker` | `{version, agent_id, id}` clears that agent's row with that ID, also while the agent is disconnected. Success has no body. |
| Server to operator/admin | `action_marker_snapshot` | `{version, agents: {agent_id: markers}, requests: {agent_id: requests}}` replaces the open state. Sent on join and cleared on in-process state owner restart. |
| Server to operator/admin | `action_marker_changed` | `{version, agent_id, markers, requests, raised_id?}` replaces one peer's markers and requests. `raised_id` identifies a newly created marker. |

A marker row is `{id, reason, updated_at}`. The ID is opaque. There are at most
three open rows per agent. The reason is a nonempty single line of plain
text up to 512 UTF-8 bytes after normalization. Repeating an open reason
returns its original ID. `marker_limit_reached` and `marker_not_found`
include the authenticated caller's open `markers` array. A foreign ID
looks the same as an unknown ID.

A request row has a `kind`, at most one of each per agent and in this order:
`"permission"`, `"question"`, `"permission_recovery"`. No client or wrapper can
raise, withdraw or clear one, and it does not count toward the marker limit. A
client drops rows of a kind it does not know and keeps the others.

A `permission` or `question` row is `{kind}`. The server derives it from the
stored `ext.pending_permission` / `ext.pending_question` whenever that envelope
changes. A row exists when the operator can answer
the request on the agent's screen: the record is well formed and, for a
question, the wrapper advertised `supports_user_input_dialog: true`. That
support lasts as long as the server keeps the question for an envelope that
does not name `session_capabilities` (see
[Permission flow](session-lifecycle.md)). A wait state without a record,
`waiting_input` included, adds no row. A disconnect drops the agent's requests
and keeps its markers.

A `permission_recovery` row is `{kind, engine, switch_axes?, gate?}`: a Codex or
Grok agent cannot run its next instruction until the operator applies the
permission settings again. [Permission state](permission-state.md#a-block-the-operator-can-end)
says when it starts and ends. The row carries what the agent's own report said,
closed to known values, because the latest envelope may no longer show it.
`switch_axes` is the advertised launch limits: absent if none were advertised,
null if the value was not a map, otherwise only the well-formed axes. `gate` is
Grok's `{reason, revision, step?}`. The row is a display aid. It neither grants
nor limits [`set_permission`](permission-requests.md#after-a-rejection-without-metadata).

| Source | Reason | Meaning |
| --- | --- | --- |
| Server | `invalid_marker_input` | Missing or non-string operation field, or unexpected extra field. |
| Server or wrapper | `invalid_marker_reason` | Reason fails input validation, including the nonempty single-line requirement. |
| Server | `marker_reason_too_large` | Reason exceeds the server's UTF-8 byte limit. |
| Server | `marker_unavailable` | The caller has no current live entry that it owns. After reconnect, send the first state envelope before using marker tools. |
| Server or wrapper | `action_marker_unavailable` | The marker operation could not reach its state owner or the wrapper's provider failed. |
| Wrapper | `invalid_marker_id` | Withdrawal ID fails the tool's format validation. |
| Wrapper | `action_marker_unsupported` | The current join did not advertise `action_marker: "v1"`. |
| Wrapper | `not_connected` | There is no active joined wrapper channel. |
| Wrapper | `timeout` | The wrapper waited for a reply and received none before its deadline. |
| Wrapper | `invalid_action_marker_reply` | The server's success reply did not match the expected shape. |

`clear_action_marker` resolves the caller's role live and answers with one of
these reasons besides `forbidden`:

| Reason | Meaning |
| --- | --- |
| `missing_agent_id`, `invalid_agent_id`, `invalid_payload` | The agent ID or the marker ID is missing or malformed. |
| `unknown_action_marker` | That agent has no open marker under that ID. The reply does not say why, and an unknown agent looks the same. |
| `action_marker_unavailable` | The state owner did not answer, so the result is unknown. The next change or snapshot shows it. |

A marker raised again after it ended has a new ID, so a late clear cannot
remove it. The peer is not notified of a clear. Its next withdrawal of that ID
answers `marker_not_found`.

Relaying an `instruction` never clears a marker, with or without attachments.
Older clients may still send `action_marker_ids` on it. The server ignores the
field and strips it before relaying. Older servers clear the listed rows, or
all rows of the peer when the field is omitted, so a client that may meet one
sends an empty array. Question and permission responses do not clear markers
either. Markers survive peer reset/disconnect. Apart from a withdrawal or a
clear, they expire on successful peer deletion or server restart.
