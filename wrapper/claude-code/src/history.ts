// Resume history reconstruction (ADR-0014 phase-2, issue #50). On a resumed
// session the wrapper reads its own SDK transcript JSONL
// (~/.claude/projects/<encoded-cwd>/<session-id>.jsonl) and rebuilds the
// server's display ring buffer (ADR-0012 F7) from it, because the SDK does
// not replay past turns into the query() stream on resume (Q-A4, verified
// 2026-06-23). The line -> display mapping reuses the live adapter
// (sdkMessageToLogs) and the shared payload builder so reconstructed lines
// match the live transcript exactly; the caller resets the server history,
// then replays the returned `log` envelopes.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { sdkMessageToLogs } from "./adapter.js";
import { parseOperatorFoldText } from "./fold_text.js";
import { hasMachineInputMark } from "./machine_input.js";
import {
  clipText,
  isFormattedInterAgentMessage,
  logEntryToPayload,
} from "@kaoiro/agent-common";
import { makeLog } from "@kaoiro/agent-common";
import type { KaoiroState, LogPayload } from "@kaoiro/agent-common";
import type { Envelope, WrapperConfig } from "@kaoiro/agent-common";

// Historical log lines carry no live machine state; the display renders only
// the payload (ADR-0012 F5), so a neutral placeholder state is used.
const HISTORY_STATE: KaoiroState = "idle";

// Server ring-buffer parity (AgentStates @max_history): keep only the newest
// lines so a long transcript cannot grow the replay without bound.
const MAX_HISTORY = 200;

// session_id rides a JSONL filename, so its charset is restricted (UUID-shaped:
// letters, digits, hyphen — no path separators or dots) to keep it from
// traversing out of the projects dir. Defense-in-depth: the runner already
// validates before spawn (ADR-0014 T3), but `--resume` reaches the wrapper
// directly too. Mirrors runner/src/sessions.ts isValidSessionId.
const SESSION_ID_PATTERN = /^[A-Za-z0-9-]+$/;
const MAX_SESSION_ID = 128;

function isValidSessionId(sessionId: string): boolean {
  return (
    sessionId.length > 0 &&
    sessionId.length <= MAX_SESSION_ID &&
    SESSION_ID_PATTERN.test(sessionId)
  );
}

/** Encodes an absolute cwd into the Claude projects dir name (every
 *  non-alphanumeric -> '-'). Mirrors the SDK's on-disk convention and
 *  runner/src/sessions.ts encodeCwd; kept local to avoid a wrapper->runner
 *  dependency. */
function encodeCwd(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

/** Absolute path to a session's transcript JSONL (issue #352: also used to
 *  report the transcript location on `onSessionId`, not only on resume). */
export function sessionLogPath(cwd: string, sessionId: string): string {
  return join(
    homedir(),
    ".claude",
    "projects",
    encodeCwd(cwd),
    `${sessionId}.jsonl`,
  );
}

/** Absolute path to a session's IA sidecar — beside its transcript, per
 *  ADR-0051 D3-2. Null for a session_id that is not a safe path component
 *  (the same fail-closed guard `readSessionHistory` applies). */
export function sessionSidecarPath(
  cwd: string,
  sessionId: string,
): string | null {
  if (!isValidSessionId(sessionId)) return null;
  return join(
    homedir(),
    ".claude",
    "projects",
    encodeCwd(cwd),
    `${sessionId}.ia.jsonl`,
  );
}

/** One parsed JSONL transcript line — only the fields the mapping reads. The
 *  SDK persists each message as `{ type, message: { role, content }, ... }`
 *  plus lines of other types (queue-operation / attachment / last-prompt / mode
 *  / system / ...). Of those, only an attachment can hold something to show. */
interface JsonlLine {
  type?: unknown;
  isMeta?: unknown;
  uuid?: unknown;
  promptId?: unknown;
  promptSource?: unknown;
  isCompactSummary?: unknown;
  timestamp?: unknown;
  message?: { role?: unknown; content?: unknown };
  attachment?: { type?: unknown; commandMode?: unknown; prompt?: unknown };
}

/** Pulls an operator-instruction text from a user line's string content or
 *  its `text` blocks, or null when there is none. tool_result blocks are
 *  ignored here — the adapter maps them separately, so a message mixing text
 *  and tool_result loses neither part. */
function userInstructionText(content: unknown): string | null {
  if (typeof content === "string") {
    return content.trim() === "" ? null : content;
  }
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const block of content) {
    const { type, text } = block as { type?: unknown; text?: unknown };
    if (type === "text" && typeof text === "string") parts.push(text);
  }
  const joined = parts.join("\n");
  return joined.trim() === "" ? null : joined;
}

