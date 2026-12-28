---
title: Architecture
description: A three-layer structure of wrapper (TS/engine SDK), server (Elixir/Phoenix), and client (Web), with a host-resident runner, and its data flow.
status: accepted
last_updated: 2026-12-29
related: [plugin-model, protocol, antigravity-adapter, codex-backends]
---
<!-- markdownlint-disable MD033 -->

# Architecture

## Purpose

Defines the three-layer structure, each layer's responsibilities, and the data
flow. See [extensions](extensions.md) for the plugin extension model and
[event types and payloads](../reference/protocol/events.md) for event formats.

## Definition

### Wrapper package structure (added 2026-07-10, [ADR-0032](../adr/0032-codex-adapter.md) F1)

The wrapper is a seven-package pnpm workspace (`core` / `agent-common` /
`claude-code` / `codex` / `antigravity` / `grok` / `muse`; [ADR-0057](../adr/0057-antigravity-adapter.md) added the fifth and [ADR-0067](../adr/0067-grok-resident-acp-host.md) the sixth). This structure implements
[ADR-0017](../adr/0017-wrapper-multientity-packages.md) and was completed in
[phase-13-wrapper-multipackage-restructure](../plans/phase-13-wrapper-multipackage-restructure.md):

- **`wrapper/core` (`@kaoiro/wrapper-core`)** — entity-independent transport,
  envelope framing, persona, config, and CLI framing
- **`wrapper/agent-common` (`@kaoiro/agent-common`)** — shared AI-agent layer:
  state machine, `EngineAdapter` interface, shared Tool description layer,
  permission broker, and instruction translation
- **`wrapper/claude-code` (`@kaoiro/claude-code`)** — concrete Claude Code CLI
  adapter
- **`wrapper/codex` (`@kaoiro/codex`)** — concrete Codex CLI adapter
  (implemented in
  [phase-14-codex-adapter](../plans/phase-14-codex-adapter.md)); see
  [codex-backends](codex-backends.md) for its app-server transport
  (explicit exec configuration is rejected,
  [ADR-0058](../adr/0058-codex-app-server-turn-steer.md))
- **`wrapper/antigravity` (`@kaoiro/antigravity`)** — concrete Antigravity
  (`agy` CLI) adapter, driving `agy acp` over ACP with `agy`'s own mode and
  sandbox and relaying its permission asks
  ([ADR-0057](../adr/0057-antigravity-adapter.md),
  [ADR-0078](../adr/0078-antigravity-over-acp.md),
  [ADR-0080](../adr/0080-antigravity-native-permissions.md)); see
  [antigravity-adapter](antigravity-adapter.md)
- **`wrapper/grok` (`@kaoiro/grok`)** — concrete Grok Build adapter over ACP
  ([ADR-0067](../adr/0067-grok-resident-acp-host.md)); see
  [grok-acp](../reference/engines/grok-acp.md)
- **`wrapper/muse` (`@kaoiro/muse`)** — experimental resident ACP adapter for
  Muse Code; see the [Muse reference](../reference/engines/muse-acp.md).

The runner resolves engine selection through `SpawnMessage.engine` (values:
`claude-code` / `codex` / `antigravity` / `grok` / `muse`, or an external engine ID the
host declares; the runner control message in
[runner-control](../reference/protocol/runner-control.md)). LaunchDialog shows
an engine selector when the host's `capabilities` field lists at least two
engine types, or when the host offers an external engine.

### Three-layer structure

```mermaid
flowchart LR
  subgraph Agents[AI Agents]
    CC1[Claude Code #1]
    CX[Codex #2]
    AGY[Antigravity #3]
  end
  subgraph Host["Host (resident runner)"]
    RUN[runner<br/>spawn / supervision / host registration]
    subgraph Wrappers["Wrapper layer (TS + engine SDK/CLI / local)"]
      W1[Wrapper #1<br/>Adapter+Filters]
      W2[Wrapper #2]
      W3[Wrapper #3]
    end
  end
  subgraph Server[Server layer: Elixir/Phoenix]
    REG[AgentStates<br/>single GenServer<br/>agent_id → latest envelope]
    PS[(PubSub)]
  end
  subgraph Clients["Client layer (external project + bundled dashboard)"]
    UI[Character visualization UI / approval UI]
  end
  CC1 <-->|Agent SDK| W1
  CX  <-->|Adapter| W2
  AGY <-->|ACP + permission relay| W3
  RUN -.->|spawn/stop/restart supervision| W1
  RUN -.->|supervision| W2
  RUN -.->|supervision| W3
  W1 -->|"WebSocket / common events (direct)"| REG
  W2 -- WebSocket --> REG
  W3 -- WebSocket --> REG
  RUN -- WebSocket / host registration and control --> REG
  REG --> PS --> UI
  UI -- instructions / approval --> REG --> W1
```

