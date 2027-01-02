import "../../../scripts/test/fixtures/test-isolation.mjs";
import { describe, expect, it } from "vitest";
import { reconstructHistory, readSessionHistory, sessionSidecarPath
} from "../src/history.js";
import { isFormattedInterAgentMessage } from "@kaoiro/agent-common";
import type { Envelope, WrapperConfig } from "@kaoiro/agent-common";
import { formatClaudeFoldText, formatOperatorFoldText } from "../src/fold_text.js";
import { hasMachineInputMark, machineInputUuid } from "../src/machine_input.js";
import { InterAgentTurnCoordinator } from "../src/inter_agent_turn_coordinator.js";

const config: WrapperConfig = {
  agent_id: "test.agent",
  persona: { id: "p", name: "P", sprite_set: "p" },
  display_name: "P",
  server_url: "ws://localhost:4000/wrapper",
};

const now = (): string => "2026-06-25T00:00:00.000Z";

/** Serializes one JSONL line from a partial shape. */
const line = (shape: Record<string, unknown>): string => JSON.stringify(shape);

function reconstruct(lines: string[]): Envelope[] {
  return reconstructHistory(lines.join("\n"), config, "sess-1", now);
}

function generatedStatusBatch(): string {
  const batches: Array<{ turnToken: string; peer: string; items: readonly unknown[]; conversationIds: readonly string[]; text: string }> = [];
  let sequence = 0;
  const coordinator = new InterAgentTurnCoordinator({
    createTurnToken: () => `history-${++sequence}`,
    onDispatch: batch => batches.push(batch),
  });
  const status = (deliverySeq: number, conversationId: string): Envelope => ({
    version: "0", agent_id: "server", persona: config.persona, display_name: "Kaoiro server",
    ts: "2026-09-30T00:00:00Z", type: "inter_agent_message", state: "idle",
    payload: { to: config.agent_id, conversation_id: conversationId, turn_number: 0, kind: "inform", body: "peer reconnected" },
    delivery_seq: deliverySeq,
  } as unknown as Envelope);
  coordinator.receive(status(0, "status-blocker"), "reply-owed");
  coordinator.receive(status(1, "status-first"), "reply-owed");
  coordinator.receive(status(2, "status-second"), "reply-owed");
  expect(batches).toHaveLength(1);
  coordinator.settle(batches[0]!.turnToken);
  coordinator.dispatchNextForPeer("server");
  expect(batches).toHaveLength(2);
  expect(batches[1]!.items).toHaveLength(2);
  return batches[1]!.text;
}

