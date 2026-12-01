---
title: Personal sign-in terms and native selection evidence
status: measured
last_updated: 2026-12-01
---

# Personal sign-in

## Terms and FAQ

The [Additional Terms, Section 6(c)][terms] prohibit “sharing, pooling, or
reselling individual entitlements across multiple users.” The [FAQ][faq]
says “Running the unmodified Antigravity harness through its supported
interfaces is permitted” and includes ACP as an example. It also prohibits
“sharing, pooling, or reselling individual entitlements across multiple users”.
Recheck both sources when changing the supported CLI version. The terms page has no
revision date. See the [archived Section 6][archive] and the dated
[November 30 upstream answer][upstream].

| Source | Retrieved (UTC) | SHA-256 of raw response |
| --- | --- | --- |
| [Terms][terms] | 2026-12-01 10:29:49.121398 | `52ef076d93eb1d73e94cf4df0251e29623465fd9c7778bc84ae2097f0842c3fa` |
| [FAQ][faq] | 2026-12-01 10:29:49.654118 | `0f160e4ea28868e777ce9a44adec0ba48647478651d4cec585e877cb10f4afc9` |

[terms]: https://antigravity.google/terms
[faq]: https://antigravity.google/docs/faq/
[archive]: https://web.archive.org/web/20261201050552/https://antigravity.google/terms
[upstream]: https://github.com/google-antigravity/antigravity-cli/issues/1802#issuecomment-7276404256

## Empty profile on Linux (2026-12-01 UTC)

The official CLI reported version 1.5.21. Each run had a fresh home, an
empty initial environment, no host home or session bus, and the CLI mounted
read-only. The test supplied HOME and PATH and did not inspect credentials.

| Input | Observed result |
| --- | --- |
| `agy models` | Exit 1 after 726 ms, empty stdout. Stderr requested sign-in. |
| `agy acp`, then ACP `initialize` and `session/new` | Initialization succeeded (133 ms). Session creation returned error -32000 (57 ms), “Authentication required”. No session for a prompt. Exit 0 on EOF. |
| `agy -p /hooks --add-dir /home/test --add-dir /custom --output-format json`, stdin closed | Stderr reported authentication required. An external 30 s timeout exited 124 after 30.04 s. |

The wrapper runs that hook check before opening ACP and can report
`antigravity_hooks_refused:timeout` when login is missing. Check sign-in
with `agy models` first. A separate control ran the runner CLI with the
personal declaration, forwarded its supervisor launch configuration to the
wrapper CLI, and substituted the server links. The runner registered the
16-entry snapshot; the wrapper returned the hook timeout after 30.038 s.
The CLI, catalog probe, hook check and wrapper host used their normal paths.

These empty-profile measurements do not establish
personal/Cloud precedence, paid model access or the billing destination.

## Signed-in and mixed profiles on Linux (2026-12-01 UTC)

Tested agy 1.5.21 and kaoiro commit
`13cac02aea129b9119bd8e0cc94e5a3b5fe7031f`. The operator completed
Google OAuth in the official CLI using a dedicated home inside the same
isolated environment used by the runner and wrapper, and reported 20 model
rows from `agy models`. The personal-only run exposed that home to the CLI
with no Cloud credential mount or explicit Cloud authentication variables.

| Start (UTC) | Operation | Observation |
| --- | --- | --- |
| 15:49:54 | Personal-only runner startup, supervisor spawn and wrapper turn, using the same server-link substitutes as the empty control | The startup probe registered 21 entries including the account-default choice. The test compared the ordered model IDs and display names with the 16-entry pinned snapshot and found them different. One prompt yielded a successful ACP result containing the requested marker in 9.574 s. First attempt, exit 0. |
| 15:50:28 | Same signed-in home with the runner's Antigravity service-account key mounted read-only at the default ADC path; no explicit ADC markers | `agy models` returned 20 rows (exit 0). With `agy acp`, initialization succeeded in 123 ms and session creation in 1.811 s. No prompt was sent; ACP exited 0 on EOF. |

The isolated personal profile supported a live catalog and one completed
turn. The mixed-profile observations do not identify which credential the
CLI selected. Billing destination and quota consumption were unobserved in
both cases.
