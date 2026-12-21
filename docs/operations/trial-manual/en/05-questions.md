---
status: implemented
last_updated: 2026-12-21
---

# 5. Answer the questions

[← Previous: 4. Start the trial](04-start.md) ·
[Contents](README.md) ·
[Next: 6. Sign in →](06-sign-in.md)

Prepare (1, 2) → Download (3) → **Start (4, 5, 6)** →
Use (7, 8) → Stop and remove (9, 10)

On this page you read and accept two explanations and choose the engines.

## Where you are

![Map of the trial. You work in the terminal. Your answers prepare the trial in the Docker box.](../../../images/trial-manual/map/en-terminal.svg)

You work in the **terminal** and go on answering its questions. Your answers
prepare the trial, the dashed box. The numbers on the screen go from `(2/8)` to
`(5/8)` ([what the numbers mean](04-start.md#the-numbers-on-the-screen)).

## How to answer

Questions end in `[Y/n]` or `[y/N]`. The capital letter is the answer you give
by pressing only Enter.

- `[Y/n]`: Enter means yes, and so does `y`. To say no, type `n` and press Enter.
- `[y/N]`: Enter means no. To go on, type `y` and press Enter.

## 1. Read and accept two explanations

After a short explanation of the trial, you are asked
`Do you accept this? [y/N]` twice. Read each one. If you agree, type `y` and
press Enter (1 in the picture).

| Number on the screen | What it is about |
| --- | --- |
| `(2/8)` | Agents share access to the shared folder and the sign-ins |
| `(3/8)` | Agents can use the internet and devices on your network |

![The terminal. After the heading (2/8) and its explanation comes "Do you accept this?", answered with y and marked 1.](../../../images/trial-manual/en/consent.png)

If you choose `n`, the setup stops and no agent can start. The address after
"Details:" is a page for people who want to know more.
[Points to note](cautions.md) explains the same things in plain words.

## 2. Choose the engines

`(4/8) Engines` shows a list of engines and asks about each one you can use.
Press Enter for the engine you chose on [page 1](01-account.md). For an engine
you do not use, type `n` and press Enter.

- `Use Claude Code? [Y/n]` (1 in the picture)
- `Use Codex? [Y/n]` (2 in the picture)

![The terminal. Below the heading (4/8) is the list of engines. Claude Code and Codex are available, the other three are not supported in this version of the trial. The two questions below are marked 1 and 2.](../../../images/trial-manual/en/engines.png)

If you choose Codex, the terms for using it follow, and you are asked
`Use Codex on these terms? [y/N]`. Read them and choose `y` if you agree. If you
choose `n`, Codex is not selected. The other engines are in the list, but you
[cannot choose them yet](engines.md#engines-that-are-not-yet-available).

## 3. Wait for the download

At `(5/8) Download the engines`, the engines you chose are downloaded. This can
take several minutes. Just wait.

If you chose only one engine, the numbers change here to `(5/7)` and so on. The
steps for the engine you left out are gone.

## Check that it worked

You are done when you see the heading `Sign in to Claude Code` or
`Sign in to Codex`. Leave the terminal as it is and go on to the next page.

## If something goes wrong

- If you chose `n` by mistake and the setup stopped, run the start command
  again.
- If you see `The download did not finish.`, check your internet connection and
  press Enter to try again.

---

[← Previous: 4. Start the trial](04-start.md) ·
[Contents](README.md) ·
[Next: 6. Sign in →](06-sign-in.md)
