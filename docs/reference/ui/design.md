---
title: kaoiro design principles
description: Visual design specification for the dashboard/UI. Written in DESIGN.md format (YAML tokens + prose), affirming the existing implementation (dashboard/src/) as the canonical source.
status: accepted
last_updated: 2026-12-31
related: [overview, personas, protocol, responsive-layout, responsive-reachability, rooms]
format: stitch-design-md
version: alpha
name: kaoiro Dashboard
colors:
  primary: "#8089a6"
  bg: "#14141d"
  bg-card: "#1b1b27"
  bg-elevate: "#1d1d2c"
  line: "#2b2b3a"
  fg: "#d7dae6"
  fg-dim: "#6d7186"
  state-idle: "#8089a6"
  state-sending: "#d8b45c"
  state-thinking: "#7fd4e8"
  state-tool_running: "#f2d27c"
  state-waiting_permission: "#c9a2f5"
  state-waiting_question: "#e0a6e6"
  state-waiting_input: "#98df9a"
  state-done: "#7fe3c5"
  state-error: "#f08498"
  state-disconnected: "#4d4f63"
typography:
  h1:
    fontFamily: IBM Plex Mono
    fontSize: 1.1rem
    fontWeight: 600
    letterSpacing: 0.35em
  h2:
    fontFamily: IBM Plex Mono
    fontSize: 0.95rem
    fontWeight: 600
    letterSpacing: 0.1em
  body:
    fontFamily: IBM Plex Mono
    fontSize: 0.85rem
    lineHeight: 1.5
  body-sm:
    fontFamily: IBM Plex Mono
    fontSize: 0.75rem
    lineHeight: 1.5
  metadata:
    fontFamily: IBM Plex Mono
    fontSize: 0.7rem
    letterSpacing: 0.1em
  caption:
    fontFamily: IBM Plex Mono
    fontSize: 0.65rem
  micro:
    fontFamily: IBM Plex Mono
    fontSize: 0.6rem
  input:
    fontFamily: IBM Plex Mono
    fontSize: 0.85rem
    lineHeight: 1.4
spacing:
  xs: 0.25rem
  sm: 0.4rem
  md: 0.6rem
  lg: 1rem
  xl: 1.5rem
  "2xl": 2rem
rounded:
  sm: 0.3rem
  md: 0.4rem
  lg: 0.5rem
  pill: 9999px
components:
  card:
    backgroundColor: "{colors.bg-card}"
    textColor: "{colors.fg}"
    rounded: "{rounded.lg}"
    padding: 1.1rem
  button:
    backgroundColor: "{colors.bg-card}"
    textColor: "{colors.fg}"
    rounded: "{rounded.md}"
    padding: 0.45rem 0.55rem
  button-danger:
    backgroundColor: "{colors.bg-card}"
    textColor: "{colors.state-error}"
    rounded: "{rounded.sm}"
    padding: 0.45rem 0.5rem
  button-restore:
    backgroundColor: "{colors.bg-card}"
    textColor: "{colors.state-waiting_input}"
    rounded: "{rounded.sm}"
    padding: 0.45rem 0.5rem
  input:
    backgroundColor: "{colors.bg}"
    textColor: "{colors.fg}"
    rounded: "{rounded.md}"
    padding: 0.6rem 0.7rem
  textarea:
    backgroundColor: "{colors.bg-card}"
    textColor: "{colors.fg}"
    rounded: "{rounded.md}"
    padding: 0.5rem 0.7rem
  permission-dock:
    backgroundColor: "{colors.bg-card}"
    textColor: "{colors.fg}"
    rounded: "{rounded.lg}"
    padding: 0.7rem 0.8rem
  lamp:
    size: 0.7rem
  badge:
    backgroundColor: "{colors.state-waiting_permission}"
    textColor: "{colors.bg}"
    rounded: "{rounded.sm}"
    padding: 0.12rem 0.4rem
  meter:
    backgroundColor: "{colors.bg}"
    rounded: "{rounded.sm}"
    height: 0.35rem
  slash-menu:
    backgroundColor: "{colors.bg-card}"
    textColor: "{colors.fg}"
    rounded: "{rounded.md}"
    padding: 0.25rem
---

# kaoiro design principles