describe("reconstructHistory — JSONL transcript -> log envelopes", () => {
  it("skips a real two-notice server batch while retaining ordinary user text", () => {
    const batch = generatedStatusBatch();
    expect(batch.startsWith('[Inter-agent message — to reply, call send_to_agent with conversation_id="status-first".]')).toBe(true);
    expect(isFormattedInterAgentMessage(batch)).toBe(true);
    expect(batch).not.toContain("reply to each conversation_id");
    const envelopes = reconstruct([
      line({ type: "user", message: { role: "user", content: batch } }),
      line({ type: "user", message: { role: "user", content: "ordinary operator input" } }),
    ]);
    expect(envelopes.map(envelope => envelope.payload)).toEqual([{ kind: "user", text: "ordinary operator input" }]);
  });

  it("maps user/assistant lines to ordered log envelopes, backfilling tool_name", () => {
    const envelopes = reconstruct([
      line({
        type: "user",
        timestamp: "2026-06-25T00:00:01.000Z",
        message: { role: "user", content: "src/a.ts を読んで" },
      }),
      line({
        type: "assistant",
        timestamp: "2026-06-25T00:00:02.000Z",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "", signature: "s" },
            { type: "thinking", thinking: "途中経過" },
            { type: "text", text: "読みます" },
            { type: "tool_use", id: "tu1", name: "Read", input: { file: "a" } },
          ],
        },
      }),
      line({
        type: "user",
        timestamp: "2026-06-25T00:00:03.000Z",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu1",
              content: [{ type: "text", text: "中身" }],
            },
          ],
        },
      }),
    ]);

    expect(envelopes.map((e) => e.payload)).toEqual([
      { kind: "user", text: "src/a.ts を読んで" },
      { kind: "assistant", text: "途中経過" },
      { kind: "assistant", text: "読みます" },
      { kind: "tool_use", tool_name: "Read", tool_use_id: "tu1", input: { file: "a" } },
      { kind: "tool_result", output: "中身", tool_use_id: "tu1", tool_name: "Read" },
    ]);
    // Each carries the agent identity, the resume session_id, and is a log.
    for (const e of envelopes) {
      expect(e.type).toBe("log");
      expect(e.agent_id).toBe("test.agent");
      expect(e.session_id).toBe("sess-1");
    }
    // ts comes from the JSONL line, not `now`.
    expect(envelopes[0]?.ts).toBe("2026-06-25T00:00:01.000Z");
  });

  it("skips bookkeeping, system, meta, and unparseable lines", () => {
    const envelopes = reconstruct([
      line({ type: "system", subtype: "init", message: { content: [] } }),
      line({ type: "attachment", attachment: {} }),
      line({ type: "last-prompt", lastPrompt: "x" }),
      line({ type: "mode", mode: "default" }),
      line({ type: "queue-operation", op: "x" }),
      line({
        type: "user",
        isMeta: true,
        message: { role: "user", content: "<system-reminder>" },
      }),
      "{ not json",
      line({
        type: "user",
        message: { role: "user", content: "本物の指示" },
      }),
    ]);

    expect(envelopes).toHaveLength(1);
    expect(envelopes[0]?.payload).toEqual({ kind: "user", text: "本物の指示" });
  });

  it("keeps both the instruction text and tool_result of a mixed user line", () => {
    const envelopes = reconstruct([
      line({
        type: "user",
        message: {
          role: "user",
          content: [
            { type: "text", text: "これも見て" },
            {
              type: "tool_result",
              tool_use_id: "tuX",
              content: [{ type: "text", text: "出力" }],
            },
          ],
        },
      }),
    ]);
    expect(envelopes.map((e) => e.payload)).toEqual([
      { kind: "user", text: "これも見て" },
      { kind: "tool_result", output: "出力", tool_use_id: "tuX" },
    ]);
  });

  it("skips an injected IA user echo but preserves a mixed tool_result", () => {
    const envelopes = reconstruct([
      line({
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "text",
              text:
                '[Inter-agent message — to reply, call send_to_agent with conversation_id="cnv-1".]\n\n[from peer] inform: ping',
            },
            {
              type: "tool_result",
              tool_use_id: "tuIA",
              content: [{ type: "text", text: "kept" }],
            },
          ],
        },
      }),
      line({
        type: "user",
        message: { role: "user", content: "ordinary instruction" },
      }),
    ]);

    expect(envelopes.map((e) => e.payload)).toEqual([
      { kind: "tool_result", output: "kept", tool_use_id: "tuIA" },
      { kind: "user", text: "ordinary instruction" },
    ]);
  });

  describe("rows that no operator wrote (issue #2281)", () => {
    const row = (content: unknown, fields: Record<string, unknown> = {}) =>
      line({ type: "user", message: { role: "user", content }, ...fields });
    const caveat = (promptId: unknown, fields: Record<string, unknown> = {}) =>
      row("<local-command-caveat>Caveat: x</local-command-caveat>", { isMeta: true, promptId, ...fields });
    const shown = (...lines: string[]) => reconstruct(lines).map(e => e.payload.text);
    const plain = "0f8fad5b-d9cb-469f-a165-70867728950e";
    const output = "<local-command-stdout>Compacted </local-command-stdout>";
    const compact = "<command-name>/compact</command-name>";

    it("makes a valid v4 UUID with the mark, and a new one each time", () => {
      const made = Array.from({ length: 50 }, machineInputUuid);
      expect(new Set(made).size).toBe(50);
      for (const uuid of made) expect(uuid).toMatch(/^6b616f69-726f-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect([plain, "6b616f69-d9cb-469f-a165-70867728950e", undefined].map(hasMachineInputMark)).toEqual([false, false, false]);
    });

    it("skips what the CLI and the wrapper wrote", () => {
      expect(shown(
        row("<task-notification>x</task-notification>", { promptSource: "system" }),
        row("This session is being continued", { isCompactSummary: true }),
        row("[kaoiro] notice", { promptSource: "sdk", uuid: machineInputUuid() }),
        caveat("p1"),
        row(compact, { promptId: "p1", uuid: machineInputUuid() }),
        row(output, { promptId: "p1", uuid: plain }),
      )).toEqual([]);
    });

    it("keeps an instruction that starts like machine input", () => {
      const texts = ["<task-notification>x", output, "[kaoiro] notice", "This session is being continued", compact];
      expect(shown(caveat("p1"), ...texts.map(text => row(text, { promptSource: "sdk", promptId: "p1", uuid: plain }))))
        .toEqual(texts);
    });

    it("keeps rows of unknown origin", () => {
      const marked = machineInputUuid();
      expect(shown(
        row("[kaoiro] old notice"),
        row("other source", { promptSource: "typed", uuid: marked }),
        row("no source", { uuid: marked }),
        caveat("p1"), row(compact, { promptId: "p1", uuid: plain }),
        row(output, { promptId: "p1", promptSource: "typed" }),
      )).toEqual(["[kaoiro] old notice", "other source", "no source", compact, output]);
    });

    it("links a command only to a caveat before it with the same promptId", () => {
      const reminder = row("<system-reminder>x", { isMeta: true, promptId: "p4" });
      expect(shown(
        row(output), caveat(undefined), row(output), caveat(""), row(output, { promptId: "" }),
        caveat("p1"), row(output, { promptId: "p2" }), caveat("p2"),
        reminder, row(output, { promptId: "p4" }),
        caveat("p5", { type: "assistant" }), row(output, { promptId: "p5" }),
        caveat("p6", { isMeta: false }), row(output, { promptId: "p6" }),
      ).filter(text => text === output)).toHaveLength(7);
    });

    it("loses no other row to a row of an odd shape", () => {
      const block = { type: "text", text: "<local-command-caveat>x" };
      for (const odd of ["null", row([null], { isMeta: true, promptId: "p1" }), row([null]), line({ type: "user" }),
        line({ type: "assistant", message: null }), row([{ type: "tool_result", content: [null] }])]) {
        expect(shown(row("before"), odd, row("after")), odd).toEqual(["before", "after"]);
      }
      // The CLI writes its caveat as a string; another shape is no evidence.
      expect(shown(row([block], { isMeta: true, promptId: "p1" }), row(output, { promptId: "p1" }))).toEqual([output]);
    });

    it("finds the caveat of a command beyond the retained lines", () => {
      const filler = Array.from({ length: 205 }, (_, i) => row(`m${i}`, { promptSource: "sdk" }));
      const texts = shown(caveat("p1"), ...filler, row(output, { promptId: "p1" }));
      expect(texts).toHaveLength(200);
      expect(texts.at(-1)).toBe("m204");
    });

    it("keeps the tool_result and an image instruction", () => {
      const result = { type: "tool_result", tool_use_id: "t", content: "done" };
      const logs = reconstruct([
        row([{ type: "text", text: "notice" }, result], { promptSource: "sdk", uuid: machineInputUuid() }),
        row([{ type: "image" }, { type: "text", text: "see this" }], { promptSource: "sdk", uuid: plain }),
      ]);
      expect(logs.map(e => e.payload.kind)).toEqual(["tool_result", "user"]);
    });
  });

  describe("instructions pushed into a running turn (issue #2284)", () => {
    const id = (digit: string) => digit.repeat(32);
    const pushed = (text: string, digit = "a") => formatOperatorFoldText(id(digit), text);
    const arrival = "2026-06-25T00:00:05.000Z";
    const queued = (prompt: unknown, attachment: Record<string, unknown> = {}, fields: Record<string, unknown> = {}) =>
      line({ type: "attachment", timestamp: arrival, ...fields,
        attachment: { type: "queued_command", commandMode: "prompt", prompt, ...attachment } });
    const turn = (content: unknown) => line({ type: "user", promptSource: "sdk", message: { role: "user", content } });
    const shown = (...lines: string[]) => reconstruct(lines).map(e => e.payload.text);

    it("shows a folded instruction at its arrival, and one that became a turn, without the header", () => {
      const logs = reconstruct([queued(pushed("fold\r\nline 2")), turn(pushed("own turn", "b"))]);
      expect(logs.map(e => [e.payload, e.ts])).toEqual([
        [{ kind: "user", text: "fold\r\nline 2" }, arrival], [{ kind: "user", text: "own turn" }, now()]]);
    });

    it("ignores every other attachment, and loses no row to an odd one", () => {
      const text = pushed("x");
      for (const other of [
        queued("<task-notification>x", { commandMode: "task-notification" }), queued("a reminder of the CLI"),
        queued(formatClaudeFoldText(id("a"), text, [])), queued("[kaoiro] Context notice"),
        queued('[Inter-agent message — conversation_id="c"]'), queued(text, { commandMode: "task-notification" }),
        queued(text, { type: "file" }), queued(` ${text}`), queued(text.replace(id("a"), "a".repeat(31))),
        queued(text.replace(id("a"), "a".repeat(33))), queued(text.replace(id("a"), "g".repeat(32))), queued(pushed(" \n")),
        queued([null]), queued([{ type: "text", text }]), queued(null), line({ type: "attachment", attachment: null }),
        queued(text, {}, { timestamp: undefined }), queued(text, {}, { timestamp: "soon" }), queued(text, {}, { timestamp: "1" }),
        queued(text, {}, { timestamp: "2026-06-25T09:00:05.000+09:00" }), queued(text, {}, { timestamp: 5 }),
      ]) expect(shown(turn("before"), other, turn("after")), other).toEqual(["before", "after"]);
    });

    it("keeps a pushed text that itself looks like machine input or a header", () => {
      const texts = ['[Inter-agent message — conversation_id="c"]', "<task-notification>x", pushed("inner", "c")];
      expect(shown(...texts.map((text, i) => queued(pushed(text, `${i}`))))).toEqual(texts);
      expect(shown(...texts.map((text, i) => turn(pushed(text, `${i}`))))).toEqual(texts);
    });

    it("keeps a header with nothing after it", () => {
      expect(shown(turn(pushed("")), turn(pushed(" \n")))).toEqual([pushed(""), pushed(" \n")]);
    });

    it("shows each push once, by its fold_id and not by its text", () => {
      const bookkeeping = (operation: string) => line({ type: "queue-operation", operation, content: pushed("same") });
      const filler = Array.from({ length: 205 }, (_, i) => turn(`m${i}`));
      expect(shown(bookkeeping("enqueue"), queued(pushed("same")), bookkeeping("remove"), turn(pushed("same")))).toEqual(["same"]);
      expect(reconstruct([turn(pushed("same")), queued(pushed("same"))]).map(e => e.ts)).toEqual([now()]);
      expect(shown(queued(pushed("same")), queued(pushed("same", "b")))).toEqual(["same", "same"]);
      expect(shown(queued(pushed("same")), ...filler, turn(pushed("same"))).at(-1)).toBe("m204");
    });

    it("does not let a dropped row use up the fold_id of a good one", () => {
      const broken = turn([{ type: "text", text: pushed("x") }, { type: "tool_result", content: [null] }]);
      expect(shown(broken, queued(pushed("x")))).toEqual(["x"]);
      expect(shown(queued(pushed("x"), {}, { timestamp: "1" }), turn(pushed("x")))).toEqual(["x"]);
    });

    it("clips the text after the header is gone", () => {
      const [log] = reconstruct([queued(pushed("z".repeat(200_000)))]);
      expect(log!.payload).toMatchObject({ kind: "user", truncated: true });
      expect(String(log!.payload.text).startsWith("zzz")).toBe(true);
    });
  });

  it("drops empty/whitespace user instructions", () => {
    const envelopes = reconstruct([
      line({ type: "user", message: { role: "user", content: "   " } }),
      line({ type: "user", message: { role: "user", content: "" } }),
    ]);
    expect(envelopes).toHaveLength(0);
  });

  it("keeps only the newest 200 lines (server ring-buffer parity)", () => {
    const lines = Array.from({ length: 250 }, (_, i) =>
      line({ type: "user", message: { role: "user", content: `m${i}` } }),
    );
    const envelopes = reconstruct(lines);
    expect(envelopes).toHaveLength(200);
    expect(envelopes[0]?.payload).toEqual({ kind: "user", text: "m50" });
    expect(envelopes[199]?.payload).toEqual({ kind: "user", text: "m249" });
  });

  it("falls back to `now` when a line has no timestamp", () => {
    const envelopes = reconstruct([
      line({ type: "user", message: { role: "user", content: "x" } }),
    ]);
    expect(envelopes[0]?.ts).toBe("2026-06-25T00:00:00.000Z");
  });
});

