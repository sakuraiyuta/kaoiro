import "../../scripts/test/fixtures/test-isolation.mjs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionResetResult, SpawnResult, WrapperConfig } from "@kaoiro/protocol";
import { buildRegister, parseRunnerConfig } from "../src/config.js";
import { Supervisor, type SupervisorOptions } from "../src/supervisor.js";

// Issue #1753: the standalone trial runs Antigravity only in Dn
// (danger-full-access, on-request, network on). An omitted axis takes Dn
// once the user accepted it in setup; an explicit other value is refused
// before anything is filled in, launched or stopped.

const AGENT = "lab-pc-1.agy";
const OLD = "11111111-2222-3333-4444-555555555555";
const NEW = "22222222-3333-4444-5555-666666666666";
const DN = { sandbox: "danger-full-access", approval: "on-request", network_access: true } as const;
const DN_CEILING = {
  max_sandbox: "danger-full-access", max_approval: "on-request", max_network_access: true,
};
const spawnMsg = {
  version: "0" as const,
  agent_id: AGENT,
  persona: { id: "p", name: "P", sprite_set: "p" },
  display_name: "P",
  cwd: "/home/user/proj",
  engine: "antigravity" as const,
};

afterEach(() => { vi.unstubAllEnvs(); });

function trial(consent = true) {
  vi.stubEnv("KAOIRO_STANDALONE", "true");
  if (consent) vi.stubEnv("KAOIRO_TRIAL_ANTIGRAVITY_DN", "1");
}