### Integration approach: hosting engine SDKs

The wrapper hosts each engine's official SDK or CLI and uses one mechanism for
observation, control, and permission routing. Claude Code uses the Claude
Agent SDK (TS: `@anthropic-ai/claude-agent-sdk`); Codex uses the app-server JSON-RPC transport
([ADR-0058](../adr/0058-codex-app-server-turn-steer.md)); Antigravity and Grok
are driven over ACP (`agy acp`, `grok agent stdio`;
[ADR-0078](../adr/0078-antigravity-over-acp.md),
[ADR-0067](../adr/0067-grok-resident-acp-host.md)). All four sit behind the
`EngineAdapter` interface. For why PTY scraping was not chosen and what
alternatives were considered, see
[ADR-0001](../adr/0001-agent-sdk-integration.md); for the Codex decision, see
[ADR-0032](../adr/0032-codex-adapter.md); for the Antigravity decision, see
[ADR-0057](../adr/0057-antigravity-adapter.md).

| Use | SDK implementation |
|---|---|
| State observation | Derive state from typed message sequences ([events](../reference/protocol/events.md)) |
| Instruction injection | Session resume / streaming input |
| Waiting for permission | Route `canUseTool` (Claude) / app-server approval requests (Codex) / ACP `session/request_permission` (Antigravity, with an advisory sandbox, and Grok) to the external UI |

Differences between engines are advertised as `ext.session_capabilities` in an
envelope. The UI determines feature availability from this capability rather
than engine names
([ADR-0034](../adr/0034-session-capabilities-advertisement.md)).

### Responsibilities of each layer

- **runner (TS/Node / host-resident)**: One runs on each host. It is the
  **supervision layer** for the wrapper process lifecycle (spawn / stop /
  restart / monitoring) and session enumeration. It registers the host with
  the server, sends liveness notifications, and starts or stops wrappers in
  response to operator instructions. It does **not** terminate the data path:
  wrappers remain directly connected to the server (dedicated supervisor;
  [ADR-0023](../adr/0023-host-runner-architecture.md)). It supervises 1 wrapper
  = 1 agent = 1 process. Each wrapper-agent process is an independent unit of
  failure recovery and session resume
  ([ADR-0014](../adr/0014-session-resume-and-restore.md)).
- **wrapper (TS / local)**: SDK-based launch and control; translation of SDK
  messages into common envelopes and state **derivation** (adapter);
  translation of instructions and approvals into SDK calls; and
  retention of persona and stable ID.
- **server (Elixir/Phoenix)**: WebSocket aggregation (1 connection = 1 channel
  process); one `AgentStates` GenServer holds the `agent_id → latest envelope`
  map; PubSub delivery; and instruction and approval routing. The wrapper
  **derives** state and the server **retains** it (agent-independent). The
  server is the SoT that aggregates persona-pack ingestion, `/api/personas`
  manifest delivery, and `persona_prompt` push
  ([ADR-0029](../adr/0029-persona-server-sot-and-pack-distribution.md),
  [persona-pack-format](../reference/personas/pack-format.md); the old bundled distribution
  [ADR-0008](../adr/0008-persona-asset-distribution.md) is superseded).
- **client**: Character and expression visualization, multiplexer UI, and
  approval UI. Its implementation is separated into another project. The main
  project includes a simple reference dashboard (Svelte) served by Phoenix
  (static-only delivery can be disabled in configuration; it dogfoods the
  public API, [ADR-0007](../adr/0007-client-separation-reference-dashboard.md)).
  Rendering uses static image variants by persona (animation/3D in the future,
  [ADR-0004](../adr/0004-client-rendering-staged.md)).

### Transport and network

Wrappers run locally, and multiple hosts connect to a central server through
WebSocket (Phoenix Channels). Wrapper token authentication and heartbeats are
required. TLS terminates at nginx but is not enforced: wrappers and runners
accept `ws://` URLs, and plain HTTP is meant only for VPN-restricted
deployments ([deployment](deployment.md)). A disconnected connection has the
`disconnected` state. See
[ADR-0002](../adr/0002-local-wrapper-websocket-topology.md) for the decision
details. Each host's runner also remains connected to the server for host
registration, liveness notifications, and spawn/stop/restart control. This is
a separate path from the data path
([ADR-0023](../adr/0023-host-runner-architecture.md)). See
[runner-control](../reference/protocol/runner-control.md) for the concrete
control-message forms.

