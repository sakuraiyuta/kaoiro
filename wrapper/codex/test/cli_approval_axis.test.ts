import "../../../scripts/test/fixtures/test-isolation.mjs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Envelope, WrapperConfig } from "@kaoiro/agent-common";
import { runCodexCli } from "../src/cli.js";
import { CODEX_APPROVAL_SWITCH_AXES, CODEX_TRIAL_SWITCH_AXES } from "../src/host.js";
import { cliAppFixture } from "./fixtures/cli_app_server.js";

// The approval-axis opt-in (ADR-0064): default off, per persona through the
// shared parser, app-server backend only.

const config: WrapperConfig = {
  agent_id: "self.agent",
  persona: { id: "p", name: "P", sprite_set: "p" },
  display_name: "P",
  server_url: "ws://localhost:4000/wrapper",
};

afterEach(() => { vi.unstubAllEnvs(); });

async function compose(backend: "app-server", env: Record<string, string>, extra: Partial<WrapperConfig> = {}) {
  vi.stubEnv("KAOIRO_CODEX_APPROVAL_AXIS", "");
  vi.stubEnv("KAOIRO_CODEX_APPROVAL_AXIS_PERSONAS", "");
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  let hostOptions!: Record<string, any>;
  const sent: Envelope[] = [];
  const link = { close: () => {}, currentSessionId: () => null, send: (e: Envelope) => { sent.push(e); } };
  const host = { state: "idle", statusExtSnapshot: () => ({}), send: vi.fn(async () => {}), run: async () => {}, setPendingPermission: vi.fn() };
  await runCodexCli({
    parseCliArgs: () => ({ configPath: "test" }),
    loadConfig: () => ({ ...config, ...extra }),
    createServerLink: (_url, _agentId, options) => {
      queueMicrotask(() => { (options.onPersonaPrompt as (prompt: string) => void)("system prompt"); });
      return link as never;
    },
    createHost: (_config, options) => { hostOptions = options as unknown as Record<string, any>; return host as never; },
    prepareStartup: async () => {},
  });
  return { hostOptions, sent, host };
}

describe("approval axis opt-in composition", () => {
  it("is off by default", async () => {
    for (const [backend, env] of [
      ["app-server", {}], ["app-server", { KAOIRO_CODEX_APPROVAL_AXIS_PERSONAS: "other" }],
    ] as const) {
      const { hostOptions } = await compose(backend, env);
      expect(hostOptions, `${backend} ${JSON.stringify(env)}`).not.toHaveProperty("appServerApprovals");
    }
  });

  it.each([
    ["config true", {}, { approval_axis: true }],
    ["the persona list", { KAOIRO_CODEX_APPROVAL_AXIS_PERSONAS: "other, p" }, {}],
    ["config true over the retired variable 0", { KAOIRO_CODEX_APPROVAL_AXIS: "0" }, { approval_axis: true }],
  ] as const)("wires the shared broker for %s, with no deadline unless configured", async (_label, env, extra) => {
    const { hostOptions, sent, host } = await compose("app-server", env, extra);
    expect(hostOptions.appServerApprovals).toMatchObject({ deadlineMs: null });
    const decision = hostOptions.appServerApprovals.decide("codex:command_execution", { command: "ls" }, new AbortController().signal, { deadlineMs: null });
    expect(sent.filter(e => e.type === "permission_request").map(e => (e.payload as { tool_name: string }).tool_name)).toEqual(["codex:command_execution"]);
    expect(host.setPendingPermission).toHaveBeenLastCalledWith(expect.objectContaining({ tool_name: "codex:command_execution" }));
    void decision;
  });

  it("does not read the retired global variable", async () => {
    for (const env of [{ KAOIRO_CODEX_APPROVAL_AXIS: "1" }, { KAOIRO_CODEX_APPROVAL_AXIS: "1", KAOIRO_CODEX_APPROVAL_AXIS_PERSONAS: "other" }]) {
      const { hostOptions } = await compose("app-server", env);
      expect(hostOptions, JSON.stringify(env)).not.toHaveProperty("appServerApprovals");
    }
  });

  it("uses permission_timeout_ms as the approval deadline when configured", async () => {
    const { hostOptions } = await compose("app-server", {}, { approval_axis: true, permission_timeout_ms: 90_000 });
    expect(hostOptions.appServerApprovals.deadlineMs).toBe(90_000);
  });
});

