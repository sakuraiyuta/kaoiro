---
title: Antigravity CLI usage and rate limits evidence
description: Measured `/usage` response fields and the current Antigravity rate-limit mapping contract.
status: provisional
last_updated: 2026-11-06
related: [antigravity-adapter]
---

# Antigravity CLI usage and rate limits evidence

## Measured response

On `agy` 1.2.14, `agy -p /usage --output-format json` completed successfully
with a `command.name` of `usage`. Its response contains `command.data.groups`,
each with `buckets`. A bucket provides an `id`, `window`,
`remaining_fraction`, and `reset_time`. The measured families are `gemini-*`
and `3p-*`; windows are `5h` and `weekly`.

On `agy` 1.4.7 (observed 2026-10-24, issue
[#725](https://github.com/sakuraiyuta/kaoiro/issues/725)) the response gains a
third group, "Gemini 4 Argon", with a bucket `gemini-argon-wtu-weekly` whose
`window` is `weekly`. It shares the `gemini-` prefix and the window of the
`gemini-weekly` bucket but has its own quota, so it must not supply
`seven_day` for an ordinary Gemini model. The current three-group structure
is recorded in [the 1.5.1 evidence](agy-1.5.1-usage-groups-2026-11-05.md).

No account-specific output is retained here. The raw live response contained
quota values and is intentionally not checked in.

## Mapping contract

The usage reader (`wrapper/antigravity/src/usage_reader.ts`,
[ADR-0081](../../adr/0081-antigravity-usage-read.md)) maps the output of
`agy usage --json` ([1.5.27 measurements](agy-1.5.27-usage-read-2026-12-09.md))
onto `ext.rate_limits`:

- A bucket is chosen by its exact id and its expected vendor window, never by
  group name or description. A model whose slug starts with `gemini-` uses
  `gemini-5h` (`5h`) and `gemini-weekly` (`weekly`); `claude-` and `gpt-` use
  `3p-5h` and `3p-weekly`. A `gemini-` slug that contains `argon`, an empty
  model and any other prefix get no window. There is no other-family fallback:
  a model never uses a bucket of another family.
- `5h` maps to `five_hour`; `weekly` maps to `seven_day`. Each window is
  reported on its own when the other is absent.
- `utilization` is `clamp(1 - remaining_fraction, 0, 1)`.
- `reset_time` maps to Unix-seconds `resets_at` only when
  `remaining_fraction < 1`. For unused buckets the timestamp moves with each
  run, so it is not an active reset deadline.
- A bucket id outside the four above empties the family of its group, or both
  families when the group holds no known id or ids of both. An account whose
  plan adds a bucket therefore shows nothing for that family until the mapping
  is extended. Earlier versions gave Argon its own `gemini-argon-wtu-weekly`
  bucket on a paid plan.
- A bucket with a window that does not match its id, a fraction outside 0..1,
  or an unparseable `reset_time` is dropped alone. Both buckets that share an
  id are dropped. A shape the reader does not understand (not JSON, `status`
  other than `SUCCESS`, `num_turns` other than 0, another command, a group that
  is not an object or whose `buckets` is not an array) drops the whole table.

## Process observation correction

An earlier draft interpreted CLI log messages about language-server
initialization and an updater check as proof that `/usage` starts descendant
OS processes, then recommended detached process-group signaling. Those log
messages did not establish process ancestry. The bounded process measurement
in [issue-384-probe-stop-2026-10-03.md](issue-384-probe-stop-2026-10-03.md)
observed no child process at either PID-targeted SIGKILL point and no child at
the successful invocation's completion. The current design therefore signals
the checked probe PID and waits for the child's `close` event. Re-measure this
behavior when the CLI binary changes.
