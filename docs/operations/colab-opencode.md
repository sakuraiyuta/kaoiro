---
title: Attended Colab OpenCode baseline
description: Rehearse a disposable runner, measure native model and permission outcomes, and retire the assignment and its credentials.
status: proposed
last_updated: 2026-12-05
---

# Attended Colab OpenCode baseline

Stage 1 prepares the pinned files and rehearses on an isolated CPU receiver.
Stage 2 spends compute units (CU) on one attended GPU assignment. It requires
separate approval and the operator's start signal. The [Unit B][b] baseline
provides the pinned setup for the follow-up checks in this guide. Use public
pinned inputs and synthetic prompts throughout.

## Before requesting compute

1. **Receiver owner, 5–10 minutes hands-on.** Provide a dedicated TLS test
   receiver, persistent disposable stores, a test room and its sole observer.
   Apply production-mode socket authentication on this instance. Set the
   receiver's runner token map to two fresh dedicated host/token pairs
   (CPU receiver and GPU stand-in), each token 32 random bytes in lowercase
   hex. Keep the CPU pair valid through the GPU retirement check.
   Keep operator, server signing and other host credentials on the receiver.
   The room scopes routing; the dedicated instance scopes runner authority.
   See [server configuration][server] and [runner configuration][runner].
2. **Director.** Record the landed [Unit A][a] SHA, Node version/digest,
   pnpm version from the checkout, frozen lock hash, release-shaped runner
   and wrapper paths/digests, OpenCode launcher and platform package
   integrities and resolved executable digest, Ollama archive and model
   digests, public synthetic repo SHA and the approved synthetic prompt.
   Build using the [runner distribution guide][install] and the [engine guide][engine]
   in the pinned checkout. Run
   `pnpm install --frozen-lockfile` then
   `pnpm --filter '@kaoiro/opencode...' build`. Keep the full runner release
   and wrapper workspace dependencies together on the ephemeral host.
   Record credential-free engine describe and runner discovery before pairing.
3. **Director.** Run `python3 scripts/test/colab-opencode.test.py` and the
   CPU controls below against the landed revision.
   A missing sender tool, changed turn attribution, config, fixture or build
   requires a new comparison against that revision. Leave delivery pending
   if A withdraws sending.
4. **Operator, 3–5 minutes.** Confirm landing order, included balance and
   expiry, current assignments, project and Unit B caps, permitted GPU
   shape, controller, receiver and data. Verify the independent account
   stop surface. On the controller, the operator runs
   `colab --auth oauth2 sessions` and completes browser consent.
   Run `colab version` and check local help, keyring access and read-only
   `colab sessions` and `colab usage`. Keep Manage sessions available for
   emergency release. Rehearse CLI file transfer with harmless bytes on the
   selected surface before transferring a credential. Google credentials
   stay on the controller. [CLI reference][cli], [Colab limits][faq].
5. **Director and operator.** Record the director’s separate Stage 2 approval
   and the attended operator’s start signal for the named L4. Include
   worst-case spend during
   rate discovery and teardown. Enter Stage 2 only with signed-off CPU
   controls, a known stop path and adequate headroom. If inputs or endpoint
   approval covers only the model baseline, record integrated B as pending.

### Private approval ledger

Fill these rows on the controller before allocation. Keep account-specific
values in the private run record. Refresh the meter immediately before start.

| Evidence | Record |
| --- | --- |
| Q97 and Q99 | UTC, CLI version, `sessions` exit and assignment count, `usage` exit, balance, aggregate CU/hour and assignment count. Record grant/expiry if displayed. |
| CU meter | Record meter precision and update lag separately, each with evidence or marked unresolved. Record the displayed decimals separately from the underlying precision. |
| Q98 and Q104 | Remaining project CU, B cap and deadline, allowed GPU, independent stop access, director approval and operator start time. |
| CPU rehearsal | Candidate SHA, runner and wrapper declarations, allow/reject counts, disconnect/Delete and fresh-join outcomes for each credential. |

### Spending record

Read the balance, assignment count, rate and UTC at allocation, each phase
boundary, shape change and release. Planning examples below use 3/5/12 CU
per hour for T4/L4/A100. Use the live rate; other assignments can inflate
the account-wide meter. Defer or use the conservative total. The B cap
for the selected L4 is 10 CU and 120 minutes including teardown, within
the 114 CU project cap and confirmed balance. Other shapes need their own
decision. Never buy more units for this run.

