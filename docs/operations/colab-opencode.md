---
title: Attended Colab OpenCode baseline
description: Rehearse a disposable runner, measure native model and permission outcomes, and retire the assignment and its credentials.
status: proposed
last_updated: 2026-12-05
---

# Attended Colab OpenCode baseline

Stage 1 prepares the pinned files and rehearses on an isolated CPU receiver.
Stage 2 spends compute units (CU) on one attended GPU assignment. It requires
a separate operator decision. This runbook covers the single-host experiment
in [Unit B][b]. A two-model conversation and fault campaigns belong to later
units. Use public pinned inputs and synthetic prompts throughout.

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
   and wrapper paths/digests, OpenCode launcher **and** platform package
   integrities and resolved executable digest, Ollama archive and model
   digests, public synthetic repo SHA and the approved synthetic prompt.
   Build using the [runner distribution guide][install] and the engine guide
   in the pinned checkout. At the candidate, run
   `pnpm install --frozen-lockfile` then
   `pnpm --filter '@kaoiro/opencode...' build`. Keep the full runner release
   and wrapper workspace dependencies together on the ephemeral host.
   Record credential-free engine describe and runner discovery before pairing.
3. **Director.** Run `python3 scripts/test/colab-opencode.test.py` and the
   CPU controls below after A stabilizes. Rerun against the landed revision.
   A missing sender tool, changed turn attribution, config, fixture or build
   requires a new comparison against that revision. Leave delivery pending
   if A withdraws sending.
4. **Operator, 3–5 minutes.** Confirm landing order, included balance and
   expiry, current assignments, project and Unit B caps, permitted GPU
   shape, controller, receiver and data. Verify the independent account
   stop surface. Browser: read Resources and Manage sessions. CLI: check
   the selected version, local help, private OAuth/keyring and read-only
   `colab sessions` and `colab usage`. Record CLI unselected if using the
   browser. Rehearse CLI file transfer semantics with harmless bytes on the
   selected surface before transferring a credential. Google credentials
   stay on the controller. [CLI reference][cli], [Colab limits][faq].
5. **Operator.** Approve a bounded pilot including worst-case spend during
   rate discovery and teardown. Enter Stage 2 only with signed-off CPU
   controls, a known stop path and adequate headroom. If inputs or endpoint
   approval covers only the model baseline, record integrated B as pending.

### Spending record

Read the balance, assignment count, rate and UTC at allocation, each phase
boundary, shape change and release. Planning examples below use 3/5/12 CU
per hour for T4/L4/A100. Use the live rate; other assignments can inflate
the account-wide meter. Defer or use the conservative total. Proposed B cap
is 24 CU within a proposed 114 CU aggregate and confirmed included balance.
Operator-approved lower limits apply. Never buy more units for this run.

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
from final metered deltas. Idle disconnect and maximum VM lifetime vary.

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
the CUDA libraries. Install the reviewed platform build of
`@opencode/cli@2.4.3`. Verify the actual binaries and Node at their resolved
paths. Select one model per series. The pinned Q4_K_M manifest digests are:

| Tag | SHA-256 of manifest |
| --- | --- |
| qwen3.5:9b (preferred L4) | `56671c2ab9385f9cfcb404638e32cd62d88e3501d44822208363c010179a3c90` |
| qwen3.5:4b (approved T4 fallback) | `d8b0f5e9760cd1682034f292d7ef72ec46f432149be0df7574bf2d6e92e38c04` |

1. **Operator, 3–5 minutes.** Select the approved browser runtime or run
   `colab new NAME --gpu=L4` for an approved L4 assignment only. Record GPU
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
   fallback, truncation or a missing receipt leaves GPU acceptance open.

### Unit A integration points

Use the engine guide in the landed checkout. The following fields reflect
candidate `7275699c` and must be rechecked after its send redesign.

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

1. **Prepare a CPU receipt observer.** On the receiver-side runner, copy
   A's `wrapper/opencode/test/fixtures/agent.mjs` to a new private directory.
   Record SHA-256 of the original. Prepend `#!` followed by the absolute
   value of Node's `process.execPath` and a newline. Import `appendFileSync`
   from `node:fs`. Immediately after `const text = params.prompt[0].text;`,
   insert the following in the copy, using a fresh absolute owner-only file.
   Verify the insertion point occurs once; chmod the executable copy to 0700
   and record its SHA-256. Set this copy as the CPU member's ACP executable
   using its fixture catalog (candidate default `local/first`). Use the default ordinary prompt branch.

   ```js
   for (const nonce of new Set(text.match(/\bB-[a-f0-9]{32}\b/g) ?? [])) {
     appendFileSync(receiptPath, nonce + "\n", { mode: 0o600 });
   }
   ```

   Define `receiptPath` in the trusted copy as that absolute path. Spawn the
   member into the test room. Confirm exactly one receipt for a known nonce
   and zero outgoing peer replies; its assistant text is local. Count server
   notices separately. Check reconnected members and their actual identities.
