import "../../scripts/test/fixtures/test-isolation.mjs";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { probeGroupAlive } from "../src/grok_acp_probe.js";
import { runCodexModelListProbe } from "../src/codex_model_list_probe.js";

const fixture = fileURLToPath(new URL("./fixtures/fake-codex-app-server.mjs", import.meta.url));
const live = (JSON.parse(readFileSync(new URL(
  "../../wrapper/codex/test/fixtures/model_list_live_2026-12-12.json", import.meta.url,
), "utf8")) as { data: { model: string; hidden: boolean }[] }).data;
const visible = live.filter((row) => !row.hidden).map((row) => row.model);

const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function lane(scenario: string, timing: Partial<{
  rpcDeadlineMs: number; wallMs: number; exitWaitMs: number;
}> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "kaoiro-codex-probe-"));
  scratch.push(dir);
  const LOG = join(dir, "log");
  return {
    options: { executable: fixture, env: { ...process.env, CASE: scenario, LOG }, ...timing },
    log: (): Record<string, unknown>[] => existsSync(LOG)
      ? readFileSync(LOG, "utf8").trim().split("\n").map((line) => JSON.parse(line))
      : [],
  };
}

const values = (models: { value: string }[] | undefined) => models?.map((m) => m.value);

describe("runCodexModelListProbe", () => {
  it("reads model/list once after initialize and projects the live rows", async () => {
    const l = lane("live");
    const outcome = await runCodexModelListProbe(l.options);
    expect(outcome.ok).toBe(true);
    expect(values(outcome.models)).toEqual(visible);
    const log = l.log();
    expect(log.map((entry) => entry.method ?? entry.id)).toEqual([
      "initialize", "srv-1", "initialized", "model/list",
    ]);
    expect(log[0]!.argv).toEqual(["--config", "analytics.enabled=false",
      "app-server", "--listen", "stdio://"]);
    expect(log[1]).toMatchObject({ id: "srv-1", error: { code: -32601 } });
    expect(log[3]!.params).toEqual({ includeHidden: true, limit: 100 });
  });

  it("fails as upstream_unavailable on the bundled fallback", async () => {
    const outcome = await runCodexModelListProbe(lane("bundled").options);
    expect(outcome).toMatchObject({ ok: false, reason: "upstream_unavailable" });
    expect(outcome.models).toBeUndefined();
  });

  it("joins pages in order by following nextCursor", async () => {
    const l = lane("paged");
    const outcome = await runCodexModelListProbe(l.options);
    expect(values(outcome.models)).toEqual(visible);
    const cursors = l.log().filter((entry) => entry.method === "model/list")
      .map((entry) => (entry.params as { cursor?: string }).cursor);
    expect(cursors).toEqual([undefined, "2", "4", "6", "8", "10", "12"]);
  });

  it("accepts 10 pages and fails an 11th", async () => {
    const ten = await runCodexModelListProbe(lane("ten-pages").options);
    expect(ten.ok).toBe(true);
    expect(ten.models).toHaveLength(10);
    const eleven = lane("eleven-pages");
    expect(await runCodexModelListProbe(eleven.options))
      .toMatchObject({ ok: false, reason: "invalid_output" });
    expect(eleven.log().filter((entry) => entry.method === "model/list")).toHaveLength(10);
  });

  // The call count tells the cursor checks apart from the page cap, which
  // would also end these lists as invalid_output.
  it.each([
    ["repeat-cursor", "invalid_output", 2],
    ["numeric-cursor", "invalid_output", 1],
    ["rpc-error", "cli_error", 1],
    ["exit", "cli_error", 1],
  ])("fails %s as %s after %i model/list call(s)", async (scenario, reason, calls) => {
    const l = lane(scenario);
    expect(await runCodexModelListProbe(l.options)).toMatchObject({ ok: false, reason });
    expect(l.log().filter((entry) => entry.method === "model/list")).toHaveLength(calls);
  });

  it("fails spawn_failed when the executable is missing", async () => {
    expect(await runCodexModelListProbe({ executable: "/nonexistent/codex" }))
      .toMatchObject({ ok: false, reason: "spawn_failed" });
  });

  it("times out an unanswered list and kills the group within the wall", async () => {
    const l = lane("hang", { rpcDeadlineMs: 300, wallMs: 1_500, exitWaitMs: 200 });
    const started = performance.now();
    const outcome = await runCodexModelListProbe(l.options);
    const elapsed = performance.now() - started;
    expect(outcome).toMatchObject({ ok: false, reason: "timeout" });
    expect(elapsed).toBeLessThan(1_500 + 500);
    const pid = l.log()[0]!.pid as number;
    expect(probeGroupAlive(pid)).toBe(false);
  });

  it("kills an app-server that ignores stdin EOF and SIGTERM after answering", async () => {
    const l = lane("stubborn", { rpcDeadlineMs: 1_000, wallMs: 1_500, exitWaitMs: 200 });
    const started = performance.now();
    const outcome = await runCodexModelListProbe(l.options);
    const elapsed = performance.now() - started;
    expect(outcome.ok).toBe(true);
    expect(values(outcome.models)).toEqual(visible);
    expect(elapsed).toBeLessThan(1_500 + 500);
    const pid = l.log()[0]!.pid as number;
    expect(probeGroupAlive(pid)).toBe(false);
  });

  // No injected executable or timing: the pinned CLI resolves through the
  // production path. An empty CODEX_HOME is signed out, so the real binary
  // answers with its bundled catalog, which must read as unavailable.
  it("runs the pinned CLI through the default path and rejects its bundled list", async () => {
    const home = mkdtempSync(join(tmpdir(), "kaoiro-codex-probe-home-"));
    scratch.push(home);
    const previous = process.env.CODEX_HOME;
    process.env.CODEX_HOME = home;
    try {
      expect(await runCodexModelListProbe())
        .toMatchObject({ ok: false, reason: "upstream_unavailable" });
    } finally {
      if (previous === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previous;
    }
  }, 30_000);
});
