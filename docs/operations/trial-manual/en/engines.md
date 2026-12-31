---
status: implemented
last_updated: 2026-12-31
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

## API keys

With a key you pay the company for what the agents use, and one message can cause many
requests. Every agent in the trial can read the saved key.

The terms for keys and for a Claude Console account are mainly for business use.
For personal use, we recommend the plan or the account. The condition of each
company is under its engine below (read on 2026-12-31). The setup of version
`2026.12.30.2` shows only Google's, and earlier ones show none.

Before you create a key for Meta or xAI:

- **Meta:** register a payment method first, and create a new key. Do not paste
  the key that Meta makes for Muse Code by itself: it uses your subscription.
  In our test without a payment method, the first message failed with
  `API error 402` under **Details**
  ([about Muse Code's key](../../trial-engines/muse.md#sign-in-or-api-key)).
- **xAI:** if you can choose the kind of key, take `Grok API`. We have not tried
  a `Grok Build` key.

Create a separate key, set a limit if the company offers one, and revoke the key
when you no longer use it. The
[trial guide](../../standalone-trial.md#api-keys) has the pages for keys and
prices and explains how to replace or remove a key.

## The engines

| Engine | How you get access | What you need | Disk space |
| --- | --- | --- | --- |
| Claude Code | Sign in | A paid Claude plan, or a Claude Console account | About 0.3 GB |
| Codex | Sign in, or an API key | A ChatGPT plan that includes the Codex CLI, or an OpenAI API key | About 0.6 GB |
| Antigravity | Sign in, or an API key | A personal Google account, or a Gemini API key | About 0.5 GB |
| Grok | Sign in, or an API key | A Grok account, or an xAI API key | About 1.1 GB |
| Muse Code | Sign in, or an API key | A Meta account and a Muse Code subscription, or a Meta API key | About 1.1 GB |

We measured the disk space on Linux after one start. It grows as you use the
engine. The trial itself needs about 0.8 GB more.

Prices and plans change. Check the official pages before you pay for anything.
What you use follows the limits and fees of your own plan.

Your sign-ins are saved only inside the trial. If you already use an engine, the
trial does not read or change those settings and sign-ins.

## Your agreement with each provider

When you use an engine, your own agreement with the company behind it and that
company's terms apply, and kaoiro does not pay for your use. kaoiro has no
function that sends your sign-ins or keys to its developers. kaoiro is not
affiliated with or endorsed by any of these companies.

## Claude Code

- The setup asks which of two ways you want to sign in.
  - A Claude plan: Pro, Max, Ultra, Team or Enterprise. The free plan does not
    include Claude Code ([official page](https://code.claude.com/docs/en/setup)).
  - A Claude Console account: you pay for what you use. Anthropic's
    [Commercial Terms](https://www.anthropic.com/legal/commercial-terms) say that
    the services under them are not for consumer use. The
    [Consumer Terms for the UK](https://assets.claude.com/cd099a54334ea9929bbd4747c17a95fdfe654021.pdf)
    do include Console use by consumers who live there.
- You sign in with the official program, which opens during the setup. The
  setup has no place to enter an API key.
- With version `2026.12.30.2` on Linux, an agent replied with a real Claude
  Console account.

## Codex

- You use a ChatGPT plan or an [API key](#api-keys). You need a plan that includes the Codex CLI, the form of Codex used in a
  text window. The official table lists Plus, Pro, Business, Enterprise and
  Education ([official table](https://learn.chatgpt.com/docs/pricing)).
- An API key is under OpenAI's
  [Services Agreement](https://openai.com/policies/services-agreement/), which is
  for businesses and developers.
- With a plan, you sign in by typing a code from the terminal into your browser. This needs a
  [ChatGPT setting](01-account.md#3-only-if-you-use-codex) first.
- Codex has its own way of limiting where commands can act, called a sandbox.
  The trial runs Codex without it. Read
  [Points to note](cautions.md#requests-for-permission) too.

For more detail, read the [Codex page](../../trial-engines/codex.md).

## Antigravity

- You sign in with your own Google account or use a Gemini API key. The setup asks
  which one.
- With a Google account, use stays within the limits of your plan. An individual
  plan is for its holder only
  ([plans](https://antigravity.google/docs/plans)).
- If you sign in with a Google account, Antigravity's own log files keep your
  e-mail address. They are saved only inside the trial, but they stay after you
  sign out. They go when you [remove the trial](10-remove.md).
- Google's terms say that the Gemini API is for professional or business
  purposes, not for consumer use. They tell you not to send sensitive,
  confidential or personal information to its unpaid services, such as the free
  tier. If you offer an app using this API to users in the European Economic
  Area, Switzerland or the United Kingdom, you must use the paid services. Use
  counts as paid only if the key is from a Google Cloud project with active
  billing. The setup up to version `2026.12.30.1` does not show this. Read
  [Google's terms](https://aistudio.google.com/docs/terms), with the rules by
  region, before you choose a key (read on 2026-12-30).
- To get an API key, follow [Google's page](https://aistudio.google.com/docs/api-key).
  The owner of the key may have to pay for what is used.
- With an API key of the free tier, choose Gemini 3.8 Flash under "Model" when you
  launch an agent, because the default model is not in the free tier. On the free
  tier, Google uses what you send to improve its products
  ([prices and free tier](https://aistudio.google.com/docs/pricing)).
- The free tier allows only a few requests. Our screen showed 5 a minute and 20 a day
  for Gemini 3.8 Flash (2026-12-22). One message can use several of them. See your own
  limits [in AI Studio](https://aistudio.google.com/rate-limit)
  ([about the limits](https://aistudio.google.com/docs/rate-limits)).

For more detail, read the [Antigravity page](../../trial-engines/antigravity.md).

## Grok

- You use your own account or an [API key](#api-keys)
  ([plans](https://docs.grok.com/x-subscription/pricing)).
- For an API key, SpaceXSI's
  [Enterprise Terms](https://spacexsi.com/legal/terms-of-service-enterprise) allow use
  only for the customer's business purposes.
- The "Model" list also has models of other companies. These may use
  prepaid credit instead of what your plan includes. It depends on your plan, so
  read the [official page](https://docs.grok.com/x-subscription/extra-usage). If you
  are not sure, leave the default.
- When you switch the model of a running agent, the list also has Auto. If you choose
  it, the `model` line shows `default`, but it is not the "Default" of the launch
  screen. We have not checked which allowance Auto uses.
- If you deny an action, the answer ends there. Send your next message to go on.

For more detail, read the [Grok page](../../trial-engines/grok.md).

## Muse Code

- You use a Meta account that has a Muse Code subscription, or an
  [API key](#api-keys) ([about subscriptions](https://dev.meta.ai/docs/muse-code/subscriptions)).
- For an API key, Meta's [Model API Terms](https://dev.meta.ai/legal/terms-of-service)
  say that the service is intended for your commercial use, except where Meta
  expressly offers it for personal or consumer use, such as through a consumer
  subscription.
- Muse's provider has an automatic judge that can allow or refuse an action in
  your place. The setup asks whether to leave permissions to it. You can use Muse
  with either answer.
- If you do, actions may go ahead or be refused without asking you, and
  the dashboard does not show it. The whole conversation so far is sent to the
  judge.
- Even with the judge off, some reads and writes happen without asking.
- With the account, the setup asks whether the provider may use what you send to train
  its AI. If you
  press only Enter, the answer is no. If you say yes, you get a higher usage limit.
  kaoiro passes your answer to Muse Code at every start. We have not checked what
  the provider then does with it.
- If you say yes, Meta's terms do not allow you to send sensitive or personal
  information, or information or code that you want or have to keep
  confidential. Files and earlier conversations count too when an agent includes
  them in a request. The setup up to version `2026.12.30.1` does not show this,
  so read [Meta's page](https://dev.meta.ai/help/subscriptions/muse-code-contributor-mode)
  before you say yes (read on 2026-12-30).
- In our tests, Muse could not run shell commands here, even when allowed.

For more detail, read the [Muse page](../../trial-engines/muse.md).

## What we have not checked yet

We have not checked these yet for the engines other than Claude Code.

- Signing in and an answer on Windows with Docker Desktop. We have not checked
  this for Claude Code either. With Docker Engine inside Ubuntu, all five engines
  answered ([what we checked](02-docker.md#on-windows)).
- API keys of these engines on a Mac or on Windows.
- Antigravity with plans other than Google AI Pro, and the screen that asks for a
  plan while you sign in.
- An answer from Antigravity with an API key of the free tier. We tried, but got none
  ([details](../../trial-engines/antigravity.md#sign-in-or-api-key)).

---

[← Back to the contents](README.md)
