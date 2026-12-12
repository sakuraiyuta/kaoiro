#!/usr/bin/env node
// Fake `codex app-server` for the runner's model/list probe (issue #1560).
// CASE picks the behaviour; every request is appended to LOG as JSON.
// Rows come from real CLI 0.177.3 captures in wrapper/codex/test/fixtures.
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const { CASE, LOG } = process.env;
const capture = (name) => JSON.parse(readFileSync(
  new URL(`../../../wrapper/codex/test/fixtures/${name}`, import.meta.url), "utf8",
)).data;
const live = capture("model_list_live_2026-12-12.json");
const bundled = capture("model_list_bundled_0.177.3.json");

if (CASE === "stubborn" || CASE === "hang") {
  // Keeps running after stdin EOF and ignores SIGTERM, like an app-server
  // waiting on its 5 s offline refresh.
  setInterval(() => {}, 1_000);
  // Bounds an orphan when a mutation removes the probe's SIGKILL.
  setTimeout(() => process.exit(0), 20_000);
  process.on("SIGTERM", () => {
    if (LOG) appendFileSync(LOG, '{"signal":"SIGTERM"}\n');
  });
}

const write = (message) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const PAGE = 2;

createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  if (LOG) appendFileSync(LOG, `${JSON.stringify({ pid: process.pid, argv: process.argv.slice(2), ...request })}\n`);
  if (request.id === undefined) return;
  const reply = (result) => write({ id: request.id, result });
  if (request.method === "initialize") {
    // A server request and a notification the probe must tolerate.
    write({ id: "srv-1", method: "item/tool/requestUserInput", params: {} });
    write({ method: "remoteControl/status/changed", params: { status: "disabled" } });
    reply({ userAgent: "fake", codexHome: "/nonexistent" });
    return;
  }
  if (request.method !== "model/list") {
    write({ id: request.id, error: { code: -32601, message: "unexpected" } });
    return;
  }
  const offset = request.params?.cursor === undefined ? 0 : Number(request.params.cursor);
  switch (CASE) {
    case "bundled":
      return reply({ data: bundled, nextCursor: null });
    case "paged": {
      const next = offset + PAGE < live.length ? String(offset + PAGE) : null;
      return reply({ data: live.slice(offset, offset + PAGE), nextCursor: next });
    }
    case "ten-pages":
    case "eleven-pages": {
      // One visible row per page, renamed so every page is distinct.
      const pages = CASE === "ten-pages" ? 10 : 11;
      const row = { ...live[0], model: `gpt-page-${offset}`, hidden: false };
      const next = offset + 1 < pages ? String(offset + 1) : null;
      return reply({ data: [row], nextCursor: next });
    }
    case "repeat-cursor":
      return reply({ data: live.slice(0, 1), nextCursor: "1" });
    case "numeric-cursor":
      return reply({ data: live.slice(0, 1), nextCursor: 1 });
    case "rpc-error":
      return write({ id: request.id, error: { code: -32603, message: "boom" } });
    case "hang":
      return;
    case "exit":
      process.exit(3);
      return;
    default:
      return reply({ data: live, nextCursor: null });
  }
});
