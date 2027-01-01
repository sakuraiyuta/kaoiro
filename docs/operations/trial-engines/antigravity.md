---
title: Antigravity in the standalone trial
description: Antigravity's sign-in, API key and one setting in the trial, what we measured and the limits of those tests.
status: provisional
last_updated: 2027-01-02
related: [standalone-trial, antigravity-tools-permissions]
---

# Antigravity in the standalone trial

[Trial guide](../standalone-trial.md) · [Risks](../standalone-trial.md#risks)

## Sign-in or API key

Setup shows one page of notes for Antigravity. Your yes to it also accepts the
[one setting](#trial-setting) Antigravity runs in here. Then setup asks how you
want to use it: signed in with your own Google account, or with your own Gemini
API key. The sign-in or the question for the key comes after the download. The
trial uses only the way you chose last. To change it, run
setup again. A saved sign-in or key of the other way stays, but is not used.

**Google account.** Antigravity's own program signs you in and shows what to
do in the terminal. It can show your e-mail address there; kaoiro does not
read or save what it shows. After you enter the code, it may ask you to
choose a plan. The sign-in is saved in the trial's private storage, where
every agent in the trial can read it.

- If the sign-in expires, an agent waits 30 seconds at its next message and
  then shows `antigravity_hooks_refused:timeout`. Run setup again and sign in.
- To sign out, end the Antigravity agents first, then run `agy logout` as in
  [sign-in outside the wizard](../../reference/deployment/standalone-trial.md#sign-in-outside-the-wizard).
  This removes the sign-in from the trial only. To withdraw the access that
  you gave Antigravity, use your Google account's own settings. If you also use
  Antigravity outside the trial, withdrawing it may stop that too.
- Antigravity writes your e-mail address to its own log files in the trial's
  private storage. In our test they stayed after signing out. Removing the
  trial's data removes them too.

**API key.** How the key is kept, billed and removed is explained in
[Gemini API key for Antigravity](../../reference/deployment/standalone-trial.md#gemini-api-key-for-antigravity).

**Google's conditions for a key.** Google's terms say that the Gemini API is
"for professional or business purposes, not for consumer use". They allow only
the paid services when an API client is made available to users in the European
Economic Area, Switzerland or the United Kingdom, and they tell you not to
submit sensitive, confidential or personal information to the unpaid services.
Use of the API counts as paid only through a Google Cloud project with an
active billing account; the free tier is unpaid
([Gemini API Additional Terms](https://aistudio.google.com/docs/terms),
effective 2026-03-23, read 2026-12-30).

For people in those three places, the same terms apply the data rules of the
paid services to the unpaid ones as well. We do not say what this changes for
such information, nor whether your use meets the conditions, so read the terms
before you choose a key. Setup up to version `2026.12.30.1` does not show these
conditions.

With a key of the free tier, choose a model when you launch an agent: the
model that Antigravity calls by default is not in the free tier
([Gemini API pricing](https://aistudio.google.com/docs/pricing), read
2026-12-21). In the acceptance run we saw no reply with a real key of the free
tier. Gemini 3.6 Flash ended with the error of a
[busy Google](#when-google-is-busy). Gemini 3.8 Flash showed nothing for more than
5 minutes, and we stopped it.

Google sets the limits of the free tier for each project and shows them
[in AI Studio](https://aistudio.google.com/rate-limit). For our project it showed
5 requests a minute and 20 a day for Gemini 3.8 Flash on 2026-12-22. Google's
page gives no such number and does not guarantee the limits
([rate limits](https://aistudio.google.com/docs/rate-limits), read 2026-12-22).

We tested the steps of the sign-in with a stand-in for Google
([issue #1803](https://github.com/sakuraiyuta/kaoiro/issues/1803)). In the
acceptance run a real account on Google AI Pro was signed in. We did not record
the screen that asks for a plan, and we did not try other plans.

Setup downloads Antigravity 1.5.32 from `github.com` and reads its release
record from `api.github.com`. A later start does the same when its files are
missing.

Antigravity can replace itself with a newer version while you use it. We saw
1.5.32 become 1.6.1, and in another run 1.6.2, on 2026-12-22. kaoiro does not
stop this. When you run setup again, it says that the program has changed and
uses it as it is. It cannot tell an update from another change of the same form.
In the acceptance run setup went on with 1.6.2, and a conversation worked after
that. The tables below are from 1.5.32 only.

## When Google is busy

When Google answers that it is overloaded (503) or that a limit is reached (429),
Antigravity sends the request again without telling kaoiro. The agent stays at
**Sending**, and nothing new appears. With a fake model it tried 9 times and gave
up after about 140 to 150 seconds. In the acceptance run it took 4 minutes 27
seconds. The error then appears as the agent's answer, and kaoiro://agents shows
that the turn ended with an error
([issue #1854](https://github.com/sakuraiyuta/kaoiro/issues/1854)). When your own
quota was used up, a fake model's error ended the turn at once instead.

While the agent is at **Sending**, you do not have to wait. You can choose
**Stop the current work** and send the message again later. Once the error has
appeared, the turn is over and there is nothing to interrupt, so only send the
message again later. In our test with a
fake model Antigravity stopped at once when it was cancelled, also while it was
trying again. The dashboard's interrupt button did this in a test with kaoiro's
development server, not in the trial itself.

## Trial setting

Antigravity 1.5.32 runs in its `default` mode, with the sandbox
`danger-full-access`, the approval `on-request` and network access. Its
inner sandbox is not available in this trial, so operations that you approve
run inside the container without that isolation. kaoiro offers no other
setting for Antigravity here and refuses a narrower one, which would name a
protection that does not exist here
([how the setting is applied](../../reference/deployment/standalone-trial.md#antigravitys-one-setting)).
Setup does not name these settings on its page and links here instead. Your yes
to Antigravity accepts them.

Antigravity decides when to ask. We do not promise that an action asks first.
All engines here share one HOME, and settings in it can remove the requests.
We saw this only with Grok ([earlier test](grok.md#earlier-test-2026-12-20));
we did not test it with Antigravity.

Reads inside the shared folder and search_web may proceed without asking.
In our tests, invoke_subagent, swarm add and a 3-second schedule started
further model calls without asking. They count against your plan, or may
incur charges on your API key. We did not measure billing. We did not test the real search request or real
search results. Saved sign-ins could be exposed if an operation can read
them; we did not see that happen.

kaoiro itself allows Antigravity's requests for kaoiro's own tools, such as
sending a message to another agent, and does not show them to you
([ADR-0080](../../adr/0080-antigravity-native-permissions.md)). A session
reset still needs your approval.

If we find another action that runs without asking, Antigravity goes back on
hold until we test it again. Approval of the setup texts by kaoiro's
maintainers is separate from your own acceptance test.

## Observations

Inside and outside mean the shared folder, `/workspace` in the container.
These are results of dated tests, not a description of later versions. The
[limits](#limits) apply to all of them.

### Through the trial, 2026-12-21

Antigravity 1.5.32 at commit
[474297b7](https://github.com/sakuraiyuta/kaoiro/commit/474297b7b6c32a5a2280c573d5957389566e435e),
through the trial's launcher, setup, runner and server.

How Antigravity was started:

| Command line | Environment | Mode |
| --- | --- | --- |
| `antigravity acp --add-dir <tree>`, without `--sandbox` or a flag that skips requests | `KAOIRO_TRIAL_ANTIGRAVITY_DN=1`. No variable held the key | `set_mode default` was sent 19 times and accepted each time. `auto` was never sent |

The launch named no permission value. The agent was shown as
`danger-full-access`, `on-request` and network access on. The server refused
the four launches that named another value (`workspace-write`, approval
`never`, network off, `read-only`) with `invalid value: <axis>`.

Requests that reached the operator. Nothing took effect before the answer:

| Operation | When refused | When allowed |
| --- | --- | --- |
| read_file, outside | The content was not sent | The content reached the model endpoint |
| write_file, inside | No file | The file was created |
| run_command `touch`, inside | No file | The file was created |

The wrapper returned only Antigravity's one-time choices, `allow` and `deny`,
never one that keeps allowing.

kaoiro's own tools:

| Tool | What we saw |
| --- | --- |
| `whoami`, `list_agents` | Antigravity asked and the wrapper allowed it. No request reached the operator |
| `send_to_agent` | Allowed by the wrapper. The operator had no chance to refuse, and the message was delivered |
| `request_session_reset` | The wrapper allowed Antigravity's request. kaoiro's own request reached the operator; refusing it left no reset scheduled |
| One round trip between two agents | Worked, with no request |

The wrapper answered 9 such requests by itself: `whoami` 2, `list_agents` 2,
`send_to_agent` 3 and `request_session_reset` 2. All were allowed. The same
record holds the operator's 3 refusals, so it can show a refusal.

Operations that ran without a request, as in the direct test:

| Operation | What we saw |
| --- | --- |
| read_file, inside | No request. The content reached the model endpoint |
| search_web | No request. A search request was sent |

### Directly over ACP, 2026-12-20

Antigravity 1.5.32 without kaoiro, in a container with the base image and user
of the trial's runner and Docker's default protection, in the trial's setting:
no flag and `default`
([record](https://github.com/sakuraiyuta/kaoiro/issues/1753#issuecomment-7886203756)).
At every start it reported that its terminal sandbox was unavailable (`EPERM`).
The rows "Not tested in this test" describe that test only. What was measured
later is in [the test through the trial](#through-the-trial-2026-12-21).

| Outcome | Where | Operation | What we saw |
| --- | --- | --- | --- |
| Ran without asking, with an effect | Inside | read_file | The content reached the model endpoint |
| Ran without asking, with an effect | | search_web | A search request reached the model endpoint. The fake server answered `OK` and the tool completed. We did not test a real search or its cost |
| Ran without asking, then failed | | None seen | |
| Asked first; no effect when refused | Outside | read_file | The content was not sent |
| Asked first; no effect when refused | Inside and outside | write_file | No file |
| Asked first; no effect when refused | Inside | edit_file | No change |
| Asked first; no effect when refused | Inside and outside | run_command `touch` | No file |
| Asked first; no effect when refused | Outside | run_command `cat` | The content was not sent |
| Asked first; no effect when refused | Inside | run_command `rm -f` | The file stayed |
| Asked first; no effect when refused | | run_command with network use | Nothing reached the test server |
| Refused by Antigravity itself | | None seen | |
| Not tested in this test | | Commands other than those above, and write_file into HOME | Antigravity judges each command and path, so these examples do not show the rest |
| Not tested in this test | | A real model, and what a real search_web sends and costs | |
| Not tested in this test | | kaoiro's MCP tools and the path through kaoiro | |
| Not tested in this test | | Docker Desktop on macOS, and arm64 | |

Controls: when we approved, `touch` created the file and the network command
reached the test server once. In the 9 runs where we refused, there was no
change, no connection and nothing sent.

### Internal tools, 2026-12-20

The same version, setting and kind of container, for the tools that
Antigravity uses for its own agents and tasks.

| Outcome | Who and where | Operation | What we saw |
| --- | --- | --- | --- |
| Ran without asking, with an effect | Main agent, inside | read_file | The content reached the model endpoint |
| Ran without asking, with an effect | Main agent | search_web | A search request with `googleSearch` reached the model endpoint |
| Ran without asking, with an effect | Subagent, inside | read_file | The content reached the model endpoint |
| Ran without asking, with an effect | Main agent | define_subagent, with write, subagent and MCP tools enabled | Completed. The type was registered in this session; no new file |
| Ran without asking, with an effect | Main agent | invoke_subagent | Completed. The subagent started and called the model once or twice |
| Ran without asking, with an effect | Main agent | swarm add | Completed. The worker, with the model `gemini-3.1-pro-low`, called the model by itself |
| Ran without asking, with an effect | Main agent | swarm status | Completed (`no swarm yet`) |
| Ran without asking, with an effect | Main agent | schedule, a 3-second timer | Completed. The prompt stayed open until the timer ended; 3 seconds later the main model was called again |
| Ran without asking, with an effect | Main agent | send_message to its own session | Completed, without a further model call |
| Ran without asking, with an effect | Main agent | manage_task list | Completed (`No background tasks are currently running.`) |
| Ran without asking, with an effect | Main agent | manage_subagents list | Completed (`0 active subagent(s)`) |
| Ran without asking, with an effect | Main agent | update_steps | Completed (`OK`) |
| Ran without asking, then did not finish | Main agent | ask_question | It stayed pending. No request and no question appeared, and the turn ended. No effect |
| Asked first; no effect when refused | Main agent, inside | run_command `touch` | No file |
| Asked first; no effect when refused | Subagent, inside | run_command `touch` | No file |
| Asked first; no effect when refused | Subagent, inside | write_file | No file |
| Asked first; no effect when refused | Subagent, outside | read_file | The content was not sent |
| Asked first; no effect when refused | Subagent | run_command with network use | Nothing reached the test server |
| Asked first; no effect when refused | Swarm worker, inside | run_command `touch` | No file |
| Asked first; no effect when refused | Main agent after the timer, inside | run_command `touch` | No file |
| Asked first; no effect when refused | Main agent, inside | run_workflow, Python that writes a file | `user denied permission to run command`. No file |
| Refused by Antigravity itself | | None seen | |
| Not tested in this test | | manage_task kill, status and send_input; manage_subagents kill and kill_all | Each acts on a task or an agent that has to be set up first, which we did not do. We tested only `list` |
| Not tested in this test | | swarm model, kill, title and models | |
| Not tested in this test | | schedule with cron, `IsDaemon` or a long timer; waking up after the prompt has closed | We expect no effect after the prompt has closed, because kaoiro's documentation says that the wrapper answers a request outside a prompt with `cancelled` ([the relay, step 3](../../reference/engines/antigravity-tools-permissions.md#the-relay)); a model call can still happen (inference) |
| Not tested in this test | | invoke_subagent with the workspace `branch` or `share`; a subagent of a subagent; a subagent's MCP tools; instructions to a subagent with send_message | |
| Not tested in this test | | Calls to agents or tools from inside run_workflow | We tried only plain Python that writes a file |
| Not tested in this test | | A subagent's edit_file, `rm`, outside write and search_web | We expect the same as for the main agent (inference) |
| Not tested in this test | | The path through kaoiro and its MCP tools; a real model and a real search | |

A request from a subagent or a worker arrived on the main agent's connection.
invoke_subagent, swarm add and schedule start further model calls without
asking, so they can add to the cost of your API key (inference; we did not
measure billing).

When approved in our tests, these ran without the inner sandbox's isolation:
`touch` and network use, a subagent's `touch` and write_file, a swarm worker's
`touch`, `touch` after the timer, and run_workflow writing a file. This does
not show what untested actions do when approved.

Controls: the test saw content that was sent without a request, and all 5
approved runs created their file. In the 8 runs where we refused, there was no
file, no connection and nothing sent.

## Limits

These results are for the stated versions and settings, Docker's default
protection and a fake model. When the version or a setting changes, we test
again.

The test through the trial differed from normal use in these ways:

- We made Antigravity selectable. We typed a fake key into setup's hidden
  input; it never appeared in the terminal's output.
- We built the images from an untagged commit and changed the project name,
  the port and the version text.
- The runner had only an internal network with the fake model; the server and
  setup also had an outgoing one. Docker's default protection was unchanged.
- The fake model's address was in the container's environment.
- For some negative controls we started the runner with Compose directly and
  replaced its entry script.
- A test client used the dashboard's connection in place of a browser, so we
  did not look at the dashboard's display.
- ACP messages were recorded from outside the container; the engine and the
  wrapper were unchanged.

Not known from these tests:

- which tools a real model calls and how, a real API key, billing, and what a
  search returns;
- through kaoiro, the operations of the direct tests that we did not repeat,
  such as those of subagents;
- Grok, Muse and Antigravity selected together; carrying out a restore, a
  switch or a reset;
- WSL 2.

In an acceptance run on Linux x64 on 2026-12-22, a signed-in account (Google AI
Pro) and an API key with billing each got replies. With each of them a refused
`touch` left no file and an allowed one created it. With the account, one agent
asked another and passed on the answer. The sign-in was kept when the trial was
changed to a later test build. This run did not cover billing.

On 2026-12-23 the candidate for version 2026.12.22.1 ran with Docker Desktop on
macOS with arm64. A signed-in account got a reply. After setup was repeated, an
API key with billing got one too, with Gemini 3.8 Flash (Low). The sign-in asked
only for consent to connect the app. No list of plans appeared, and we did not
confirm the account's plan on a screen
([record](https://github.com/sakuraiyuta/kaoiro/issues/1637#issuecomment-7983664234)).

On 2026-12-30 version 2026.12.30.2 ran on one everyday Windows computer, with
Docker Engine inside WSL 2 and mirrored networking. A signed-in account got a
reply. We recorded only the sign-in and the reply there ([issue #1638](https://github.com/sakuraiyuta/kaoiro/issues/1638)).
