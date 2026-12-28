---
title: Read-only panels on state sheets
status: accepted
date: 2026-12-29
last_updated: 2026-12-29
related_adrs: [88, 91, 92]
---

# ADR-0093 — Read-only panels on state sheets

## Context

Comparisons with marked cells and procedures with step states benefit from
a dedicated view ([issue #2094](https://github.com/sakuraiyuta/kaoiro/issues/2094)).
A general UI message lets an author choose references, bind data and
request behavior. Even validating that graph would leave size, catalog
selection and impersonation risks. Requiring a second, handwritten text
version would let readers see different claims.

## Decision

Accept one compact title and list of blocks. The server derives a fixed
[A2UI 1.0](https://a2ui.org/specification/v1.0-a2ui/) surface and a quoted
text rendering from the same fields. The compact form also avoids spending
model tokens on IDs and routing. Prefer Markdown for simple tables or when
rendering is uncertain. Keep the conclusion in chat even when drawn.

Protocol maintainers own the immutable v1 catalog and its
[shared examples](../../protocol/fixtures/panels-v1.json). Review any
extension under a new catalog ID, specifying limits and text rendering
and retaining old decoders. Treat the ID as a literal, never a URL to
fetch. The first implementation unit covers this catalog only.

All objects have exactly the keys shown below. Cap the compact JSON of
`{title,blocks}` at 3,072 UTF-8 bytes including escapes. Preserve strings
as given. Require visible single lines without C0, DEL, C1, line and
paragraph separators or bidi controls. All string limits are UTF-8 bytes.

- Title up to 96 and one to four blocks in order.
- Text `{text}` up to 384.
- At most one Table `{columns,rows}` with two to six headings of up to
  96 each and one to ten rows of that width. Each cell is a string or
  `{mark,text}` with mark `plus`, `minus` or `equal`. Limit either value to 256.
- At most one Steps `{items}` with one to twelve `{state,text,note?}`
  entries. State is `done`, `active` or `planned`. Limit text and optional
  note to 256 each.

Generate a single Column root and one leaf per block. Clients check the
whole shape again in a fresh context per revision. Show literal values
inside a neutral frame with server author ID and UTC time. Fall back to
text for an unknown catalog or malformed surface, or a fixed notice for
unsafe text. The text labels title, blocks, headings, rows and steps.
Only generated line breaks separate lines. Quote each string as JSON,
separate values with spaced pipes and put marks and states outside quotes.
No actions, styling, links, data model, badges or notifications. Questions
belong to [operator questions](0091-operator-questions.md).

Use [state sheet](0092-state-sheets.md) ownership, targets, pruning and
save ordering. Keep one whole panel per author and target with its own
revision. Store compact content and catalog ID in a separate file per
target alongside reports. This limits rewrites and isolates file failures.
Revalidate on load. Apply the invisible-only text check only on input so
changes to the character list cannot hide stored panels.
Refuse unavailable panels while keeping reports usable.
Only operators and admins read lists. Authors read and replace their own
panel. A rendering hint conveys neither authority nor delivery.

## Consequences

Clients with no panel support miss even the text. Agents can ignore the
advice to repeat conclusions. Prose can still mislead. There is no delete
operation or history. Storage grows with matters. Restore matters, reports
and panels together. Writes share one queue, so bursts can delay reports.
A timeout can precede a save. Read back before deciding to replace again.
