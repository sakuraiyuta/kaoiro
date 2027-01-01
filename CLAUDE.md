# CLAUDE.md

## Project

kaoiro — a system that visualizes the state of multiple CLI AI agents as characters.

## Responsibility boundary with the engines

In principle, kaoiro provides the foundation and functions that agents on
different engines need to work together.

- For a problem that an engine (CLI or SDK) already has without kaoiro, the
  response is limited to documentation and a warning to the user. Do not force
  a change of the engine's behaviour or restrict its features.
- The only exception is a problem that prevents or impairs an operation that
  kaoiro as a whole requires. It needs a measurement and the operator's
  approval.
- A problem that kaoiro causes is fixed in kaoiro.

This applies to design, implementation, review and docs.
[ADR-0086](docs/adr/0086-engine-responsibility-boundary.md) is the source of
truth: how to tell the two apart, the required operations, and what does not
count as a restriction.

## Stack

- Wrapper: TypeScript packages per engine. Claude Code uses the Claude Agent
  SDK, Codex uses app-server JSON-RPC, Antigravity hosts its CLI, and Grok Build
  and Muse host resident ACP. The seven bundled packages are `core`, `agent-common`,
  `claude-code`, `codex`, `antigravity`, `grok` and `muse` (ADR-0017/0032/0057).
  `opencode` is an opt-in external wrapper built from the workspace.
- Server: Elixir / OTP + Phoenix.
- Client: Web (TypeScript). The bundled dashboard uses Svelte 5 + Vite
  (`dashboard/`). Device approval lives in `server/device-ui/`. Both are
  independent pnpm roots with their own locks.
- Runner: TypeScript / Node (`@kaoiro/runner`, the host-resident supervision
  layer — ADR-0023). The TS side uses a pnpm workspace (shared types in
  `@kaoiro/protocol`).

## Documentation

- Entry points: [docs/README.md](docs/README.md) (navigation by role) and
  [docs/architecture/overview.md](docs/architecture/overview.md).
- [docs/architecture/](docs/architecture/) — current structure and rationale, by topic.
- [docs/reference/](docs/reference/) — the source of truth for current contracts
  (protocol / configuration / engines / inter-agent / security / ui / storage / deployment).
- [docs/operations/](docs/operations/) — operator runbooks. Before changing
  the runner startup path or the wrapper turn lifecycle, check
  [high-risk-change-release.md](docs/operations/high-risk-change-release.md)
  to determine whether the change is high risk.
- [docs/release/](docs/release/README.md) — one note per production release;
  whoever prepares a production release writes it.
- [docs/evidence/](docs/evidence/) — dated measurement records.
- [docs/contributing/](docs/contributing/) — change procedures. For document
  placement, see [documentation.md](docs/contributing/documentation.md).
  For the rule requiring issue numbers in documents to link to their GitHub
  issues, follow [Documentation writing rules](docs/contributing/documentation.md#writing-rules).
- [docs/specs/](docs/specs/) — old specs. The retained pages are personas /
  agent-operations / protocol-external-human (provisional); the others are
  stubs pointing to their new locations
  ([ADR-0060](docs/adr/0060-documentation-taxonomy-and-migration.md)).
- [docs/plans/](docs/plans/) — implementation plans by phase.
- [docs/open-questions/](docs/open-questions/) — unresolved questions.
- [docs/adr/](docs/adr/) — architecture decision records.
- [docs/reference/engines/claude-events.md](docs/reference/engines/claude-events.md#commands-for-manual-verification-canusetool-firing-boundary)
  — the boundary of the commands usable for manual verification of the broker path.

## Commands

- wrapper (TypeScript): `cd wrapper && pnpm test` / `pnpm typecheck` /
  `pnpm build` (fan-out shim for eight packages).
- runner (TypeScript): `cd runner && pnpm test` / `pnpm typecheck` /
  `pnpm build`.
- dashboard (Svelte): `cd dashboard && pnpm test` / `pnpm check` /
  `pnpm build` (run `pnpm install` separately because it is outside the workspace).
- Device UI (Svelte): `cd server/device-ui` and run `pnpm install
  --frozen-lockfile`, then `pnpm test` / `pnpm check` / `pnpm build`.
- server (Elixir/Phoenix): `cd server && mix test` / `mix format` /
  `mix phx.server`.
- Start all layers for development: `./scripts/dev.sh`.

## Branch strategy

Use the integration branch `develop` because agents' permission gates
block Git operations targeting `main`.

| Branch | Role | Who may update it |
|---|---|---|
| `main` | Release / stable branch | **Operator only** |
| `develop` | Integration branch; default branch; CI runs here too | Agents allowed |
| `issue-NNN-*` | feature branch | Agents allowed |
| `gh-pages` | Published landing page (GitHub Pages branch deploy) | **Director only**, after review |
| `issue-1035-site*` | Candidates for `gh-pages` | Agents allowed |

- Create feature branches from `develop` and merge them back into `develop`
  with a **fast-forward merge**. Agents may automate these steps.
- The **operator manually** merges `develop` → `main` at each milestone.
- Use `develop` as the worktree base.
- `gh-pages` holds only the static site, and a push publishes it at once
  ([issue #1035](https://github.com/sakuraiyuta/kaoiro/issues/1035)). Prepare
  a change on `issue-1035-site` or a numbered `issue-1035-site-vN`, an
  exception to `issue-NNN-*`: it starts from the `gh-pages` tip and never
  lands on `develop`. When a rejected candidate added large files, start a
  new numbered branch instead of committing on top, so those files never
  reach `gh-pages`. Review binds to the commit and tree SHA, and the director
  fast-forwards `gh-pages` only when its tip is still the recorded base and
  the tree matches. Never force push it.

### Remotes

GitHub (`origin`) is the source of truth. Preserve the pre-publication
self-hosted Gitea repository as a read-only archive, unchanged (operator
decision, 2026-09-01). If a clone still has a `gitea` remote, do not remove
it or push to it. Branches from the old lineage are incompatible with the
current history; do not mix fetch sources.

## Language

As a rule, write artifacts that remain in this repository in **English**
(because it is read in English as OSS): commit messages (subject:
`type(scope): summary`, body also in English), issue / PR titles, bodies,
and comments, specs / plans / ADRs under `docs/`, code comments, test names,
and log messages. When editing an existing Japanese document, you may
translate the sections you change into English; a full rewrite is not
required. Exceptions are places where Japanese itself is the specification,
such as `docs/specs/personas.md`, the Japanese UI tables under
`dashboard/src/lib/i18n/ja/` and `server/device-ui/src/lib/i18n/ja/`
(and their `ja.ts` table), the Japanese trial manual
(`docs/operations/trial-manual/ja/`), and the Japanese landing page
(`ja/index.html` on `gh-pages`). Conversations with the operator and
inter-agent messages follow the session's language setting (do not switch
these to English).

## Workflow rules

- Perform Git operations with user approval (operations on `develop` and
  its feature branches may be automated within the Branch strategy above).
- When updating task tables or progress in docs/plans/, also update
  `status` / `last_updated` in the frontmatter at the same time, so the
  frontmatter does not drift from the table.

## Multi-agent workflow

[docs/specs/agent-operations.md](docs/specs/agent-operations.md) is the source
of truth for operating rules when multiple agents work concurrently in the
same work tree (both implementers and dispatchers), regardless of engine.
The entry point for Codex agents is [AGENTS.md](AGENTS.md).
