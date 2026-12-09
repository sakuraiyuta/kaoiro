---
title: Read Antigravity usage from agy usage for personal sign-in launches
status: accepted
date: 2026-12-09
related_adrs: [77, 78]
---

# ADR-0081 — Read Antigravity usage from `agy usage --json` for personal sign-in launches

## Status

Accepted for [issue #1340](https://github.com/sakuraiyuta/kaoiro/issues/1340)
by the operator's decision of 2026-12-09
([comment](https://github.com/sakuraiyuta/kaoiro/issues/1340#issuecomment-7546268178)).

## Decision

A wrapper whose runner declares `antigravity.auth: personal-sign-in` reads
`agy usage --json` in a background child process and publishes the result as
`ext.rate_limits` (`five_hour`, `seven_day`). [ADR-0078](0078-antigravity-over-acp.md)
had removed the earlier `/usage` probe, and ACP carries no quota
([antigravity-cli#1045](https://github.com/google-antigravity/antigravity-cli/issues/1045)),
so this command is the only source. Its field names are not documented by the
vendor, which relaxes the 2026-12-01 source condition from "a documented field
contract" to "a documented purpose and use from scripts": the reader checks the
output shape and publishes nothing when the shape differs.

The decision holds only under these conditions:

1. Personal sign-in only. A Cloud sign-in or ADC launch starts no read, and the
   runner already refuses a Gemini API key launch
   ([ADR-0077](0077-antigravity-authentication.md)).
2. The model-to-bucket mapping is an explicit rule: the exact bucket id and
   window of the model's own family, nothing when the model is unknown, and no
   borrowing from another family. A bucket id the rules do not know empties its
   family ([mapping contract](../evidence/antigravity/usage-rate-limits.md#mapping-contract)).
3. The read runs in the background after the wrapper starts and after each turn.
   The first input never waits for it.
4. It reads the account `agy acp` uses. Both commands use the default credential
   search and the wrapper passes no `--gemini-dir`
   ([measurement](../evidence/antigravity/agy-1.5.27-usage-read-2026-12-09.md#authentication-parity-with-agy-acp)).
   The pairing is checked on the children a runner-started peer launches when the
   read is first enabled in operation.
5. A change in the output shape publishes nothing instead of a wrong value.

No setting turns the read off; the runner's `personal-sign-in` declaration is the
switch ([wrapper configuration](../reference/configuration/wrapper.md)).

## Consequences

- Each read starts one `agy` process for about 4 seconds and writes one log file
  of about 14 KB that `agy` does not rotate. A peer reads at most once per 10
  minutes, and 30 minutes after a failure.
- A peer started without a model reports after its first turn starts, because
  `agy acp` starts per input and the model is unknown until `agy` reports it
  ([events reference](../reference/engines/antigravity-events.md)).
- The vendor's earlier replies on consumer plans concern `agy -p` and prompting
  `agy acp` from another agent, and none names `agy usage`. The operator's approval
  of personal sign-in ([ADR-0077 amendment](0077-antigravity-authentication.md#amendment-2026-12-01))
  and this decision rest on the revised Terms and FAQ.
