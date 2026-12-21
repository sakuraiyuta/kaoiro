import "../../scripts/test/fixtures/test-isolation.mjs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionResetResult, SpawnResult, WrapperConfig } from "@kaoiro/protocol";
import { buildRegister, parseRunnerConfig } from "../src/config.js";
import { Supervisor, type SupervisorOptions } from "../src/supervisor.js";

// Issue #1791: the standalone trial runs Grok in one fixed setting. An omitted
// axis takes it; an explicit other value is refused before anything is
// launched or stopped. No consent variable is involved: the trial's start
// stops earlier when the setup record lacks Grok.

const AGENT = "lab-pc-1.grok";
const OLD = "11111111-2222-3333-4444-555555555555";
const NEW = "22222222-3333-4444-5555-666666666666";
const FIXED = { sandbox: "danger-full-access", approval: "on-request", network_access: true };
const RESTORED = { resume_session_id: OLD, resume_snapshot: FIXED };

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

function harness({ trial = true, throwOnLaunch = 0 } = {}) {
  if (trial) vi.stubEnv("KAOIRO_STANDALONE", "true");
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const cells: object[] = [];
  const results: SpawnResult[] = [];
  const resets: SessionResetResult[] = [];
  const children: Array<{ exit: () => void; kills: number }> = [];
  const options: SupervisorOptions = {
    hostId: "lab-pc-1",
    cwdAllowlist: ["/home/user/proj"],
    wrapperServerUrl: "ws://localhost:4000/wrapper",
    launch: (_agentId, config) => {
      const { sandbox, approval, network_access } = config as WrapperConfig & { approval?: string };
      cells.push(JSON.parse(JSON.stringify({ sandbox, approval, network_access })) as object);
      if (cells.length === throwOnLaunch) throw new Error("launch failed");
      const listeners: Array<() => void> = [];
      const child = { exit: () => { for (const l of listeners) l(); }, kills: 0 };
      children.push(child);
      return {
        on: (_event, listener) => { listeners.push(listener); },
        kill: () => { child.kills += 1; return true; },
      };
    },
    sendResult: (result) => { results.push(result); },
    sendSessions: () => {},
    sendResetResult: (result) => { resets.push(result); },
    sendStopAgent: () => {},
    listSessions: () => [],
    sessionExists: () => true,
  };
  const sup = new Supervisor(options);
  return {
    cells, results, resets, children,
    log: () => stderr.mock.calls.map(([line]) => String(line)).join(""),
    spawn: (extra: object = {}) => sup.handleSpawn({
      version: "0", agent_id: AGENT, persona: { id: "p", name: "P", sprite_set: "p" },
      display_name: "P", cwd: "/home/user/proj", engine: "grok", ...extra,
    }),
    switchTo: (snapshot: unknown) => sup.handleSwitchSession({
      agent_id: AGENT, resume_session_id: NEW, request_id: "sw_1", resume_snapshot: snapshot,
    }),
    reset: (snapshot: unknown) => sup.handleResetSession({
      agent_id: AGENT, mode: "new", request_id: "rs_1", previous_session_id: OLD,
      resume_snapshot: snapshot,
    }),
  };
}
type Harness = ReturnType<typeof harness>;

const live = (act: (h: Harness) => void) => (h: Harness) => {
  h.spawn(RESTORED);
  act(h);
  h.children.at(-1)!.exit();
};

const ACCEPTED: Array<[string, number, (h: Harness) => void]> = [
  ["a new agent with every axis omitted", 1, (h) => h.spawn()],
  ["a new agent that names the setting", 1, (h) => h.spawn(FIXED)],
  ["a restore whose record is the setting", 1, (h) => h.spawn(RESTORED)],
  ["a restore whose record omits the approval", 1, (h) => h.spawn({ resume_session_id: OLD,
    resume_snapshot: { sandbox: "danger-full-access", network_access: true } })],
  ["a restore without a record", 1, (h) => h.spawn({ resume_session_id: OLD })],
  ["a fresh restore", 1, (h) => h.spawn({ apply_resume_snapshot: true, resume_snapshot: {} })],
  ["a session switch whose record omits the axes", 2, live((h) => h.switchTo({}))],
  ["a session reset whose record omits the axes", 2, live((h) => h.reset({}))],
  ["a restart after a crash", 2, live(() => {})],
];

describe("the trial's Grok launch", () => {
  it.each(ACCEPTED)("takes the fixed setting: %s", (_name, launches, run) => {
    const h = harness();
    run(h);
    expect(h.cells).toEqual(Array(launches).fill(FIXED));
  });

  it("keeps the setting when a reset's fresh launch fails and rolls back", () => {
    const h = harness({ throwOnLaunch: 2 });
    live(() => h.reset({}))(h);
    expect(h.resets.at(-1)).toMatchObject({ ok: false, reason: "spawn_failed" });
    expect(h.cells).toEqual([FIXED, FIXED, FIXED]);
  });
});

