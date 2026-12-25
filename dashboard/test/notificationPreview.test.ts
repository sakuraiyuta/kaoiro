import "./isolation.setup";
import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { notificationPreview as preview, NotificationPreviews }
  from "../src/lib/notificationPreview";
import type { Envelope } from "../src/lib/protocol";
import { clipText } from "../../wrapper/core/src/redact";

const e = (state = "thinking", type = "state_change",
  payload: Record<string, unknown> = {}): Envelope => ({
  version: "0", agent_id: "a", ts: "2026-12-25", state, type, payload,
});
const log = (text: string, extra = {}) => e("thinking", "log",
  { kind: "assistant", text, ...extra });
afterEach(() => vi.restoreAllMocks());

it("keeps the image-local filter byte-identical to wrapper/core", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url));
  expect(read("../src/lib/credential_redaction.ts")).toEqual(
    read("../../wrapper/core/src/credential_redaction.ts"));
});

it("masks before line selection and grapheme cuts, or uses the label", () => {
  for (const [text, expected] of [
    ["\n **first**\r\nnext", " **first**…"], ["first\r \n\t", "first"],
    ["first\u2028next\u2029last", "first…"], ["\r\n\t", undefined],
    ["a".repeat(121), "a".repeat(119) + "…"],
    ["a".repeat(118) + "👩‍💻next", "a".repeat(118) + "…"],
    ["e\u0301".repeat(61), "e\u0301".repeat(59) + "…"],
    [undefined, undefined], ["x\ud800", undefined],
    ["ok\napi_key=aa😀bbb", undefined],
    ["\n".repeat(16379) + "x", "x"], ["\n".repeat(16380) + "x", undefined],
    ["Bearer\nabcdef1234567890", "Bearer…"],
    ["Authorization:" + "a".repeat(130),
      "Authorization:" + "*".repeat(105) + "…"],
  ] as const) expect(preview(text)).toBe(expected);
  expect(preview("whole", true)).toBeUndefined();
  expect(preview("😀".repeat(4096))).toBeUndefined();
});

it("uses labels without Segmenter or without a fitting grapheme", () => {
  expect(preview("a" + "\u0301".repeat(121))).toBeUndefined();
  const original = Intl.Segmenter;
  Object.defineProperty(Intl, "Segmenter",
    { value: undefined, configurable: true });
  try { expect(preview("short")).toBeUndefined(); }
  finally { Object.defineProperty(Intl, "Segmenter", { value: original }); }
});

it("rejects clipped keys and clipped complete lines", () => {
  for (const text of ["\n".repeat(16376) + "sk-" + "A".repeat(32),
    "\n".repeat(16360) + "Authorization: abcdefgh\n" + "Z".repeat(32)]) {
    const clipped = clipText(text);
    expect(clipped.truncated).toBe(true);
    expect(new TextEncoder().encode(clipped.text).length)
      .toBeGreaterThanOrEqual(16381);
    expect(preview(clipped.text)).toBeUndefined();
    expect(preview(clipped.text, clipped.truncated)).toBeUndefined();
  }
});

it.each(["claude", "codex", "antigravity", "grok", "muse", "opencode"])(
  "%s accepts only live speech in an open activity", engine => {
    const p = new NotificationPreviews(); const wait = e("waiting_input");
    p.observe(log("foreign"));
    expect(p.observe(wait)?.text).toBeUndefined();
    p.observe(log("foreign")); p.observe(e("done"));
    expect(p.observe(wait)?.text).toBeUndefined();
    p.observe(e("sending")); p.observe(log(engine));
    p.observe(log("tool", { kind: "tool_use" }));
    p.observe(e("tool_running")); p.observe(e("error")); p.observe(e("done"));
    if (["codex", "opencode"].includes(engine))
      p.observe(e("done", "result", { text: "early result" }));
    const handoff = p.observe(wait)!;
    expect(handoff.text).toBe(engine);
    expect(p.observe(wait)).toBe(handoff);
    p.observe(e("done", "result", { text: "late" }));
    p.observe(log("foreign")); expect(p.observe(wait)).toBe(handoff);
    p.observe(e("done")); expect(p.observe(wait)?.text).toBeUndefined();
    p.observe(e()); expect(handoff.current(wait)).toBe(false);
    p.observe(log("new")); p.observe(log("", { truncated: true }));
    expect(p.observe(wait)?.text).toBeUndefined();
    p.observe(e(), true); p.observe(log("foreign"));
    expect(p.observe(wait)?.text).toBeUndefined(); p.observe(e());
    p.observe({ ...log("replay"), state: "waiting_input" }, true);
    expect(p.observe(wait)?.text).toBeUndefined();
  });

it("closes suppressed waits and invalidates handoffs", () => {
  const p = new NotificationPreviews(); const wait = e("waiting_input");
  for (const state of ["idle", "reconnecting", "disconnected", "unknown"]) {
    p.observe(e()); p.observe(log("old")); p.observe(e(state));
    expect(p.observe(wait)?.text).toBeUndefined();
  }
  for (const clear of [() => p.invalidate("a"), () => p.invalidate(),
    () => p.observe(e("idle", "session_boundary"))]) {
    p.observe(e()); p.observe(log("old")); const h = p.observe(wait)!;
    clear(); expect(h.current(wait)).toBe(false);
  }
  p.observe(e()); p.observe(log("speech")); const h = p.observe(wait)!;
  p.clearSpeech(); expect(h.current(wait)).toBe(true);
  expect(h.text).toBeUndefined();
  p.observe(e()); p.observe(log("private"), false, false);
  expect(p.observe(wait)?.text).toBeUndefined();
});

it("uses same-request tool/question text and legacy labels", () => {
  const p = new NotificationPreviews();
  for (const kind of ["permission", "question"]) {
    const payload = { request_id: "one", tool_name: "api_key=abcdefgh",
      questions: [{ question: "First?\nSecond?" }],
      truncated: kind === "permission" };
    const request = e(`waiting_${kind}`, `${kind}_request`, payload);
    const h = p.observe(request)!;
    expect(h.text).toBe(kind === "permission" ? "api_key=****efgh" : "First?…");
    const pending = { ...request, type: "state_change", payload: {},
      ext: { [`pending_${kind}`]: payload } };
    expect(p.observe(pending)).toBe(h);
    expect(h.current(pending)).toBe(true);
    expect(h.current({ ...request, state: "thinking" })).toBe(false);
    expect(h.current({ ...request,
      payload: { ...payload, request_id: "different" } })).toBe(false);
    p.observe({ ...request, payload: { ...payload, request_id: "two" } });
    expect(h.current(request)).toBe(false);
    expect(p.observe(e(`waiting_${kind}`))?.text).toBeUndefined();
    if (kind === "question") expect(p.observe({ ...request,
      payload: { ...payload, request_id: "clipped", truncated: true } })
      ?.text).toBeUndefined();
  }
});