// Production defaults end to end: the CLI's broker, ServerLink, Host, Session
// and watchdog; only the app-server child, the Phoenix peer and time are
// simulated.
describe("approval axis through the default CLI composition", () => {
  async function approvalTurn(inactivityMs = 60_000) {
    const f = await cliAppFixture(true, "app-server", "legacy", {
      approvalAxis: true, inactivityMs,
    });
    const requested = { sandbox: "workspace-write", network_access: false, approval: "on-request" };
    f.wire.push("permission_sync", { version: "0", next: { revision: 1, requested },
      control: { revision: 1, requested, status: "pending", constraints: { approval: "never", enforcement: "os" } } });
    await f.inbound(1, "first");
    await vi.waitFor(() => expect(f.turns()).toHaveLength(1));
    expect(f.turns()[0]!.params).toMatchObject({ approvalPolicy: "on-request", approvalsReviewer: "user" });
    f.send({ id: 41, method: "item/commandExecution/requestApproval", params: {
      threadId: "thread", turnId: "turn-1", itemId: "exec-1", startedAtMs: 1, kind: "command", command: "touch x", cwd: "/w",
    } });
    await vi.waitFor(() => expect(f.envelopes("permission_request")).toHaveLength(1));
    const request = f.envelopes("permission_request")[0]!.payload as { request_id: string; tool_name: string };
    expect(request.tool_name).toBe("codex:command_execution");
    await vi.waitFor(() => expect((f.envelopes("state_change").at(-1)?.ext as Record<string, unknown> | undefined)?.pending_permission)
      .toMatchObject({ request_id: request.request_id }));
    return { f, request };
  }
  const lastExt = (f: Awaited<ReturnType<typeof cliAppFixture>>) =>
    f.envelopes("state_change").at(-1)?.ext as Record<string, unknown> | undefined;
  const replies = (f: Awaited<ReturnType<typeof cliAppFixture>>) => f.sent.filter(m => m.method === undefined && m.id === 41);

  it("advertises the axis and writes the operator's allow as accept", async () => {
    const { f, request } = await approvalTurn();
    try {
      const caps = lastExt(f)?.session_capabilities as Record<string, unknown>;
      expect(caps.permission_switch_axes).toEqual(CODEX_APPROVAL_SWITCH_AXES);
      f.wire.push("permission_decision", { request_id: request.request_id, allow: true });
      await vi.waitFor(() => expect(replies(f)).toEqual([{ id: 41, result: { decision: "accept" } }]));
      f.terminal();
      await vi.waitFor(() => expect(f.envelopes("result")).toHaveLength(1));
    } finally { await f.close(); }
  });

  it("writes an operator deny as decline", async () => {
    const { f, request } = await approvalTurn();
    try {
      f.wire.push("permission_decision", { request_id: request.request_id, allow: false, message: "not sent to codex" });
      await vi.waitFor(() => expect(replies(f)).toEqual([{ id: 41, result: { decision: "decline" } }]));
      f.terminal();
    } finally { await f.close(); }
  });

  it("keeps the general budget before a native approval's item starts", async () => {
    const { f, request } = await approvalTurn(600_000);
    try {
      f.clock.advance(300_001);
      expect(f.interrupts()).toHaveLength(0);
      expect(lastExt(f)?.pending_permission).toBeDefined();
      f.wire.push("permission_decision", {
        request_id: request.request_id, allow: false,
      });
      await vi.waitFor(() => expect(replies(f)).toHaveLength(1));
      await vi.waitFor(() => expect(f.clock.nextDelay).toBe(300_000));
      f.clock.advance(300_000);
      await vi.waitFor(() => expect(f.interrupts()).toHaveLength(1));
    } finally { await f.close(); }
  });

  it("an interrupt, and not the production watchdog, ends an unanswered request with no write and clears the dialog", async () => {
    const { f, request } = await approvalTurn();
    try {
      f.clock.advance(180_000);
      expect(f.interrupts()).toHaveLength(0);
      expect(lastExt(f)?.pending_permission).toBeDefined();
      void f.host.interrupt();
      await vi.waitFor(() => expect(f.interrupts()).toHaveLength(1));
      await vi.waitFor(() => expect(lastExt(f)?.pending_permission).toBeUndefined());
      f.wire.push("permission_decision", { request_id: request.request_id, allow: true });
      await f.drain();
      expect(replies(f)).toEqual([]);
      f.terminal("interrupted");
      await vi.waitFor(() => expect(f.envelopes("result")).toHaveLength(1));
      expect(replies(f)).toEqual([]);
    } finally { await f.close(); }
  });
});

