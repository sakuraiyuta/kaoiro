---
title: Agent operations (multi-agent workflow)
description: Operating rules for multiple agents working concurrently in the same work tree. Applies to both implementation and dispatch (director) sides, regardless of engine.
status: accepted
last_updated: 2026-12-16
related: [protocol-inter-agent, personas]
---

# Agent operations (multi-agent workflow)

## Purpose

Multiple agents work through kaoiro's backlog concurrently in the same work
tree. This file is the **source of truth** for the operating rules that apply
then, **regardless of engine**. Claude Code users are directed here from
[CLAUDE.md](../../CLAUDE.md), and Codex users from [AGENTS.md](../../AGENTS.md).

This file contains only rules that arise from multiple agents operating at the
same time. CLAUDE.md is the source of truth for project structure, commands,
and branch operation; [messages](../reference/inter-agent/messages.md) and
[conversations](../reference/inter-agent/conversations.md) define the inter-agent
envelope schema, hard limits, and turn-number contract.

For persona-name resolution and existing-peer routing, follow
[Peer routing](../contributing/peer-routing.md).

## Implementation side

- Do not decide independently on points identified as requiring judgment, or on
  discrepancies found while implementing that change the task's actual scope;
  send a query to the dispatch source. Hold the exchange **before
  implementation**. Raising it only with the completion report leaves the
  recipient no opportunity to decide.
- A defect introduced by your change is in scope. Ask: “Would reverting my diff
  remove this defect?” If so, fix and report it (a query would only add an
  exchange; nothing remains for the director to decide). If not, query first.
  If the fix would leave the assigned subdirectory, however, prioritize the
  subdirectory rule below and query.
- Do not touch outside the assigned subdirectory. Report problems found there
  only.
- Do not revert or stage another agent's uncommitted changes. Treat an
  unexpected diff outside your scope as work in progress and report only its
  presence.
- Git: do not amend a pushed commit. Do not use `git add -A`; explicitly add
  only files you changed. Do not insert a commit into the same branch while a
  peer's Git operation is pending.
- Fix forward. Review fixes go on top as new commits; do not fold them into
  earlier commits with `git reset --soft` / `--amend` / rebase, even before
  the push. A director who wants N commits gets them as they were made plus
  the fix commits. Why: every `git reset` is a permission prompt on the
  operator's side (2026-09-14), and the fold gains nothing the landing step
  (a rebase with patch-id verification) does not already provide.
- Treat a peer's working clone or worktree like the shared work tree. Restrict
  yourself to read-only Git operations (`show` / `log` / `diff` / `cat-file` /
  `for-each-ref`); only its owner may run state-changing operations such as
  `checkout` / `fetch` / `branch` / `stash`. Moving the owner's HEAD can leave
  an unmerged commit behind on a detached HEAD, and the owner may not notice it
  was lost until following the reflog. Ask the owner whether uncommitted changes
  exist—`status` writes stat data back to the index, so it is not an operation
  to run from outside.
- A conversation ends only after both parties have sent `done=true`. Send it
  yourself even if the other party sent it first.
