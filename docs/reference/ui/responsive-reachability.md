---
title: Responsive reachability-path inventory
description: Exhaustive display conditions, size-specific reachability paths, and scroll owners for each UI element.
status: provisional
last_updated: 2026-12-29
related: [responsive-layout, design]
---

# Responsive reachability-path inventory

## Purpose

[responsive-layout.md](responsive-layout.md) requires all functionality and
information to be reachable from every size, but that principle is not
verifiable on its own. This specification makes it verifiable by enumerating UI
elements and settling their reachability paths per size. The acceptance criteria
of [phase-31](../../plans/phase-31-responsive-ui.md) refer to this table.

Terminology:

- **Display condition** — conditions under which the element is in the DOM
  (role / view / state / capability). Its absence when they are not met is
  correct, not a missing element.
- **Always** — visible without an operation while its display condition holds.
- **Reachability path** — user operations required to bring the element into view.

## Delivery policy controls

The [delivery control](delivery-controls.md) is in LaunchDialog for a new ID
and in AgentDetail's status panel for an existing ID. The launch dialog only
renders for a connected operator/admin. The live status is readable by viewers;
its checkbox and fresh-read action require an operator connection. The API
marker, current owner and supported mechanisms additionally gate activation.

| Element | Desktop | Tablet / phone |
| --- | --- | --- |
| Fresh-launch delivery checkbox and hint | Open LaunchDialog; form scroll | Same modal and form scroll |
| Stored setting, application status and owner mechanisms | Detail status panel; status scroll | Open detail status sheet; sheet content scroll |
| Live delivery checkbox and fresh read | Same status panel | Same status sheet |
| Pending/conflict/uncertain announcement | Polite status region next to control | Same region inside sheet |

## Definition

### app chrome

| Element | Display condition | desktop / tablet | smartphone |
|---|---|---|---|
| Title (`h1`) | Always (also on the login screen) | Always | Always (may reduce to logo only) |
| Agent-list chips (`nav.agent-strip`) | Authenticated, in detail view, and two or more live agents | Open room folder to reveal collapsed chips; flat/lone lobby always open | Same, with horizontal scroll |
| Agent-strip room groups and labels | Agent-list chips shown and rooms snapshot received; non-empty groups only | Always in strip | In strip (horizontal scroll) |
| Room folder disclosure | Group shown; except the lone lobby without an unconfirmed group | In strip; native button with expanded state and room name | Same, with horizontal scroll |
| Collapsed room count and lamp | Room folder shown and closed | On folder; accessible count/state in button name | Same, with horizontal scroll |
| Connection state (`p.conn`) | Authenticated | Always | Always (may reduce to a dot only) |
| Settings (`button.settings-toggle`) | Authenticated | Always | Always |
| Launch (`button.launch`) | Authenticated, operator, and connected | Always | Always |
| Connected clients and Refresh | Connected operator or admin with `client_list: "v1"` in SettingsDrawer, Administration tab | In drawer, long values wrap | In drawer, long values wrap |
| Bulk close + session reset | Authenticated, operator, and connected; within the Operations tab of SettingsDrawer | Always in drawer | Always in drawer |
| Per-agent turn-end alerts | Authenticated operator or viewer in SettingsDrawer, Notifications tab. Directory-only agents require a connected operator | Always in drawer | Always in drawer |
| Room controls display setting | Authenticated; within the Display tab of SettingsDrawer; operator or viewer | Always in drawer | Always in drawer |
| Open kaoiro://agents | Authenticated and the bundled client is available | In SettingsDrawer | In SettingsDrawer |
| Logout (`button.logout`) | Authenticated | Always | May move into SettingsDrawer (below the tab panels, outside every tab) |
| Spawn notice (`p.spawn-notice`) | Authenticated and a notice exists | Always | Always |
| Login screen | Unauthenticated | Always | Always (one vertical column) |

Below 1100 px the app header wraps its items onto more rows instead of running
past the viewport (issue 1908). Items that do not fit move to the next row, so
the detail view can be taller at narrow widths. The agent strip behaves by range:

- 939 px and narrower: the strip does not wrap; it keeps its horizontal scroll
  (`flex-wrap: nowrap`, `overflow-x: auto`).
- 940 px to 1099 px: the strip wraps its chips inside its row and has no
  horizontal scroll.

