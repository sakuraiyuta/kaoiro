---
status: implemented
last_updated: 2026-12-22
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
prepare the trial, the dashed box. The numbers on the screen begin at `(2/11)`
([what the numbers mean](04-start.md#the-numbers-on-the-screen)).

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
| `(2/11)` | Agents share access to the shared folder and the sign-ins |
| `(3/11)` | Agents can use the internet and devices on your network |

![The terminal. After the heading (2/11) and its explanation comes "Do you accept this?", answered with y and marked 1.](../../../images/trial-manual/en/consent.png)

If you choose `n`, the setup stops and no agent can start. The address after
"Details:" is a page for people who want to know more.
[Points to note](cautions.md) explains the same things in plain words.

## 2. Choose the engines

`(4/11) Engines` shows a list of the engines and asks about them one by one, such
as `Use Claude Code? [Y/n]` (1 in the picture) and `Use Codex? [Y/n]` (2 in the
picture).

- For an engine you chose on [page 1](01-account.md), press Enter.
- For an engine you do not use, type `n` and press Enter. Take care: Enter alone
  means that you use it.

![The terminal. Below the heading (4/11) is the list of engines, and all five are available. The two questions below are marked 1 and 2.](../../../images/trial-manual/en/engines.png)

For every engine except Claude Code, the terms for using it follow, with a
question such as `Use Codex on these terms? [y/N]`. Read them. If you agree, type
`y` and press Enter. If you choose `n`, only that engine is left out.

Two engines have a few more questions. If you use neither of them, go on to
[step 3](#3-wait-for-the-download).

### Questions for Antigravity

| Question | Answer |
| --- | --- |
| `Sign in to Antigravity with your own Google account? [Y/n]` | Enter to use your Google account, or `n` to use an API key |
| `Use a Gemini API key instead? [Y/n]` | Only appears after `n` above. Press Enter |
| `Run Antigravity in this setting? [y/N]` | Comes after the terms. Read it and choose `y` if you agree |

### Questions for Muse

| Question | Answer |
| --- | --- |
| `Turn off the automatic judge? [y/N]` | Muse works with either answer. Choose `y` if you want to allow or deny actions yourself ([what the judge is](engines.md#muse)) |
| `Let Muse trust this folder? [y/N]` | `y` to use Muse. With `n`, Muse is left out |

## 3. Wait for the download

After the heading `Download the engines`, the engines you chose are downloaded.
This can take several minutes. Just wait.

If you left engines out, the number after `/` is smaller from here on. With two
engines you see `(5/8)`.

## Check that it worked

You are done when you see a heading with the name of an engine you chose, such as
`Sign in to Claude Code`. Leave the terminal as it is and go on to the next page.

## If something goes wrong

- If you chose `n` by mistake and the setup stopped, run the start command
  again.
- If you see `The download did not finish.`, check your internet connection and
  press Enter to try again.

---

[← Previous: 4. Start the trial](04-start.md) ·
[Contents](README.md) ·
[Next: 6. Sign in →](06-sign-in.md)
