---
status: implemented
last_updated: 2027-01-02
---

# 7. Start the agents

[← Previous: 6. Sign in](06-sign-in.md) ·
[Contents](README.md) ·
[Next: 8. Talk to an agent →](08-first-conversation.md)

Prepare (1, 2) → Download (3) → Start (4, 5, 6) →
**Use (7, 8)** → Stop and remove (9, 10)

On this page you call two agents that will work together.

## Where you are

![Map of the trial. You work in the browser. What you do there starts agents in the trial, inside the Docker box.](../../../images/trial-manual/map/en-agents.svg)

You work in the **browser**. From kaoiro://agents you start agents in the
trial, the dashed box. You do not need the terminal on this page.

## 1. Open the start screen

In the **Waiting room**, choose **Start an agent** (1 in the picture).

![The empty waiting room. Start an agent is marked 1.](../../../images/trial-manual/en/launch-button.png)

## 2. Choose a character

Under **Persona** (2 in the picture), choose あんず (Anzu).
A persona gives an agent its looks and its way of speaking.

![Start an agent. Persona shows あんず and is marked 2.](../../../images/trial-manual/en/launch-persona.png)

The characters usually answer in Japanese. The next page shows how to ask
for English.

## 3. Name it and start it

1. Type `One` in **Name (optional)** (3 in the picture).
2. Under **Engine**, choose the engine you signed in to (4 in the picture).
   For Claude Code, choose `claude-code`. If you have only one engine,
   it is already selected.
3. Leave **Desk** set to **Waiting room**. If you use Antigravity with a
   free API key, [choose a **Model**](engines.md#antigravity) too.
4. Scroll down if necessary and choose **Start** (5 in the picture).

![One in Name (optional) is marked 3, claude-code under Engine is marked 4 and Start is marked 5.](../../../images/trial-manual/en/launch-name.png)

The window closes. After a moment, `One` appears in the waiting room.

## 4. Start another agent

Choose **Start an agent** again. This time choose あお (Ao), type `Two`
and select the engine as before. Keep both agents in the waiting room
so they can talk to each other. Choose **Start**.

## Check that it worked

Look for `One` and `Two`. **Idle** under each name means the agent is
waiting for your instructions (6 in the picture). They may appear in
a different order.

<img src="../../../images/trial-manual/en/two-agents.png" width="432" alt="One wears an orange cap and Two wears headphones. Idle under One is marked 6.">

The expression of each character changes as the agent works.

## If something goes wrong

- If **Start** is unavailable, check the message above the buttons.
  Make sure you chose a persona and an engine.
- The other fields depend on the engine. Keep their initial values
  unless the instructions for your engine say otherwise.
- If you are asked to sign in, run the
  [start command](09-stop-and-start.md#start-it-or-open-the-page-again)
  in the terminal again.

---

[← Previous: 6. Sign in](06-sign-in.md) ·
[Contents](README.md) ·
[Next: 8. Talk to an agent →](08-first-conversation.md)
