import "../../../scripts/test/fixtures/test-isolation.mjs";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Envelope, WrapperConfig } from "@kaoiro/agent-common";
import { createTestHost, type FakeAgy, type TestHost } from "./acp_fake.js";

// One customization tree per generation (design r3 §C).

// The next removal of a path matching `failNext` fails, as an I/O error would.
const removal = vi.hoisted(() => ({ failNext: null as RegExp | null }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    rmSync: (...args: Parameters<typeof actual.rmSync>) => {
      if (removal.failNext?.test(String(args[0]))) {
        removal.failNext = null;
        throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
      }
      return actual.rmSync(...args);
    },
  };
});

const hosts: TestHost[] = [];
const scratch: string[] = [];

afterEach(async () => {
  for (const test of hosts.splice(0)) {
    for (const agy of test.agys) agy.exit(0);
    await test.host.close();
  }
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true });
});

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("timed out");
}

function setup() {
  const logs: Envelope[] = [];
  const ends: { error?: { detail?: string } }[] = [];
  const exits: number[] = [];
  const test = createTestHost({
    agent_id: "a1",
    persona: { id: "p", name: "P", sprite_set: "p" },
    display_name: "P",
    server_url: "ws://localhost:4000",
    sandbox: "workspace-write",
    approval: "on-request",
    network_access: false,
  } as WrapperConfig, {
    onState: () => {},
    onLog: (envelope) => logs.push(envelope),
    onTurnEnd: (info) => ends.push(info as never),
    onGenerationEnded: ({ serial }) => exits.push(serial),
    abortGraceMs: 200,
    closeGraceMs: 50,
  });
  hosts.push(test);
  const systemLines = () => logs.filter((envelope) => envelope.type === "log" && (envelope.payload as { kind?: string }).kind === "system")
    .map((envelope) => (envelope.payload as { text: string }).text);
  return { test, ends, exits, systemLines };
}

const treeOf = (agy: FakeAgy): string => agy.args[agy.args.indexOf("--add-dir") + 1]!;

async function turn(r: ReturnType<typeof setup>, token: string, act: (agy: FakeAgy) => void = () => {}): Promise<FakeAgy> {
  const ended = r.ends.length;
  const spawned = r.test.agys.length;
  const exited = r.exits.length;
  await r.test.host.send("go", undefined, undefined, token);
  await waitFor(() => r.test.agys.length > spawned && r.test.agys.at(-1)!.promptOpen);
  const agy = r.test.agys.at(-1)!;
  act(agy);
  agy.respond("end_turn");
  await waitFor(() => r.ends.length === ended + 1);
  await waitFor(() => r.exits.length === exited + 1);
  return agy;
}

function outside(): { dir: string; sentinel: string } {
  const dir = mkdtempSync(join(tmpdir(), "agy-tree-outside-"));
  scratch.push(dir);
  const sentinel = join(dir, "sentinel.txt");
  writeFileSync(sentinel, "keep me\n");
  return { dir, sentinel };
}