describe("readSessionHistory — filesystem read", () => {
  it("returns [] when the session JSONL is missing", () => {
    const envelopes = readSessionHistory(
      "/nonexistent/kaoiro/cwd",
      "no-such-session",
      config,
      now,
    );
    expect(envelopes).toEqual([]);
  });

  it("rejects a path-traversing session_id without touching the filesystem", () => {
    for (const bad of ["../../.npmrc", "a/b", "..", "id.with.dot", ""]) {
      expect(readSessionHistory("/home/user/git/kaoiro", bad, config, now)).toEqual(
        [],
      );
    }
  });
});

describe("sessionSidecarPath (ADR-0051 D3-2)", () => {
  it("transcript と同じディレクトリの <session-id>.ia.jsonl を返す", () => {
    const path = sessionSidecarPath("/home/u/proj", "abc-123");
    expect(path).not.toBeNull();
    expect(path).toMatch(/\/\.claude\/projects\/-home-u-proj\/abc-123\.ia\.jsonl$/);
  });

  it("パス成分にできない session_id は null (traversal fail-closed)", () => {
    expect(sessionSidecarPath("/home/u/proj", "../escape")).toBeNull();
    expect(sessionSidecarPath("/home/u/proj", "a/b")).toBeNull();
    expect(sessionSidecarPath("/home/u/proj", "")).toBeNull();
  });
});
