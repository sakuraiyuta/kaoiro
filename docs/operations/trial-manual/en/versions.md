---
status: implemented
last_updated: 2026-12-21
---

# How the trial differs from the other versions

[← Back to the contents](README.md)

There are two other versions besides the trial.

- Regular version: for daily work. You set up two parts separately: the
  server, which provides the dashboard, and the runner, which runs the agents.
- Development version: for people who change kaoiro itself. It runs directly
  from the source code.

| | Trial | Regular version | Development version |
| --- | --- | --- | --- |
| Purpose | One person tries it | Daily work | Changing kaoiro |
| What you need to install | Docker | Docker, Node.js, Elixir and more | Node.js, pnpm, Elixir |
| Where it runs | In a Docker box on one computer | One server, and any number of computers that run agents | Directly on one computer |
| Engines | Claude Code, Codex | All five | All five |
| Engine sign-ins | Saved separately, inside the trial | Your usual settings on that computer | Same as the regular version |
| Tools the agents can use | What the small Linux in the box has. No Xcode, for example | What is installed on that computer | Same as the regular version |
| Where you can open it | Only on the same computer | Also on other devices, if you set it up | Only on the same computer |
| Starts by itself | No | Yes, if you set it up | No |

There are no steps yet for moving conversations or settings from the trial to
the regular version.

## Where to go next

- To the regular version: [server install](../../server-install.md) and
  [runner install](../../runner-install.md)
- To the development version: the
  [README](../../../../README.md#install--quick-start)

---

[← Back to the contents](README.md)
