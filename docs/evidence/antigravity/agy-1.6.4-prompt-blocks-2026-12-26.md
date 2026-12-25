---
title: Antigravity 1.5.32 and 1.6.4 — commands and prompt blocks (2026-12-26)
description: Which part of an ACP prompt agy searches for its own commands, and what keeps it off text the operator did not write.
status: accepted
last_updated: 2026-12-26
related: [antigravity-events]
---

# Antigravity 1.5.32 and 1.6.4: commands and prompt blocks

For [issue #1976](https://github.com/sakuraiyuta/kaoiro/issues/1976). `agy acp`
1.5.32 and 1.6.4 (Linux x64) with a fake Gemini API, a fake key and no network.
One run per case and version; both versions agreed. A command counted as
recognized when `agy` added its description to the model request.

- `agy` searches only the **first text block** of a prompt, but all of it: a
  command need not be at the start of the text or of a line.
- The set is not fixed: `available_commands_update` lists it, skills included.
  Some of the listed commands act only at the very start of the prompt.

| Prompt | Recognized | Text the model gets |
|---|---|---|
| One text block | Yes | The text and the description |
| **A block of one space, then the text** | No | One space, then the text |
| An empty block, then the text | Yes | The text and the description |
| The text, then a blank block | Yes | — |
| The text quoted, indented, fenced or tagged | Yes | — |
| The text as an ACP `resource` | No | A line naming the URI, then the text |

- After the space block, `session/load` returns the space and the text as two
  chunks, and 1.6.4 no longer splits the text at command names.
- The session title is the same with and without the space block, also when
  the title request fails.
- One exception: a prompt that is nothing but the usage command still runs.
  Messages and notices always begin with a kaoiro header.
- Text in the result of a file read was not searched.

None of this is documented by the vendor. **Measure it again when the `agy`
version changes**: send the same text with and without the space block and
compare the model requests. If the search widens, a message can start a
command again; it is still delivered.

Not measured: real Google models, macOS, results of MCP tools, other versions.
