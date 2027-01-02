---
status: implemented
last_updated: 2027-01-03
---

# 8. Talk to an agent

[← Previous: 7. Start the agents](07-launch-agents.md) ·
[Contents](README.md) ·
[Next: 9. Stop and start again →](09-stop-and-start.md)

Prepare (1, 2) → Download (3) → Start (4, 5, 6) →
**Use (7, 8)** → Stop and remove (9, 10)

On this page you ask an agent for something. `One` asks `Two` and tells you the
answer.

## Where you are

![Map of the trial. You work in the browser. When you talk to an agent there, it works in the trial, inside the Docker box.](../../../images/trial-manual/map/en-agents.svg)

You work in the **browser**. When you talk to an agent in kaoiro://agents, it works
in the trial, the dashed box. The agents also look into the shared folder.

Put a short note in the shared folder if you want them to find something. You
can also go on without one.

## 1. Open One

In the waiting room, choose `One` (1 in the picture).
A window opens for your conversation.

<img src="../../../images/trial-manual/en/open-agent.png" width="432" alt="One and Two in the waiting room. The name One is marked 1.">

## 2. Send your request

Paste this text into the box at the bottom (2 in the picture) and choose
**Send** (3 in the picture).

```text
Ask Two what it can see in the folder, then tell me. Answer in English.
```

The last sentence asks the characters to answer in English.

<img src="../../../images/trial-manual/en/send.png" width="560" alt="The box with the message is marked 2. Send below it is marked 3.">

## 3. Answer the requests for permission

If you see **Answer the permission request**, choose it. Read what the agent
wants to do. For example, `mcp__kaoiro__send_to_agent` sends a message
to another agent. The text comes after `"body"`.

- Choose **Allow this once** to let it go ahead (4 in the picture).
- Choose **Deny** to prevent this action (5 in the picture).

![One asks to send Two a message. Allow this once is marked 4 and Deny is marked 5.](../../../images/trial-manual/en/permission.png)

After answering, choose **Close**. If you are unsure, choose **Deny**.
With some engines this also ends the answer. Send another message to go on.
With Antigravity the work stops if you leave the request unanswered for
about 30 minutes.

The engine decides when to ask. It may go ahead without asking.
Muse Code may ask several times. Read each request before answering.

`Two` can ask as well. Close the conversation to see **Waiting for you**
on the main page. With one request, it says **Waiting for you (1)**.
Choose **Look at it**, answer the request and close it. Open `One` again.

### If an agent asks you a question

An agent can also ask what you would like. Choose **Answer the question**.
Some engines wait only a few minutes: about three with Antigravity, and about
five with Grok and Muse Code. Then the question closes. If you were too late,
send your answer as a message.

## 4. Read the answer

`One` tells you what `Two` found (6 in the picture).
To see their conversation too, check **Messages between agents**.

<img src="../../../images/trial-manual/en/reply.png" width="560" alt="Two reports one file, memo.txt. The answer from One below it is marked 6.">

The words of the answer are only an example.

## Check that it worked

You are done when the answer from `One` says what `Two` told it. If the shared
folder is empty, the answer says that there is nothing in it. The words differ
every time.

That is the whole tour. Try a request of your own next. What the agents use
counts against your own account and plan ([costs](cautions.md#costs)).

## If something goes wrong

- If no answer comes, close the conversation and see whether **Waiting for you**
  is on the page.
- If it is not, open `Two`. Codex sometimes asks in the message
  itself whether it may share something. If you agree, answer "Yes".
- If you chose **Deny** by mistake, send the same text again.
- If `One` cannot find `Two`, check the name and make sure both agents
  are in the waiting room.

---

[← Previous: 7. Start the agents](07-launch-agents.md) ·
[Contents](README.md) ·
[Next: 9. Stop and start again →](09-stop-and-start.md)
