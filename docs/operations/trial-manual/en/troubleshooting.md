---
status: implemented
last_updated: 2027-01-03
---

# If something goes wrong

[← Back to the contents](README.md)

Look for the message or for what is happening in this table.

| What you see | What to do |
| --- | --- |
| `Cannot reach Docker.` | Start Docker and try again. On Linux, also [check](02-docker.md#on-linux) that you can run `docker` without `sudo` |
| `Cannot determine the Docker endpoint.` | Start Docker and try again. If you use Docker Desktop on Windows, also check that [WSL integration](02-docker.md#on-windows) is on for Ubuntu |
| `No such file` | [Go to the trial's folder](09-stop-and-start.md#go-to-the-trials-folder) and try again |
| `Could not prepare the trial.` | Check any message from Docker above it and your internet connection, then run the same command again |
| `Server start failed.` | Another program may be using port 4000, a numbered entrance for connections. Stop that program and try again. If you do not know which one it is, restart the computer and then try |
| `Trial interrupted.` | Run the same command again |
| A download does not finish, or the check on page 3 does not end in `OK` | Check your internet connection and run [step 1 of page 3](03-download.md#1-download-it) again |
| You cannot sign in to Codex | Check that [signing in with a device code](01-account.md#3-only-if-you-use-codex) is turned on. If it is, open the same address in another browser |
| A sign-in page stays white | Load the page again (F5, or Command + R on a Mac) |
| `Choose a sign-in method` | Move to `Sign in with Grok` with the arrow keys and press Enter ([sign in to Grok](06-sign-in.md#4-sign-in-to-grok)) |
| You signed in with the wrong account or in the wrong way | Answer `n` to `Use this sign-in?` and do it again |
| kaoiro://agents asks you to sign in | Run the [start command](09-stop-and-start.md#start-it-or-open-the-page-again) in the terminal again |
| The agents are missing after a new start | [Bring them back](09-stop-and-start.md#bring-back-your-agents) with **Restore offline agents** at the top (for one agent, **Restore** beside its name) |
| `The trial could not start in WSL.` on Windows | Read the message above it and check that [WSL and Docker](02-docker.md#on-windows) are ready |
| The trial loses its connection after a while on Windows | [Keep the window open](09-stop-and-start.md#on-windows) and start the trial again |
| `The trial started, but Windows got no answer from it, so your browser was not opened.` on Windows | [Stop the trial](09-stop-and-start.md#stop-it) first (on Windows, [`.\kaoiro-trial-windows.cmd stop`](09-stop-and-start.md#on-windows)). Then use the default [network setting of WSL](02-docker.md#on-windows), or Docker Engine inside Ubuntu |
| The trial page does not open on Windows | Choose a default browser in the Windows settings and start the trial again. If the browser opens but cannot connect, and you use Docker Desktop, check the [network setting of WSL](02-docker.md#on-windows) |
| An agent does not answer | Close the conversation and see whether **Waiting for you** is on the page. If it is, an agent is waiting for your [permission](08-first-conversation.md#3-answer-the-requests-for-permission) or has stopped with an error. If not, see whether the other agent [asks in its text](08-first-conversation.md#if-something-goes-wrong) |
| A question closed before you answered | Antigravity, Grok and Muse Code wait only [a few minutes](08-first-conversation.md#if-an-agent-asks-you-a-question). Send your answer as a message |
| Antigravity stays at **Sending** for minutes | Google may be busy. You do not have to wait: choose **Stop the current work**, and send your message again later |
| The answer from Antigravity says `Error 503` | This appears when Google is busy. Send your message again later |
| `Antigravity's program has changed since setup downloaded it.` | This also appears after Antigravity updates itself to a newer version. The trial uses the program as it is now |
| `antigravity_hooks_refused:timeout` | The sign-in with your Google account may have ended. [Repeat the setup](09-stop-and-start.md#choose-the-folder-or-engines-again) and sign in again |
| The answer from Muse Code says `API error 402: Billing verification failed` | Register a payment method at Meta, then send your message again ([Muse Code's key](../../trial-engines/muse.md#sign-in-or-api-key)) |

## If it is not in the table

If you see something else, or the screen does not match this manual, read the
[trial guide](../../standalone-trial.md). It covers the finer conditions and has a
[longer list of messages](../../standalone-trial.md#if-something-goes-wrong).

## Tell us

If that does not help, tell us in a
[GitHub issue](https://github.com/sakuraiyuta/kaoiro/issues). Anyone can read
it, so leave out passwords, keys and personal information. For a security
problem, do not open an issue. Follow
[SECURITY.md](../../../../SECURITY.md#reporting-a-vulnerability) instead.

---

[← Back to the contents](README.md)
