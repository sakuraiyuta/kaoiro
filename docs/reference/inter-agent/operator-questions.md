---
title: Operator questions
description: Questions an agent can leave with the operator and how a client answers them.
status: accepted
last_updated: 2026-12-27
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
  instead of rows disables answering until recovery.
- On `operator_question_changed` replace or insert `question` by ID, then
  drop every ID in `removed`. The owner orders snapshots and changes.
  Keep drafts by ID until removal. Disable sending once a row is final.
- Send `answer_operator_question` with `question_id`, integer `revision`
  and either `option` (1-based index), `question_comment` (nonblank
  text), or both. Omit unused fields. Conversation messages never count
  as answers.

Success returns `{question}`. The first answer or withdrawal wins.
An error with `reason: "question_final"` includes the final `question`.
Keep the draft on refusal. After a timeout or
`question_change_unconfirmed`, wait for the change or reconnect to read
the snapshot. Never resend automatically. A late reply must not overwrite
a newer push.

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
