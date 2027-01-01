---
status: implemented
last_updated: 2027-01-02
---

# 6. Sign in

[← Previous: 5. Answer the questions](05-questions.md) ·
[Contents](README.md) ·
[Next: 7. Start the agents →](07-launch-agents.md)

Prepare (1, 2) → Download (3) → **Start (4, 5, 6)** →
Use (7, 8) → Stop and remove (9, 10)

On this page you sign in to the engines you chose and open kaoiro://agents.

## Where you are

![Map of the trial. You work in the terminal and the browser. In the browser you sign in to the AI provider on the internet.](../../../images/trial-manual/map/en-sign-in.svg)

You work in two places, the **terminal** and the **browser**. The terminal tells
you what to do, and you sign in to the AI provider, the dashed box, in the
browser. The numbers on the screen go from the fifth to the last
([what the numbers mean](04-start.md#the-numbers-on-the-screen)).

Read only the parts for the engines you chose. They come up in this order, one
at a time.

- [1. Claude Code](#1-sign-in-to-claude-code)
- [2. Codex](#2-sign-in-to-codex)
- [3. Antigravity](#3-sign-in-to-antigravity)
- [4. Grok](#4-sign-in-to-grok)
- [5. Muse Code](#5-sign-in-to-muse-code)

When you are done with all of them, go on to
[step 6](#6-open-the-trial-page).

Each sign-in starts with a page that shows the steps (1 in the picture). Press Enter to
start. From there, the provider's own program guides you. kaoiro does not read what it
shows or what you type.

![The terminal. After the heading (5/7) Sign in to Claude Code come the steps. "Press Enter to start." is marked 1.](../../../images/trial-manual/en/sign-in-question.png)

The picture is an example with two engines.

After the sign-in, go back to the terminal. When you see `Use this sign-in? [Y/n]`,
press Enter. If you signed in the wrong way, type `n` and press Enter, then Enter
again to repeat it. Codex asks once more, because the current sign-in is removed first:
type `y` and press Enter, then Enter again.

## If you chose an API key

This is the same for Codex, Antigravity, Grok and Muse Code
([how to get a key](engines.md#api-keys)). For Antigravity, read
[Google's conditions](engines.md#antigravity) first.

1. When you see a line such as `OpenAI API key:`, paste the key and press Enter. What
   you paste does not appear on the screen. Paste the key only after this line appears:
   for Codex, Grok and Muse Code, setup drops what you typed before.
2. Then type `y` and press Enter to save the key. The `y` does not appear either.

## 1. Sign in to Claude Code

1. Press Enter to start.
2. Open the address in the terminal in your browser and sign in there.
3. If the browser shows a code, copy it, paste it into the terminal and press
   Enter.
4. Go back to the terminal. When you see `Use this sign-in? [Y/n]`, press Enter.

If you were already signed in the other way, for example with a plan when you chose a
Console account, you are asked `Remove the current sign-in? [y/N]`. Type `y` and press
Enter to go on with your choice. With Enter alone, the sign-in stays and the setup
stops. Codex, Grok and Muse Code ask `Remove what is saved now and change? [y/N]` in the
same way. What is removed does not come back, even if you stop halfway.

## 2. Sign in to Codex

1. Check that [signing in with a device code](01-account.md#3-only-if-you-use-codex) is
   turned on. Then press Enter to start.
2. The terminal shows an address and a code. Open the address in your browser
   and sign in.
3. Type the code from the terminal into the browser.
4. Go back to the terminal. When you see `Use this sign-in? [Y/n]`, press Enter.

## 3. Sign in to Antigravity

1. Press Enter to start.
2. Open the address in the terminal in your browser and sign in with your own
   Google account.
3. If the browser shows a code, copy it, paste it into the terminal and press
   Enter. If you are asked for a plan, choose your own.

## 4. Sign in to Grok

1. Press Enter to start.
2. The terminal may show `Choose a sign-in method`. Press the down arrow key to
   move the `▶` mark to `Sign in with Grok`, and press Enter. At first the mark is
   on `Sign in with Cursor` above it.
3. Open the address in the terminal in your browser and follow the steps there.
   The page may show the name Cursor. You can go on.
4. Go back to the terminal. When you see `Use this sign-in? [Y/n]`, press Enter.

## 5. Sign in to Muse Code

1. Press Enter to start.
2. The terminal shows an address and a code. Open the address in your browser,
   check that the page shows the same code, and sign in.
3. Go back to the terminal. When you see `Use this sign-in? [Y/n]`, press Enter.

## 6. Open the trial page

`Setup is complete` shows the engines you can use and what to try first. Wait a
little. Your browser opens kaoiro://agents, already signed in.

The terminal shows a link, too. If the page does not open, open this link
within 3 minutes, on the same computer. Do not share it.

## Check that it worked

You are done when you see **Start an agent** in the **Waiting room**.
The first time, a notice appears at the top. Choose **Dismiss**
(1 in the picture), or open **Menu** and turn on **Notifications**.

![kaoiro://agents. Dismiss on the notice at the top is marked 1. The waiting room is still empty.](../../../images/trial-manual/en/welcome.png)

The page follows the language of your browser. If it opens in Japanese,
choose **メニュー** and select English.

From here on, the trial keeps running even if you close the terminal. On
Windows, however, keep the window you started it from open while you use the
trial. The trial may stop when you close it.

Your sign-ins are saved only inside the trial. If you already use an engine, the
trial does not read or change those settings and sign-ins.

## If something goes wrong

- If you missed the 3 minutes, run the start command again for a new link.
- If you see `The sign-in could not be confirmed.`, press Enter to sign in again.
- If a sign-in page stays white, load it again (F5, or Command + R on a Mac).
- If you cannot sign in to Codex, check that
  [signing in with a device code](01-account.md#3-only-if-you-use-codex) is
  turned on. If it is, but the page in the browser does not go on or says that it
  cannot approve the device, open the same address in another browser.
- If you see `Setup could not check what is saved` or `The key could not be saved`,
  open the address below it. It leads to the
  [steps for the repair](../../standalone-trial.md#if-setup-cannot-check-what-is-saved).
- If you stop on the way, the sign-ins you finished for other engines are kept. Run the
  start command again.

---

[← Previous: 5. Answer the questions](05-questions.md) ·
[Contents](README.md) ·
[Next: 7. Start the agents →](07-launch-agents.md)
