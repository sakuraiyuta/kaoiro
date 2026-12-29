---
status: implemented
last_updated: 2026-12-29
---

# 7. Launch the agents

[← Previous: 6. Sign in](06-sign-in.md) ·
[Contents](README.md) ·
[Next: 8. Talk to an agent →](08-first-conversation.md)

Prepare (1, 2) → Download (3) → Start (4, 5, 6) →
**Use (7, 8)** → Stop and remove (9, 10)

On this page you call two agents that will work together.

## Where you are

![Map of the trial. You work in the browser. What you do there starts agents in the trial, inside the Docker box.](../../../images/trial-manual/map/en-dashboard.svg)

You work in the **browser**. What you do in the dashboard starts agents in the
trial, the dashed box. You do not need the terminal on this page.

## 1. Open the launch screen

Choose **+ Launch** at the top right of the dashboard (1 in the picture).

![The whole dashboard. Among the buttons at the top right, "+ Launch" is marked 1. There are no agents yet.](../../../images/trial-manual/en/launch-button.png)

A tall screen named "Launch an agent" opens. You choose only two things, a
character and a name. Leave the rest as it is.

## 2. Choose a character

Open the "Persona" list and choose あんず, the second entry (2 in the picture).
It is read "Anzu". A persona is the character that gives an agent its looks and
its way of speaking.

<img src="../../../images/trial-manual/en/launch-persona.png" width="507" alt="The upper part of the launch screen. The Persona list shows あんず and is marked 2.">

The characters have Japanese names and answer in Japanese unless you ask for
another language. The next page shows how to ask for English. You can also leave
the first entry, デフォルト (default). The agent then has a round face and no
special way of speaking.

## 3. Name it and launch it

1. Scroll down to "Agent name (optional)".
2. Type `One` (3 in the picture).
3. Choose **Launch** at the bottom (4 in the picture).

<img src="../../../images/trial-manual/en/launch-name.png" width="507" alt="The bottom of the launch screen. One is typed into Agent name (optional), which is marked 3. The Launch button at the bottom right is marked 4.">

The screen closes. After a moment, a card for `One` appears in the dashboard.

## 4. Launch another one

Choose **+ Launch** again and do the same. This time, choose あお (read "Ao"),
the third entry, and type `Two` as the name.

## Check that it worked

You are done when there are two cards, `One` and `Two`, and both show `idle`
below the name (5 in the picture). `idle` means that the agent is waiting for
your instructions. The cards can be the other way round.

<img src="../../../images/trial-manual/en/two-agents.png" width="710" alt="Two cards: Two with blue hair and headphones, and One with an orange cap. Both show idle below the name. The idle of One is marked 5.">

The expression of a character changes with the state of the agent.

## If something goes wrong

- If you chose two or more engines, there is also an "Engine" list, where you
  choose the one to run. The list shows Claude Code as `Claude Agent`. That is
  only the name in the list: the program that runs is Claude Code. If it is one
  of your engines and you leave the list as it is, the agent runs on it.
- With another engine, some fields differ from the pictures. You still choose only
  the persona and the name.
- Only if you use Antigravity with an API key of the free tier, you also
  [choose a "Model"](engines.md#antigravity).
- If the dashboard asks you to sign in, go back to the terminal and run the
  [start command](09-stop-and-start.md#start-it-or-open-the-dashboard-again)
  again.

---

[← Previous: 6. Sign in](06-sign-in.md) ·
[Contents](README.md) ·
[Next: 8. Talk to an agent →](08-first-conversation.md)
