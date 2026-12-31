---
status: implemented
last_updated: 2026-12-31
---

# 5. Answer the questions

[← Previous: 4. Start the trial](04-start.md) ·
[Contents](README.md) ·
[Next: 6. Sign in →](06-sign-in.md)

Prepare (1, 2) → Download (3) → **Start (4, 5, 6)** →
Use (7, 8) → Stop and remove (9, 10)

On this page you accept the notes for every engine and choose the engines.

## Where you are

![Map of the trial. You work in the terminal. Your answers prepare the trial in the Docker box.](../../../images/trial-manual/map/en-terminal.svg)

You work in the **terminal** and go on answering its questions. Your answers
prepare the trial, the dashed box. The numbers on the screen begin at `(2/10)`
([what the numbers mean](04-start.md#the-numbers-on-the-screen)).

## How to answer

Questions have a light blue bar. Most of them end in `[Y/n]` or `[y/N]`. The
capital letter is the answer you give by pressing only Enter.

- `[Y/n]`: Enter means yes, and so does `y`. To say no, type `n` and press Enter.
- `[y/N]`: Enter means no. To say yes, type `y` and press Enter.
- `Enter a number [1]:` Type the number of your choice and press Enter. Enter
  alone chooses 1.

Orange words are points that people easily miss. They are about costs, about
sending data or about actions without a question. On some terminals there are no
colors. The text is the same.

## 1. Accept the notes for every engine

`(2/10) Notes for every engine` shows what agents can do and what you should know
first. Read it. If you agree, type `y` at `Do you accept and continue? [y/N]` and
press Enter (1 in the picture).

![The terminal. After the blue heading (2/10) Notes for every engine and the notes comes "Do you accept and continue?", answered with y and marked 1.](../../../images/trial-manual/en/consent.png)

If you do not accept, the setup stops and no agent can start. The address after
"Details:" is a page for people who want to know more.
[Points to note](cautions.md) explains the same things in plain words.

## 2. Choose the engines

`(3/10) Choose the engines` lists the engines and what each one needs. Then the
page of each engine comes up, one at a time, with the notes for that engine only
and a question such as `Use Claude Code? [y/N]` (1 in the picture).

- For an engine you chose on [page 1](01-account.md), read the page, type `y` and
  press Enter.
- For an engine you do not use, just press Enter.

![The terminal. Below the heading Claude Code (Anthropic) are its notes. "Use Claude Code?" is answered with y and marked 1. The question about the way to sign in below it is marked 2.](../../../images/trial-manual/en/engines.png)

After a `y`, setup asks you to choose a number (2 in the picture).

| Engine | Question | Choices |
| --- | --- | --- |
| Claude Code | `Choose how to sign in.` | 1: your Claude plan. 2: a Claude Console account, which you pay by use ([Anthropic's condition](engines.md#claude-code)) |
| Codex | `Choose how to use it.` | 1: your ChatGPT plan. 2: an API key, which you [pay by use](engines.md#api-keys) ([OpenAI's condition](engines.md#codex)) |
| Antigravity | `Choose how to use it.` | 1: your Google account. 2: an API key ([Google's conditions](engines.md#antigravity)) |
| Grok | `Choose how to use it.` | 1: your Grok account. 2: an API key ([SpaceXSI's condition](engines.md#grok)) |
| Muse Code | `Choose how to use it.` | 1: your Meta account. 2: an API key ([Meta's condition](engines.md#muse-code)) |
| Muse Code, with the account | `May Meta use what you send to train its AI?` | 1: no. 2: yes, and you get a higher usage limit, but [some information is not allowed](engines.md#muse-code) |
| Muse Code | `Leave permissions to Meta's automatic judge?` | 1: yes. 2: no, you allow or deny actions yourself ([what the judge is](engines.md#muse-code)) |

If you chose no engine at all, the list comes up again.

## 3. Check your choices and download

`(4/10) Check your choices and download` shows what you chose.

- If it is right, press Enter at `Continue with these choices? [Y/n]` (1 in the
  picture).
- If something is wrong, type `n` and press Enter. You go back to the list of the
  engines and choose again. Your earlier answers are forgotten.

![The terminal. Below the heading (4/10) Check your choices and download is the list of the five engines with the choice for each. "Continue with these choices?" is marked 1.](../../../images/trial-manual/en/review.png)

Then the engines are downloaded. This can take several minutes. Just wait.

If you left engines out, the number after `/` is smaller from here on. With two
engines the next one is `(5/7)`.

## Check that it worked

You are done when you see a heading with the name of an engine you chose, such as
`Sign in to Claude Code`. Leave the terminal as it is and go on to the next page.

## If something goes wrong

- If the setup stopped because you did not accept the notes, run the start
  command again.
- If you see `Please answer y or n.`, the setup did not understand your answer.
  Type it again with ordinary letters.
- If you see `The download did not finish.`, check your internet connection and
  press Enter to try again.

---

[← Previous: 4. Start the trial](04-start.md) ·
[Contents](README.md) ·
[Next: 6. Sign in →](06-sign-in.md)
