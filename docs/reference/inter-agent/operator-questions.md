---
title: Operator questions
description: Questions an agent can leave with the operator and how a client answers them.
status: accepted
last_updated: 2027-01-02
---

# Operator questions

An agent can leave a decision with the operator without holding a tool
call open. The answer belongs to the agent ID across moves, disconnects
and new sessions. It grants no tool permission. The existing
`ext.pending_question` and `question_response` still serve questions
that hold a call open.

## Clients

On `agents:lobby`, look for `operator_questions: "v1"` in the join reply.
The additional capability `operator_question_exchanges: "v1"` enables
asking back and stands for [ordered answers](#an-order-as-the-answer).
Only operators and admins receive these capabilities. The
server checks the current role on each request, before returning its
result and on each push. Room membership grants no access. Use flat
`version: "0"` on these events.

- Clear the view on reconnect. Wait for `operator_questions_snapshot`
  with `{questions}`, then replace the entire list. The owner sends a
  snapshot on join and on startup. A snapshot with `{unavailable: true}`
  instead of rows disables both requests until recovery. It also arrives
  if the owner loses track of whether a save succeeded.
  Allow about 8 MB for up to 400 rows, including framing.
  Check the receive limit of your WebSocket library before joining.
- On `operator_question_changed` replace or insert `question` by ID, then
  drop every ID in `removed`. The owner orders snapshots and changes.
  Keep separate drafts for answering and asking back, each with its
  question ID and revision. On a different revision, including in a
  reconnect snapshot, preserve the draft text, clear the option and
  ask the operator to review and confirm again. Disable sending as soon as `state`
  leaves `open`. An answered row still has `final_at: null` while kept.
- Send `answer_operator_question` with `question_id`, integer `revision`
  and either `option` (1-based index), `question_comment` (nonblank
  text), or both. A question with `content.order` takes an
  [order](#an-order-as-the-answer) instead of an option. Omit unused fields. Conversation messages never count
  as answers. Only clients that follow the draft rules above may send
  `knows_revisions: true`. Other values are invalid. The field is
  optional on revision 1 and required on later revisions.
- Send `ask_back_operator_question` with `question_id`, integer
  `revision` and a nonblank `question_comment`. An open question whose
  last [exchange](#exchanges) has no reply is waiting for the agent.
  Exclude it from the count of questions waiting for the operator.
  The operator may still answer that revision. An answer, withdrawal
  or rewrite cancels a counter-question still kept on the server. If
  handover has begun, both the counter-question and a subsequent
  answer can arrive. The server hands each over at most once while
  the stored data stays intact and is never rolled back.

Success returns `{question}`. The first answer or withdrawal wins.
An error with `reason: "question_final"` includes the final `question`.
Keep the draft on refusal. After a timeout or
`question_change_unconfirmed`, wait for the change or reconnect to read
the snapshot. Never resend automatically. A late reply must not overwrite
a newer push. A demotion while saving can return `forbidden` even
though the change was recorded. A demotion before the request is taken
prevents the change.

A second pending counter-question gives `already_asked_back`. After three
exchanges expect `ask_back_limit`. The server returns `ask_back_unsupported`
when the row lacks room or the connected wrapper lacks known support.
A disconnected agent can have a counter-question kept for later. The
connection check can miss a join or see a stale declaration. Even then,
a wrapper without support cannot claim the counter-question.

Unknown request keys give `invalid_payload`. A prohibited control
character gives `invalid_answer` on an answer and `invalid_payload` on a
counter-question. Render all text as untrusted Markdown.

Other reasons are `forbidden`, `unknown_question`, `stale_revision`,
`revision_unsupported`, `order_unsupported`, `invalid_answer`,
`invalid_payload` (with `fields`),
`question_too_large`, `agent_revoked`, `questions_unavailable` and
`question_not_saved`.

### An order as the answer

With `content.order: true` the agent asks for all options in an order. Such
a question never takes an `option`, and no other question takes an `order`.

- Send `order`, a list of all option numbers (from 1), each once, first to
  last. A comment can go with it or stand alone.
- Send `knows_order: true` with every answer to such a question, also with
  a comment alone. Only a client that shows that an order is asked for,
  sends a complete one and shows the `order` of an answer may send it.
  Other values are invalid.
- Leave both fields out for any other question. An older server refuses
  them as unknown keys.
- On a rewrite, clear the draft order like the option.

Without `knows_order` expect `order_unsupported`, checked after
`stale_revision`, `question_final` and `revision_unsupported`. An `option`,
or an order with a number missing, repeated or out of range, gives
`invalid_answer`. If two answers compete, the first one wins. Keep the
draft of the other.

A client that does not know this field shows the question like a choice of
one option, and an ordered answer as its comment alone. The server cannot
tell which client reads.

## Rows

Each row has `id` (UUIDv4), `agent_id`, `room_id` and nullable `room_name`
at the time of asking, `revision` (starts at 1), `asked_at`, `content`, `state`,
`final_at`, `withdraw_reason`, `answer`, `delivery` and `delivery_at`.
Times are UTC ISO 8601. Inapplicable fields are null. `matter` can be
[present as well](#matter).

- `content` contains `decision`, `background`, `recommendation`, boolean
  `waiting` and `meanwhile`. When waiting, describe what has stopped.
  Otherwise describe what goes on and include `needed_by` and
  `cost_of_change`. Dates are for display. Optional `options` has two
  to six entries with `label` and `description`. `order` is present only
  as `true` and needs options.
- `open` can become `withdrawn` with a reason, `closed` on deletion or
  revocation, or `answered` with `answer` containing nullable `option`,
  nullable `comment` and `at`. The key `order` exists only if an order was
  given. `option` is null then. Display all text as untrusted.
- An answer starts as `kept`. The server saves `handed_over` before
  releasing the answer once. Receipt stays unknown until `accepted`.
  An agent can still read it. Deletion or revocation makes a kept
  answer `impossible`.

Active rows (open and kept) are limited to 10 per agent and 200 total.
Of the other rows the newest 200 remain, ordered by completion
(`final_at`), as long as their JSON has at most 1,585,000 bytes together.
At least 50 always fit. Older ones are gone, also for a closed matter.
The encoded JSON limits in bytes are 15,000 for content, 5,000 for a
comment and 2,000 for a withdrawal reason. A row without exchanges
has a 24,000-byte limit.

### Matter

`matter` names the [matter](matters.md) that was open in the agent's room
when the server read it for the question. The server sets it once. Neither
the agent nor a client can name it.

| Value | Meaning |
|---|---|
| Key absent | No matter was open, or the question is older than this field |
| `{id, title}` | The matter, with its title at that time |
| `{id, title: null}` | Its stored title could not be entered today. Show the ID |
| `null` | The server could not find out within 500 ms |

Closing or renaming the matter, a move, a deleted room, a rewrite and an
answer leave it alone. Closing a matter leaves its open questions open. To
show the questions of a matter, select the retained rows by `matter.id`.

Room and matter are read one after the other before the question is
saved. A matter can close in between, or open in a room that the agent has
just left. Agents get no `matter` in any reply to these tools. They can
[read the open matter](matters.md#what-agents-can-read) of their room instead.

### Invisible text

A text counts as empty if every character is white space, a control,
U+2800 or in Unicode's `Default_Ignorable_Code_Point`. That refuses, for
example, a comment with only zero-width spaces. Such characters inside
visible text stay unchanged. The check applies to what a request brings.
Text stored earlier stays readable. Markdown that renders as nothing
passes.

### Exchanges

A row can also contain `exchanges`, one to three entries in order. Entry
number N holds a counter-question about revision N. Its fields are
`text`, `at`, `delivery`, `delivery_at`, `reply` and `replied_at`. Only the
last entry may lack a reply, in which case both reply fields are null.
The revision equals one plus the number of replies. The row holds the
latest content only. Treat both sides as untrusted Markdown.

An open row whose last entry lacks a reply is waiting for the agent.
The row's own delivery still describes the answer. An entry may be
`handed_over` or `accepted` even after the question ends. Otherwise:

- A replied entry is `not_needed`.
- An unanswered entry is `kept` while open, `impossible` when closed and
  `not_needed` after an answer or withdrawal.

Both `text` and `reply` allow 1,500 JSON bytes each. Before accepting the
first exchange the server reserves room for three full exchanges, the
matter, the largest content and the longest answer through handover. A long room
name in stored data can exceed this budget. The row limit with
exchanges is 31,700 bytes. An answer to revision 2 or higher from a
client unaware of revisions fails with `revision_unsupported` before
saving. A wrong revision still gives `stale_revision`.

See [ADR-0091](../../adr/0091-operator-questions.md) for recovery limits.

## Wrapper channel

Declare `operator_questions: "v1"` on `wrapper:<agent_id>` and check for
the same value on the join reply. Other connections receive no notice
and requests fail with `questions_unavailable`. All question events carry
flat `version: "0"`. The server takes the agent ID from the channel.
The owner verifies the delivery binding and checks for revocation on
every request, including reads and confirmations. For a new question the
channel first reads the room and its matter. That delays only this
connection, by up to 500 ms each.

To handle exchanges, declare `operator_question_exchanges: "v1"` as well
and require both echoes. Only such connections can revise a question,
receive hints for counter-questions, claim them or confirm their
delivery. Connections with only the first capability still get answers,
including answers on rows with exchanges.

The same capability covers ordered answers. Without it, a question with
`order` is refused with `questions_unavailable`. A connection without it
gets no hint for an answer with an order, and its claim skips it. The
answer stays `kept` until a supporting connection claims it. An answer to
such a question with only a comment is an ordinary answer.

| Event | Request | Success |
|---|---|---|
| `operator_question_ask` | `question_content` (the content above) | `question_id`, `revision` |
| `operator_question_revise` | `question_id`, `revision`, `question_reply`, `question_content` | `question_id`, new `revision` |
| `operator_question_withdraw` | `question_id`, `revision`, `question_reason` | `question` |
| `operator_question_read` | Optional `question_id` | `questions` |
| `operator_question_claim` | No other fields | `question` or null in that field |
| `operator_question_accepted` | `question_id`, optional `revision` | Version only |

Without an ID, read returns summaries with `id`, `decision`, `state`,
`revision`, `asked_back` (waiting for the agent), `delivery`, `asked_at`,
`answered_at`, `final_at` and `delivery_at`.
An ID selects one complete row. Other agents' IDs give
`unknown_question`. A read leaves the delivery state unchanged.

A revision requires a pending counter-question on the named revision.
Otherwise expect `not_asked_back`, `stale_revision` or `question_final`
(with the final row). Send a nonblank reply and the whole replacement
content. Success increments the revision by one. Repeating the same
revision request cannot answer a later counter-question.

The server pushes `operator_question_waiting` with just the version after
saving an answer or counter-question. Join and store startup give
one hint per agent and supported kind of kept input. The channel
subscribes before asking the store to check, so a concurrent save can
produce two hints. Confirming a counter-question can also repeat the
hint if the answer to the same question is still `kept`.
An unavailable store sends none.

Claim only when ready for an input.
A claim takes the oldest supported kept input. An open row delivers
its last counter-question. An answered row delivers its answer.
Another claim takes the next one even if the previous reply was lost.
A pending reset or planned
disconnect prevents a claim. Confirm only after the engine takes
the input. For an answer send just the question ID. For a
counter-question also send the revision it was about. A present
revision must be an integer identifying an exchange. Null and out-of-range
values give `invalid_payload`. Repeating a confirmation is safe.

Before saving a handover the owner checks that the channel process is
alive and that less than 4.5 seconds have elapsed since the channel
called it. Otherwise it refuses the claim with `agent_leaving` and keeps
the input. The 5-second call can still time out during a save. The
wrapper's 60-second wait for a claim does not extend the owner's deadline.

A read with no owner or a timeout returns `questions_unavailable`.
For writes, a timeout or `question_change_unconfirmed` leaves the save outcome
unknown. Never repeat an ask automatically. Check the server record
with `my_questions` first. If a claim reply was lost, read the question
by ID while the row is retained.

In addition to the client errors above, `too_many_questions` means an
active limit was reached. A superseded connection or blocked claim
gets `agent_leaving`. A withdrawal that lost a race gets `question_final`
with the row. A premature confirmation gets that reason without a row.

For invalid wrapper input, `fields` lists known invalid names and uses
one `unknown_field` entry for all unrecognized keys.
Phoenix filters the question content, reply, reason and comment in channel
arguments. Conversation envelopes can still contain input text in
debug logs, as with ordinary operator instructions.

## Shared wrapper tools

Claude Code and Codex app-server register three tools when the initial join negotiates
`operator_questions: "v1"`. A session without the capability cannot gain them
on reconnect. Requests require a live join with the capability. The
wrapper ignores replies from an earlier join.

The tools always show the fields for counter-questions. A reply needs an
initial join that also negotiated `operator_question_exchanges: "v1"`.
Without it the wrapper refuses the reply with `questions_unavailable`
and sends nothing. The same holds for a question with `order`. The join
that carries the request must support it as well.

All three refuse unknown fields before sending. A misspelled field would
otherwise be missing from the question or read the wrong row. Claude Code
names an unknown top-level field in the refusal. Codex app-server reports
it as `unknown_field`.

- `leave_question` takes the content fields and returns `question_id`
  without waiting for an answer. `order: true` asks for all `options` in an
  order. The tool drops `false`. On `question_too_large` the result
  gives the [content limit](#rows) and suggests shortening `background`
  or moving long references to a file the operator can open and
  including its location.
  Together `question_id`, `revision` and `reply` answer a
  counter-question and replace the whole content. A partial set is refused
  by name and leaves no second question. Success returns `question_id` and
  the new `revision`. If an answer or a withdrawal came first, the refusal
  has the final `question`. After an unknown outcome, repeating the same
  call is safe because it names the revision.
- `withdraw_question` takes `question_id` and `reason`. The default revision is 1.
  An optional `revision` names a revised question.
- `my_questions` lists the caller's summaries or reads one complete row
  by `question_id`. Reading a kept answer does not claim it. The same
  answer can still arrive as input, so act on it only once.

The wrapper formats a claimed answer with its question ID and a reminder
that it grants no tool permission. The decision and selected option text
share one JSON line. The operator's choice number and comment follow on
separate lines when present. For an ordered answer that line lists all
options, each with its number, in the operator's order. The operator's
line repeats only the numbers. A claimed open row stands for its last
counter-question. That input names the question ID and the revision, asks
for a reply with `leave_question` and ends with the operator's text. Its
confirmation carries the revision, so that it cannot be mistaken for the
confirmation of the answer. Peer messages keep their inter-agent header
even if the body quotes the same text.
