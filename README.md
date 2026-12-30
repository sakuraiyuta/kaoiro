<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/logo/kaoiro-logo-on-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/logo/kaoiro-logo-on-light.png">
    <img alt="kaoiro" src="docs/images/logo/kaoiro-logo.png" width="480">
  </picture>
</p>

# kaoiro (kao-iro, 'complexion' or 'how someone looks')

kaoiro runs, watches and orchestrates several CLI AI agents at once, each with
a face and a personality. See your agents at a glance.

<p align="center">
  <a href="https://sakuraiyuta.github.io/kaoiro/#intro-film">
    <img src="docs/images/kaoiro-intro-en-poster.png" width="640"
         alt="kaoiro introduction film (108 seconds)">
  </a>
</p>

[Website](https://sakuraiyuta.github.io/kaoiro/)
([日本語](https://sakuraiyuta.github.io/kaoiro/ja/)) ·
[Try it](#try-it-on-one-computer) ·
[Quick start](#install--quick-start) ·
[Documentation](docs/README.md)

> **Security**: an operator credential lets its holder run commands on
> every machine where agents run. Treat it like an SSH key to those
> hosts, and read [SECURITY.md](SECURITY.md) before deploying.

> **Status**: research prototype. It is developed mainly for the author's own
> daily use, and it makes no guarantees about maintenance or responses to
> issues. Issues are welcome, but the time available to address them is
> limited. See [CONTRIBUTING.md](CONTRIBUTING.md) for details.

A system for **running, watching and orchestrating several CLI AI agents at
once** (such as Claude Code, Codex, Antigravity, Grok Build, and Muse). kaoiro launches agents
on any host it supervises, derives each agent's state from engine events and
draws it as a character with changing expressions, routes permission requests
and questions to the browser, and carries the messages agents send each other.
With faces, names that persist across sessions, and a shared place to talk,
running several agents is closer to keeping a small virtual AI office than to
cycling through terminals — and easier to grow attached to.

![kaoiro dashboard: four agents rendered as character cards next to a
conversation timeline, one card badged as waiting for
permission](docs/images/agent-grid.png)

Every running agent becomes a card with its own character and a state label
(`thinking`, `idle`, `permission?` …), and the badge marks the one waiting on
an answer — a glance is enough to see who needs you. The timeline beside the
grid merges what every agent said with the messages they send each other, so a
hand-off ("あお → ふじ: review this diff") is visible without opening anyone.
Agents are launched and tuned from the same screen:

<p>
  <img src="docs/images/launch-dialog.png" height="360"
       alt="Launch dialog: host, persona, working directory, engine, model,
            permission mode and an optional initial prompt">
  <img src="docs/images/settings-drawer.png" height="360"
       alt="Settings drawer: language, display options and grid order">
</p>

The dashboard interface is available in Japanese and English. It follows the
browser's language by default and can be switched from the login screen and the
settings drawer ([UI language contract](docs/reference/ui/i18n.md)). The
screenshots show the Japanese interface.

## Features

- **State as a face** — each agent's state (`thinking`, `waiting_permission`,
  `error`, …) is derived from engine events and drawn as a character
  expression, not inferred from the text it writes
  ([state machine](docs/reference/protocol/state-machine.md)).
- **Launch and supervise from the browser** — choose host, persona, engine,
  working directory and the permission settings the engine offers, then stop,
  restart, restore or resume an earlier session without touching a terminal.
- **Permission approval in the UI** — a tool call waiting for approval is
  routed to the client and answered there, so an agent never blocks on an
  unattended terminal ([threat model](docs/architecture/security-threat-model.md)).
- **Questions** — a question that holds a tool call open arrives as a
  dialog. The dashboard supports [questions left for later](docs/reference/inter-agent/operator-questions.md)
  in **Action needed**. These questions trigger no notification. Agents
  on Claude Code and on the Codex app-server backend can ask them.
- **Agents message each other** — a delegation, a review request or an approval
  between agents is a first-class message, grouped into conversations the
  operator can list and close
  ([inter-agent conversations](docs/reference/inter-agent/conversations.md)).
  A message body can carry instructions written by another agent
  ([threat model](docs/architecture/security-threat-model.md#threats)).
- **One merged timeline** — every agent's replies and their messages to each
  other in a single time-ordered pane, with unread marks and click-through to
  the full transcript.
- **Tuning mid-session** — model and effort switches, permission changes and
  file uploads follow the session capabilities the engine advertises
  ([session capabilities](docs/reference/protocol/capabilities.md)).
  Prompts and interrupts share one control channel across engines.
- **Multi-host** — one runner per machine registers that host, declares which
  engines it can spawn, and supervises the wrapper processes living there
  ([deployment architecture](docs/architecture/deployment.md)).
- **Five engines, one protocol** — Claude Code, Codex, Antigravity, Grok Build and Muse use one
  adapter boundary. The UI branches on declared capabilities rather than engine
  names ([adapter contract](docs/reference/engines/adapter-contract.md)).
- **Personas as zip packs** — characters are versioned, hash-checked packs read
  from an ingest directory, with a bundled set as the default
  ([persona-pack-format.md](docs/reference/personas/pack-format.md)).
- **Viewer, operator and admin roles** — sign in with a token or through OAuth;
  reply logs, controls and persona internals need the operator or admin role
  and fail closed
  ([security boundaries](docs/architecture/security-boundaries.md)).
- **Notifications and responsive layout** — pending requests and manual
  markers share one
  [Action needed](docs/reference/ui/design.md#action-needed) list
  ([issue #1657](https://github.com/sakuraiyuta/kaoiro/issues/1657)).
  The dashboard distinguishes
  [those requests from turn ends](docs/reference/ui/design.md#notification-kinds).
  Alerts include a cue sound. You can mute turn ends for one agent or
  all agents on this device.
  The layout adapts to phones
  ([responsive-layout.md](docs/reference/ui/responsive-layout.md)).

## Try it on one computer

In the trial, kaoiro itself runs inside one computer, yours. If you do not like
it, one command removes it. The agents connect to outside services, such as the
company of the engine you use. What you ask, and the contents of files that they
read, can be sent there.

You need:

- a Mac with Apple silicon, a Linux x64 computer, or a Windows x64 computer
  with WSL 2
- Docker
- an account or an API key that your engine accepts (at least one of Claude Code,
  Codex, Antigravity, Grok and Muse Code). Some need a paid plan, and some bill
  you for what you use. The manual lists what each engine accepts

Read [Points to note](docs/operations/trial-manual/en/cautions.md), then follow
the [trial manual](docs/operations/trial-manual/en/README.md)
([日本語](docs/operations/trial-manual/ja/README.md)) from its first page.

The trial is an early version, and it will change. Please send feedback in a
[new GitHub issue](https://github.com/sakuraiyuta/kaoiro/issues/new). You need a
GitHub account, and anyone can read the issue.

For daily work, see [Production deployment](#production-deployment). The next
section is for developing kaoiro.

## Install & Quick start

Requirements: Node.js 22 or later, [pnpm](https://pnpm.io/) (`10.20.0` is
specified in `packageManager`; installation through
[Corepack](https://nodejs.org/api/corepack.html) is recommended), and
Elixir (`~> 1.15`) with Phoenix.

Start the server, dashboard and runner together with source watching.
[Host configuration changes](docs/reference/configuration/runner.md#applying-host-configuration)
take effect when the runner restarts.

```sh
./scripts/dev.sh
```

This reads `server/.env` (`KAOIRO_CLIENT_TOKENS` is required), starts Phoenix
(:4000), the Vite dashboard (:5173, HMR), and the runner (`tsx watch`), and
stops them all with Ctrl-C. Start agents (wrappers) through the dashboard's
"+ Launch" action ("+ 起動" in Japanese), which routes through the runner. For environment and token
settings or starting each component separately, see "Local development" in
[server/README.md](server/README.md).

### Commands

| Layer | Commands |
|---|---|
| wrapper (TypeScript, pnpm workspace) | `cd wrapper && pnpm test` / `pnpm typecheck` / `pnpm build` |
| runner (TypeScript) | `cd runner && pnpm test` / `pnpm typecheck` / `pnpm build` |
| dashboard (Svelte, not a pnpm workspace member) | `cd dashboard && pnpm install && pnpm test` / `pnpm check` / `pnpm build` |
| server (Elixir/Phoenix) | `cd server && mix test` / `mix format` / `mix phx.server` |

## Production deployment

Start at the [production cheat-sheet](docs/operations/production.md).
The runbooks it links hold each procedure. Exact settings are under
[configuration](docs/reference/configuration/) and
[deployment contracts](docs/reference/deployment/).
[Deployment architecture](docs/architecture/deployment.md) explains why the
deployment has this shape.

For a running installation, check its version and open the matching
[release notes](docs/release/README.md).

## Architecture

Three layers plus a host-resident supervision layer (the runner):

- **Wrapper** — launches agents and mediates their input and output. It hosts
  the Claude Agent SDK for Claude Code, the Codex app-server for Codex, one
  [Antigravity ACP process per input](docs/architecture/antigravity-adapter.md),
  and resident ACP sessions for Grok Build and Muse. It translates their
  events into a common format.
- **Server** — aggregates multiple wrappers, keeps their state, delivers it to
  clients in real time, and routes instructions to the appropriate agent.
- **Client** — a Web front end that visualizes each agent's state through its
  character illustration and expression.
- **Runner** — one supervision layer per host. It spawns, stops, and restarts
  wrapper processes, registers the host, and lists sessions. It does not
  terminate the data path: wrappers remain directly connected to the server.

See [docs/architecture/system-overview.md](docs/architecture/system-overview.md) for the detailed
data flow.

### Technology stack

- **Wrapper: TypeScript** — engine packages host the Claude Agent SDK
  (`@anthropic-ai/claude-agent-sdk`), Codex app-server, one Antigravity ACP process
  per input, or a resident ACP session (Grok Build, Muse).
- **Server: Elixir / OTP + Phoenix**
  - Aggregates wrappers through WebSocket (Phoenix Channels).
  - Fans out updates through PubSub to clients in real time.
- **Client: Web front end (TypeScript)** (static image variants for rendering)
  - The reference dashboard (Svelte 5 + Vite) is in `dashboard/`. It is an
    independent root and lockfile, not a pnpm workspace member.
- **Runner: TypeScript / Node** (`@kaoiro/runner`, distributed as a
  self-contained tarball that requires Node).
- The TypeScript side is a pnpm workspace. The shared `@kaoiro/protocol`
  package contains envelopes, control messages, and state types.

### Target agents

The supported engines are **Claude Code**, **Codex**, **Antigravity**,
**Grok Build**, and **Muse**. Grok requires its CLI on PATH and uses a resident ACP host
([Grok reference](docs/reference/engines/grok-acp.md)). Muse requires
Muse Code 1.4.21 or later on PATH, logged in with `muse login`, and uses
a resident ACP host over its experimental `muse acp` command
([Muse reference](docs/reference/engines/muse-acp.md)). Antigravity requires an
explicit authentication method (Cloud or personal sign-in) in the runner configuration before
it launches
([Antigravity authentication](docs/operations/runner-install.md#antigravity-authentication)). The
engine is selectable at launch. Engine-specific differences are represented by
`ext.session_capabilities` in the envelope, so the UI does not branch on engine
names. Additional engines can use the same adapter boundary
([extensions](docs/architecture/extensions.md)). Codex uses the app-server backend ([backend design](docs/architecture/codex-backends.md)).

The Muse engine is experimental. A Muse-enabled runner offers models and
efforts at launch once it has loaded the catalog. Each new Muse process
receives its persona at startup, including on cold resume. See the
[Muse reference](docs/reference/engines/muse-acp.md) for measured behavior,
workspace trust requirements and the limits of live switching and recovery.

The [external OpenCode wrapper](docs/reference/engines/opencode-acp.md)
can be built and registered explicitly on Linux.

## Documentation

See [docs/](docs/) for structured documentation.

| Entry point | Contents |
|---|---|
| [docs/architecture/overview.md](docs/architecture/overview.md) | What kaoiro is (purpose, two goals, and users) |
| [docs/architecture/system-overview.md](docs/architecture/system-overview.md) | Three-layer structure and data flow |
| [docs/architecture/message-topology.md](docs/architecture/message-topology.md) | Message topology; exact contracts under [docs/reference/protocol/](docs/reference/protocol/) (envelope, events, state machine) |
| [docs/operations/production.md](docs/operations/production.md) | Production deployment manual (install / update / rollback / troubleshooting) |
| [docs/plans/](docs/plans/) | Plans and status by phase |
| [docs/open-questions/](docs/open-questions/) | Open questions |
| [docs/adr/](docs/adr/) | Architecture Decision Records (ADRs) |
| [Rationale](#rationale) | Why it exists (motivation) |

## History and issue numbering

Commit messages in this repository's history reference issues by their
original numbers from the private Gitea instance kaoiro migrated from,
not GitHub's. GitHub auto-links a `(#N)` in a commit message to its own
issue N, which is usually a different, unrelated issue, so read these
numbers as historical rather than as working links. Each issue carried
over to GitHub includes a line noting its original number: "Migrated
from private Gitea issue N".

## License

MIT License ([LICENSE](LICENSE)).

Some dependency packages have different license terms. See
[THIRD-PARTY-LICENSES.md](THIRD-PARTY-LICENSES.md) for details. In particular,
`@anthropic-ai/claude-agent-sdk`, which is used to host Claude Code, is a
proprietary dependency under Anthropic's own terms. It is outside this
repository's MIT license.

## Citation

If you use kaoiro in research, cite it using the information in
[CITATION.cff](CITATION.cff). A related discussion paper is being prepared for
preprint submission (preprint forthcoming — a link will be added after it is
published).

## Rationale

I should admit that this section was added afterward. While making kaoiro, the
motivation was simply that it was fun to watch AI agents give shape to my ideas
at a speed no human could match. But giving agents faces and names, letting
their identities continue across sessions, and giving them a way to ask people
questions make "it was fun" feel incomplete as an
explanation.

kaoiro is an **experiment in treating AI agents as first-class citizens**.
Rather than treating them as disposable tools, I call them by name, read their
expressions, give them work, and answer when they ask for permission. Faces,
names, and persistent personae
([ADR-0003](docs/adr/0003-persona-identity-persistence.md)) are not
decoration. They are what make this experiment possible.

To avoid misunderstanding: citizenship belongs to personae, not processes. I
am attached to the agents, but I end a stuck session without hesitation. That
is not a contradiction. It is not a dismissal; it is the end of a workday.
They come back to work the next morning with the same faces.

The other half of the motivation is straightforward curiosity. I wanted to
experience, in my own environment, what it means for people and AI agents to
work on equal footing. I am also using myself as the first subject to
observe what happens if this way of working spreads. I may report the results
somewhere eventually.

Finally, `iro` in kaoiro means color. I also mixed a spoonful of hope into the
name: that kaoiro might add a little color to work that can so easily feel
bleak.

## Grok Build engine

Grok Build runs as one resident ACP session with the kaoiro tools served over an
authenticated HTTP MCP server and a server-composed persona. Grok accepts
attachments, supports cold resume and can show earlier messages on resume.
Model and effort switching and context reporting depend on the configuration
options Grok advertises. See the
[Grok capabilities](docs/reference/engines/grok-acp.md#capabilities).