- Save flaky-test output before rerunning. The test name, stack trace, and seed
  are lost the moment a rerun is green, and ExUnit does not hand them back:
  the seed appears only in the run's header (`Running ExUnit with seed: <N>,
  max_cases: <M>`), and a failing run ends with the counts alone — no seed,
  no reproduction command (measured on Elixir 1.20.1). Keeping the tail of
  the output therefore drops the seed. Use `scripts/mix-test.sh`, which tees
  the whole run to a file and keeps it whenever the run does not pass.
- A completion report states, for every gate command, the exit code and
  whether unhandled errors or warnings were emitted, not the pass count
  alone. A suite can report every test green and still exit non-zero
  (vitest unhandled errors, ExUnit `--warnings-as-errors`); a count-only
  report hides exactly the failure CI will surface (2026-09-06, issue #307).
- Confirm for each artifact where an agreed fix landed. When one agreement has
  multiple destinations (code / ADR / issue body / proposal text), do not check
  one and infer the rest.

## Worktree isolation for implementers

- Do implementation work (assignments that edit files) in a dedicated Git
  worktree at `<repo>/worktrees/<persona>[-<issue>]/`, never directly in the
  shared work tree. Example:
  `git worktree add worktrees/momo-210 -b issue-210-topic develop`. For
  concurrent work, create one worktree per task using this `-<issue>` path
  suffix, then remove it with `git worktree remove` when closed. `/worktrees/`
  is gitignored.
- The worktree resides inside the repository because an agent sandbox may write
  only beneath its session cwd. An external path or separate clone would fail
  on permissions.
- Follow CLAUDE.md's branch strategy: create an `issue-NNN-*` branch from
  develop, then fast-forward it back to develop when finished. Because Git
  rejects a branch being checked out twice, worktree isolation entails branch
  isolation.
- Treat the shared work tree (repository root) as an integration, review, and
  director-reading surface; do not introduce uncommitted implementation hunks.
- After creating a worktree, each person runs `pnpm install` / `mix deps.get`
  because dependencies are not copied. Remove an unneeded worktree with
  `git worktree remove`.
- Why: file-level staging while multiple writers' uncommitted hunks coexisted in
  the same file pulled another person's hunks into commits twice (2026-08-28,
  issue #232 / #203 `App.svelte`).

## Shared-host process discipline

- Send signals (`kill`, `docker stop`, `systemctl stop`, ...) only to processes
  you spawned yourself and whose PID you kept from the spawn. Never select a
  target by pattern (`pgrep -f`, `pkill -f`, `killall`, `docker ps | grep`):
  on a shared host the first match is as likely to be another agent's test
  run, a peer's verification BEAM, or the runner supervising every session.
- When a probe needs to kill a process (crash / SIGKILL durability tests),
  start that process from the test itself and hold its PID or port; assert
  the identity before signalling.
- Cleanup follows the same rule: remove only scratch directories, worktrees
  and containers you created, named so that ownership is visible. When two
  sessions share a persona name, put the display name (`kuroe-sub`, not
  `kuroe`) in the scratch name; a reviewer must be able to tell whose
  28 MB repo copy under `/tmp` is still live without asking.
- Before landing a branch that changes Antigravity signal, spawn, or test
  harness paths, run its full package suite through
  `scripts/run-antigravity-test-namespace.py`. The wrapper uses outer and
  inner `setsid` around `unshare --user --map-root-user --pid --fork
  --mount-proc`; both `setsid` calls are required because PID namespaces do
  not isolate process groups, so `kill(0)` could otherwise reach the outer
  process group. The `wrapper/antigravity` source policy test rejects
  unapproved `.kill()` calls and pins the two allowed `process.kill` sites.
  If `unshare` or `setsid` is unavailable, the wrapper exits 2 and
  verification fails. Processes inside the user namespace see uid 0, which
  can change privilege-sensitive test behavior.
- Why: a `pgrep -f beam.smp | head -1` followed by `kill -9` during a review
  probe could not be confirmed to have hit the reviewer's own child
  (2026-09-06, issue #305 B round 2). Nothing in production was affected,
  but on this host the same pattern can match a peer's `mix test` or the
  kaoiro runner.

### Long-running work in Claude Code peers

- Run long tests and fuzzing in a managed job or CI run with its own deadline.
  Record the job or run ID when it starts. Use that ID to retrieve the final
  status, exit code, and logs. Run a development server under a supervisor
  with a defined stop procedure.
- For bounded foreground Bash work, set an external deadline so that the
  timeout and its termination grace together expire before the Bash tool's
  effective timeout. Reaching the tool's timeout can move the command into
  the background.
- Background Bash has an SDK time limit. A background Bash command or
  background Agent can produce a notification under a separate prompt while
  another turn is active, leaving result ownership ambiguous. A recoverable
  fail-stop can lead to an automatic runner relaunch. Check the managed job
  by ID before retrying work after a relaunch. See
  [notification ownership](../reference/engines/claude-events.md#task-subagentworkflow-messages)
  and [fail-stop recovery](../reference/engines/claude-events.md#recovering-a-fail-stopped-claude-wrapper).
- Follow the relevant runbook for jobs that use an explicit background Bash
  `timeout`. See the
  [default background Bash deadline measurement](../evidence/claude/issue-1606/sdk-0.3.347-2026-12-15.md#default-background-bash-deadline).

## Dispatch side (director)

- Landing: fetch the implementer's branch, cherry-pick it onto `develop` in a
  detached temporary worktree, compare `git patch-id --stable` per commit,
  and run the affected gates there when the worktree has the dependencies
  (link `node_modules` from the shared tree; the runner suite needs the
  wrapper's `dist`, so run it in the shared tree after the fast-forward).
  Then `git merge --ff-only` on `develop` and push. Do not embed a
  `git reset` fallback in the same compound command: an ask rule matches a
  nested subcommand even when it never runs, so the fallback prompts on
  every landing (2026-09-14). If a post-fast-forward gate fails, revert the
  fast-forward as a separate, explicitly approved step.
- A landing gate always includes the runner (`typecheck` and `test`), even
  for a wrapper-only change: the runner checks the wrapper's runtime assets.
  Why: issue #407's landing went red on the runner after the implementer's
  and the reviewer's wrapper-only gates were green.
- A gate the implementer ran on a branch forked from an older `develop` is
  not landing evidence. Build the landing candidate yourself (the
  cherry-picked stack on the current `develop`), push it as a branch, and
  have the implementation reviewer gate that exact commit. The implementer
  then fixes forward on that branch, and the landing is a fast-forward to
  the reviewed commit. Why: issue #422's branch predated the landings of
  issues #386 and #421; its gate counts came from a tree that would have
  reverted them.
- Native (real CLI / SDK) experiments go through the production composition
  entry point (for Claude, `runClaudeCli` with its dependency seams), not a
  hand-built host and tool. Observation layers may only forward. Any later
  change to the product code expires the native evidence taken before it.
  Why: in issue #422 hand-built probes diverged from production twice (the
  prompt input path, then the admission callback).
- Set a performance acceptance criterion only after measuring the worst
  case, where early exits do not help. Why: issue #386's criterion moved
  four times because it was set before the sparse-match worst case was
  measured.
- A conversation that is closed, or whose full id you no longer have, is
  not retried. Send in a new thread without `conversation_id`, and name the
  previous thread in the body.
- Do not impose a mechanism unavailable to a peer's engine as a completion
  criterion. Claude Code custom skills and hook pipelines (such as
  `/my-code-review-cycle`) are available only to peers with
  `engine: claude-code`. Instead, enumerate concrete checks in the dispatch:
  self-review of the diff, typecheck/tests for the affected scope, proof that a
  bugfix is effective through a mutation or negative control, and external
  review.
- Read the current session's rate-limit utilization from `whoami`'s
  `rate_limits` ([#244](https://github.com/sakuraiyuta/kaoiro/issues/244)).
  It comes from the host itself; the own row of `list_agents` is the copy peers
  see, and can be missing. A peer's value can stand in only when a shared quota
  pool is confirmed; matching engine names do not prove sharing. The source of truth
  for interpreting fields (absent means unknown, a snapshot is from the last
  turn, and a value is stale after `resets_at` passes) is the `list_agents` tool
  description, and `whoami` follows the same rules.
- When a delegation instruction includes your technical premise, explicitly
  require the recipient to measure and decide, and to report its decision and
  evidence. Giving only a declarative premise risks implementing it unchanged
  even when it is wrong.
- Name a delegation's deliverable as a **unit of result** (“N items merged with
  the checker green”), and state the running round count and the last round's
  must-fix count explicitly. A non-converging loop produces a fundamental
  review, not another patch round (see the table below).
- Observe the deliverable's progress, not the volume of activity. A rising
  message count while the unit of result stands still is the best available
  signal of a review quagmire.
- The round budget is a process rule, and this document is where it lives.
  The server does not detect long rallies; count rounds per agent pair across
  conversations, because opening a fresh `conversation_id` does not reset a
  review loop.

## Review results as files

A review result travels as a file, not as a message body. Relaying a long
review through a director costs every hop the full text, and a message is
hard to cite by line or hash.

- The reviewer writes the full result to
  `tmp/reviews/issue-<N>/<design|impl>-r<round>-<reviewer>.md` under the
  shared tree's root (`tmp/` is gitignored). The file names the target
  commit and artifact hashes, the verdict, every finding with its severity
  and location, and the reviewer's own measurements. One file per round;
  a file is never edited after it is sent.
- The reviewer's message goes to the director, not to the implementer. Its
  body carries only the verdict, the finding counts, the path, and the
  file's SHA-256.
- The director checks the hash and forwards the path and hash to the
  implementer, with the director's own instructions. The implementer
  answers each finding by its identifier (`M1`, `S1`, ...).
- The director deletes `tmp/reviews/issue-<N>/` when the issue closes.

## Round budget for review cycles

Applies to reviews run between peers, a reviewer and an implementer. Depth
itself has value where it belongs—what is bounded here is how that depth is
allocated and how many round trips it may take, and every trigger is judged by
**something you can simply count**.

| Trigger | Threshold | Obligation on firing |
|---|---|---|
| Must-fix count not decreasing on one deliverable | from round 4 on, a round's must-fix count is equal to or higher than the previous round's | Stop patching before the next round. Reviewer and implementer report to the director, who runs a fundamental design / direction review (see below) |
| Findings confined to failure modes of a tool built during the task | 2 consecutive rounds | Stop; the director rules on whether the tool should exist |
| Change of the target or the verifier during a review round | 0 (freeze) | Change only at a round boundary. Evidence from a round that broke the freeze is void |
| Cumulative conversation round trips on one deliverable | 20 round trips | Close the conversation and escalate the judgment to the director with a summary |

- There is no fixed ceiling on must-fix rounds. The fundamental review
  re-examines the problem statement, the approach, and whether the deliverable
  or its direction should change; its outcome is recorded on the issue, and a
  change of user-visible behaviour or scope goes to the operator. Rounds then
  resume with the count carried forward.
- The counter's population is the deliverable, and **the parties cannot reset
  it**. Swapping the artifact, moving the verifier, or reopening the
  conversation does not return it to 0 (a swap at a round boundary is a
  legitimate change, but the count carries over). The director holds the
  running total and each round's must-fix count, and states them at dispatch
  and at the start of each round. **The ledger holder (the director) dispatches the review rounds
  personally**—once the ledger and the dispatch sit in different hands, the
  accuracy of the total depends on reconciling conversations. Counted per
  artifact, the M18 quagmire, where the verifier moved three times, still read
  as 1: a counter whose population moves is not a valve.
- Reaching a threshold is a valve by design, not anyone's fault. Escalation is
  an obligation, not a defeat. Precise in-round procedure such as permits and
  hash binding is no substitute for the reporting obligation—the better the
  procedure looks, the more legitimate staying inside the loop appears.
- Allocation of verification depth (not subjecting a throwaway tool to
  adversarial review) is governed by each agent's own global rules. It is not
  duplicated here.

Why: during the translation wave for issue #91 on 2026-08-24, must-fix rounds
on a throwaway merge script reached M18 (dozens of round trips, zero
deliverable progress, no escalation). Each round was locally faithful to the
discipline, and the only anomalies observable from outside were the round count
and the stalled result.