| Phase | Minutes | T4 CU | L4 CU | A100 CU |
| --- | ---: | ---: | ---: | ---: |
| Allocate, prepare and preflight | 20 | 1 | 1.67 | 4 |
| Load and native tool baseline | 45 | 2.25 | 3.75 | 9 |
| WSS joins and permission decisions | 40 | 2 | 3.33 | 8 |
| Collect, revoke and release | 15 | 0.75 | 1.25 | 3 |
| Total | 120 | 6 | 10 | 24 |

Admit work only when next-phase minutes **plus shutdown reserve** fit both
remaining wall time and `60 × remaining CU / actual CU per hour` (shutdown
itself consumes the reserve). At the planning rates, 6/3, 10/5 and 24/12
each fund 2 hours, including the final 15 minutes. With 4 CU at 5 CU/h, only
48 minutes remain,
insufficient for a 45-minute trial plus 15 minutes to stop. Release on unknown
rate, missing balance or scope mismatch. Keep elapsed × rate estimates separate
from final metered deltas. If precision or lag is unresolved, budget using
elapsed time at the live rate and protect the shutdown reserve even when
the display has not changed. Idle disconnect and maximum VM lifetime vary.

## Compare one task on the warm profile

Prefer the approved shared L4 assignment after B's functional checks
pass and both C members are ready, before the sender's first input.
Allow at most 12 minutes and 1.00 CU. The shared B+C+comparison cap is
177 minutes and 14.75 CU on L4. Apply [Spending record](#spending-record).
If the comparison lacks approval or room alongside C and the shutdown
reserve, leave it unattempted and use the handoff below. An unattempted
comparison can run on D's new member if D's window includes approval and
room for it. Loss of access, a failed safety check or an exhausted
comparison allowance during a trial goes directly to
[Release and retirement](#release-and-retirement).

Use the following first with the B helper and then as the first input to a
new runner-spawned OpenCode member with no launch prompt:

> Given LANTERN=amber and ANCHOR=jade, output only the value for ANCHOR.

For the direct call, verify the listener with `api["listeners"](url,
daemon.pid)` and pass the endpoint to `api["ollama"](endpoint, "chat",
request)`. Use a nonstreaming request with the pinned model tag, B's context
option and the exact text as its only user message. Require terminal
`done`. For the member, observe the first terminal result as the
authenticated operator. End the attempt on a route error or if a terminal
result is absent at its 120-second observation deadline. Interrupt the
member's current turn with its ordinary control if it is still active.

Record both outcome rows as exact answer (`jade` after trimming whitespace),
other answer, error, timeout or skipped. Record elapsed to the terminal
outcome or deadline for attempted routes and completed pairs as 1/1 or 0/1.
A normally returned different answer counts as an observed outcome.
Record the build, executable, model/layer digests, quantization, effective
context, GPU/driver/placement, request options, task and route differences.
Keep the device, effective context and loaded model fixed across the pair.
The normal member adds its persona and tool descriptors. Report these
outcomes for this task. Omit speed and overhead inferences from the observed
elapsed time. An attempted pair needs separate approval to repeat.

**Handoff.** After a complete, incomplete or skipped comparison, use the
same check. Verify both C members (or D's fault member) are idle and ready
and the remaining C or D fault work plus shutdown reserve fits the
authorized time and CU still available. If so, continue C's remaining
warm-up or start D's fault trial.
Otherwise go directly to [Release and retirement](#release-and-retirement).

## Prepare the host and the sender

Use an operator-owned ephemeral directory, restrictive umask and clean PATH.
Keep the trusted build, configs and pinned helper outside the allowlisted
synthetic worktree. Verify each downloaded artifact against an independently
recorded digest before extraction or execution. For example, in a reviewed
Python cell with absolute `helper` and `archive` paths:

```python
import os, runpy, subprocess, sys
api = runpy.run_path(str(helper))
def stage(*args):
    subprocess.run([sys.executable, str(helper), *map(str, args)], check=True)

stage("prepare", archive,
      "8eb99f9dd91c82f4c51a2c891415bfbdf07bd43f627d82514c47dfd613d2070f")
```

Extract the complete [Linux amd64 Ollama v0.40.19 archive][ollama] including
the CUDA libraries. Select the binary from `@opencode/cli-linux-x64@2.4.3`
with SHA-256 `a96b460eb050b92ae49ab6598d6652790870c8e211c325ad907f89ebd54ea184`.
The wrapper verifies this executable before starting ACP. Verify Node and
the other artifacts at their resolved paths. Select one model per series. The pinned Q4_K_M manifest digests are:

| Tag | SHA-256 of manifest |
| --- | --- |
| qwen3.5:9b (preferred L4) | `56671c2ab9385f9cfcb404638e32cd62d88e3501d44822208363c010179a3c90` |
| qwen3.5:4b (approved T4 fallback) | `d8b0f5e9760cd1682034f292d7ef72ec46f432149be0df7574bf2d6e92e38c04` |

1. **CLI controller, 3–5 minutes.** After spending approval, run
   `colab new -s NAME --gpu L4` for an approved L4 assignment only. Record GPU
   and rate immediately. Use the supplied driver. Record GPU type, driver,
   free/total MiB with `nvidia-smi` before load and sample during inference.
2. **Controller, 1–2 minutes hands-on.** Start Ollama using its verified
   binary. Save the returned process handle for shutdown. Wait for readiness
   and verify the owned listener before pulling the selected model. The helper
   requires Linux `ss -H -lntp` with PID visibility. An unexpected address,
   unknown owner or missing listener fails the stage.

   ```python
   api["clean_environment"]()
   url = "http://127.0.0.1:11434"
   settings = dict(OLLAMA_HOST="127.0.0.1:11434", OLLAMA_NO_CLOUD="1",
                   OLLAMA_CONTEXT_LENGTH="8192", OLLAMA_NUM_PARALLEL="1",
                   OLLAMA_MAX_LOADED_MODELS="1")
   env = {key: os.environ[key] for key in ("PATH", "HOME")}
   daemon = subprocess.Popen([ollama, "serve"], env={**env, **settings},
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
   # Once the daemon is listening:
   stage("listen", url, daemon.pid)
   subprocess.run([ollama, "pull", tag], env={**env, **settings}, check=True)
   stage("baseline", url, daemon.pid, tag, manifest_digest)
   ```

   The baseline checks the tag digest and incremental content before the final
   stream event. It accepts one typed lookup, generates a fresh receipt, feeds
   it back as the tool result and requires it in the final answer. Capture
   tool capability from `/api/show`, actual context and full GPU offload from
   `ollama ps`, peak observed memory, truncation and every failed trial. CPU
   fallback, truncation or a missing receipt fails the baseline. Go directly
   to [release and retirement](#release-and-retirement).

### Unit A integration points

The [landed engine][engine] at `c46d0dcb` opens the initial ACP session
for the first turn and forks it for each later turn. A peer send requires
the active turn's native session ID in MCP `_meta["ai.opencode/sessionID"]`.
Each permission decision applies to the pending request for that turn.

- Runner config: approved `wss://…/runner`, unique `host_id`, one trusted
  `cwd_allowlist`, `capabilities: ["opencode"]`, one `external_engines` row
  whose command is absolute Node, built `wrapper/opencode/dist/index.js`,
  `--settings` and the absolute wrapper settings file. The wrapper derives
  its outbound `/wrapper` socket. Keep ACP on stdio and ToolHost on loopback.
- Wrapper settings: `executable`, `config`, `defaultModel: "local/coder"`
  and one `models` row with matching `value` and `display_name`. Native
  model is `local/coder`. Set `providers.local` with
  `package: "@opencode/ai/providers/openai-compatible"`,
  `settings.baseURL: "http://127.0.0.1:11434/v1"`, an inert local API key
  and `models.coder` containing the exact tag as `modelID`, text input/output,
  tools enabled, context 8192 and the recorded output limit. Use a trusted
  cwd with reviewed project settings. No cloud credential or persona override.
- Record the native `agents.title.disabled` setting with the model and
  context. The initial T4 permission pair passed with default title
  generation. For the two-peer T4 profile, set
  `"agents": {"title": {"disabled": true}}` in the native config. After
  selecting this setting, the first trial stopped at an unmatched permission
  with no click. A subsequent trial specified the exact literal send in
  the prompt and passed allow and reject on the same receiver, then completed
  the two-peer exchange. Keep the prompt form with the result. When changing
  profiles, repeat both permission controls before the exchange or comparison.
- At 2.4.3 the native policy evaluator reads top-level **policies**. Order
  `provider.use` deny for resource `*`, then allow `local`. The wrapper checks
  explicit provider URLs for loopback. Verify native rejection separately:
  add a second test-only loopback provider, prove it works when permitted,
  then select it under the final policy and require refusal and zero backend
  requests. Restore the exact single-provider config and hash. [Pinned policy
  resolver][policy].
- Native **permissions** in order (action, resource, effect):
  `* / * / deny`, `execute / * / allow`, `kaoiro_send_to_agent / * / ask`.
  Use a real wrapper and OpenCode with a deterministic **loopback** provider
  in the CPU rehearsal. Compare joined synthetic persona bytes with the last
  private instructions file and require both its marker and a distinct
  pre-existing instruction marker in the actual provider request. Record
  counts/hashes only. Rehearse allow and reject at the effective cwd; repeat
  on changed pins. A fixture sender cannot establish GPU acceptance.

## Pair, observe and retire

1. **Prepare a CPU receipt observer.** Use the same pinned OpenCode binary
   and production wrapper on the receiver runner. The package's ACP test
   fixture cannot satisfy the executable hash check. Point the observer's
   model at a dedicated loopback provider that returns a fixed final text
   with no tool calls. Give this member a distinct synthetic persona marker.
   In its provider, inspect the newest user message on the main request
   (identified by its synthetic system marker), and record just the matching
   fresh `B-` + 32-hex nonce. Conversation history can repeat earlier nonces.
   Count actual receipts, including duplicates, over the full trial window.
   Confirm one allowed receipt and zero outgoing peer replies. The observer's
   assistant text stays local. Count server notices separately.
2. **Pair, 4–8 minutes.** Open the operator dashboard before starting the
   runner and observe its registration and engine catalog there. First run the real runner directly with absent
   and then valid-format wrong token at the same host ID. Require unauthorized
   channel join and no registration; stop and reap both (a refused join can
   retry). Supply only the dedicated pair for the positive run. Both surfaces
   use the same anonymous stdin boundary. Bind `args` to
   `[url, daemon.pid, node, node_sha, runner_entry, entry_sha, config, config_sha]`.
   Use the release's `dist/kaoiro.mjs` and reviewed independent hashes.
   For the CLI, create a fresh 0700 directory on the VM outside the
   checkout and Drive. Use `colab upload -s NAME LOCAL REMOTE` to place an
   owner-only controller file at a previously absent name inside it. Execute
   a value-free cell in the same kernel. Set `REQUEST_TIMEOUT=120` in the
   controller environment for every `colab exec` to allow time for the kernel
   WebSocket handshake. For short cells, pass `--timeout 30` for the idle
   output limit. Choose each exec's wall-clock deadline within its phase,
   reserving time for release. Record the interval in `colab.log` from kernel
   client start to `Websocket connected`, or mark the connection unobserved.
   CLI 0.8.0 can print `Connection was lost.` to stderr and remain running.
   On that message, a deadline, or a nonzero exit, stop and reap the owned CLI
   child if still running. Go directly to
   [release and retirement](#release-and-retirement) without resending the cell.

   ```python
   try:
       runner_process = api["launch"](helper, args,
                                     lambda: api["read_upload"](upload_path))
   finally:
       upload_path.unlink(missing_ok=True)
   ```

   Clean the exact staging names at both ends even after failed upload.
   If the VM is unreachable, use [release and retirement](#release-and-retirement). Keep the controller's retirement copy separate.
   Never put credentials in argv, shell, notebook globals, outputs or Drive.
   The helper rejects ambient runner credentials even when empty. The runner
   alone receives the dedicated token in its startup environment.

   **Browser fallback (operator-selected).** If the CLI is unavailable,
   obtain the operator's agreement before switching. Grant only the attended
   notebook access to the dedicated Secret for this handoff:

   ```python
   from google.colab import userdata
   def read_runner_secret():
       return userdata.get("BASELINE_RUNNER").encode()

   try:
       runner_process = api["launch"](helper, args, read_runner_secret)
   finally:
       input("In Secrets, disable access and delete BASELINE_RUNNER. "
             "Press Enter after verifying its removal.")
   ```

   Complete this UI step immediately, including on failure or interruption.
   The [Colab userdata API][userdata] exposes a read operation. The operator
   removes the dedicated Secret in the sidebar and verifies its absence.
   Retire receiver-side runner authorization during release.

3. **Exercise, 2–5 minutes hands-on.** Confirm runner registration, member
   wrapper join, effective model and ToolHost readiness on the authorized
   receiver. Before prompting run `stage("listen", tool_url, wrapper_pid)`
   with the observed base URL and PID, and recheck the Ollama listener. Use
   two fresh turns, different `B-` + 32-hex nonces and identical templates
   asking for one `send_to_agent` to the CPU member, kind `inform`. Confirm
   the pending native permission and choose allow-once or reject-once within
   the pinned deadline. Allow must yield one accepted send and one matching
   observer receipt. Reject must yield zero of both through teardown, at the
   same observation points. Record all destinations, duplicates, wrong fields
   and no-selection/no-permission cases. Outer execute completion alone cannot
   establish delivery. At most two pairs; require one complete comparable
   pair and retain the denominator. No tunnel, public port or keepalive.

## Two native peers on one GPU

[Unit C](https://github.com/sakuraiyuta/kaoiro/issues/1388) verifies a
request and response under the same conversation ID, consumed by the
original sender in its active turn. Use the functional Stage 2 result
and its passing profile from [Unit B](https://github.com/sakuraiyuta/kaoiro/issues/1386).
Confirm the pins, approved window, balance, receiver and independent stop
route in [Before requesting compute](#before-requesting-compute).

### Rehearse before allocating

Run the OpenCode CLI test that delivers a synchronous reply during an
inbound turn and the agent-common test for a missing and late reply.
Use the B CPU permission rehearsal to verify that an authenticated
operator sees the allowed inter-agent row, can distinguish it from an
assistant result, and sees no row from the refused operation. This is
the operator observation point for C. The B CPU receipt peer only receives
messages addressed to it and does not participate in C.

### Use the approved shared window

The [operator decision][c-budget] selects a shared L4 assignment. Add at
most 45 minutes and 3.75 CU for C. B and C together are capped at 165
minutes and 13.75 CU, including B's 15-minute shutdown reserve. An approved D
comparison adds its own allowance before release.

Apply the live-rate calculation in [Spending record](#spending-record)
to each leg and to the joint window. Confirm C's reviewed CPU controls and
operator readiness before B allocates. Continue only after the B functional
baseline and native allow/reject checks pass. Check that C and the shutdown
reserve both fit the time and CU still available. Keep the pinned Ollama
and runner. Budget 10 minutes for the member switch, 10 for denial, 20 for
the successful exchange and 5 for evidence.

After allocation, go directly to [Release and retirement](#release-and-retirement)
if a C prerequisite fails, a C trial fails or is incomplete, a C stage stalls,
access is lost, or a cutoff is reached. Skip all remaining workloads. A repeat
or separate C VM needs approval.

### Exercise both members

1. Stop the B GPU member and CPU receipt member through
   their lifecycle controls and confirm both disconnected. Keep their IDs
   in the retirement inventory. Retain the dedicated CPU runner pair for the
   retirement control. On the real GPU runner, spawn two new OpenCode
   members in the test room. Record the exact IDs, distinct child PIDs and
   ToolHost listeners using the same listener check as B. Confirm both
   members are ready. Keep B's single local Ollama model and
   `OLLAMA_NUM_PARALLEL=1`. Require the selected digest, effective context
   and full GPU offload before and after the exchange.
2. For an assignment that includes the
   [Unit D comparison](#compare-one-task-on-the-warm-profile), use it for
   the sender's first input and continue this step only if its handoff says
   to continue C. If no comparison was attempted, warm the sender with a
   short text request. Then warm the responder with a private, synthetic
   answer marker unique to this attempt. Ask it to acknowledge the marker
   and, when it receives a request from the exact sender ID, send a normal
   response in the same conversation with the incoming nonce and the marker.
   Use the [ordinary reply basis](../reference/inter-agent/send-and-wait.md)
   and preserve B's model and persona settings. Keep the answer marker out
   of the sender's inputs.
3. Ask the sender, using the exact responder ID and a new request nonce,
   to send one `request` using `send_to_agent` with
   `wait_for_response: true` and `timeout_ms: 240000`. Ask it to report the
   answer marker from the reply in its own terminal answer. In both trials,
   check the exact target and decide each native permission request within
   60 seconds. Select allow-once for the sender, then reject-once for the
   responder's actual pending send request. Verify one admitted request,
   zero admitted responses for that nonce and no successful sender answer
   containing the forbidden marker. A pending reply or matched failure
   notice is allowed. If a required permission prompt is missing by the
   cutoff or any negative-case check fails, go directly to
   [Release and retirement](#release-and-retirement).
4. After the negative case passes, repeat with new markers and approve
   both sends once. The exact two members must show one `request` and one
   `response` in the same conversation, and the sender's same turn must
   end successfully with the responder's marker. Count each logical outbound
   row once in the operator panes. The opposite pane shows the same row.
   Compare the direction, kind, nonce and conversation ID (the row has
   `data-cid`). Retain anomalous, late and duplicate rows. A send ack or
   an outer completed tool alone cannot prove the round trip. If native
   inference or reply waiting stalls, or the round-trip evidence fails
   validation, go directly to [Release and retirement](#release-and-retirement)
   and record the observed boundary. The exchange demonstrates completion
   under this profile and single configured Ollama slot.

Follow [Release and retirement](#release-and-retirement) for every member
in the inventory, including the stopped B members. B and C both require
release and retirement evidence for the assignment. Keep attempt outcomes
and scrubbed receipts associated with the build SHA. Do not export raw
inputs, runner credentials or transport frames.

## Release and retirement

After allocation, enter this procedure on completion or **any stop condition**:
a failed or incomplete baseline or permission trial, a CLI or required-stage
timeout, lost access, a budget cutoff, or a failed safety check. Skip
further workloads on a stop condition. For a comparison observation
timeout, use the [comparison handoff](#compare-one-task-on-the-warm-profile).
If allocation status is uncertain, check Manage sessions for the named VM.

CPU rehearsal only: before stopping the test member, copy its minted
`server_token` from the private launch JSON to a fresh 0600 file in an
owner-only directory. Never export the GPU member credential.

1. Stop all disposable members and retained runner/daemon handles
   (`api["stop"](child)`). Check owned processes and sockets and observe
   disconnection. If this step stalls, proceed immediately to VM release.
2. Release the named VM with `colab stop -s NAME`. If the CLI, member stop or
   any preceding cleanup fails, use Manage sessions to terminate it immediately.
   Independently verify the VM is absent in Manage sessions. Reread
   `colab sessions` and `colab usage`; record exits, UTC, rate and balance.
   An exec timeout, lost connection or stop acknowledgment cannot confirm
   release. If the VM still appears or release is uncertain, keep the
   operator engaged until release is confirmed and reconcile any meter lag.
3. Delete each exact disconnected member and require its `delete_agent`
   acknowledgment. If the VM was lost, stop the CPU peer, observe disconnect
   or fence only the isolated receiver. For every retirement, remove the GPU
   host pair and restart the isolated receiver with its stores and CPU pair. In the CPU rehearsal, verify the saved
   member token fails a fresh join, then dispose of the copy. Verify the
   retired runner is refused and the retained CPU runner registers.
   Stop the probes, retire remaining CPU credentials and clean staging files.
   Record any unresolved identity or charge for the operator.

Export only UTCs, public pins, GPU and model parameters, CU observations,
counts, synthetic nonces, phase outcomes and scrubbed status codes. Keep raw
notebook history, headers, launch files, IDs, endpoint and account details
private. Leave acceptance pending until the paid trial and retirement checks
both have evidence.

## Fault recovery

[Unit D](https://github.com/sakuraiyuta/kaoiro/issues/1389) checks that
faults are visible and an explicit Restore can open a fresh session.
Use the pinned passing baseline for native GPU observations and complete
the CPU regressions before the native fault assignment. The
[OpenCode session contract](../reference/engines/opencode-acp.md#sessions-and-tools)
defines the fresh Restore behavior.

### Confirm the fault boundaries on CPU

Run the OpenCode CLI fault tests and runner supervisor tests in the
isolated test environment. Require an error result after partial ACP
output and an active-turn error attempt inside the wrapper when WSS is
dropped and the receiver stays offline. Verify the external receiver's
observation independently. A temporary reconnect may deliver a deferred
error. Check refusal and invalid ToolHost arguments with a valid
counterpart, and run unexpected exit for plain unbound, candidate and live
external children. Verify fresh Restore's model and absence of old input.
These cases establish wrapper and runner behavior with fixtures.

For the system-RAM OOM procedure use a disposable Linux integration
environment with the real wrapper, pinned OpenCode and pinned CPU Ollama
with a small pinned local model. First run the task successfully with
memory headroom.
Inspect the already delegated cgroup v2 leaf, verify the owned provider
tree is its only workload and verify `memory.max`, `memory.swap.max=0` and
`memory.events.local`. Keep the wrapper, receiver and an independent stop
outside the leaf. Repeat under a safe bounded leaf limit during the same
provider/model allocation. Require an `oom_kill` delta in that leaf and the
affected provider process's exit. Require a failed turn or disconnect
and zero admitted sends. Restore service under the initial limit and
require a healthy result with no replay of old inputs. Leave the OOM
check open if isolation, the counters or the actual fault are unverified.
A GPU VRAM allocation failure is a distinct case. Record it as unverified
under the approved RAM-only criterion. Use a window that covers the pinned
native retry policy. A fixture error or timeout cannot establish either OOM.

### Disconnect an active member and restore it

After C passes and its assignment is retired, use one separately approved
L4 fault window. The fault steps allow 78 minutes and 6.50 CU. D in total
allows 90 minutes and 7.50 CU including the comparison. Keep 18 minutes
for stop and confirmation. Apply the live-rate limit in
[Spending record](#spending-record) before each stage. Reuse the passing
native deny/allow evidence from B or C only if the effective profile,
policy, build and receiver evidence match.

After allocation, go directly to [Release and retirement](#release-and-retirement)
if the fault setup or a fault step fails, stalls or leaves incomplete
evidence, access to the VM is lost, or a cutoff is reached. Skip remaining
workloads.

Prepare a disposable CPU recipient on the isolated receiver using the B
procedure. Add it to the retirement inventory and spawn a GPU member. If
this assignment includes an approved, unattempted comparison, follow the
[comparison procedure](#compare-one-task-on-the-warm-profile) for the GPU
member's first input and continue only if its handoff directs you to do so.
The fault trial establishes its own baseline and outcome.

1. Complete a normal native prompt with a synthetic history marker. Record
   the member ID, effective model, owned wrapper/ACP PIDs, listener and
   a local fingerprint of the confirmed private recovery checkpoint. Submit
   a new send request aimed at the known recipient and wait for the genuine
   native permission request.
   If the request is absent at the step cutoff, the fault observation is
   incomplete. Go directly to [Release and retirement](#release-and-retirement).
2. Leave that request unanswered. The receiver owner stops only the
   dedicated receiver. On the VM verify the original wrapper and ACP
   child exit, the ToolHost closes and no automatic replacement starts
   before the receiver comes back. Record the last observable permission
   state before shutdown. Observe from the VM while the receiver is offline.
   If a replacement starts, or if either process or the ToolHost stays up
   or its shutdown is unconfirmed at the cutoff, go directly to
   [Release and retirement](#release-and-retirement).
3. Only after step 2 passes, restart the dedicated receiver with its
   existing disposable stores. If the recorded ID is disconnected, request
   explicit Restore. Otherwise go directly to
   [Release and retirement](#release-and-retirement). Require the same
   member ID, a new ACP process and distinct private checkpoint after one
   healthy new probe, the saved model and no old input replay. Retain the
   scope of each observation. A failed
   recovery or a fault recorded as success blocks acceptance. Go directly
   to [Release and retirement](#release-and-retirement) and retain the
   evidence for review. A fault recorded as success requires a reviewed
   repair.

On completion, follow [Release and retirement](#release-and-retirement)
for every recorded member. Report release and retirement, native and
fixture results and any case left open.

[a]: https://github.com/sakuraiyuta/kaoiro/issues/1384
[b]: https://github.com/sakuraiyuta/kaoiro/issues/1386
[cli]: https://github.com/googlecolab/google-colab-cli/tree/6045e34cd9b50319ab92e38e200ceaf411d8b96c
[faq]: https://research.google.com/colaboratory/faq.html
[install]: runner-install.md
[ollama]: https://github.com/ollama/ollama/releases/tag/v0.40.19
[policy]: https://github.com/anomalyco/opencode/blob/v2.4.3/packages/core/src/managed-policy.ts
[runner]: ../reference/configuration/runner.md
[server]: ../reference/configuration/server.md
[userdata]: https://github.com/googlecolab/colabtools/blob/4a3dea601e06c4acff67efde6988e273e2ee8034/google/colab/userdata.py
[engine]: ../reference/engines/opencode-acp.md
[c-budget]: https://github.com/sakuraiyuta/kaoiro/issues/1370#issuecomment-7423602887
