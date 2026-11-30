---
title: The UserPromptSubmit prompt that CLI 2.1.327 gives for content with attachments
status: measured
last_updated: 2026-11-30
description: The dated record behind the attachment rule for recognizing a wrapper input (issue 1258) — the hook prompt that Claude Code CLI 2.1.327 produces for each queued content layout, measured without real-model turns, with the layouts and the limits.
---

# The UserPromptSubmit prompt that CLI 2.1.327 gives for content with attachments

This record covers [issue #1258](https://github.com/sakuraiyuta/kaoiro/issues/1258).
The contract that follows from it is in
[Claude events](../../../reference/engines/claude-events.md#foreign-root-intervals).

The measurements ran on 2026-11-30 against develop
`5a343a4c3635dcdd83ad11e96ba0986d9755df3d` (SDK 0.3.327 / CLI 2.1.327). A
scripted provider ran on loopback with no network, so no request reached a
real model. Each run queued one user message to the SDK and recorded the
`prompt` of every `UserPromptSubmit` hook call. Every run made exactly one
call.

## The rule

| Queued content | Hook prompt |
|---|---|
| a string | the string unchanged, including edge whitespace |
| an array | its `text` blocks in order, joined by `\n`, with the whole string trimmed; other blocks are left out |

So for an array with one text block the prompt is that block trimmed, and an
array with no text block gives `""`.

## Measured layouts

The wrapper puts attachment blocks first and the instruction last. A text or
Office attachment becomes a text block that starts with `[file: <name>]` and a
newline. Images and PDFs are not text blocks. "Per-block rule" means that the
prompt equals the string, or one of the text blocks. "Rendering" means that
the prompt equals the joined and trimmed text blocks. It is checked only
where there are two or more text blocks.

| Case | Blocks | Prompt | Per-block rule | Rendering |
|---|---|---|---|---|
| `file+instr` | text + text | starts `[file:` | no | yes |
| `file+file+instr` | text + text + text | starts `[file:` | no | yes |
| `fileTrailingNL+instr` | text + text | starts `[file:` | no | yes |
| `image+instr` | image + text | other text | yes | — |
| `doc+instr` | document + text | other text | yes | — |
| `file+image+instr` | text + image + text | starts `[file:` | no | yes |
| `fileOnly` | text | starts `[file:` | yes | — |
| `instrOnlyArray` | text | other text | yes | — |
| `big+instr` | text + text | byte length 117047 | no | yes |
| `crlf+instr` | text + text | starts `[file:` | no | yes |
| `trailingSpaces+instr` | text + text | starts `[file:` | no | yes |
| `emptyLines+instr` | text + text | starts `[file:` | no | yes |
| `stringTrailing` | string | other text | yes | — |
| `stringLeading` | string | other text | yes | — |
| `blockTrailing` | text | other text | no | — |
| `blockLeading` | text | other text | no | — |
| `joinedLeading` | text + text | starts `[file:` | no | yes |
| `joinedMiddleTrailing` | text + text | starts `[file:` | no | yes |
| `imageOnly` | image | empty | no | — |
| `docOnly` | document | empty | no | — |
| `image+image` | image + image | empty | no | — |

The 19 arrays and 2 strings, with the prompts the CLI gave, are the fixture
`wrapper/claude-code/test/fixtures/claude-cli-2.1.327-hook-prompts.json`.
Image and document blocks keep only their type there. The 117 KB case keeps
how its first block was built and the byte length of its prompt.

Before the fix, the host matched only the per-block rule. An instruction with
a text or Office attachment therefore had no owner. Its send was refused as
unbound, and its result stopped admission as ambiguous.

## Recheck on every run

`wrapper/claude-code/test/attachment_prompt_native.test.ts` sends an
instruction with two text attachments through the host's real staging, the
SDK and the bundled CLI. It checks that the hook prompt equals the rendering
and that the turn completes without an ownership stop. A CLI that renders the
prompt differently fails that test.

## Limits

- Only CLI 2.1.327 was measured.
- The host applies the rendering only to two or more text blocks. Content
  with only images or PDFs (prompt `""`), and one text block that differs from
  its prompt only by edge whitespace, still have no owner.
