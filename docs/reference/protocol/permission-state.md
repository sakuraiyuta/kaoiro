---
title: Permission state contract
status: accepted
last_updated: 2026-12-16
description: The ext.permission two-axis model and the requested/submitted/effective state machine for a permission change.
---

# Permission state

## Two-axis `ext.permission` (2026-07-10, [ADR-0033](../../adr/0033-permission-model-dual-axis.md))

- `ext.permission`: `{ sandbox, approval, enforcement? }`, attached to `state_change`
  - `sandbox`: `"read-only" | "workspace-write" | "danger-full-access"`
  - `approval`: `"untrusted" | "on-request" | "local" | "on-failure" | "never"`
    (`local` has no engine that runs it: Antigravity refuses it; `on-failure`
    is an upstream deprecated alias and kaoiro wrappers do not emit it)
  - `enforcement` (ADR-0057 F4/F4c): `"os" | "mode" | "advisory"` —
    the reported enforcement mechanism; `"mode"` denotes a mode projection,
    not an OS sandbox. The dashboard shows the mode and its description instead
    of projected write/approval values.

The Claude adapter has a six-mode → two-axis mapping table (ADR-0033 F2,
wire projection, not an enforced limit) and stamps `enforcement: "mode"`.
The Codex adapter reports its sandbox and fixed `approval: "never"`
(ADR-0033 F3). Observations stamp `enforcement: "os"` for `read-only` and
`workspace-write`, and omit enforcement for `danger-full-access`.
Control constraints keep `{ approval: "never", enforcement: "os" }` for
every sandbox; they describe the control mechanism, not the observation.
The peer directory and `list_agents` omit both `permission` and
`network_access` without observed OS enforcement, including for trial Codex
sessions fixed to full access. The operator dashboard and self `whoami`
retain the reported sandbox, approval, and network values. With the
approval opt-in, approval is a third field of the requested / submitted / effective
triple instead ([ADR-0064](../../adr/0064-codex-app-server-approval-requests.md)). The Antigravity adapter stamps
`enforcement: "advisory"` because `agy`'s own mode and `--sandbox` decide
each call and are not a boundary against the model; cells with no native
counterpart, `local` among them, are refused
([ADR-0080](../../adr/0080-antigravity-native-permissions.md)).

D-A's planned removal of `ext.permission_mode` has not happened. Claude reports
it alongside `ext.permission`, and the dashboard reads it for its selector and
descriptions. Change that data source before removing the field (ADR-0033 F4).

## Requested, submitted, and effective state

Codex coalesces repeated `turn_context` records only when the execution turn ID
and all observed policy axes agree. Compaction may emit such repeats; conflicting
observations remain unconfirmed.

A blocked Codex dispatch publishes `waiting_permission` without submitting `turn/start`.
After 30 seconds it cancels that never-started instruction, reports
`permission_gate_blocked` to its sending peer, and returns to `waiting_input`.
Interrupt and close also cancel a waiting instruction without a start acknowledgement.
Cancellation, timeout, session reset, and rejoin do not clear the permission block.
The operator can reapply the same permission values to allocate a newer
revision; after reconciliation the sender can resend the cancelled instruction.
No automatic resend occurs.

`ext.permission_control` (`PermissionControlExt`) is the latest request and its
progress. It is independent of approval-broker `ext.pending_permission` and
`ext.switch_error` (model, effort and Claude mode switches):

```ts
{
  revision: number,
  requested: PermissionConfiguration,
  constraints: PermissionConstraints,
  status: "pending" | "applying" | "applied" | "failed" | "unknown",
  submitted?: PermissionSubmission,
  effective?: PermissionObservation,
  last_effective?: PermissionObservation,
  reason?: string,
  rolled_back_to?: PermissionConfiguration
}
```

