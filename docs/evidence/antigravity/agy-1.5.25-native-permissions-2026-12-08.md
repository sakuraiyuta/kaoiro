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
guarantee. Measure again when `agy` changes.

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
