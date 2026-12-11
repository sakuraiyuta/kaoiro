---
title: Hand held inter-agent input to the running turn with receive_held_input
status: accepted
date: 2026-12-12
related_adrs: [62, 63, 65]
---

# ADR-0082 — Hand held inter-agent input to the running turn with `receive_held_input`

## Status

Accepted for [issue #971](https://github.com/sakuraiyuta/kaoiro/issues/971).
The operator chose a claiming tool (option B) on 2026-11-05 and scheduled it for
milestone 2. The design passed three design-review rounds
([summary](https://github.com/sakuraiyuta/kaoiro/issues/971#issuecomment-7632494806)).
The operator then confirmed membership in Claude's default allow set, the
engine scope (Claude and Codex) and the footer sentence
([decisions](https://github.com/sakuraiyuta/kaoiro/issues/971#issuecomment-7632849397)).

## Context

Every kaoiro tool result carries `unread_count`, but no tool could read the
input it counts. An agent that saw `unread_count: 1` could not tell a server
notice from a correction that changes its current work. A read-only tool would
show the same input twice. Documentation alone would leave the agent unable to
judge urgency before ending its turn.

The stale-basis recovery path ([ADR-0062](0062-input-bound-inter-agent-replies.md))
already took queued input into a turn with a reply ticket, but only for the
peer and conversation of a rejected send.

## Decision

Add `receive_held_input`, which generalizes the recovery handoff to every held
peer and conversation. The contract is in
[taking held input](../reference/inter-agent/reply-basis.md#taking-held-input).
In summary:

1. It needs a live turn origin and a v1 reply basis. Claude binds it through
   the prompt owner, as it binds `send_to_agent`.
2. It takes a FIFO prefix per peer that holds every queued item of each
   conversation it touches, within ten messages and 16,384 bytes. One
   pending-reply record exists per conversation, so a conversation is never
   split between turns. Claude recovery follows the same rule.
3. Unpushed early leases are taken; pushed leases, started batches and yield
   candidates are not, and are counted by reason. The fold re-reads its batch
   before pushing, so taking a lease neither duplicates input nor uses a fold
   slot ([ADR-0063](0063-layered-delivery-authority-and-continuations.md)).
4. Notices are returned with `notice: true` and removed from the queue, with no
   ticket. Ordinary input gets one ticket per conversation and peer.
5. Ownership, tickets and acknowledgements move only at the adapter's result
   handoff; anything else returns the input to its queue.
6. The tool is registered only where a host coordinator supplies a claim:
   Claude, and Codex in a second unit with the same rules. Codex also never
   takes a steer reservation or its fallback, and its recovery path moves the
   pending-reply record the same way.

## Consequences

- An agent can read held input and decide whether to stop, reply or continue in
  the same turn. Taken input does not arrive again as a new turn.
- The footer tells agents when to call the tool. A Claude session resumed across
  the change keeps its recorded footer and tool list
  ([ADR-0065](0065-footer-changes-on-resumed-sessions.md)), so it learns of the
  tool only through the tool list of a new session.
- A recovery whose conversation does not fit as a whole now returns
  `oversized_pending` where it used to return a prefix; the remaining input
  arrives through the normal handoff.
- A Codex turn that took input from a host-queued batch, through the tool or a
  recovery, now reports that conversation's turn failure when it fails; before,
  the emptied batch resolved the obligation as if it had succeeded.
- Antigravity, Grok, Muse and OpenCode do not report `unread_count` and do not
  register the tool.
