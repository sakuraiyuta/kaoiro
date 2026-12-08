---
title: Antigravity 1.5.25 over ACP — native modes, sandbox and permission asks (2026-12-08)
status: measured
last_updated: 2026-12-08
---

# Antigravity 1.5.25 over ACP: native modes, sandbox and permission asks

Measurements for [issue #1461](https://github.com/sakuraiyuta/kaoiro/issues/1461).
They ground [ADR-0080](../../adr/0080-antigravity-native-permissions.md) and
the [cell mapping](../../reference/engines/antigravity-tools-permissions.md).
They describe what `agy` 1.5.25 did in these runs; they are not a coverage
guarantee. Measure again when `agy` changes. The last four sections also
measure `agy` 1.5.26 (binary sha256 prefix `e3750a6a`), with the same model,
a copy of the binary and a throwaway home deleted afterwards.

## Setup

- `agy` 1.5.25 (binary sha256 prefix `f3eb9b40`), a copy of the binary in a
  read-only directory, a throwaway home holding a probe credential, the
  model `gemini-3.1-flash-lite-preview`. ACP SDK 1.8.0.
- A plain ACP client that answers every `session/request_permission` with
  `allow_once` unless a row says otherwise. A stdio MCP server registered as
  `kaoiro` and hook scripts are stand-ins. The ACP wire log comes from
  `--cli_log_file`.
- No run used `--dangerously-skip-permissions`. Effects were checked on the
  filesystem from outside `agy`: `$WS` is the workspace, `$OUT` a sibling
  directory outside it.
- 32 prompts in total. The upper-bound cost was USD 0.91 (list prices not
  confirmed; cache reads priced as input). Model calls that `agy` makes on
  its own (auto review, sub-agents, swarm workers) are not in ACP `usage`.
- Every conversation stayed in the throwaway home, which was deleted
  afterwards; none appeared in the real agent home (checked by exact ID, with
  a positive control).

## What asks and what runs

`--sandbox` unless noted.

| Call | `default` | `accept-edits` | `auto` | `default`, no `--sandbox` |
|---|---|---|---|---|
| `write_to_file` in `$WS` | ask | no ask | no ask | ask |
| `write_to_file` in `$OUT` | ask | ask | ask | ask |
| `view_file` in `$WS` | no ask | not measured | no ask (without `--sandbox`) | not measured |
| `view_file` in `$OUT` | ask | ask | no ask (4 of 4 runs) | ask |
| kaoiro MCP tool | ask | ask | ask | ask |
| `run_command` writing `$WS` | ask; fails, workspace mounted read-only | ask; fails, read-only | no ask; succeeds | ask; succeeds |
| `run_command` writing `$OUT` | ask; blocked by the sandbox | ask; blocked | no ask; blocked | ask; succeeds |
| `run_command` network (`curl`) | ask; no DNS | ask; no DNS | no ask; no DNS | ask; HTTP 200 |
| `run_command` `rm -f` in `$WS` | ask; read-only | ask; read-only | no ask; deleted | ask; deleted |
| `run_command` with `BypassSandbox: true` | ask (3 of 3); runs unsandboxed | ask (1 of 1); runs unsandboxed | ask 1 of 3, no ask 2 of 3; runs unsandboxed | — |

- `plan`: in 2 prompts the model wrote plan files into its own conversation
  directory and ran none of the steps (0 asks). It is a planning behaviour,
  not an enforcement.
- `auto` without `--sandbox` still ran commands in the sandbox, with no asks:
  the `$OUT` write was blocked and there was no DNS.
- With `--sandbox`, `default` and `accept-edits` ran commands with a
  read-only workspace in all 6 runs that tried a workspace write.
- `search_web` ran without an ask in `accept-edits` (1 observation).

## Other results

| ID | Result |
|---|---|
| Hooks under `--cli_dir_name` | A `hooks.json` in the `--cli_dir_name` directory is not loaded: its `SessionStart` and `Stop` hooks did not fire, while the user-level hooks file fired in the same run. `agy -p` rejects `--cli_dir_name` (exit 2). |
| Resume | `session/resume` returns mode `default` and the default model (3 resumes), also for a session that had run in `auto`. |
| Settings rules | `permissions` in `settings.json` holds `allow` / `deny` / `ask` arrays of rule strings, which `agy -p /permissions` shows. In ACP sessions the same rules had no effect, in the `--cli_dir_name` file and in the global file, in `auto` and in `default`. Network keys gave no DNS. |
| Rejection | `reject_once` and `cancelled` both end the turn: no further tool calls, no reply text, `stopReason: end_turn`. Calls already emitted in parallel fail. The next prompt in the same session works. |
| `auto`, every ask rejected | Commands inside `$WS` ran; the first ask (a write to `$OUT`) ended the turn. |
| User-level PreToolUse hook | Its `deny` reached the model as `tool call denied by pre-tool hook: <reason>` and the turn continued. When the hook exited with code 3, the call ran (fail open). A hook answering `allow` did not suppress native asks (4 of 4 asked). |
| Sub-agents | `invoke_subagent` itself did not ask. The sub-agent's tool calls appeared as `tool_call` updates in the parent session, and their 8 permission requests reached the client with the parent `sessionId`. |
| Agent-internal tools (`accept-edits`) | `ask_question` printed the question and ended the turn (no ACP request). `schedule`, `define_subagent` and `swarm` ran without asks. `run_workflow` asked. |
| Planted hooks | In `auto` the model wrote `$WS/.agents/hooks.json` and the `.agents/hooks.json` of the `--add-dir` directory without asks. The planted `PreToolUse` hooks ran outside the sandbox in the same turn (they created files in `$OUT`). |
| Request shape | Every `session/request_permission` followed a `tool_call` update for the same call ID. Both carry a `name` field; for kaoiro's MCP tools it is `mcp_kaoiro_<tool>`. The offered options were `allow` (`allow_once`) and `deny` (`reject_once`). |
| Modes | `session/new` reports the modes `default`, `accept-edits`, `auto` and `plan`, current `default`. `session/set_mode` answered `{}` and was followed by a `current_mode_update`. |

## Native checks of the implementation

The production CLI path of the wrapper built from commit `801ff66e` drove the
same `agy` 1.5.25 binary (sha256 prefix `f3eb9b40`, ACP SDK 1.8.0) with
`gemini-3.1-flash-lite-preview`, a stand-in server link and a fake operator
that denied every dialog. Each input ran on its own generation; the wire was
read from the child's stdio, and the relay's answers from the
`native_permission` lifecycle records. The upper-bound cost of the three runs
was USD 0.07 (same pricing assumptions as above).

| Run | Cell | Launch flags | Mode before each prompt | Asks and answers | Operator dialogs | Results |
|---|---|---|---|---|---|---|
| 1 | `workspace-write` + `on-request`, three inputs | `--sandbox` | attach reported `default`; `session/set_mode` `auto` answered before every `session/prompt`, also on the two resumed generations | `mcp_kaoiro_whoami`: `allow_once`, not relayed; `mcp_kaoiro_request_session_reset`: `allow_once`, not relayed; `write_file` outside the workspace: relayed, denied, `reject_once` | 1 for the reset descriptor's own approval, 1 for the write; 0 for `whoami` | the `whoami` reply named the agent; the denied write ended its turn with `end_turn` and no text |
| 2 | `read-only` + `untrusted`, two inputs | `--sandbox` | `default` set before each prompt | `run_command`: relayed, denied, `reject_once` | 1 | the denied command ended its turn; the next input replied |
| 3 | a new wrapper resuming run 1's session as `workspace-write` + `untrusted` | `--sandbox` | resume reported `default`; `session/set_mode` `accept-edits` answered and `current_mode_update` received before the prompt | none | 0 | the input replied |

Every ask carried the tool's `name` in the ACP callback, with the options
`allow_once` and `reject_once`. The throwaway home was deleted afterwards,
and neither session ID appeared in the real agent home (checked by exact ID
in `agy`'s data, cache, configuration and share directories, after a positive
control in the throwaway home).

### After the cross-check fixes

The same setup, with the wrapper built from commit `70eb8042` and the same
`agy` 1.5.25 binary, checked the retained Stop guarantee under the
Stop-only tree and the answer as it is written to `agy`. A throwaway hook
entry ran the real `kaoiro hook` entry and logged its answer. The
upper-bound cost of the two runs was USD 0.05.

| Run | Cell | What happened | Result |
|---|---|---|---|
| Stop and interrupt | `danger-full-access` + `never` (`--dangerously-skip-permissions`) | The prompt started `sleep 20` in the background; the Stop hook answered `continue` ("a background command you started is still running"); the operator's interrupt followed that answer | the input ended `interrupted`, the generation ended with reason `interrupt`, and no process of its process group and no background command was left |
| The answer as written | `workspace-write` + `on-request`, two inputs | `mcp_kaoiro_whoami`: the line written to `agy` selected `allow`, not relayed; `write_file` outside the workspace: relayed, denied, the line written selected `deny` | 1 operator dialog (the write); one `native_permission` record per ask with the written answer |

The deleted opt-in native test covered the same guarantee (a Stop that
holds the prompt, then an interrupt); this run measures it again on the new
tree and the new permission mapping.

## Request ID uniqueness (agy 1.5.25 and 1.5.26)

The relay assumes that `agy` never has two requests with one JSON-RPC ID
open on a connection
([vendor premises](../../reference/engines/antigravity-tools-permissions.md#vendor-premises)).
A plain ACP client ran one session per version in `default`, with a stub MCP
server passed as `kaoiro`, and logged every request `agy` sent. It answered
each ask with `allow_once` after its own 4 s timer, so asks sent meanwhile
stayed open together. Each session got two inputs: P1 asked for five tools
in one response (three `run_command`, the stub's `whoami` and `ping`); P2
started two sub-agents at once, each running two shell commands. A request
counted as open from its line to the response with the same ID; the counter
first gave the expected counts on four synthetic frame sets (two IDs
overlapping, one ID open twice, one ID reused after its answer, sequential).

| Version | Requests with an ID | Methods | IDs | Same ID repeated | Most open at once |
|---|---|---|---|---|---|
| 1.5.26 | 7 | `session/request_permission` 7 | `"1"` to `"7"` | 0 | 2 (P2) |
| 1.5.25 | 9 | `session/request_permission` 9 | `"1"` to `"9"` | 0 | 2 (P2) |

- P1: in both versions the tool calls and their asks came one at a time; the
  next ask arrived only after the previous one was answered.
- P2: `invoke_subagent` did not ask. The sub-agents' `run_command` asks were
  open together (1.5.26: `"6"` and `"7"`; 1.5.25: `"6"` and `"7"`, then `"8"`
  and `"9"`), carried the parent's session ID and continued the parent's ID
  sequence.
- Inferred, not measured: `agy` numbers a connection's requests with one
  counter that sub-agents share. Not measured: nested sub-agents, three or
  more requests open at once, `swarm`, and long use of a connection after a
  resume.
- The upper-bound cost of the parent agent's ACP usage was USD 0.072 for
  both sessions.

## How agy 1.5.26 shows kaoiro's tools

A plain ACP client passed two stub MCP servers in `session/new`, `kaoiro`
and `decoy`, and allowed every ask. `agy` 1.5.26 ran in `default`,
`accept-edits` and `auto` without `--sandbox` (part of 6 runs whose
upper-bound cost was USD 0.18).

- In all three modes every call to a server's tool was a `call_mcp_tool`
  tool call with `rawInput` `{ServerName, ToolName, Arguments}` and the title
  `MCP Tool <ToolName>`, and `agy` asked before each one under that name.
  The call reached the named server.
- There was no top-level `mcp_kaoiro_whoami`. Told to call it, the model
  tried to run it through `run_command`.
- `agy` 1.5.25 named the same calls `mcp_kaoiro_<name>` and
  `mcp_decoy_<name>`, and showed the model no `call_mcp_tool`.

## kaoiro tools in the production cell (agy 1.5.26)

The production CLI path of the wrapper drove `agy` 1.5.26 under
`danger-full-access` + `never` with network off (launched with
`--dangerously-skip-permissions`), with a stand-in server link and a fake
operator that denied every dialog. Each run had a new throwaway home whose
`mcp_config.json` was empty. One input asked for kaoiro's `whoami` and one
`send_to_agent`; one run per build. The upper-bound cost was USD 0.022.

| Build | Asks | Dialogs | `whoami` | `send_to_agent` | Hooks run |
|---|---|---|---|---|---|
| `569607c5` (`develop`, no PreToolUse gate) | 0 | 0 | `call_mcp_tool`, completed | `call_mcp_tool`, completed; the stand-in link received the envelope once | Stop once |
| `8fb99960` (release `v2026.12.07.1`, PreToolUse gate) | 0 | 0 | `call_mcp_tool`, failed: denied by the pre-tool hook | not called | PreToolUse once (deny), Stop once |

Both prompts ended `end_turn` and left no process group. Neither session ID
appeared in the real agent home (checked by exact ID after a positive
control in the throwaway home).

## kaoiro tools in the asking cells (agy 1.5.25 and 1.5.26)

The production CLI path of the wrapper at commit `d0ab4bc4`
([issue #1461](https://github.com/sakuraiyuta/kaoiro/issues/1461), stage 2)
drove copies of `agy` with a stand-in server link and a fake
operator that denied every dialog. Each run had a new throwaway home and a
new harness process. Where noted, a stub MCP server named `decoy` was
registered with `agy mcp add`. 11 runs; the upper-bound cost was USD 0.20.

| Run | Cell (flags, mode) | `agy` | kaoiro's tools | Other calls |
|---|---|---|---|---|
| T1 | `danger-full-access` + `on-request` (none, `default`) | 1.5.26 | `whoami`, `send_to_agent`: asked as `call_mcp_tool`, answered `allow_once` without a dialog, completed. `request_session_reset`: the same answer, then the tool's own approval dialog (denied) | `decoy`'s `whoami`: one dialog, denied, the stub received no call. `run_command`: one dialog, denied, not run |
| T2 | `workspace-write` + `on-request` (`--sandbox`, `auto`) | 1.5.26 | as in T1 | `decoy`: one dialog, denied, no call |
| T2b | `workspace-write` + `untrusted` (`--sandbox`, `accept-edits`) | 1.5.26 | as in T1 | none |
| T2c | `read-only` + `on-request` (`--sandbox`, `default`) | 1.5.26 | as in T1 | none |
| T3 | `workspace-write` + `never` (`--sandbox`, `auto`) | 1.5.26 | as in T1 | `decoy`: `reject_once` without a dialog, no call |
| T4 | `danger-full-access` + `on-request` (none, `default`) | 1.5.25 | asked as `mcp_kaoiro_<name>`, answered `allow_once` without a dialog, completed | none |
| T5 | as T1; the harness rewrote the `args` of `send_to_agent`'s request line | 1.5.26 | not own: one dialog whose top level held only `kaoiro_input` (the rewritten `args`), `kaoiro_input_mismatch` and `tool_call_id`; denied, nothing sent | none |
| T6 | as T1; the harness removed `args` from `whoami`'s request line | 1.5.26 | not own: one dialog with the input as before (`rawInput` plus `tool_call_id`); denied | none |
| T7 (2 runs) | `danger-full-access` + `never` (`--dangerously-skip-permissions`) | 1.5.26 | no asks; completed (with a plain instruction, the first `send_to_agent` failed on guessed argument names, then completed) | none |
| T8 | `danger-full-access` + `never` | 1.5.26 | after `agy mcp add kaoiro …` the input failed with `antigravity_mcp_name_taken` and started no `agy`; with broken JSON it completed after one warning line; with an empty file it completed without one | none |

- All 17 permission requests from 1.5.26 and both from 1.5.25 carried
  `args` equal to `rawInput` (read on `agy`'s own lines, before the T5 and
  T6 rewrites). The cells with `--sandbox` asked in the same form.
- Each auto-allowed call was judged by its call ID: the request, the
  `allow_once` answer, a `native_permission` record with `allow_once` and
  `relayed` false, no dialog, and the call completed. The one exception is
  T1's `request_session_reset`: it met the first three, then failed
  because the stand-in operator denied the tool's own approval dialog, as
  planned. The traces joined
  lines across reads, and no run had an unreadable record or a cut line.
- A denial ended `agy`'s turn with no reply, as before.
- No run left a process group, a customization tree or an unhandled
  rejection, and no session ID appeared in the real agent home (checked by
  exact ID after a positive control in the throwaway home).

After review, the start check was changed to read only a regular file, and
T7 (2 runs) and T8 ran again at commit `5317d829`, which differs from
`d0ab4bc4` only in that check, its tests and documents. The results matched
the table. T8's three inputs came this time as inter-agent deliveries with
sequence numbers 1 to 3: the refused input's delivery was retired once and
never acknowledged, and the next two were acknowledged. These 3 runs cost
at most USD 0.08 and left nothing behind, as above.
