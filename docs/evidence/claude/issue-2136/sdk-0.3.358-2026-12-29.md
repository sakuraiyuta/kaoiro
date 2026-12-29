---
title: Claude Agent SDK 0.3.358 bump
status: measured
last_updated: 2026-12-29
description: The dependency scope and native checks for the Claude Agent SDK 0.3.358 pin.
---

# Claude Agent SDK 0.3.358 bump

[Issue #2136](https://github.com/sakuraiyuta/kaoiro/issues/2136),
[Dependabot PR #1876](https://github.com/sakuraiyuta/kaoiro/pull/1876),
and the [Agent SDK bump checklist](../../../contributing/agent-sdk-bump.md).
Pin commit `e368a488fe475cfad0c697691f6066a4e825618e` on
`e150079fc15832358f4587f71cc4ad464ac41f5f`. High risk under
[ADR-0074](../../../adr/0074-standing-design-for-engine-pin-bumps.md).

## Versions

The SDK moves from 0.3.354 to 0.3.358 and the bundled CLI from 2.1.354 to
2.1.358. The target CLI reported `2.1.358 (Claude Code)` with native SHA-256
`b4867406bbf4053e627d466a46dde08b509962e4f0cd240deefc08ed440617d5`.

The [npm registry](https://registry.npmjs.org/@anthropic-ai%2Fclaude-agent-sdk)
published 0.3.358 on 2026-12-24 at 03:48:44 UTC. At selection on 2026-12-29 (03:49 UTC),
`dist-tags.latest` and `next` were both 0.3.358. Versions 0.3.355, 0.3.356
and 0.3.357 were published and superseded by the selected version.

## Dependency shape

- Both versions declare `@anthropic-ai/sdk >=0.93.0`,
  `@modelcontextprotocol/sdk ^1.29.0` and `zod ^4.0.0` as peers.
  The snapshot resolves them to 0.105.0, 1.29.0 and 4.4.3 in both versions.
- Both versions publish the same eight `exports` and require
  Node `>=18.14.0`. The same eight platform packages move to 0.3.358.
- The lockfile diff changes only the SDK importer, package and snapshots,
  and the eight matching platform packages. It preserves `@babel/runtime`,
  `standardwebhooks`, `@stablelib/base64` and `fast-sha256` from the base.
  The pin's offline frozen install passed with pnpm 10.20.0.

## Changelogs

Read every section from SDK 0.3.355 through 0.3.358 and CLI 2.1.355 through
2.1.358. The [SDK changelog][sdk] lists CLI parity in all four releases.
The [CLI changelog][cli] gives general bug-fix notes in 2.1.355–2.1.357.
CLI 2.1.358, verbatim from the changelog.

> Windows: Improved auto mode to check an `rm` in Git Bash whose target
> isn't written out, such as `cd out && rm -rf *`, instead of asking or refusing

## E1 to E4

The [fold premise harness](../../../../wrapper/claude-code/test/fold-premises/README.md)
ran on the pin in the network-disabled test class, Linux x64, Node 22.23.3
and UID 1001, with a fake Messages API. Isolated run
`fuji-e368a48-sdkfold-1229125214-9290.394a6901c46ca34c`.

| Harness file | SHA-256 |
| --- | --- |
| `probe.mjs` | `a7ca9892470987e44c49c69680f9d518fd13594cfa33fb5fde2ee9ed983e6969` |
| `seam.mjs` | `bbf7827080ff04116423b8789b374a719d353ff309a75dcffb6fd671ce4d7c54` |
| `checker.mjs` | `da79901013d581bcd85c2d56140684467835e21f321ff4aadf09a7ff589de1d8` |
| `judge.mjs` | `919e0ef3d863b0179d60cce22c9b0592ab709458147bf71335a33d386ee42807` |

The driver exited 0 with 55 PASS, 0 FAIL and 0 SKIP on the unmutated
expectation. It printed `ALL NEGATIVE CONTROLS BIT` and
`J0 and J1..J27 all PASS on the unmutated expectation`. The five scripted
schedules emitted `CLAUDE_SDK_CAN_USE_TOOL_SHADOWED` once each with the
harness's explicit bypass permissions setting.

## Checks

- [Pin CI run](https://github.com/sakuraiyuta/kaoiro/actions/runs/52444528821).
  The [draft PR](https://github.com/sakuraiyuta/kaoiro/pull/2137/checks)
  shows CI for the current head.
- In candidate CI, `wrapper (rest)` passed `test/remember_native.test.ts`
  in 5294 ms. That test checks the scope of remembered approvals with
  the bundled native CLI. [Candidate CI job][remember-ci].
- The native Haiku check passed 4 of 4 cases using a fake Messages API.
  The test command exited 0. The SDK emitted four warnings about the
  test's explicit bypass permission mode.
  Run `fuji-e368a48-sdkchecks-1229125527-83b1.3299e6247160cb8c`.
- Without a login, both probes exited 0, reported source `init` and
  returned the same five model rows.
  Base run `fuji-e150079-sdkbase-1229125527-bdbf.fdff65acbad854e7`.
  The candidate probe ran with the native Haiku check above.
- With a login, the release coordinator ran both probes and reported source
  `init` each time, with 15 model rows and 113 commands. The two results
  had zero changed rows. The probes did not send a model turn.

## Exit conditions

- X1 No. The pin passed the native checks with the existing product code
  and test claims.
- X2 No. The allowed lock scope and unchanged resolved peers passed the
  offline frozen install.
- X3 No. Every fold judgement passed, the controls bit and the harness
  needed no changes.
- X4 No. The one named change is a CLI permission decision before
  `host.ts`'s `canUseTool`. kaoiro relays the requests it receives.
  Runner archives target `linux-x64` and `darwin-arm64`, outside the scope
  of the Windows Git Bash change.
  Versions 2.1.355–2.1.357 name no changes in the four checklist categories.
  E1–E4 and candidate CI, including the native remembered-approval test,
  found no regression.
- X6 No. The selected version is the registry latest on selection and
  within 0.3.x.
- X7 No. The target engine is Claude Code.

## Release-note candidates and limits

The CLI's Windows Git Bash auto-mode change can affect approval prompts.
kaoiro publishes no Windows runner archive. Neither catalog comparison
yielded release-note changes.

The 2.1.355–2.1.357 notes only say “Bug fixes and reliability improvements”.
They leave the specific changes unknown. The Linux measurements leave
Windows Git Bash in auto mode unmeasured. The fake API checks leave live
model behavior unmeasured.

[sdk]: https://github.com/anthropics/claude-agent-sdk-typescript/blob/d4a2192f785bdfd1b2e7a0f561ce1ed2b4986b1f/CHANGELOG.md#03358
[cli]: https://github.com/anthropics/claude-code/blob/ff48a07d3757af172f872b73df0d97143f0330d9/CHANGELOG.md#21358
[remember-ci]: https://github.com/sakuraiyuta/kaoiro/actions/runs/52444971851/job/162236926877
