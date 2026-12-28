---
title: Operator questions
description: Questions an agent can leave with the operator and how a client answers them.
status: accepted
last_updated: 2026-12-28
---

# Operator questions

An agent can leave a decision with the operator without holding a tool
call open. The answer belongs to the agent ID across moves, disconnects
and new sessions. It grants no tool permission. The existing
`ext.pending_question` and `question_response` still serve questions
that hold a call open.

## Clients

On `agents:lobby`, look for `operator_questions: "v1"` in the join reply.
Only operators and admins receive it. The server checks the current role
on each answer, before returning its result and on each push. Room
membership grants no access. Use flat `version: "0"` on these events.

- Clear the view on reconnect. Wait for `operator_questions_snapshot`
  with `{questions}`, then replace the entire list. The owner sends a
  snapshot on join and on startup. A snapshot with `{unavailable: true}`
  instead of rows disables answering until recovery. It also arrives
  if the owner loses track of whether a save succeeded.
  Allow about 6 MB for 250 rows of up to 24,000 bytes each, plus framing.
  Check the receive limit of your WebSocket library before joining.
- On `operator_question_changed` replace or insert `question` by ID, then
  drop every ID in `removed`. The owner orders snapshots and changes.
  Keep drafts by ID until removal. Disable sending as soon as `state`
  leaves `open`. An answered row still has `final_at: null` while kept.
- Send `answer_operator_question` with `question_id`, integer `revision`
  and either `option` (1-based index), `question_comment` (nonblank
  text), or both. Omit unused fields. Conversation messages never count
  as answers.

Success returns `{question}`. The first answer or withdrawal wins.
An error with `reason: "question_final"` includes the final `question`.
Keep the draft on refusal. After a timeout or
`question_change_unconfirmed`, wait for the change or reconnect to read
the snapshot. Never resend automatically. A late reply must not overwrite
a newer push. A demotion while saving can return `forbidden` even
though the answer was recorded.

Unknown request keys give `invalid_payload`. A comment with a prohibited
control character gives `invalid_answer`. Render question text, comments
and withdrawal reasons as untrusted Markdown.

Other reasons are `forbidden`, `unknown_question`, `stale_revision`,
`invalid_answer`, `invalid_payload` (with `fields`), `question_too_large`,
`agent_revoked`, `questions_unavailable` and `question_not_saved`.

## Rows

Each row has `id` (UUIDv4), `agent_id`, `room_id` and nullable `room_name`
at the time of asking, `revision` (1), `asked_at`, `content`, `state`,
`final_at`, `withdraw_reason`, `answer`, `delivery` and `delivery_at`.
Times are UTC ISO 8601. Inapplicable fields are null.

- `content` contains `decision`, `background`, `recommendation`, boolean
  `waiting` and `meanwhile`. When waiting, describe what has stopped.
  Otherwise describe what goes on and include `needed_by` and
  `cost_of_change`. Dates are for display. Optional `options` has two
  to six entries with `label` and `description`.
- `open` can become `withdrawn` with a reason, `closed` on deletion or
  revocation, or `answered` with `answer` containing nullable `option`,
  nullable `comment` and `at`. Display all text as untrusted.
- An answer starts as `kept`. The server saves `handed_over` before
  releasing the answer once. Receipt stays unknown until `accepted`.
  An agent can still read it. Deletion or revocation makes a kept
  answer `impossible`.

Active rows (open and kept) are limited to 10 per agent and 200 total.
The newest 50 other rows remain, ordered by completion (`final_at`).
The encoded JSON limits in bytes are 15,000 for content, 5,000 for a
comment, 2,000 for a withdrawal reason and 24,000 for a row.
See [ADR-0091](../../adr/0091-operator-questions.md) for recovery limits.

## Wrapper channel

Declare `operator_questions: "v1"` on `wrapper:<agent_id>` and check for
the same value on the join reply. Other connections receive no notice
and requests fail with `questions_unavailable`. All six events carry
flat `version: "0"`. The server takes the agent ID from the channel.
The owner verifies the delivery binding and checks for revocation on
every request, including reads and confirmations.

