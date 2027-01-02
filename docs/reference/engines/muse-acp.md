---
title: Muse ACP engine
description: Resident ACP host for Muse Code's experimental `muse acp`, its capabilities and its declared limits.
status: draft
last_updated: 2027-01-03
---

# Muse ACP engine

The kaoiro Muse engine is experimental. With a real provider, a tool call, the
refusal of one and MCP after a cold resume have been observed, partly outside
kaoiro's wrapper;
[Real-provider measurements](#real-provider-measurements) gives the versions,
the paths and what is still unmeasured.

The `muse` engine requires Muse Code on `PATH`, logged in with
`muse login`. The wrapper launches `muse acp` once (plus `--model <id>`
when a launch pick names a model, `-c` for an explicit launch effort,
`-c run.system_prompt_append=...`, and
`--trust-workspace` unless the
setting below withholds it), initializes one ACP session
(`session/new`, or `session/resume` for a cold resume) and uses
`session/prompt` for each queued turn. It does not launch `muse` per turn.

A failed turn shows its ACP error message and numeric code, when available,
in the operator timeline's collapsed error details. The wrapper masks
credential-shaped text, URLs, and path tokens and limits the detail to 256
UTF-8 bytes. This pattern-based masking cannot recognize every secret. ACP
error data and generic exception messages are not relayed. The shape of a
real provider's `no_allowance` error has not been measured.

`muse acp` is experimental upstream. It speaks ACP version 1 over stdio and
translates to the same Muse Code host as `muse serve`. The gate that
enables it is open by default upstream; the wrapper passes the operator's
environment through unchanged and never forces `MUSE_EXPERIMENTAL_ACP=on`,
because that would re-open a gate the operator (or a remote configuration)
deliberately closed. Approval flags are refused by `muse acp`, so none are
passed; the approval mode is chosen through ACP (see below).

The wrapper passes `--trust-workspace` **by default**, because Muse starts no
MCP server, kaoiro's included, in a folder it does not trust. So a folder in
the cwd allowlist is one whose contents you also trust with Muse. Muse loads
its rules, skills, hooks and MCP servers, `AGENTS.md` from the folders above
it, and the MCP servers in your own Muse settings. It also drops the extra
approval it asks for before memory writes in an untrusted folder. A
`.muse/hooks.json` or `.mcp.json` that an agent writes takes effect at the next
start. A session first run without trust gets the MCP servers when it resumes,
skills and hooks from its next turn, and `AGENTS.md` only in a new session.

[`KAOIRO_MUSE_TRUST_WORKSPACE=off`](../configuration/runner.md#behaviour-settings)
only withholds the flag, which saves no trust. A folder marked `trusted` in
Muse's own `trust.json`, as its trust prompt does, loads all of this without
the flag. To run a folder untrusted, also check that it has no such entry. The
flag wins over an `untrusted` entry. kaoiro does not read or change that file.
The standalone trial passes the flag only for the folder that the user accepted
with Muse Code in setup
([standalone trial](../deployment/standalone-trial.md#engine-selection)).
The trial also asks whether Meta may train on the content (Contributor mode) and
passes the answer as Muse's own `MUSE_CONTRIBUTOR_MODE`, `0` or `1`
([issue #1873](https://github.com/sakuraiyuta/kaoiro/issues/1873)). It also asks
whether to leave permissions to Muse's automatic approval judge, and sets
Muse's own `MUSE_DISABLE_APPROVAL_JUDGE=1` only when the user turns it off, and
otherwise leaves the variable unset. The wrapper passes its environment to
`muse acp` unchanged. For the judge's variable this was measured through the
trial's runner
([issue #1782](https://github.com/sakuraiyuta/kaoiro/issues/1782)). What
Muse then does without asking is in the
[Muse page of the trial guide](../../operations/trial-engines/muse.md#observations).
See the [Muse Code changelog](https://dev.meta.ai/docs/muse-code/changelog).

Startup is bounded: `initialize` / `session/new` / `session/resume`
together get a 30-second deadline, and a shutdown landing mid-startup
aborts the remaining steps instead of letting the host and child be
created afterwards. A history `session/load` has a separate 30-second
deadline; if it expires, the host closes. Short-session measurements do not
validate this deadline for longer sessions.

The ACP client is the shared one in `wrapper/agent-common/src/acp/`. Muse
Code sends plain ACP session updates and no vendor extensions are consumed,
so there is no `muse/wire.ts` injection surface: the mapping in
`wrapper/muse/src/muse/events.ts` is the protocol's own vocabulary
(message and thought chunks, tool call rows and completions, plan entries,
`usage_update`).

## Launch model and effort

The launch dialog starts with Default. After initial registration, a
Muse-enabled runner opens one short-lived `muse serve --disable-shell
--disable-write --no-session-log` process. It reads MSP `model/list` after
the handshake. This probe creates no session and sends no model prompt.
The runner gives the probe 10 seconds and aborts it during shutdown.
The Meta `providerCatalog` result provides model IDs and per-model effort
`variants`. The runner skips unrecognized variants and logs a warning if
the catalog itself is invalid or unavailable.

Before the startup probe publishes a catalog, or when the probe fails,
only Default is published, so the fresh-spawn API rejects named
model/effort pairs as stale. If Muse is offline or its provider catalog
cache is cold, a failed probe leaves only Default until the next runner
start. An explicit effort with model Default or a non-string effort
also fails the spawn. In the dialog, Default model and Default effort
leave the respective overrides out so Muse keeps its own settings.

For a new launch with a named model, the wrapper passes `--model <id>`.
An explicit effort adds a separate `-c` argument containing
`model_reasoning_efforts={"<id>":"<tier>"}`. The runner validates the pair
against the published catalog. The wrapper logs the configured tier and
reports the ACP model. It does not report ACP `thought_level` as effective
effort. The selected effort does not carry into resume or restore,
including fresh restore. Reset carries an effort passed to the current
process only when the selected model is unchanged.

The launch model does carry into every restore and resume. If that model is no
longer available, the restored agent can fail to start, and the reason is not
always shown. Launch a new agent with another model instead; if the session is
listed, select it under Resume to continue it under a new agent ID.

On Muse Code 1.4.25, provider requests used the selected tier on Spark
1.3 and Spark 1.2 even when ACP reported a different effort. On the
measured account, Ember in contributor mode failed both with and without
an explicit effort. The adapter preserves Muse's contributor setting
and reports the native failure.

## Approval mode

Muse's approval behaviour is the ACP session mode selector. At session
start — fresh and resumed alike — the adapter requires the advertised
`promptUnmatched` mode, selects it with `session/set_mode` if needed, and
reports it in `ext.approval_mode`. Missing or inconsistent mode information
stops startup before the first prompt. A later mode change stops the host.

Muse Code 1.4.25 accepted `--disable-shell` and `--disable-write` in the
measured ACP startup. The observed responses provided no native confirmation
that the built-in shell and write tools were disabled. kaoiro omits that
restriction from the launch options.
[ACP startup measurement](https://github.com/sakuraiyuta/kaoiro/issues/1314#issuecomment-7253390199).

kaoiro's permission axes have no projection onto these modes: a launch
that carries `permission_mode`, `sandbox`, `approval` or `network_access`
is refused before start. Muse advertises both runtime permission controls
as unsupported. The server returns `unsupported_permission_switch` for
`set_permission` and `set_permission_mode` once Muse reports those
capabilities, before it relays or saves a choice.
[Mode-switch admission](../protocol/permission-state.md#claude-mode-switching).

## Permission request content

Muse's `session/request_permission` names the call by
`toolCall.toolCallId` alone (all 19 recorded requests of Muse Code
1.5.0-R11039.1). The title and `rawInput` arrive earlier, in the
`tool_call` update with the same id. The wrapper keeps the live calls of the
active turn and fills the operator's permission request from the record with
that id: `tool_name` is the title and `input` is `rawInput` with
`tool_call_id`. The shown content is what Muse stated when the request was
received; it is not a guarantee of what will run. An engine hook that rewrites
the arguments can make the shown content differ from the arguments actually
sent ([issue #1793](https://github.com/sakuraiyuta/kaoiro/issues/1793):
Muse Code 1.5.0-R11039.1, one observation).

It is display only. The answer is still chosen from the operator's decision
(`allow_once` or `reject_once`), and the checks that cancel a request
(closing, no active turn, another session) are unchanged.

A request that states its own title or `rawInput` is shown as it states them,
never mixed with the records. Records live for one turn: each turn starts
with none, and nothing is recorded outside the active turn.
A request whose call cannot be shown is still relayed, with the name
`muse tool (operation not shown: <reason>)` and only `tool_call_id` as input:

| Reason | When |
|---|---|
| `no live call` | no `tool_call` for the id in this turn, only an update for it, a request that arrived before its `tool_call`, or a call that has ended (`completed` or `failed`, including one announced as ended) |
| `conflicting records` | the id was announced again with other content, or announced again after it ended; the mark stays for the turn |
| `input not reported` | the title is not a string or `rawInput` is missing or not an object; or an update sent `null` for the title or `rawInput`, which is not read as keeping or clearing the value, so the call stays hidden for the turn |
| `too large` | the title, or the input as the operator will receive it (with `tool_call_id`), is over the broker's 16 KiB limit; each is judged on its own and the call stays hidden |

A request is marked
[`truncated`](../protocol/permission-requests.md#truncated-requests) if any
update for its id in this turn stated a title or input over that limit, whatever
the reason shown. A request with an object `rawInput` of its own is judged by
that input alone.

An update that omits the title or `rawInput` keeps the recorded value, and one
that states a value replaces it while the call is live.

## Tools

The kaoiro tools are served by the wrapper's ToolHost as an HTTP MCP server
on `127.0.0.1` and passed as `mcpServers` in `session/new`, with the per-run
bearer token in a header, never in the URL (see the
[Grok tool transport](grok-acp.md#tool-transport) for the shared checks).
Startup fails closed when the agent does not report `mcpCapabilities.http`.

Advertising HTTP MCP support is not proof the tools arrived: upstream, a
session still opens when an MCP server fails to start, and Muse may only
connect its MCP servers when a turn starts. The wrapper therefore tracks
the ToolHost's first authenticated `tools/list` instead of assuming it,
and if no `tools/list` has arrived by the end of the first turn it
publishes a system log line saying the agent is running without the
kaoiro tools and whether kaoiro passed folder trust to Muse. Only if it did
not, the line also says how to change that.

## Inter-agent messages

The wrapper injects each incoming message as its own turn, in arrival order
with operator instructions and work and reset notices. Muse takes no input in
the middle of a turn, so a message that arrives during a turn is the next
turn's input.

A reply to a waiting call is normally returned in that call's result when it
arrives, not at the end of the turn. When that does not apply, the wait can run
to its `timeout_ms` as it did before. The wrapper classifies a message on
arrival only when a `send_to_agent` wait for its conversation is registered,
the wrapper has confirmed that the server accepted the send that registered it,
no done acknowledgement of that conversation is pending, and no earlier message
of that conversation is still waiting to be classified. Until the acceptance is
confirmed the wrapper does not classify early; a valid reply that arrives before
the confirmation is not covered. Every other message keeps its place and its
classification time.

A reply that a wait took but could not hand over becomes its own turn
([Synchronous reply wait](../inter-agent/send-and-wait.md#synchronous-reply-wait-send_to_agentwait_for_response)).

## Personality prompt

The wrapper passes the server-composed persona and footer at process launch
as JSON in `-c run.system_prompt_append=...`, and sends user text unchanged
in ACP prompts. A running process retains its launch value; each new process,
including cold resume, is supplied the current persona. Existing transcript
history is not rewritten. In one Muse Code 1.4.25 Meta provider run, the
append survived manual compaction, a changed append took effect on cold resume,
and a literal `${...}` inside the append remained literal.

Before spawning Muse, kaoiro checks `<XDG_CONFIG_HOME>/muse/settings.json`
when `XDG_CONFIG_HOME` is nonempty; otherwise it checks
`<HOME>/.config/muse/settings.json`. A relative `XDG_CONFIG_HOME` stops
startup, as does a missing, empty, or relative `HOME` when the fallback is
needed. This path selection was measured on Linux; other platforms have not
been measured. If nested
`run.system_prompt_append` or the top-level dotted key is present, startup
stops without reporting its value. Moving those instructions to
`run.developer_prompt` is one option; it changes their position from system to
developer instructions. The file is parsed in memory, but kaoiro does not
extract, use, or pass the developer prompt. Nonregular, unreadable, malformed,
or over-1-MiB files also stop startup, as do non-object settings or `run`.
A UTF-8 BOM causes the JSON parse to fail and stops startup. JSON
duplicate-member interpretation
can differ between parsers. Workspace and enterprise settings are not checked
and may be overridden; a user settings file may also change between the check
and Muse reading it. The persona and footer appear in the process argument
list and may appear in Muse's internal session log; do not put secrets in them.
Dashboard history is restored through ACP `session/load`, not by reading
that internal log.

The complete JSON-encoded argument is limited to 16,384 UTF-8 bytes; an
oversized argument stops startup and reports its size and limit. The limit
is about 1.40 times the measured 11,677-byte maximum of bundled personas
and the system footer, but user footers and overlays are not bounded by
[ADR-0045](../../adr/0045-footer-file-externalization.md). Other OS command
line limits may still prevent startup. Muse 1.4.21 is the supported minimum;
1.4.25 was measured. Older builds may reject the key, causing an early child
exit without a `MuseLaunchError` log,
or ignore it and run without the persona; neither outcome was measured.
The 1.4.25 echo provider rejected turns using this setting; Meta succeeded.

## Session reset

Muse supports `new` and `clear` through the runner's fresh relaunch. Both
start a new session; the server controls the display difference. The
wrapper asks the operator before every `request_session_reset` call and
dispatches an approved reservation at its turn boundary. The wait is bounded
at 300 s, or at `permission_timeout_ms` when that is shorter, and a timeout
denies. A director may also reset a Muse peer. The relaunched wrapper
receives the current persona and model. An explicit effort survives only when it was passed to the
previous process and its model matches the reset snapshot. Resume, restore,
runner restart and rollback keep the model but not that effort. The server adopts
the fresh session ID after the wrapper reports it. See
[Grok session reset](grok-acp.md#session-reset) for the shared runner path.

## Session recovery

The wrapper runs the common `RecoveryReporter` (see
[runner control](../protocol/runner-control.md)): a fresh `session/new`
records the native id as a candidate, the first successful turn confirms
it `live`, a successful `session/resume` confirms the requested id, and a
resume failure retains the requested id when the cause is not identifiable.
A wrapper restart therefore relaunches with the stored resume id instead
of starting over.
The legacy persona-delivery checkpoint stays compatible with older wrappers;
new sessions leave it false so a rollback re-sends the persona.

## Capabilities

The adapter supports text turns, conversation continuity while the wrapper
is resident, cancellation (`session/cancel`), operator permission requests
(ACP `session/request_permission`, answered by the common PermissionBroker
with the `allow_once` / `reject_once` option; a pending request publishes
`waiting_permission` and pauses the turn watchdog until it is answered; see
[Permission request content](#permission-request-content) for what it shows),
user questions through the kaoiro `ask_user_question` tool (each closes with its
call or with a turn's end; one asked outside a turn is shown from the next turn,
[issue #2310](https://github.com/sakuraiyuta/kaoiro/issues/2310)), normal peer
messages, and context usage from ACP `usage_update` (`ext.context`). See
[Launch model and effort](#launch-model-and-effort) for launch selection.
Cold resume is
supported when the agent advertises `sessionCapabilities.resume`.

Declared unsupported, each rejected explicitly rather than silently:

- Live model and effort switching.
- Permission-mode switching and the two-axis permission selector (see
  Approval mode above).
Session enumeration for the resume picker is not one of the limits: the
runner probes a short-lived `muse acp` with ACP `session/list {cwd}`
(`runner/src/muse_sessions.ts`), the same contract the Grok discovery
uses, and the resume existence check answers from that listing. The
runner-side probes (Grok and Muse) share one tracking registry
(`runner/src/acp_probe.ts`), and runner shutdown waits for both before
exiting.

## Dashboard history on resume

After `session/resume`, the wrapper uses `session/load` on the idle resident
connection to rebuild the dashboard history through the hydration handshake.
It displays the user and assistant text returned by Muse, up to the latest
200 display entries. It does not restore images or history before compaction,
and it does not execute replayed tool calls. If loading fails or times out,
the wrapper discards the partial snapshot and closes the session; a later
restart and server join can retry hydration.

## Prompt attachments

A ready session advertises `image` and `text` categories according to the
native `image` and `embeddedContext` capabilities. Each file can use the
common 128 MiB upload ceiling. The instruction leads the ACP prompt,
followed by one block per unique attachment in submission order.
A direct upload sent before readiness or during shutdown receives
`mime_denied` at the upload boundary.

- **PNG** uses an inline base64 `image` block. The wrapper checks the
  header and a limit of 3,583,490 raw bytes before encoding. Larger PNGs
  or a bad PNG header refuse the instruction with `unfittable_image`.
- **Text and code** use an inline `text/plain` resource. The wrapper
  decodes UTF-8 with replacement. If the complete decoded text exceeds
  262,144 UTF-8 bytes, it refuses the whole instruction before sending
  with `text_too_large`. Split or shorten the file and send it again.
  Restricted Composer filtering uses the browser's MIME. A file with an
  empty or unrecognized MIME is refused even if its name suggests code.
- **Combined** UTF-8 JSON for the text instruction and all fitted blocks
  is limited to 5,045,354 bytes. An oversize batch is refused before a
  prompt. PDF, Office and image formats other than PNG are unsupported.

Interrupt and shutdown discard pending uploads and attachment batches
waiting for dispatch. With Muse Code 1.4.25, Ember read a synthetic
3840×2160 desktop PNG and a 256 KiB text resource in one provider
prompt. The limits reflect those fixture shapes; other models, including
the default Spark, and provider maxima are unmeasured.
[Capacity measurement][muse-attachment-evidence]

For an outgoing ACP line over 4 MiB, the stderr diagnostic reports
`oversized_lines: 1` and omits the method name. Muse still receives the line.

With native Muse session logging enabled, a separate isolated echo run
left the 3840×2160 PNG as a 2048×1152 asset with mode `0600` after child
exit. The 256 KiB text resource remained in Muse's session JSONL. A
separate restart and `session/load` replayed text markers from the
4 KiB control. These are Muse's local copies. Exact provider-bound image
encoding and provider-side retention were unmeasured.

## Login and failure modes

A host that is not logged in cannot open a session: `session/new` fails
with the upstream "log in to Muse before opening a session" error and the
wrapper start fails with it. Run `muse login` on the runner host. A build
with the ACP gate closed exits with code 5 before `initialize`; the
wrapper reports the child exit as a launch failure.

[muse-attachment-evidence]: https://github.com/sakuraiyuta/kaoiro/issues/1303#issuecomment-7241510803

## Weekly allowance

On an idle launch and after a turn settles, the adapter can read
`muse usage --json` asynchronously. An initial prompt defers the first read
until its turn finishes. There is no idle polling and the read spends no
model turn. Schema v1's `allowance.weekly` supplies `seven_day.utilization`
as a fraction and `resets_at` in Unix seconds. Consumers interpret a passed
reset time. The CLI does not identify the duration of the short window.

Successful reads are spaced by at least 60 seconds, failures by five minutes
after cleanup. A temporary error or 20-second timeout keeps the last reading;
invalid, unsupported or oversized output clears it. With no reading the field
is absent. The adapter reports only the normalized weekly fields.

This read was verified with Muse Code 1.4.25. A CLI without the usage command
leaves the allowance unknown until a successful read. Only the usage child
receives `MUSE_NO_AUTO_UPDATE=1` so that a telemetry deadline cannot interrupt
a launcher update. A normal command exit accepts its output immediately.

On orderly wrapper shutdown, session reset or probe timeout, the adapter
terminates the owned POSIX process group. On Windows it signals the direct
child only. An abrupt wrapper kill can leave a usage child temporarily alive.

## Real-provider measurements

"Direct" means that a probe drove `muse acp` with its own MCP server, without
kaoiro's wrapper.

| Date, Muse Code | Path | Observed |
| --- | --- | --- |
| 2026-11-28, 1.4.25 | Direct, trusted workspace | A turn used an MCP tool of the probe ([issue #1304][m-fresh]). In another run, a turn did so after the process was ended and the session resumed ([issue #1305][m-resume]) |
| 2026-11-28, 1.4.25 | Direct, `MUSE_DISABLE_APPROVAL_JUDGE=1` | `promptUnmatched` sent `session/request_permission`, and `reject_once` stopped the call ([issue #1279][m-modes]) |
| 2026-11-28, 1.4.25 | Direct | Muse's automatic judge approved under `promptUnmatched` and `onRequest` ([issue #1279][m-modes]) |
| 2026-11-28, 1.4.25 | Direct, `muse acp --model <id>` | The ACP `model` value became the chosen ID for `muse-wonder-1.0`, `muse-ember-1.0` and `muse-spark-1.2`. One Ember turn completed, and the session log recorded `muse-ember-1.0` ([issue #1279][m-modes]) |
| 2026-12-22, 1.5.0-R11039.1 (the trial's download) | [Standalone trial](../../operations/trial-engines/muse.md#limits), Linux x64, judge off | Refusing and allowing kaoiro's `set_status_line` worked, and one agent asked another |

Still unmeasured with a real provider:

- tool calls and approval through the wrapper in the regular edition with
  workspace trust enabled. The production run of 2026-11-27 had trust off and
  only completed turns ([issue #1278][m-prod]);
- approval of Muse's own shell, file and web operations. The records above name
  only MCP tool calls;
- kaoiro's own tools after a cold resume through the wrapper;
- recovery from a runner-detected failure to the same session ID. No run is
  recorded.

[m-fresh]: https://github.com/sakuraiyuta/kaoiro/issues/1304#issuecomment-7242149066
[m-resume]: https://github.com/sakuraiyuta/kaoiro/issues/1305#issuecomment-7242087910
[m-modes]: https://github.com/sakuraiyuta/kaoiro/issues/1279#issuecomment-7237170228
[m-prod]: https://github.com/sakuraiyuta/kaoiro/issues/1278#issuecomment-7207487646
