import "../../scripts/test/fixtures/test-isolation.mjs";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  GROK_DEFAULT_ENTRY, GrokCatalog, GrokCatalogInvalid, grokCatalogFromInitialize, probeGrokCatalog,
  type GrokCatalogReading,
} from "../src/grok-catalog.js";
import { grokSessionExists, listGrokSessions } from "../src/grok_sessions.js";

const FAKE = fileURLToPath(new URL("./fixtures/fake-grok-acp.mjs", import.meta.url));
const CWD = mkdtempSync(join(tmpdir(), "kaoiro-grok-catalog-cwd-"));
const dirs: string[] = [];

afterAll(() => rmSync(CWD, { force: true, recursive: true }));
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});

// The shape Grok 1.0.52 sends in `initialize` `_meta.modelState`.
const model = (modelId: string, extra: Record<string, unknown> = {}) => ({
  modelId, name: `Grok ${modelId}`, description: `about ${modelId}`,
  _meta: { totalContextTokens: 200_000, supportsReasoningEffort: true,
    reasoningEfforts: ["high", "low"].map((value) => ({ id: value, value, label: value, default: value === "high" })) },
  ...extra,
});
// The entry Grok 2.0.21 lists for its Auto router, whole.
const AUTO = { modelId: "default", name: "Auto", _meta: { agentType: "grok-build-plan" } };
const meta = (availableModels: unknown[] = [model("grok-4.7"), model("grok-4.6")], currentModelId: unknown = "grok-4.7") =>
  ({ modelState: { currentModelId, availableModels } });

function fake(scenario: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), "kaoiro-grok-catalog-"));
  dirs.push(dir);
  const scenarioPath = join(dir, "scenario.json");
  writeFileSync(scenarioPath, JSON.stringify(scenario));
  const log = join(dir, "requests.jsonl");
  const pids = join(dir, "pids");
  return {
    options: { cwd: CWD, executable: FAKE,
      env: { ...process.env, FAKE_GROK_SCENARIO: scenarioPath, FAKE_GROK_LOG: log, FAKE_GROK_PIDS: pids } },
    // Requests only: the log also holds the probe's refusal of Grok's own
    // request, which has no method.
    methods: (): string[] => existsSync(log)
      ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l).method)
        .filter((method) => method !== undefined) : [],
    leader: async (): Promise<number> => {
      await vi.waitFor(() => expect(existsSync(pids)).toBe(true));
      return Number(readFileSync(pids, "utf8").split(" ")[0]);
    },
  };
}

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("grokCatalogFromInitialize", () => {
  const read = (models: unknown[], current?: unknown) => grokCatalogFromInitialize({ _meta: meta(models, current) });
  const values = (models: unknown[]) => read(models).models.map((m) => m.value);

  it("puts the default entry first, then each model with its efforts, without the window or description", () => {
    expect(grokCatalogFromInitialize({ _meta: meta() })).toEqual({ listed: 2, leftOut: 0, models: [
      GROK_DEFAULT_ENTRY,
      { value: "grok-4.7", display_name: "Grok grok-4.7", effort_levels: ["high", "low"], default_effort: "high" },
      { value: "grok-4.6", display_name: "Grok grok-4.6", effort_levels: ["high", "low"], default_effort: "high" },
    ] });
  });

  it.each([
    ["first", [AUTO, model("grok-4.7"), model("grok-4.6")]],
    ["in the middle", [model("grok-4.7"), AUTO, model("grok-4.6")]],
  ])("adds no entry for Grok's own default listed %s", (_label, models) => {
    expect(read(models)).toEqual({ listed: 3, leftOut: 0, models: grokCatalogFromInitialize({ _meta: meta() }).models });
  });

  it("reads Auto alone, as a signed-out Grok lists it, as the default entry", () => {
    expect(read([AUTO], "default")).toEqual({ listed: 1, leftOut: 0, models: [GROK_DEFAULT_ENTRY] });
  });

  it("keeps ids of any printable form unchanged", () => {
    const ids = ["bedrock/some-model", "grok-4.7[fast=true]", "two  words", " ends ", "zero\u200bwidth", "日本語"];
    expect(values(ids.map((id) => model(id)))).toEqual(["default", ...ids]);
  });

  // 86 characters of 3 bytes are 258 bytes; 85 of them and one more are 256.
  const LONGEST = `${"あ".repeat(85)}x`;
  const TOO_LONG = "あ".repeat(86);
  it("keeps an id and a name of 256 bytes", () => {
    expect(values([model(LONGEST, { name: "Long" })])).toEqual(["default", LONGEST]);
    expect(read([model("grok-4.7", { name: LONGEST })]).models[1]!.display_name).toBe(LONGEST);
  });

  it.each([
    ["a missing modelId", { name: "x" }],
    ["a modelId that is not text", model(7 as unknown as string)],
    ["an empty modelId", model("")],
    ["a control character in the modelId", model("grok\n4")],
    ["a modelId of 258 bytes", model(TOO_LONG, { name: "Long" })],
    ["a repeated modelId", model("grok-4.7", { name: "Again" })],
    ["a name of 258 bytes", model("grok-4.5", { name: TOO_LONG })],
    ["an entry that is not an object", "grok-4.5"],
  ])("leaves out %s alone, and counts it", (_label, entry) => {
    const { models } = grokCatalogFromInitialize({ _meta: meta() });
    expect(read([model("grok-4.7"), entry, model("grok-4.6")])).toEqual({ listed: 3, leftOut: 1, models });
  });

  it("shows the id of a model without a name", () => {
    expect(read([model("grok-4.7", { name: undefined })]).models[1]).toMatchObject({ value: "grok-4.7", display_name: "grok-4.7" });
  });

  it.each([
    ["a description that is not text", { description: 7 }, ["high", "low"]],
    ["efforts that are not a list", { _meta: { reasoningEfforts: {} } }, []],
    ["one effort without a value", { _meta: { reasoningEfforts: [{ id: "x" }, { value: "low" }] } }, ["low"]],
  ])("keeps a model with %s, and its valid levels", (_label, extra, effort_levels) => {
    const { models, leftOut } = read([model("grok-4.7", extra)]);
    expect(leftOut).toBe(0);
    expect(models[1]).toMatchObject({ value: "grok-4.7", effort_levels });
  });

  it.each([["not listed", "grok-9"], ["missing", undefined], ["left out", "grok\n4"]])(
    "does not depend on a current model that is %s", (_label, currentModelId) => {
      const availableModels = [model("grok\n4"), model("grok-4.7")];
      expect(grokCatalogFromInitialize({ _meta: { modelState: { currentModelId, availableModels } } }).models
        .map((m) => m.value)).toEqual(["default", "grok-4.7"]);
    });

  it.each([
    ["no _meta", {}, "no availableModels"],
    ["no modelState", { _meta: {} }, "no availableModels"],
    ["no availableModels", { _meta: { modelState: { currentModelId: "grok-4.7" } } }, "no availableModels"],
    ["an empty list", { _meta: meta([]) }, "no usable model"],
    ["no usable entry", { _meta: meta([model(""), "x"]) }, "no usable model"],
  ])("fails on %s", (_label, initialized, detail) => {
    expect(() => grokCatalogFromInitialize(initialized)).toThrow(new GrokCatalogInvalid(detail));
  });
});

