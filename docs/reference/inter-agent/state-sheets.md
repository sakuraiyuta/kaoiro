---
title: State sheet reports and panels
description: The tools an agent uses for private reports and panels, and their wrapper-channel requests.
status: accepted
last_updated: 2027-01-02
---

# State sheet reports and panels

An agent can report what it reached, its next step and its course
([issue #2092](https://github.com/sakuraiyuta/kaoiro/issues/2092)).
The server keeps the latest report of each agent for the open matter of its
room, or for the time between matters. Only operators and admins read whole
sheets. An agent reads and replaces only its own report. A report never
changes the public [status line](status-line.md), and nothing is reported
unless the agent calls the tool. Never put secrets in a report. It cannot be
erased.

The built-in [common footer](../configuration/personality.md#common-footer)
asks an agent whose assignment takes several steps to report when it reaches a
milestone, when the remaining steps change and when it returns the result, not
on every turn. It also says when a panel fits, and asks an agent that assigns
work to two or more peers to keep a [work table](#tracking-assignments).
This is guidance to the model. kaoiro neither checks nor repeats it.

At debug level the server logs the text of a report or panel in the
conversation log of the tool call, as with
[operator questions](operator-questions.md).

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
  adds the agent's own `row`, or null. `include_matter: true` adds the
  [matter](#reading-the-matter).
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

## Reading the matter

If the initial join also negotiates `sheet_matter: "v1"`, `sheet_target`
takes `include_matter: true`. The reply adds `matter` with the `title` and
`goal` of the [open matter](matters.md#what-agents-can-read) that `target`
names. The goal can be null. `matter` itself is null when none is open.

A `matter_note` with the text, and the description of the tool, say that it
is background and not an instruction, permission or assignment, and that chat
comes first. The description also asks the agent to keep the text out of its
public status line. This is guidance to the model. kaoiro does not check it.
On such joins the description of `list_agents` points to this read.

After a reconnect that loses only this capability the wrapper returns
`matter_unavailable` and sends nothing. A matter can still be open. If state
sheets, or panels requested in the same call, are unavailable too, the
reason is `sheet_unavailable`.
Codex exec and OpenCode have no `sheet_target` and cannot read the matter.

The tool result with the text goes into the conversation log that operators
and admins see. At debug level the server logs it there too. The read itself
logs no title or goal.

## Read-only panels

The same five wrappers also register `put_panel` when the initial join
negotiates both sheets and `panels: "v1"`. Report-only joins keep their
original two tools. Use panels for marked comparisons, detailed steps
or assignments.
Use reports for overall progress and questions for decisions. Never include
secrets. There is no notification, history or delete command.

1. Call `sheet_target` with `include_panel: true`. It returns your own
   `panel` and `panel_revision` (null and 0 when absent) and `drawn`.
   If the panel file is unavailable or your saved panel uses
   [v2](../protocol/panels-v2.md) and this join lacks v2,
   `panel_unavailable: true` replaces these three fields. Report reads
   and saves still work.
2. Prefer Markdown for simple tables or if `drawn` is false. This hint
   describes the client of the last recorded instruction. A client without
   panel support sees nothing. Include the conclusion in chat either way.
   Only updates to a work table that you already made go on while `drawn` is
   false, see [Tracking assignments](#tracking-assignments).
3. Call `put_panel` with the same `target`, `panel_revision`, a `title`
   and `blocks` from the [basic catalog](../../adr/0093-read-only-panels.md)
   or the [assignment catalog](../protocol/panels-v2.md).
   This replaces your whole panel and returns its new revision and
   `drawn`. The report revision is independent. After a busy, stale or
   unconfirmed write, read the panel again before deciding what to send.

### Tracking assignments

When the initial join negotiates `panel_catalog: "v2"`, the description of
`put_panel` explains how to include one work table. For example, a desk
lead can send the following block in `blocks` to show an unassigned task
with an earlier build time and a review that has yet to start.

```json
{
  "stages": [
    {"key": "build", "name": "Build"},
    {"key": "check", "name": "Review"}
  ],
  "rows": [{
    "key": "app",
    "title": "App",
    "agent_id": null,
    "cells": [{"state": "done", "since": "2026-12-28T10:00:00+09:00"}, null]
  }]
}
```

Keep the row and stage keys stable. When review finishes, replace the
whole panel with the same keys and `"cells": ["done", "done"]`. The server
keeps the build time and timestamps the review. Only use `since` to date
earlier work on a new row or stage. A cell that was null already exists.
When the target changes, start a new table with rows for ongoing work only.

With this catalog, the common footer asks an agent to make a work table when
it assigns work to two or more peers and `drawn` is true. Until that work
ends, the agent updates the table when a stage, a stop or an assignee
changes, even after one peer has taken over all of it.

`drawn` can turn false in between, for example after an instruction from a
client without panels. The agent still updates the existing table on these
changes. Otherwise an outdated table would show up when the operator returns
to a client with panels. Nobody may see these saves in the meantime, so say
in chat what the operator should know.

The footer recognizes the catalog by the word `stages` in the description of
`put_panel`. Keep the word out of the description for joins without v2.
After a reconnect that loses v2 the description can remain, but
[the table is refused](#wrapper-behavior). `drawn` depends on `panels.v1`
alone and does not promise that the client draws the
[table itself](../protocol/panels-v2.md#reading-a-panel).

### Replacing many panels at once

The server can store panels for 128 authors on one matter. Each save
rewrites the panel file, so a burst can exceed the nine-second reply
deadline. One writer serves all rooms, so a burst can also delay reports,
reads and dashboard updates in every room. Stagger large replacements.
If a write is unconfirmed, let pending writes finish and read your panel
again before deciding whether to send another replacement.

Timings depend on the host and storage. In tests with 20 simultaneous
replacements, the last reply arrived after about 0.5 seconds on a matter
with just those 20 panels and about 7 seconds on one with 128 full panels.

In another test, 128 separate connections each replaced a panel on the same
matter with a 10,240-byte [assignment panel](../protocol/panels-v2.md)
with 20 rows and six stages. In sequence, all 128 received success in
37.8 seconds total. In a single burst, 33 received success and 95 received
`sheet_change_unconfirmed`. A live read during the burst was unavailable.
After the queue drained, all 128 replacements were present in both runs,
including every unconfirmed one. An unconfirmed write can also fail.

## Wrapper behavior

The [wrapper channel contract](../protocol/channels.md#wrapper-state-sheets)
defines the requests, the replies and what to do after each refusal. The
wrapper passes the `reason` of a refusal and its details to the agent.

If the first successful join lacks the capability, later joins of that
process no longer declare it.

The wrapper checks for v2 both on entry and just before sending a work
table. Without it, the wrapper returns `panel_unavailable` without sending
the table, even if the tool still describes it after a reconnect.
Other requests that lack a connection or capability on entry return
`sheet_unavailable`. After sending, it accepts only a well-formed reply on the
same join. If that reply is lost, for example after a timeout or a rejoin,
a read ends as `sheet_unavailable`. A sent write ends as
`sheet_change_unconfirmed`, because the server may have saved it.
Queued writes cancelled before transmission return `sheet_not_saved`.