At every width the control cluster keeps its own width (`flex-shrink: 0`), so a
strip that is too wide shrinks instead of pushing the controls past the
viewport. At 1100 px and wider this changes the look only where the header was
already squeezed. For example, the detail view with eight agents at 1100 and
1200 px now shows the launch label on one line, and the strip is about 20 px
narrower.

### lobby

Grid-column control **depends on role and timeline placement**. Columns are
fixed only when the timeline is side by side; otherwise `auto-fill` is correct.

| Grid | Display condition | Columns |
|---|---|---|
| live grid (side-by-side timeline) | operator at desktop / tablet width | three desktop columns / two tablet columns |
| live grid (timeline sheet) | operator at smartphone width | `auto-fill` |
| live grid | viewer | full-width `auto-fill` (no timeline) |
| offline grid (within `details.offline`) | operator and offline agents exist | always `auto-fill` |

| Element | Display condition | desktop / tablet | smartphone |
|---|---|---|---|
| State sheet button and dialog | Operator and a server advertising `state_sheet: "v1"` | Header → right drawer | Header → bottom sheet |
| Card → open detail | Not directory-only (directory-only is `disabled`) | Card itself | Same |
| Card state display | Always | Always | Always |
| Card attention display | Live `waiting_permission` / `waiting_question` / `error`, unacknowledged error, or valid pending permission / question record | Always | Always |
| Card stats display | At least one usable `ext` value for stats and `settings.agentCardStatsEnabled` | Always | Always |
| Card conversation partners | Live card whose agent has an open conversation; operator or viewer | Always (one line) | Same |
| Card stop / restore | Operator; agent state + connection | On card | Same |
| Card interrupt / delete | Operator; agent state + connection | On card | Same |
| Room display-order buttons | Rooms snapshot received; confirmed rooms in live grid; operator or viewer; `settings.gridRoomControlsEnabled` | On each confirmed room separator; end buttons disabled | Same |
| Room representative | Operator or admin, confirmed room in live grid | Visible even folded. With room controls on and the field available, open the choice dialog | Same, scrollable at 320 px |
| Room cleanup | Connected operator; confirmed room in live grid; `settings.gridRoomControlsEnabled` | Room separator → confirmation dialog | Same |
| Open conversations list | An open conversation exists, or rows are missing; operator or viewer | Grid's first row → expand disclosure; own scroll | Same |
| Response timeline | Operator | Always (right pane) | handle → sheet |
| Timeline read operation | Operator and a readable entry exists | Always | Within sheet |
| Offline list (`details.offline`) | Operator and offline agents exist | Expand disclosure | Same |
| Bulk restore / bulk delete | Same as above | After expanding offline | Same |

### AgentDetail

