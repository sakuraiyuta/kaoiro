---
title: Assignment panels (panels/v2)
status: accepted
last_updated: 2026-12-31
description: How to read, display and write assignment panels with stage times.
---

# Assignment panels

[ADR-0095](../../adr/0095-assignment-panels.md) defines the scope.
The server accepts assignment panels after the
[wrapper join](channels.md#wrapper-state-sheets) negotiates
`panel_catalog: "v2"`. See the
[display row](../../../protocol/fixtures/panels-v2.json) for an example.

## Reading a panel

Keep `panels.v1` in `client_declaration.features` and add `panels.v2` once
the client can render every component and state here. The `drawn` hint
still checks `panels.v1`. A v1 client can show the complete text even
when it cannot draw the table.

Use the same [state sheet events](channels.md#read-only-panels) for
operator and admin clients. Viewers receive no panel. Each entry in
`panels` (live snapshot or closed reply) and the `row` of `panel_changed`
has these fields like the example. Replace the whole author's frame
on each revision. Clear old views on reset or loss of access.

- `agent_id` identifies the author. `reported_at` is the UTC update time
  of the whole panel and can include fractional seconds.
- `revision` is a positive safe integer.
  - It increases with each replacement by the same author on the same target.
  - On one connection, changes arrive in order after the baseline. Replace
    the author's row with each one as it arrives, without comparing
    revisions ([State sheets](channels.md#state-sheets)).
  - To tell which of two rows of the same author and target is newer, compare
    `revision`, not times. Clocks can move back.
- `title` is a single line. `text` is the complete plain-text alternative.
- `surface` contains exactly `version: "1.0"` and `createSurface`.
  The latter contains `surfaceId: "panel"`, `catalogId` and `components`.
  Match this literal ID locally, without fetching it.

`https://github.com/sakuraiyuta/kaoiro/catalogs/panels/v2`

For this ID, use the checks below in place of the v1 catalog check in
[Read-only panels](channels.md#read-only-panels).

The first component is exactly `{id:"root",component:"Column",children}`.
Its children are the strings `b1` through `bN` in order, one per following
leaf (1–4). Each leaf has that `id`, its case-sensitive `component` and
the fields below. Require exact keys throughout. Render the complete
surface or fall back to the entire text on any mismatch or unknown ID.
Show a fixed notice if the text is empty or contains any character
forbidden below except LF. Never execute markup, follow links, resolve
references elsewhere or reuse components across panels.

## Blocks and cells

All free strings are nonempty single lines. Reject U+0000–001F, 007F–009F,
061C, 200E–200F, 2028–202E and 2066–2069. Only generated LF is allowed in
`text`. Keep surrounding spaces and isolate each value's writing direction.
Limits below count UTF-8 bytes. The panel title allows 96.

Exactly one leaf is `Assignments`, with two ordered arrays.

- `stages` has 1–6 objects `{key,name}`. Names are distinct, up to 48.
- `rows` has 1–20 objects `{key,title,agent_id,cells}`. The row title
  allows 96. The assignee is null or 1–256 ASCII letters, digits, dots,
  underscores or hyphens. Match the entire string, including its end.
- Keys are 1–32 ASCII letters, digits, underscores or hyphens, unique
  within each array. Compare keys and names exactly, including case.
- Each row's `cells` has one entry per stage in the same order. Null
  means not started. For done and active require `{state,at,source}`.
  For stopped and skipped require `{state,reason}`, with reason up to 96.

| State | Words | Mark | Second line |
| --- | --- | --- | --- |
| `done` | Done | Green disc, white check | Change time |
| `active` | In progress | Yellow disc, dark triangle | Change time |
| `stopped` | Stopped | Red ring and slash | Reason |
| `skipped` | Left out | Grey disc, double arrow | Reason |
| null | Not started | Dash only | None |

`at` is an actual UTC date and time in `YYYY-MM-DDTHH:MM:SSZ`.
`source` is `server` or `author`. Mark author times visibly and in speech.
Show the zone. The built-in dashboard displays UTC and drops the seconds
without rounding. Keep seconds in the data. A time can exceed the latest
panel update after a clock change.

Other leaves follow the same rules as v1.

- `Text` has `text` (384).
- At most one `Table` has `columns` (2–6 headings of up to 96) and `rows`
  (1–10 arrays of the same width). Each cell is a string or `{mark,text}`
  with mark `plus`, `minus` or `equal`. The string or text allows 256.
- At most one `Steps` has `items` (1–12 objects with `state`, `text` and
  optional `note`). State is `done`, `active` or `planned`. Text and note
  each allow 256.

## Presentation

Keep the read-only frame, author and update time neutral. Show a bold work
title, then the assignee and the named stages. Use the directory name and
picture when available, the literal ID for unknown or deleted agents, and
"Unassigned" for null. Never infer activity or animate the row. In a narrow
layout, group by job with two columns of labelled stages below its owner.
Only the built-in dashboard uses a scrollable table with names and no
pictures in place of this layout.

Show words beside marks except for null, which shows only a dash.
Include a legend below and enough contrast in both themes. Localize labels.
Give the dash an accessible name. Provide table headers or the text
alternative without reading both. Text uses quoted JSON strings, spaced
pipes, the words above and UTC times with seconds dropped. Only author
times have a space and `(author)` after UTC. Use the supplied text
verbatim, including reasons.

## Authoring and storage

Submit `{title,blocks}` with leaf fields only, omitting id and component.
Reject invisible-only strings on input. The compact JSON input including
escapes and original offsets allows 10,240 bytes. Do not apply this cap to
expanded data. Store the same shape with display cells and keep the catalog
ID alongside it. For timed cells send the string `done` or `active`.
For earlier work on a new row or stage send `{state,since}`, for example
`{"state":"done","since":"2026-12-28T10:00:00+09:00"}`.

Match row and stage keys against the same author's last panel on this
room and target. A new target, including opening or closing a matter,
starts fresh. Removing a row or stage and adding it back makes it new.
Renaming, moving or reassigning it preserves times. An unchanged state
keeps its time and source. A new timed state takes the write time truncated
to UTC seconds. Null and reason cells discard both time and source.

Normalize since to UTC first. Require whole seconds (00–59), years
0001–9999 before and after conversion, and Z or a signed offset
(`+HH:MM` or `-HH:MM`, 00–23 hours and 00–59 minutes,
excluding -00:00). Accept a new time up to the write second. An existing
cell, even null, cannot be backdated. Only a replay of the same author
instant and state is allowed, even after clock rollback. Omit since on
updates. Reading back all author times can exceed the input budget.

Reject the whole change on error. Paths use zero-based indices.
`too_large` gives field, actual, limit and unit (items or bytes).
`invalid_payload` gives field and expected. For since use respectively
`YYYY-MM-DDTHH:MM:SS with Z or an offset`, `not later than now`, or
`plain done or active, since is only for a new row or stage`.