describe("probeGrokCatalog", () => {
  it("reads the catalog from initialize alone", async () => {
    const f = fake({ initMeta: meta() });
    expect((await probeGrokCatalog(f.options)).models.map((m) => m.value)).toEqual(["default", "grok-4.7", "grok-4.6"]);
    expect(f.methods()).toEqual(["initialize"]);
  }, 10_000);
});

// What the runner's probes send is what the quota measurement covers
// (docs/evidence/grok/2026-10-15-catalog-and-quota.md); any other request,
// a prompt above all, falls outside it. A prompt sent after the last
// session/list, just before the probe's teardown, must fail this too: the
// fake logs what is still in its pipe when SIGTERM arrives.
describe("the session-list probes", () => {
  it("send initialize and session/list only", async () => {
    const page = { sessions: [{ sessionId: "a-1", cwd: CWD, title: "t", updatedAt: "2026-10-15T00:00:00Z" }] };
    const listing = fake({ pages: { __first__: page } });
    expect(await listGrokSessions(CWD, listing.options)).toHaveLength(1);
    expect(listing.methods()).toEqual(["initialize", "session/list"]);
    const lookup = fake({ pages: { __first__: page } });
    expect(await grokSessionExists(CWD, "a-1", lookup.options)).toBe(true);
    expect(lookup.methods()).toEqual(["initialize", "session/list"]);
  }, 10_000);
});

