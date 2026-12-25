import "../../scripts/test/fixtures/test-isolation.mjs";
import { once } from "node:events";
import { connect } from "node:net";
import { expect, it } from "vitest";
import { phoenixLoopback } from "./fixtures/phoenix_loopback.js";

function exactLengthFrame(ref: string, event: string, targetBytes: number): string {
  const base = JSON.stringify(["1", ref, "wrapper:test", event, { pad: "" }]);
  const padLen = targetBytes - Buffer.byteLength(base, "utf8");
  expect(padLen).toBeGreaterThanOrEqual(0);
  const raw = JSON.stringify(["1", ref, "wrapper:test", event, { pad: "a".repeat(padLen) }]);
  expect(Buffer.byteLength(raw, "utf8")).toBe(targetBytes);
  return raw;
}

it("decodes 125-128 byte WebSocket frames (including 127-byte extended length) and subsequent frames", async () => {
  const server = await phoenixLoopback(() => ({}));
  const ws = new WebSocket(`${server.url}/websocket?vsn=2.0.0`);
  const replies = new Map<string, () => void>();
  ws.addEventListener("message", (event) => {
    const [, ref, , name] = JSON.parse(String(event.data)) as [string, string, string, string];
    if (name === "phx_reply") replies.get(ref)?.();
  });
  const sendAndWait = (ref: string, raw: string, timeoutMs = 2_000) =>
    new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`phx_reply timeout for ref=${ref} (${Buffer.byteLength(raw, "utf8")}B)`)), timeoutMs);
      replies.set(ref, () => { clearTimeout(timer); replies.delete(ref); resolve(); });
      ws.send(raw);
    });
  try {
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("WebSocket open failed")), { once: true });
    });
    await sendAndWait("1", JSON.stringify(["1", "1", "wrapper:test", "phx_join", {}]));
    const sizes = [125, 126, 127, 128];
    for (let i = 0; i < sizes.length; i++) {
      const ref = String(i + 2);
      await sendAndWait(ref, exactLengthFrame(ref, `frame_${sizes[i]}`, sizes[i]!));
    }
    await sendAndWait("99", JSON.stringify(["1", "99", "wrapper:test", "after_boundary", {}]));
    expect(server.received.map((x) => x.event)).toEqual([
      "phx_join", "frame_125", "frame_126", "frame_127", "frame_128", "after_boundary",
    ]);
  } finally {
    ws.close();
    await server.close();
  }
}, 10_000);

it("closes while a client is still in its opening handshake", async () => {
  const server = await phoenixLoopback();
  const client = connect(Number(new URL(server.url).port), "127.0.0.1");
  client.on("error", () => {});
  try {
    await once(client, "connect");
    await new Promise((resolve) => setTimeout(resolve, 50));
    client.end("GET /wrapper HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\n" +
      "Connection: Upgrade\r\nSec-WebSocket-Key: x\r\n\r\n");
    const closed = server.close().then(() => "closed");
    const late = new Promise((resolve) => setTimeout(resolve, 2_000, "still open"));
    expect(await Promise.race([closed, late])).toBe("closed");
  } finally { client.destroy(); }
});
