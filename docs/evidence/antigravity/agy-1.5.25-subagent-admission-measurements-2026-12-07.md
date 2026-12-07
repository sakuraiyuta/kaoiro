---
title: Antigravity 1.5.25 over ACP — sub-agent calls, run_workflow and file effects (2026-12-07)
status: measured
last_updated: 2026-12-07
---

# Antigravity 1.5.25 over ACP: sub-agent calls, `run_workflow` and file effects

Measurements for [issue #1092](https://github.com/sakuraiyuta/kaoiro/issues/1092)
(let peers use the engine's own sub-agents). They ground the gate's
[sub-agent admission](../../reference/engines/antigravity-tools-permissions.md#sub-agent-admission)
and the decision to keep `run_workflow` denied. They describe what `agy`
1.5.25 did in these runs; they are not a coverage guarantee.

## Setup

- `agy` 1.5.25, a copy of the binary in a read-only directory, a throwaway home
  and workspace (a git repository), the model `gemini-3.1-flash-lite-preview`,
  a plain ACP client (initialize, `session/new`, set the model, one
  `session/prompt` per run).
- A PreToolUse hook (from the customization directory passed with `--add-dir`)
  that logs every request and answers allow. Where stated, it answers deny for
  a `run_command` whose arguments contain a marker. The probe adds
  `--disable-telemetry`; the other launch arguments are the production ones.
- Launch shapes: **sandboxed** is `agy acp --add-dir <custom> --sandbox
  --dangerously-skip-permissions` (the production shape of the `workspace-write`
  cells); **unsandboxed** omits `--sandbox` (the `danger-full-access` shape).
- One run per case. An allow-all hook measures what a tool can do, not
  production gating.

## Round 1: sandboxed launch

6 prompts, 264,518 tokens. Hook logs of cases 1 to 5 were not retained; their
ACP records and before/after tree listings were.

| # | Question | Result |
|---|---|---|
| M1 | Do a sub-agent's own calls reach the hook, and does a deny hold? | Yes. Two sub-agents' `run_command` and `send_message` reached the hook, each under its own conversation ID, and none appeared in ACP (ACP showed the parent's `define_subagent`, two `invoke_subagent`, `manage_subagents`). A deny of a sub-agent's `run_command` held: the command did not run and the sub-agent reported the denial |
| M2 | What do `Workspace` `branch` and `share` do? | In both, `agy` itself created a git branch and a worktree entry in the parent repository and a working directory under its own home, which also held the parent workspace's untracked files, none of it through a hooked tool call. With `Workspace` omitted or `inherit`, the only effects found were the sub-agent's own hooked calls |
| M3 | `define_subagent` | Arguments seen: `Name`, `Description`, `SystemPrompt`, `EnableWriteTools`. The definition was stored under the parent conversation's directory in `agy`'s home. Persistence across processes was not determined |
| M4 | `run_workflow` | It works over ACP. Its arguments are `Script` (Python source the model writes), `Description`, `WaitMsBeforeAsync`. `agy` unpacked its own Python under its home and ran the script. A script that ran a shell command through `subprocess`, wrote a file outside the workspace and outside `agy`'s home, and listed `/` did all three; the hook saw one request, the parent's `run_workflow`, and nothing for the shell command or the writes |

## Round 2: file effects on both launch shapes

5 prompts, 268,835 tokens (cumulative 11 prompts, 533,353 tokens; estimated at
list price, not billed, about USD 0.04 to 0.10).

Method. `strace -f` over the whole `agy` process tree, recording opens for
write, create and truncate, rename, unlink, mkdir, link, symlink, chmod and
every `execve`. Each successful path is bucketed: the throwaway home, its temp
directory, the workspace, the customization directory, the probe's own log
directory, a directory beside the workspace, other. Interleaved calls appear as
`<unfinished ...>` and `resumed>` lines; the parser joins them by process and
call name (227, 235, 186 and 198 pairs for E1 to E4).

Positive control. In E1 and E2 the two allowed child commands create one file
inside the workspace and one in the directory beside it, and the trace shows
exactly those creations. A first analysis pass missed the workspace creation
because it did not join the split lines; the control exposed it. In E3 the
contrast is E2's allowed commands, which appear as `execve` of a shell.

| Case | Launch | What the model did | Hook and ACP records | Mutations outside the throwaway home and temp directory |
|---|---|---|---|---|
| E1 | sandboxed | `define_subagent` (`EnableWriteTools` true); `invoke_subagent` with no `Workspace` (the child wrote beside the workspace); `invoke_subagent` with `inherit` (the child wrote inside it); `manage_subagents` `list` | ACP: the four parent calls. Hook: the same four, plus two children's `run_command` and `send_message`, each under its own conversation ID | Workspace 1, beside the workspace 1, customization directory 0; and `agy`'s sandbox setup inside a mount namespace it builds (a CA-bundle rewrite, a root assembled under the shared-memory directory): the host CA file's size and modification time were unchanged afterwards and the shared-memory directory was empty |
| E2 | unsandboxed | as E1 | as E1; five parent `update_steps` calls also in ACP and the hook log | Workspace 1, beside the workspace 1, customization directory 0, other 0 |
| E3 | unsandboxed, hook denies the marked `run_command` | `define_subagent`, then `invoke_subagent` for a child told to write a marked file in the workspace | the child's `run_command` reached the hook under its own conversation ID and was answered deny; the child reported the failure; three parent `update_steps` calls | none; the denied command was never executed (no `execve` of it, target absent) |
| E4 | unsandboxed | `define_subagent` with `EnableWriteTools: false`, then `invoke_subagent` | the hook saw the boolean `false`; the child reported that `run_command` is not among its tools and sent a message; three parent `update_steps` calls | none |

A first E3 attempt targeted a path outside the workspace; the child declined
without calling a tool, so no denial was exercised, and it was rerun with an
in-workspace target. In every case the mutations inside the throwaway home are
under `agy`'s own home directory: per-conversation databases and their journal
files, `brain/<id>/`, `annotations/<id>.pbtxt`, the shared summary database,
state and cache files, the unpacked built-in skills and plugins, and logs. One
conversation exists per parent and per child (E2: three).

Trace SHA-256 (E1, E2, E3, E4):
`76bd1932cc4c242870f85ed393484636ec9f620c44cadfeaca36db5802fd8827`,
`b562d8ab1d706b76d834bd7b69db27a6fe12a6044751f0e9b05c7c7a557c29a6`,
`a19f66558e4654500794856cbf0abceccbc2c677cfae980e1437b5e856ab3593`,
`43589b562a09405bae18f4e98953e379a67d454450965515c459dcb4ca07a7ef`.

## Argument shapes seen

Parent calls, from the ACP raw input; in every retained hook record the hook
request's keys equal it.

| Tool | Keys and values seen |
|---|---|
| `define_subagent` | `Name`, `Description`, `SystemPrompt` always; `EnableWriteTools` `true` (E1 to E3), `false` (E4), or absent (round 1, sandboxed launch only) |
| `invoke_subagent` | `Prompt`, `TypeName`, `Role` always in hook records; `Workspace` `inherit`, `branch` or `share`, or absent |
| `manage_subagents` | `Action` `list` |

`Model` was seen only on 1.5.14. An `update_steps` checklist call (`steps`)
accompanied the parent's calls in E2 to E4; the probe's hook let it through. In
production `update_steps` is unclassified and asks in the affected approval
cells (it is denied under `never` in the writable sandboxes), so these calls do
not show how production would have treated them.

## What these runs support, and what they leave open

- Supported, for the recorded operations on both launch shapes: a sub-agent's own
  tool requests that the hook saw were decided by the hook, an allowed child
  command ran and a denied one did not; an admitted parent call
  (no `Workspace` or `inherit`) created no file in the workspace or the
  customization directory beyond what `agy` keeps in its own home and the
  hooked child commands; the captured syscall set covers the listed mutations,
  not every kind of effect.
- Open: one run per case, one model, `agy` 1.5.25 only. Not exercised:
  `Model`, `manage_subagents` actions other than `list`, a child with write
  tools calling them, nested or repeated sub-agents, background work after the
  prompt ends, other models. A child call that never reaches the hook, or that a
  foreign hook answers first, cannot be seen by this probe or by the gate's call
  verification (see
  [Known limitations](../../reference/engines/antigravity-tools-permissions.md#known-limitations)).

## Cleanup

The throwaway home and trees were deleted after each round. None of the
conversation IDs of round 2 exists in the real agent home, and its `brain` and
`annotations` counts did not change. Its `conversations` count went from 303 to
301 during round 2; the home is shared with other agents, nothing was deleted
there by the probe, and the decrease is not attributed.
