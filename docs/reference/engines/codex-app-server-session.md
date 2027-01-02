---
title: "Codex app-server session and bridge"
status: implemented
last_updated: 2027-01-02
---

# Codex app-server session and bridge

Current implementation contracts, extracted from the package README. The
[backend architecture](../../architecture/codex-backends.md) links the neighboring contracts;
[ADR-0058](../../adr/0058-codex-app-server-turn-steer.md) retains the decisions and staged authorization.
Measured coverage and limits are in the [evidence record](../../evidence/codex-app-server/session-and-bridge.md).

The app-server session sets the [managed-process marker](../configuration/wrapper.md#managed-engine-environment)
in its native process environment and in `shell_environment_policy.set`.
Start and resume therefore supply `KAOIRO_AGENT=1` to tool shells even with
`inherit = "none"`. The app-server session includes the marker when no
`toolHome` is supplied; `CODEX_HOME` is added only when a tool home exists.

`AppServerSession` composes the transport with the existing `ToolHost` and
the MCP bridge, which Codex starts as `kaoiro wrapper codex bridge` (the
command is in the [launch contract](../protocol/launch-contract.md#paths-a-wrapper-hands-to-its-engine)).
It binds one thread per lifetime, using either start or
resume, and supplies the same thread configuration in both cases. Developer
instructions are a thread field; user text and local images use an ordered,
closed input converter. Other input kinds, including external messages, are
rejected. Relative image paths are rejected before turn admission or RPC,
avoiding ambiguity between the child process and thread working directories.
Caller-owned image files are neither copied nor removed by the session. The Host
supplies materialized absolute image paths and removes its turn directory after completion.

The bound thread ID is the kaoiro `session_id`, without a prefix, and a
restore resumes that thread. Persona text reaches Codex only as
`developerInstructions`; the wrapper sets no thread field that replaces the
base instructions.
The Host serializes its startup orphan sweep with image materialization through
directory registration, including when an instruction arrives before `run`.
The sweep's duration can grow with the number of matching entries under `/tmp`.
The materialized image is preserved until its turn consumes it.
The idle startup account probe uses the same runner-provided executable as the
main session. With no configured executable, both resolve the packaged binary.
Before the main app-server session starts, the Host aborts and awaits any
in-flight account probe. This prevents two app-server children of one Host
from initializing the same empty `CODEX_HOME` concurrently. It does not
coordinate separate wrappers. Instead the transport retries `initialize`:
a child that exits before any reply with `failed to initialize sqlite state
runtime` on its stderr is respawned, up to 3 attempts in total, after a
uniform 100 to 400 ms wait and then a uniform 400 to 1600 ms wait. The stderr is
read only after the failed child has closed. A JSON-RPC error reply, a
timed-out request, a transport that is closing, and a failure after
`initialize` succeeded are never retried, so at most one attempt can run to the
25 s request timeout: the worst case is about 29 s for the main session and
about 32 s for the startup probe. The signature covers sqlite initialization
failures in general, so a permanent one is retried too and then reaches the
caller with the attempt count and the signature line. Each retry writes one
redacted line to stderr and to the `onDiagnostic` option. Measurements are in
the [evidence note](../../evidence/codex-app-server/initialize-sqlite-race-2026-09-30.md);
backend retirement status is in the
[backend retirement note](../../operations/codex-backend-switch.md). Production keeps
its state in a dedicated `CODEX_HOME`, so the global CLI is not a source of the
collision ([Codex home for production](../../operations/codex-home.md)).
The probe opens no thread or bridge grandchild, so its pipes close with its
child; the transport escalates an EOF-ignoring child to SIGKILL after five
seconds, bounding the main session's startup wait to that shutdown interval.

App-server uses `BRIDGE_MCP_POLICY`: `required = true`,
`startup_timeout_sec = 30`, `default_tools_approval_mode = "approve"`, and a
310-second tool timeout. This changes normal launch behavior: a bridge startup
failure now fails the turn through the existing operator-visible result/error
path, instead of continuing silently without kaoiro tools. The pinned CLI
otherwise omits pending optional MCP servers after a one-second grace. See
[ADR-0058 Appendix C](../../evidence/codex-app-server/session-and-bridge.md#ci-follow-up-required-bridge-startup)
for the source references and measurements.
App-server thread start/resume with a bridge has a 35-second RPC deadline to
receive the CLI's 30-second startup outcome. Other RPCs retain 25 seconds;
an explicit transport timeout still takes precedence. The session does not
send a turn before thread opening succeeds.

### The question tool

Codex takes a tool timeout only per MCP server. `ask_user_question` therefore
comes from a second server, `kaoiro__ask`, with a limit of seven days and the
same bridge, socket and diagnostics. Normally its tool is called directly and
not from a script, where the call would return about every 31 seconds and the
model would have to ask again
([measurements](../../evidence/codex-app-server/question-tool-2027-01-02.md)).
With `features.code_mode_only_strict_3p_tools = true`, a model that uses scripts
gets the question only there; how long that call waits has not been measured.
When Codex gives up on a call of either server, the bridge passes that on and
only this call ends: its question closes, its approval is denied, its wait for
a reply stops.

`kaoiro` and `kaoiro__ask` are names that kaoiro uses. Do not give them to a
server of your own. A hook sees the question as
`mcp__kaoiro__ask__ask_user_question`.

What the Codex config says about the question under `[mcp_servers.kaoiro]`
still holds: `enabled`, `enabled_tools`, `disabled_tools`, and the
`approval_mode` of the tool. The wrapper reads it once before a thread opens, so
restart the agent after a change. If it cannot read the config, the thread does
not open and the error says so. Use the old name for these settings: an entry
for `kaoiro__ask` without a `command` keeps an older kaoiro from starting. In
such an entry the `approval_mode` of the tool wins over the old name, and
`default_tools_approval_mode` has no effect, as for `kaoiro`.
`features.code_mode.excluded_tool_namespaces` with `mcp__kaoiro` does not hide
the question, which is normally not in scripts. An administrator's list of
allowed MCP servers has to name `kaoiro__ask` too, or only the question is
missing.

When the runner's `codex.internal_subagents` is omitted, thread start and
resume carry no sub-agent override. When it is `true`, they send only
`features.multi_agent = true`, the legacy override. For `false`, they send
`features.multi_agent = false`, `features.multi_agent_v2 = false` and
`agents.enabled = false`. On a resumed thread the calls are refused, and
Codex withdraws tools that the history still lists with a notice: on 0.177.4
for `gpt-5.6-sol`, `gpt-5.6-luna` and a version 1 `gpt-5.5`, not for a
version 2 `gpt-5.5`
([issue #1700](https://github.com/sakuraiyuta/kaoiro/issues/1700)).
[ADR-0038](../../adr/0038-codex-internal-subagents-toggle.md) describes
Codex's setting precedence and retained version on resume.

No descriptors means the session adds no kaoiro MCP server configuration. Socket creation uses
`ToolHost.listen` unchanged, inside its fresh private directory. Session shutdown
and failed initial setup close the tool host and remove only that directory.
Shutdown stops new tool connections and aborts existing handlers synchronously
before waiting for the child. The Host supplies its active turn scope; interrupt,
terminal and shutdown abort that signal. Coordinator/lease composition is
covered by the CLI tests below.

`features.goals` is always false, so Codex offers no goal tools and does not
continue a goal that a session already holds; the stored goal stays `active`.
Otherwise Codex starts turns on its own that the wrapper neither shows nor
stops ([issue #1692](https://github.com/sakuraiyuta/kaoiro/issues/1692)).
When the Codex pin changes, run
`app_server_thread_overrides.integration.test.ts` on Linux with only the
loopback interface. It checks goals and sub-agent overrides on new and
resumed threads using the real CLI. Outside that environment, the two
`analytics.enabled` cases are skipped.
Showing and stopping goal turns is
[issue #1694](https://github.com/sakuraiyuta/kaoiro/issues/1694).

## Input-bound inter-agent replies

See [the reply-basis contract](../inter-agent/reply-basis.md) for negotiated protection, native tool origin binding, inline recovery, and the staged rollout boundary.

## Wrapper-exit recovery

The runner's [launch-owned recovery checkpoint](../protocol/runner-control.md#wrapper-exit-session-recovery)
records native candidates before first-turn completion and distinguishes confirmed
live/explicit attach from candidate fallback. The engine boundary and refusal
exceptions in that contract apply independently of display history replay.
