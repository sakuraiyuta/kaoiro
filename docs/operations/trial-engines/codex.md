---
title: Codex in the standalone trial
description: How Codex is set up in the trial, what we observed, and its sign-in or API key.
status: implemented
last_updated: 2027-01-02
related: [standalone-trial]
---

# Codex in the standalone trial

[Trial guide](../standalone-trial.md) · [Risks](../standalone-trial.md#risks)

## Settings and approvals

Codex runs in the trial without its own command sandbox. The trial keeps
Docker's default protection, and in our tests that sandbox did not start
under it. Commands that Codex runs can read, change or delete files in your
shared folder and in the trial's agent storage, including saved sign-ins and
settings, and can use the network.

kaoiro starts new Codex agents with the approval setting `untrusted`. Codex
decides when to ask. kaoiro can show you approval requests for the agent's
current turn. Declining a request shown by kaoiro stops only that request.

You can change an agent's approval in kaoiro://agents. With `on-request`,
Codex asked less often in our tests. With `never`, kaoiro tells Codex not to
ask, and there is still no sandbox. Your choice stays with that agent when
you restore it.

kaoiro shows a direct sub-agent's approval request while its parent turn is
running. It refuses requests from grandchildren, after the parent turn ends,
and from children created in an earlier parent turn. Requests arriving before
the child is identified are also refused. What Codex runs without asking is
not affected. A request does not show
where a link leads, what a script contains or content over 16 KiB.

kaoiro://agents offers no sandbox or network setting for Codex here. If
another client names a different value at launch, the server answers
`invalid value: sandbox` or `invalid value: network_access` and creates no
agent.

Codex keeps its settings in `/state/home/.codex/` inside the trial. The
`~/.codex` folder on your computer has no effect here. Codex can send usage
statistics to OpenAI. To turn them off, run this while the trial is running.
It sets `enabled = false` under `[analytics]` in `config.toml` in that folder.
If the file already mentions analytics, it changes nothing and says so. Then
set the value in that file yourself. Agents that you start later use it.

```sh
docker exec kaoiro-trial-runner-1 sh -c 'cd /state/home/.codex &&
  if grep -qs analytics config.toml
  then echo "config.toml has analytics settings. Check for enabled = false."
  else printf "\n[analytics]\nenabled = false\n" >> config.toml; fi'
```

The command above leaves feature settings enabled. Starting with Codex
0.180.0, a signed-in app-server can fetch them even with analytics off.
To stop that lookup, set `statsig_gates = false` under `[features]` in
`/state/home/.codex/config.toml` inside the trial. Add the section only if
it is missing. The setting applies to agents you start afterwards. See
[Usage statistics](../../reference/engines/codex-app-server.md#usage-statistics).

## Observations

In our tests Codex asked even to read a file, so expect several requests for
a small task.

These ran without a request in our tests. They are examples, not a complete
list:

- rules and MCP servers in `.codex/` of the shared folder, from the first
  message. Codex recorded the folder as trusted by itself
- commands that a rule in `/state/home/.codex/rules/` allowed, and shell
  start-up files in `/state/home`. An approved command or another engine's
  agent can write both, and new rules applied from the next session
- input to a terminal you had approved, and an approved program that was
  still running
- web searches, opening images and most kaoiro tools

## Sign-in or API key

Setup asks whether to use a ChatGPT plan or an OpenAI API key
([issue #1870](https://github.com/sakuraiyuta/kaoiro/issues/1870)).
The [trial guide](../standalone-trial.md#api-keys) explains what a key costs, who
can read it and how to change or remove it. kaoiro://agents lists the models for
the method that you chose, but your key may not be allowed to use all of them.
Before you choose a key, read
[who the terms are for](../standalone-trial.md#who-the-terms-are-for).

To sign out without setup, see
[sign-in outside the wizard](../../reference/deployment/standalone-trial.md#sign-in-outside-the-wizard).

## If setup cannot check what is saved

Follow [these steps](../standalone-trial.md#if-setup-cannot-check-what-is-saved)
in the trial guide.