/** The promptId of the caveat that the CLI writes before the rows of a command,
 *  or null for any other row. */
function commandCaveatPromptId(line: JsonlLine): string | null {
  if (line.type !== "user" || line.isMeta !== true) return null;
  if (typeof line.promptId !== "string" || line.promptId === "") return null;
  const content = line.message?.content;
  return typeof content === "string" && content.startsWith("<local-command-caveat>")
    ? line.promptId : null;
}

/** Whether a user row holds text that no operator wrote. A running session
 *  shows no `user` line for it, so a replay does not either. Needs positive
 *  evidence besides the text: a row of unknown origin stays an instruction.
 *  `commandPrompts` holds the promptIds of the caveats before this row. */
function isMachineInput(
  line: JsonlLine,
  text: string,
  commandPrompts: ReadonlySet<unknown>,
): boolean {
  // The envelope is the display SoT of a peer message (#102).
  if (isFormattedInterAgentMessage(text)) return true;
  if (line.isCompactSummary === true) return true;
  // Written by the CLI: a task or Monitor notification.
  if (line.promptSource === "system") return true;
  if (line.promptSource === "sdk") return hasMachineInputMark(line.uuid);
  // A command row names no source. Its output is the CLI's; the command itself
  // is the wrapper's only with the mark.
  return line.promptSource === undefined && commandPrompts.has(line.promptId) &&
    (text.startsWith("<local-command-") || hasMachineInputMark(line.uuid));
}

/** The text of an operator instruction that the CLI folded into a running turn.
 *  It keeps such an input only as an attachment, next to notifications, peer
 *  messages and its own reminders, so the header of the wrapper decides. The
 *  row must carry its time, which is that of the arrival. */
function foldedInstructionText({ attachment, timestamp }: JsonlLine): string | null {
  if (attachment?.type !== "queued_command" || attachment.commandMode !== "prompt") return null;
  const { prompt } = attachment;
  if (typeof prompt !== "string" || parseOperatorFoldText(prompt) === null) return null;
  const time = typeof timestamp === "string" ? Date.parse(timestamp) : NaN;
  // Only the form the CLI writes: Date.parse also accepts a text such as "1".
  return !Number.isNaN(time) && new Date(time).toISOString() === timestamp ? prompt : null;
}

/** The receipt id of the pushed instruction that a transcript row shows as given
 *  to the model, or null. A queue row or a quotation shows none. */
export function deliveredFoldId(row: string): string | null {
  const line = JSON.parse(row) as JsonlLine;
  const text = line.type === "attachment" ? foldedInstructionText(line)
    : line.type === "user" ? userInstructionText(line.message?.content) : null;
  return text === null ? null : parseOperatorFoldText(text)?.foldId ?? null;
}

/** The display line of an instruction, without the header of a pushed one.
 *  Null when `foldIds` holds that push already: each is shown once. */
function instructionPayloads(text: string, foldIds: Set<string>): LogPayload[] {
  const fold = parseOperatorFoldText(text);
  if (fold !== null) {
    if (foldIds.has(fold.foldId)) return [];
    foldIds.add(fold.foldId);
  }
  const { text: clipped, truncated } = clipText(fold?.text ?? text);
  return [truncated ? { kind: "user", text: clipped, truncated: true } : { kind: "user", text: clipped }];
}

