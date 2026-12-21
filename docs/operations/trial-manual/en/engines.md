---
status: implemented
last_updated: 2026-12-21
---

# Engines and sign-in

[← Back to the contents](README.md)

This page collects the terms of each engine. If you are new, page
[1. Get an account](01-account.md) is all you need.

## Two ways to get access

To use an engine, you have to show the company behind it that you are allowed
to. There are two ways.

- Signing in: you use your own account, within the plan you pay for.
- An API key: you save a long string of characters that works like a spare
  key. You usually pay for what you use. Anyone who knows the key can use it,
  so do not show it to others.

| Engine | Status | How you get access | What you need |
| --- | --- | --- | --- |
| Claude Code | Available | Sign in | A paid Claude plan |
| Codex | Available | Sign in | A ChatGPT plan that includes the Codex CLI |
| Grok | Not yet available | Sign in (planned) | Nothing yet |
| Muse | Not yet available | Sign in (planned) | Nothing yet |
| Antigravity | Not yet available | Sign in with a Google account, or a Gemini API key (planned) | Nothing yet |

Prices and plans change. Check the official pages before you pay for anything.

Your sign-ins are saved only inside the trial. If you already use Claude Code
or Codex, the trial does not read or change those settings and sign-ins.

## Claude Code

- You need a Pro, Max, Ultra, Team or Enterprise plan. The free plan does not
  include it ([official page](https://code.claude.com/docs/en/setup)).
- You sign in with the official program, which opens during the setup. The
  setup has no place to enter an API key.
- We have not checked whether you can sign in with a Claude Console account.

## Codex

- You need a plan that includes the Codex CLI, the form of Codex used in a
  text window. The official table lists Plus, Pro, Business, Enterprise and
  Education ([official table](https://learn.chatgpt.com/docs/pricing)).
- You sign in by typing a code from the terminal into your browser. This needs a
  [ChatGPT setting](01-account.md#3-only-if-you-use-codex) first.
- Codex has its own way of limiting where commands can act, called a sandbox.
  The trial runs Codex without it. Read
  [Points to note](cautions.md#requests-for-permission) too.
- An API key also works, but not from the setup screen. There are
  [steps for experienced users](../../../reference/deployment/standalone-trial.md#sign-in-outside-the-wizard).

For more detail, read the [Codex page](../../trial-engines/codex.md).

## Engines that are not yet available

The setup screen names these three, but you cannot choose them yet. This is what
we plan for the time when you can.

### Grok

You cannot choose it yet. This is the plan.

- You will sign in with your own account.
- For more detail, read the [Grok page](../../trial-engines/grok.md).

### Muse

You cannot choose it yet. This is the plan.

- You will sign in with your own account.
- Muse's provider has an automatic judge that can allow or refuse an action in
  your place. The setup will ask whether to turn it off. You can use Muse with
  either answer.
- If you leave it on, actions may go ahead or be refused without asking you. The
  dashboard does not show that the judge allowed or refused an action.
- The whole conversation so far is sent to the judge.
- Even with the judge off, some reads and writes happen without asking.
- For more detail, read the [Muse page](../../trial-engines/muse.md).

### Antigravity

You cannot choose it yet. This is the plan.

- The setup will ask whether you want to sign in with your own Google account or
  use a Gemini API key.
- With a Google account, use stays within the limits of your plan. An individual
  plan is for its holder only.
- If you sign in with a Google account, Antigravity's own log files keep your
  e-mail address. They are saved only inside the trial, but they stay after you
  sign out. They go when you [remove the trial](10-remove.md).
- With an API key, the owner of the key may have to pay for what is used.
- For more detail, read the [Antigravity page](../../trial-engines/antigravity.md).

---

[← Back to the contents](README.md)
