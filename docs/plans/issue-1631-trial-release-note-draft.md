---
title: Release note draft for offering five engines in the standalone trial
description: Text for the trial's release page, and the part for the production release note.
status: draft
last_updated: 2026-12-23
---

# Release note draft for offering five engines in the standalone trial

The trial has its own release on GitHub (`trial-vYYYY.MM.DD.N`), and
[docs/release](../release/README.md) holds production releases only. So there
are two texts:

- [For the trial's release page](#for-the-trials-release-page): replaces the
  two lines that `publish-trial.yml` writes there. Its links are absolute,
  because the page is outside the repository.
- [For the production release note](#for-the-production-release-note): copy it
  into the note of the release that the trial is built from.

Delete this file once both texts are in place.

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

- Choose from Claude Code, Codex, Antigravity, Grok and Muse. One is enough to
  begin. The version before this one had only Claude Code.
- Let one agent ask another and tell you the answer.
- Follow the setup in English or Japanese. On Windows, start it with a
  double-click.

**What you need**

- A Mac with Apple silicon, a Linux x64 computer, or a Windows x64 computer with
  WSL 2
- Docker
- An account for each engine you want to use
- Free disk space: 3 GB for one engine, 6 GB for all five

**How to start**

Follow the
[trial manual](https://github.com/sakuraiyuta/kaoiro/blob/develop/docs/operations/trial-manual/en/README.md)
from its first page. It has pictures and leads you from the preparation to the
first conversation.

Agents use your network and the folder that you choose. Before you start, read
[Points to note](https://github.com/sakuraiyuta/kaoiro/blob/develop/docs/operations/trial-manual/en/cautions.md)
and
[SECURITY.md](https://github.com/sakuraiyuta/kaoiro/blob/develop/SECURITY.md#trying-kaoiro-on-your-own-machine).

The answers of the AI can be wrong, so check the facts in them yourself. When
you use an engine, your own agreement with its provider and that provider's
terms apply. kaoiro does not pay for your use, and it is not affiliated with or
endorsed by any provider
([more](https://github.com/sakuraiyuta/kaoiro/blob/develop/docs/operations/trial-manual/en/engines.md#your-agreement-with-each-provider)).

If you have the version before this one, you can
[change to the new version](https://github.com/sakuraiyuta/kaoiro/blob/develop/docs/operations/trial-manual/en/09-stop-and-start.md#change-to-a-new-version).
Your sign-ins and conversations are kept. To add engines, then
[choose them again](https://github.com/sakuraiyuta/kaoiro/blob/develop/docs/operations/trial-manual/en/09-stop-and-start.md#choose-the-folder-or-engines-again).

**What we checked**

| Computer | What we checked |
| --- | --- |
| Linux (x64) | We signed in to all five engines and had conversations. Antigravity also worked with a Gemini API key that has billing. We could not check an answer with a key of the free tier |
| Mac (Apple silicon) | We signed in to all five engines and had conversations. Antigravity also worked with a Gemini API key that has billing |
| Windows (WSL 2) | We used the start-up files of this version together with the programs of the version before it (Claude Code only), and checked starting, stopping and removing. We did this both with Docker Engine inside WSL and with Docker Desktop (with the default network of WSL). We have not yet run the programs of this version on Windows, or signed in or had a conversation there |

**Known limits**

- If you deny an action, Grok shows "Ended with an error". Nothing is broken.
  Send your next message to go on
  ([issue #1833](https://github.com/sakuraiyuta/kaoiro/issues/1833)).
- You cannot yet answer permission requests of the helper agents that Codex runs
  inside itself. Those actions are refused
  ([issue #1709](https://github.com/sakuraiyuta/kaoiro/issues/1709)).
- In our tests, Muse could not run shell commands.
- On Windows with Docker Desktop, the dashboard does not open if the network of
  WSL is set to `mirrored`, although the start shows no error. Keep the default
  network, or use Docker Engine inside WSL
  ([issue #1858](https://github.com/sakuraiyuta/kaoiro/issues/1858)).

If something goes wrong, read
[this page](https://github.com/sakuraiyuta/kaoiro/blob/develop/docs/operations/trial-manual/en/troubleshooting.md).

## For the production release note

**Grok models.** The launch dialog lists the models that Grok 2.x offers. One
entry that kaoiro cannot use no longer hides all the others
([issue #1832](https://github.com/sakuraiyuta/kaoiro/issues/1832)). After a switch
to a model without reasoning effort, the dashboard shows the model that answers
([issue #1834](https://github.com/sakuraiyuta/kaoiro/issues/1834)).

**Muse replies.** A Muse agent that waits for another agent's reply normally gets
it when it arrives, no longer only after the wait has timed out
([issue #1835](https://github.com/sakuraiyuta/kaoiro/issues/1835)).

**Standalone trial.** The trial that is built from this release offers all five
engines. Its release page describes them.
