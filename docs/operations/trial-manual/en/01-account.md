---
status: implemented
last_updated: 2026-12-31
---

# 1. Get an account

[Contents](README.md) ·
[Next: 2. Prepare Docker →](02-docker.md)

**Prepare (1, 2)** → Download (3) → Start (4, 5, 6) →
Use (7, 8) → Stop and remove (9, 10)

On this page you choose an engine and prepare the account for it.

## Where you are

![Map of the trial. You work in the browser and check your account at the AI provider, which is on the internet.](../../../images/trial-manual/map/en-account.svg)

You work in your **browser**, the one you normally use. There you check your
account at the AI provider, the dashed box. The trial is not running yet.

## 1. Choose an engine

The engine is the program that an agent runs on. Choose from these five. One is
enough to begin.

| Engine | Provider | What you need |
| --- | --- | --- |
| Claude Code | Anthropic | A Claude plan: Pro, Max, Ultra, Team or Enterprise. Or a Claude Console account, which you pay by use |
| Codex | OpenAI | A ChatGPT plan: Plus, Pro, Business, Enterprise or Education. Or an OpenAI API key |
| Antigravity | Google | A personal Google account, or a Gemini API key |
| Grok | SpaceXSI | A Grok account, or an xAI API key |
| Muse Code | Meta | A Meta account and a Muse Code subscription, or a Meta API key |

If you do not know what an API key is, choose the plan or the account. We also
recommend these for personal use, because the terms for keys and for a Claude
Console account are mainly for business use. Before you use a key, see
[its terms, what it costs and how to get one](engines.md#api-keys).

What happens to the content you send, such as whether it is used for training,
[depends on the engine and the plan](engines.md).

If you already have one of these, start with that engine. You can
[add others later](09-stop-and-start.md#choose-the-folder-or-engines-again).

Claude Code does not work with the free plan. If you do not know what a Claude
Console account is, choose a plan. For ChatGPT Free and Go, the
official page offers Codex in the desktop app. The trial uses the Codex CLI, the
form used in a text window, and the plans in the table include it.

## 2. Check your account and plan

Open the provider's page for your engine and sign in. Check that you have what
the table above says you need.

- Claude Code: [Claude plans](https://claude.com/pricing) and
  [what Claude Code needs](https://code.claude.com/docs/en/setup)
- Codex: [ChatGPT plans](https://chatgpt.com/pricing) and
  [the plans that include Codex](https://learn.chatgpt.com/docs/pricing)
- Antigravity: [plans](https://antigravity.google/docs/plans)
- Grok: [plans](https://docs.grok.com/x-subscription/pricing)
- Muse Code: [subscriptions](https://dev.meta.ai/docs/muse-code/subscriptions)

Prices and plans change. Check the official pages before you pay for anything.

## 3. Only if you use Codex

With an API key there is nothing to do here. With a ChatGPT plan, turn on signing in
with a device code in the security settings of ChatGPT. You need it when you sign in
later. The [official page](https://learn.chatgpt.com/docs/auth) shows where it is. For a
company or school account, an administrator has to allow it.

If you do not use Codex, there is nothing to do here.

## Check that it worked

- You signed in to the provider's page with your own account.
- You have what the table above says you need.
- If you use Codex with a ChatGPT plan, signing in with a device code is turned on.

## If something goes wrong

- If you cannot find the device code setting, check whether you use a company
  or school account. If so, ask its administrator.
- For more about the terms, read [Engines and sign-in](engines.md).

---

[Contents](README.md) ·
[Next: 2. Prepare Docker →](02-docker.md)