The runner and the wrappers build their Phoenix sockets through
`createPhoenixSocket` (`wrapper/core/src/phoenix_socket.ts`), whose transport
delivers one `close` for every connection attempt and bounds the opening
handshake at 10 s. Phoenix schedules reconnects only on `close`, and Node 22's
built-in WebSocket reports a failed handshake with `error` alone, so without
it a host stops reconnecting after a server restart.

#### Reconnecting to the server

A runner or wrapper retries until it joins again, whatever code the socket
closed with. Two things end a link for good: its own `close()`, and a
`phx_close` from the server, which is how a deleted agent or a revoked token
is refused. A close code cannot carry that meaning, because a stopping server
and the proxies in front of it use 1000 (normal closure) too: the server asks
each channel to close its socket with 1012, does not wait for the answer, and
closes the sockets that are left with 1000. A channel that is busy at that
moment, for example with the history replay after a restart, gets 1000
([issue #1877](https://github.com/sakuraiyuta/kaoiro/issues/1877)).
The opt-in OpenCode wrapper is the exception: it ends its process as soon as it
loses the server, whatever the code.

The dashboard also reconnects after any close code. It asks for a new ticket
first, and a 401 answer to that request is what ends the link and shows the
login form ([Cookie / ticket sessions](../reference/security/authentication-authorization.md#cookie--ticket-sessions-adr-0013)).

Retries use Phoenix's schedule: 10, 50, 100, 150, 200, 250, 500, 1000 and
2000 ms, then every 5 s, without jitter. An opened socket resets it.
Known limit: a peer that accepts the socket and closes it at once is
therefore retried without a growing delay, about 26 times a second per link
in a loopback measurement.

A wrapper writes to its log when it loses the server, with the close code; when
it has not joined for 60 s and every 10 minutes after that, with the number of
finished attempts; and when it joins again. The number stops growing if the
link has stopped trying. The runner logs every socket close and error.

### Access control

User authentication between client and server uses OAuth + RBAC
([ADR-0005](../adr/0005-access-control-oauth-stub.md)). The prototype started
with a shared-token + role stub. phase-26 implemented individual OAuth
authentication with Google / GitHub / Nextcloud and a text allowlist
([ADR-0042](../adr/0042-oauth-allowlist-login.md)). The two coexist: token
authentication is enabled only when `KAOIRO_CLIENT_TOKENS` is configured. See
[auth-and-authz](security-boundaries.md) for details.

### Elixir / OTP mapping (server side)

| Concept | OTP/Phoenix implementation |
|---|---|
| Isolation per connection | One channel process per connection (managed by Phoenix) |
| Agent-state retention | One `AgentStates` GenServer (an `agent_id → latest envelope` map; owner pid prevents reconnection races). phase-17 task 17-7 added support for appending `session_boundary` marker envelopes to history, along with a `pending_boundary_patch` stash for lazy Codex ID allocation. |
| session-reset lifecycle | One in-memory `SessionResets` GenServer. `check_and_acquire/5` atomically verifies lock + KaoiroState + dispatch cooldown in one handle_call (the ADR-0036 F6 TOCTOU core); `resolve/6` moves the runner's spawn result from `:spawning → :awaiting_connect`; `confirm_connection/2`, triggered by the fresh wrapper's `WrapperChannel.after_join`, broadcasts `session_reset_completed` and runs `SessionPointers.detach_session/1` (the F2 two-phase rule: completion occurs only after connection confirmation). |
| Persistence across restarts | GenServers backed by DETS: `AgentDirectory` (identity ledger, [ADR-0030](../adr/0030-agent-directory-and-explicit-restore.md)), `SessionPointers` (latest session_id, effective snapshot and the model, effort and permissions picked at launch), `PermissionModes`, `IngressOrder`, `SessionStarts` / `ClearWatermarks`, `TokenDenylist`, and `DeliveryStates` (recipient-local delivery-confirmation watermark, not a delivery queue, issue #237), among others; the canonical list is `KaoiroServer.PersistencePaths`. Their storage paths can be overridden with `KAOIRO_*_PATH`. [ADR-0051](../adr/0051-history-restart-resilience.md) removed `InterAgentHistory` (the IA SoT is a sidecar on the wrapper host; display is rebuilt through per-pane projection + hydration handshake). |
| Restart resilience of display history | Display history remains a volatile projection within `AgentStates`. After a restart, it is rebuilt automatically from the transcript / IA sidecar through a hydration handshake with the wrapper (join-response verdict + server-allocated replay_id). The client discards a stale baseline using the projection epoch in a `history` push, then merges only live envelopes arriving between the join and the first `history` push for each connection generation ([ADR-0051](../adr/0051-history-restart-resilience.md)). |
| Failure isolation and restart | Placed under a Supervisor |
| State fan-out | Phoenix.PubSub |
| Room matters | One `Matters` GenServer serializes changes, replaces a JSON file in the state volume and sends snapshots. History survives room deletion ([ADR-0090](../adr/0090-room-matters.md)). |
| Operator questions | The supervised `OperatorQuestions` owner saves questions and handover decisions in one JSON file ([ADR-0091](../adr/0091-operator-questions.md)). |
| Connected clients | A local duplicate-key Registry holds optional declarations for the lifetime of registered lobby channels ([ADR-0088](../adr/0088-client-declarations.md)). `Rooms` remembers in memory, per room, the display features of the last instructing client ([contract](../reference/inter-agent/rooms.md#what-the-operators-client-draws)). |
| Client real-time delivery | Uses Phoenix Channels only ([ADR-0009](../adr/0009-client-transport.md)); it provides no parallel LiveView, plain WebSocket, or SSE |
| Wrapper connection | Phoenix Channels (WebSocket) + token authentication |

### Data flow

1. The wrapper (TS) launches an agent through the Agent SDK and subscribes to
   its message sequence.
2. The adapter translates SDK messages into common envelopes and derives
   state.
3. The wrapper sends the result to the server over WebSocket → the Registry
   updates state.
4. The server delivers it to clients through PubSub → the displayed expressions
   update.
5. Client instructions and approvals take the reverse route to the wrapper
   (SDK calls).

## Session ownership and continuity

Rolling deploy proceeds **runner/wrapper first, server second**. Before the new server emits
restart `request_id` and `peer_reconnecting`, the runner must replace the wrapper config's
restart token and the wrapper must understand structured peer-error guidance. Reversing the
order leaves IA to that agent bounced as `peer_reconnecting` for up to 60 seconds while the
old runner cannot carry the transition token into relaunch and the old wrapper cannot clear
the receiver's reconnecting state.

Wrapper restoration (continuing context after process loss) and recalling an existing session
use one mechanism: **resume** with an existing `session_id` ([ADR-0014](../adr/0014-session-resume-and-restore.md)).

See [Session lifecycle](../reference/protocol/session-lifecycle.md) for the planned
wrapper-cycle contract and the resume/restore wire path.

## Constraints

- MUST: The wrapper (adapter) derives state, and the server remains
  agent-independent.
- MUST: Do not use PTY scraping
  ([ADR-0001](../adr/0001-agent-sdk-integration.md)).
- MUST: `agent_id` is stable. MUST: state derivation is wrapper-side.

## Open Questions

None.

## See Also

- Related pages: [extensions](extensions.md),
  [antigravity-adapter](antigravity-adapter.md),
  [codex-backends](codex-backends.md),
  [event types and payloads](../reference/protocol/events.md),
  [persona-pack-format](../reference/personas/pack-format.md)
- ADRs: [0001](../adr/0001-agent-sdk-integration.md),
  [0002](../adr/0002-local-wrapper-websocket-topology.md),
  [0004](../adr/0004-client-rendering-staged.md),
  [0005](../adr/0005-access-control-oauth-stub.md),
  [0007](../adr/0007-client-separation-reference-dashboard.md),
  [0008](../adr/0008-persona-asset-distribution.md) (superseded),
  [0014](../adr/0014-session-resume-and-restore.md),
  [0023](../adr/0023-host-runner-architecture.md),
  [0029](../adr/0029-persona-server-sot-and-pack-distribution.md),
  [0030](../adr/0030-agent-directory-and-explicit-restore.md),
  [0032](../adr/0032-codex-adapter.md),
  [0034](../adr/0034-session-capabilities-advertisement.md),
  [0042](../adr/0042-oauth-allowlist-login.md),
  [0057](../adr/0057-antigravity-adapter.md),
  [0058](../adr/0058-codex-app-server-turn-steer.md)
