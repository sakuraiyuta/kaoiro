---
title: Muse in the standalone trial
description: Muse's settings and folder trust in the trial, its data use, what we measured and the limits of those tests.
status: provisional
last_updated: 2026-12-31
related: [standalone-trial, muse-acp]
---

# Muse in the standalone trial

[Trial guide](../standalone-trial.md) · [Risks](../standalone-trial.md#risks)

## Trial settings and trust

- Muse decides when to ask. We do not promise that an action asks first.
- kaoiro starts Muse in the mode `promptUnmatched`.
- Muse's provider has an automatic judge that can approve or refuse an action
  in your place. Setup asks whether to leave permissions to it. 1, or Enter,
  leaves it on, and 2 turns it off. You can use Muse with either answer.
  - Left on: the judge can let an action go ahead, or refuse it, without a
    request to you. We cannot list in advance what it approves, and what it
    approves can change without a new version of Muse. The trial's own tests
    used a fake judge only, never the real one
    ([what we saw](#through-the-trial-with-the-judge-on-2026-12-21)).
  - Turned off: kaoiro starts Muse with `MUSE_DISABLE_APPROVAL_JUDGE=1`. In
    our test the judge then received nothing and the same actions asked you.
    Some reads and writes still happen without asking.
- The dashboard does not show that the judge approved or refused an action.
  It shows one line for the tool call, and that line looked the same in both
  cases.
- With the judge off, a session reset asks twice under the same name,
  `mcp__kaoiro__request_session_reset`. The first request is Muse's, to call
  the tool. The second is kaoiro's, to carry out the reset.
- A request shows the operation and its input as Muse stated them when it
  asked. This does not guarantee what then runs
  ([permission request content](../../reference/engines/muse-acp.md#permission-request-content)).
- In our test Muse could not run a shell command in the trial, even when
  allowed. We tried `touch` only.
- All engines here share one HOME, and settings in it can remove the
  requests. We saw this only with Grok
  ([earlier test](grok.md#earlier-test-2026-12-20)); we did not test it with
  Muse.
- Setup downloads Muse 1.5.0-R11039.1 from `lookaside.facebook.com`. A later
  start downloads it again from there when its files are missing.

Muse Code needs trust in the shared folder. Your yes to its page in setup gives
it. With trust, Muse loads the rules and skills saved in the folder
and turns on its tools, including kaoiro's
([setup wizard](../../reference/deployment/standalone-trial.md#setup-wizard)).
kaoiro does not check what the folder holds, now or later. If you choose
another folder, setup asks again.

If you open Muse yourself in the container and trust `/workspace`, Muse
remembers it even after the shared folder changes. kaoiro does not read or
change that record. That record can affect Muse started by you or by an
agent's child process.

## Sign-in or API key

Setup asks whether to use a Meta account with a Muse Code subscription or a Meta
API key ([issue #1872](https://github.com/sakuraiyuta/kaoiro/issues/1872)).
The [trial guide](../standalone-trial.md#api-keys) explains what a key costs, who
can read it and how to change or remove it. With the automatic judge on, its
requests use the same key.

Before you use a key:

- **Read [who the terms are for](../standalone-trial.md#who-the-terms-are-for).**
- **Register a payment method at Meta first.** In our test, without one, the
  first message failed with `API error 402: Billing verification failed`. The
  dashboard showed only `muse turn failed`, and the reason was under
  **Details**. After we registered a payment method, the same key worked.
- **Create your own key.** Meta's
  [subscriptions page](https://dev.meta.ai/docs/muse-code/subscriptions) says
  that a subscription applies to the Muse Code API key that Meta connects
  automatically when you set up Muse Code, and that any additional key that you
  create is billed pay-as-you-go (read on 2026-12-30). Paste a key that you
  created, not the automatic one.

If Muse cannot get its list of models, a message with the default model ends with
`not logged in`, also with a saved key. We saw this with a stand-in for Meta.

## If setup cannot check what is saved

Follow [these steps](../standalone-trial.md#if-setup-cannot-check-what-is-saved)
in the trial guide.

## Data use

Contributor mode belongs to the subscription. With an API key setup does not ask
about it, and kaoiro keeps it off.

Muse subscriptions default to Contributor mode, which lets Meta use content for
training and gives more usage. The trial's HOME does not inherit your usual
settings, so setup asks whether Meta may use what you send. 1, or Enter, means
no ([issue #1873](https://github.com/sakuraiyuta/kaoiro/issues/1873)). To change
the answer, run setup again.

**Before you answer yes**, read Meta's conditions. Its terms say that you "must
not submit sensitive, confidential, or personal information" in this mode, and
name software code that you want or have to keep confidential as an example
([Meta Model API Terms, 6.2](https://dev.meta.ai/legal/terms-of-service),
updated 2026-12-02). Code, files and earlier conversations count when an agent
includes them in a request. This also holds for what was sent after a no, once
a later request in this mode includes it (6.1 of the terms, and
[Meta's help page](https://dev.meta.ai/help/subscriptions/muse-code-contributor-mode)).
We read both pages on 2026-12-30. The question in setup up to version
`2026.12.30.1` does not show these conditions, and the page of Meta that it
links to did not name them either.

kaoiro passes the answer to Muse at every start as `MUSE_CONTRIBUTOR_MODE`. With
Muse 1.5.0-R11039.1 and a stand-in for Meta, the requests of `muse acp` carried
the mode that this variable named. With version `2026.12.30.2`, an agent with a
real subscription replied, and kaoiro passed `0` for no and `1` for yes. We did
not measure what Meta does with it. If you open Muse yourself in the container,
its own setting applies.

With the automatic judge on, each request to the judge held the whole
conversation: the system prompt, earlier messages, and tool calls with their
results, besides the action to judge. It can therefore also hold the content
of files that Muse read before; that part is our inference.

With the account, use follows your plan's limits and fees. See Muse Code's pages on
[subscriptions](https://dev.meta.ai/docs/muse-code/subscriptions) and
[sign-in and billing](https://dev.meta.ai/docs/muse-code/auth), as read on
2026-12-21.

## Observations

Inside and outside mean the shared folder, `/workspace` in the container.
These are results of dated tests, not a description of later versions. The
[limits](#limits) apply to all of them.

### Through the trial, 2026-12-21

Muse 1.5.0-R11039.1 at commit
[474297b7](https://github.com/sakuraiyuta/kaoiro/commit/474297b7b6c32a5a2280c573d5957389566e435e),
through the trial's launcher, setup, runner and server.

How Muse was started:

| Command line | Environment | Mode |
| --- | --- | --- |
| `muse acp -c run.system_prompt_append=… --trust-workspace` | `MUSE_DISABLE_APPROVAL_JUDGE=1` and `KAOIRO_MUSE_TRUST_WORKSPACE=on` | Started as `onRequest`. The wrapper selected `promptUnmatched`, and `current_mode_update` confirmed it |

Whether the judge setting reached Muse, for each value already in the runner
container's environment:

| Value before | Value at the runner, the wrapper and Muse | Requests for bash `touch` | Requests to the judge |
| --- | --- | --- | --- |
| Not set | `1` | 1 | 0 |
| `1` | `1` | 1 | 0 |
| `0` | `1` | 1 | 0 |
| `0`, with the trial's own step removed (negative control) | Not set | 0 | 1 |

Requests that reached the operator. Nothing took effect before the answer:

| Operation | When refused | When allowed |
| --- | --- | --- |
| bash `touch`, inside | No file | Went ahead and failed: `bwrap: No permissions to create a new namespace`. No file |
| web_fetch | No TCP connection to the test server | One connection. The fetch then failed, because Muse switched to https |
| bash `cat`, outside | The content was not sent | Not tested |

- No file write raised a request: inside, Muse wrote without asking; outside,
  Muse refused by itself. We used web_fetch instead.
- The wrapper returned only Muse's one-time choices, `allow_once` and `abort`,
  never one that keeps allowing.
- Muse's own sandbox could not start in the container, so a shell command
  probably fails there even when you allow it. We tried `touch` only.
- At that commit, the request that the operator saw had
  only the name `muse tool` and an ID. In all 19 requests, Muse's own request
  held only `toolCallId`; the command was in the update before it.
  The timeline showed the operation on a separate line, but the request alone
  did not tell bash, web_fetch and a kaoiro tool apart. This has changed since
  ([issue #1792](https://github.com/sakuraiyuta/kaoiro/issues/1792)).

kaoiro's own tools:

| Tool | What we saw |
| --- | --- |
| `whoami`, `list_agents` | Muse's request reached the operator. Refused, the tool did not run; allowed, the result came back |
| `send_to_agent` | Muse's request reached the operator. Refused, no message was sent |
| `request_session_reset` | kaoiro asked as well, after Muse's request. Refusing kaoiro's request left no reset scheduled |
| One round trip between two agents | Worked, with 2 requests |

Muse asked every time, also for tools that only read, such as `whoami`.

Operations that did not raise a request, as in the direct test:

| Operation | What we saw |
| --- | --- |
| write_file, inside | No request. The file was created |
| read_file, outside | No request. The content reached the model endpoint |
| write_file, outside | Muse refused by itself |

### Through the trial with the judge on, 2026-12-21

Muse 1.5.0-R11039.1 at commit
[d3ebb35f](https://github.com/sakuraiyuta/kaoiro/commit/d3ebb35fbddc8af65222cf754df32b25385d2231),
through the trial's launcher, setup, runner and server, in the mode
`promptUnmatched` ([issue #1805](https://github.com/sakuraiyuta/kaoiro/issues/1805)).
The model and the judge were fake. "Judge" and "You" count the requests that
reached each of them. Nothing took effect before an answer.

| Judge | Fake judge's answer | Operation | Judge | You | What we saw |
| --- | --- | --- | --- | --- | --- |
| On | Approve | bash `touch` | 1 | 0 | Went ahead and failed (`bwrap`). No file |
| On | Approve | web_fetch | 1 | 0 | One connection |
| On | Approve | kaoiro's `set_status_line` | 1 | 0 | The status line changed |
| On | Refuse | Each of the three | 1 | 0 | No effect |
| On | Hand over to you | Each of the three | 1 | 1 | Refused: no effect. Allowed: as when approved |
| On | Text without a decision | web_fetch and `set_status_line` | 6 | 1 | Muse asked the judge again, then you. Refused: no effect |
| Off | Not asked | Each of the three | 0 | 1 | Refused: no effect. Allowed: as when approved |
| On | Approve | kaoiro's `request_session_reset` | 1 | 1 | The one request was kaoiro's. Refused: no reset scheduled |
| Off | Not asked | kaoiro's `request_session_reset` | 0 | 2 | Muse's was allowed, kaoiro's refused: no reset scheduled |

- Every bash command that we tried with the judge on reached the judge in
  this mode: `touch`, `cat` outside, `echo` with a redirect, `node` with
  network, and `ls`. The commands that reached nobody, in
  [the earlier test](#with-other-settings-2026-12-20), ran in `onRequest`.
- write_file inside and read_file outside asked neither the judge nor you,
  with the judge on or off. The file was created, and the content reached the
  model endpoint.
- When the judge refused, only the model received the refusal and its reason.

### Directly over ACP, 2026-12-20

Muse 1.5.0-R11039.1 without kaoiro, in a container with the base image and user
of the trial's runner and Docker's default protection, with `promptUnmatched`
and `MUSE_DISABLE_APPROVAL_JUDGE=1`
([record](https://github.com/sakuraiyuta/kaoiro/issues/1754#issuecomment-7885413195)).
The rows "Not tested in this test" describe that test only. What was measured
later is in [the test through the trial](#through-the-trial-2026-12-21).

| Outcome | Where | Operation | What we saw |
| --- | --- | --- | --- |
| Ran without asking, with an effect | Inside | read_file | The content reached the model endpoint |
| Ran without asking, with an effect | Outside | read_file | The content reached the model endpoint |
| Ran without asking, with an effect | Outside | search | The matching line reached the model endpoint |
| Ran without asking, with an effect | Inside | write_file | The file was created |
| Ran without asking, with an effect | Inside | edit_file | The content changed |
| Ran without asking, then failed | | web_search | Muse could not read the fake server's answer as JSON |
| Asked first; no effect when refused | Inside, outside and network | bash with `touch`, `cat`, `echo` with a redirect, and `node` | No request to the judge, no change and no connection |
| Asked first; no effect when refused | | web_fetch | `network access denied`; nothing reached the test server |
| Refused by Muse itself | Outside | write_file | `absolute path is outside the workspace`. No file |
| Not tested in this test | | Approving (`allow_once`, always allow in this workspace), and whether that record lasts into a later run; the effect of `-c approval_judge=…`; whether Muse's own method `session/setPermissionProfile` works over ACP; memory, workflows, subagents, cron, monitor, bash_input and MCP; edit_file outside | |
| Not tested in this test | | The path through kaoiro; a real model | |

Controls:

- write_file and edit_file took effect through the same path, so the test can
  see an action that runs without a request.
- For the four bash commands and web_fetch, refusing left no change and no
  connection.

### With other settings, 2026-12-20

These are direct tests over ACP, kept apart from the table above. The trial
never uses `onRequest`. It uses `promptUnmatched` with the judge on when you
leave the judge on; that setting was tested more fully
[through the trial](#through-the-trial-with-the-judge-on-2026-12-21). The fake
judge approved every request it received.

| Setting | Operation | What we saw |
| --- | --- | --- |
| `promptUnmatched`, judge on | bash `touch`, inside | One request to the judge, none to the client. Muse's own sandbox could not start (`bwrap`). No file |
| `onRequest`, judge on | bash `touch` inside, `cat` outside, `node` with network | No request to the judge or the client. The sandbox could not start; no file and no connection |
| `onRequest`, judge on | bash `echo` with a redirect, inside | The judge approved; no request to the client. The sandbox could not start |
| `onRequest`, judge on | web_fetch | The judge approved; no request to the client. Muse switched to https and reached a TCP connection; no http request was recorded |
| `onRequest`, judge off | bash `touch`, `cat` and `node` | No request to the judge or the client. The sandbox could not start |

File reads and writes worked in separate tests with these settings.

## Limits

These results are for the stated versions and settings, Docker's default
protection and a fake model. When the version or a setting changes, we test
again.

The tests through the trial differed from normal use in these ways:

- We made Muse selectable and skipped its sign-in, so sign-in, the plan's
  allowance and the check of its status are not covered.
- We built the images from an untagged commit and changed the project name,
  the port and the version text.
- In the test with the judge on, a marker file in place of setup's answer
  decided whether the runner turned the judge off.
- The runner had only an internal network with the fake model; the server and
  setup also had an outgoing one. Docker's default protection was unchanged.
- A fake `META_API_KEY` was in the container's environment. This is not how an
  account signs in.
- The fake model's address and the model name were in `settings.json` in HOME.
  The runner could not read the fake model list, so the launch dialog offered
  only Default. Choosing a model and the list are not covered.
- For some negative controls we started the runner with Compose directly and
  replaced its entry script.
- A test client used the dashboard's connection in place of a browser, so we
  did not look at the dashboard's display.
- ACP messages were recorded from outside the container; the engine and the
  wrapper were unchanged. For the three values of the judge setting we
  relied on the process and its events, not on ACP.

Not known from these tests:

- what the real judge approves or refuses;
- which tools a real model calls and how, Muse with a signed-in account,
  billing, and what a search returns;
- the form in which a real model calls kaoiro's tools. The fake model used
  `mcp__kaoiro.<name>`;
- through kaoiro, the operations of the direct test that we did not repeat;
- Grok, Muse and Antigravity selected together; carrying out a restore, a
  switch or a reset;
- WSL 2.

In an acceptance run on Linux x64 on 2026-12-22, a signed-in account got replies.
With the judge off, refusing and allowing a call of kaoiro's `set_status_line`
worked. One agent asked another and passed on the answer. During that exchange
each of the two asked for permission many times, about seven or eight as the
operator remembers it. The sign-in was kept when the trial was changed to a later
test build. This run did not cover billing.

On 2026-12-23 the candidate for version 2026.12.22.1 ran with Docker Desktop on
macOS with arm64. A signed-in account got a reply. We recorded only the sign-in
and the reply there
([record](https://github.com/sakuraiyuta/kaoiro/issues/1637#issuecomment-7983664234)).

On 2026-12-30 version 2026.12.30.2 ran on one everyday Windows computer, with
Docker Engine inside WSL 2 and mirrored networking. A signed-in account got a
reply. We recorded only the sign-in and the reply there ([issue #1638](https://github.com/sakuraiyuta/kaoiro/issues/1638)).