`PermissionSubmission` is `{revision, requested, execution_id}`.
`PermissionObservation` extends it with `{session_id, turn_id, permission,
network_access}`; `permission` is the existing `PermissionAxesExt`.
In `applying`, `applied`, and `unknown`, the submission must match the control's
own revision and raw requested pair. An applied state also requires effective
evidence with the same revision, requested pair, and execution_id as submitted.
`pending` and `failed` may carry evidence for a different selection: a pending
successor, a rejected successor with its predecessor's evidence, or a detected
request/submission mismatch. The observation adds the engine identities; it does
not replace the immutable submission. Never combine the server's requested pair
with a wrapper execution_id to manufacture evidence of what that exec captured.
`execution_id` is a wrapper-generated correlation ID for one exec; `session_id`
and `turn_id` are engine-observed identities. `turn_id` is optional and omitted
ONLY by an advisory engine that has no per-turn identifier (Antigravity resumes
by conversation and emits no turn id, ADR-0057 F4c); Codex and Claude Code keep
it required, and manufacturing one from a session id or a wrapper token stays
forbidden. Because the engine that may omit it is the wrapper's self-reported
one, the server relaxes the audit-event shape to accept a missing `turn_id`
only when that engine is Antigravity, rejecting the omission for every other
engine (issue #359 M1). Requested/submitted values retain
raw network configuration. Expected network access is normalized: full access
is true, read-only is false, and workspace-write uses the configured toggle.
Confirm this against the new policy record, including its workspace-write
network field; if it differs, report the observed value and the mismatch.
Never copy an observed full-access true into the raw toggle for a later
workspace-write selection.

Revision zero is reserved for the wrapper's initial raw launch baseline; it is
not an operator command. Before accepting the first operator patch, the server
must persist that baseline in PermissionSettings, bound to the agent and engine.
It is a real prior next-execution selection even if no exec has run, but is not
an effective observation. Before the first execution, publish that baseline with
`status=pending`, no submitted/effective observation, and no permission audit
transition. A supporting wrapper sends the control state on every state change,
once the Codex or Antigravity wrapper has received its first sync. For
Antigravity's first observed input, rejoin and legacy recovery, see
[permission synchronization and audit](permission-sync-audit.md).
For engines without this capability, the legacy startup display is unchanged.

On the sync-capable path, a Codex wrapper process puts `permission_control`
only on envelopes it builds after it has applied its first valid
`permission_sync` in that process; the control is omitted before that, and the
flag is never reset for the process lifetime. A reconnect resend reuses the
stored envelope's ext unchanged. When that first sync is a revision 0 pending
whose sandbox, sandbox-aware network access and approval equal the launch
baseline, and the wrapper's `latest` is still that revision 0 pending
baseline, the wrapper adopts the server's raw pair. A newer revision accepted
earlier is kept. A snapshot relaunch carries the observed effective network
value, so without this rule a raw-only drift from the server's stored revision
0 pair would be recorded as `policy_mismatch` and block the next launch
([issue #1297](https://github.com/sakuraiyuta/kaoiro/issues/1297)).

| Event | State of latest request | Effective publication |
|---|---|---|
| Request accepted before the next exec | `pending` | Keep a known current observation, if any; no optimistic promotion. |
| Exec captures this revision | `applying` | Move prior observation to `last_effective`; current permission is unknown. |
| This exec's policy is confirmed | `applied` | Publish this observation to `effective`, `ext.permission`, and the sandbox/network fields in `ext.effective`. |
| Definitive rejection before application or observed policy mismatch | `failed`, with `reason` | A `rolled_back_to` pair is allowed only when pre-application rejection is established; do not invent an observation. |
| Exec outcome or policy cannot be established | `unknown`, with `reason` | Omit current effective permissions. Historical evidence stays in `last_effective`. |
| General `turn.failed` after policy confirmation | Remain `applied` | Retain the observation. Permission is not a model-selection rollback. |

The table describes a request with no newer successor. If revision B arrives
while A runs, the top-level request is B/pending while `submitted` and a known
`effective` may describe A. A's eventual result cannot settle or erase B. Retain
A's submission and request binding until its outcome is handled; comparing pair
values alone does not distinguish A from B. A delayed observation for a finished
execution may update historical evidence, never the current execution's badge.
An idle session retains its last confirmed policy until the next exec starts.

For Codex, confirmation must read `sandbox_policy` and `approval_policy` from
**this execution's** rollout `turn_context`. Capture a pre-execution file boundary
and existing turn identity, then accept only a new correlated record. Neither
`turn.started` (which carries no turn ID or permission fields -- reconfirmed
at SDK 0.156.1 via an offline loopback capture, issue #399, unchanged from
0.153.4) nor a prior tail record is confirmation. Handle delayed/partial writes and
session changes without promoting stale evidence. A policy mismatch is a loud
failure with the actually observed policy, not a silent substitution. An
approval value other than the submitted one (`never` unless the approval axis
is advertised) is a contract violation, `approval_policy_mismatch`; do not
continue dispatch until reconciled. The effective claim is an observation of
the engine's policy, not a proof that every OS isolation primitive succeeded.

**Mismatch representation.** A detected mismatch after submission uses
`status:"failed", reason:"policy_mismatch"`, with `rolled_back_to` absent.
Keep the server-authorized selection as `next`; stop dispatch until the operator
reconciles it. Preserve the actual submission and any actual observation in
`submitted` and `effective`, respectively. Do not rewrite them to match the
authorized pair, substitute historical evidence as current, or use `unknown`
to carry a submission that disagrees with the top-level selection. If no
observation exists, omit `effective`; do not fabricate one to fill the record.

For example, the server accepted read-only at revision 8, but exec `e8` captured
workspace-write and its turn_context confirmed that policy. This complete sync
payload carries the discrepancy and keeps revision 8 blocked:

```ts
const authorized = { sandbox: "read-only", network_access: false };
const submitted = {
  revision: 8,
  requested: { sandbox: "workspace-write", network_access: true },
  execution_id: "e8",
};
const sync = {
  version: "0",
  control: {
    revision: 8,
    requested: authorized,
    constraints: { approval: "never", enforcement: "os" },
    status: "failed",
    reason: "policy_mismatch",
    submitted,
    effective: {
      ...submitted,
      session_id: "s1",
      turn_id: "t8",
      permission: {
        sandbox: "workspace-write", approval: "never", enforcement: "os",
      },
      network_access: true,
    },
  },
  next: { revision: 8, requested: authorized },
};
```

Once policy is confirmed, subsequent API failure does not roll it back. Only a
definitive rejection before application can set `rolled_back_to`; missing
observation never does. No automatic transition may widen permissions. Even
when the previous policy is narrower, it is not effective without observation
or proof of rejection before application. An unknown result preserves the
requested next configuration; it does not authorize resending user input or
creating a new turn automatically. A new operator selection may supersede it.

Clients render unknown as unknown, not as the previous observed badge. They may
show `last_effective` with an explicit historical label. `whoami` uses the same
observation/status distinction. Busy execution does not disable the picker;
network editing is offered for workspace-write. When
`permission_switch_axes` is advertised, the dashboard offers each sandbox,
network, or approval picker only when that axis arm is well formed. Sandbox and
approval options above `max` are disabled and labelled rather than hidden; a
false network ceiling disables enabling network while preserving the narrowing
true-to-false action. A missing or malformed arm keeps that axis launch-fixed
and hides its picker. An approval arm with `values` offers only those values;
a malformed `values` makes the arm malformed. When the whole field is absent,
the legacy unclamped sandbox/network controls remain available while approval
stays host-fixed.
These client clamps mirror the authoritative server and wrapper gates; they do
not replace either gate.
Client ack/state updates cannot reduce the latest known revision or restore
pending after that revision settled. The server projects its authoritative
latest request to operator snapshots/live state so reloads and other clients
see pending requests even before a wrapper report arrives. Viewers receive no
permission control details under the existing ext removal rule.

Fixed adapter constraints are required in every control state, including the
initial revision-zero baseline: Codex sends `constraints:{approval:"never",
enforcement:"os"}`. These fields survive omission of `ext.permission`; they
state the configured contract, not an observation of an unstarted exec. For an
engine whose approval is launch-fixed (Codex without an advertised approval
axis), render the host-fixed approval label from constraints and render sandbox
and network as unknown until observed. With the approval axis advertised, the
constraint keeps the launch value and the unobserved row shows the requested
approval without the host-fixed label. If an observation contradicts a constraint,
show the observed value and a contract-violation error rather than concealing it
behind the fixed label.

### Claude mode switching

The dashboard requires affirmative evidence for Claude mode switching.
Show the six-mode picker when `supports_permission_mode_switch` is true, even
before any mode metadata exists; show the current mode as unknown until reported.
An explicit false hides the picker. Only when the capability is absent may a
legacy wrapper qualify through affirmative mode metadata (`enforcement:"mode"`
or a valid legacy `permission_mode`). In every case, contrary enforcement in
either ext.permission or control constraints hides the picker. An absent
capability and absent mode metadata never authorize it; do not substitute an
engine-name allowlist or invent a default observed mode.

The Claude adapter must publish the capability through initialStatusExt and
retain it in subsequent status envelopes, independently of SDK initialization.
This requirement starts with the constructed host's first status: a pre-host
state_change with empty ext legitimately hides the picker. An older Claude
wrapper without the new capability also hides it until affirmative mode metadata
arrives; upgrade that wrapper to make the picker available before its first turn.
This producer must ship with the dashboard gate, so launching or restoring
without an explicit mode and without sending input still leaves a usable mode
picker. The server uses the wrapper's mode-axis evidence when validating a
`set_permission_mode` request. It retains the latest state report's evidence
for the same connection, including across a server-observed disconnect.
Without affirmative evidence it refuses the request, except for an existing
disconnected agent with no evidence and a recorded Claude launch engine.
An explicit refusal takes precedence. For an eligible disconnected agent the
saved choice is used at the next launch. A durable pointer alone does not make
an agent known to this command. External launches cannot use the command.

The independent
sandbox/network picker requires supports_permission_switch. Keep its network
row with an unknown label while observation is unavailable; do not gate the row
through Claude mode-switch availability. Updating these consumers is required
before the supporting capability is enabled end to end. Older dashboard clients
with the absence-as-mode fallback must be refreshed for this rollout; disabling
their new picker alone does not correct their legacy fallback.

## Permission gate (`ext.permission_gate`)

While an agent's dispatch is blocked by a permission gate, the wrapper publishes
`ext.permission_gate` in its status `ext`. The field is optional, operator-only,
and absent otherwise. Grok is the only producer for now; Codex does not emit it.

```ts
ext.permission_gate = {
  status: "blocked",
  reason: "awaiting_server_next" | "observation_unavailable",
  revision: number,  // the revision whose outcome caused the stop
  step?: "inspect" | "spawn" | "initialize" | "load" | "readiness"
       | "loading_exit" | "deadline" | "next_over_ceiling",
  since: string,     // ISO time at which the stop began
}
```

- `awaiting_server_next`: the wrapper stopped before applying the revision. It
  does not know the server's next selection and waits for one.
- `observation_unavailable`: the outcome of the revision could not be confirmed.
- `next_over_ceiling`: the server's selection is above the wrapper's launch
  limit after a restart with a narrower launch setting.

A `rolled_back_to` on a control while a gate is present is the server's
fallback, not applied; it is not a completed rollback. The dashboard labels it
so.

`restart_failed` is a control reason, not a gate reason: starting the child
process again to apply a permission switch failed (Grok, issue #591). The
wrapper itself stays alive and waits for the operator's next selection.

## A block the operator can end

The server lists a Codex or Grok agent as `permission_recovery`
([action-needed markers](channels.md#action-needed-markers)) while the agent's
connection stands by a report that it is blocked and that the operator can
choose again. Such a report is a `state_change` whose own `ext` has:

- `engine` `codex` or `grok`, and `session_capabilities` with boolean
  `supports_attachments` and `supports_user_input_dialog` and
  `supports_permission_switch: true`;
- for Codex, a well-formed `permission_control` without `rolled_back_to` that is
  `unknown`, or `failed` with reason `observation_unavailable`,
  `policy_mismatch` or `approval_policy_mismatch`. The server must also store
  that control: if it keeps a newer one instead, the report starts no listing,
  even if the newer one describes a block;
- for Grok, a well-formed `permission_gate`. Its control does not decide: a
  refused later choice does not block, and a pending one does not end the block.

Both engines publish these fields conditionally. A Codex process puts the
control only on envelopes it builds after its first sync, and Grok publishes the
gate only while it is blocked and the control only when it has one. A
`state_change` without its own control or gate therefore ends the listing, even
though the server carries an older control forward in the stored envelope. The
listing never follows from `waiting_permission`: an agent returns to
`waiting_input` after 30 seconds while the block stays.

It ends with the next `state_change` (which can start a new one), a disconnect, a
changed or lost `session_id`, or any other stored envelope that names `engine`,
`session_capabilities`, `permission_gate` or `permission_control`, also with
null. The server looks for these names in the wrapper's input before it
normalizes it. For Codex it also ends when the server shows an accepted request
as `pending` in the stored envelope, which replaces the reported control. That
happens shortly after the request is saved, not together with it. An envelope
that names none of those keys, such as a rejected instruction, keeps the listing.

## Related protocol topics

See [Protocol documentation](../../README.md#protocol-documentation) for the
full topic index.

- [Permission requests](permission-requests.md).
- [Permission synchronization and audit](permission-sync-audit.md).
- [Permission control (two-axis model)](../../architecture/security-boundaries.md#permission-control-two-axis-model).

## Grok permission projection

Grok's launch-fixed approval axis is projected as `on-request`. The Linux
restrictive profiles report observation enforcement `os`; the `off` profile
omits it. After Linux permission-sync negotiation, every control carries
`constraints: {approval: "on-request", enforcement: "os"}`, including an
`off` baseline. The constraints describe the adapter contract, not the
per-execution observation's enforcement badge.

`permission_applied.turn_id` must carry the native `promptId` from Grok's
`session/prompt` response. An execution without that id is not an applied
observation.

`ext.permission_policy` contains the current generation's startup inspect
observations and selected profile. Inspect runs again when a permission
change starts a new generation. The field is displayed to the operator and
is not used to decide permissions. Unknown inspect output remains explicitly
unknown. See the [engine reference](../engines/grok-acp.md).

### Synchronization failure visibility

A permission-sync timeout emits an error result with the fixed recovery detail
and leaves the wrapper at `waiting_input` after the normal transient `error`
state. Pending model/effort choices are not treated as executed. A Codex repair
retry belongs to its already-started input and explicitly reports that its
earlier attempt may have executed.

When disconnected or unjoined, `ServerLink.send` retains only the latest
never-sent `is_error` result. On successful join it clears that single slot
and attempts one push, then reannounces the latest cached state. Phoenix can
flush earlier buffered states before this callback; ordering applies to the
callback's result and state replay, not the first frame after join. Only
`ServerLink.close()` discards the slot; `phx_close` does not. There is no retry
after an attempted send, no durable result queue, and no retention of successful
results or logs. Older superseded synchronization failures remain in local stderr.
The latest delivered error appears in the normal dashboard history and its
acknowledgeable badge; it does not keep the live agent in `error`.
