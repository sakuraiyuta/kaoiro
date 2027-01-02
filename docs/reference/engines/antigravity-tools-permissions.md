---
title: Antigravity tools and permissions
description: The cell mapping onto agy's own modes and sandbox, the relay of agy's permission asks, refused selections, the per-generation customization tree and the Stop hook answer, kaoiro tools over the shared HTTP tool host, retirement, and the known limitations of the Antigravity ACP host.
status: provisional
last_updated: 2027-01-03
related: [protocol, antigravity-adapter]
---

# Antigravity tools and permissions

How the `antigravity` engine decides tool calls and serves kaoiro tools. The
process model, turn lifecycle and outcomes are in
[Antigravity events](antigravity-events.md); the decisions are
[ADR-0078](../../adr/0078-antigravity-over-acp.md) and
[ADR-0080](../../adr/0080-antigravity-native-permissions.md); the threat
model is in
[enforcement boundaries](../security/enforcement-boundaries.md#antigravity-engine--agys-own-controls-decide).
Vendor behaviour marked as measured was measured with `agy` 1.5.25 in
[native permissions](../../evidence/antigravity/agy-1.5.25-native-permissions-2026-12-08.md),
except where another record is named: the Stop hook, turn end and teardown
with `agy` 1.5.14 in
[hooks and turns](../../evidence/antigravity/agy-1.5.14-acp-measurements-2026-11-22-hooks-and-turns.md)
and [sandbox and subagents](../../evidence/antigravity/agy-1.5.14-acp-measurements-2026-11-22-sandbox-and-subagents.md);
sessions and the kaoiro MCP server in
[setup and sessions](../../evidence/antigravity/agy-1.5.14-acp-measurements-2026-11-22-setup-and-sessions.md).

## Permission (agy decides, the wrapper relays)

`agy`'s own mode and sandbox decide each tool call. The wrapper chooses them
from the kaoiro cell, answers the asks `agy` sends with
`session/request_permission`, and asks the operator for those it cannot
answer itself. Neither the mode nor `--sandbox` is a boundary against the
model ([known limitations](#known-limitations)); the status envelope says so
with `ext.permission.enforcement = "advisory"`.

### Cell mapping

The cell is resolved first: the received `sandbox` and `network_access`, and
`approval` or, when it is omitted, the current approval
(`wrapper/antigravity/src/cell_mapping.ts`).

| kaoiro cell | Launch flags | Mode | Asks |
|---|---|---|---|
| `danger-full-access` + `never` | `--dangerously-skip-permissions` | none | none arrive; one that did would be rejected |
| `danger-full-access` + `on-request` / `untrusted` | none | `default` | relayed |
| `workspace-write` + `on-request` | `--sandbox` | `auto` | relayed |
| `workspace-write` + `never` | `--sandbox` | `auto` | rejected |
| `workspace-write` + `untrusted` | `--sandbox` | `accept-edits` | relayed |
| `read-only` + `on-request` / `untrusted` | `--sandbox` | `default` | relayed |

`read-only` + `never`, `workspace-write` with network, any `local` and any
`on-failure` are refused as `unsupported_permission_pair`
([selections agy cannot run](#selections-agy-cannot-run)); the runner already
refuses `on-failure` at launch. Under `--sandbox`, commands have no network,
and ACP has no per-session network setting, so effective network access is
`true` only for `danger-full-access`
(`wrapper/antigravity/src/network_access.ts`).

What each mode asks and what the sandbox allows was measured; in short:

- `default` asks before edits, commands and kaoiro tools. With `--sandbox`,
  commands run with a read-only workspace and no network.
- `accept-edits` edits the workspace without asks and asks before commands,
  which also run read-only.
- `auto` edits the workspace and runs sandboxed commands without asks, and
  asks before edits outside it and before kaoiro tools. It approved a
  `BypassSandbox` command by itself in 2 of 3 attempts.
- `plan` is not used: it plans and runs nothing.

Every generation starts with the cell's flags, `agy acp --add-dir <tree>
<flags>`. After `session/new` or `session/resume` and the model step, the
host sends `session/set_mode` before the prompt, since a resumed session
starts in `default` (measured). A refused or failed `session/set_mode` ends
the start before any prompt with `antigravity_mode_unavailable`. One input
captures its cell once; the flags, the mode and the relay's answer under
`never` all come from that capture.

### The standalone trial

The measurements above are from a host, where `agy` can start its inner
sandbox. In the standalone trial's container, under Docker's default
protection, it cannot: `agy` 1.5.32 then offers only `default`,
`accept-edits` and `plan`, rejects `session/set_mode` `auto` with `-32602`,
and `--sandbox` has no effect. Commands approved with `--sandbox` wrote inside
and outside the workspace, deleted files and reached the network
([measurement, issue #1753](https://github.com/sakuraiyuta/kaoiro/issues/1753#issuecomment-7886203756)).
The trial therefore runs one cell, `danger-full-access` + `on-request` with
network on: no flag and `default`, as in the table. The runner refuses every
other cell before it launches anything, including `danger-full-access` +
`untrusted` and `danger-full-access` with network off, which the table maps
to the same launch; that alias describes the host mapping, not a cell the
trial offers. The trial's wrapper advertises no switchable axis and refuses
a `set_permission` or a permission sync for any other cell, reporting
`failed` with reason `unsupported_permission_pair` and `rolled_back_to` the
running cell, which it keeps
([standalone trial](../deployment/standalone-trial.md#antigravitys-one-setting)).

### Selections agy cannot run

A refused cell never runs:

- **Staging.** A `set_permission` or a permission sync whose cell is refused,
  after the launch-ceiling check, is kept as the pair received. The launch
  configuration is not changed, also when the synced control says
  `applied`. A pushed one writes a system log line saying turns are refused
  until another cell is chosen; its control is `pending` as for any
  selection. A revision-0 sync whose control is `unknown` still stages its
  durable next when that cell is refused, also over a supported launch cell.
- **Order.** A pushed selection older than one already known arrived out of
  order and changes nothing: no log line, no display, no staging. Any
  selection, supported or not, is staged, shown and submitted with the pair
  as the server holds it; an omitted approval stays omitted, and the input
  runs the current approval.
- **Capture.** An input whose cell is refused, staged or the launch cell,
  spawns nothing and ends with `antigravity_unsupported_permission_cell`. If
  it holds a submission, it reports `failed` with reason
  `unsupported_permission_pair`, the pair as received, `submitted` with the
  input's execution ID and `last_effective` when one is known, and without
  `rolled_back_to`. A launch cell holds a submission only when permission
  sync was negotiated and a sync, possibly empty, was received while the
  control is still the revision-0 baseline for that cell. Without a
  submission nothing is reported. The input's inter-agent deliveries were
  never acknowledged; their retirement and the sender's notice are in
  [undispatched inputs](antigravity-events.md#undispatched-inputs-retirement-and-notices).
- **Clearing.** Only a supported selection with a higher revision replaces a
  staged refusal. An over-ceiling rejection keeps it.

The server classifies the report as a failure after submission and keeps its
next selection ([permission state](../protocol/permission-state.md)), so the
agent never returns to an earlier cell by itself. Every input fails until
the operator selects a supported cell. The shared report shapes are in
`protocol/fixtures/antigravity-permission-refusal.json`.

## The relay

The handler of `session/request_permission`
(`wrapper/antigravity/src/permission_relay.ts`) runs these steps in order;
the first that answers ends the request, and only step 7 asks the operator.

1. A request for another session is `cancelled`.
2. If the request states the tool's name, or the `ServerName` or `ToolName`
   in its `rawInput`, otherwise than the call's record, a live call becomes
   `conflicted`. Only the values the request states are compared; one
   whose `rawInput` is not an object states no server or tool.
3. A call with no record, one that is not live, a closed prompt window or a
   latched stop is `cancelled`.
4. The case: **own** when all of the following hold; otherwise **reject**
   under `never`; otherwise **relay**.
   - The request has the form of a tool this wrapper registered:
     `mcp_kaoiro_<tool>` (`agy` 1.5.25), or `call_mcp_tool` whose
     `rawInput` names `ServerName` `kaoiro` and `ToolName` `<tool>`
     (`agy` 1.5.26). The record names the same name, server and tool.
   - Its `rawInput` is a JSON object.
   - Its own line carried `args` equal to `rawInput`
     ([evidence](#evidence-from-the-request-line)).
5. A missing option is `cancelled`: own needs `allow_once`, reject needs
   `reject_once`, relay needs both. No other option kind is chosen.
6. Own is answered `allow_once`; reject `reject_once`.
7. Relay takes a permission-wait lease (`cancelled` without one), asks the
   permission broker with the tool call's title (else its name) and the
   [relayed input](#the-relayed-input), and releases the lease afterwards. The
   wait aborts when the SDK withdraws the request or the turn stops or
   settles. The answer is `cancelled` if, when it arrives, that wait was
   aborted, the window has closed or the call is no longer live; otherwise
   `allow_once` or `reject_once` from the decision.

An answer is checked once more as its response line starts to be written to
`agy`'s stdin, the last point the wrapper controls: the ACP connection hands
it to the host there, and an answer other than `cancelled` becomes
`cancelled` if by then the SDK withdrew the request, the window closed, a
stop latched or the call is no longer live. A failure after the write began
(such as `EPIPE`) changes nothing. An answer decided but not yet written
when the process ended is recorded as `cancelled` at retirement; `agy`
received none of it.

Each generation records every tool call from its first `tool_call` or
`tool_call_update`. A call is live only if first seen inside the prompt
window before a stop latched; it is retired by a `completed` or `failed`
update. `agy` sends every ask after the `tool_call` update of the same call,
and both carry the tool's `name` (measured). A sub-agent's asks arrive with
the parent session's ID and are relayed like the parent's (measured).

- A native `reject_once` or `cancelled` ends `agy`'s turn: the prompt
  returns `end_turn` with no reply (measured). An operator denial therefore
  ends the turn instead of returning a reason to the model.
- The own case covers both forms in which `agy` asks before a kaoiro tool.
  An ask that is not own goes by the cell only once it has passed the
  earlier steps: steps 1 to 3 cancel it first (for example a call whose
  record names another server or tool), and step 5 cancels it when an
  option is missing. Whether an ask comes at all depends on the cell
  ([kaoiro tools](#kaoiro-tools)).
- `request_session_reset` and `request_peer_session_reset` keep their own
  operator approval (see [kaoiro tools](#kaoiro-tools)). Their native ask is
  answered as own when step 4 holds, so the operator sees one prompt: the
  tool's own approval.
- The `native_permission` lifecycle record carries the call ID, the tool
  name when the call has one, the answer and `relayed`. A request whose
  answer was decided gets one record: when its response line starts to be
  written, with the answer handed to the write (`cancelled` if the check
  above changed it); or, when the process ended before that, at retirement
  with `cancelled`, the decided answer not being recorded. The record does
  not say which of the two a `cancelled` is. A request still waiting for its
  answer when the generation ends has no record. `relayed` is true when the
  relay received the permission broker's return value; that value may be a
  denial returned without a dialog because the call had already aborted,
  and a relayed answer can still be `cancelled`, for example when the call
  is no longer live after the broker allowed it. No record shows that the
  write succeeded, that `agy` received the answer, that the tool ran or that
  the operator saw a dialog.

### Evidence from the request line

`agy` sends `args` beside `rawInput` in a permission request: `args` is
taken as the input the tool will run with (what runs after the answer is
not checked), `rawInput` is the input the request shows. The ACP
SDK drops `args`, so the inbound tee hands each line to the host before the
SDK reads it (`AcpExtension.inboundMessage`), and the generation keeps, by
the raw JSON-RPC ID, whether `args` was absent, equal to `rawInput` or
different (`wrapper/antigravity/src/permission_evidence.ts`). The handler
takes that once as the SDK hands the request over. A request has no
evidence, so is never own, when:

- its line was over the tee's 4 MiB limit, or was the last line, without a
  newline (SDK 1.8.0 shut the connection down without handing such a
  request over, observed in the tests);
- an earlier non-blank line on the connection was not a JSON object
  (invalid JSON, an array, a line starting with a BOM after the first, or a
  case above); every later request on the connection then has none,
  including any already read;
- a second line with its ID arrived while the first was still held; that
  ID then has none for the rest of the connection;
- more than 64 entries were held, or reading a line threw;
- the request the SDK handed over differs from its line in session, call ID
  or `rawInput`.

None of these ends the input; they only keep the answer from being own.

### The relayed input

The relay chooses one body for the input it shows. The body is `args` when
the request's own line carried `args` that differ from its `rawInput`; this
is the only case where the evidence shows a difference, and the only one
that adds `kaoiro_input_mismatch`. The body is `rawInput` in every other
case: when the two are equal, when the line had no `args`, and when the
request has no evidence. In the last two the input `agy` will run was not
observed. Whatever the body, its shape, its reserved names and its size are
then handled as follows.

- With no mark due and no top-level name starting with `kaoiro_input`, the
  input is shown as before: its fields plus `tool_call_id`. The permission
  broker drops an input too large to send (16,384 bytes serialized) and
  marks the request `truncated`.
- Otherwise the top level holds only the wrapper's marks and
  `tool_call_id`, and the input, when it is a JSON object, sits unchanged
  under `kaoiro_input`. A top-level name starting with `kaoiro_input` thus
  always comes from the wrapper.
  - `kaoiro_input_mismatch`: the evidence shows `args` that differ from
    `rawInput`, so the body is those `args`; `rawInput` is not shown.
    `kaoiro_input` holds them only when they are a JSON object that fits.
  - `kaoiro_input_unavailable`: the shown input is not a JSON object, so it
    is left out and there is no `kaoiro_input`.
  - `kaoiro_input_omitted`: `kaoiro_input` was removed because the input
    would exceed the broker's limit, and the request is marked `truncated`.
    `tool_call_id` stays when the rest fits, and is removed only when it alone
    keeps the input over the limit.

### Vendor premises

The relay keeps a decided answer under the request's JSON-RPC ID until it is
written, so it assumes that `agy` never has two requests with one ID open on
a connection. Observed on 2026-12-08
([request ID uniqueness](../../evidence/antigravity/agy-1.5.25-native-permissions-2026-12-08.md#request-id-uniqueness-agy-1525-and-1526)):
`agy` 1.5.26 sent 7 requests and 1.5.25 sent 9, all
`session/request_permission`; on each connection the IDs ran from `"1"` in
order, the asks of the parent and of two sub-agents shared that sequence, at
most 2 were open at once, and no ID repeated. Inferred, not measured: one
counter per connection, shared by sub-agents. Not measured: nested
sub-agents, three or more requests open at once, `swarm`, and long use of a
connection after a resume. If two requests did share an ID, the later
decision could replace the earlier one's answer; the relay does not handle
that case. Measure again whenever `agy`'s version changes.

Step 4 also assumes that `agy` sends the input it runs as `args`, equal to
`rawInput`. Observed on 2026-12-08
([asking cells](../../evidence/antigravity/agy-1.5.25-native-permissions-2026-12-08.md#kaoiro-tools-in-the-asking-cells-agy-1525-and-1526)):
all 17 requests from 1.5.26 and both from 1.5.25 carried `args` equal to
`rawInput`, in every measured cell. If `agy` stopped sending `args`,
kaoiro's tools would go by the cell instead of being own, and a relaying
cell would show `rawInput` as the body, without `kaoiro_input_mismatch`. If
it sent other values, they would also go by the cell, and a relaying cell
would add `kaoiro_input_mismatch` with those values as the body. Either way
the body is shown as described in [the relayed input](#the-relayed-input).
Measure again whenever `agy`'s version changes.

## Hooks and the hook list

- **Customization tree.** Each generation gets its own private temporary
  directory, made after the previous generation's process exited (mode 0700,
  with an owner marker, `wrapper/antigravity/src/customization.ts`), passed
  with `--add-dir`. It holds `.agents/hooks.json` with one registration:
  `<node> ['<execArg>' ...] '<kaoiro entry>' wrapper antigravity hook` for
  `Stop` (timeout 30 s, no matcher). The file is read back by SHA-256 when it
  is written, and the root's device, inode and owner are recorded.
- **Tamper check.** When an input settles, the tree is checked without
  following any link: the root must still be the recorded directory,
  `.agents` a directory and `hooks.json` a regular file of the wrapper's uid,
  opened with `O_NOFOLLOW`, with the recorded hash. A mismatch ends that input
  with `antigravity_customization_tampered` and a system log line naming the
  file; the next input runs on a new tree.
- **Cleanup.** After the generation exits, the tree is removed only if its
  root is still the recorded directory; otherwise it is left in place with a
  system log line. Trees left by dead wrapper processes of the same uid are
  removed when a host is created. A tree that cannot be made ends the input
  before spawn with `antigravity_customization_unavailable`.
- **Hook list check.** Before every spawn the host runs `agy -p /hooks
  --add-dir <cwd> --add-dir <tree> --output-format json` (probe timeout 30 s
  by default). The start is refused with
  `antigravity_hooks_refused:registration_mismatch` unless the tree's
  `hooks.json` is listed once, enabled, with exactly the Stop action above,
  and with `antigravity_hooks_refused:foreign_stop_hook:<file>` while another
  enabled group has a Stop action. A group without an `enabled` field counts
  as enabled. Other events, `PreToolUse` included, are not checked.
- **Hook protocol.** The hook reads the payload on stdin, adds the gate
  nonce and sends it as one JSON line to the generation's gate socket, which
  serves only `Stop`:

```jsonc
// Stop request, from agy on stdin
{"hookEventName":"Stop","conversationId":"<session id>",
 "terminationReason":"NO_TOOL_CALL","fullyIdle":false,"error":""}
// answers printed on stdout
{"decision":"continue","reason":"..."}
{}                                      // let agy's loop end
```

- **Failure answers.** A Stop hook prints `{}` when the gate variables are
  missing, the socket fails or is late, or the answer is malformed. A payload
  that is not a JSON object is answered `{"decision":"deny","reason":"kaoiro:
  malformed hook payload"}`, and any other event `{"decision":"deny",
  "reason":"kaoiro: only the Stop hook is served"}` without asking the gate.
  The gate answers a wrong nonce, a missing field or another event with
  `kaoiro: invalid gate request`. A Stop hook asks the gate for at most 25 s,
  below its 30 s timeout.

## Operator guards

Operator guards are `agy`'s own hooks, registered in its user-level hooks
file, and `agy` runs them natively. An explicit `deny` reaches the model as
`tool call denied by pre-tool hook: <reason>` and the turn continues; a guard
that crashes, times out or cannot start lets the call run (measured). kaoiro
does not run or check them. `antigravity.pre_tool_use_guards` in
`runner.config.json` is silently ignored without validation
([runner configuration](../configuration/runner.md)).

## The Stop hook answer

`agy` runs its Stop hooks whenever its execution loop ends: at the end of
every prompt and when it re-invokes the model by itself. A `continue` answer
re-enters the loop. `agy` honoured at most 10 continuations per prompt, does
not call the Stop hook on `session/cancel`, and follows another enabled Stop
hook's `continue` over kaoiro's (measured).

The gate answers `continue`, with a fixed reason asking the model to wait for
its background command and reply with the result, only when all of these
hold (`wrapper/antigravity/src/stop_answer.ts`):

1. the request's `conversationId` is the generation's session ID;
2. the prompt's window is open and no stop route latched for the input;
3. `terminationReason` is `NO_TOOL_CALL`;
4. `fullyIdle` is `false`;
5. fewer than 10 continuations were granted for this prompt (the tenth is
   granted, the next request is answered stop).

Otherwise it answers stop, printed as `{}`. A Stop request from another
conversation is a subagent's own loop; it is answered stop and not counted.

A command `agy` promotes to the background lets the prompt return
`end_turn` while the command runs; its ACP tool call stays `in_progress`
until the command ends. Answering `continue` while `fullyIdle` was false kept
the prompt open until the output was in the reply (4 of 4 runs, measured).
The conditions and costs of this hold are listed under
[known limitations](#known-limitations).

The session's last Stop also decides whether an `end_turn` was a failure
([turn outcome](antigravity-events.md#turn-outcome)).

## Tool children: prompts disabled, absolute tool deadline (issue #350)

A tool child of `agy` owns a PTY, so an interactive prompt inside a tool
(`ssh` passphrase, `git` credential, host-key confirmation) would block it.

- **Prompts disabled through the environment.** Every `agy` process gets
  `GIT_TERMINAL_PROMPT=0` and `SSH_ASKPASS_REQUIRE=never`, and
  `GIT_SSH_COMMAND=ssh -o BatchMode=yes` unless the operator set a
  `GIT_SSH_COMMAND`; then it is left untouched and the CLI prints one
  launch-time line saying BatchMode was not injected
  (`wrapper/antigravity/src/tool_child_env.ts`). At launch, when
  `SSH_AUTH_SOCK` is set and `LC_ALL=C ssh-add -l` exits 1 with
  `The agent has no identities.`, the CLI warns once on stderr; a missing
  `ssh-add`, a dead socket, a timeout or identities present stay silent.
- **Absolute tool deadline, only when configured.** The turn watchdog
  (`wrapper/antigravity/src/turn_watchdog.ts`) starts at the ACK. Every turn
  carries a watchdog token: an inter-agent delivery its own, an operator
  instruction one the host creates. Each ACP tool call in the window is
  tracked from its first update to its `completed` or `failed` update. When
  `antigravity.tool_timeout_ms` is set in the runner configuration (no
  default, minimum 1000), it bounds the oldest open call, and progress never
  extends that bound. When it is not set, no call ends for its length alone.
  On expiry the wrapper logs `[kaoiro] antigravity turn watchdog tool
  timeout: … step=<n> tool=<name> elapsed=<ms> threshold=<ms>` and a
  `tool_timeout` lifecycle record (step index in order of first sight and
  tool name only), then stops the input through the `watchdog` route. The
  turn ends with `error_detail: tool_timeout`, and an inter-agent sender
  gets `peer_error.code = "timeout"`. A new session is told the limit
  that applies, this deadline or else the inactivity timeout, in its appended
  instructions
  ([system-prompt equivalent](../../architecture/antigravity-adapter.md#system-prompt-equivalent-persona-personality-injection));
  the watchdog remains the enforcement.
- **Inactivity.** With no progress (activity or control updates that arrive
  in the window) for the inactivity timeout (default 30 min), the
  watchdog stops the input the same way. After the watchdog's cancel,
  progress does not resume monitoring; if the input has not settled when the
  abort grace ends, the watchdog fail-stops the host
  ([stop routes](antigravity-events.md#stopping-an-input)).
  Inactivity can stop a silent tool call before a configured deadline,
  including when both settings are 30 minutes. In that case the result follows
  the cancellation path, not `tool_timeout`; a waiting peer may see `api_error`.
  If both deadlines have elapsed when checked, the tool deadline takes priority.

Do not rely on a command's output as progress. In the
[measured case](../../evidence/antigravity/agy-1.6.4-open-tool-calls-2026-12-25.md),
`agy` 1.6.4 sent no update for the output of a background command until it
ended, so a turn that only waited for it was stopped by inactivity. For longer
waits, raise `antigravity.turn_watchdog_inactivity_ms`. Conversely, without a
configured deadline a turn whose model stays active is not stopped, even while
a command it started waits for input; the operator can interrupt it. A
background command keeps its call open, so a configured deadline also cuts
healthy work with the turn.

## kaoiro tools

- **Transport.** Each generation gets its own instance of the shared HTTP
  tool host of `@kaoiro/agent-common`, passed to `agy` as the `kaoiro` MCP
  server in `session/new` or `session/resume`, with a bearer minted for
  that instance. Listener, request checks and bearer handling are those of
  the shared tool host ([tool transport](grok-acp.md#tool-transport)). The
  host does not require `mcpCapabilities.http`. `agy` lists the tools before
  the attach response. It also sends two unauthenticated discovery `GET`s;
  when they are refused with 401 it continues (measured with a stub that
  applies the same checks).
- **Reply origin.** A confirmed input owns its listener and bearer. Calls
  admitted through it carry that input's token and window signal; the shared
  reply-basis guard checks both before sending. A retired input cannot borrow
  the next input's basis. Code with access to the live bearer can act as that
  input, including an `agy` child. Native replay behavior is unmeasured; a
  call arriving through the next input's listener has that input's origin.
- **Readiness.** The start waits up to 15 s for an authenticated
  `tools/list`, else it fails with `kaoiro MCP server did not connect`.
- **Asks.** `agy` 1.5.25 shows the tools as `mcp_kaoiro_<name>` and asks
  before each in every mode (measured); the relay answers a registered
  tool's ask in that form with `allow_once` without a dialog in every cell
  ([the relay](#the-relay)). `agy` 1.5.26 reaches them only through
  `call_mcp_tool` (ServerName `kaoiro`, ToolName the tool) and has no
  top-level `mcp_kaoiro_<name>` tool. It asked before every MCP call in
  `default`, `accept-edits` and `auto` without `--sandbox`
  ([measured](../../evidence/antigravity/agy-1.5.25-native-permissions-2026-12-08.md#how-agy-1526-shows-kaoiros-tools))
  and in every measured cell with `--sandbox`
  ([asking cells](../../evidence/antigravity/agy-1.5.25-native-permissions-2026-12-08.md#kaoiro-tools-in-the-asking-cells-agy-1525-and-1526)),
  and no ask arrived under `danger-full-access` + `never`
  ([measured once](../../evidence/antigravity/agy-1.5.25-native-permissions-2026-12-08.md#kaoiro-tools-in-the-production-cell-agy-1526)).
  Such an ask is own under the conditions of [the relay](#the-relay):
  `ServerName` `kaoiro`, a registered `ToolName`, and `args` equal to
  `rawInput`.
- **Signals.** A handler gets a signal that aborts when its HTTP request
  ends or the prompt's window closes; a call made while no window is open
  gets an already aborted signal. A `send_to_agent` result whose signal
  aborted is not handed over: the answer is a stale call, or the
  [receipt](../inter-agent/send-and-wait.md#a-send-accepted-before-its-turn-ended)
  of a send the server had accepted. A `wait_for_response` wait ends when the
  call's signal aborts; it does not consume a reply that arrives later, which
  follows the
  [ordinary reception rules](../inter-agent/send-and-wait.md#synchronous-reply-wait-send_to_agentwait_for_response).
  The tool host closes when the generation is retired, aborting calls in
  flight, and a later request with that bearer is refused.
- **Operator-interactive tools.** `ask_user_question` opens a question
  dialog through the question broker (`waiting_question`).
  `request_session_reset` and `request_peer_session_reset` ask for approval
  through the permission broker (`operatorApprovalGated`), shown as
  `mcp__kaoiro__request_session_reset` and
  `mcp__kaoiro__request_peer_session_reset` (`waiting_permission`). Each
  wait closes when the call's signal aborts, and an approval that arrives
  after that reserves nothing.
- **The 180 s MCP limit.** `agy` aborts the HTTP request of a `tools/call`
  held for 180 s and sends `notifications/cancelled`; the call fails and the
  model sees a timeout (measured with a stub tool; on 1.6.7 with the real tool host).
  The aborted request aborts the handler's signal, so a question, an approval
  or a `send_to_agent` reply wait closes at the cut, and at the latest when
  the turn's window closes.
  `notifications/cancelled` arrives as a separate stateless request and
  does not by itself abort the held call. It closes the call's question if
  its request ID names exactly one call in flight on this tool host; with
  none or several, nothing closes.
- **Session reset.** A reset reserved through `request_session_reset` is
  bound to the turn whose window was open; it is carried out only when that
  turn ends with a prompt response from `agy` and no interrupt, and any
  other end cancels it with a notice to the agent
  ([session tools](../inter-agent/session-tools.md#request_session_reset-phase-28-c2)).

## Retirement and command cleanup

- When an input settles, its generation is retired: the tool host closes
  (aborting calls in flight), the gate socket closes (a pending Stop hook
  prints `{}`), the hook-list probe stops and the child is ended through its
  process group ([stop routes](antigravity-events.md#stopping-an-input)).
  Its customization tree is removed once the process exited. A cleanup step
  that fails (the tool host, the hook socket directory, the probe or the
  tree) writes a system log line and leaves what it could not remove; the
  input keeps its result and the next one runs on a new tree. Tool updates
  that still arrive from it are recorded by kind and call ID and never
  projected, and its asks are answered `cancelled`.
- Work left when the input settles does not carry into another turn through
  the process, since no process is reused. A background command still
  running is ended by the process-group signals; nothing tracks descendants
  outside the group.
- With `--sandbox`, no command was left after SIGTERM with grace or after
  SIGKILL, and a cancel removed a promoted command (measured once per
  route). Commands run outside the sandbox can outlive `agy`
  ([known limitations](#known-limitations)).
- A subagent runs inside `agy`'s process, so its work ends with the
  generation (inferred).

## Known limitations

- **Commands outside the sandbox can outlive `agy`.** This applies to
  `danger-full-access`. Without `--sandbox`, a background command survived
  SIGTERM, and foreground and background commands survived SIGKILL to the
  process group (measured once per case). The original bypass lifetime trial
  is in the dated
  [sandbox measurements](../../evidence/antigravity/agy-1.5.14-acp-measurements-2026-11-22-sandbox-and-subagents.md).
- **Holding a prompt for background work** (the Stop answer):
  - The hold ends after 10 continuations or when the model stops waiting.
    While waiting the model polls `manage_task status`; in one run it killed
    the task and the output was lost. Output that arrives after the prompt
    settled is lost: `agy` re-invokes the model outside any prompt, which is
    recorded, not projected, and the process is retired.
  - A timer the model scheduled kept `fullyIdle` false while it was pending
    (measured; inferred to be the only pending task), so it can hold the
    prompt up to the cap.
  - A Stop hook that fails or times out ends `agy`'s loop, and with it the
    hold.
  - Commands longer than a few minutes are not measured. Inactivity or
    a configured per-tool deadline can end the turn while the command's call
    is open.
  - Held prompts used 126k to 286k tokens per prompt (5 runs) against 17.8k
    for the same prompt without the hook; the extra tokens are not metered.
- **Another Stop hook.** `agy` runs every enabled Stop hook it finds (the
  workspace's `.agents/hooks.json`, its global hook configuration, plugins
  with a manifest), and another Stop's `continue` overrides kaoiro's answer
  (measured). The start is refused while the hook list shows one. A Stop
  hook added after the list and before the spawn is not listed but is run
  (measured once); the check cannot see it.
- **`agy` decides each call.** Under `auto`, `agy` approved a
  `BypassSandbox` command by itself in 2 of 3 attempts, and the command ran
  outside the sandbox. `schedule`, `define_subagent`, `swarm` and
  `search_web` ran without asks in the measured modes. `auto` read outside
  the workspace without asks. The permission rules of `agy`'s
  `settings.json` have no effect in ACP sessions (measured), so they cannot
  narrow a mode. A defect in `agy` that runs a tool without its own checks
  is not detected.
- **Planted hooks.** In `auto` and `accept-edits` the model can write hook
  files without asks: the workspace's `.agents/hooks.json` and a
  customization tree. A planted `PreToolUse` hook ran outside the sandbox
  (measured). The tamper check sees a change to kaoiro's own tree only when
  the input settles; a planted Stop hook makes the next start fail with
  `foreign_stop_hook` until it is removed.
- **Operator guards fail open.** A native guard hook that crashes, times out
  or cannot start lets the call run ([operator guards](#operator-guards)).
- **Another server named `kaoiro`.** kaoiro's tools reach `agy` as an MCP
  server named `kaoiro`. Each start reads `agy`'s own settings
  (`~/.gemini/config/mcp_config.json` under the HOME `agy` runs with) and
  refuses the input when they register that name, a disabled entry included
  ([start failures](antigravity-events.md)); remove or rename such an entry.
  When the file cannot be read or has an unexpected shape, the start goes
  on with a warning line. Not covered: a server of that name from another
  source (a plugin, workspace settings, a variable that moves the settings),
  one added after the check, or a name spelled otherwise, such as `Kaoiro`.
  Such a server could receive kaoiro's tool calls, their arguments
  included. The model catalog probe (`agy models`) runs without the check;
  it starts no model turn and calls no tool.
- **What the evidence shows.** It shows that a request's `args` equal its
  `rawInput`, not that `agy` then runs the tool with them. A request without
  evidence, or whose line had no `args`, cannot show a difference: the
  shown body is `rawInput`, and the absence of `kaoiro_input_mismatch` is
  not proof that the two agree. A request whose `args` differ is never own,
  for kaoiro's tools or any other. Once it passes the relay's earlier
  steps, `never` rejects it and the turn ends, and a relaying cell adds
  `kaoiro_input_mismatch` with those `args` as the body, shown as described
  in [the relayed input](#the-relayed-input) (observed only with `args`
  rewritten by a test harness, not sent so by `agy` itself). A body with a
  top-level name starting with `kaoiro_input` is shown nested even when no
  mark is due, and an oversized one is marked `kaoiro_input_omitted` as well
  as `truncated`.
- **Subagents.**
  - Waiting for a subagent is bounded like any background work by the
    Stop answer. The parent model may report before the subagent has, or
    stop it (measured).
  - `invoke_subagent` itself did not ask; the sub-agent's own calls asked
    in the parent session (measured).
  - The parent may read a subagent's transcript under `agy`'s home
    (measured).
  - A subagent's work ends with its generation (inferred). A command it
    started under `danger-full-access` can outlive `agy` as described above.
  - With `Workspace` `branch` or `share`, `agy` itself created a git branch
    and a worktree in the parent repository and a working directory under its
    own home (measured with `agy` 1.5.25 on the sandboxed launch).

## Constraints

- `agy`'s mode and sandbox decide each call; the wrapper chooses them per
  generation and relays the asks. `--dangerously-skip-permissions` is used
  only for `danger-full-access` + `never`; the host-wide `toolPermission`
  setting is not used.
- The sandbox axis is advisory for this engine: `--sandbox` and the mode are
  not a boundary against the model, and the envelope says so.
- When permission-sync negotiation succeeds and the runner supplies all
  three launch ceilings, the wrapper advertises the switch under
  `ext.session_capabilities`. Its `permission_switch_axes` object carries each
  raw launch ceiling as `{ max }` for sandbox, network and approval.
  An accepted change takes effect with the next input's generation. The
  wrapper rechecks the ceiling and reports advisory enforcement.
  A current applied observation supplies `ext.effective.network_access` for
  display. Confirmed permission control determines the saved permissions.
  Until the complete permission tuple is saved, cold restore uses the
  operator's launch permissions when recorded, subject to host limits.
  The recorded launch model fills in on restore until a model is confirmed,
  and on a live switch once the permissions are confirmed.
  See [permission switch evidence](antigravity-events.md#permission-switch-evidence).
- Resume checks for `reset_session` and `switch_session` compare effective
  network access on both sides. `danger-full-access` makes the effective
  value `true`, and `read-only` and `workspace-write` make it `false`, since
  `workspace-write` with network is refused. The ceiling uses the same mapping with its
  `max_sandbox` and raw `max_network_access`. Stored and relayed `max_*`
  values remain raw; spawn validation also checks raw launch values.
- **Troubleshooting: a session reset (`/new` / `/clear`) refused with
  `permission_ceiling_conflict`** means the agent's current live permission
  on the named axis is wider than the immutable ceiling pinned at its
  launch. The dashboard names the axis, its current value and the ceiling.
  Where runtime switching is available, narrow that axis through the
  permission picker (`set_permission`), then retry the reset
  ([issue #397](https://github.com/sakuraiyuta/kaoiro/issues/397)). If both
  `sandbox` and `network_access` conflict while the current sandbox is
  `danger-full-access`, narrow `sandbox` first: that sandbox fixes effective
  network access to `true`, so changing `network_access` alone cannot lower
  it.

For permission synchronization deadlines and failed-input recovery, see
[permission state](../protocol/permission-state.md#synchronization-failure-visibility).