| Event | Request | Success |
|---|---|---|
| `operator_question_ask` | `question_content` (the content above) | `question_id`, `revision` |
| `operator_question_withdraw` | `question_id`, `revision`, `question_reason` | `question` |
| `operator_question_read` | Optional `question_id` | `questions` |
| `operator_question_claim` | No other fields | `question` or null in that field |
| `operator_question_accepted` | `question_id` | Version only |

Without an ID, read returns summaries with `id`, `decision`, `state`,
`delivery`, `asked_at`, `answered_at`, `final_at` and `delivery_at`.
An ID selects one complete row. Other agents' IDs give
`unknown_question`. A read leaves the delivery state unchanged.

The server pushes `operator_question_waiting` with just the version after
saving an answer. On join and store startup, only agents with a kept
answer get this hint. The channel subscribes before asking the store to
check, so a concurrent save can produce two hints. An unavailable store
sends none. Claim only when ready for an input.
A claim takes the oldest kept answer. Another claim takes the next one,
even if the previous reply was lost. A pending reset or planned
disconnect prevents a claim. Confirm acceptance by ID only after the
engine takes the input. Repeating a confirmation is safe.

Before saving a handover the owner checks that the channel process is
alive and that less than 4.5 seconds have elapsed since the channel
called it. Otherwise it refuses the claim with `agent_leaving` and keeps
the answer. The 5-second call can still time out during a save. The
wrapper's 60-second wait for a claim does not extend the owner's deadline.

A read with no owner or a timeout returns `questions_unavailable`.
For writes, a timeout or `question_change_unconfirmed` leaves the save outcome
unknown. Never repeat an ask automatically. Check the server record
with `my_questions` first. If a claim reply was lost, read the answer by
ID while the row is retained.

In addition to the client errors above, `too_many_questions` means an
active limit was reached. A superseded connection or blocked claim
gets `agent_leaving`. A withdrawal that lost a race gets `question_final`
with the row. A premature confirmation gets that reason without a row.

For invalid wrapper input, `fields` lists known invalid names and uses
one `unknown_field` entry for all unrecognized keys.
Phoenix filters the question content, reason and comment in channel
arguments. Conversation envelopes can still contain answer text in
debug logs, as with ordinary operator instructions.

## Shared wrapper tools

Claude Code and Codex app-server register three tools when the initial join negotiates
`operator_questions: "v1"`. A session without the capability cannot gain them
on reconnect. Requests require a live join with the capability. The
wrapper ignores replies from an earlier join.

An initial join that also negotiates `operator_question_exchanges: "v1"`
adds the fields for counter-questions below. The same rule applies: a
session without that capability keeps the tools without them.

- `leave_question` takes the content fields and returns `question_id`
  without waiting for an answer. On `question_too_large` the result
  gives the [content limit](#rows) and suggests shortening `background`
  or moving long references to a file the operator can open and
  including its location.
  With exchanges, `question_id`, `revision` and `reply` together answer a
  counter-question and replace the whole content. A partial set is refused
  by name and leaves no second question. Success returns `question_id` and
  the new `revision`. If an answer or a withdrawal came first, the refusal
  has the final `question`. After an unknown outcome, repeating the same
  call is safe because it names the revision.
- `withdraw_question` takes `question_id` and `reason`. It uses revision 1.
  With exchanges it takes an optional `revision` for a revised question.
- `my_questions` lists the caller's summaries or reads one complete row
  by `question_id`. Reading a kept answer does not claim it. The same
  answer can still arrive as input, so act on it only once.

The wrapper formats a claimed answer with its question ID and a reminder
that it grants no tool permission. The decision and selected option text
share one JSON line. The operator's choice number and comment follow on
separate lines when present. A claimed open row stands for its last
counter-question. That input names the question ID and the revision, asks
for a reply with `leave_question` and ends with the operator's text. Its
confirmation carries the revision, so that it cannot be mistaken for the
confirmation of the answer. Peer messages keep their inter-agent header
even if the body quotes the same text.