2. **Pair, 4–8 minutes.** First run the real runner directly with absent
   and then valid-format wrong token at the same host ID. Require unauthorized
   channel join and no registration; stop and reap both (a refused join can
   retry). Supply only the dedicated pair for the positive run. Both surfaces
   use the same anonymous stdin boundary. Bind `args` to
   `[url, daemon.pid, node, node_sha, runner_entry, entry_sha, config, config_sha]`.
   Use the release's `dist/kaoiro.mjs` and reviewed independent hashes. For
   browser Secrets, grant only this notebook access to the dedicated value:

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
   Receiver-side runner authorization is retired separately in step 5.

   CLI alternative: create a fresh 0700 directory on the VM outside the
   checkout and Drive. Use `colab upload -s NAME LOCAL REMOTE` to place an
   owner-only controller file at a previously absent name inside it. Execute
   a value-free cell through `colab exec -s NAME -f FILE` in the same kernel:

   ```python
   try:
       runner_process = api["launch"](helper, args,
                                     lambda: api["read_upload"](upload_path))
   finally:
       upload_path.unlink(missing_ok=True)
   ```

   Clean the exact staging names at both ends even after failed upload; delete
   the VM if unreachable. Keep the controller's retirement copy separate.
   Never put credentials in argv, shell, notebook globals, outputs or Drive.
   The helper rejects ambient runner credentials even when empty. The runner
   alone receives the dedicated token in its startup environment.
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
4. **Retire, 3–7 minutes.** CPU rehearsal only: **before stopping** the test
   member, extract just its minted `server_token` from its private launch
   JSON into a fresh 0600 file inside an owner-only directory. Runner cleanup
   removes the launch JSON on exit. Never export the GPU member credential.
   Stop both disposable members using their controls, then stop each retained
   runner/daemon handle with `api["stop"](child)`. Verify process and socket
   closure and the transition to disconnected. Delete the named runtime
   from Manage sessions or use `colab stop -s NAME`; independently confirm
   absence from active sessions and reread the account rate and balance.
5. Select each exact disconnected member in the dashboard, Delete and require
   the `delete_agent` acknowledgment. CPU rehearsal: try a fresh wrapper join
   using the old member token, require rejection/no registration, dispose of
   the copy. Remove only the GPU host pair from the isolated receiver map.
   Recreate that instance with its existing stores and retained CPU pair.
   From the receiver side, require the retired runner pair to fail a fresh
   join and the CPU pair to register. Stop/reap both probes. Retire remaining
   CPU credentials and remove the remaining temporary files.
6. **Runtime loss.** Use the independent account surface to delete the
   assignment immediately. Stop the CPU peer. Observe disconnect, or fence
   only the isolated receiver and restore it with preserved stores and the
   old GPU pair removed once VM release is confirmed. Finish the same deletion
   and fresh-join controls. Record unknowns and return to the operator if an
   identity remains live, a check fails, or the account still shows usage.

Export only UTCs, public pins, GPU and model parameters, CU observations,
counts, synthetic nonces, phase outcomes and scrubbed status codes. Keep raw
notebook history, headers, launch files, IDs, endpoint and account details
private. Leave acceptance pending until the paid trial and retirement checks
both have evidence.

[a]: https://github.com/sakuraiyuta/kaoiro/issues/1384
[b]: https://github.com/sakuraiyuta/kaoiro/issues/1386
[cli]: https://github.com/googlecolab/google-colab-cli/tree/a28eb1b4ffef286daaf5c8b1c6e04af4f20ed02a
[faq]: https://research.google.com/colaboratory/faq.html
[install]: runner-install.md
[ollama]: https://github.com/ollama/ollama/releases/tag/v0.40.19
[policy]: https://github.com/anomalyco/opencode/blob/v2.4.3/packages/core/src/managed-policy.ts
[runner]: ../reference/configuration/runner.md
[server]: ../reference/configuration/server.md
[userdata]: https://github.com/googlecolab/colabtools/blob/4a3dea601e06c4acff67efde6988e273e2ee8034/google/colab/userdata.py
