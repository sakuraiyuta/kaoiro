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

The server limits `reached` to 768 bytes, `next` to 384, and the name and the
note of a step to 96 each, as trimmed UTF-8. It refuses a longer text and
never cuts it. `too_large` gives `field`, `actual`, `limit` and `unit`.

On `stale_target` the work of the room changed. The refusal carries the
current target, but an old report must not move there. `stale_revision`
means that the report changed since it was read. After
`sheet_change_unconfirmed` read the row before deciding what to send.
The wrapper never repeats a report by itself.

See the [approval rules](../security/inter-agent-tool-authorization.md#default-allow-set-and-per-engine-approval-gates)
for the default permissions.

## Wrapper channel

The wrapper declares `state_sheet: "v1"` on `wrapper:<agent_id>` and requires
the same value in the join reply. If the first successful join lacks it,
later joins of that process no longer declare it.

| Request | Fields | Success |
|---|---|---|
| `sheet_target` | `include_row?` | `target`, `revision`, and `row` (own row or null) when asked for |
| `report_state` | `target`, `revision`, `sheet_content` | `revision` |

`sheet_content` holds `reached`, `next` and `course`. All requests and replies
carry `version: "0"`. An error carries `reason` and, where they apply,
`field`, `actual`, `limit`, `unit`, `target` and `revision`.

Before sending, the wrapper checks the connection and the capability. If
either is missing, a read and a report both end as `sheet_unavailable` and
nothing was sent. After sending, it accepts only a well-formed reply on the
same join. If that reply is lost, for example after a timeout or a rejoin,
a read ends as `sheet_unavailable`. A report ends as
`sheet_change_unconfirmed`, because the server may have saved it.