describe("one tree per generation", () => {
  it("each generation runs on a new tree, made after the previous one exited and removed once it exits", async () => {
    const r = setup();
    const first = await turn(r, "t1");
    expect(existsSync(treeOf(first))).toBe(false);
    const second = await turn(r, "t2");
    expect(treeOf(second)).not.toBe(treeOf(first));
    expect(existsSync(treeOf(second))).toBe(false);
    expect(r.systemLines()).toEqual([]);
  });

  it("a changed hooks.json fails only that input, with one terminal error; the next input runs on a clean tree", async () => {
    const r = setup();
    const first = await turn(r, "t1", (agy) => writeFileSync(join(treeOf(agy), ".agents", "hooks.json"), "{}\n"));
    expect(r.ends[0]!.error).toEqual({ detail: "antigravity_customization_tampered" });
    // The prompt was dispatched, so its delivery is not retired.
    expect(r.ends[0]).not.toHaveProperty("undispatched");
    expect(r.systemLines()).toEqual([`antigravity: the customization tree changed during the turn: ${join(treeOf(first), ".agents", "hooks.json")}`]);
    await turn(r, "t2");
    expect(r.ends[1]!.error).toBeUndefined();
  });

  it(".agents swapped for a symlink outside: tampered, and the outside sentinel stays byte for byte", async () => {
    const r = setup();
    const { dir, sentinel } = outside();
    await turn(r, "t1", (agy) => {
      const agents = join(treeOf(agy), ".agents");
      writeFileSync(join(dir, "hooks.json"), readFileSync(join(agents, "hooks.json")));
      rmSync(agents, { recursive: true });
      symlinkSync(dir, agents);
    });
    expect(r.ends[0]!.error).toEqual({ detail: "antigravity_customization_tampered" });
    expect(readFileSync(sentinel, "utf8")).toBe("keep me\n");
    expect(readdirSync(dir).sort()).toEqual(["hooks.json", "sentinel.txt"]);
    await turn(r, "t2");
    expect(r.ends[1]!.error).toBeUndefined();
  });

  it("a root swapped for another directory of the same uid is left in place and logged", async () => {
    const r = setup();
    let moved = "";
    const agy = await turn(r, "t1", (child) => {
      const root = treeOf(child);
      moved = `${root}-moved`;
      renameSync(root, moved);
      // Same path, same uid, same bytes: only the identity differs.
      cpSync(moved, root, { recursive: true });
      scratch.push(moved, root);
    });
    const root = treeOf(agy);
    expect(r.ends[0]!.error).toEqual({ detail: "antigravity_customization_tampered" });
    expect(existsSync(root)).toBe(true);
    expect(r.systemLines()).toContain(`antigravity: left a customization directory whose root changed in place: ${root}`);
  });

  it("a tree whose removal fails is left, logged and isolated: one result, no rejection, and the next input runs on a new tree", async () => {
    const r = setup();
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onRejection);
    try {
      removal.failNext = /\/kaoiro-agy-(?!gate-)[^/]+$/;
      const first = await turn(r, "t1");
      const root = treeOf(first);
      scratch.push(root);
      expect(removal.failNext).toBeNull();
      expect(existsSync(root)).toBe(true);
      expect(r.ends).toHaveLength(1);
      expect(r.ends[0]!.error).toBeUndefined();
      expect(r.systemLines()).toEqual([`antigravity: could not remove the customization directory (EBUSY): ${root}`]);
      const second = await turn(r, "t2");
      expect(treeOf(second)).not.toBe(root);
      expect(existsSync(treeOf(second))).toBe(false);
      expect(r.ends).toHaveLength(2);
      expect(r.ends[1]!.error).toBeUndefined();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  });

  it("a hook socket directory whose removal fails is logged; the tree is still removed and the next input runs", async () => {
    const r = setup();
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onRejection);
    try {
      removal.failNext = /\/kaoiro-agy-gate-[^/]+$/;
      const first = await turn(r, "t1");
      expect(removal.failNext).toBeNull();
      expect(existsSync(treeOf(first))).toBe(false);
      expect(r.systemLines()).toEqual(["antigravity: could not close the hook socket directory (EBUSY)"]);
      await turn(r, "t2");
      expect(r.ends).toHaveLength(2);
      expect(r.ends[1]!.error).toBeUndefined();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  });

  it("a tree that cannot be made stops the start before spawn, with one terminal error; the queued input then runs", async () => {
    const r = setup();
    const holder = mkdtempSync(join(tmpdir(), "agy-tree-blocked-"));
    scratch.push(holder);
    // TMPDIR names a file, so mkdtemp fails for root as well.
    const blocked = join(holder, "not-a-dir");
    writeFileSync(blocked, "x");
    const saved = process.env.TMPDIR;
    process.env.TMPDIR = blocked;
    try {
      await r.test.host.send("go", undefined, undefined, "t1");
      await waitFor(() => r.ends.length === 1);
    } finally {
      if (saved === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = saved;
    }
    expect(r.test.agys).toHaveLength(0);
    expect(r.ends[0]!.error).toEqual({ detail: "antigravity_customization_unavailable" });
    expect(r.ends[0]).toMatchObject({ undispatched: true, preDispatchRefusal: true });
    await turn(r, "t2");
    expect(r.ends[1]!.error).toBeUndefined();
  });
});
