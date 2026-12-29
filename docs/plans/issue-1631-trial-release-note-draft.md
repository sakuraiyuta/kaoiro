---
title: Release note draft for the next standalone trial
description: Text for the trial's release page, and the part for the production release note.
status: draft
last_updated: 2026-12-30
---

# Release note draft for the next standalone trial

The trial has its own release on GitHub (`trial-vYYYY.MM.DD.N`), and
[docs/release](../release/README.md) holds production releases only. So there
are two texts:

- [For the trial's release page](#for-the-trials-release-page): replaces the
  two lines that `publish-trial.yml` writes there. Its links are absolute,
  because the page is outside the repository.
- [For the production release note](#for-the-production-release-note): copy it
  into the note of the release that the trial is built from.

Delete this file once both texts are in place.

## Before you publish

Publish the text for the release page only when both of these hold:

- the Linux and Mac cells of `What we checked` hold the results of the
  acceptance, and no `<...>` is left;
- each paid method that the text names passed its check: the Claude Console
  sign-in, and the API keys of Codex, Grok and Muse Code.

For each of these four that failed or was not run, change the text as follows.
Setup still offers the method.

1. In the engine table, write `Not confirmed in this version` in that engine's
   `Pay as you go` cell.
2. Above the table, replace `Use each engine with your plan or account, or pay
   as you go` with `Use each engine with your plan or account. Some can also be
   used pay as you go`.
3. In `What changed since the version before this one`, replace `Each engine`
   in the line on pay as you go with the names of the engines that passed.

## For the trial's release page

**kaoiro trial: choose from five engines**

kaoiro runs several AI agents at the same time and shows how each one is doing
as the expression of a character. The trial runs inside one computer, yours. If
you do not like it, one command removes it.

This trial is an early version, and it will change. We plan to keep improving it
based on your feedback. Please send it in a
[new GitHub issue](https://github.com/sakuraiyuta/kaoiro/issues/new). You need a
GitHub account, and anyone can read the issue.

**What you can do**

- Choose from Claude Code, Codex, Antigravity, Grok and Muse Code. One is enough
  to begin.
- Use each engine with your plan or account, or pay as you go:

  | Engine | With a plan or an account | Pay as you go |
  | --- | --- | --- |
  | Claude Code | A paid Claude plan | A Claude Console account |
  | Codex | A ChatGPT plan that includes the Codex CLI | An OpenAI API key |
  | Antigravity | A personal Google account | A Gemini API key (free tier not confirmed) |
  | Grok | A Grok account | An xAI API key |
  | Muse Code | A Meta account and a Muse Code subscription | A Meta API key |

- Let one agent ask another and tell you the answer.
- Follow the setup in English or Japanese. On Windows, start it with a
  double-click.

**What changed since the version before this one (`trial-v2026.12.18.1`)**

- Setup offered only Claude Code before, in English. It now asks about each of
  the five engines on its own page, with a way back, in English or Japanese.
- Each engine can now also be used pay as you go, with a Claude Console account
  or an API key.
- On Windows, you can start the trial with a double-click.
- In the dashboard, the launch dialog lists Claude Code as `Claude Agent`, and
  the page of each agent says that it is an AI agent.
- The dashboard and the server have many other changes since then. The
  [release notes](https://github.com/sakuraiyuta/kaoiro/blob/develop/docs/release/README.md)
  list them.

If you have the version before this one, you can
[change to the new version](https://github.com/sakuraiyuta/kaoiro/blob/develop/docs/operations/trial-manual/en/09-stop-and-start.md#change-to-a-new-version).
Your sign-ins and conversations are kept. Setup asks its questions again,
because its pages have changed. To add engines, then
[choose them again](https://github.com/sakuraiyuta/kaoiro/blob/develop/docs/operations/trial-manual/en/09-stop-and-start.md#choose-the-folder-or-engines-again).

**What you need**

- A Mac with Apple silicon, a Linux x64 computer, or a Windows x64 computer with
  WSL 2
- Docker
- An account or an API key for each engine you want to use
- Free disk space: 3 GB for one engine, 6 GB for all five

**How to start**

Follow the
[trial manual](https://github.com/sakuraiyuta/kaoiro/blob/develop/docs/operations/trial-manual/en/README.md)
from its first page. It has pictures and leads you from the preparation to the
first conversation.

**Risks**

Agents use your network and the folder that you choose. Before you start, read
[Points to note](https://github.com/sakuraiyuta/kaoiro/blob/develop/docs/operations/trial-manual/en/cautions.md)
and
[SECURITY.md](https://github.com/sakuraiyuta/kaoiro/blob/develop/SECURITY.md#trying-kaoiro-on-your-own-machine).

**With an API key, the company bills you** for what the agents use. One message
can lead to many requests, kaoiro sets no limit, and every agent in the trial
can read the saved key. Use a separate key that you can revoke
([more](https://github.com/sakuraiyuta/kaoiro/blob/develop/docs/operations/standalone-trial.md#api-keys)).

**The checksum does not prove who published the download.** The `.sha256` file
comes from the same address as the archive. It finds a damaged download. It
does not prove who published the file, and the download has no signature.

The answers of the AI can be wrong, so check the facts in them yourself. When
you use an engine, your own agreement with its provider and that provider's
terms apply. kaoiro does not pay for your use, and it is not affiliated with or
endorsed by any provider
([more](https://github.com/sakuraiyuta/kaoiro/blob/develop/docs/operations/trial-manual/en/engines.md#your-agreement-with-each-provider)).

**What we checked**

| Computer | What we checked |
| --- | --- |
| Linux (x64) | `<linux-checked>` |
| Mac (Apple silicon) | `<mac-checked>` |
| Windows (WSL 2) | We have not run this version on Windows. We checked starting, stopping and removing with the start-up files of version `2026.12.22.1` and the programs of `trial-v2026.12.18.1` (Claude Code only), both with Docker Engine inside WSL and with Docker Desktop (with the default network of WSL). We have not signed in or launched an agent on Windows |

**Known limits**

- In our tests, Muse Code could not run shell commands.
- On Windows with Docker Desktop, the dashboard does not open if the network of
  WSL is set to `mirrored`. Keep the default network, or use Docker Engine
  inside WSL. When Windows gets no answer from the dashboard, the launcher says
  so and does not open the browser; this check has not been tried on a real
  Windows computer yet
  ([issue #1858](https://github.com/sakuraiyuta/kaoiro/issues/1858)).

If something goes wrong, read
[this page](https://github.com/sakuraiyuta/kaoiro/blob/develop/docs/operations/trial-manual/en/troubleshooting.md).

## For the production release note

**Grok failures.** When Grok cannot start because it needs a sign-in or a valid
API key, or its provider refuses a request (HTTP 401, 402, 403 or 429), the
agent now says so
([issue #1871](https://github.com/sakuraiyuta/kaoiro/issues/1871)).

**AI agents.** The page of an agent in the dashboard says that it is an AI
agent, and the launch dialog lists Claude Code as `Claude Agent`
([issue #2141](https://github.com/sakuraiyuta/kaoiro/issues/2141)).

**Standalone trial.** Codex, Grok and Muse Code can also be used with an API
key, billed by use, instead of an account sign-in
([issue #1870](https://github.com/sakuraiyuta/kaoiro/issues/1870),
[issue #1871](https://github.com/sakuraiyuta/kaoiro/issues/1871) and
[issue #1872](https://github.com/sakuraiyuta/kaoiro/issues/1872)). The list of
engines in setup says that kaoiro is not affiliated with or endorsed by any of
the providers ([issue #2141](https://github.com/sakuraiyuta/kaoiro/issues/2141)).
The release page of the trial describes it.
