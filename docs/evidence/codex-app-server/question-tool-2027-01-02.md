---
title: "Codex question tool evidence"
status: recorded
last_updated: 2027-01-02
---

# Codex question tool evidence

Measured for [issue #2292](https://github.com/sakuraiyuta/kaoiro/issues/2292)
with the pinned app-server 0.180.0 (Linux x64, binary SHA-256
`046cfe6da4cb02263537141873d63f8a7b457062aabc4a47d99a08c37ccec51b`),
the `AppServerSession` and bridge of the wrapper, and a scripted model API.
Check these again when the pin changes.

| Premise | Observed |
|---|---|
| `tool_timeout_sec` of a server | Applies. At the limit the model gets a failure and the bridge gets `notifications/cancelled` |
| `tools.<tool>.tool_timeout_sec` | Ignored without a message |
| A long call from a script (code mode) | Returns "Script running" about every 31 s, and the model waits again |
| `omit_tools_from = ["code_mode", "deferred"]` of a server | Its tools are in the first tool list and not in scripts. One call until the answer: 331 s, no model call in between. Ignored with `features.code_mode_only_strict_3p_tools = true`: a model that uses scripts then gets the tools only there |
| Whether a model uses scripts | The model catalog decides (`tool_mode`), not `features.code_mode` |
| A list in the config of `thread/start` | Replaces the list of the user (`disabled_tools`, `direct_only_tool_namespaces`) |
| `config/read` | `enabled` is always there, a list that is not set is missing. An entry without a transport is refused, though `thread/start` completes it |
| A frozen bridge | Codex gives up at the limit, and the question stays open until the bridge runs again or the turn ends |
| A tool turned off before a resume | The old list stays in the history, and Codex tells the model that the namespace is gone |

Limits: the real value of seven days was not waited for. No real model took part.
