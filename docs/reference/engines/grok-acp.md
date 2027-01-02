---
title: Grok Build ACP engine
description: Resident ACP host, tools, permissions and unsupported operations.
status: accepted
last_updated: 2027-01-03
---

# Grok Build ACP engine

The `grok` engine requires Grok Build on `PATH`. The wrapper launches
`grok --no-auto-update agent --no-leader stdio` once, initializes one ACP session
(`session/new`, or `session/resume` for a cold resume) and
uses `session/prompt` for each queued turn. It does not launch `grok -p`
per turn. The ACP SDK is pinned to 1.8.0.

`--no-leader` overrides `cli.use_leader`: the wrapper must own the backend
whose sandbox environment it sets and whose process group it terminates.
Connecting to a shared leader would break those ownership assumptions.

The server-composed persona and common footer are sent in `session/new`
`_meta.rules`. The kaoiro tools are served by the wrapper's ToolHost as an
HTTP MCP server on `127.0.0.1` and passed as `mcpServers` with a per-run
bearer token (see [Tool transport](#tool-transport)). Grok discovers tools
through its `search_tool` and `use_tool` interfaces.

## API key in the standalone trial

In the trial (`KAOIRO_STANDALONE=true`) a start with an xAI API key sets
`KAOIRO_GROK_API_KEY_FILE` to the path of the
[saved key](../deployment/standalone-trial.md#one-method-of-codex-grok-and-muse-code).
The wrapper and the runner's probes then read the file for each Grok process that
opens a session or lists models, and set `XAI_API_KEY` in a copy of the
environment for that process. The queries of the version and the settings get no
key. If the file cannot be used, no process that opens a session or lists models
starts, and a wrapper says
`Grok could not start: the saved API key cannot be used. Run setup again.`
It can have run the two queries before that.
Outside the trial the variable is ignored, and an `XAI_API_KEY` of your own stays
as it is ([issue #1871](https://github.com/sakuraiyuta/kaoiro/issues/1871)).

## Tool transport

`ToolHost` listens on `127.0.0.1` at a free port, one host per `run()`, and
serves the MCP Streamable HTTP protocol statelessly (a fresh MCP server per
request, JSON responses). The `mcpServers` entry is
`{ type: "http", name: "kaoiro", url: "http://127.0.0.1:<port>/mcp",
headers: [{ name: "Authorization", value: "Bearer <token>" }] }`. Grok
connects from its own process, so a sandbox profile that blocks `connect(2)`
on `AF_UNIX` for its child processes (`read-only`) does not stop it; the
earlier stdio bridge was such a child and could not reach the ToolHost under
that profile.

Every request passes these checks in order, using only its request line and
headers, so a rejected request has its body unread. The first failing check
decides the response:

1. `Host` must equal the listener's authority, `127.0.0.1:<port>`, exactly
   (so `localhost` and any other port are refused): 403.
2. A request that carries an `Origin` header, with any value including `null`,
   gets 403. Grok's MCP client sends none.
3. `Authorization: Bearer <token>` must match the token of this ToolHost,
   compared as a constant-time comparison of SHA-256 digests: 401, with
   `WWW-Authenticate: Bearer`.
4. Only `POST /mcp`: 404 for another path, 405 for another method.
5. A `Content-Length` over 1 MiB gets 413 before the body is read; a body
   that passes 1 MiB while it is read (chunked) also gets 413.

The token is 32 random bytes (base64url), created when the ToolHost starts,
held in memory, and used only for that host. It travels in the ACP request's
`headers`, never in the URL: Grok stores MCP server URLs in its session files
(measured), so the URL must not carry a secret. The token is not in the
child's argv or environment, the diagnostic records, status or envelopes.
Closing the ToolHost stops listening, severs every connection and aborts every
call in flight.

Startup fails closed with a reason. After `initialize` the agent must report
`mcpCapabilities.http` ("grok does not support HTTP MCP servers" otherwise).
After `session/new` the host waits until Grok has made one authenticated
`tools/list` call, because on a transport or token fault Grok carries on
without the server and reports nothing ("kaoiro MCP server did not
connect" after 15 s). `waiting_input` is reported only after both.

## ACP module boundary

The ACP client lives in `wrapper/agent-common/src/acp/`; the loopback HTTP
MCP host lives alongside it in `src/toolhost.ts`. Grok's `src/acp/` files
re-export the shared modules. Grok uses the default `Writable.toWeb`
output and the shared question lifetime. Vendor behaviour reaches the client
through injection points; Grok's side of each lives in `src/grok/wire.ts`
and `src/grok/events.ts`.
Each wrapper importing `@kaoiro/agent-common/dist/*.js` maps those imports
to `../agent-common/src/*.ts` in its typecheck tsconfig so they resolve
before the workspace build.

| Injection point | Where | Grok's value |
|---|---|---|
| `session/new` `_meta` | third argument of `AcpSession.newSession` (`AcpSession.open` forwards it), passed by value (the host already holds everything it needs; no builder function) | `grokSessionMeta(rules)`, that is `{ rules }` |
| Extra notifications | `AcpExtension.notifications` of `connectAcp`: method, parser and handler per entry. The method must start with `_` (ACP's extension-name convention); any other name, including every ACP method, makes `connectAcp` throw | `_x.ai/session_notification`, `_x.ai/queue/changed` and `_x.ai/task_backgrounded`, each handled by the host |
| Wire-metadata fields | `AcpExtension.wireFields` of `connectAcp` and `metadataTee`: a function from one parsed JSON-RPC line to extra fields, merged after `variant` | `grokWireFields`: `vendor_kind`, `prompt_id`, `request_id`, `hook_event`; the host adds `loading_lines_dropped` |
| Inbound lines | `AcpExtension.inboundMessage` of `connectAcp`: called for each non-blank inbound line before the SDK reads it, with the parsed JSON object, or `undefined` for a line over the metadata limit, not JSON, not an object, or final without a newline. Never called for outbound lines; a throw is ignored | Not used (the Antigravity wrapper reads the `args` of permission requests with it) |

`acp/` itself records `direction`, `method`, `variant`, `sdk_diagnostic` and
`oversized_lines`. With no extension it registers ACP methods only and adds
no vendor fields: an unknown notification is dropped by the SDK. The
extractor must not throw; if it does, that line's metadata is dropped and
the transport is not interrupted. Grok's reads of a prompt result `_meta`
(`promptId`, `cancellationCategory`) are the pure functions `promptIdOf` and
`cancellationKind` in `grok/events.ts`, called by the host, so `acp/` never
sees them.

In agent-common, `test/acp-boundary.test.ts` also checks the HTTP host for
vendor names. It fails when any file under `src/acp/` names
`_x.ai`, `GROK_`, `grok`, a Grok `_meta` or wire-metadata key
(`promptId`, `requestId`, `prompt_id`, `request_id`, `cancellationCategory`,
`vendor_kind`, `hook_event`), uses `rules` as code, or has a module specifier
that resolves outside `acp/`. The specifiers read are those of imports,
re-exports, `import x = require()`, import types, and `import()` and
`require()` calls; each relative one is resolved from its own file's
directory, and one that is not a string literal counts as outside.

## Capabilities

The adapter supports text turns, conversation continuity while the wrapper
is resident, cancellation, operator permission requests, user questions,
normal peer messages, dispatch confirmation and shared work tools. Work
operations follow the server's existing authority rules. Grok can request
early and yield delivery as a sender; the server applies the recipient's
modes and work authority. The declared receiving modes remain
`early: "none"` and `yield: "none"`.

Direct child subagents observed in the current Grok session appear as
`local_agent` task envelopes. A child remains visible after its parent's
turn ends until its own finish notification arrives. The wrapper maps
`completed` to completed and `cancelled` to stopped; other finish statuses
map to failed. A Grok failure status has not been measured. Workflow or
scheduler children with the same notifications are included, but their
notifications have not been measured. See the
[subagent evidence](../../evidence/grok/2026-12-10-subagent-notifications.md).

The observer retains up to 800 distinct child IDs per generation, including
finished IDs, to suppress duplicates. It declines later starts with a warning
and keeps processing admitted children. Missing notifications can leave a
dot visible until the wrapper closes. Session replacement does not synthesize
child outcomes. The shared transport may evict running entries from its replay
cache; an evicted dot can be missing after reconnect.

Receiving early input remains unsupported. Grok 1.0.52 accepts
`_x.ai/interject` and may apply the text within the running prompt. A queued
response and the echoed `interjectionId` confirm receipt, not consumption
by that prompt, completion or interruption. An interjection racing
completion can start a separate `interject-fallback-*` prompt whose
identity is not bound to the caller's interjection ID. A missing RPC
response also does not prove non-delivery. The wrapper therefore neither
infers ownership from the active turn or fallback prefix nor retries a
possibly delivered interjection automatically. See the
[early-interjection measurements][early-evidence] for the observed cases
and the limits of the current delivery contract.

[early-evidence]: ../../evidence/grok/2026-11-15-early-interject.md

Reply-basis v1 is not negotiated. With Grok 1.0.52, MCP `tools/call`
requests carry a progress token but no proven turn-origin identity in
their metadata or HTTP headers. Supplying `_meta.promptId` on ACP
`session/prompt` makes that ID available on ACP completion events, but
does not propagate it to MCP calls. The active wrapper turn, request
order and tool arguments are not substitutes: a delayed call can be
dispatched after its owner has ended, while another turn is active.
An idle-time aborted signal alone does not protect that transition.
See the [turn-origin measurements][origin-evidence]
for the version boundary and controlled-delay conditions.

[origin-evidence]: ../../evidence/grok/2026-11-15-reply-basis-origin.md

Grok's auto mode can refuse, before it runs, a tool call that only a peer's
message asked for, such as an assignment acceptance through `send_to_agent`.
The call never reaches the wrapper, so a refused acceptance leaves the work
`nominated`. A known trigger is an earlier human turn that forbids tools
without a scope (for example "No tools."), which auto mode gave as its
reason; other refusals said that only the peer's message, not the user,
asked for the action. See the [auto mode observations][auto-mode-evidence]
for counts and how they were taken.

[auto-mode-evidence]: ../../evidence/grok/2026-11-15-auto-mode-peer-acceptance.md

A native check whose requested call was refused this way is
`INDETERMINATE`, neither a pass nor a failure; `test/native.test.ts` fails
with that label. Rerun it in a new Grok session, at most three runs for each
check, without changing the prompt or the configuration, and never retry
inside the session that refused. Record every run and its outcome. If every
run is `INDETERMINATE`, the check did not take place.

The runner's launch catalog is read from a short-lived `initialize` (see
[Launch catalog](#launch-catalog)). A launch pick or a resumed pair is
applied when the session starts (see
[Start selection and restore hold](#start-selection-and-restore-hold)). Cold
resume and the session picker are supported (see
[Cold resume and session discovery](#cold-resume-and-session-discovery)).
Live model and effort switching and context usage are supported when Grok
lists its configuration options (see
[Model and effort switching](#model-and-effort-switching) and
[Context usage](#context-usage)). The dashboard history of a resumed session
is replayed from Grok's log (see
[Dashboard history on resume](#dashboard-history-on-resume)). Image, text and
code, Office and PDF attachments are accepted (see [Prompt content blocks
and attachments](#prompt-content-blocks-and-attachments)). Weekly account
allowance reporting is available through `rate_limits` (see
[Account rate limits](#account-rate-limits)). Unsupported controls reject
explicitly.

Session reset is supported (see [Session reset](#session-reset)): the adapter
advertises `supports_session_reset: true` with `session_reset_modes: ["new",
"clear"]`, registers `request_session_reset`, and can be the target of a
director's `request_peer_session_reset`. The adapter negotiates `work_control`
but does not register the director tool `request_peer_session_reset`
([ADR-0068](../../adr/0068-director-requested-peer-session-reset.md)), so a
Grok agent cannot request a peer's reset.

## Session reset

A reset is the runner's engine-neutral fresh relaunch
([runner control](../protocol/runner-control.md)): SIGTERM to the wrapper,
then a launch without `--resume` that carries the stored resume snapshot.
The fresh wrapper sends `session/new` with the current persona and footer as
`_meta.rules`, starts a new ToolHost with a new token, and applies the
snapshot's model, effort, sandbox and network as the start selection (see
[Start selection and restore hold](#start-selection-and-restore-hold)).
`new` and `clear` are the same relaunch; they differ only on the server. The
wrapper joins before `session/new`, so the completion carries
`to_session_id: null` and the server adopts the session id later. A fresh
session replays no history.

The wrapper's SIGTERM path closes the host, whose process-group escalation
(3 s) stays below the runner's 5 s reset grace. Grok's own in-process
`session/new` on a live connection also works but is not used: it would not
give a new process group, sandbox environment or ToolHost token.

`request_session_reset` is served by the ToolHost behind
`operatorApprovalGated`. Every call asks the operator through the
`PermissionBroker`; there is no autonomous skip, because the approval axis is
a fixed `on-request` projection. The wait is bounded at 300 s, or at
`permission_timeout_ms` when that is shorter, and a timeout denies. Grok does
not ask before a kaoiro MCP call on the measured host configuration, so this
gate is the only approval there. In the standalone trial, Grok 2.0.21 asked
before every kaoiro tool call that we measured. The wrapper answers
[those requests](#requests-for-kaoiros-own-tools), so a reset asks the operator
once, or twice when it does not recognize the request. A call outside a turn,
or one whose turn or HTTP request ended, is cancelled and reserves nothing.

An approved reservation belongs to the turn that made it. When that turn's
prompt returns with a stop reason other than `cancelled`, the wrapper sends
`session_reset_request`; the ready `state_change` was already published with
the turn's result. A cancelled (interrupted or permission-rejected) or failed
turn, or a host close, drops the reservation, and the agent is told in a turn
of its own. Server refusals and lifecycle failures reach the agent the same
way; these notices queue behind input that arrived before them.

Limits, measured on Grok Build 1.0.52
([evidence](../../evidence/grok/2026-11-15-session-reset.md)):

- A Grok configuration whose hooks ask before MCP calls adds Grok's own
  permission requests before the wrapper's dialog (two per call with a
  `PreToolUse` ask hook). This version is not one whose requests the wrapper
  answers.
- Grok waited for a blocked kaoiro MCP call for the full 600 s in one
  measured run, longer than the 300 s bound. Its own timeout and whether it
  closes the HTTP request when that timeout fires are not measured, so the
  bound limits the wrapper's wait but does not guarantee that the wrapper
  answers before Grok gives up. A call that ended before the answer still
  reserves nothing.
- Grok's `use_tool` accepts only the qualified name
  (`kaoiro__request_session_reset`); an unqualified call fails inside Grok
  and never reaches the ToolHost.

## Prompt content blocks and attachments

The adapter advertises `supports_attachments: true` with no
`attachment_types` and accepts the protocol's image, text and code, Office and
PDF uploads ([issue #1143](https://github.com/sakuraiyuta/kaoiro/issues/1143)).
The [attachment-route measurements][attachment-routes] hold the evidence for
this section; a text-only instruction is still one `text` block.

### Blocks

The instruction text is the first block, and each attachment adds one block
in the instruction's order.

| Upload | ACP block |
| --- | --- |
| PNG, JPEG, WebP, GIF | `image` with the uploaded MIME type and base64. Grok re-encodes a large image as JPEG itself. |
| Text and code | `resource` `{ uri: "attachment:///<name>", mimeType, text }`: UTF-8 with replacement characters, the first 1 MiB, and a truncation note. |
| `.docx`, `.xlsx`, `.pptx` | The text extracted as in the Claude Code adapter (64 MiB uncompressed limit, 8 Mi characters), sent as the same `resource` with `text/plain`. A failed extraction refuses the instruction with `sdk_error`. |
| PDF | A `resource_link` to a file the wrapper writes when the turn starts (see [PDF files](#pdf-files)). |

`<name>` is the filename with path separators and control characters
replaced.

### Size limit

Under ADR-0025 F10, an instruction whose blocks serialize (`JSON.stringify`)
to more than 33,488,896 bytes (32 MiB less 64 KiB) is refused with
`instruction_rejected` `total_request_over`, and Grok keeps running. Grok
repeats a prompt's `text` blocks in `_x.ai/queue/changed` with the same
escaping plus 217 or 218 bytes, the ACP SDK closes the connection on an
incoming message over 32 MiB, and Grok exits on an incoming message over
64 MiB. A PDF counts as its link. The server holds an instruction's text to
65,536 bytes, so a text-only instruction does not reach the limit.

### Staging and interrupt

An instruction's uploads leave the pending set when the instruction arrives,
before it waits behind earlier input. Only uploads closed with `attach_close`
are taken: an instruction that names one not yet closed gets
`instruction_rejected` `timeout`, takes none of its uploads, and the upload
stays pending for a later instruction. ADR-0025 F11 then holds wherever it
waits: an interrupt sends `attach_rejected` `interrupted` for every pending
upload and for each upload of an instruction whose turn has not started, and
`instruction_rejected` `interrupted` for that instruction, which never runs. A
queued text-only turn still runs. A turn that has started keeps its uploads,
which Grok already has, and ends with an interrupted result. Shutdown drops
the same set.

### Small images

Grok drops an image with a side under 8 pixels or with fewer than 512 pixels,
sends an `image_dropped` update on `_x.ai/session_notification`, and adds a
notice to the prompt. The adapter logs each note of an update for the current
session as a system line `Grok: <note>`.

### PDF files

When a turn with PDFs starts, the wrapper creates
`<OS temp>/kaoiro-grok-attach-<SHA-256 of agent_id>-XXXXXX` (`0700`), writes
each PDF there as `<index>-<uuid>.pdf` (`0600`) without yielding to the event
loop, and sends the prompt. The directory is removed when the turn ends
(success, failure or interrupt) and at once on shutdown; a start removes what
an earlier run of the same agent left. Grok reads the file with `read_file`,
with no permission request under `off`, `workspace` or `read-only`. A `blob`
resource is not used: Grok writes its bytes `0664` under a per-process
directory that its descendants share through `TMPDIR`, and keeps them after
it exits.

### Grok's own copies

Grok keeps each sent image in the session's `assets` directory (`0700`, files
`0664`) and writes the image's base64 into the session's `updates.jsonl` as
one line. The [dashboard history replay](#dashboard-history-on-resume) reads
the last 8 MiB of that file and skips a line over 1 MiB, so large images
shorten the replayed history; attachment chunks of a user message are skipped
without being counted as invalid. `.xlsx`, `.pptx`, WebP and GIF delivery was
not measured against the live model.

### Other content blocks

These notes record how Grok Build 1.0.52 treats the ACP prompt content
blocks. See the [content-block measurements][attachment-evidence] for the
cases, the stated limits and what was not measured.

`initialize` returns `promptCapabilities` `image: false`, `audio: false` and
`embeddedContext: true`.

- `image`: accepted although `image: false`. PNG, JPEG and WebP reach the
  model request as an image of their own type, and GIF as PNG. An image under
  the thresholds
  above, or bytes Grok cannot decode, is dropped before the model call: the
  RPC still succeeds.
- `resource` with `text`: the supplied `text` is inlined as attached file
  contents, also when the URI names no existing file.
- `resource` with `blob`: not inlined. Grok writes the bytes under a
  per-process directory in the temp directory and adds a binary-file tag with
  the path, MIME type and size to the prompt. For a PDF, the measured route to
  the model was a `read_file` call on that path. In the measured run the files
  were still present after `grok` received `SIGTERM`.
- `resource_link`: adds `@<path>` and a referenced-resources reminder, and
  inlines the content only for an existing text file on disk. Existing images
  and PDFs, and missing paths, get the reminder alone.
- `audio`: rejected before any model request, with JSON-RPC error `-32602`
  (unsupported content block in prompt).

[attachment-evidence]:
  ../../evidence/grok/2026-11-15-attachment-content-blocks.md
[attachment-routes]:
  ../../evidence/grok/2026-11-15-attachment-delivery-routes.md

## Cold resume and session discovery

The runner discovers sessions with a short-lived
`grok --no-auto-update agent --no-leader stdio` in its own process group: it
sends `initialize`, pages `session/list {cwd}` and kills the group. A probe
has a 10 s deadline and reads at most 20 pages. Its teardown is bounded and
covers the whole group, even when Grok itself exited first: SIGTERM, then
SIGKILL after 1 s to whatever is left, then up to 1 s more; a group still
present after that does not keep the probe from settling. Any failure, a
malformed response included, gives an empty list and a failed existence check
(`session_not_found`); a partial list is never returned. Every supervisor
caller that starts a probe owns its abort: a pending resume spawn, a pending
`switch_session` check, the latest session enumeration and `stopAll`. A stop,
a newer request or shutdown aborts the probe and kills its process group. Grok
writes a new session to disk a moment after `session/new`, so a session
created a moment ago may not be listed yet.

The wrapper's first lane attaches with `session/resume` (session id, launch
cwd, the fresh MCP server) instead of `session/new`. Resume replays no
history. Grok answers `-32603` for an unknown id and for a session bound to
another cwd; the start then fails with `grok could not resume the session`.
With neither a sign-in nor an accepted key, a new and a resumed session both get
`-32000` with `Authentication required`, and the start fails with
`Grok could not start: it needs a sign-in or a valid API key.`
Without `sessionCapabilities.resume` the start fails too. Persona rules are not
sent again: the rules given at creation stay with the session. A later
permission switch still uses `session/load`. Every status carries `ext.cwd`.

The runner's same-session lock (F4) covers the agents it manages. Grok itself
lets a second process resume a session another process holds, so a Grok TUI or
another host on the same session is outside that lock.

## Dashboard history on resume

`session/resume` replays nothing, so a resumed agent's dashboard history is
rebuilt from Grok's own conversation log. When the server asks for a replay
(the join verdict, on startup and on every later reconnect) or, for a server
that sends no verdict, once at startup of a resumed session, the wrapper reads
the session's `updates.jsonl` and sends the newest 200 entries between the
history reset and the replay completion. A session with no readable file, and
a fresh session, still get the reset and the completion with no entries.

Where the file is. The session directory is
`<GROK_HOME or ~/.grok>/sessions/<group>/<session id>/`. The group is the cwd
in RFC 3986 percent-encoding: `encodeURIComponent` leaves `! ' ( ) *` alone and
Grok escapes them as `%21 %27 %28 %29 %2A`. When the encoded name would exceed
255 bytes, Grok names the group `<hex>-<hex>` and writes the cwd, with no
newline, to a `.cwd` file in it; the wrapper then finds the group whose `.cwd`
equals the cwd exactly. A session id other than letters, digits and hyphens
(at most 128) finds nothing.

What is read. The last 8 MiB of the file, starting at the first line boundary
inside that window, and each line up to 1 MiB; a longer line is skipped. A
line counts only when it is a JSON object with a string `method`, an object
`params` and a `timestamp` that is an integer number of epoch seconds
(`1e9 <= t < 1e11`). Seconds become an ISO time; a string, a float or a
millisecond-sized value skips the line and the reader never falls back to the
current time. Only `session/update` with a string `sessionUpdate` is mapped.

| Record | Entry |
|---|---|
| `user_message_chunk` (text) | `user`, built with `clipText`; chunks with the same `_meta.promptIndex` are joined. A formatted inter-agent turn is dropped, because the structured inter-agent envelope shows it |
| `agent_message_chunk` (text) | `assistant`, consecutive chunks joined |
| `tool_call` | `tool_use` with `tool_use_id` (the `toolCallId`), `tool_name` (the `title`, as the live path names it) and `input` (`rawInput`, `{}` when absent; an oversized input is dropped as live) |
| `tool_call_update` with `status` `completed` or `failed` | `tool_result` with the same id; its text content items joined with a newline, and the tool name taken from the `tool_use` |
| every other `session/update` variant, `_x.ai/session/update` and any other method | skipped |

A join ends only at a recognized record of another kind, never at a skipped
line, and takes the time of its first chunk. A join stops taking text once it
holds more than 16 KiB and is then clipped, so a huge reply costs bounded
memory. Each line is handled on its own: a line that fails is skipped and
counted by reason (`invalid_json`, `invalid_shape`, `bad_timestamp`,
`oversize_line`, `invalid_chunk`, `invalid_tool`) and never fails the file. The
counts go to stderr in one line with no content. A tool call whose result is
empty still gets an empty `tool_result`.

The live log path publishes a `tool_use` without its id or input and no
`tool_result`, so the replayed history shows more than the live log did. See
the [dated evidence](../../evidence/grok/2026-10-15-history-replay.md).

## Refused turns

A failed turn ends with `error_code: grok_turn_failed`. When the provider refused
the request, `error_summary` also names the HTTP status and says what to check.
Grok 2.0.21 gives 401, 402 and 403 as `http_status` in the data of its error
`-32603`, and 429 as the error `-32003`. The summary takes only the number,
because Grok repeats the provider's text, which can hold the key. Any other
failure has no summary. Measure these answers again when the pin of Grok changes.

## Launch catalog

The runner reads the launch catalog with the same short-lived Grok as session
discovery, sending `initialize` only, which creates no session. The probe
starts once the runner's server link and shutdown path exist. Until it
answers, the catalog is the last good reading, else the `default` entry
alone, so for a few seconds after the runner starts the launch dialog offers
`default` only. A success re-broadcasts the register. A Claude catalog refresh
preserves the Grok catalog. Shutdown aborts the probe before stopping agents.

The catalog is `default` followed by one entry per usable model in
`_meta.modelState.availableModels`, in Grok's order, with its effort levels
and default effort. Grok's own `default` entry (Auto) adds none: to kaoiro
`default` means "no request", and Grok then starts on its own choice. An
entry is left out alone, and counted in the log, when

- its `modelId` is missing, empty, a repeat, over 256 bytes in UTF-8, or
  holds a control character;
- its name is over 256 bytes in UTF-8. The server refuses a whole register
  with a longer id or name.

A model without a name shows its id. A malformed description or effort level
is ignored, as in the running agent, and `currentModelId` is not read. The
descriptions are not published: the launch dialog shows none, and they would
bring the register closer to the size at which the runner drops its delivery
settings. The reading fails when there is no list or nothing in it is usable.
Any failure (spawn, the 10 s deadline, a JSON-RPC error, an unusable reading)
keeps the last good catalog, else `default`, and is logged.

Limit: when Grok cannot fetch its model list and has no fresh cache, it
answers with a built-in list, and nothing in the answer marks it. The runner
shows that list as Grok reports it, as the running agent does.

Quota: the committed tests pin what the probes send.
`runner/test/grok-catalog.test.ts` checks that the catalog probe sends
`initialize` and nothing else, and that the session-list probes send
`initialize` and `session/list` only. That these requests attempt no model
request is a dated measurement of Grok 1.0.52, not a committed test (see the
[catalog evidence](../../evidence/grok/2026-10-15-catalog-and-quota.md)).
Grok ran in a network namespace with loopback only, next to a recorder, and a
prompt first showed its model requests (`POST /v1/responses`) there. For the
catalog and list probes, the recorder then saw only the GETs `/`,
`/v1/models`, `/v1/settings`, `/v1/feedback/config`, `/v1/bundle/archive`
and `/v1/subagents/bundle`; the evidence page lists what it could not see.
The measurement says nothing about billed quota or other Grok versions, and
it has to be repeated when Grok is upgraded.

## Start selection and restore hold

The launch pick, or the model and effort pair the runner relays with a resume
(its 5-case source rule), is the start selection. A model of `default` counts
as no request, with one exception: with the source `config` it asks for Grok's
Auto, which has this id. The wrapper stores that pair only after an operator
picked Auto in the running agent. (The runner relays an old snapshot's value
without a source as `config`, so a `default` stored that way is read as Auto
too.) The start selection is pending from the first status: `ext.pending_model`
and `ext.pending_effort` show it, and the server stores no snapshot while they
do. After the session starts, a value Grok already holds needs no request and
takes its requested source; a differing one goes through the switch path below
before the first prompt and keeps its relayed source (`launch`, `env` or
`config`). Model and effort keep separate sources: an operator switch stamps
`config` on the axis it changes only.

A start axis that cannot be applied is held: the model is not in the catalog,
Grok rejects the request, the session offers no usable `configOptions`, or the
effort was not sent because the model request failed or the model has no effort
levels. `switch_error` is still published once. While an axis is held,
`ext.effective` keeps the requested value and source, so every status persists
it and the next spawn request (resume, restart) retries it. The top-level
fields and whoami show what Grok runs: the model as `displayed_model` with
`model_source: "fallback"` (`default` when Grok offers no selection), the
effort with `effort_source: "default"`. A successful switch of that axis, or a
load that finds the requested value, releases the hold. A crash restart relays
the original start pair from the runner's last spawn, as for every engine.

The dashboard shows both holds without changing selection or switching
([issue #649](https://github.com/sakuraiyuta/kaoiro/issues/649)). A
`fallback` model gets an engine-neutral hint: the model differs from the
setting, which is kept and retried on the next start. A held effort keeps the
requested effort on the effort row (it reads `effective.effort`) and adds a
hint naming the effort Grok runs, the top-level `effort`.

Limits: the agent card's meta line still shows the requested effort. Picking
the kept effort from the effort menu does nothing, because it equals
`effective.effort`; pick another level first or restart to retry it. When
Grok offers no selection, the running effort is unknown (the top-level
`effort` and whoami omit it), so no effort hint appears.

## Permission projection

Approval decisions are made by grok from the Claude settings it loads;
kaoiro receives the requests grok sends. The launch-fixed approval axis is
projected as `on-request`, as with Claude Code auto mode. This is a declared
projection, not a promise that every call asks the operator. What Grok ran
without asking in the standalone trial's measurements is in the
[Grok page of the trial guide](../../operations/trial-engines/grok.md#observations).

On Linux, read-only maps to `read-only` and always has effective network
access false, regardless of the raw toggle. Workspace-write with network on
maps to `workspace`; network off is unsupported. Danger-full-access maps to
`off` with effective network true, regardless of the raw toggle. Restrictive
profiles report enforcement `os`; `off` omits the observation's enforcement.
Only `off` is accepted off Linux, where permission switching is unavailable.
The standalone trial always runs `off`
([Grok's one setting](../deployment/standalone-trial.md#groks-one-setting)).

Grok's profiles grant temporary directories and Grok state storage writes;
read-only launch rejects a cwd under `/tmp`, `/var/tmp` or the Grok home,
including aliases. The sandbox axis does not promise every system directory
is immutable. See the [dated evidence](../../evidence/grok/2026-10-14-premises.md).

`ext.permission_policy` carries only spawn observations and the selected
profile. A successful inspect carries source names, managed-settings state,
loaded/skipped rule counts and Grok's Claude hooks compatibility cell. Failed,
timed-out or unfamiliar inspect output carries `inspect: unavailable` without
inventing empty sources, zero rules or disabled hooks. This metadata is
operator-only and does not participate in permission decisions.

The wrapper passes `GROK_CLAUDE_*_ENABLED` to Grok unchanged, and does not
change HOME or Grok's configuration files. Grok decides what they do. For
hooks, Grok 1.0.52 uses the variable if it recognizes the value, then `hooks`
under `[compat.claude]` in `config.toml`. Hooks are on when neither is set
([measurements](https://github.com/sakuraiyuta/kaoiro/issues/1705#issuecomment-7802462312)).
Individual hook verification belongs to the settings repository.

> **Warning:** Grok also runs the Claude Code hooks that it imports through
> this compatibility feature. A `PreToolUse` hook can block a tool, including a
> kaoiro tool, and a `Stop` hook can keep a turn from finishing.

To turn the imported hooks off:

1. If `GROK_CLAUDE_HOOKS_ENABLED` is set in the runner's environment, set it to
   `false`, or remove it and continue with step 2. While the variable turns the
   hooks on (`true` or `1`), `hooks = false` in `config.toml` has no effect.
2. If it is not set, put `hooks = false` under `[compat.claude]` in Grok's
   `config.toml`.
3. The setting applies when Grok starts again. After a change to the runner's
   environment, restart the runner as described in
   [Applying host configuration](../configuration/runner.md#applying-host-configuration).

This also turns off guards that you implemented as such hooks. When the
inspection at launch succeeds, the agent's permission details show whether the
hooks are on and where the value comes from.

### Requests for kaoiro's own tools

The wrapper answers Grok's permission request for a kaoiro tool itself, with
the option of kind `allow_once`, when all of these hold
([ADR-0087](../../adr/0087-grok-own-tool-requests.md)):

- The `--version` line is exactly
  `grok 2.0.21 (87734434fd21, public 1.0.112) [unified]`, and the running
  process reported `agentVersion` `2.0.21` in `initialize`.
- Grok listed the wrapper's tools for this session, and the request belongs to
  the operator's turn in flight, which was not interrupted. Grok has not
  withdrawn the request.
- `_meta["x.ai/requestingSessionId"]` is this session's id. A subagent's
  request carries another id.
- `rawInput` has exactly the keys `variant`, `tool_name` and `tool_input`, with
  `MCPTool`, `kaoiro__` plus the exact name of a tool the wrapper registered,
  and an object.
- The request offers an option of kind `allow_once`.

Any other request in the operator's turn goes to the operator, and
[one outside it](#turns-grok-starts-on-its-own) is still refused.
`request_session_reset` shows its own dialog after this answer.
After this answer, `close_conversation` first checks whether the conversation
is known to be active; otherwise it asks through the shared broker. A message
to another agent is therefore sent without a
confirmation, and the dashboard shows it afterwards. kaoiro keeps no record of
these answers.

The request does not name the server, so recognizing the tool rests on
measurements and Grok's bundled guide for this build
([limits](../../adr/0087-grok-own-tool-requests.md#evidence-for-2021)). With
any other build the operator is asked as before.

## Permission switching

This section describes a regular Linux host. In the standalone trial the
adapter requests no permission sync, as off Linux, and offers no switch.

After the server accepts permission-sync negotiation, the Linux adapter
advertises sandbox and network axes bounded by its initial **raw** launch
pair. Approval remains `on-request`, and permission-mode switching rejects.
The raw ceiling is not widened by normalization: an `off` launch with the
network toggle false cannot switch to workspace-write with the toggle true.
The server keeps that toggle, so a restore, resume, switch or reset has the same
network ceiling. It also keeps the launch sandbox until a report replaces it.
Off Linux, a restored `off` launch with the toggle false can show the network
as changed across the resume.

`latest` is the newest operator control; `next` is the server-authorized
selection for the next execution. A turn captures `next` before any restart,
and publishes `applying` only immediately before sending its prompt. A newer
selection cannot relabel a captured execution. The result's native `promptId`
is the `permission_applied.turn_id`; a missing id yields `unknown` and blocks
later dispatch when that submission is still `next`.

When the profile changes, a serialized lane retires the current generation,
closes its ACP connection and HTTP ToolHost, and awaits its owned process
group's exit. It inspects the new policy, starts a loading generation, calls
`initialize` and `session/load` with the same session id and a fresh MCP URL
and bearer token, and waits for authenticated `tools/list`. The new generation
becomes current only after a synchronous failure/abort check. Load replay and
retired-generation callbacks cannot affect turns or permission observations.
Close aborts the lane and waits for every generation it created.

Grok sends the `session_start` hook execution after the `session/new` or
`session/load` response, often while the generation is loading
([evidence](../../evidence/grok/2026-10-15-session-start-hook.md)). A loading
generation's wire metadata is therefore held, up to 256 records, and
published in order when the generation is promoted. The load replay is not
held: `session/update` and Grok's `_x.ai/session/update`, which replays past
hook executions. Records beyond the bound are reported as one
`loading_lines_dropped` count. A generation that is never promoted is retired
with its held metadata dropped, so nothing it saw is attributed to the
session.

A pre-prompt lane failure leaves the head turn queued and unsent. If its
selection is still `next`, the adapter stops until a valid server relay or
sync supplies `next`; it never guesses a fallback or originates `rolled_back_to`.
It may echo that field as part of a server control adopted through sync.
A persisted unsupported pair is rejected before stopping the resident child,
with `unsupported_permission_pair`. Dispatch waits for an authoritative next
selection while the existing child remains alive.
A refused relay changes `latest` without replacing the previous `next`.
`ext.permission_gate` makes the stop visible. Blocked queued input expires
after 30 seconds with `permission_gate_blocked` and is not resent. A missing
observation requires a newer revision; rejoining with the same revision does
not lift that block.

An unavailable observation emits `permission_failed`, including at launch
revision 0. Other revision-0 failure reasons retain their audit suppression;
this baseline reporting rule is specific to Grok. When an observation creates
an `observation_unavailable` gate, the adapter emits one system log explaining
that later turns are held until permission is selected again. Instructions
subsequently rejected with `permission_gate_blocked` must be resent, as must
the failed turn if needed. Closing the adapter and reconstructing a gate from
sync/rejoin do not emit that notice. These notifications neither clear the
gate nor establish an applied permission or rollback.

Every Linux control, including an `off` baseline, has fixed constraints
`{approval: "on-request", enforcement: "os"}`. These constraints describe the
adapter, not an observed execution's badge. Off Linux, the adapter requests
no permission sync and retains its legacy permission/effective display.
Before the first observation, the running generation's profile supplies the
same permission/effective projection as at launch, including after sync
negotiation. This projection does not mark the control applied or create an
observation. After an observation is lost, it does not replace the unknown
execution with a launch projection.

The restart deadline is 30 seconds; authenticated MCP readiness also retains
its 15-second limit. Grok's stored session summary still names the creation
profile after load. The wrapper reports the current generation's profile
instead. Session rules are retained by load and are not resent.

## Model and effort switching

The catalog and the selection are read from Grok, once per generation.
`initialize` `_meta.modelState.availableModels` gives each model's id, name,
description, reasoning-effort levels with the default one, and context window
(the window stays private). `session/new` and `session/load` `configOptions`
give the current `model` and `reasoning_effort`. `ext.models`, `ext.model` and
`ext.effort` mirror them. Each axis carries its own source: `default` until a
start selection or an operator switch sets it (see
[Start selection and restore hold](#start-selection-and-restore-hold)).
`ext.effective` carries the model and effort with their sources, next to the
permission pair when it is known; the server persists it as the resume
snapshot.

`supports_model_switch` and `supports_context_usage` are `true` only when the
model is a `select` option, the effort is one too or is absent, and every
listed model has a catalog entry. Otherwise the capabilities stay `false`, the
catalog stays the account default and `setModel` and `setEffort` reject.
`supports_effort_switch` also needs the current model to have an effort.

Grok 2.0.21 leaves `reasoning_effort` out of `configOptions`, and out of
`model_changed`, while the current model has no effort levels. The wrapper
reads the absence that way: `ext.effort`, its source and the stored effort are
left out, no effort is sent, and an effort the operator picked before such a
model is dropped without an error. After a switch back, the effort Grok
returns stands. This rests on the shape of the supported version: if a later
Grok renamed the option, kaoiro would silently lose the shown and restored
effort. Check it again when Grok is raised.

`setModel` and `setEffort` never talk to Grok. They check the value against
the catalog (an effort against the levels of the pending model, else of the
current one), record it, stamp `ext.pending_model` or `ext.pending_effort`
and wake the drain loop. A value outside the catalog sends nothing and
publishes `switch_error` with `reason: "control_rejected"`.

Grok applies a switch made during a turn to that turn's later model calls, so
the host sends `session/set_config_option` only at a boundary: right before
the next `session/prompt`, and whenever the queue is empty (a switch asked
while idle, the end of a turn with no successor). The drain loop is the only
sender and runs one request at a time. A request that gets no answer within
15 seconds fails the host, like an unexpected ACP closure.

The target values are decided when the pending values are applied. The target
model is the pending model or the current one. The target effort is the
pending effort, else the effort before the switch, or the one Grok returned
when there was none, if the model Grok then holds lists it, else that model's
default effort. Grok keeps a stale effort on a model switch,
so the host sends the model request and then the effort request. When it
substituted the default, it stamps `effort_reset: true` once and the effort
takes source `config`, whether or not Grok already held that default and no
effort request was needed. Each response's `configOptions` is adopted as the
truth; an axis the request did not set that comes back changed takes source
`default`, and the change is logged to stderr.

A request Grok rejects (JSON-RPC `-32602`) changes nothing it did not apply:

- The model request fails: nothing is applied, a pending effort is dropped,
  and `switch_error` is `{ kind: "model", requested, reason:
  "control_rejected", rolled_back_to: <current model> }`.
- The model request succeeds and the effort request fails: the model stays
  switched, because Grok applied it. `ext.effort` reports what Grok still
  holds, which can be outside the new model's `effort_levels`.
  `switch_error` is `{ kind: "effort", requested, reason, rolled_back_to:
  <the held effort> }` with `reason: "effort_reset_failed"` when the default
  was being substituted and `"control_rejected"` otherwise, and no
  `effort_reset` is stamped. A later `setEffort` repairs it.

A pending value is not queued again after a failure. `switch_error` and
`effort_reset` are published once each.

The selection lives in the Grok session, not in the process. A permission
switch loads the same session into a new process; the new generation adopts
the `configOptions` of its load response at promotion and nothing is sent
again. `model_changed` and `config_option_update` only confirm: a value that
disagrees with the last returned one is logged to stderr and the returned
value stays.

## Context usage

`ext.context` is `{ used_tokens, max_tokens, used_percentage }` where
`used_tokens` is the prompt size of the last model call of the last finished
turn (`input_tokens + cache_read_input_tokens + cache_creation_input_tokens`
of its last `_x.ai/session_notification` `response_completed`), `max_tokens`
is the `totalContextTokens` of the model the turn ran on and the percentage is
`100 * used / max`. This is the headline of Grok's own `/context`; the turn's
summed usage is not the context size. It is published with the next
`state_change` and rides every later one.

A cancelled turn that made a call publishes the same way. A turn that made no
call (a slash command, a rejected permission before the first call) keeps the
last reading. A model change withdraws the reading until a turn has finished
on the new model, and an effort change keeps it. The reading is also
withdrawn, with a stderr line, when the prompt result's `_meta.modelId`
differs from the selected model.

A turn Grok starts on its own publishes its reading when its
`turn_completed` arrives; a reading is counted only for the prompt that was
running when it was taken (see
[Turns Grok starts on its own](#turns-grok-starts-on-its-own)).

Limit: the TUI's `/context-window` can change the window of a session's model
and ACP does not expose it, so such a session shows the default window.

## Account rate limits

On Grok Build 1.0.52 with ACP SDK 1.8.0, the wrapper reads the measured
`_x.ai/billing` extension with empty parameters on the current generation's
ACP connection. The wire method carries ACP's underscore prefix; the request
uses that name literally. The exact upstream layer that removes the prefix is
not part of this adapter's contract.

The wrapper publishes only the allowlisted weekly window on both
`state_change.ext` and `whoami`:

```json
{
  "rate_limits": {
    "seven_day": {
      "utilization": 0.125,
      "resets_at": 4102358400
    }
  }
}
```

`utilization` is the finite `creditUsagePercent` divided by 100;
`resets_at` is the current weekly period's RFC 3339 end converted to integer
epoch seconds. No status or `five_hour` window is inferred. Other Grok
products can consume the same weekly pool. A value of `1.0` means the included
allowance is used; extra or on-demand credits may still allow execution, so
the omitted `status` remains unknown.

Each wrapper launch, including a reset or resume, attempts one account read
after session setup and before the first `waiting_input`. The read uses no
model turn. It can add up to 20 seconds after the separate 30-second session
setup deadline and can delay the first opportunity to send an instruction.
Permission synchronization and history replay can publish earlier states.
The first `waiting_input` carries the weekly window if available. A failed
or timed-out read lets startup continue without it.

The launch prompt runs before input queued during startup. Its first turn
can read the same window through `whoami` if the generation is unchanged.
Every successful, failed or cancelled turn
requests a refresh without delaying turn dispatch. A permission replacement
retires the old reading while a turn is queued; that turn's finalization
supplies the replacement generation's first refresh. There is no idle polling.
The wrapper coalesces
concurrent triggers, allows one outstanding RPC per generation,
waits at most 20 seconds, waits at least 60 seconds between successful
readings, and retries a settled transient failure no sooner than five
minutes. These are local load limits, not Grok quotas.

Only a validated weekly response is projected. Malformed or unsupported
successful responses clear the cached window. `-32601` disables reads for
that generation. Transport and authentication failures keep the last valid
window, even after its reset time; after an authentication failure that
retained window may be stale and is replaced by the next successful reading.
Generation replacement clears it. The wrapper preserves expired windows and
does not synthesize zero utilization; consumers must stop trusting the value
after `resets_at`. Diagnostics are static, emitted at most once per outcome
and generation, and never contain billing fields or error bodies.

The field semantics were measured against Grok Build 1.0.52 and ACP SDK
1.8.0. Recheck the native response and percentage meaning when either version
is upgraded; range checks alone cannot detect a change in vendor units.
See the [dated rate-limit evidence](../../evidence/grok/2026-10-15-rate-limits.md).

## Inter-agent messages

The wrapper batches inbound peer messages per sender, with the caps the
other coalescing wrappers use: 10 messages for a peer, 64 for `server`, and
16 KiB for both
([Send and wait](../inter-agent/send-and-wait.md#coalescing-pending-messages-issue-211-phase-3)).
Each sender has at most one dispatched batch. A batch never mixes senders.

- **Order.** Each message takes its place on the instruction chain when it
  arrives, as one prompt per message did before batching. Operator
  instructions, work and reset notices, and other senders' messages
  therefore keep their order around it, and each place still waits for the
  turn before it to end. Consecutive messages of one sender share one place,
  as long as nothing else was queued after it. When that place is reached,
  its messages become one or more batches within the caps.
- **Classification.** It runs in arrival order, apart from the instruction
  chain, so it does not wait for the running turn. A reply that a waiting
  `send_to_agent` call expects therefore reaches it during an operator turn.
- **Input boundary.** When Grok takes a batch for its prompt, the wrapper
  reclassifies its items. It removes terminal ones and acknowledges them,
  and it resolves conversations left with no item at once.
- **Acknowledgement.** Items are acknowledged when their turn starts, not
  when they are dispatched. A reply that a wait took but could not hand over
  [takes a new place](../inter-agent/send-and-wait.md#synchronous-reply-wait-send_to_agentwait_for_response)
  at the end of the chain.
- **Failure.** A failed turn sends one `api_error` notice per peer
  conversation it holds, and none for `server` notices.
- **Close.** The other three coalescing wrappers retire inputs that were never
  dispatched, and flush before closing the link. Grok does neither. Batches
  still queued are handed to the closed host, which rejects them. Each
  rejected batch is resolved locally. While the link is still usable, a
  best-effort `api_error` goes to each peer conversation that batch holds.
  Whether that notice arrives is unknown. So is what happens to batches
  still queued when the link closes or the process ends. Close parity is
  tracked under [issue #628](https://github.com/sakuraiyuta/kaoiro/issues/628).
- `unread_count` is not reported. It travels only in the reply-basis
  advisory, which Grok does not enable (also
  [issue #628](https://github.com/sakuraiyuta/kaoiro/issues/628)).

## Upstream gaps and limits

- Claude permission import has no compat switch. Command-text deny matching
  does not cover paths or commands constructed at runtime.
- Generic ACP clients cannot declare permission-prompt capability. Grok's
  classifier can return a denial without asking the client. Escalation
  thresholds seen in older source are not verified against this CLI version.
- `session/set_mode` returned success for an unknown mode in the measured CLI;
  it cannot verify a permission-mode change and is never sent by the adapter.
- Rules supplied on session/load did not replace the original session rules.
- `/context` in the Grok TUI floors its percentage to two decimals, and in a
  session whose only model call is its first one it shows a far smaller
  number than that call's prompt. From the second model call of a session it
  matches the last call's prompt size. `ext.context` always follows the
  prompt size the model received. See the
  [dated evidence](../../evidence/grok/2026-10-15-unit4-premises.md).

These are reference notes; no upstream report is part of this work.

## Turns Grok starts on its own

Grok starts prompts without input from kaoiro, for example
`task-completed-<taskId>` when a background task ends, `notifications-<id>`,
and `interject-fallback-<id>`. Input sent meanwhile waits in Grok's queue.
The wrapper owns a prompt only by its id:

- Every `session/prompt` carries `_meta.promptId: "kaoiro-<uuid>"`, and Grok
  uses that id for the prompt's queue entry, updates, `turn_completed` and
  response. Only the id of the turn in flight is own; every other prompt is
  foreign. If a response carries another id, the wrapper writes one stderr
  line and keeps the turn's updates unattributed.
- A `session/update` belongs to its `_meta.promptId`; one without it belongs
  to the prompt `_x.ai/queue/changed` last reported as running, else to none.
- A permission request carries no prompt id. It is the operator's only when
  a `tool_call` update with the same `toolCallId` and an own
  `_meta.promptId` arrived first. A call recorded under two prompts stays
  ownerless, and a refused call is never allowed later.

A foreign prompt that `_x.ai/queue/changed` reports as running is shown as
logs: a `system` line `Grok started a turn on its own (<reason>)`, its
assistant text and tool calls, and `Grok's own turn ended`. It never enters a
kaoiro turn's result, events or state, and starts or ends no kaoiro turn. Its
permission requests, and any request whose call has no own `tool_call`, are
answered `cancelled` without a `permission_request` envelope and logged as a
`system` line. A tool that needs no permission can still run in such a turn.

A question that such a turn or a background subagent asks through kaoiro is shown
and can be answered. It closes with its call, and at the latest when the next
kaoiro turn ends, which includes an input that was dropped or refused unstarted.

An operator turn queued behind a foreign one stays active; the foreign
updates keep its inactivity timer alive. `session/cancel` stops only the
running prompt, so an interrupt while the own prompt waits cancels the
foreign turn and cancels again when `_x.ai/queue/changed` reports the own
prompt as running; the abort timer starts with that second cancel. With no
operator turn active, an interrupt cancels a running foreign turn and starts
no timer.

What is not guaranteed: that a self-started turn calls no tool, and that it
asks for no permission; both depend on the model and on the prompt that
started the background work. Measured on Grok Build 1.0.52; see the
[dated evidence](../../evidence/grok/2026-11-15-self-started-turns.md) and
[issue #1128](https://github.com/sakuraiyuta/kaoiro/issues/1128).

## Cancellation and background tasks

On Grok Build 1.0.52, `session/cancel` ends the turn with `cancelled` and
returns the wrapper to `waiting_input`. A foreground shell tool with actual
`block_until_ms: 120000` disappeared after cancel in all six controlled
trials, with and without `--no-leader`. Native acceptance verifies the actual
arguments and asserts foreground-child termination.

A tool moved to the background (`_x.ai/task_backgrounded`) survives
`session/cancel`. Close and wrapper SIGTERM remove active tool children.
When the own prompt waits behind a turn Grok started on its own, an
interrupt follows
[Turns Grok starts on its own](#turns-grok-starts-on-its-own).

An operator interrupt also asks Grok to stop the background tasks of the
interrupted turn ([issue #594](https://github.com/sakuraiyuta/kaoiro/issues/594)):

- Trigger: the operator interrupted the turn, and its prompt returned
  `cancelled` (not `PermissionRejected`). A cancel the operator did not ask
  for, a normal end and a session reset kill nothing.
- Ownership: `_x.ai/task_backgrounded` carries no prompt id. A task counts
  only if its `tool_call_id` is recorded, by the `tool_call` update's
  `_meta.promptId`, for the interrupted prompt. The check runs when the kill
  is sent, so a call whose prompt is unknown or claimed by two prompts is left
  alone. A conflict that arrives after the kill was sent cannot recall it.
  Tasks moved to the background after the prompt returned are not killed.
- The wrapper sends `_x.ai/task/kill {sessionId, taskId}` per task while it
  ends the turn and does not wait for the answers, so the result can arrive a
  few milliseconds before the tasks are gone. Grok answers
  `{ result: { taskId, outcome: "killed" } }` inside the JSON-RPC result. Any
  other answer, an error or no answer within 2 s writes one stderr line and
  the system log line `Could not stop a background task of the interrupted
  turn (<reason>)`; the turn's result does not change. Nothing is written
  once the host is closing or the Grok process was replaced.
- The 2 s timer is cleared when the request settles. A closing connection
  makes the ACP SDK reject pending requests (measured with SDK 1.8.0 on an
  explicit close and on Grok's exit), so a pending kill does not keep the
  wrapper alive.

After a kill, Grok starts one `task-completed-*` turn per killed task, within
milliseconds, and the next input waits behind them. Measured: such a turn can
call tools and ask for permission. Guaranteed by the wrapper: it is handled
after the interrupted turn's result, never joins that result or the kill set,
and its permission requests are refused ([Turns Grok starts on its
own](#turns-grok-starts-on-its-own)). Not guaranteed: that it calls no tool,
or that Grok itself refuses its commands. See the [dated
evidence](../../evidence/grok/2026-11-15-background-task-kill.md) and the
[earlier premises](../../evidence/grok/2026-10-14-premises.md).

## Result text

A successful or interrupted turn's `result.text` is all message text of the
turn, clipped by `clipText` to the `MAX_LOG_BYTES` budget (16,384 bytes), as
Claude Code and Codex clip theirs; how a multi-byte character at the cut is
handled is `clipText`'s contract. A failed turn has an empty `result.text`, even when its text already reached
the assistant logs. An operator-denied permission ends the turn without an
error when Grok returns `cancelled` / `PermissionRejected`, unless an interrupt
or shutdown is in progress. Its result carries `ext.grok_permission_rejected`
and preserves the clipped text. An unanswered peer gets the existing
`interrupted` notice; a waiting peer may first receive `reply_pending`.
The result payload has no `truncated` field, so the clip is silent. The
server rejects an envelope over 65,536 bytes without a reply the wrapper reads,
which would lose the whole result envelope. Nothing reads `result.text`; the
reply text reaches the dashboard through the assistant logs.

## Log order

Around a permission request, assistant text, tool rows and refusal lines keep
the order Grok sent them on ACP, both in the operator's turn and, for a call
that already has a `tool_call`, in a self-started one: the running text is cut
where the request arrives. Text that arrives while a request is pending stays
in one row until the next cut: a tool row, a request for an announced call, a
question or the end of the turn. Not promised: waits raised over MCP (questions, session reset
approval), which have no position on ACP; the refusal line of a call without a
`tool_call`, which can be late; and the pending dock and the `state` on rows.

## State publication

The host sends a `state_change` envelope only when it differs from the last
one it sent in anything but `ts`: the state, the `ext` or the header fields
such as `display_name`. Streamed message and thought chunks keep updating the
machine state but no longer repeat the same `thinking` envelope. The first
`waiting_input` at startup is always sent. The server keeps the latest
`state_change` per agent and the transport re-sends the last one after a
rejoin, so the latest state is unchanged; only the repeats are gone.

## Diagnostics and shutdown

ACP diagnostic records contain bounded method, variant and identifier
metadata, never prompt or tool-result content. SDK diagnostics that include
raw messages are filtered. Unknown variants are counted without emitting
their bodies. Lines above the 4 MiB diagnostic-reader limit pass through
without parsing; only their count is recorded. The SDK owns the protocol
message limit. Normal protocol logs/results still carry display content.

Unexpected ACP closure fails the host and closes its owned child, allowing
the runner to recover the peer. Close aborts ToolHost handlers, closes ACP and stdin, sends SIGTERM to the
owned process group and escalates after 3000 ms, below the runner's 5000 ms
reset grace. Process-signal tests run in an isolated namespace.

For permission synchronization deadlines and failed-input recovery, see
[permission state](../protocol/permission-state.md#synchronization-failure-visibility).

## Wrapper-exit recovery

The runner's [launch-owned recovery checkpoint](../protocol/runner-control.md#wrapper-exit-session-recovery)
records native candidates before first-turn completion and distinguishes confirmed
live/explicit attach from candidate fallback. The engine boundary and refusal
exceptions in that contract apply independently of display history replay.