> This file follows the [DESIGN.md format](https://github.com/google/design.md) (alpha). The YAML frontmatter is the canonical token set; prose explains **why** each value exists and how to apply it. Read both together to understand the intent.
>
> [personas.md](../../specs/personas.md) is canonical for persona portraits and expression acting. This document covers the dashboard UI only.

AgentCard and AgentDetail display **Compacting** (Japanese **圧縮中**)
beside the state label for the current live envelope's literal-true
[compaction marker](../protocol/envelope.md#advisory-compaction-marker).
It follows the current envelope immediately, independently of the delayed
state label, and is hidden for disconnected/directory-only entries.

## Overview

Card and detail also show a localized work-state badge from the agent's
[status line](../inter-agent/status-line.md#writing-a-line), outside its body clamp.

**Lab control-board tone meets character chrome.** The dashboard is an operator console for monitoring multiple CLI AI agents side by side. It uses a near-monochrome foundation where **only state (the agent's “face color”) carries saturation**. As the project name “kaoiro = face color” suggests, saturation signals state rather than decorating the UI.

The base uses only deep indigo-black (`{colors.bg}`) and a body color slightly grayer than paper (`{colors.fg}`). All visual noise (borders, card boundaries, subtle text differences) stays within **three gray steps between bg and fg**. Only when an accent is needed—an agent starts thinking, requests permission, or stops with an error—does its state color appear simultaneously on the card outline, lamp, and text accent.

The UI's primary goal is to make these three facts readable at a glance:

1. **Which agent is in which state** (state palette + facial expression double encoding)
2. **Who is waiting for the operator** (blinking badge + blindspot indicator)
3. **Recent messages and tool-call history** (an internally scrolling log stream)

Every expression carries the implicit constraint that it can be disabled cleanly
with **prefers-reduced-motion**. Sway, bounce, and blink encode state rather than
atmosphere, so disabling them never removes information.

## Colors

**The color system has two layers, 5 + 10.** The upper layer has five neutrals for
the UI shell (background, card, line, foreground, dim foreground). The lower layer
is a state palette with one fixed color for each of the ten states: the nine that
a wrapper raises (`KaoiroState`) and the server-derived `disconnected`.
**Nothing outside state colors is saturated**, except the work-state marks of
an [assignment table](#state-sheet).

### Brand Primary

kaoiro intentionally has no single brand color, but DESIGN.md consumers require a
`primary`; alias the **normal-state representative `{colors.primary}` (equal to
`state-idle`)** as primary. Treat the color worn by every card in normal operation
as “kaoiro's face when it is idle.” The state palette itself is the identity, so
there is no fixed brand color; `primary` exists only as a compatibility shim for
tools.

### Neutral Shell

- **bg (`{colors.bg}`)** — Base of every screen: deep indigo-black. Avoiding pure black and adding slight warmth lets state colors (especially warm sending/tool_running) stand out.
- **bg-card (`{colors.bg-card}`)** — Surface for cards, buttons, textareas, and docks. One step brighter than bg, lifting the structure by one level.
- **bg-elevate (`{colors.bg-elevate}`)** — Used only in the body-top radial gradient (`radial-gradient(120% 90% at 50% -20%, {colors.bg-elevate} 0%, transparent 60%)`). A faint light source at the top of the scroll shows that the screen is not an infinite plane.
- **line (`{colors.line}`)** — Reserved for 1px borders. Every outline without a state accent uses this color.
- **fg (`{colors.fg}`)** — Body text. Shifted toward 88% gray instead of pure white for comfortable long viewing.
- **fg-dim (`{colors.fg-dim}`)** — Metadata, timestamps, disabled states, and captions. Midway between fg and bg: readable but recessed.

### State Palette (canonical)

It maps one-to-one to the nine states defined by the protocol plus the
server-derived `disconnected`. **This mapping must match protocol.md.**

| state | token | Hue | Appears |
|---|---|---|---|
| idle | `{colors.state-idle}` | Blue-gray | Normal lamps and borders |
| sending | `{colors.state-sending}` | Warm amber | Sending textarea border + tint |
| thinking | `{colors.state-thinking}` | Cool cyan | Thinking lamp, `code` decoration |
| tool_running | `{colors.state-tool_running}` | Bright amber | Tool-running lamp and linked flash |
| waiting_permission | `{colors.state-waiting_permission}` | Wisteria | Permission-dock outline and attention badge |
| waiting_question | `{colors.state-waiting_question}` | Pale violet-pink | AskUserQuestion dock outline and option emphasis |
| waiting_input | `{colors.state-waiting_input}` | Young-leaf green | Restore button and meter fill |
| done | `{colors.state-done}` | Mint turquoise | Completion lamp and facial cue |
| error | `{colors.state-error}` | Vermilion pink | Error badge and danger (terminate) button |
| disconnected | `{colors.state-disconnected}` | Recessed slate | Grayscaled sprite/card |

### `--tone` Variable (Component-level State Channel)

Each agent card/detail view has one CSS variable, `--tone`, dynamically switching
among the ten colors according to the current state:

```css
.card { --tone: var(--c-idle); }            /* 既定 */
.card[data-state="thinking"] { --tone: var(--c-thinking); }
/* …以下 9 状態すべて */
```

This changes card outline, lamp, glow, and title accent **simultaneously from one
switch**. Many places that do not directly reference `{colors.state-*}` in the
component spec (the YAML `components` above) use `--tone` in implementation; those
details live in prose because the DESIGN.md standard properties cannot express
them.

### Tinting via `color-mix`

When a state color is lightly applied as a background (sending textarea, danger
button hover, attention blinking pill), use `color-mix(in srgb, var(--tone) NN%,
var(--bg-card))` with 14% / 22% / 35% blends rather than a solid color. **Solid
fills are forbidden** (see Do's and Don'ts); this keeps state color as an accent,
not a surface.

## Typography

**One monospace family + tiny size gradations.** Build hierarchy with placement and
density, not type shape.

### Font stack

All text shares this stack:

```
"IBM Plex Mono", "JetBrains Mono", "Fira Code", ui-monospace,
"Cascadia Mono", monospace
```

Do **not use serif, sans-serif, or proportional fonts** (see Do's and Don'ts).
Using one monospace family visually connects CLI-agent output (snippets, paths,
JSON) with prose; it is not decoration.

### Size scale (semantic)

| Token | Value | Use |
|---|---|---|
| `h1` | 1.1rem / 600 / letter-spacing 0.35em | `kaoiro` title; open, not tight |
| `h2` | 0.95rem / 600 / letter-spacing 0.1em | Detail-view section headings and large state labels |
| `body` | 0.85rem / line-height 1.5 | Message body and log stream |
| `body-sm` | 0.75rem / line-height 1.5 | Notes and lists |
| `metadata` | 0.7rem / letter-spacing 0.1em | Timestamps, turn-boundary labels, Claude Code metadata |
| `caption` | 0.65rem | Agent chips and in-card labels |
| `micro` | 0.6rem | Badge and permission-pill text |
| `input` | 0.85rem / line-height 1.4 | textarea / input |

`letter-spacing` **opens as heading level rises** (0.1em → 0.35em); body text is
not tight. This echoes the rhythm of a printed handout: “title = sign, body =
page.”

### Weight

Use only two weights, `400` (default) and `600`. **Do not use bold = 700**; 700 is
visually too heavy inside cards with a monospace font.

Use `600` only for:

- h1 / h2 headings
- `.state` labels (state names)
- Primary buttons (`interrupt` / `back` / `blindspot` / `instruct` / `login`)

Do not tokenize this rule; usage depends on location.

## Asynchronous Markdown bodies

Chat and expanded status history share one lazy lexer worker per dashboard.
Pending bodies display complete source as text nodes with preserved whitespace.
The worker posts a start notification before lexing; handling it arms a single
1,000 ms main-thread watchdog. Current results received before its callback
retain the existing parser/sanitizer policy. Timeout, excessive nesting or
execution failure retains source with an explanation, without retrying it.
A worker `error` or `messageerror` after the start notification is that
body's execution failure (for example a token tree too deep to transfer back);
the worker is replaced for the next body. Before the start notification it is
a startup/transport failure, which disables formatting until page reload.
Bounded card, panel and collapsed-history previews remain synchronous.

The queue is FIFO, with one active job and the latest request per mounted body.
It has no maximum completion-time promise for arbitrary expanded histories.
Startup/asset loading is outside the watchdog; a busy or suspended main thread
can delay both starting it and termination. Parsing, sanitizing, token transfer,
Mermaid and layout remain on the main thread and have no execution-time bound.
Successful jobs reuse the worker until dashboard teardown. Cancellation of an
active job terminates it; removed or superseded owners cannot receive its output.
While a later job runs, settled results wait and are applied together 50 ms
after the first of them; when the worker is idle they are applied at once.
Removed or superseded owners' waiting results are dropped. One application
parses and commits everything collected in its window without a time budget,
so a draining backlog can keep the main thread busy once per window.
When a cancellation or replacement terminates the active job, the next job
starts one microtask later, so an unmount of many bodies starts at most one new
worker per task (a per-task bound, not a rate limit); waiting results are
applied at once meanwhile.

Each successful chat body owns its diagrams and checks ownership after awaits.
Initial navigation does not wait for formatting. Late layout preserves the
current bottom pin, remembered row/offset, show-earlier anchor, timeline body
at the 24 px gap, or centered tool partner. While one of these holds, browser
scroll anchoring is off and the correction runs in the ResizeObserver callback
of the frame that changed the layout. A scroll that leaves the log more than
0.5 px from where the correction last put it (other than the browser clamping at
the end after content shrank) is the operator's: the correction it still owed is
applied, the operator's movement is kept on top of it, and native anchoring
handles ordinary reading from there. The bottom pin resumes only when the
operator reaches the end (within 1 px). A timeline or tool jump is a smooth
scroll of its own; scrolls during it are not judged until it ends. It ends on
`scrollend`, or, in a browser without that event (Safari before 26.2), once
the log has not scrolled for 150 ms; a jump that stopped short of its
destination was stopped by the operator. A jump to where the log already is
does not start one. Every scroll, the correction's own included, records
whether the log is within 8 px of its end; when it is, the next output pins
the log to the bottom, so a jump to one of the newest bodies, which lands at
the end, follows later output instead of keeping that body at the gap.
A click that moves nothing does not stop a timeline jump,
and a script or extension that scrolls inside `requestAnimationFrame` while
formatting still applies is returned to the tail.
The browser gate is documented in the
[dashboard e2e guide](../../../dashboard/e2e/README.md).

## Layout

Use a one-column flex shell that fits the viewport height, with a fixed header,
internal body scrolling, and a bottom-pinned composer (#33).

```mermaid
flowchart TB
  root["#app (flex column, height 100%)"]
  header["header (fixed height: padding 1.6rem 2rem, border-bottom)"]
  main["main (flex 1, overflow-y auto, padding 1.6rem 2rem 3rem)"]
  grid[".agents (grid-template-columns: repeat(auto-fill, minmax(15rem, 1fr)), gap 1.2rem)"]
  detail[".detail (max-width 72rem, margin 0 auto)"]
  status[".status (flex 0 0 20%, sidebar)"]
  body[".main (flex 1)"]
  log[".log (overflow-y auto)"]
  composer[".composer (bottom-pinned, drop-zone)"]
  dock[".permission-dock / .question-dock (in-flow, between log and composer)"]

  root --> header
  root --> main
  main -. lobby .-> grid
  main -. detail .-> detail
  detail --> status
  detail --> body
  body --> log
  body --> composer
  body --> dock
```

### Spacing scale

| Token | Value | Main use |
|---|---|---|
| `xs` | 0.25rem | Tight adjacent elements, micro gaps |
| `sm` | 0.4rem | Compact flex and small-button padding |
| `md` | 0.6rem | Standard padding and line spacing |
| `lg` | 1rem | Between section blocks and inside cards |
| `xl` | 1.5rem | Grid-card gaps and detail two-column gap |
| `2xl` | 2rem | Header horizontal padding and major layout divisions |

Implementation is rem-based (1rem ≈ 16px) and **roughly a 4px scale**. Fine
adjustments such as 0.45rem exist, but choose values from these six steps first.

### Grid

The lobby uses an auto-fill grid, `repeat(auto-fill, minmax(15rem, 1fr))`; **viewer
sessions do not fix the column count**, so agents wrap naturally with window
width. Operator sessions fix the count to place the response timeline in a right
pane and share width between grid and pane (the pane is operator-only;
[ADR-0012](../../adr/0012-response-display-and-dashboard-scope.md)). Detail views are
centered at `max-width: 72rem`, preventing stretched lines on wide screens.

See [responsive-layout.md](responsive-layout.md) for canonical per-size columns
and pane placement.

### Open conversations

An operator and a viewer see the same ([issue #536](https://github.com/sakuraiyuta/kaoiro/issues/536)).

- A live card names whom its agent has an open conversation with, just above the
  status line: `⇔`, two names (newest first), then how many more. It is one line of text,
  not a button; its tooltip has every name.
- The grid's first row counts the open conversations. Opened, it lists them by
  room in the grid's order, with turns, tokens and the start time, and scrolls
  within 40% of the viewport height. Without any it is absent; when rows are
  missing it is shown and says so. Before the first frame nothing is shown.
- An agent whose name is unknown is shown by its id, as in the operator's
  conversation list in the settings, which stays the place to close one.

### Running work in the detail view

Above the detail tabs, an operator sees what the agent is running now
([issue #805](https://github.com/sakuraiyuta/kaoiro/issues/805); limits:
[subagent visibility](../../architecture/subagent-visibility.md)).

- A heading with the number of rows, open at first and foldable. Without rows,
  or while the agent is disconnected, there is no heading either.
- One row per task, oldest first: its kind in words (subagent, workflow,
  command, other), the description as plain text, cut after two lines (all of it
  in the tooltip), then the agent type or workflow name, the start and, for a
  subagent, the last tool. A missing part is left out with its separator.
- A command is listed once it has run for 10 seconds; the list reads the clock
  every 5 seconds. A row keeps its place and its start while it is shown.

### Rooms in the grid

Contract: [rooms](../inter-agent/rooms.md). Once a `rooms_snapshot` has arrived,
the grid is split by full-width separator rows: a rule, the room name, how many
tiles it holds and, for an operator, the controls of that room. Without a saved
order, the lobby comes first, followed by the other rooms in server order. The
live grid keeps a room with no tile; the operator-only offline section lists only
rooms that hold one.
A separator row spans the whole grid at every width, so its controls are reachable
on a smartphone.

- Without a snapshot (an older server, or rooms the server could not read) the
  grid stays flat and no room control is shown. For an operator an agent is placed
  in the lobby only when a complete snapshot omits it (a new agent). A viewer's
  snapshot does not list every agent the server holds, so for a viewer an omitted
  agent, like an incomplete snapshot's omission or a room the snapshot does not
  list, goes to a last group, "room not confirmed".
- An operator sees "Create room" as the grid's first row, rename and delete on a
  separator (never delete on the lobby), and "Change room" on each tile. A viewer
  has no room-changing controls but can change this browser's display order.
  The display setting below can hide all of these controls.
- Operators and admins see the [representative](../inter-agent/rooms.md#representatives)
  in the live heading even when folded. The choice shows a name and ID,
  an unverified ID, or no representative. If the field is missing, the
  heading shows help instead of offering a change. Reload older pages.
  The Representative dialog includes offline members and an explicit
  clear option. An unverified selection cannot be saved.
- A move and a delete open one dialog that shows how many conversations the change
  would close, marked as an estimate from the moment it was checked. The confirm
  button waits for that count; cancelling sends nothing.
- An operator can clean up a confirmed room from its live-grid separator. The
  confirmation names the room and counts its open conversations and connected
  agents whose sessions will be cleared. Only conversations whose participants
  all belong to the room are included; a resolved cross-room conversation is
  excluded and can instead be closed by the global cleanup. Targets are frozen
  when the confirmation opens and checked again before sending. A delayed or
  missing room snapshot, or a room change after the last check and before the
  server handles a request, can still cause requests to reach moved members.
- A refusal is shown by its server code in the UI language; an unknown code is shown
  as it is. After an unconfirmed change the dialog offers "Reload", which rejoins the
  channel to read the rooms again; the dashboard never rejoins by itself.
- In the detail view the agent strip follows the same grouping and order. Once a
  snapshot has arrived each room's name is printed under its chips (ellipsised to the
  chips' width, hidden from assistive tech because the group's `aria-label` names the
  room) and a thin rule divides rooms; a room with no agent is left out. Without a
  snapshot the strip is flat and carries no label.
  Each room has a folder disclosure at the left; opening reveals its chips to the
  right while the room name remains below. Initially only the selected agent's
  room is open; switching agents opens the destination and retains other open
  rooms. Opening state lasts for the detail visit only. The lone lobby has no
  disclosure and stays open; the last unconfirmed group behaves like a room.
  A closed folder shows a digits-only live-member count and a state lamp with
  priority permission/question/input waiting, error, active work, done/idle,
  disconnected; ties use permission/question/input, tool/thinking/sending, then
  done/idle order and the existing palette. The accessible button name includes
  the room, count and aggregate state. Hidden chips are inert.
  Revealing uses a 180ms CSS clip transition at the final layout width, retaining
  desktop wrapping and narrow horizontal scrolling; it has no transition under
  reduced motion. Closing releases the chip layout space after the transition.
- Every confirmed room separator in the live grid has an up and a down button
  (disabled at the ends), for an operator and a viewer alike. They change this
  browser's display order only: the order is a list of room ids in localStorage
  (`kaoiro.roomOrder.v1`), never sent to the server and not shared between devices.
  The grid, the offline section and the detail view's previous and next buttons
  and flick all follow it. The offline section has no reorder buttons. A room the saved
  list does not name goes last, and an id the server no longer lists is ignored.
  The lobby can move too. With nothing saved, the order is the server's.
- Each live-grid room header has a disclosure for viewers and operators,
  including a lone lobby and the unconfirmed group. Closed tiles are hidden
  and inert; the header shows the live count and the strip's aggregate lamp.
  Folding changes rendering without filtering the groups used for detail
  navigation. The browser stores folded group keys in `kaoiro.roomFold.v1`;
  absent keys start open and renamed rooms retain their state. Once the room
  list is loaded, keys for deleted rooms are removed; the unconfirmed-group
  preference is retained. The offline section is unaffected.
- A per-browser display setting, "Show room controls in the grid" in the
  Display tab of the settings drawer (`settings.gridRoomControlsEnabled`, on by
  default, for an operator and a viewer), shows or hides every room control of
  the grid: "Create room", the up and down buttons, rename, representative, delete and cleanup on
  a separator, and "Change room" on live and offline tiles. It is display only:
  the separators, their disclosures, the saved display order and the folded
  groups keep applying while the controls are hidden, permissions are unchanged,
  and switching it off does not close a room dialog or a cleanup confirmation
  that is already open.
- Room names and agent names are shown as the operator typed them. All other text is
  in the i18n area `rooms`.

### Responsive

**Treat PC, tablet, and smartphone as equal tiers.** Every size reaches every
function and piece of information; smartphones can inspect, send instructions, and
approve permissions. Paths may differ by size, and each region has its own fallback:
the **response timeline moves to a bottom sheet at smartphone width (and low-height
override)**, while **AgentDetail status moves there at tablet width and below**.

Breakpoint values, region layout rules, sheet mechanism, and safe-area handling are
canonical in [responsive-layout.md](responsive-layout.md). Per-element paths by
size are in [responsive-reachability.md](responsive-reachability.md). The
transition history and rejected alternatives are in [ADR-0052](../../adr/0052-responsive-three-tier-layout.md).

> Before 2026-08-09 this section said “mobile/narrow is not first-class, but does
> not break.” ADR-0052 withdrew that policy. Measurement showed that even before
> withdrawal the 640px grid had already collapsed to 136px, so “does not break”
> was not factual.
>
> **This section and the two referenced specs are target descriptions based on
> ADR-0052 until [phase-31](../../plans/phase-31-responsive-ui.md) completes, not an
> affirmation of implementation.** They are an exception to this file's opening
> principle of affirming implementation as canonical; resynchronize with the
> implementation when phase-31 completes.

## Elevation & Depth

**Build hierarchy with glow rather than depth.** Use drop shadows only to physically
separate menu layers (slash-menu, switch-menu) from the main surface, not to make
cards feel elevated.

| Use | Value |
|---|---|
| State lamp | `0 0 6px var(--tone)` (colored glow) |
| Around face sprite (detail/card) | `0 0 18px color-mix(in srgb, var(--tone) 35%, transparent)` |
| Popover menu | `0 4px 16px rgba(0, 0, 0, 0.3)` |
| disconnected | `none` (recede with grayscale + opacity) |

Do **not use** modern-flat-material soft shadows that make cards “float.” kaoiro is
a tabletop instrument panel; **indicator glow**, not depth, signals one level up.

## Shapes

Keep corner radii restrained (0.3–0.5rem), a chamfer-like scale close to
instrument panels rather than fully square or fully round.

| Token | Value | Use |
|---|---|---|
| `sm` | 0.3rem | badge, small button, meter |
| `md` | 0.4rem | Standard button, input, textarea, menu |
| `lg` | 0.5rem | card, permission-dock, modal |
| `pill` | 9999px | (Reserved for future use; currently unused) |

> Design-specific values such as the lamp's `border-radius: 50%` and face-sprite
> eyes (`6%` radius) remain literal in components rather than tokens (the DESIGN.md
> spec limits rounded units to px/rem/em, so percentage values cannot be tokens).

## Components

Combination patterns for major components. Describe each with the five minimal
properties: `backgroundColor` / `textColor` / `border` / `padding` / `rounded`.
Places involving state colors resolve dynamically through `var(--tone)`.

### Card

- `background`: `var(--bg-card)` with a 9% `var(--tone)` radial gradient overlaid from the top
- `border`: `1px solid var(--line)`
- `box-shadow`: Glow around the face sprite (see `{Elevation}`)
- Stack face / lamp / state label / metadata rows vertically inside
- Status line row (issues 482, 514): a sibling `<button>` below the metadata rows
  that shows the head of the agent's self-written line as markdown in the inline
  profile (phrasing content only; a link is underlined text, never an anchor, so
  nothing pressable sits inside the button), clamped to three lines, with a
  continuation note when the line is longer. It is the main text of the card:
  `--fg` at `--fs-body-sm` (12.2:1 on the card), a 1px `--line` border with a 2px
  `--tone` left edge, and an 8% `--tone` tint over `--bg-card`. Selecting it
  opens the change log, where the latest entry is rendered in the full profile.
  A head the server cut is trimmed to what draws only what the full line draws;
  when nothing is left the row shows 「(冒頭が長いため省略)」 in `.status-omitted`
  (italic, the continuation note's `.75` opacity), a class of its own. Before
  the first snapshot, or after an incomplete one, no row is drawn; an agent with
  no line shows 「未設定」 only when the snapshot was complete
  ([status line](../inter-agent/status-line.md#dashboard)). The detail view
  carries the same head in a panel at the top of its scrolling column, with one
  「続きを読む」 button by the same page's state table and the same sentence, in
  `.omitted`, for an empty trimmed head.

Native controls use `color-scheme: dark` for browser-rendered UI.
Headings (`h1`–`h6`), `strong` and `b` default to weight 600.

### State sheet

Operators and admins see **State sheet** in the header when the server
advertises `state_sheet: "v1"`. It opens a list with one section per room
(the lobby first, in the grid's order), titled with the open matter or
**No matter**. A room with no report takes one line. Each report shows the
author's name at the time, a label saying that the agent wrote it, the
report time, **Reached**, **Next** and the **Course**. Only for a current
member of the room does it add the first line of the public status line.
A member who left is marked. The
[representative's report](../inter-agent/state-sheets.md#reading-reports)
can lead the list with its course under the room heading. Nothing is copied into Action needed, a draft
or the status line. The list is not stored: a reconnect, logout or role
change drops it, and reading a closed matter is not offered here
([protocol](../protocol/channels.md#state-sheets)). On a window of 940px or
more it is a side sheet 48rem wide, or the whole window if that is narrower,
whatever it shows. Below that it rises from the bottom at full width.
Quiet text is 60% `--fg` mixed with 40% `--fg-dim`, which alone is too faint
for small text. In the reports that is the matter, labels, times, field names,
step notes and finished steps. In the panels it is the labels and time of the
frame, the labels and notes of steps, and the details in an assignment table;
the steps themselves, also finished ones, keep the normal colour.

A server with `panels: "v1"` adds [read-only panels](../../adr/0093-read-only-panels.md)
below the reports, also in a room without any, and this page declares
`panels.v1` and `panels.v2`. Each frame shows **Read only**, the author and
the UTC time, in neutral colours with no badge, button or link. A surface of
a fixed catalog shape is drawn as headings, a table and numbered steps, and
for [assignment panels](../protocol/panels-v2.md) as the table below;
anything else shows as literal text. That text keeps its line breaks and shows
ordinary right-to-left letters; if it holds any other C0 control, DEL, a C1
control, a line or paragraph separator or a bidirectional control, a notice
replaces it. A frame also says when its author has left the room. Long
words wrap, a wide table scrolls inside its frame (also by keyboard), and
stacked marks are cut at their cell. When the panels cannot be read, a line
says so and the reports stay.

An assignment table has a column for the work, one for the assignee and one
for each stage, with a legend below. The assignee is the name the dashboard
currently knows for the exact ID, else the ID itself, or **Unassigned**.
Each state has a mark and its word: a green disc with a white check (done),
a yellow disc with a dark triangle (in progress), a red ring and slash
(stopped), a grey disc with a double arrow (left out) and a dash for not
started. These marks are the only colour in the frame, and screen readers
skip them and read the word once. The second line is the reason, or the time
in UTC cut to the minute; only a time the author declared carries
**(author)**. Updates change the table in place, so keyboard focus and the
sideways position stay. The work column also stays in view while the other
columns scroll, unless it would take more than 40% of the frame. No pictures,
activity or controls appear.

### Action needed

The operator/admin header counts open markers (including those for
offline agents), pending requests and open operator questions.
Open the header button to see them.

Pending requests come first, ordered by agent ID. Each shows the peer and its
kind: **Waiting for permission**, **Waiting for an answer** or **Permission
settings**. Select the peer to act on it in its existing view; the row leaves
when the request ends and has no **Clear**. An agent shows at most one row per
kind.

**Permission settings** means that a Codex or Grok peer cannot run its next
instruction until you apply its permission settings again. Codex offers to
reapply the same values. For Grok, choose again in the settings. Both stay
available after a rejected instruction, for as long as the row is listed. An
open permission prompt is shown first; the recovery prompt follows when it ends,
and the settings choices work meanwhile. After you apply new values the row can
return, if the next run stops again
([permission state](../protocol/permission-state.md#a-block-the-operator-can-end)).

A peer that only waits for input is not listed. The ordinary join snapshot
can omit a peer over its size limit: its requests are still counted, but its
name may not open a live view until its next state. A server that sends no
requests contributes no request rows. Unknown request kinds are omitted.

Markers follow, newest first, each with its reason. Cards preview up to
three single-line reasons. The list and chat composer show full reasons as
peer-authored plain text. Sending chat never clears a marker: the peer
withdraws its own. For one the peer left behind, the list offers **Clear**,
which asks for confirmation with the peer's name and the reason. The row
leaves when the server reports the change. A failure other than an already
closed marker shows under that row. The button is absent when the server
does not advertise `action_marker_clear: "v1"`. See
[channels](../protocol/channels.md#action-needed-markers).

[Operator questions](../inter-agent/operator-questions.md) follow the
markers, oldest open question first. Open one here to choose an option,
write a comment or do both. A card shows the room of the question and, when
it has one, the matter of that room: its title, or its ID when it has no
title, or a line that says the matter could not be determined.

A question can ask for the options in an order. Its options are checkboxes
that are numbered as they are ticked; unticking one closes the gap, and
**Start over** clears them. A line counts how many are placed. **Send** takes
all of them, or none of them with a comment, never a part. The saved answer
shows as a numbered list. If another operator answers first and your order
differs, your order stays below it, marked as not recorded. Where two
options have the same label, each list also names the option number and
shows the description.

The page keeps the comment, choice, order, question
back and expanded state by question ID across drawer closes, refusals,
connection loss and temporary outages. A new snapshot drops drafts for
missing IDs. Logout, a change of the signed-in (OAuth) user or a join
without question support clears all drafts. If someone else answers or the
question ends, you can still copy your unsent text while the row remains on
the page. A timeout leaves that send disabled until an update or reconnect.
The dashboard never resends automatically and raises no alert for a new
question.

When the server advertises `operator_question_exchanges: "v1"`, an open
question also has **Ask back** below the answer, with its own text field and
send button; the answer draft stays. A question asked back moves to
**Waiting for the agent's reply**. That section is hidden when empty, is not
counted in **Action needed**, and shows the delivery of the question back;
you can still answer it. The agent's reply rewrites the question and returns
it to its place among the open ones. The card lists the questions back and
replies above the recommendation, also after the question ends. After three
rounds a line replaces the button. When a question is rewritten, drafts keep
their text, the selection and the order are cleared and the card says so at
its top, also
for the first list after a reconnect. A send refused because of that holds
both sends until the new text arrives. A reconnect ends that hold: the list
after it is authoritative. Your question back is cleared only by
the success of that very send, unedited; otherwise the text stays.

After **Send**, also the one under **Ask back**, the drawer scrolls just far
enough to show what became of that send. It takes the first of these: the line
that answers the send, such as a failure or that someone else acted first,
wherever the card now is; the line that the question was rewritten; otherwise
the head of the card, as when a card moves to another section. What fits in
the drawer is shown whole. A longer line is shown as far as the drawer
reaches; scroll for the rest. The scroll is not animated and does not move the
focus. The drawer stays where it is if you have scrolled, clicked or typed
since sending, and for changes that arrive on their own.

**Answered questions** shows the saved answer and delivery status, as
well as withdrawals and closures, newest first, 20 at a time with **Show
more**. If receipt is unknown, ask the agent in
chat to read its own questions. An unavailable store disables answering.
Viewers and servers without question support have no question section.

A request row raises no alert; the wait itself alerts as described below.
New live markers can raise a system notification under the existing browser
permission and play the input-wait sound under the existing sound and
volume settings. The system title uses the peer's name when known and
the body omits the reason. A marker cue and an input-wait cue sound alike.
Marker alerts are limited to one per peer per dashboard tab in ten seconds.
Snapshots restore silently. On a rare join overlap, a live creation already
withdrawn before the snapshot can produce one extra cue. Permission alerts
use their own tag and are independent of marker alert throttling.

### Notification kinds

The dashboard labels desktop notifications as **Turn ended** for input
waits and **Action requested** for permission or question waits. It alerts
on entry into a wait, including a first live wait. A direct change from
an input wait to a permission or question wait also alerts. Other changes
between waits stay quiet. Snapshots and history do not alert.

In **Settings > Notifications**, turn off **Notify when a turn ends**
to silence desktop notifications and cues for all input waits. With it
on, use **Turn-end alerts by agent** to mute individual
agents. Both switches default to on. The worker checks both again before
delayed delivery. Requests and action markers keep their alerts. The
sound switch and volume affect audio only.

**Show a content preview in notifications** defaults to on per device
(`notificationSummaryEnabled`). It uses the last live assistant log of an
activity, the tool name for permission, or the first question. Missing,
empty or unsafe sources use the state label. Previews can appear on the
lock screen; masking covers known credential patterns only, and displayed
notifications cannot be recalled. Preview text is never persisted.

**Notify this device when the dashboard is closed** is off by default.
Enable it under **Settings > Notifications** on a compatible device and
server. On iPhone or iPad, open the dashboard from the Home Screen. On a
computer, keep the browser running. A registration expires after three
days without opening the dashboard, or when the login expires if sooner.
Logging out stops delivery. Only the same OAuth account can resume a prior
opt-in automatically. These notifications show the agent name and wait kind
on the lock screen without message previews. The existing turn-end choices
also apply when the dashboard is closed.
The server retires the login's enrollment on logout. If the signing-out
tab closes before browser cleanup, the next dashboard open clears a
subscription without a valid enrollment. After disabling notifications in
one tab, other tabs show the previous setting until they reload.

Mask the complete source before selecting its first nonblank physical line.
Keep Markdown and cap it at 120 UTF-16 units at grapheme boundaries, including
an ellipsis for a length cut or later nonblank lines. Reject clipped sources
and sources of 16,381 UTF-8 bytes or more. Permission `truncated` marks input,
not the tool name. A lone surrogate anywhere after masking, even on a later
line, or unavailable segmentation uses the label.

Live busy states open empty speech slots; waits close them even if muted.
History, snapshots, replay and results never fill them. Live waits still
notify during replay. Resets and projection discard invalidate pending
alerts. At actual display, both APIs recheck the connection generation, wait,
setting and operator role; viewers receive labels. Unmarked live replay can
show an older same-agent line, and log loss can yield an earlier line or a
label. Claude thinking rows can be selected; OpenCode concatenates the turn
and omits its clipping flag (the byte bound catches its clipped prefixes).
OpenCode has no question path, so its question waits use labels.

The pure filter lives in `wrapper/core/src/credential_redaction.ts` and has a
byte-identical dashboard copy. The CI dashboard test compares both files in
the full checkout; the built image reads only its local copy.

The list shows current agents, including disconnected entries. Connected
operators also see agents in the directory. The browser stores a mute as
`1` under `kaoiro:turn-end-muted:v1:<agent_id>` in localStorage.
Different IDs for the same persona have separate choices. Turning alerts
back on removes the key. Each tab uses its own changes first, even when
saving fails. For other IDs it reads storage, treating missing, invalid
or unreadable values as on. Open tabs do not synchronize their controls.

Receiving `agent_deleted` clears that ID's choice. Disconnection and
absence from the list preserve it. If the dashboard misses the deletion
while closed, a saved mute applies again when that exact ID returns.

A live peer `escalate-to-user` alerts the operator separately with the
permission cue and a fixed description. It omits the message body. Server
notices of automatic termination stay silent. Only a new transcript entry
alerts, so duplicates and entries hidden from both panes by a history
clear do not. Open tabs can each alert. A pending worker alert is dropped
on logout, and a peer request also needs a confirmed operator role at
display time. Browser permissions and audio policies still apply.

### Connected clients

The dashboard declares `kaoiro-dashboard`, its product version (or
`unknown`) and the panel catalogs it draws (`panels.v1` and `panels.v2`) on
each join. When the server
advertises [client listing](../protocol/channels.md#connected-clients),
operators and admins see Connected clients next to Users in Settings >
Administration. Opening the tab or pressing Refresh fetches a snapshot.
Each connection has its own row, even when names match. The list marks
the current connection and shows self-reported details as plain text.
Unnamed connections are text-only. `panels.v1` appears as "Panels",
`panels.v2` as "Work tables", and a feature this dashboard has no label for
appears under its raw name. If
registration failed, reload the page to see the list.

### Buttons

Native buttons inherit the dashboard font and use `--fs-body-sm`, `--fg`, `--bg-card`, `--line`, a 0.4rem radius and 0.35rem × 0.6rem padding. Component rules may override the baseline. Disabled buttons use `--fg-dim` without changing opacity.

Three variants. All sit on `bg-card`; only outline and text color vary:

- **Default** — border `var(--line)`, text `var(--fg)`, border rises to `var(--tone)` on hover
- **Danger (terminate)** — border/text `var(--c-error)`, background `color-mix(in srgb, var(--c-error) 14%, var(--bg-card))`, blend 24% on hover
- **Restore** — border/text `var(--c-waiting_input)`, background with the same 14% blend

### Inputs / Textarea

Native text-like inputs, selects and textareas inherit the dashboard font and use `--fs-input`, `--fg`, `--bg`, `--line`, a 0.4rem radius and 0.35rem × 0.5rem padding. Checkbox, radio and range retain native rendering with `--c-idle` accent color. Focus outlines remain visible.

- **input**: bg `var(--bg)` (darker than the body, giving an inset feel)
- **textarea**: bg `var(--bg-card)`. During sending, border and background switch to a 22% `var(--c-tool_running)` blend, letting the input itself express state

### Composer send outcome

Only operators and admins have a composer or a retry button. Viewers can
still read the transcript, state badge and reset progress. A current
server's operator-only `client_list: "v1"` join reply keeps the same input
mounted across reconnect while the selected agent remains in the directory.
The hint only controls composer visibility. Without it, the dashboard
waits for an operator-only push.

From the first attachment upload until the server replies, the composer of
the target agent ignores further submits, Ctrl+Enter included, and the send
button reads "Sending…". Other agents' composers stay usable, except while
attachments upload: the attachment tray is shared by every agent's composer
([issue #1107](https://github.com/sakuraiyuta/kaoiro/issues/1107)).

- Not connected: nothing is pushed; the composer says so at once and keeps the
  text.
- Pushed but no reply before the push timeout: delivery is unknown, because
  the server may have relayed it. The composer keeps the text and shows a
  notice (`var(--c-waiting_permission)`) asking the operator to check the log
  before sending again. The notice belongs to the target agent, survives its
  state changes, and lasts until the next composer submit to that agent (send,
  `/new`, `/clear`) or until the detail closes.
- At most one line shows under the composer: an action error, if any, else
  that notice.
- After a 401 and a new login by the same OAuth user, the agent's detail opens
  with the text and that notice, also for an instruction whose reply was still
  awaited. If files were attached, one more line, in place of the attachment
  tray, says that they are gone, until the next submit or picked file
  ([rules](../security/authentication-authorization.md)).

### Turn error row

A turn that ends in error shows "Ended with an error" in the log. When the
operator is connected and the turn began with an operator prompt that is
neither clipped nor a slash command, the row offers Resend, which submits
that prompt again as a new instruction.

Resending repeats everything the turn did. If the agent sent messages
between that prompt and the error, the row shows how many instead of the
Resend button, so the same messages are not sent twice
([issue #1394](https://github.com/sakuraiyuta/kaoiro/issues/1394)). The count
covers messages the agent itself sent; a wrapper's notice that a peer turn
failed is not counted. When a second input arrives during a turn, only
messages sent after the later input are counted.

### Permission Dock

An in-flow panel between the log and the composer (`position: relative`), so it
does not cover the conversation log. A minimize button in its top-right corner
swaps the **expanded panel for a full-width in-flow bar (`.dock-bar`)** that
gives the log its height back; clicking the bar expands it again. There is no
transition between the two. The border is always `var(--c-waiting_permission)`
and the surface is `bg-card` (master decision history: #82 / ADR-0022 family).

The optional [session approval](../protocol/permission-requests.md#remembering-a-tool-approval)
appears below the input and above the buttons. Its checkbox starts unchecked
and changes the Allow label when checked. At viewport heights of 501px or
more, a dock with this choice scrolls internally at a 70% height cap.

Allow is dimmed (`opacity: 0.4`, `aria-disabled`) for one second after a request
appears and after each press on it, except a press while it is `disabled`. Its
controls belong to the
[request shown](../protocol/permission-requests.md#answering-a-request): both
choices are cleared, and the input is open again, when that changes. A
[truncated request](../protocol/permission-requests.md#truncated-requests)
shows a line in `fg` at weight 600 and a checkbox to allow it unseen. Allow is
`disabled` until it is checked.

### Lamp (State Indicator)

Circle, 0.55–0.7rem in diameter. Background `var(--tone)`, glow
`0 0 6px var(--tone)`. Use the same shape in card headers, detail sidebars, and
chip navigation; only size varies by context. **Keeping shape constant and
changing only size makes it immediately recognizable as a state lamp.**

### Badge (Attention)

Pill signalling “action required” for waiting_permission / error. Background is the
state color; text is inverted `var(--bg)`. Blink with `blink 1.2s ease-in-out
infinite`, dropping to 0.4 opacity at 50%. **This is the only solid fill allowed**:
edge-of-vision recognition takes priority over the subtlety of color-mix.

### Meter

Progress bar: track `var(--bg)`, fill `var(--c-waiting_input)`, border `1px solid
var(--line)`, `rounded.sm`. Animate fill width over 0.15s ease-out.

Context fields preserve the native token total and reported model window:
`used_percentage` may exceed 100 before automatic compaction, while the bar
and its rounded label clamp to 100; that window is not a provider admission limit.

Rate-limit meters read `ext.rate_limits`. The AgentDetail gauges show `5h`,
`7day` (a placeholder until the first weekly reading), each usage-scoped
weekly window `seven_day_<name>` in key order, labelled "7day" and the name
with its first letter upper-cased (Claude Code,
[issue #1090](https://github.com/sakuraiyuta/kaoiro/issues/1090)), then
`7day Opus`, `7day Sonnet` and overage. AgentCard shows `5h`, `7day` and the
usage-scoped bars; a long scoped label is cut with an ellipsis and kept whole
in its title. A window an engine does not send has no row, so Codex,
Antigravity and Grok keep their own rows. Once a window's `resets_at` has
passed, its row shows the reset label ("Reset", 「リセット済み」) instead of the
stale usage, without a new envelope: AgentDetail wakes at the next reset of
any window, and the card wakes only for the windows it draws and only while
card stats are on (`settings.agentCardStatsEnabled`).

### Slash Menu / Switch Menu

Slash-command and option popovers: bg `var(--bg-card)`, border `var(--line)`, and
`box-shadow 0 4px 16px rgba(0,0,0,0.3)`. The only layer raised above the main surface.

## Motion

**Motion encodes state rather than decorating.** Disable every effect safely with
`prefers-reduced-motion: reduce`.

### Transitions

| Target | Value |
|---|---|
| border-color / color hover | `0.2s` |
| composer drop-zone (D&D feedback) | `0.12s ease-out` |
| meter fill width | `0.15s ease-out` |

### Keyframes

| Name | Duration | Easing | Target / use |
|---|---|---|---|
| `rise` | 0.45s | ease-out | Upward fade for `.agents > li` initial display (stagger: `--stagger: index × 60ms`) |
| `dissolve` | 0.35s | ease-out | State-switch fade for face sprite / face |
| `pf-sway` | 2.4s ∞ | ease-in-out | Thinking head sway (rotate to 4° and back) |
| `pf-hop` | 1.1s ∞ | ease-in-out | Waiting-permission face bounce (translateY -0.25rem on a card, -4% in the detail view) |
| `blink` | 1.2s ∞ | ease-in-out | Attention badge / permission-pill-lamp blink |
| `flash` | 1s | ease-out | Highlight when a tool-use ↔ result pair arrives |

### Reduced Motion

```css
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
  }
}
```

Also collapse JS animations (for example `AgentDetail.expandFrom` duration 240ms)
to zero when `matchMedia('(prefers-reduced-motion: reduce)')` matches. Assume
**removing motion never removes information**: state is simultaneously encoded in
lamp color, badge display, and label text, so it remains readable without sway.

## Do's and Don'ts

### Don'ts

- **Do not use saturation outside state.** Never borrow state-palette colors for
  decorative accents or logo colors; state color signals the momentary
  state and loses meaning when reused as global decoration. Links use underlined
  `--c-thinking`.
- **Do not paint broad surfaces with solid state colors.** Badge is the only
  exception; textarea/dock/button accents use 14–35% `color-mix` blends.
- **Do not mix serif, sans-serif, or proportional fonts.** Use IBM Plex Mono (and
  monospace fallbacks) alone.
- **Do not use bold (font-weight 700).** Build hierarchy with 400/600, size, and
  spacing.
- **Do not overuse modern-material drop shadows.** Shadows are limited to menu
  layers (`0 4px 16px rgba(0,0,0,0.3)`) and state glow (`0 0 6px var(--tone)`).
- **Do not use large corner radii (>0.5rem).** kaoiro is an instrument panel;
  keep rounding restrained.
- **Do not use gradients as decoration.** The only allowed gradient is the body-top
  radial gradient (the faint `bg-elevate` light source).
- **Do not add decorative animation.** Every motion must encode state; motion that
  loses information when stopped by `prefers-reduced-motion` is forbidden.
- **Do not give AgentCard and AgentDetail different expression rules.** The same
  state must look the same (centralize in `expression.ts`).

### Do's

- **Receive state color through `var(--tone)`.** Do not hard-code
  `var(--c-thinking)` in components; switch once with
  `.card[data-state="thinking"] { --tone: ... }`.
- **Tint with `color-mix(in srgb, var(--tone) NN%, ...)`.** Common values are 14% /
  22% / 35%.
- **Choose `font-size` from the semantic scale** (h1/h2/body/body-sm/metadata/
  caption/micro). Pause before adding an intermediate value.
- **Choose spacing from the semantic scale** (xs/sm/md/lg/xl/2xl). Fine tuning
  (0.45rem, etc.) is acceptable when needed, but start from the six steps.
- **Double-encode state.** Show color (lamp) + shape (expression) + text (state
  label) together, readable under reduced motion and color-vision differences.
- **Desaturate disconnected.** Recede the card with
  `filter: grayscale(1) opacity(0.45)`.
- **Respect prefers-reduced-motion for every motion.** Check both CSS and JS
  (`matchMedia`) whenever adding an animation.
- **Add colors only when adding a state.** Extend the palette only when protocol.md
  gains a state, adding exactly one `--c-*` variable named `state-{name}`.

## Extending the Spec

The DESIGN.md standard component properties (`backgroundColor` / `textColor` /
`typography` / `rounded` / `padding` / `size` / `height` / `width`) cannot fully
express these three kaoiro concepts. Keep describing them in prose:

1. **Dynamic `--tone` token** — a color channel switching at runtime by state.
   Component values reference `var(--tone)`, but YAML cannot express it.
2. **`color-mix` blends** — derived values such as
   `color-mix(in srgb, var(--tone) 22%, var(--bg-card))` are not retained as tokens.
3. **Glow shadow / radial-gradient** — glow expressions such as
   `0 0 18px color-mix(...)` are outside the YAML schema.

If `motion`, `elevation`, or `state-system` sections should become formal tokens in
the future, DESIGN.md **allows arbitrary top-level keys**, so they can be added and
the file can evolve without changing the specification.

### Expected Lint Warnings

Running `npx @google/design.md lint` always produces the warnings below. They are
intentional and may be ignored:

- **`orphaned-tokens` (state colors consumed only through `--tone`, plus
  `bg-elevate` and `line`)** — the state palette switches dynamically through the
  `--tone` CSS variable instead of direct component-property references.
  `bg-elevate` serves the body-top radial gradient and `line` serves border-color;
  both are outside the standard DESIGN.md `components` properties
  (`backgroundColor` / `textColor` / `typography` / `rounded` / `padding` / `size` /
  `height` / `width`).
- **Future `missing-typography` and similar warnings** — when caused by an
  expression outside the spec, document the rationale in prose and retain the
  warning as expected. **Always fix errors; retain warnings only when intentional**
  (the operating policy of this file).

## References

- Implementation: [dashboard/src/app.css](../../../dashboard/src/app.css), [App.svelte](../../../dashboard/src/App.svelte), [AgentCard.svelte](../../../dashboard/src/lib/AgentCard.svelte), [AgentDetail.svelte](../../../dashboard/src/lib/AgentDetail.svelte), [LaunchDialog.svelte](../../../dashboard/src/lib/LaunchDialog.svelte)
- Dimensions and layout switching: [responsive-layout.md](responsive-layout.md) (breakpoints / region rules / sheet mechanism)
- Per-size reachability: [responsive-reachability.md](responsive-reachability.md) (element paths / scroll owners)
- State definitions:
  [state-machine.md](../protocol/state-machine.md#state-machine-state-set-v0-draft)
  (one-to-one state palette)
- Expressions and persona portraits: [personas.md](../../specs/personas.md)
- Format specification: [DESIGN.md (Google, alpha)](https://github.com/google/design.md)