function harness(extra: Partial<SupervisorOptions> = {}, throwOnLaunch?: number) {
  const configs: WrapperConfig[] = [];
  const results: SpawnResult[] = [];
  const resets: SessionResetResult[] = [];
  const children: Array<{ exit: () => void; kills: number }> = [];
  const options: SupervisorOptions = {
    hostId: "lab-pc-1",
    cwdAllowlist: ["/home/user/proj"],
    wrapperServerUrl: "ws://localhost:4000/wrapper",
    antigravityAuth: "google-cloud-sign-in",
    launch: (_agentId, config) => {
      if (configs.length + 1 === throwOnLaunch) {
        configs.push(config);
        throw new Error("launch failed");
      }
      configs.push(config);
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
    ...extra,
  };
  return { sup: new Supervisor(options), configs, results, resets, children };
}
type Harness = ReturnType<typeof harness>;

const cell = (config: WrapperConfig | undefined) => {
  const { sandbox, approval, network_access } = (config ?? {}) as WrapperConfig & { approval?: string };
  return JSON.parse(JSON.stringify({ sandbox, approval, network_access })) as object;
};
const ceiling = (config: WrapperConfig | undefined) => {
  const { max_sandbox, max_approval, max_network_access } = config ?? {};
  return JSON.parse(JSON.stringify({ max_sandbox, max_approval, max_network_access })) as object;
};

const spawn = (extra: object) => (h: Harness) => h.sup.handleSpawn({ ...spawnMsg, ...extra });
const live = (act: (h: Harness) => void) => (h: Harness) => {
  spawn({ resume_session_id: OLD, resume_snapshot: DN })(h);
  act(h);
  h.children.at(-1)!.exit();
};
const switchTo = (snapshot: object) => (h: Harness) => h.sup.handleSwitchSession({
  agent_id: AGENT, resume_session_id: NEW, request_id: "sw_1", resume_snapshot: snapshot,
});
const reset = (snapshot: unknown) => (h: Harness) => h.sup.handleResetSession({
  agent_id: AGENT, mode: "new", request_id: "rs_1", previous_session_id: OLD,
  resume_snapshot: snapshot,
});

// The last column is what a regular runner launches with today.
const ACCEPTED: Array<[string, (h: Harness) => void, object]> = [
  ["a new agent with every axis omitted", spawn({}), {}],
  ["a new agent that names Dn", spawn(DN), DN],
  ["a new agent that names Dn without network", spawn({
    sandbox: "danger-full-access", approval: "on-request",
  }), { sandbox: "danger-full-access", approval: "on-request" }],
  ["a restore whose record has no value", spawn({ resume_session_id: OLD, resume_snapshot: {} }),
    { sandbox: "workspace-write", approval: "on-request", network_access: false }],
  ["a restore whose record is Dn", spawn({ resume_session_id: OLD, resume_snapshot: DN }), DN],
  ["a restore without a record", spawn({ resume_session_id: OLD }), {}],
  ["a fresh restore", spawn({ apply_resume_snapshot: true, resume_snapshot: { sandbox: "danger-full-access" } }),
    { sandbox: "danger-full-access", approval: "on-request", network_access: false }],
  ["a session switch whose record omits the axes", live(switchTo({})),
    { sandbox: "workspace-write", approval: "on-request", network_access: false }],
  ["a session switch whose record is Dn", live(switchTo(DN)), DN],
  ["a session reset whose record is Dn", live(reset(DN)), DN],
  ["a restart after a crash", live(() => {}), DN],
  ["an operator restart", live((h) => { h.sup.handleRestart({ agent_id: AGENT }); }), DN],
];

describe("the trial's Antigravity launch file", () => {
  it.each(ACCEPTED)("%s", (_name, run, today) => {
    const regular = harness();
    run(regular);
    expect(cell(regular.configs.at(-1))).toEqual(today);

    trial();
    const h = harness();
    run(h);
    expect(h.configs).toHaveLength(regular.configs.length);
    for (const config of h.configs) {
      expect(cell(config)).toEqual(DN);
      expect(ceiling(config)).toEqual(DN_CEILING);
    }
  });

  it("keeps Dn when a reset's fresh launch fails and rolls back", () => {
    trial();
    const h = harness({}, 2);
    live(reset({}))(h);
    expect(h.resets.at(-1)).toMatchObject({ ok: false, reason: "spawn_failed" });
    expect(h.configs).toHaveLength(3);
    for (const config of h.configs) expect(cell(config)).toEqual(DN);
  });

  it("pins the ceiling to Dn over a permissive configured maximum", () => {
    trial();
    const h = harness({ antigravityMax: {
      max_sandbox: "danger-full-access", max_approval: "never", max_network_access: true,
    } });
    h.sup.handleSpawn(spawnMsg);
    expect(ceiling(h.configs[0])).toEqual(DN_CEILING);
  });

  it.each([
    { max_sandbox: "workspace-write" },
    { max_approval: "untrusted" },
    { max_network_access: false },
  ] as const)("refuses a configured maximum narrower than Dn: %o", (max) => {
    trial();
    const h = harness({ antigravityMax: max });
    h.sup.handleSpawn({ ...spawnMsg, request_id: "sp_1" });
    expect(h.configs).toHaveLength(0);
    expect(h.results).toEqual([expect.objectContaining({
      ok: false, reason: "permission_ceiling_conflict", request_id: "sp_1",
    })]);
  });
});

// Every explicit value other than Dn, alone and mixed with omitted axes.
const NOT_DN: object[] = [
  { sandbox: "read-only" },
  { sandbox: "workspace-write" },
  { approval: "untrusted" },
  { approval: "never" },
  { approval: "local" },
  { network_access: false },
  { sandbox: "danger-full-access", approval: "untrusted" },
  { sandbox: "danger-full-access", approval: "on-request", network_access: false },
  { sandbox: "read-only", approval: "on-request" },
  { sandbox: "danger-full-access", approval: "never" },
  // Values the snapshot sanitizer drops, which must not read as omitted.
  { sandbox: "invalid" },
  { approval: "on-failure" },
  { network_access: "false" },
  { sandbox: "danger-full-access", approval: "on-request", network_access: null },
];

describe("an explicit value other than Dn in the trial", () => {
  it.each(NOT_DN)("is refused at a new launch: %o", (values) => {
    trial();
    const h = harness();
    h.sup.handleSpawn({ ...spawnMsg, ...values, request_id: "sp_1" });
    expect(h.configs).toHaveLength(0);
    expect(h.results).toEqual([expect.objectContaining({ ok: false, reason: "error", request_id: "sp_1" })]);
  });

  it.each(NOT_DN)("is refused in a restore record: %o", (values) => {
    trial();
    for (const extra of [{ resume_session_id: OLD }, { apply_resume_snapshot: true }]) {
      const h = harness();
      h.sup.handleSpawn({ ...spawnMsg, ...extra, resume_snapshot: values });
      expect(h.configs).toHaveLength(0);
      expect(h.results).toEqual([expect.objectContaining({ ok: false, reason: "error" })]);
    }
  });

  it("is refused in the request even when the record is Dn", () => {
    trial();
    const h = harness();
    h.sup.handleSpawn({ ...spawnMsg, sandbox: "read-only", resume_session_id: OLD, resume_snapshot: DN });
    expect(h.configs).toHaveLength(0);
  });

  it.each(NOT_DN)("leaves the old child and lock on a switch: %o", (values) => {
    trial();
    const h = harness();
    spawn({ resume_session_id: OLD, resume_snapshot: DN })(h);
    switchTo(values)(h);
    expect(h.configs).toHaveLength(1);
    expect(h.children[0]!.kills).toBe(0);
    expect(h.results.at(-1)).toMatchObject({ ok: false, reason: "error", request_id: "sw_1" });
    // The lock stays on OLD: another agent cannot resume it, NEW is free.
    h.sup.handleSpawn({ ...spawnMsg, agent_id: "lab-pc-1.other", resume_session_id: OLD });
    expect(h.results.at(-1)).toMatchObject({ ok: false, reason: "already_running" });
    h.sup.handleSpawn({ ...spawnMsg, agent_id: "lab-pc-1.third", resume_session_id: NEW });
    expect(h.results.at(-1)).toMatchObject({ ok: true });
  });

  it.each(NOT_DN)("leaves the old child on a reset: %o", (values) => {
    trial();
    const h = harness();
    spawn({ resume_session_id: OLD, resume_snapshot: DN })(h);
    reset(values)(h);
    expect(h.children[0]!.kills).toBe(0);
    expect(h.configs).toHaveLength(1);
    expect(h.resets).toEqual([expect.objectContaining({ ok: false, reason: "spawn_failed", request_id: "rs_1" })]);
    // A later crash restarts the old session with Dn, not the attempted one.
    h.children[0]!.exit();
    expect(cell(h.configs[1])).toEqual(DN);
  });
});

describe("a reset record that is not an object", () => {
  it.each(["broken", null, [], 1])("is refused in the trial only: %o", (snapshot) => {
    const regular = harness();
    live(reset(snapshot))(regular);
    expect(cell(regular.configs.at(-1))).toEqual(
      { sandbox: "workspace-write", approval: "on-request", network_access: false });
    trial();
    const h = harness();
    spawn({ resume_session_id: OLD, resume_snapshot: DN })(h);
    reset(snapshot)(h);
    expect(h.children[0]!.kills).toBe(0);
    expect(h.configs).toHaveLength(1);
    expect(h.resets).toEqual([expect.objectContaining({ ok: false, reason: "spawn_failed", request_id: "rs_1" })]);
  });
});

describe("the trial without the recorded consent", () => {
  it.each([
    ["omitted axes", {}],
    ["named Dn", DN],
    ["a restore", { resume_session_id: OLD, resume_snapshot: DN }],
    ["a fresh restore", { apply_resume_snapshot: true }],
  ])("refuses %s before anything is filled in", (_name, extra) => {
    trial(false);
    const h = harness();
    h.sup.handleSpawn({ ...spawnMsg, ...extra });
    expect(h.configs).toHaveLength(0);
    expect(h.results).toEqual([expect.objectContaining({ ok: false, reason: "error" })]);
  });

  it("refuses a switch and a reset without stopping the old child", () => {
    trial();
    const h = harness();
    spawn({ resume_session_id: OLD, resume_snapshot: DN })(h);
    vi.stubEnv("KAOIRO_TRIAL_ANTIGRAVITY_DN", "");
    switchTo(DN)(h);
    reset(DN)(h);
    expect(h.children[0]!.kills).toBe(0);
    expect(h.configs).toHaveLength(1);
    expect(h.results.at(-1)).toMatchObject({ ok: false, reason: "error", request_id: "sw_1" });
    expect(h.resets).toEqual([expect.objectContaining({ ok: false, reason: "spawn_failed" })]);
  });

  it("accepts only the value the trial's start sets", () => {
    trial(false);
    for (const value of ["true", "yes", "antigravity-dn-consent-v1", " 1"]) {
      vi.stubEnv("KAOIRO_TRIAL_ANTIGRAVITY_DN", value);
      const h = harness();
      h.sup.handleSpawn(spawnMsg);
      expect(h.configs).toHaveLength(0);
    }
  });
});

describe("a regular runner", () => {
  it("keeps today's ceiling and passes other values through", () => {
    vi.stubEnv("KAOIRO_TRIAL_ANTIGRAVITY_DN", "1");
    const h = harness();
    h.sup.handleSpawn({ ...spawnMsg, sandbox: "read-only", approval: "untrusted" });
    expect(cell(h.configs[0])).toEqual({ sandbox: "read-only", approval: "untrusted" });
    expect(ceiling(h.configs[0])).toEqual({
      max_sandbox: "read-only", max_approval: "local", max_network_access: false,
    });
  });

  it("leaves Codex in the trial alone", () => {
    trial();
    const h = harness({ codexHomeProblem: () => null });
    h.sup.handleSpawn({ ...spawnMsg, engine: "codex" });
    expect(cell(h.configs[0])).toEqual({ sandbox: "danger-full-access", network_access: true });
  });
});

describe("the Antigravity launch axes of the register", () => {
  const axes = () => buildRegister(parseRunnerConfig({
    host_id: "lab-pc-1", server_url: "ws://localhost:4000/runner",
    cwd_allowlist: ["/home/user/proj"], capabilities: ["antigravity"],
  }), undefined).engines?.[0]?.launch_permission_axes;

  it("offers no axis in the trial, so the dialog omits them", () => {
    trial();
    expect(axes()).toEqual({ sandbox: false, approval: false });
  });

  it("offers both axes on a regular runner", () => {
    expect(axes()).toEqual({ sandbox: true, approval: true });
  });
});
