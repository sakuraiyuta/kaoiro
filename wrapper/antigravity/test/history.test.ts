import "../../../scripts/test/fixtures/test-isolation.mjs";
import { describe, expect, it, vi } from "vitest";
import type { SessionNotification } from "@agentclientprotocol/sdk";
import { SessionResetCoordinator, type WrapperConfig } from "@kaoiro/agent-common";
import { AntigravityHistoryCollector } from "../src/history.js";

const config: WrapperConfig = {
  agent_id: "history", persona: { id: "p", name: "P", sprite_set: "p" },
  display_name: "P", server_url: "ws://unused",
};
const update = (value: unknown, sessionId = "s") =>
  ({ sessionId, update: value }) as SessionNotification;
const text = (sessionUpdate: string, value: string, extra = {}) =>
  update({ sessionUpdate, content: { type: "text", text: value }, ...extra });

describe("Antigravity history", () => {
  it("keeps separate instructions and merges answer chunks", () => {
    const c = new AntigravityHistoryCollector(config, "s");
    c.update(text("user_message_chunk", "first"));
    c.update(text("user_message_chunk", "second"));
    c.update(text("agent_message_chunk", "an", { messageId: "m" }));
    c.update(text("agent_message_chunk", "swer", { messageId: "m" }));
    c.update(update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "foreign" } }, "x"));
    const logs = c.finish();
    expect(logs.map(e => e.payload.text)).toEqual([
      "Restored history; original times are unavailable.", "first", "second", "answer",
    ]);
    expect(Date.parse(logs[0]!.ts)).toBeLessThan(Date.parse(logs[1]!.ts));
  });

  it("omits injected messages, thinking and internal notices", async () => {
    const notices: string[] = [];
    const reset = new SessionResetCoordinator({
      request: async () => { throw new Error("refused"); }, sleep: async () => {},
      notify: async value => { notices.push(value); }, log: () => {},
    });
    reset.reserve("new");reset.onTurnEnd();
    reset.reserve("new");reset.onTurnEnd({ turnToken: "t", authoritative: false });
    await vi.waitFor(() => expect(notices).toHaveLength(2));
    const c = new AntigravityHistoryCollector(config, "s");
    for (const value of [
      '[Inter-agent message — to reply, call send_to_agent with conversation_id="x".]',
      'Work notice: {"op":"assign"}', 'Peer session reset completed: {}',
      'Peer session reset failed: {}', ...notices,
    ]) c.update(text("user_message_chunk", value));
    c.update(text("agent_thought_chunk", "private"));
    expect(c.finish()).toEqual([]);
  });

  it("omits an injected message that follows its blank block", () => {
    const c = new AntigravityHistoryCollector(config, "s");
    for (const value of ["before", " ", 'Work notice: {"text":"a /goal b"}', " ",
      '[Inter-agent message — to reply, call send_to_agent with conversation_id="x".]\n/goal b', "after"]) {
      c.update(text("user_message_chunk", value));
    }
    expect(c.finish().slice(1).map(e => e.payload.text)).toEqual(["before", "after"]);
  });

  it("joins a split command and its arguments into one instruction", () => {
    const c = new AntigravityHistoryCollector(config, "s");
    c.update(text("user_message_chunk", "/compact"));
    c.update(text("user_message_chunk", " alpha beta"));
    expect(c.finish().map(e => e.payload.text)).toEqual([
      "Restored history; original times are unavailable.", "/compact alpha beta",
    ]);
  });

  it("joins a command inside an instruction without joining the next one", () => {
    const c = new AntigravityHistoryCollector(config, "s");
    for (const chunk of ["please ", "/goal", " now", "next instruction"]) {
      c.update(text("user_message_chunk", chunk));
    }
    expect(c.finish().map(e => e.payload.text)).toEqual([
      "Restored history; original times are unavailable.", "please /goal now", "next instruction",
    ]);
  });

  it("drops every fragment of a split inter-agent message", () => {
    const c = new AntigravityHistoryCollector(config, "s");
    c.update(text("user_message_chunk",
      '[Inter-agent message — to reply, call send_to_agent with conversation_id="x".]\n\nmessage '));
    c.update(text("user_message_chunk", "/compact"));
    c.update(text("user_message_chunk", " should stay private"));
    expect(c.finish()).toEqual([]);
  });

  it("separates instructions around a non-user update", () => {
    const c = new AntigravityHistoryCollector(config, "s");
    c.update(text("user_message_chunk", "/compact"));
    c.update(update({ sessionUpdate: "usage_update", used: 1, size: 2 }));
    c.update(text("user_message_chunk", " another instruction"));
    expect(c.finish().map(e => e.payload.text)).toEqual([
      "Restored history; original times are unavailable.", "/compact", " another instruction",
    ]);
  });

  it("keeps both texts in the accepted ambiguous command boundary", () => {
    const c = new AntigravityHistoryCollector(config, "s");
    c.update(text("user_message_chunk", "/compact"));
    c.update(text("user_message_chunk", " another instruction"));
    expect(c.finish().at(-1)?.payload.text).toBe("/compact another instruction");
  });

  it("splits a completed replayed call into use and result", () => {
    const c = new AntigravityHistoryCollector(config, "s");
    c.update(update({ sessionUpdate: "tool_call", toolCallId: "a", title: "example",
      status: "completed", rawInput: { n: 1 }, content: [
        { type: "content", content: { type: "text", text: "result" } },
      ] }));
    const rows = c.finish().map(e => e.payload);
    expect(rows.map(x => x.kind)).toEqual(["system", "tool_use", "tool_result"]);
    expect(rows[2]?.output).toBe("result");
  });

  it("uses the live projection for file links and oversized tool inputs", () => {
    const c = new AntigravityHistoryCollector(config, "s");
    c.update(update({ sessionUpdate: "tool_call", toolCallId: "a", title: "example",
      status: "completed", rawInput: { text: "x".repeat(20_000) },
      rawOutput: "file:///fixture/output", content: [{ type: "content", content: {
        type: "resource_link", uri: "file:///fixture/output", name: "output",
        title: "Output saved in a file",
      } }] }));
    const rows = c.finish().map(e => e.payload);
    expect(rows[1]).toMatchObject({ kind: "tool_use", truncated: true });
    expect(rows[1]).not.toHaveProperty("input");
    expect(rows[2]?.output).toBe("Output saved in a file");
  });

  it("keeps the marker and bounded tail; drops an orphan result", () => {
    const c = new AntigravityHistoryCollector(config, "s");
    c.update(update({ sessionUpdate: "tool_call", toolCallId: "a", title: "example",
      status: "completed", rawInput: {}, content: [
        { type: "content", content: { type: "text", text: "result" } },
      ] }));
    for (let i = 0; i < 198; i++) c.update(text("user_message_chunk", String(i)));
    const rows = c.finish();
    expect(rows).toHaveLength(199);
    expect(rows[0]?.payload.kind).toBe("system");
    expect(rows[1]?.payload.text).toBe("0");
  });

  it("accepts a short post-compaction replay without changing its lines", () => {
    const c = new AntigravityHistoryCollector(config, "s");
    c.update(text("agent_message_chunk", "Summary from earlier context."));
    c.update(text("user_message_chunk", "new instruction"));
    c.update(text("agent_message_chunk", "new answer"));
    expect(c.finish().map(e => e.payload.text)).toEqual([
      "Restored history; original times are unavailable.",
      "Summary from earlier context.", "new instruction", "new answer",
    ]);
  });
});
