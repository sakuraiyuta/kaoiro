---
status: implemented
last_updated: 2026-12-21
---

# 6. Sign in

[← Previous: 5. Answer the questions](05-questions.md) ·
[Contents](README.md) ·
[Next: 7. Launch the agents →](07-launch-agents.md)

Prepare (1, 2) → Download (3) → **Start (4, 5, 6)** →
Use (7, 8) → Stop and remove (9, 10)

On this page you sign in to the engines you chose and open the dashboard.

## Where you are

![Map of the trial. You work in the terminal and the browser. In the browser you sign in to the AI provider on the internet.](../../../images/trial-manual/map/en-sign-in.svg)

You work in two places, the **terminal** and the **browser**. The terminal tells
you what to do, and you sign in to the AI provider, the dashed box, in the
browser. The numbers on the screen go from `(6/8)` to `(8/8)`
([what the numbers mean](04-start.md#the-numbers-on-the-screen)). If you chose
only one engine, they are `(6/7)` and `(7/7)`.

Do only the steps for the engines you chose. The sign-in belongs to the
provider's own program. kaoiro does not read what it shows or what you type.

## 1. Sign in to Claude Code

If you did not choose Claude Code, go on to [step 2](#2-sign-in-to-codex).

1. When you see `Open the Claude Code sign-in now? [Y/n]` (1 in the picture), press
   Enter.
2. Open the address in the terminal in your browser and sign in there. If the
   sign-in page opens by itself, just go on.
3. If the browser shows a code, copy it, paste it into the terminal and press
   Enter.
4. Go back to the terminal. When you see `Use this sign-in? [Y/n]`, press Enter.
5. The terms of use are explained, and you are asked
   `Use Claude Code on these terms? [y/N]`. Read them. If you agree, type `y` and
   press Enter.

![The terminal. After the heading (6/8) Sign in to Claude Code and its explanation comes "Open the Claude Code sign-in now?", marked 1.](../../../images/trial-manual/en/sign-in-question.png)

The line above the question that starts with `Not logged in.` only means that you
have not signed in yet. You do not have to type the command it names.

## 2. Sign in to Codex

If you did not choose Codex, go on to [step 3](#3-open-the-dashboard).

1. When you see `Open the Codex sign-in now? [Y/n]`, press Enter.
2. The terminal shows an address and a code. Open the address in your browser
   and sign in.
3. Type the code from the terminal into the browser.
4. Go back to the terminal. When you see `Use this sign-in? [Y/n]`, press Enter.

## 3. Open the dashboard

After `Starting kaoiro`, wait a little. The dashboard opens in your browser,
already signed in.

If it does not, open the link in the terminal within 60 seconds, on the same
computer. Do not share the link.

## Check that it worked

You are done when the dashboard is in your browser and shows `connected` at the
top right (1 in the picture). There are no agents yet, so most of the screen is empty.

![The first dashboard. The word connected at the top right is marked 1. There are no agents yet.](../../../images/trial-manual/en/dashboard.png)

The version at the top left is a different one on your screen.

From here on, the trial keeps running even if you close the terminal. On
Windows, however, keep the window you started it from open while you use the
trial. The trial may stop when you close it.

Your sign-ins are saved only inside the trial. If you already use Claude Code
or Codex, the trial does not read or change those settings and sign-ins.

## If something goes wrong

- If you missed the 60 seconds, run the start command again for a new link.
- If you cannot sign in to Codex, check that
  [signing in with a device code](01-account.md#3-only-if-you-use-codex) is
  turned on.
- If you stop on the way, the sign-ins you finished are kept. Run the start
  command again.

---

[← Previous: 5. Answer the questions](05-questions.md) ·
[Contents](README.md) ·
[Next: 7. Launch the agents →](07-launch-agents.md)
