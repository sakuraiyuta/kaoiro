# Direct child tasks on Codex 0.170.0

A stdio app-server with experimentalApi disabled and thread-level
`features.multi_agent=true` ran against a loopback Responses provider. To
repeat, use a fresh home and read-only working directory. Have the provider
return a spawn_agent tool call, hold the child's response open and let the
parent finish. Repeat with a parent interrupt, with a failing child request
(HTTP 400), and with an interrupt addressed to the child's own thread and turn.
Compare the child's terminal notification with its turn in `thread/read`.

| Source | Observed fields and ordering |
| --- | --- |
| Parent launch | `item/started` has the parent's threadId and turnId. Its item has type `subAgentActivity`, kind `started`, and agentThreadId naming the child. The later item/completed repeats the started kind. |
| Child first turn | `turn/started` names the child in threadId and the assignment in turn.id. Two spawn calls yielded distinct child threads whose item events interleaved. |
| Parent terminal | Both completed and interrupted parents could finish before their child. |
| Child terminal | `turn/completed` on the child reported turn.status of completed, failed or interrupted. Parent activity with kind completed did not supply this distinction. |

The wrapper observes a live, ordered connection. A launch must be attributed
before the child terminal arrives. It uses the first child turn when observed,
and accepts a terminal directly if the launch was observed without a child
turn start. Missing or unmatched terminals can leave a dot until disconnect.

With Codex 0.170.0 and a loopback provider, the CLI ran its normal task path
through ServerLink with the MCP bridge disabled. In both runs the child task
was running before the parent result, then completed on success or failed on
HTTP 400. Disconnecting the CLI's `onTask` callback yielded zero task envelopes.
