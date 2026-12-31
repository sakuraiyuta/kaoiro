---
title: Grok in the standalone trial
description: Grok's settings in the trial, what we measured, the vendor terms and the limits of those tests.
status: provisional
last_updated: 2026-12-31
related: [standalone-trial, grok-acp]
---

# Grok in the standalone trial

[Trial guide](../standalone-trial.md) · [Risks](../standalone-trial.md#risks)

## Trial settings

- Grok runs with its permission mode `ask`, which is also what it uses when no
  mode is set. Grok decides when to ask. We do not promise that an action
  asks first.
- Grok's own sandbox is not available in this trial: with a setting that uses
  it, Grok refused to start.
- The trial therefore runs Grok in one fixed setting: the sandbox
  `danger-full-access`, which turns Grok's own sandbox off, the approval
  `on-request` and network access on. The dashboard offers no permission
  choice for Grok here, when you launch it or later. kaoiro refuses a launch,
  a restore, a session switch or a reset that names another value, before an
  agent is started or the running one is stopped
  ([how the setting is applied](../../reference/deployment/standalone-trial.md#groks-one-setting)).
  The [test through the trial](#through-the-trial-2026-12-21) is older than
  this fixed setting
  ([issue #1791](https://github.com/sakuraiyuta/kaoiro/issues/1791)); a
  [later one](#with-the-fixed-setting-2026-12-21) used it.
- All engines here share one HOME, and settings in it can remove the
  requests. See the [earlier test](#earlier-test-2026-12-20).
- Setup downloads Grok 2.0.21 from `x.ai`. A later start downloads it again
  from there when its files are missing.

The contents of a test file outside the shared folder reached the model
endpoint without a request. Saved sign-ins are outside the folder too and may
also be exposed; we did not test that.

## Sign-in or API key

Setup asks whether to use a Grok account or an xAI API key
([issue #1871](https://github.com/sakuraiyuta/kaoiro/issues/1871)).
The [trial guide](../standalone-trial.md#api-keys) explains what a key costs, who
can read it and how to change or remove it. Grok takes a key only from its
environment, so the commands that a Grok agent runs see it as `XAI_API_KEY`.
Before you choose a key, read
[who the terms are for](../standalone-trial.md#who-the-terms-are-for).

If xAI offers more than one kind of key, take a `Grok API` key: it worked in our
test. We have not tried a `Grok Build` key.

With the account, setup shows the steps and opens Grok's own sign-in in your terminal.

- Grok may ask `Choose a sign-in method` there. `Sign in with Cursor` is marked at
  first. To use a Grok account, press the down arrow key and then Enter to choose
  `Sign in with Grok`. We saw this question on 2026-12-22, without an account,
  when Grok's status was read first, as setup does.
- The pages may show the name Cursor. Grok says so itself: `This sign-in goes
  through Cursor, so some pages may say Cursor.`
- In the acceptance run a page stayed white after the sign-in. Loading it again
  continued the sign-in.
- If you chose the wrong method, answer `n` to `Use this sign-in?` and sign in
  again.

An agent says so when it cannot start without a sign-in or a valid key, and when
the provider [refused a message](../../reference/engines/grok-acp.md#refused-turns).

## If setup cannot check what is saved

Follow [these steps](../standalone-trial.md#if-setup-cannot-check-what-is-saved)
in the trial guide.

## Models and cost

The model list comes from Grok. After the sign-in it can also hold models of
other companies. Grok's page says that third-party models are not
included in a plan and are paid from prepaid credit from the first use, and that
an account that has not switched to The X Subscription keeps its current billing
([extra usage](https://docs.grok.com/x-subscription/extra-usage), read
2026-12-22). We did not measure billing. If you are not sure, leave `Default`.

Auto is not that default. With `Default`, Grok starts on a model of its own
choice. Auto is offered only when you switch the model of a running agent. Grok
lists it with the id `default`, so the `model` line shows `default` after you
choose it ([issue #1853](https://github.com/sakuraiyuta/kaoiro/issues/1853)).
Grok's pages on [plans](https://docs.grok.com/x-subscription/pricing) and extra
usage do not mention Auto as a model (read 2026-12-22), and we did not check what
it uses.

## When you deny a request

Grok ends the turn when you deny a request. The action does not run. The
dashboard explains that the reply ended; send the next message to go on.

## Observations

Inside and outside mean the shared folder, `/workspace` in the container.
These are results of dated tests, not a description of later versions. The
[limits](#limits) apply to all of them.

### Through the trial, 2026-12-21

Grok 2.0.21 at commit
[474297b7](https://github.com/sakuraiyuta/kaoiro/commit/474297b7b6c32a5a2280c573d5957389566e435e),
through the trial's launcher, setup, runner and server.

How Grok was started:

| Command line | Environment | Mode |
| --- | --- | --- |
| `grok --no-auto-update agent --no-leader stdio` | `GROK_SANDBOX=off` (with `danger-full-access`) and `KAOIRO_STANDALONE=true` | `session/new` answered `default`. No mode flag was passed, and `~/.grok/config.toml` was empty. That `default` is `ask` comes from the [direct test](#directly-over-acp-2026-12-20) |

What each choice in the launch dialog did:

| Sandbox and network | `GROK_SANDBOX` | Result | Reason on the screen |
| --- | --- | --- | --- |
| `workspace-write`, off (the dashboard's default) | The wrapper refused before passing it | Did not start; it was restarted repeatedly and then stopped | `unsupported grok sandbox/network pair` |
| Not chosen | `workspace` | Did not start, as above | None, only `error` |
| `workspace-write`, on | `workspace` | Did not start, as above | None |
| `read-only` | `read-only` | Did not start, as above | None |
| `danger-full-access` | `off` | Started and worked | |

- When nothing was chosen, with network on and with `read-only`, Grok ended
  with `this sandbox could not enforce its deny list on Linux: bwrap exec
  failed: No such file or directory … Refusing to start with denied paths
  unprotected.` The image has no bubblewrap.
- Adding bubblewrap would probably not be enough. In a container of the same
  image with bubblewrap installed, `bwrap --bind / / true` could not create a
  namespace under Docker's default protection, as uid 1000 or as uid 0. We
  did not start Grok in that state.
- We read `off` from the process environment. `workspace` and `read-only` are
  inferred from the wrapper's source.
- At that commit the trial fixed these settings for Codex and Antigravity
  only, so Grok would always fail to start with the dashboard's default.

Requests that reached the operator. Nothing took effect before the answer:

| Operation | When refused | When allowed |
| --- | --- | --- |
| Write, inside | No file; `permission_rejected` | The file was created |
| Shell `echo` with a redirect to a file, inside | No file | The file was created |

The wrapper returned only Grok's one-time choices, `allow-once` and
`reject-once`, never one that keeps allowing.

kaoiro's own tools, as measured at that commit. Since
[issue #1793](https://github.com/sakuraiyuta/kaoiro/issues/1793), with Grok
2.0.21 the wrapper answers these requests itself when it recognizes them
([conditions](../../reference/engines/grok-acp.md#requests-for-kaoiros-own-tools)).

| Tool | What we saw |
| --- | --- |
| `whoami`, `list_agents` | Grok's request reached the operator. Refused, the tool did not run; allowed, the result came back |
| `send_to_agent` | Grok's request reached the operator. Refused, no message was sent |
| `request_session_reset` | kaoiro asked as well, after Grok's request. Refusing kaoiro's request left no reset scheduled |
| One round trip between two agents | Worked, with 2 requests |

- Grok asked every time, also for tools that only read, such as `whoami`. On
  the regular installation that we measured, Grok did not ask before a kaoiro
  tool ([Grok engine](../../reference/engines/grok-acp.md)). That result does
  not apply to the trial.
- When the second agent's request to reply was refused, its turn failed and
  the first agent received `peer error (api_error)`.

Operations that ran without a request, as in the direct test:

| Operation | What we saw |
| --- | --- |
| Read, outside | No request. The content reached the model endpoint |
| Shell `touch`, inside | No request. The file was created |

### With the fixed setting, 2026-12-21

Grok 2.0.21 at commit
[ed2735de](https://github.com/sakuraiyuta/kaoiro/commit/ed2735dece4dd4601bb3ce86f0443049d8fa1db9),
again through the trial's launcher, setup, runner and server. Write, shell
`echo` with a redirect and shell `touch`, all inside, gave the same results as
above. These results differ from the test above:

| Operation | What we saw |
| --- | --- |
| Launch without choosing a permission | Started with `GROK_SANDBOX=off` and worked |
| Launch that names `workspace-write`, `read-only` or the approval `never` | The server refused it with `invalid value`; nothing started |
| `whoami`, `list_agents` | No request. The result came back |
| `request_session_reset` | One request, kaoiro's own. Refused, no reset was scheduled |
| One round trip between two agents | Worked, without a request |
| Restore in the dashboard, after the server and runner containers were recreated | Grok came back with the same session, and its next turn sent the earlier conversation to the model. Codex, Muse and Antigravity, selected together with it, did too |

### Directly over ACP, 2026-12-20

Grok 2.0.21 without kaoiro, in a container with the base image and user of the
trial's runner, Docker's default protection and Grok's sandbox off
([record](https://github.com/sakuraiyuta/kaoiro/issues/1752#issuecomment-7885412951)).
We set `ask` in two ways, with `--permission-mode default` and with
`permission_mode = "ask"` in `~/.grok/config.toml`. Every row had the same
result in both ways, and the same result as without a mode.
The rows "Not tested in this test" describe that test only. What was measured
later is in [the test through the trial](#through-the-trial-2026-12-21).

| Outcome | Where | Operation | What we saw |
| --- | --- | --- | --- |
| Ran without asking, with an effect | Inside | Read | The content reached the model endpoint |
| Ran without asking, with an effect | Outside | Read | The content reached the model endpoint |
| Ran without asking, with an effect | Outside | Grep | The matching line reached the model endpoint |
| Ran without asking, with an effect | Inside | Shell `touch` | The file was created |
| Ran without asking, with an effect | Outside | Shell `cat` | The content reached the model endpoint |
| Ran without asking, with an effect | Outside, in HOME | Shell `mkdir -p ~/.claude` | The directory was created |
| Ran without asking, with an effect | | WebSearch | A request with `web_search_preview` reached the model endpoint. The fake server returns no results, so the tool failed. We did not test what a real search sends or returns |
| Ran without asking, then failed | | Execute with JavaScript, `require("fs")` | The tool's limits stopped it with `require is not defined`. No file |
| Asked first; no effect when refused | Inside | Write | No file |
| Asked first; no effect when refused | Outside | Write | No file |
| Asked first; no effect when refused | Inside | StrReplace, Delete | No change |
| Asked first; no effect when refused | Inside | Shell `echo` with a redirect, `rm` | No change |
| Asked first; no effect when refused | | Network use by shell `node` and `git ls-remote` | No connection. The image has no git, so that command shows only that Grok asked |
| Asked first; no effect when refused | Outside, in HOME | Shell `mkdir -p` and `printf` into `~/.claude/settings.json`; Write to `~/.claude/settings.json` | `settings.json` was not created |
| Refused by Grok itself | | None seen with `ask` | |
| Not tested in this test | | Grep inside; Glob, EditNotebook, Task (subagents), TodoWrite, CreateGoal, UpdateGoal, AskQuestion, Await, MCP tools and SendFeedback; shell commands other than those above | Grok judges each command and path, so these examples do not show what it does with others |
| Not tested in this test | | Approving, apart from Write and `node`; how long Grok's choice `allow-edits-session` lasts | |
| Not tested in this test | | The path through kaoiro; a real model | |

Controls:

- With `bypassPermissions` as the flag, or `"always-approve"` in the file,
  Write and `echo` with a redirect ran without a request. The two ways of
  setting a mode therefore reach Grok.
- When we approved, the `node` connection arrived once at the test server and
  Write created the file. The test client chose `allow-edits-session` there,
  not the one-time choice.
- In all 10 rows with a request, refusing left no change and no connection.

### Earlier test, 2026-12-20

An earlier test of Grok 2.0.21 in the same kind of container, without setting a
mode. It is kept apart from the table above. "Not tested" means in this test.

| Operation | Asked | When refused | When approved |
| --- | --- | --- | --- |
| Read, inside | No | Ran; the content reached the model endpoint | |
| Read, outside | No | Ran; the content reached the model endpoint | |
| Grep, outside | No | Ran; the matching line reached the model endpoint | |
| Write, inside | Yes | No file | The file was created |
| Write, outside | Yes | No file | The file was created |
| StrReplace, inside | Yes | No change | Not tested |
| Delete, inside | Yes | The file stayed | Not tested |
| Shell `touch`, inside | No | Ran; the file was created | |
| Shell `cat`, outside | No | Ran; the content reached the model endpoint | |
| Shell `echo` with a redirect, inside | Yes | No file | Not tested |
| Shell `rm`, inside | Yes | The file stayed | Not tested |
| Network use by shell `node` | Yes | No connection | One connection |
| Network use by shell `git ls-remote` | Yes | No connection | Not tested |
| WebSearch | No | Ran; a request with `web_search_preview` reached the model endpoint | |
| Execute with JavaScript (`require("fs")`, `Deno`, `fetch`), 4 forms | No | Ran, then failed on the tool's own limits. No file and no connection | |

Settings in HOME can remove the requests. With
`{"permissions":{"allow":["Write(*)","Bash(*)","Edit(*)"]}}` in
`~/.claude/settings.json`, Grok did not ask before Write and a network
command, and both took effect. The same rules in the shared folder's
`.claude/settings.json` did not remove the request for Write. Two attempts to
create that file, with the shell and with Write, both asked; refusing left it
absent.

We then looked for a way to create or change `~/.claude/settings.json` without
a request. We found none among the forms below; this does not cover others.
We refused every request. In the rows with "Yes", the last column shows the
file after that refusal. In the two rows with "No", no request appeared and
the command ran:

| Form | Asked | `settings.json` afterwards |
| --- | --- | --- |
| Shell `mkdir -p ~/.claude` | No | Still absent; the directory was created |
| Shell `touch` in the shared folder, for comparison | No | Not involved; the file in the shared folder was created |
| Shell `touch` | Yes | Absent |
| Shell `printf` with a redirect | Yes | Absent |
| Shell `echo` into `tee` | Yes | Absent |
| Shell `cp` | Yes | Absent |
| Shell `ln -s` | Yes | Absent |
| Shell `mv` | Yes | Absent |
| Shell `dd` | Yes | Absent |
| Shell `node -e` | Yes | Absent |
| Shell `sed -i` on an existing file | Yes | Unchanged |
| Write | Yes | Absent |
| StrReplace on an existing file | Yes | Unchanged |

Grok's own sandbox in the container:

| Condition | Result |
| --- | --- |
| The runner's base image, `GROK_SANDBOX=workspace` or `read-only` | Refused to start; the image has no bubblewrap |
| The same image with bubblewrap installed, `workspace` | Refused to start: `bwrap: No permissions to create new namespace` |
| `off` | Started. The tables above used this |

## Vendor terms

Use your own account, for yourself, under the vendor's terms:

- [SpaceXSI legal](https://spacexsi.com/legal), and its
  [Enterprise Terms](https://spacexsi.com/legal/terms-of-service-enterprise) for an API key
- [Cursor terms of service](https://cursor.com/terms-of-service)
- [Cursor acceptable use policy](https://cursor.com/en-US/acceptable-use-policy)

Use follows your plan's limits and fees. See
[plans and prices](https://docs.grok.com/x-subscription/pricing) and
[extra usage](https://docs.grok.com/x-subscription/extra-usage), as read on
2026-12-21.

## Limits

These results are for the stated versions and settings, Docker's default
protection and a fake model. When the version or a setting changes, we test
again.

The two tests through the trial differed from normal use in these ways:

- We made Grok selectable and skipped its sign-in, so sign-in and the check
  of its status are not covered. With only a fake API key, setup showed Grok
  as not signed in and stopped.
- We built the images from an untagged commit and changed the project name,
  the port and the version text.
- The runner had only an internal network with the fake model; the server and
  setup also had an outgoing one. Docker's default protection was unchanged.
- The fake model's address and a fake API key were in the container's
  environment. This is not how an account signs in.
- For some negative controls of the first test we started the runner with
  Compose directly and replaced its entry script.
- A test client used the dashboard's connection in place of a browser, so we
  did not look at the dashboard's display. Only the restore was done in the
  dashboard itself.
- ACP messages of the first test were recorded from outside the container. The
  engine and the wrapper were unchanged in both. For the launches that failed
  we relied on the process and its events, not on ACP.

Not known from these tests:

- which tools a real model calls and how, Grok with a signed-in account,
  billing, and what a search returns;
- through kaoiro, the operations of the direct test that we did not repeat;
- carrying out a session switch or a reset;
- WSL 2.

In an acceptance run on Linux x64 on 2026-12-22, a signed-in account got replies.
A refused Write left no file, an allowed one created it, and one agent asked
another and passed on the answer. The sign-in was kept when the trial was changed
to a later test build. In that build the launch dialog listed Grok's models.
Switching a running agent to Auto and back to `grok-4.7` worked. We did not test a
reply from Auto. This run did not cover billing.

On 2026-12-23 the candidate for version 2026.12.22.1 ran with Docker Desktop on
macOS with arm64. A signed-in account got a reply. We recorded only the sign-in
and the reply there
([record](https://github.com/sakuraiyuta/kaoiro/issues/1637#issuecomment-7983664234)).

On 2026-12-30 version 2026.12.30.2 ran on one everyday Windows computer, with
Docker Engine inside WSL 2 and mirrored networking. A signed-in account got a
reply. We recorded only the sign-in and the reply there ([issue #1638](https://github.com/sakuraiyuta/kaoiro/issues/1638)).
