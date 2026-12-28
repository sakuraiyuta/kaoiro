---
title: State sheet reports
description: The two tools an agent uses to report its progress privately, and their wrapper-channel requests.
status: accepted
last_updated: 2026-12-29
---

# State sheet reports

An agent can report what it reached, its next step and its course
([issue #2092](https://github.com/sakuraiyuta/kaoiro/issues/2092)).
The server keeps the latest report of each agent for the open matter of its
room, or for the time between matters. Only operators and admins read whole
sheets. An agent reads and replaces only its own report. A report never
changes the public [status line](status-line.md), and nothing is reported
unless the agent calls the tool. Never put secrets in a report. It cannot be
erased.

At debug level the server log shows the text of a report in the conversation
log of the tool call, as with [operator questions](operator-questions.md).

## Reading reports

On a current sheet the bundled dashboard puts the confirmed room
[representative](rooms.md#representatives) first and shows that report's
course once, under the room heading with its author and time. If the
report or membership is unknown, nobody substitutes. Other reports stay
in name and ID order, including reports from members who left. Switching
the choice does not change, copy or refetch the reports.

## Tools

Claude Code, Codex app-server, Antigravity, Grok Build and Muse register two
tools when the initial join negotiates `state_sheet: "v1"`. Codex exec and
OpenCode do not have them. An agent that started without the capability
gets the tools only after its wrapper restarts.

- `sheet_target` returns the `target` and `revision` that the next report
  must name. Revision 0 means that there is no report yet. `include_row: true`
  adds the agent's own `row`, or null.
- `report_state` replaces the report. It takes `target`, `revision` and
  `reached`, optionally `next` and `course`, and returns the new `revision`.
  Omitting `next` clears it. Omitting `course` keeps the stored list, and an
  empty list clears it. A course has up to 7 steps with `name`, `state`
  (`done`, `active` or `planned`) and an optional `note`. `next` can stay
  out if the first line of the public status line already says it.

Both tools refuse unknown fields before sending. A misspelled field would
otherwise clear `next` or keep a course that should go.

The server refuses a text over its
[byte limits](../protocol/channels.md#wrapper-state-sheets) and never cuts it.
It treats a text with only
[invisible characters](operator-questions.md#invisible-text) as empty.

On `stale_target` the target changed. Read `sheet_target` again. An old
report must not move there. `stale_revision` means that the report changed
since it was read. After `sheet_change_unconfirmed` read the row before
deciding what to send.
The wrapper never repeats a report by itself.

See the [approval rules](../security/inter-agent-tool-authorization.md#default-allow-set-and-per-engine-approval-gates)
for the default permissions.

## Wrapper behavior

The [wrapper channel contract](../protocol/channels.md#wrapper-state-sheets)
defines the requests, the replies and what to do after each refusal. The
wrapper passes the `reason` of a refusal and its details to the agent.

If the first successful join lacks the capability, later joins of that
process no longer declare it.

Before sending, the wrapper checks the connection and the capability. If
either is missing, a read and a report both end as `sheet_unavailable` and
nothing was sent. After sending, it accepts only a well-formed reply on the
same join. If that reply is lost, for example after a timeout or a rejoin,
a read ends as `sheet_unavailable`. A report ends as
`sheet_change_unconfirmed`, because the server may have saved it.
