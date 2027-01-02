---
title: Permission request contract
status: accepted
last_updated: 2027-01-02
description: Which request an answer belongs to, truncated requests, session approval offers and the set_permission request contract.
---

# Permission requests

## Answering a request

The next request can appear in the same place right after an answer. A client
must not let one operation answer a request that the operator did not begin it
on:

- An operation counts only for the request shown when it began. A press that is
  still held when the request changes does nothing to the new one. A change of
  the agent, the request ID, the tool, the input, `truncated` or the offer is
  another request. The same content sent again is not, unless the member order
  inside the shown `input` or the valid offer differs. Then the wait and the
  choices start again.
- A repeated press must not allow the next request. The dashboard accepts Allow
  only one second after the request appeared and one second after the last
  press on Allow. A press counts for this while Allow can be used or is
  waiting, not while it is disabled because a
  [truncated request](#truncated-requests) is not accepted yet.
- Deny stays available at once.

The wrapper cannot check any of this. The first valid answer for a request ID
settles it.

### Truncated requests

`truncated: true` means that the operator cannot see what the tool would get,
because it exceeds 16,384 bytes. The request has no `input`, or an `input` that
can hold notices of the engine's wrapper, an ID, or content that is out of date
or incomplete. Never treat that `input` as what the tool would get. A client
says so, keeps Deny, and offers Allow only after the operator states, for this
request, that they accept to allow it unseen. That statement starts empty for
each request and is not sent. A client may instead offer Deny alone.

The dashboard shows a checkbox for it. An older dashboard tab allows such a
request without one; reload it. An Antigravity or Muse wrapper from before this
rule omits `truncated` when it dropped the input itself.

## Remembering a tool approval

An operator can ask Claude Code to allow a described set of calls for the
rest of this session. The wrapper includes the same optional `remember`
object in `permission_request.payload` and `ext.pending_permission`. The
latter is authoritative, including after a reconnect. The object itself
advertises support. Other engines omit it.

```json
{
  "id": "23aaf6cc-9357-4115-8ab1-941962b06d59",
  "scope": "session",
  "allows": [{"tool": "Bash", "match": "prefix", "value": "npm run"}]
}
```

### What a client must show

Start with an unchecked choice to stop asking for this session. Show all
the effects below, in the operator's language, **before** selection. Each
item grants permission independently. All apply to the agent and every
helper agent, including when the request came from a helper.

| Tool | Match | Meaning of the grant |
|---|---|---|
| Bash | exact | This command |
| Bash | prefix | Commands that begin with the value, whatever follows |
| Read | directory | Reading anything under the directory, also with commands such as `cat` |
| WebFetch | domain | Fetching any page on this host |
| WebSearch | any | Every web search (no value) |

For either Bash item, also say that it covers Monitor and a command that
occurs as part of a longer line. Input through a pipe or here-document
is unrestricted, even when it is a program. For example, an exact rule
for `node s.js` can cover `timeout 5 node s.js` and `echo x | node s.js`.
The rule does not grant an extra argument or approve the other commands
in the line. Claude Code decides how it recognizes command parts.

Render each value completely as literal, wrapping text, preserving spaces.
The wrapper sends a UUID and one to five items. Values are nonempty, with
at most 500 Unicode code points and no control, format, line separator or
paragraph separator characters. The serialized offer fits in 2 KiB.
For an unknown scope, tool or match, or a malformed offer, hide the entire
choice and retain ordinary Allow and Deny. Hide it for a
[truncated request](#truncated-requests) too, also after the operator accepts
to allow that request unseen.
Hide the entire choice if the offer has a field other than `id`, `scope`
or `allows`, or any item has a field other than `tool`, `match` or `value`.
Clear the selection when the request changes, including on return to a
previous request. Checking the box changes the Allow label to make the
longer duration explicit. Only a separate confirmation grants it.

### Answer and lifetime

Send the offer ID as the optional `remember` string on an affirmative
`permission_decision`. Send no rule or destination. Omit the key for
one-time approval and denial. The server requires a string of 1 to 64
bytes when present (`invalid_payload` otherwise). A successful relay
does not imply acceptance. The wrapper drops a non-string decision field
along with its decision. A valid denial always denies.

The broker compares an affirmative answer with the live offer on that
request. A mismatch, including an ID on a request without an offer, leaves
the request open. Allow and Deny remain usable. Only the first valid
answer settles the request. Other open requests remain separate. A late
answer after cancellation has no effect.

The rule survives another turn, interruption and compaction. Resetting the
session or restarting the wrapper, even with resume, clears it. Another
agent in the same directory is unaffected. Use a new session to clear the
set. There is no list or individual withdrawal control. The engine's own
ask and deny rules still apply. A mode change can suspend a rule until the
previous mode returns. See [Claude's callback](../engines/claude-events.md#permission-callback-canusetool).

An old client ignores the offer and allows once. An old wrapper never
offers it and ignores an unsolicited ID. A server predating this field can
relay it as an extra key. No data migration is needed.

## Permission changes at an execution boundary

**Contract: accepted; capability-gated rollout.** `set_permission` changes an
engine's sandbox/network/approval configuration for the next execution. Codex
applies it at app-server `turn/start` while retaining the thread ID. The
Antigravity wrapper applies an accepted change at the next input's start, as
that input's launch flags and session mode, within the
[advertised launch ceilings](../engines/antigravity-tools-permissions.md#constraints);
a cell `agy` cannot run is
[refused](../engines/antigravity-tools-permissions.md#selections-agy-cannot-run).
Claude's separate `set_permission_mode` has six values that
encode intent/classifier/approval semantics, map only approximately to sandbox,
and cannot express network access. No reverse mapping from a sandbox pair to a
Claude mode is defined.

### Request, relay, and acknowledgement

Client to server:

```json
{"version":"0","agent_id":"host.agent","sandbox":"workspace-write","network_access":false}
```

At least one of `sandbox`, `network_access`, or `approval` is required; the rest
may be omitted. Sandbox accepts only `read-only`, `workspace-write`, or
`danger-full-access`; network access is a strict boolean, including `false`;
approval accepts `untrusted`, `on-request`, `local`, or `never` (the observed-only
`on-failure` is not a switch target). Reject `null`, empty patches, and unknown
fields (`actor`, `revision`) as `invalid_payload`. The `approval` axis is accepted
only for an engine that advertises it mutable in
`session_capabilities.permission_switch_axes` (Codex
app-server with the approval opt-in, ADR-0064). Otherwise Codex
keeps approval launch-fixed to `never` and rejects an `approval` patch as
`unsupported_permission_switch`.

Each axis is clamped to the launch ceiling the wrapper advertises in
`session_capabilities.permission_switch_axes`
(`{sandbox?:{max}, network_access?:{max}, approval?:{max, values?}}`) — a host-local
operator bound the server cannot widen (ADR-0057 F4c Stage B0). A patch that
would move an axis past its ceiling is rejected with `exceeds_launch_ceiling`,
and an axis whose spec is missing or malformed is launch-fixed
(`unsupported_permission_switch`). `approval.values`, when present, is the
closed set of selectable approvals: a non-empty, duplicate-free subset of the
approval enum that contains `max`, otherwise the approval axis is malformed; a
value outside it is `unsupported_permission_switch`. Codex advertises
`values: ["untrusted", "on-request", "never"]` with `max: "never"`, and its
sandbox and network arms at their most permissive values so that they stay
unclamped. When `permission_switch_axes` is absent
entirely the legacy contract holds: sandbox and network switch freely and
`approval` is forbidden. Permissive order is `untrusted < on-request < local <
never` for approval, `read-only < workspace-write < danger-full-access` for
sandbox, and `false < true` for network access; the wrapper re-checks the same
ceiling fail-closed.

Server validation order is live operator/admin authorization, payload/size,
agent identity, reset exclusion (before the connection/capability checks that
follow — a pending reset rejects even a disconnected or capability-less agent
the same way), current connection, current metadata readiness, capability, the
launch-ceiling clamp (`exceeds_launch_ceiling`), and raw baseline
availability. Before the current connection has
reported its first capability metadata, return `permission_not_ready`. A later
rejection can take the metadata away again, and then the same answer applies,
except for an agent whose connection had already
[reported a block](#after-a-rejection-without-metadata). Once that
metadata is present, a missing/false supports_permission_switch means
`unsupported_permission_switch`, not a transient wait. Busy states are accepted.
No new request is accepted against an offline or unsupported wrapper. Existing accepted requests survive reconnect.
The error body is `{reason}` with `SetPermissionErrorReason`: `forbidden`,
`invalid_payload`, `unknown_agent`, `agent_unavailable`,
`unsupported_permission_switch`, `permission_not_ready`,
`session_reset_pending`, `revision_exhausted`, `persistence_failed`, or
`exceeds_launch_ceiling` (a requested axis past the advertised launch ceiling,
issue #359).

The server merges the patch into the latest next-execution **raw** configuration
in one serialized store operation, assigns a positive safe-integer revision,
and persists it before relay and acknowledgement. Revision allocation survives
restart and never reuses a number, including after deletion of one agent's
settings; exhaust the safe-integer domain by rejecting, not wrapping. A revision
binds one immutable requested pair. Send the complete pair to `wrapper:<id>`:

```json
{"version":"0","revision":17,"sandbox":"workspace-write","network_access":false}
```

`agent_id` is removed; `version` and `revision` come from the server. The wrapper
validates the complete message independently. Duplicate revisions are no-op;
older revisions cannot replace newer requests. A repeated value under a new
revision is still a distinct request. Server acceptance replies:

```json
{"revision":17,"status":"pending","requested":{"sandbox":"workspace-write","network_access":false}}
```

This acknowledges the saved request, not delivery, SDK application, or an audit
fsync. Relay is retried by authoritative synchronization after a reconnect, not
by assuming that the initial broadcast reached the wrapper. A persistence failure
must not relay or acknowledge acceptance. Permission and reset acceptance must
serialize their exclusion: neither can pass a check and commit across the other.

## After a rejection without metadata

An `instruction_rejected` or `attach_rejected` becomes the latest envelope and
names neither engine nor capabilities until the next `state_change`. Every
command that needs them is refused in that time; the
[shown values](session-lifecycle.md#session-lifecycle) that the server keeps do not
change that.
`set_permission` is the one
exception, so that an agent stopped by a
[block the operator can end](permission-state.md#a-block-the-operator-can-end)
stays recoverable: its checks then use the engine, the switch capability and the
launch limits of the report that described the block. The order and the results
of the checks do not change. A malformed or null `permission_switch_axes` stays
what it was and is refused.

Such a request is admitted at one point: in the settings store, after its waits
and directly before the revision is allocated, the server confirms that the
same report still stands on the same live connection. The request is refused
with `permission_not_ready`, and nothing is saved, relayed or audited, if

- the report stopped standing in the meantime for any of the reasons given there,
  also if an identical report followed. What the operator's list shows plays no
  part;
- the server could not confirm it within one second, or within the rest of the
  five seconds if that is shorter;
- five seconds or more have passed since the server read that report for the
  request. It does so after the role, the payload, the agent and the reset
  exclusion are checked, and before the remaining checks and the waits.

The five seconds limit the admission only. They do not promise an answer in that
time: if an enclosing call times out first, the reply is `persistence_failed`,
as for any request. Admission and the write that follows are separate steps. A
disconnect after the admission does not undo the request, and the next join
synchronizes it. The wrapper still checks its own launch limit. The request
never continues as an ordinary one; repeat it after a `permission_not_ready`.

For Codex, the report also stops standing when the server shows an accepted
request as `pending` in the agent's latest envelope. That step follows the save,
so another request whose final check falls between the two is still accepted,
with the next revision. After it, Codex needs its next `state_change` before
another request is accepted in this state. For Grok that step ends nothing:
another request is accepted while the report of its gate stands.

## Related protocol topics

See [Protocol documentation](../../README.md#protocol-documentation) for the
full topic index.

- [Envelope contract](envelope.md).
- [Permission state](permission-state.md).
- [Permission synchronization and audit](permission-sync-audit.md).

## Grok adapter

On Linux, Grok implements `set_permission` after permission-sync negotiation.
Its sandbox and raw network axes are bounded by the launch pair; approval is
fixed at `on-request`. It applies a selection at an execution boundary by
restarting the child and loading the existing ACP session. Workspace-write
with network disabled is rejected as `unsupported_permission_pair`.
An application observation requires the native `promptId` as `turn_id`.
See [Grok ACP](../engines/grok-acp.md#permission-switching) for failure and
recovery behavior. `set_permission_mode` remains unsupported.
