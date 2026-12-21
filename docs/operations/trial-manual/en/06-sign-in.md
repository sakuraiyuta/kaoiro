---
status: implemented
last_updated: 2026-12-22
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
browser. The numbers on the screen go from the sixth to the last
([what the numbers mean](04-start.md#the-numbers-on-the-screen)).

Read only the parts for the engines you chose. They come up in this order, one
at a time.

- [1. Claude Code](#1-sign-in-to-claude-code)
- [2. Codex](#2-sign-in-to-codex)
- [3. Antigravity](#3-sign-in-to-antigravity)
- [4. Grok](#4-sign-in-to-grok)
- [5. Muse](#5-sign-in-to-muse)

When you are done with all of them, go on to
[step 6](#6-open-the-dashboard).

The sign-in belongs to the provider's own program. kaoiro does not read what it
shows or what you type.

## 1. Sign in to Claude Code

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

The picture is an example with two engines. The line above the question that
starts with `Not logged in.` only means that you have not signed in yet. You do
not have to type the command it names.

## 2. Sign in to Codex

1. When you see `Open the Codex sign-in now? [Y/n]`, press Enter.
2. The terminal shows an address and a code. Open the address in your browser
   and sign in.
3. Type the code from the terminal into the browser.
4. Go back to the terminal. When you see `Use this sign-in? [Y/n]`, press Enter.

## 3. Sign in to Antigravity

If you chose your Google account:

1. When you see `Open the Antigravity sign-in now? [Y/n]`, press Enter.
2. Open the address in the terminal in your browser and sign in with your own
   Google account.
3. If the browser shows a code, copy it, paste it into the terminal and press
   Enter. If you are asked for a plan, choose your own.

If you chose an API key ([how to get one](engines.md#antigravity)):

1. When you see `Gemini API key:`, paste the key and press Enter. What you paste
   does not appear on the screen.
2. Then type `y` and press Enter to save the key. The `y` does not appear either.

## 4. Sign in to Grok

1. When you see `Open the Grok sign-in now? [Y/n]`, press Enter.
2. The terminal may show `Choose a sign-in method`. Press the down arrow key to
   move the `▶` mark to `Sign in with Grok`, and press Enter. At first the mark is
   on `Sign in with Cursor` above it.
3. Open the address in the terminal in your browser and follow the steps there.
   The page may show the name Cursor. You can go on.
4. Go back to the terminal. When you see `Use this sign-in? [Y/n]`, press Enter.
   If you signed in the wrong way, type `n` and press Enter to do it again.

## 5. Sign in to Muse

1. When you see `Open the Muse sign-in now? [Y/n]`, press Enter.
2. The terminal shows an address and a code. Open the address in your browser,
   check that the page shows the same code, and sign in.
3. Go back to the terminal. When you see `Use this sign-in? [Y/n]`, press Enter.

Above the first question you may see
`kaoiro could not tell whether Muse is signed in.` This line also appears before
your first sign-in. Go on with the steps above.

## 6. Open the dashboard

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

Your sign-ins are saved only inside the trial. If you already use an engine, the
trial does not read or change those settings and sign-ins.

## If something goes wrong

- If you missed the 60 seconds, run the start command again for a new link.
- If a sign-in page stays white, load it again (F5, or Command + R on a Mac).
- If you cannot sign in to Codex, check that
  [signing in with a device code](01-account.md#3-only-if-you-use-codex) is
  turned on.
- If you stop on the way, the sign-ins you finished are kept. Run the start
  command again.

---

[← Previous: 5. Answer the questions](05-questions.md) ·
[Contents](README.md) ·
[Next: 7. Launch the agents →](07-launch-agents.md)
