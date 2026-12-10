---
title: Grok subagent notifications
description: Observed direct-child lifecycle notifications in Grok Build 1.0.52.
status: accepted
last_updated: 2026-12-10
---

# Grok subagent notifications

Grok Build 1.0.52 reported `_x.ai/session_notification` events for a parent
session. `subagent_spawned` and `subagent_finished` carried `subagent_id`,
`attempt_id` and `child_session_id`; start also carried `parent_session_id`.
In one run, two children had distinct IDs, overlapping activity and separate
`completed` finishes. A child continued after the parent turn ended.

An interrupt sent while the child was running a verified sleep command was
followed by its `cancelled` finish. Three attempts to induce a failed child
lifecycle instead ended with `completed`: a child shell returned nonzero, an
unknown subagent type was requested, and a nonexistent tool was requested.
The last attempt did not establish whether the child actually called that
tool. A failure status value remains unmeasured. Workflow and scheduler
children were not measured.

The redacted notification fields used in tests are preserved in
`wrapper/grok/test/fixtures/subagent-observed.json`. The wrapper's mapping and
limits are in the [Grok reference](../../reference/engines/grok-acp.md#capabilities).
