import "../../scripts/test/fixtures/test-isolation.mjs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WrapperConfig } from "@kaoiro/protocol";
import { buildRegister, parseRunnerConfig } from "../src/config.js";
import { Supervisor, type SupervisorOptions } from "../src/supervisor.js";

// ADR-0064 D6: in the standalone trial the launch file always carries the same
// Codex sandbox and network value, whatever a record or its fallback says.

const AGENT = "lab-pc-1.abc";
const OLD = "11111111-2222-3333-4444-555555555555";
const NEW = "22222222-3333-4444-5555-666666666666";
const NARROW = { sandbox: "read-only", network_access: false } as const;
const spawnMsg = {
  version: "0" as const,
  agent_id: AGENT,
  persona: { id: "p", name: "P", sprite_set: "p" },
  display_name: "P",
  cwd: "/home/user/proj",
  engine: "codex" as const,
};

afterEach(() => { vi.unstubAllEnvs(); });

function harness() {
  const configs: WrapperConfig[] = [];
  const exits: Array<() => void> = [];
  const options: SupervisorOptions = {
    hostId: "lab-pc-1",
    cwdAllowlist: ["/home/user/proj"],
    wrapperServerUrl: "ws://localhost:4000/wrapper",
    launch: (_agentId, config) => {
      configs.push(config);
      const listeners: Array<() => void> = [];
      exits.push(() => { for (const listener of listeners) listener(); });
      return { on: (_event, listener) => { listeners.push(listener); }, kill: () => true };
    },
    sendResult: () => {},
    sendSessions: () => {},
    sendResetResult: () => {},
    sendStopAgent: () => {},
    listSessions: () => [],
    sessionExists: () => true,
    codexHomeProblem: () => null,
  };
  const sup = new Supervisor(options);
  return { sup, configs, exitLast: () => exits.at(-1)!() };
}
type Harness = ReturnType<typeof harness>;

const spawn = (extra: object) => (h: Harness) => h.sup.handleSpawn({ ...spawnMsg, ...extra });
const relaunch = (act: (h: Harness) => void) => (h: Harness) => {
  spawn({ resume_session_id: OLD, resume_snapshot: NARROW })(h);
  act(h);
  h.exitLast();
};

// The last column is today's value, which a regular runner keeps.
const PATHS: Array<[string, (h: Harness) => void, object]> = [
  ["a new agent", spawn({}), {}],
  ["a new agent with values in the request", spawn(NARROW), NARROW],
  ["a restore whose record has no value", spawn({ resume_session_id: OLD, resume_snapshot: {} }),
    { sandbox: "workspace-write", network_access: false }],
  ["a restore whose record has other values", spawn({ resume_session_id: OLD, resume_snapshot: NARROW }), NARROW],
  ["a restore without a session", spawn({ apply_resume_snapshot: true, resume_snapshot: NARROW }), NARROW],
  ["a session switch", relaunch(h => h.sup.handleSwitchSession({
    agent_id: AGENT, resume_session_id: NEW, resume_snapshot: NARROW,
  })), NARROW],
  ["a session reset", relaunch(h => h.sup.handleResetSession({
    agent_id: AGENT, mode: "new", request_id: "rs_1", previous_session_id: OLD, resume_snapshot: {},
  })), { sandbox: "workspace-write", network_access: false }],
  ["a restart after a crash", relaunch(() => {}), NARROW],
];

const axes = (config: WrapperConfig | undefined) => {
  const { sandbox, network_access } = config ?? {};
  return JSON.parse(JSON.stringify({ sandbox, network_access })) as object;
};

describe("the launch file of a Codex agent", () => {
  it.each(PATHS)("%s", (_name, run, today) => {
    const regular = harness();
    run(regular);
    expect(axes(regular.configs.at(-1))).toEqual(today);

    vi.stubEnv("KAOIRO_STANDALONE", "true");
    const trial = harness();
    run(trial);
    expect(trial.configs).toHaveLength(regular.configs.length);
    expect(axes(trial.configs.at(-1))).toEqual({ sandbox: "danger-full-access", network_access: true });
  });

  it("leaves the other engines alone", () => {
    vi.stubEnv("KAOIRO_STANDALONE", "true");
    const h = harness();
    h.sup.handleSpawn({ ...spawnMsg, engine: "claude-code", permission_mode: "plan" });
    expect(h.configs[0]).toMatchObject({ permission_mode: "plan" });
    expect(axes(h.configs[0])).toEqual({});
  });
});

describe("the launch axes of the register", () => {
  const codexAxes = (extra: object = {}) => {
    const config = parseRunnerConfig({
      host_id: "lab-pc-1", server_url: "ws://localhost:4000/runner",
      cwd_allowlist: ["/home/user/proj"], capabilities: ["codex"], ...extra,
    });
    return buildRegister(config, undefined).engines?.[0]?.launch_permission_axes;
  };

  it("offers no Codex sandbox in the trial", () => {
    vi.stubEnv("KAOIRO_STANDALONE", "true");
    expect(codexAxes()).toEqual({ sandbox: false, approval: false });
  });

  it("cannot be changed from the runner's configuration file", () => {
    const today = { sandbox: true, approval: false };
    expect(codexAxes()).toEqual(today);
    expect(codexAxes({
      standalone: true, KAOIRO_STANDALONE: "true", codex: { standalone: true },
    })).toEqual(today);
  });
});
