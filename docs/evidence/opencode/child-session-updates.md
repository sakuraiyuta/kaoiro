---
title: OpenCode ACP child sessions
description: Native observations behind direct-child TaskRing visibility.
last_updated: 2026-12-10
---

# OpenCode ACP child sessions

[Issue 1529](https://github.com/sakuraiyuta/kaoiro/issues/1529) was measured
with the pinned Linux x64 OpenCode 2.4.3 executable from
`@opencode/cli-linux-x64@2.4.3`. Its SHA-256 was
`a96b460eb050b92ae49ab6598d6652790870c8e211c325ad907f89ebd54ea184`.
The probes started the production `runOpenCodeCli` composition with
disposable homes, a disposable Phoenix peer and a loopback model provider.
No paid inference was used.

## Native lifecycle discovery

The provider ran Qwen3.5 4B Q4_K_M and 0.8B Q8_0 on llama.cpp b13141.
The measurement varied whether the ACP initialize request enabled
`clientCapabilities._meta["opencode/child-session-updates"]`. The response
advertised the capability in both modes.

| Run | Observation |
| --- | --- |
| Standard ACP, 4B control | One parent model request with the subagent tool available, six ordinary updates and no child activity. |
| Standard ACP, 4B child | The parent's subagent tool returned while its child was running. Child tool calls were projected under the root's `sessionId` with a child ID prefix. The model relay saw the child continue after the parent response. |
| Opt-in, 4B early child | Child `created`, `running`, `completed` at frames 17, 20 and 30. Parent `end_turn` at frame 52. An independent parent tool failed in between. |
| Opt-in, 0.8B late child | Child text at frames 26 and 28, parent `end_turn` at frame 31, further child text at frames 33 and 34, child `completed` at frame 37. |
| Opt-in, 0.8B parent cancel | A direct child was already running when the parent returned `cancelled` at frame 33. Its `completed` arrived at frame 105. |

A terminal observed on that stream had this shape (IDs abbreviated).

```json
{
  "jsonrpc": "2.0",
  "method": "opencode/session/child_update",
  "params": {
    "rootSessionId": "parent",
    "childSessionId": "child",
    "parentSessionId": "parent",
    "depth": 1,
    "type": "status",
    "status": "completed"
  }
}
```

The same IDs identify `created` and `running`. A child progress frame
uses `type: "update"` and nests the projected ACP update under `update`.
It carries its child ID, parent ID and depth again in
`update._meta["opencode/child-session"]`. The pinned source declares
`failed` and `interrupted`. The discovery runs observed neither as child
terminals. Grandchildren were outside the native measurements.

## Wrapper qualification

The candidate ran the same binary against a scripted OpenAI-compatible
loopback provider. The provider returned a real subagent tool call and
controlled the timing of the child stream. The ACP tap copied traffic.
It did not supply or remove the capability. The standard baseline used
the wrapper at the feature branch base.

| Trial | Result |
| --- | --- |
| Early terminal, standard and candidate | Both returned `CHILDPARENTWAKE` with no parent error. The candidate emitted one start and one completion before the parent result. |
| Late terminal, standard and candidate | Both returned `CHILDPARENT` with no parent error. The candidate still had one active task when the parent responded. The provider then released `LATE`. The candidate emitted the terminal and kept the parent result unchanged. |
| Candidate handoff, child response held | The next prompt forked the root, deleted the predecessor and returned `NEXT`. No child terminal was observed from delete through disconnect. Only the original start was sent. |
| Candidate stop, child response held | A child was active at shutdown. The wrapper sent disconnect intent and no terminal task envelope. |

These runs exercise the production composition and native ordering. The
synthetic ACP fixture separately covers the case where a terminal is
delivered around handoff.
