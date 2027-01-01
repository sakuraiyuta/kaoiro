---
status: implemented
last_updated: 2027-01-02
---

# kaoiro trial manual

日本語: [kaoiro お試し版マニュアル](../ja/README.md)

You do not need to know much about computers. Follow "Next" from page to page.
New words are explained where they first appear.

This manual covers trials that open kaoiro://agents.
For the legacy dashboard, see the [previous manual](https://github.com/sakuraiyuta/kaoiro/blob/trial-v2026.12.31.2/docs/operations/trial-manual/en/README.md).

## What kaoiro does

kaoiro runs several AI agents at the same time and shows how each one is doing
as the expression of a character. Three words are enough to begin.

- Agent: an AI that takes your request and writes text, makes files or gives
  commands to the computer.
- Engine: the program that an agent runs on. There are five to choose from, such
  as Claude Code from Anthropic or Codex from OpenAI.
- kaoiro://agents: the screen where you watch the agents and talk to them. It opens
  in the browser you normally use.

The trial runs all of kaoiro inside one computer, yours. If you do not like
it, one command removes it. It is made for one person who wants to try kaoiro
before using it seriously. For daily work, look at the
[regular version](versions.md).

The trial is an early version, and it will change. We plan to keep improving it
based on your feedback. Please write it in a GitHub issue, a public post on the
project's page ([write a new one](https://github.com/sakuraiyuta/kaoiro/issues/new)).
You need a GitHub account. Leave out passwords and personal information.

## The whole map

![Map of the trial. Your computer holds the terminal, the browser, the shared folder and a Docker box with the trial inside. The AI providers are outside, on the internet.](../../../images/trial-manual/map/en-overview.svg)

This picture shows everything you will work with. Pages 1 to 10 all start with
the same picture, and its marks tell you which part you are working in.

- A filled box with "You are here": the part you work in.
- A dashed box: the part that starts or changes because of what you do.

Each name is explained on the page where you need it. You do not have to
remember them now.

The pictures of the screens have numbers on the parts you use. "1 in the picture"
means that number. The version in the pictures differs from the one on your screen.

## Computers that can run the trial

| Computer | Can it run the trial? |
| --- | --- |
| Mac with Apple silicon | Yes |
| Mac with an Intel processor | No |
| Linux (x64) | Yes |
| Windows (x64) | Yes. You first install [WSL 2](02-docker.md#on-windows) |

To see which Mac you have, open the Apple menu in the corner of the screen and
choose About This Mac. "Chip" means Apple silicon and "Processor" means Intel
([Apple's explanation](https://support.apple.com/en-us/116943)).

## The way through

Go through the pages in order from 1. After page 8, two agents will have talked
to each other for you.

| Page | What you do | Where you work |
| --- | --- | --- |
| **Prepare** | | |
| [1. Get an account](01-account.md) | Choose an engine | Browser |
| [2. Prepare Docker](02-docker.md) | Install what the trial runs in | Terminal |
| **Download** | | |
| [3. Download the trial](03-download.md) | Download it and check it | Terminal |
| **Start** | | |
| [4. Start the trial](04-start.md) | Start it and choose the shared folder | Terminal |
| [5. Answer the questions](05-questions.md) | Accept the explanations and choose engines | Terminal |
| [6. Sign in](06-sign-in.md) | Sign in and open kaoiro://agents | Terminal, browser |
| **Use** | | |
| [7. Start the agents](07-launch-agents.md) | Call two agents | Browser |
| [8. Talk to an agent](08-first-conversation.md) | Ask for something and read the answer | Browser |
| **Stop and remove** | | |
| [9. Stop and start again](09-stop-and-start.md) | Everyday use | Terminal |
| [10. Remove the trial](10-remove.md) | Remove it when you no longer need it | Terminal |

Pages 4 to 8 take about 15 minutes. That does not include the download.

## Pages to read when you need them

- [Engines and sign-in](engines.md): the terms of each engine, and what to know
  about it
- [Points to note](cautions.md): what the agents can reach, requests for
  permission and costs
- [How the trial differs from the other versions](versions.md): when you want
  to use kaoiro seriously
- [If something goes wrong](troubleshooting.md): a table of messages, and how to
  tell us

---

[Start: 1. Get an account →](01-account.md)
