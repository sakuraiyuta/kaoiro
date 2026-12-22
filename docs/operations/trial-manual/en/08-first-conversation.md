---
status: implemented
last_updated: 2026-12-22
---

# 8. Talk to an agent

[← Previous: 7. Launch the agents](07-launch-agents.md) ·
[Contents](README.md) ·
[Next: 9. Stop and start again →](09-stop-and-start.md)

Prepare (1, 2) → Download (3) → Start (4, 5, 6) →
**Use (7, 8)** → Stop and remove (9, 10)

On this page you ask an agent for something. `One` asks `Two` and tells you the
answer.

## Where you are

![Map of the trial. You work in the browser. When you talk to an agent there, it works in the trial, inside the Docker box.](../../../images/trial-manual/map/en-dashboard.svg)

You work in the **browser**. When you talk to an agent in the dashboard, it works
in the trial, the dashed box. The agents also look into the shared folder.

Put a short note in the shared folder if you want them to find something. You
can also go on without one.

## 1. Open One

Choose the card of `One` in the dashboard (1 in the picture). The screen for
talking to `One` opens.

<img src="../../../images/trial-manual/en/open-card.png" width="565" alt="The cards of One and Two. The name One is marked 1.">

## 2. Send your request

Paste this text into the box at the bottom (2 in the picture) and choose **Send**
(3 in the picture).

```text
Ask Two what it can see in the folder, then tell me. Answer in English.
```

The last sentence is there because the characters answer in Japanese unless you
ask for another language.

![The bottom of the screen for talking to One. The box holds the request and is marked 2. Send, to the right, is marked 3.](../../../images/trial-manual/en/send.png)

## 3. Answer the requests for permission

An agent may ask for your permission before it acts. When you see
`Asking for permission to run …`, read it and choose one of the two.

- **Allow** to let it go on (4 in the picture)
- **Deny** to stop it (5 in the picture)

![A request for permission. It says "Asking for permission to run mcp__kaoiro__send_to_agent" and shows what will be sent. Allow is marked 4, Deny is marked 5, and "Action needed (1)" at the top is marked 6.](../../../images/trial-manual/en/permission.png)

For this request, the name can be `mcp__kaoiro__send_to_agent`. It means "May I
send a message to another agent?" The message comes after `"body"`.

Take your time to read it. If you do not answer for about 30 minutes, that piece
of work is stopped. If you are not sure, choose Deny. The action is then not
carried out. With some engines, Deny also ends the answer. Send your next message
to go on. Grok then shows "Ended with an error", but nothing is broken.

An agent may also go ahead without asking, because the engine decides whether to
ask. Muse may ask many times in a row. Read and answer each request.

`Two` may ask for permission as well. When the number of "Action needed" at the
top goes up (6 in the picture), choose it and open the agent that is waiting.

## 4. Read the answer

`One` receives the answer from `Two` and tells you (7 in the picture).

![The screen for talking to One. Below the answer that came from Two is the answer of One. The sentence that the folder has one file, memo.txt, is marked 7.](../../../images/trial-manual/en/reply.png)

The words of the answer are only an example.

## Check that it worked

You are done when the answer from `One` says what `Two` told it. If the shared
folder is empty, the answer says that there is nothing in it. The words differ
every time.

That is the whole tour. Try a request of your own next. What the agents use
counts against your own account and plan ([costs](cautions.md#costs)).

## If something goes wrong

- If no answer comes, look at the number of "Action needed". One of the agents
  may be waiting for your permission.
- If that number is 0, open the card of `Two` as well. A Codex agent may ask in
  its text, for example whether it may share something. Answer "Yes" and it goes on.
- If you chose Deny by mistake, send the same text again.
- If `One` says that it cannot find `Two`, check that the name on the card is
  `Two`.

---

[← Previous: 7. Launch the agents](07-launch-agents.md) ·
[Contents](README.md) ·
[Next: 9. Stop and start again →](09-stop-and-start.md)