/** Maps one parsed JSONL line to its display LogPayloads: assistant speech /
 *  tool calls and user tool_results reuse the live adapter; a user
 *  instruction adds the `user` echo (#31) the live path emits outside the
 *  adapter. Both are emitted for a user line, so a message mixing
 *  instruction text and tool_result keeps both. `toolNames` is shared across
 *  lines so a tool_result can name its tool. An attachment maps to the
 *  instruction it may hold; other and meta lines map to nothing. */
function lineToPayloads(
  line: JsonlLine,
  toolNames: Map<string, string>,
  commandPrompts: ReadonlySet<unknown>,
  foldIds: Set<string>,
): LogPayload[] {
  const type = line.type;
  if (type === "attachment") {
    const text = foldedInstructionText(line);
    return text === null ? [] : instructionPayloads(text, foldIds);
  }
  if (type !== "user" && type !== "assistant") return [];
  // Skip synthetic/meta user lines (injected reminders, command echoes) so
  // they are not surfaced as operator instructions.
  if (line.isMeta === true) return [];

  // assistant speech/tool_use, or user tool_result -> reuse the live adapter.
  // The adapter reads only `.type` and `.message.content`, both present here.
  const sdkLike = { type, message: line.message } as unknown as Parameters<
    typeof sdkMessageToLogs
  >[0];
  // Before the instruction: a row that fails here is dropped, and must not
  // have used up the fold_id of a good row after it.
  const payloads = sdkMessageToLogs(sdkLike).map(entry => logEntryToPayload(entry, toolNames));
  if (type === "user") {
    const text = userInstructionText(line.message?.content);
    if (text !== null && !isMachineInput(line, text, commandPrompts)) {
      // Only after the check above: the text an operator folded may itself
      // start like machine input.
      payloads.unshift(...instructionPayloads(text, foldIds));
    }
  }
  return payloads;
}

/** Reconstructs `log` envelopes from a JSONL transcript text (ADR-0014
 *  phase-2). Pure over the text so it is testable without the filesystem.
 *  Unparseable lines and rows of an unmappable shape are dropped;
 *  non-user/assistant lines are skipped; the newest MAX_HISTORY lines are
 *  kept (server ring-buffer parity). */
export function reconstructHistory(
  jsonlText: string,
  config: WrapperConfig,
  sessionId: string,
  now: () => string,
): Envelope[] {
  const envelopes: Envelope[] = [];
  const toolNames = new Map<string, string>();
  const commandPrompts = new Set<unknown>();
  const foldIds = new Set<string>();
  for (const raw of jsonlText.split("\n")) {
    if (raw.trim() === "") continue;
    let line: JsonlLine;
    let payloads: LogPayload[];
    try {
      line = JSON.parse(raw) as JsonlLine;
      const caveat = commandCaveatPromptId(line);
      if (caveat !== null) commandPrompts.add(caveat);
      payloads = lineToPayloads(line, toolNames, commandPrompts, foldIds);
    } catch {
      // One odd row must not cost the whole replay.
      continue;
    }
    const ts = typeof line.timestamp === "string" ? line.timestamp : now();
    for (const payload of payloads) {
      const envelope = makeLog(config, HISTORY_STATE, ts, payload);
      envelope.session_id = sessionId;
      envelopes.push(envelope);
    }
  }
  return envelopes.length > MAX_HISTORY
    ? envelopes.slice(-MAX_HISTORY)
    : envelopes;
}

/** Reads and reconstructs the resumed session's transcript, or [] when the
 *  JSONL is missing / unreadable (a resume of a session with no local log,
 *  or a brand-new one). */
export function readSessionHistory(
  cwd: string,
  sessionId: string,
  config: WrapperConfig,
  now: () => string = () => new Date().toISOString(),
): Envelope[] {
  // Reject a path-traversing session_id before it reaches the filesystem.
  if (!isValidSessionId(sessionId)) return [];
  let text: string;
  try {
    text = readFileSync(sessionLogPath(cwd, sessionId), "utf8");
  } catch {
    return [];
  }
  return reconstructHistory(text, config, sessionId, now);
}