describe("GrokCatalog", () => {
  const warnings = () => {
    const lines: string[] = [];
    return { lines, warn: (line: string) => { lines.push(line); } };
  };

  it("offers the default entry before any reading", () => {
    expect(new GrokCatalog().current()).toEqual([GROK_DEFAULT_ENTRY]);
  });

  it.each([
    ["a missing executable", () => ({ cwd: CWD, executable: join(tmpdir(), "kaoiro-no-such-grok") })],
    ["a JSON-RPC error", () => fake({ initError: -32603 }).options],
    ["the deadline", () => ({ ...fake({ initHang: true }).options, deadlineMs: 300 })],
    ["an empty model list", () => fake({ initMeta: meta([]) }).options],
  ])("keeps the default entry on %s as the first reading, and warns", async (_label, options) => {
    const log = warnings();
    const catalog = new GrokCatalog(probeGrokCatalog, options(), log.warn);
    expect(await catalog.refresh()).toBe(false);
    expect(catalog.current()).toEqual([GROK_DEFAULT_ENTRY]);
    expect(log.lines).toHaveLength(1);
    expect(log.lines[0]).toContain("keeping the default entry");
  }, 10_000);

  it.each([
    ["a missing executable", () => ({ cwd: CWD, executable: join(tmpdir(), "kaoiro-no-such-grok") })],
    ["a JSON-RPC error", () => fake({ initError: -32603 }).options],
    ["the deadline", () => ({ ...fake({ initHang: true }).options, deadlineMs: 300 })],
    ["a list with no usable model", () => fake({ initMeta: meta([model("")]) }).options],
  ])("keeps the last good catalog on %s after a success", async (_label, failing) => {
    const good = fake({ initMeta: meta() }).options;
    let options: Record<string, unknown> = good;
    const log = warnings();
    const catalog = new GrokCatalog((extra) => probeGrokCatalog({ ...options, ...extra }), {}, log.warn);
    expect(await catalog.refresh()).toBe(true);
    const read = catalog.current();
    expect(read.map((m) => m.value)).toEqual(["default", "grok-4.7", "grok-4.6"]);
    options = failing();
    expect(await catalog.refresh()).toBe(false);
    expect(catalog.current()).toBe(read);
    expect(log.lines[0]).toContain("keeping the last good catalog");
  }, 10_000);

  it("replaces the last good catalog with a signed-out reading, without a warning", async () => {
    const log = warnings();
    const readings = [meta(), meta([AUTO], "default")].map((_meta) => grokCatalogFromInitialize({ _meta }));
    const catalog = new GrokCatalog(async () => readings.shift()!, {}, log.warn);
    expect(await catalog.refresh()).toBe(true);
    expect(await catalog.refresh()).toBe(true);
    expect(catalog.current()).toEqual([GROK_DEFAULT_ENTRY]);
    expect(log.lines).toEqual([]);
  });

  it("says how many models were left out, without their ids or names", async () => {
    const log = warnings();
    const catalog = new GrokCatalog(async () => grokCatalogFromInitialize(
      { _meta: meta([model("grok-4.7"), model("own\tmodel"), model("", { name: "own name" })]) }), {}, log.warn);
    expect(await catalog.refresh()).toBe(true);
    expect(catalog.current().map((m) => m.value)).toEqual(["default", "grok-4.7"]);
    expect(log.lines).toEqual(["runner: grok catalog left out 2 of 3 models (id or name not usable)\n"]);
  });

  it("drops an aborted reading quietly and ends its process group", async () => {
    const f = fake({ initHang: true });
    const log = warnings();
    const catalog = new GrokCatalog(probeGrokCatalog, f.options, log.warn);
    const refreshing = catalog.refresh();
    const leader = await f.leader();
    catalog.abort();
    expect(await refreshing).toBe(false);
    expect(groupAlive(leader)).toBe(false);
    expect(catalog.current()).toEqual([GROK_DEFAULT_ENTRY]);
    expect(log.lines).toEqual([]);
  }, 10_000);

  it("lets a newer refresh supersede the reading in flight", async () => {
    let calls = 0;
    const settle: ((value: GrokCatalogReading) => void)[] = [];
    const log = warnings();
    const catalog = new GrokCatalog(() => {
      calls += 1;
      return new Promise((resolve) => settle.push(resolve));
    }, {}, log.warn);
    const reading = (id: string, leftOut: number) =>
      ({ models: [GROK_DEFAULT_ENTRY, { value: id, display_name: id }], listed: 1 + leftOut, leftOut });
    const first = catalog.refresh();
    const second = catalog.refresh();
    settle[0]!(reading("old", 1));
    settle[1]!(reading("new", 0));
    expect(await first).toBe(false);
    expect(await second).toBe(true);
    expect(calls).toBe(2);
    expect(catalog.current().map((m) => m.value)).toEqual(["default", "new"]);
    expect(log.lines).toEqual([]);
  });
});