const OTHER: object[] = [
  { sandbox: "read-only" },
  { sandbox: "workspace-write" },
  { approval: "untrusted" },
  { approval: "never" },
  { network_access: false },
  { ...FIXED, network_access: false },
  { ...FIXED, sandbox: "workspace-write" },
  // Values the snapshot sanitizer drops, which must not read as omitted.
  { sandbox: "invalid" },
  { sandbox: null },
  { approval: "on-failure" },
  { approval: null },
  { network_access: "true" },
  { ...FIXED, network_access: null },
];
const UNREADABLE = [null, [], "broken", 1].map((record) => ({ record }));

describe("another value for the trial's Grok", () => {
  it.each(OTHER)("is refused at a new launch: %o", (values) => {
    const h = harness();
    h.spawn({ ...values, request_id: "sp_1" });
    expect(h.cells).toEqual([]);
    expect(h.results).toEqual([expect.objectContaining({ ok: false, reason: "error", request_id: "sp_1" })]);
  });

  it("says which value it refused", () => {
    const h = harness();
    h.spawn({ sandbox: "read-only" });
    expect(h.log()).toContain(`runner: grok launch refused for ${AGENT}: ` +
      "sandbox=read-only is not supported: the trial runs Grok only with");
  });

  it.each([...OTHER.map((record) => ({ record })), ...UNREADABLE])(
    "is refused in a restore record: $record", ({ record }) => {
      for (const extra of [{ resume_session_id: OLD }, { apply_resume_snapshot: true }]) {
        const h = harness();
        h.spawn({ ...extra, resume_snapshot: record });
        expect(h.cells).toEqual([]);
        expect(h.results).toEqual([expect.objectContaining({ ok: false, reason: "error" })]);
      }
    });

  it.each([...OTHER.map((record) => ({ record })), ...UNREADABLE])(
    "leaves the old child and lock on a switch and a reset: $record", ({ record }) => {
      const h = harness();
      h.spawn(RESTORED);
      h.switchTo(record);
      expect(h.results.at(-1)).toMatchObject({ ok: false, reason: "error", request_id: "sw_1" });
      h.reset(record);
      expect(h.resets).toEqual([expect.objectContaining({ ok: false, reason: "spawn_failed", request_id: "rs_1" })]);
      expect(h.children[0]!.kills).toBe(0);
      expect(h.cells).toHaveLength(1);
      h.spawn({ agent_id: "lab-pc-1.other", resume_session_id: OLD });
      expect(h.results.at(-1)).toMatchObject({ ok: false, reason: "already_running" });
      h.spawn({ agent_id: "lab-pc-1.third", resume_session_id: NEW });
      expect(h.results.at(-1)).toMatchObject({ ok: true });
      // The refused reset is over: a crash restarts the old session.
      h.children[0]!.exit();
      expect(h.cells.at(-1)).toEqual(FIXED);
      expect(h.resets).toHaveLength(1);
    });
});

// Valid JSON whose conversion to a string throws.
const HOSTILE = JSON.parse('{"toString": 1, "valueOf": 1}') as object;

describe.each(["sandbox", "approval", "network_access"])("a record whose %s has no text form", (axis) => {
  it.each([["an object", HOSTILE], ["an array", [HOSTILE]]])("is refused, and the next reset is accepted: %s", (_name, value) => {
    const h = harness();
    h.spawn(RESTORED);
    h.reset({ [axis]: value });
    expect(h.resets).toEqual([expect.objectContaining({ ok: false, reason: "spawn_failed", request_id: "rs_1" })]);
    h.switchTo({ [axis]: value });
    expect(h.results.at(-1)).toMatchObject({ ok: false, reason: "error", request_id: "sw_1" });
    h.spawn({ agent_id: "lab-pc-1.b", resume_session_id: NEW, resume_snapshot: { [axis]: value } });
    expect(h.results.at(-1)).toMatchObject({ ok: false, reason: "error" });
    expect(h.children[0]!.kills).toBe(0);
    expect(h.cells).toHaveLength(1);
    h.reset({});
    expect(h.children[0]!.kills).toBe(1);
    h.children[0]!.exit();
    expect(h.cells).toEqual([FIXED, FIXED]);
    expect(h.resets.at(-1)).toMatchObject({ ok: true });
  });
});

it("leaves a regular runner's Grok values alone", () => {
  const h = harness({ trial: false });
  h.spawn({ sandbox: "read-only" });
  h.spawn({ agent_id: "lab-pc-1.b", resume_session_id: OLD, resume_snapshot: { sandbox: "read-only" } });
  expect(h.cells[0]).toEqual({ sandbox: "read-only" });
  expect(h.cells[1]).toMatchObject({ sandbox: "read-only" });
});

it.each([[true, false], [false, true]])("offers the sandbox axis only on a regular runner (trial: %s)", (trial, sandbox) => {
  if (trial) vi.stubEnv("KAOIRO_STANDALONE", "true");
  expect(buildRegister(parseRunnerConfig({
    host_id: "lab-pc-1", server_url: "ws://localhost:4000/runner",
    cwd_allowlist: ["/home/user/proj"], capabilities: ["grok"],
  }), undefined).engines?.[0]?.launch_permission_axes).toEqual({ sandbox, approval: false });
});