| Element | Display condition | desktop | tablet | smartphone |
|---|---|---|---|---|
| Back to grid (`button.back`) | Always | Always | Always | Always |
| Blind-spot indicator (`button.blindspot`) | Another agent has a live waiting/error state or valid pending permission / question record; excludes the selected agent | Always | Always | Always, on one row with the face; the name gives way (also below) |
| Previous/next agent switch | Two or more agents | Always | Always | Always (floating below the composer), or a sideways flick |
| Name and face (`.who`, [#1077](https://github.com/sakuraiyuta/kaoiro/issues/1077)) | Always; a button while the pinned area has something to show | Within the status panel | Within the status sheet | Always (right end of the back-to-grid row) |
| Status panel (left sidebar / sheet) | Always | Always (left sidebar) | handle → sheet | handle → sheet |
| Pinned area: context / rate-limit meters and status line ([#1074](https://github.com/sakuraiyuta/kaoiro/issues/1074)) | Each item as before: meters while the status meta panel is open (ctx by capability), status line while one is set or cleared | Always (under the agent ID; above the log when 699px high or less) | Always (above the log) | Tap the name and face; opens above the log, collapsed by default |
| Pinned status line expand / collapse | The drawn head overflows three lines, or is expanded | Within pinned area | Within pinned area | Within pinned area (after opening) |
| Running work ([#805](https://github.com/sakuraiyuta/kaoiro/issues/805)) | Operator; the agent is not disconnected and has a row to show; foldable | Left sidebar, below the pinned area | Sheet, below the name | Same as tablet |
| Detail tabs: engine / kaoiro ([#1075](https://github.com/sakuraiyuta/kaoiro/issues/1075)) | Connected; the last opened tab is one global setting (engine by default). Without a connection there is no tab bar and both panels are shown | Left sidebar, below the pinned area and the running work | Sheet, in the same order | Same as tablet |
| Engine tab: status rows (model, effort, switch notice, execution cwd and restore cwd for operators and admins, engine, grok policy, resume drift, permission mode and explanation or write scope, permission switches and requests, fast) | Each row as before | Engine tab (left sidebar) | Engine tab (sheet) | Engine tab (sheet) |
| Kaoiro tab: session history, delivery policy, wrapper build, inter-agent delivery | Each item as before | Kaoiro tab (left sidebar) | Kaoiro tab (sheet) | Kaoiro tab (sheet) |
| Resume (session resume) | Connected | Engine tab (left sidebar) | Engine tab (sheet) | Engine tab (sheet) |
| Restart ([#176](https://github.com/sakuraiyuta/kaoiro/issues/176)) | Connected operator + agent not disconnected; always confirmed | Engine tab (left sidebar), above stop | Engine tab (sheet) | Engine tab (sheet) |
| Restart without a reply | A restart request got no reply; until a later one is acknowledged or the detail closes, also while the button is hidden | Engine tab (left sidebar), in the restart position | Engine tab (sheet) | Engine tab (sheet) |
| Stop / restore | Operator or admin with a connection object. Stop for a live agent or a held process after `already_running`. Otherwise restore requires a disconnected, resumable agent and an online dashboard ([#1880](https://github.com/sakuraiyuta/kaoiro/issues/1880)) | Engine tab (left sidebar) | Engine tab (sheet) | Engine tab (sheet) |
| Delete | Operator or admin with a connection object and a disconnected agent | Engine tab (left sidebar), below restore | Engine tab (sheet) | Engine tab (sheet) |
| Clear history | Operator or admin with a connection object. Disabled without the current session ID | Kaoiro tab (left sidebar) | Kaoiro tab (sheet) | Kaoiro tab (sheet) |
| Resume-session candidates (`ul.resume-menu`) | During resume operation | Within sidebar | Within sheet | Within sheet |
| Conversation log | Always | Always | Always | Always |
| In-log disclosure / load earlier / retry | Relevant entry exists. Retry requires operator or admin | Within log | Same | Same |
| Interrupt | Operator or admin with a connection object and a running agent | Between log and composer | Same | Same |
| Composer | Operator or admin with a connection object | Always (fixed to bottom) | Always | Always |
| Attachment / slash menu | Operator or admin with a composer | On composer | Same | Same |
| Permission dock / question dock | Pending | Between log and composer | Same | Same |

`interrupt` and the two docks are **in-flow elements** placed between the log
and composer within `.main`, not floating layers. A sheet is in front of them,
so they are covered while it is open.

Both detail tab panels stay in the DOM and the inactive one is `hidden`, so it
is neither displayed nor reachable with Tab. While a notice is shown in the
hidden panel, its tab label carries a mark (a dot, named "has notices" for
assistive technology): the switch notice, resume drift and a permission request
error for the engine tab; lost or uncertain deliveries and a delivery policy
notice for the kaoiro tab. The mark follows the notice and is not cleared by
opening the tab, so a standing notice (resume drift for the whole session, a
non-zero lost or uncertain count) marks its tab every time the other tab is
shown, and a second event of the same kind does not change the mark.

### Handling the blind-spot indicator

[ADR-0012](../../adr/0012-response-display-and-dashboard-scope.md) F8 settles that
other agents needing attention are **always displayed** and that a **click
returns to the list**. Because an open sheet covers `button.blindspot`, **place
an attention badge on the sheet handle and make the badge itself the “return to
list” operation**. Its displayed count and click destination match
`button.blindspot`.

### Overlay layers

| Element | Display condition | Layer |
|---|---|---|
| LaunchDialog / SettingsDrawer (including backdrop) | When open | In front of sheet |
| Sheet handle | Always at sizes where its region is a sheet (also when closed) | In front of docks |
| Sheet panel / backdrop | Above condition and open | Same layer as handle |
| Attention badge on handle | Sheet open and another agent needs attention | Within handle |
| Pending lamp on handle | Sheet open and the view has a pending permission / question (the relevant agent in detail; any agent in lobby) | Within handle (non-interactive display inside open/close toggle) |
| Slash menu / switch menu (from composer) | When open | Page layer (behind sheet) |
| Resume menu (from status) | When open | Above sheet content |

The handle remains visible while closed because it opens the sheet. Put the
attention badge inside the handle, but **do not make the handle itself a
`button` and nest the badge inside it**: that would nest interactive elements.
Use the handle as a container, with the open/close toggle and badge as sibling
`button`s.

The only global overlays are LaunchDialog and SettingsDrawer; their backdrops
also sit in front of the whole sheet. An anchor-relative menu belongs to the
same layer as the element that opened it.

### Scroll owners

| Screen | desktop | tablet | smartphone |
|---|---|---|---|
| Lobby | Grid and timeline independently | Same | Grid only (timeline is within sheet) |
| AgentDetail | Status and log independently | Log only (status is within sheet; the pinned area above the log does not scroll) | Same as tablet |
| Sheet open | — | Sheet only (background fixed) | Sheet only (background fixed) |

What is prohibited is **nesting the page's principal vertical scrolling areas**.
Local scrolling with a height limit, such as tool-output `pre`, anchor menus,
scrolling within `question-dock`, and an expanded pinned status line, is not
covered. At 939px and narrower a wide Markdown table in the conversation
scrolls sideways in its own box; a table written as raw HTML has no such box.

A sideways flick switches the agent only from the conversation, the top row and
the open pinned area: 60px or more and at least twice the vertical movement.
What can scroll sideways keeps the gesture, and a second finger, a zoomed page
or selected text drops it.

On a landscape screen 390px high or lower, the log can shrink to zero height
while the pinned area is open with its status line expanded; collapsing it gives
the height back.

For a sheet itself, only either wrapper or content is the vertical scroll owner.
If both own it, the scroll immediately duplicates.

When `.status` enters a sheet, the adopted form makes **`.status` itself the
owner** and scrolls it together with the identity header (`.head`). Do not carry
the desktop split (pinned `.head` plus `.status-scroll` ownership) into a sheet:
in a shallow landscape panel (for example, a 234px panel at 844x390), the pinned
head consumes the owner's viewport, leaving effective scroll height 0 and making
all status operations unreachable (measured in phase-31 external review).

### Operations fixed at all times

While their display condition holds, these must remain reachable regardless of
scroll position.

- Header connection state / settings / launch.
- AgentDetail back-to-grid / blind-spot indicator (on the handle while the sheet
  is open).
- Composer input and send (including while the software keyboard is visible).
- Paths to respond to pending permissions / questions.

## Constraints

- **MUST**: Every element in this table is reachable from every size when its
  display condition holds.
- **MUST**: Elements marked “Always” are visible with no operation while their
  display conditions hold.
- **MUST NOT**: Nest the page's principal vertical scrolling areas. Local
  height-limited scrolls are excluded.
- **MUST**: A sheet has only either wrapper or content as its vertical scroll
  owner.
- **MUST NOT**: Hide the composer or send operation while the software keyboard
  is visible.
- **MUST**: Add a row to this table whenever adding a new UI element.

## Action needed

Open the header count by click or keyboard. The list is a right-side drawer
on desktop and a bottom sheet on narrow screens. Escape closes it and
returns focus to the header button. Select a peer with a detail view to open
it. Offline peers remain identified in the list until restored or deleted.
A pending permission or question is listed above the markers and opens the
peer's dialog the same way, without a Clear button. So is a peer whose
permission settings must be applied again: it opens the peer's view with the
recovery prompt, and on narrow screens the settings are in the status sheet.
Each marker has its own Clear button next to its reason, also for an offline
peer. It opens the browser's confirmation.

Expand an [operator question](design.md#action-needed) in place, also
on the bottom sheet. The choices, comment and send button stack
vertically. Select **No selection** to return to a text-only answer; for a
question that asks for an order, **Start over** clears it. Options are
ticked, never dragged, so the sheet does not move under the finger.
**Ask back** follows below, and its text field and send button stack the
same way. Waiting and answered questions are reached by scrolling the same
list; **Show more** adds 20 more answered ones.

## Open Questions

None.

## See Also

- Related specs: [responsive-layout](responsive-layout.md),
  [design](design.md)
- ADRs: [0052-responsive-three-tier-layout](../../adr/0052-responsive-three-tier-layout.md),
  [0012-response-display-and-dashboard-scope](../../adr/0012-response-display-and-dashboard-scope.md)
- Implementation plan: [phase-31-responsive-ui](../../plans/phase-31-responsive-ui.md)
