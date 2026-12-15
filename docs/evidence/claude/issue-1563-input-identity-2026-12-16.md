---
title: Claude input identity at a notification boundary
status: measured
last_updated: 2026-12-16
---

# Claude input identity at a notification boundary

[Issue 1563](https://github.com/sakuraiyuta/kaoiro/issues/1563) remains open.
The SDK can correlate sequential inputs that supply an ID. In the measured
wrapper path, neither the hook nor the result established the owner of a
peer input racing a Monitor notification. Keep the current fail-stop.

## Pin and method

Both probes used commit `c948afce92d5c67149fa11a6494d71b895d174f1`,
Node 22.23.3, Claude Agent SDK 0.3.347 and its CLI 2.1.347 (binary SHA-256
`4e4eea994ca6eb684ac161b897e1871aa286d900b57cd7a0a813c96cdc394fb9`).
Use isolated configuration and home directories and a scripted loopback
provider. Capture input keys, hook order and prompt IDs, frame types, both
input-ID fields and host completion callbacks. A frame's own `uuid` is a
different field.

## Sequential control

Pass two identical user texts to streaming `query()` with different UUIDs,
waiting for the first result before sending the second. Set
`includePartialMessages: true`. Repeat in a fresh session with
`--replay-user-messages`. The hook texts matched. The transcript UUIDs
and, with replay, the echoed user UUIDs matched the supplied values.

| Output | Frames | Both input ID fields matched |
| --- | ---: | ---: |
| Assistant | 4 | 4 |
| Stream event | 24 | 4 (first message_start only) |
| Result | 4 | 4 |

The top-level `user_message_uuid` and singleton `user_message_uuids`
identified the corresponding input. Substituting the other input ID
failed both comparisons.

## Collision through the wrapper

Use `runClaudeCli` with the real host and SDK and a loopback Phoenix
fixture. Keep the normal admission, priority and partial-message settings.
Start a Monitor, hold the final provider response of the preceding turn,
queue peer input X, release the Monitor, then finish the held response.
Observe the notification N with and without a tool call, once each.

- **Separate roots.** The SDK input iterator yielded X before the hook for
  N. The result for N preceded the hook for X. The prompt IDs differed.
  The wrapper stopped at N's result. A later SDK result did not settle X.
- **Fold.** The hook for N again followed the yield of X. After Bash ran,
  X's hook shared the prompt ID of N. The turn had two assistant frames.
  Its result carried the notification origin but did not establish the
  inclusion of X. The wrapper stopped at that result.
- **Stop control.** Send two identical instructions sequentially. Hold the
  second provider response and terminate the test wrapper. The two prompts
  had different IDs. The second input had no corresponding result.

In all three cases the outstanding input ended with `stream_eof` and
`started: true`. The ordinary producer in `wrapper/claude-code/src/host.ts`
(lines 1759 and 5525 at this pin) supplied no UUID on the six observed
inputs. The 11 assistant frames and six results carried neither input ID
field. Injecting an ID into a copy of a result broke the absence check.
No partial frames were observed with the normal wrapper configuration.

The collision probe did not inject client UUIDs. It cannot show how a
future producer that sets them would behave in a fold. Check hook-time
identity, result ownership and the no-result path separately on the next
pin. Later frame IDs alone cannot establish what was known at admission.
