<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/logo/lockup-on-dark.svg">
    <img alt="kaoiro://agents" src="docs/images/logo/lockup.svg" width="520">
  </picture>
</p>

# kaoiro://agents

See what your AI agents are doing and who is waiting for your answer, on one
screen. **kaoiro://agents** is the web client for kaoiro, a system that runs,
watches and connects agents across computers.

![kaoiro://agents shows One waiting for permission to send a message and Two idle in the waiting room.](docs/images/agents.png)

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

In the picture, One wants to send Two a message. Choose **Look at it** under
**Waiting for you (1)** to read the request before you decide. Select an agent
to talk to it or read its replies. To see messages exchanged with other agents,
check **Messages between agents**.

The page follows your browser's language. Choose English or 日本語 in **Menu**
to switch. In the client that the server serves, the sign-in page and **Menu**
link to the legacy dashboard.

The legacy dashboard stays at `/index.html` until at least 2027-02-01 (JST).
It gets fixes for serious security problems only.

## Features

- **A desk for each team** — see its agents, choose a lead, and keep the
  current matter and its goal at the desk.
- **What waits for you** — one list brings together questions, permissions
  and other items that need attention, with stopped agents first.
- **Answer where you are asked** — read a question or tool request and respond;
  agents can also leave [questions for later](docs/reference/inter-agent/operator-questions.md).
- **Follow the work** — read what agents say they are working on at their desks
  and in their conversations, and their reports and work tables at the desks.
- **Conversations** — talk to an agent, attach files and read messages between
  agents. The legacy dashboard also has a merged timeline.
- **Notifications** — choose which events notify or sound while a page is
  open, and set up notifications with all tabs closed separately.
- **Phone or desktop** — use a narrow screen or install the client on a home
  screen. The interface has English and Japanese, light and dark.
- **Start and supervise** — choose a persona, host, engine and permissions;
  start, stop, restore or continue agents from the browser.
- **Multiple hosts** — runners on different computers bring their agents to
  the same screen ([deployment](docs/architecture/deployment.md)).
- **Five engines** — Claude Code, Codex, Antigravity, Grok Build and Muse use
  one adapter boundary ([engine contract](docs/reference/engines/adapter-contract.md)).
- **Personas** — choose a character with its own name, appearance and
  instructions, or add a [persona pack](docs/reference/personas/pack-format.md).
- **Roles and sign-in** — viewers watch; operators and admins can act. Sign in
  with a shared token, Google, GitHub or Nextcloud when offered, or approve a
  device for a client at another address.

## Try it on one computer

The trial is a package that is easy to set up and to remove. It runs on Windows,
Mac (Apple silicon) and Linux.

[Download the trial](https://sakuraiyuta.github.io/kaoiro/trial.html)
([日本語](https://sakuraiyuta.github.io/kaoiro/ja/trial.html)) lists what you need and how to start.
The [trial manual](docs/operations/trial-manual/en/README.md)
([日本語](docs/operations/trial-manual/ja/README.md)) leads you through each step.
When kaoiro://agents opens, choose **Start an agent** in the **Waiting room**.
Choose a persona and an engine, then select **Start**.

For daily work, see [Production deployment](#production-deployment). The next
section is for developing kaoiro.

## Install & Quick start

Requirements: Node.js 22 or later, [pnpm](https://pnpm.io/) (`10.20.0` is
specified in `packageManager`; installation through
[Corepack](https://nodejs.org/api/corepack.html) is recommended), and
Elixir (`~> 1.15`) with Phoenix.

Start the server, the legacy dashboard and the runner with source watching.
[Host configuration changes](docs/reference/configuration/runner.md#applying-host-configuration)
take effect when the runner restarts.

```sh
./scripts/dev.sh
```

This reads `server/.env` (`KAOIRO_CLIENT_TOKENS` is required), starts Phoenix
(:4000), the legacy dashboard (Vite on :5173, HMR), and the runner (`tsx watch`), and
stops them all with Ctrl-C. Start agents (wrappers) through the legacy dashboard's
"+ Launch" action ("+ 起動" in Japanese), which routes through the runner. For environment and token
settings or starting each component separately, see "Local development" in
[server/README.md](server/README.md).

### Commands

| Layer | Commands |
|---|---|
| wrapper (TypeScript, pnpm workspace) | `cd wrapper && pnpm test` / `pnpm typecheck` / `pnpm build` |
| runner (TypeScript) | `cd runner && pnpm test` / `pnpm typecheck` / `pnpm build` |
| legacy dashboard (Svelte, not a pnpm workspace member) | `cd dashboard && pnpm install && pnpm test` / `pnpm check` / `pnpm build` |
| device approval (independent Svelte package) | From `server/device-ui`, run `pnpm install --frozen-lockfile`, then `pnpm test` / `pnpm check` / `pnpm build` |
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
- **Client: Web front end (TypeScript)** — kaoiro://agents is maintained in
  [kaoiro-client.web](https://github.com/sakuraiyuta/kaoiro-client.web) and
  distributed with the server. The legacy dashboard is in `dashboard/`.
- **Runner: TypeScript / Node** (`@kaoiro/runner`, distributed as a
  self-contained tarball that requires Node).
- The TypeScript side is a pnpm workspace. The shared `@kaoiro/protocol`
  package contains envelopes, control messages, and state types.

### Target agents

The supported engines are **Claude Code**, **Codex**, **Antigravity**,
**Grok Build**, and **Muse**. Grok requires its CLI on PATH and uses a resident ACP host
([Grok reference](docs/reference/engines/grok-acp.md)). It supports attachments
and cold resume; model and effort choices depend on the host. Muse requires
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