// ADR-0064 D6: the variable is set by the trial's start stage alone. The launch
// file has no field for it.
describe("the standalone trial", () => {
  it("turns the axis on without the opt-in and says so in the start line", async () => {
    const written: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation(chunk => { written.push(String(chunk)); return true; });
    const startLine = async (env: Record<string, string>, extra: Partial<WrapperConfig> = {}) => {
      written.length = 0;
      const { hostOptions } = await compose("app-server", env, extra);
      return { hostOptions, approval: /approval=\S+/.exec(written.find(line => line.startsWith("[wrapper resolved]"))!)![0] };
    };
    try {
      const trial = await startLine({ KAOIRO_STANDALONE: "true" });
      expect(trial.hostOptions).toMatchObject({ standalone: true, appServerApprovals: { deadlineMs: null } });
      expect(trial.approval).toBe("approval=untrusted(initial,switchable)");

      const optedIn = await startLine({ KAOIRO_STANDALONE: "" }, { approval_axis: true });
      expect(optedIn.hostOptions).not.toHaveProperty("standalone");
      expect(optedIn.approval).toBe("approval=never(launch,switchable)");

      const regular = await startLine({ KAOIRO_STANDALONE: "1" });
      expect(regular.hostOptions).not.toHaveProperty("standalone");
      expect(regular.hostOptions).not.toHaveProperty("appServerApprovals");
      expect(regular.approval).toBe("approval=never(host-fixed)");
    } finally { vi.mocked(process.stderr.write).mockRestore(); }
  });

  const selection = (approval: string) => {
    const requested = { sandbox: "danger-full-access", network_access: true, approval };
    return { next: { revision: 3, requested },
      control: { revision: 3, requested, status: "pending", constraints: { approval: "never", enforcement: "os" } } };
  };
  it.each([
    ["no stored choice", { next: null, control: null }, 0, "untrusted"],
    ["a stored choice", selection("never"), 3, "never"],
  ] as const)("starts the first turn with the right approval: %s", async (_name, sync, revision, approval) => {
    vi.stubEnv("KAOIRO_STANDALONE", "true");
    const f = await cliAppFixture(true);
    const ext = () => f.envelopes("state_change").at(-1)?.ext as Record<string, any> | undefined;
    try {
      f.wire.push("permission_sync", { version: "0", ...sync });
      await vi.waitFor(() => expect(ext()?.permission_control).toMatchObject({ revision, requested: { approval } }));
      expect(ext()!.session_capabilities.permission_switch_axes).toEqual(CODEX_TRIAL_SWITCH_AXES);
      expect(Object.keys(CODEX_TRIAL_SWITCH_AXES)).toEqual(["approval"]);
      await f.inbound(1, "first");
      await vi.waitFor(() => expect(f.turns()).toHaveLength(1));
      expect(f.turns()[0]!.params).toMatchObject({ approvalPolicy: approval });
      expect(f.sent.find(m => m.method === "thread/start")!.params).toMatchObject({ approvalPolicy: "never" });
      f.terminal();
    } finally { await f.close(); }
  });
});
