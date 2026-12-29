import "../../../scripts/test/fixtures/test-isolation.mjs";
import { RecoveryReporter, readRecoveryCheckpoint } from "@kaoiro/wrapper-core";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PermissionSyncTimeoutError } from "@kaoiro/wrapper-core";
import { afterEach, expect, it, vi } from "vitest";
import { SessionResetCoordinator, type WrapperConfig } from "@kaoiro/agent-common";
import { appServerHostFixture } from "./fixtures/host_app_server.js";
import * as turnDiagnostics from "../src/turn_diagnostics.js";
import { AppServerSession } from "../src/app_server_session.js";
import { AppServerSettingsError } from "../src/app_server_settings.js";
import * as appRuntime from "../src/app_server_host_runtime.js";

const config: WrapperConfig = { agent_id: "host-app", persona: { id: "p", name: "P", sprite_set: "p" }, display_name: "P",
  server_url: "ws://unused", model: "gpt-5.6-sol", effort: "high", codex_auth_mode: "chatgpt", codex_chatgpt_plan: "plus" };
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0)) await fn();vi.restoreAllMocks(); });
function deferred() { let resolve!: () => void;const promise = new Promise<void>(r => { resolve = r; });return { promise, resolve }; }
function holdStartup() {
  const entered = deferred(), release = deferred();
  const prune = turnDiagnostics.pruneCodexTurnTraceCaptureDirs;
  vi.spyOn(turnDiagnostics, "pruneCodexTurnTraceCaptureDirs").mockImplementation(async (...args) => {
    entered.resolve();await release.promise;return prune(...args);
  });
  cleanup.push(async () => release.resolve());
  return { entered: entered.promise, release: release.resolve };
}
function fixture(...args: Parameters<typeof appServerHostFixture>) {
  const f = appServerHostFixture(...args);
  cleanup.push(f.close);
  return f;
}

it("keeps queue order, maximum active one, and every queued input successful", async () => {
  const f = fixture();f.autocomplete = true;
  for (const text of ["A", "B", "C"]) await f.host.send(text, undefined, [text], text);
  await f.until(1);expect(f.starts.mock.calls.map(([x]) => x.turnToken)).toEqual(["A"]);
  f.terminal();await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(3));
  expect.soft(f.turns().map(r => (r.params as { input: { text: string }[] }).input[0]?.text), "dispatch order").toEqual(["A", "B", "C"]);
  expect.soft(f.maxActive, "maximum active").toBe(1);
  expect.soft(f.ends.mock.calls.map(([x]) => [x.turnToken, x.terminal, x.error]), "all queued inputs succeed").toEqual(["A", "B", "C"].map(t => [t, "turn.completed", undefined]));
  expect(f.logs.filter(e => e.type === "result")).toHaveLength(3);expect(f.boundaries).toHaveBeenCalledTimes(3);
  expect(f.createSession).toHaveBeenCalledTimes(1);
});

it("skips an obsolete host-queued input before turn/start and preserves pending settings", async () => {
  let skip = false;
  const f = fixture({ prepareInput: token => token === "stale" && skip ? null : undefined });
  await f.host.send("active", undefined, [], "active");
  await f.until(1);
  await f.host.setModel("gpt-6-astra");
  await f.host.setEffort("low");
  await f.host.send("obsolete", undefined, ["closed"], "stale");
  skip = true;
  f.terminal();
  await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(2));
  expect(f.turns()).toHaveLength(1);
  expect(f.starts).toHaveBeenCalledTimes(1);
  expect(f.ends).toHaveBeenCalledTimes(1);
  expect(f.logs.filter(e => e.type === "result")).toHaveLength(1);
  expect(f.states.at(-1)?.state).toBe("waiting_input");
  expect(f.host.activeInterAgentTurnToken()).toBeNull();
  expect(f.createSession).toHaveBeenCalledTimes(1);

  await f.host.send("next", undefined, [], "next");
  await f.until(2);
  expect(f.turns()[1]?.params).toMatchObject({ model: "gpt-6-astra", effort: "low" });
  f.terminal();
});

it("replaces host-queued app-server text and conversation IDs at the final boundary", async () => {
  const f = fixture({ prepareInput: token => token === "queued"
    ? { text: "prepared text", conversationIds: ["survivor"] } : undefined });
  await f.host.send("active", undefined, [], "active");
  await f.until(1);
  await f.host.send("stale text", undefined, ["removed", "survivor"], "queued");
  f.terminal();
  await f.until(2);
  expect((f.turns()[1]?.params as { input: Array<{ text: string }> }).input[0]?.text).toBe("prepared text");
  expect(f.starts.mock.calls[1]?.[0]).toMatchObject({ turnToken: "queued", conversationIds: ["survivor"] });
  f.terminal();
  await vi.waitFor(() => expect(f.ends.mock.calls[1]?.[0]).toMatchObject({ conversationIds: ["survivor"] }));
});

it("does not emit an extra ready state when skipped input has a queued successor", async () => {
  const f = fixture({ prepareInput: token => token === "stale" ? null : undefined });
  await f.host.send("active", undefined, [], "active");
  await f.until(1);
  await f.host.send("obsolete", undefined, ["closed"], "stale");
  await f.host.send("next", undefined, ["open"], "next");
  const readyBefore = f.states.filter(e => e.state === "waiting_input").length;
  f.terminal();
  await f.until(2);
  expect(f.starts.mock.calls.map(([info]) => info.turnToken)).toEqual(["active", "next"]);
  expect(f.ends).toHaveBeenCalledTimes(1);
  expect(f.states.filter(e => e.state === "waiting_input")).toHaveLength(readyBefore + 1);
  expect(f.host.activeInterAgentTurnToken()).toBe("next");
  f.terminal();
});

it("does not emit ready when app-server input preparation closes the host", async () => {
  let f!: ReturnType<typeof fixture>;
  let readyAtClose = -1;
  f = fixture({ prepareInput: token => {
    if (token !== "stale") return undefined;
    readyAtClose = f.states.filter(e => e.state === "waiting_input").length;
    f.host.close();
    return null;
  } });
  await f.host.send("active", undefined, [], "active");
  await f.until(1);
  await f.host.send("obsolete", undefined, ["closed"], "stale");
  f.terminal();
  await f.running;
  expect(f.turns()).toHaveLength(1);
  expect(readyAtClose).toBeGreaterThanOrEqual(0);
  expect(f.states.filter(e => e.state === "waiting_input")).toHaveLength(readyAtClose);
  expect(f.host.activeInterAgentTurnToken()).toBeNull();
});

it("waits for permission sync before child creation and dispatch", async () => {
  const gate = deferred(), wait = vi.fn(() => gate.promise), f = fixture({ waitForPermissionSync: wait });
  await f.host.send("A");
  await vi.waitFor(() => expect(wait.mock.calls.length > 0 || f.turns().length > 0).toBe(true));
  expect.soft(f.createSession).not.toHaveBeenCalled();expect.soft(f.starts).not.toHaveBeenCalled();expect.soft(f.turns()).toHaveLength(0);
  gate.resolve();await f.until(1);f.terminal();
});

it("cancels a blocked gate with the admission type and reuses the session after reapplication", async () => {
  const f = fixture({ permissionSyncSupported: true, permissionGateTimeoutMs: 10 });
  await f.host.send("first");await f.until(1);f.terminal();await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(1));
  await f.host.send("blocked");await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(2));
  expect(f.ends.mock.calls[1]?.[0]).toMatchObject({ error: { reason: "permission_gate_blocked" }, cancellation: { started: false } });
  expect(f.createSession).toHaveBeenCalledTimes(1);expect(f.turns()).toHaveLength(1);
  await f.host.setPermission({ revision: 1, requested: { sandbox: "workspace-write", network_access: false } });
  await f.host.send("retry");await f.until(2);f.terminal();
});

it("reprepares model and effort while settings resolution is pending without duplicate starts", async () => {
  const { effort: _effort, ...withoutEffort } = config;
  const f = fixture({}, withoutEffort), gate = deferred();f.holdConfig = gate.promise;
  await f.host.setModel("gpt-6-astra");await f.host.send("A");
  await vi.waitFor(() => expect(f.sent.some(r => r.method === "config/read")).toBe(true));
  await f.host.setModel("gpt-5.6-sol");await f.host.setEffort("low");gate.resolve();await f.until(1);
  expect(f.turns()[0]?.params).toMatchObject({ model: "gpt-5.6-sol", effort: "low" });
  expect(f.starts).toHaveBeenCalledTimes(1);f.terminal();
});

it("projects logs and one result, and reports only progress for valid plans", async () => {
  const progress = vi.fn();
  const f = fixture({ onTurnProgress: progress });
  await f.host.send("A");
  await f.until(1);
  await vi.waitFor(() => expect(progress).toHaveBeenCalledTimes(1));
  const stateCount = f.states.length;
  const logCount = f.logs.length;
  const notification = (plan: unknown, identity = {}) => f.send({
    method: "turn/plan/updated",
    params: { threadId: "thread", turnId: "turn-1", plan, ...identity },
  });
  const plan = [{ step: "private plan text", status: "inProgress" }];
  notification(plan, { threadId: "other-thread" });
  notification(plan, { turnId: "other-turn" });
  notification([{ step: 1, status: "completed" }]);
  notification([{ step: "invalid status", status: "future" }]);
  notification(plan);
  notification(plan);
  notification([]);

  await vi.waitFor(() => expect(progress).toHaveBeenCalledTimes(4));
  expect(f.states).toHaveLength(stateCount);
  expect(f.logs).toHaveLength(logCount);

  for (const text of ["FIRST", "DONE"]) {
    f.send({ method: "item/completed", params: { threadId: "thread", turnId: "turn-1",
      item: { id: text, type: "agentMessage", text, phase: "final_answer" } } });
  }
  f.terminal();
  await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(1));
  expect(f.logs.filter(e => e.type === "log").map(e => e.payload.text)).toEqual(["FIRST", "DONE"]);
  expect(f.logs.filter(e => e.type === "result")).toHaveLength(1);
});

it("keeps queued text after token-fenced interrupt and omits the reset-authorizing terminal", async () => {
  const f = fixture({ effortSource: "launch" });
  await f.host.send("A", undefined, [], "A");
  await f.host.send("B", undefined, [], "B");
  await f.until(1);
  expect(f.host.requestInterruptForTurn("wrong")).toBe(false);
  expect(f.host.requestInterruptForTurn("A")).toBe(true);
  await f.until(2);expect(f.ends.mock.calls[0]?.[0]).toMatchObject({ error: { reason: "watchdog_interrupted" }, abandoned: "watchdog_interrupt" });
  expect(f.ends.mock.calls[0]?.[0]).not.toHaveProperty("terminal");
  expect(f.logs.find(e => e.type === "result")?.payload).toMatchObject({
    is_error: true, error_subtype: "watchdog_interrupted",
  });
  expect(f.turns()[1]?.params).toMatchObject({ effort: "high" });
  expect(f.host.statusSnapshot())
    .toMatchObject({ effort: "high", effort_source: "launch" });
  expect(f.host.requestInterruptForTurn("A")).toBe(false);f.terminal();
});

it.each(["operator", "watchdog"] as const)(
  "preserves the first interruption cause when %s interrupts first",
  async first => {
    const f = fixture();
    f.interrupted = false;
    await f.host.send("A", undefined, [], "A");
    await f.until(1);
    if (first === "operator") await f.host.interrupt();
    else expect(f.host.requestInterruptForTurn("A")).toBe(true);
    if (first === "operator") f.host.requestInterruptForTurn("A");
    else await f.host.interrupt();
    f.terminal("interrupted");
    await vi.waitFor(() => expect(f.ends).toHaveBeenCalledTimes(1));
    const reason = first === "watchdog" ? "watchdog_interrupted" : "interrupted";
    expect(f.ends.mock.calls[0]?.[0]).toMatchObject({ error: { reason } });
    expect(f.logs.find(e => e.type === "result")?.payload.error_subtype)
      .toBe(reason);
  },
);

it("does not carry an earlier watchdog cause into a pre-dispatch failure", async () => {
  const f = fixture({ prepareInput: token => {
    if (token === "B") throw new Error("pre-dispatch failure");
    return undefined;
  } });
  await f.host.send("A", undefined, [], "A");
  await f.until(1);
  expect(f.host.requestInterruptForTurn("A")).toBe(true);
  await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(1));
  await f.host.send("B", undefined, [], "B");
  await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(2));
  expect(f.ends.mock.calls[1]?.[0]).not.toHaveProperty("abandoned");
});

it("keeps an unattributed SDK interruption generic", async () => {
  const f = fixture();
  await f.host.send("A", undefined, [], "A");
  await f.until(1);
  f.terminal("interrupted");
  await vi.waitFor(() => expect(f.ends).toHaveBeenCalledTimes(1));
  expect(f.ends.mock.calls[0]?.[0]).toMatchObject({
    error: { reason: "interrupted" },
  });
  expect(f.logs.find(e => e.type === "result")?.payload.error_subtype)
    .toBe("interrupted");
});

it.each([
  { label: "fresh terminal failure", resume: false, prepare: false },
  { label: "fresh preparation failure", resume: false, prepare: true },
  { label: "resumed terminal failure", resume: true, prepare: false },
])("keeps launch settings after a $label even if thread effort is null",
  async ({ resume, prepare }) => {
    const launchSettings = {
      model: config.model!,
      model_source: "launch",
      effort: "high",
      effort_source: "launch",
    } as const;
    const f = fixture({
      modelSource: launchSettings.model_source,
      effortSource: launchSettings.effort_source,
      ...(resume ? {
        resumeSessionId: "thread",
        resumeSnapshot: launchSettings,
      } : {}),
    }, config, false, { threadEffort: null });
    if (prepare) {
      vi.spyOn(AppServerSession.prototype, "startProjectedTurn")
        .mockRejectedValueOnce(new AppServerSettingsError("invalid_settings"));
    }

    await f.host.send("first");
    if (!prepare) {
      await f.until(1);
      f.terminal("failed");
    }
    await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(1));
    expect(f.host.statusSnapshot()).toMatchObject(launchSettings);
    expect(f.states.some((state) => state.ext?.switch_error)).toBe(false);
    expect(f.ends.mock.calls[0]?.[0].error).toBeDefined();
    expect(f.sent.find((call) => call.method ===
      (resume ? "thread/resume" : "thread/start"))?.params)
      .toMatchObject({ model: launchSettings.model });

    await f.host.send("second");
    await f.until(prepare ? 1 : 2);
    expect(f.turns().at(-1)?.params).toMatchObject({ effort: "high" });
    if (!prepare) {
      expect(f.turns().at(-1)?.params)
        .toMatchObject({ model: launchSettings.model });
    }
    f.terminal();
    await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(2));
    expect(f.host.statusSnapshot()).toMatchObject(launchSettings);
    expect(f.host.statusExtSnapshot().effective).toMatchObject(launchSettings);
  },
);

it.each([false, true])(
  "retries the reset of an incompatible saved effort (before dispatch: %s)",
  async (prepare) => {
    const f = fixture({
      modelSource: "launch",
      effortSource: "launch",
      resumeSessionId: "thread",
      resumeSnapshot: { effort: "xlow", effort_source: "launch" },
    }, { ...config, effort: "xlow" });
    if (prepare) {
      vi.spyOn(AppServerSession.prototype, "startProjectedTurn")
        .mockRejectedValueOnce(new AppServerSettingsError("invalid_settings"));
    }

    await f.host.send("first");
    if (!prepare) {
      await f.until(1);
      expect(f.turns()[0]?.params).toMatchObject({ effort: "low" });
      f.terminal("failed");
    }
    await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(1));
    await f.host.send("second");
    await f.until(prepare ? 1 : 2);
    expect(f.turns().at(-1)?.params).toMatchObject({ effort: "low" });
    f.terminal();
    await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(2));
    expect(f.host.statusSnapshot())
      .toMatchObject({ effort: "low", effort_source: "default" });
  },
);

it.each([
  { label: "same model", model: "gpt-5.6-sol", prepare: false, retry: "low" },
  { label: "changed model", model: "gpt-6-luna", prepare: false, retry: "high" },
  { label: "preparation failure", model: "gpt-5.6-sol", prepare: true, retry: "low" },
])("uses the resumed thread model to retry startup effort: $label",
  async ({ model, prepare, retry }) => {
    const { model: _model, ...launch } = config;
    const f = fixture({
      effortSource: "launch",
      resumeSessionId: "thread",
      resumeSnapshot: {
        model: "gpt-5.6-sol",
        model_source: "default",
        effort: "high",
        effort_source: "launch",
      },
    }, {
      ...launch,
      codex_engine_catalog: [
        {
          value: "gpt-5.6-sol", display_name: "Sol",
          effort_levels: ["low", "medium"], default_effort: "low",
        },
        {
          value: "gpt-6-luna", display_name: "Luna",
          effort_levels: ["medium", "high"], default_effort: "medium",
        },
      ],
    }, false, { threadModel: model, threadEffort: null });

    if (prepare) {
      const start = vi.spyOn(AppServerSession.prototype, "startProjectedTurn")
        .mockRejectedValueOnce(new AppServerSettingsError("invalid_settings"));
      await f.host.send("first");
      await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(1));
      expect(start.mock.calls[0]?.[0].settings)
        .toMatchObject({ model, resetEffort: true });
      expect(f.turns()).toHaveLength(0);
    } else {
      await f.host.send("first");
      await f.until(1);
      expect(f.turns()[0]?.params).toMatchObject({ effort: "low" });
      f.terminal("failed");
      await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(1));
    }

    for (let index = 2; index <= 3; index += 1) {
      await f.host.send("retry");
      await f.until(prepare ? index - 1 : index);
      expect(f.turns().at(-1)?.params).toMatchObject({ effort: retry });
      f.terminal(index === 2 ? "failed" : "completed");
      await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(index));
    }
    expect(f.host.statusSnapshot()).toMatchObject({
      model, effort: retry, effort_source: retry === "low" ? "default" : "launch",
    });
  },
);

it("uses the default after a fresh startup effort fails and is not in the catalog", async () => {
  const f = fixture({ effortSource: "launch" }, { ...config, effort: "xlow" });
  await f.host.send("first");
  await f.until(1);
  expect(f.turns()[0]?.params).toMatchObject({ effort: "xlow" });
  f.terminal("failed");
  await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(1));
  expect(f.states.some((state) => state.ext?.effort_reset)).toBe(true);

  await f.host.send("second");
  await f.until(2);
  expect(f.turns()[1]?.params).toMatchObject({ effort: "low" });
  f.terminal();
  await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(2));
  expect(f.host.statusSnapshot())
    .toMatchObject({ effort: "low", effort_source: "default" });
});

it("keeps a catalog-supported startup effort through failures until switched", async () => {
  const f = fixture({ effortSource: "launch" });
  await f.host.setEffort("low");
  for (const [index, effort] of ["low", "high", "high"].entries()) {
    await f.host.send("try");
    await f.until(index + 1);
    expect(f.turns()[index]?.params).toMatchObject({ effort });
    f.terminal("failed");
    await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(index + 1));
    expect(f.host.statusSnapshot())
      .toMatchObject({ effort: "high", effort_source: "launch" });
  }
  expect(f.states.flatMap((state) => state.ext?.switch_error ?? []))
    .toEqual([{ kind: "effort", requested: "low", reason: "turn_failed" }]);

  await f.host.setEffort("medium");
  await f.host.send("switched");
  await f.until(4);
  expect(f.turns()[3]?.params).toMatchObject({ effort: "medium" });
  f.terminal();
  await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(4));
  expect(f.host.statusSnapshot())
    .toMatchObject({ effort: "medium", effort_source: "config" });
});

it.each(["completed", "failed"])(
  "does not relabel a %s terminal after a watchdog request",
  async status => {
    const f = fixture();
    f.interrupted = false;
    await f.host.send("A", undefined, [], "A");
    await f.until(1);
    expect(f.host.requestInterruptForTurn("A")).toBe(true);
    f.terminal(status);
    await vi.waitFor(() => expect(f.ends).toHaveBeenCalledTimes(1));
    expect(f.logs.find(e => e.type === "result")?.payload.error_subtype)
      .not.toBe("watchdog_interrupted");
  },
);

it("does not abandon a completed boundary from its onTurnBoundary callback", async () => {
  let f: ReturnType<typeof fixture>;let accepted: boolean | undefined;
  f = fixture({ onTurnBoundary: ({ turnToken }) => { accepted = f.host.requestInterruptForTurn(turnToken); } });
  await f.host.setModel("gpt-6-astra");await f.host.send("A", undefined, [], "A");await f.until(1);f.terminal();
  await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(1));expect(accepted).toBe(false);
  expect(f.ends.mock.calls[0]?.[0]).not.toHaveProperty("abandoned");
  expect(f.host.statusSnapshot().model).toBe("gpt-6-astra");
});

it.each(["idle", "active"])("closes admission once on %s disconnection without inventing an idle result", async phase => {
  const f = fixture();await f.host.send("A", undefined, [], "A");await f.until(1);
  if (phase === "idle") { f.terminal();await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(1)); }
  f.exit();f.exit();await f.running;
  await f.host.send("next");expect(f.createSession).toHaveBeenCalledTimes(1);expect(f.turns()).toHaveLength(1);
  expect(f.logs.filter(e => e.type === "result")).toHaveLength(1);expect(f.ends).toHaveBeenCalledTimes(1);expect(f.finals).toHaveBeenCalledTimes(1);
  expect(f.states.at(-1)?.state).toBe("error");
});

it("does not treat intentional idle close as a disconnect error", async () => {
  const f = fixture();await f.host.send("A");await f.until(1);f.terminal();await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(1));
  f.host.close();await f.running;expect(f.states.at(-1)?.state).not.toBe("error");expect(f.logs.filter(e => e.type === "result")).toHaveLength(1);
});

it("settles and finalizes once even if the result sink throws", async () => {
  const result = vi.fn(() => { throw new Error("sink failure"); });
  const f = fixture({ onLog: e => { if (e.type === "result") result(); } });
  await f.host.send("A");await f.until(1);f.terminal();await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(1));
  expect(result).toHaveBeenCalledTimes(1);
  expect(f.ends).toHaveBeenCalledTimes(1);expect(f.boundaries).toHaveBeenCalledTimes(1);
  expect(f.states.at(-1)?.state).toBe("waiting_input");
  expect(f.host.statusSnapshot().state).toBe("waiting_input");
});


it("does not dispatch a reserved session reset after an externally interrupted terminal", async () => {
  const request = vi.fn(async () => ({ requestId: "reset" })), notify = vi.fn(async () => {});
  const coordinator = new SessionResetCoordinator({ request, notify, log: () => {} });
  const f = fixture({ onTurnEnd: ({ turnToken, terminal, abandoned }) => {
    coordinator.onTurnEnd({ turnToken, authoritative: terminal !== undefined && abandoned === undefined });
  } });
  await f.host.send("A", undefined, [], "A");await f.until(1);coordinator.reserve("new", "fixture", "A");
  f.terminal("interrupted");await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(1));
  expect(request).not.toHaveBeenCalled();expect(coordinator.pending).toBe(false);expect(notify).toHaveBeenCalledTimes(1);
});

it("preserves queued text when operator interrupt precedes preparation", async () => {
  const startup = holdStartup(), gate = deferred(), wait = vi.fn(() => gate.promise);
  const f = fixture({ waitForPermissionSync: wait });
  await f.host.send("A", undefined, [], "A");await f.host.send("B", undefined, [], "B");
  await startup.entered;expect(wait).not.toHaveBeenCalled();await f.host.interrupt();
  expect(f.finals).not.toHaveBeenCalled();expect(f.starts).not.toHaveBeenCalled();
  startup.release();await vi.waitFor(() => expect(wait).toHaveBeenCalled());
  gate.resolve();await f.until(1);expect(f.starts.mock.calls[0]?.[0].turnToken).toBe("A");
  f.terminal();await f.until(2);expect(f.starts.mock.calls[1]?.[0].turnToken).toBe("B");
  f.terminal();await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(2));
  expect(f.ends.mock.calls.map(([end]) => end.terminal)).toEqual(["turn.completed", "turn.completed"]);
});

it("cancels unsent preparation on operator interrupt and preserves the next text input", async () => {
  const startup = holdStartup(), gate = deferred(), wait = vi.fn(() => gate.promise);
  const f = fixture({ waitForPermissionSync: wait });
  await f.host.send("A", undefined, [], "A");await f.host.send("B", undefined, [], "B");
  await startup.entered;expect(wait).not.toHaveBeenCalled();startup.release();
  await vi.waitFor(() => expect(wait).toHaveBeenCalled());await f.host.interrupt();
  await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(1));
  expect(f.starts).not.toHaveBeenCalled();gate.resolve();await f.until(1);
  expect(f.starts.mock.calls[0]?.[0].turnToken).toBe("B");f.terminal();
});


it.each(["completed", "failed"])(
  "keeps a same-value switch queued after startup dispatch (%s)",
  async status => {
    const f = fixture({ effortSource: "launch" });
    await f.host.send("first");
    await f.until(1);
    expect(f.turns()[0]?.params).toMatchObject({ effort: "high" });
    await f.host.setEffort("high");
    f.terminal(status);
    await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(1));
    const ext = f.host.statusExtSnapshot();
    expect(ext.pending_effort).toBe("high");
    expect(ext).toMatchObject({ effort: "high", effort_source: "launch" });
    expect(f.states.some(e => e.ext?.switch_error)).toBe(false);

    await f.host.send("second");
    await f.until(2);
    expect(f.turns()[1]?.params).toMatchObject({ effort: "high" });
    f.terminal();
    await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(2));
    expect(f.host.statusExtSnapshot()).not.toHaveProperty("pending_effort");
    expect(f.host.statusSnapshot()).toMatchObject({
      effort: "high", effort_source: "config",
    });
  },
);

it("drops an explicit effort switch whose turn failed", async () => {
  const f = fixture({ effortSource: "launch" });
  await f.host.send("first");
  await f.until(1);
  f.terminal();
  await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(1));

  await f.host.setEffort("low");
  await f.host.send("second");
  await f.until(2);
  expect(f.turns()[1]?.params).toMatchObject({ effort: "low" });
  f.terminal("failed");
  await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(2));
  expect(f.host.statusExtSnapshot()).not.toHaveProperty("pending_effort");
  expect(f.host.statusSnapshot()).toMatchObject({
    effort: "high", effort_source: "launch",
  });

  await f.host.send("third");
  await f.until(3);
  expect(f.turns()[2]?.params).toMatchObject({ effort: "high" });
});

it("credits a same-value switch before dispatch to config", async () => {
  const f = fixture({ effortSource: "launch" });
  await f.host.setEffort("high");
  await f.host.send("first");
  await f.until(1);
  f.terminal();
  await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(1));
  expect(f.host.statusExtSnapshot()).not.toHaveProperty("pending_effort");
  expect(f.host.statusSnapshot().effort_source).toBe("config");
});

it("keeps a switch queued during rejected startup preparation", async () => {
  const f = fixture({ effortSource: "launch" });
  const gate = deferred();
  const start = vi.spyOn(AppServerSession.prototype, "startProjectedTurn")
    .mockImplementationOnce(async () => {
      await gate.promise;
      throw new AppServerSettingsError("invalid_settings");
    });
  await f.host.send("first");
  try {
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    expect(start.mock.calls[0]?.[0].settings?.effort).toBe("high");
    await f.host.setEffort("high");
  } finally {
    gate.resolve();
  }
  await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(1));
  expect(f.host.statusExtSnapshot().pending_effort).toBe("high");
  expect(f.states.some(e => e.ext?.switch_error)).toBe(false);
});

it("resets an incompatible restored effort to the default source", async () => {
  const f = fixture({
    effortSource: "launch",
    resumeSnapshot: { effort: "unsupported", effort_source: "launch" },
  }, { ...config, effort: "unsupported" });
  await f.host.send("first");
  await f.until(1);
  expect(f.turns()[0]?.params).toMatchObject({ effort: "low" });
  f.terminal();
  await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(1));
  expect(f.host.statusSnapshot()).toMatchObject({
    effort: "low", effort_source: "default",
  });
});

it("does not pin display-only default model and effort hints", async () => {
  const { model: _model, effort: _effort, ...withoutSelections } = config;
  const f = fixture({ resumeSnapshot: { model: "gpt-6-astra", model_source: "default", effort: "high", effort_source: "default" } }, withoutSelections);
  await f.host.send("A");await f.until(1);
  expect(f.sent.find(r => r.method === "thread/start")?.params).not.toHaveProperty("model");
  expect(f.turns()[0]?.params).not.toHaveProperty("model");expect(f.turns()[0]?.params).not.toHaveProperty("effort");f.terminal();
});

it("keeps runtime settings authoritative when an interrupted turn later completes", async () => {
  const f = fixture();f.interrupted = false;
  await f.host.send("initial", undefined, [], "initial");await f.until(1);f.terminal();
  await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(1));
  await f.host.setModel("gpt-6-astra");await f.host.send("changed", undefined, [], "changed");await f.until(2);
  expect(f.host.requestInterruptForTurn("changed")).toBe(true);f.terminal();
  await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(2));
  expect(f.host.statusSnapshot().model).toBe("gpt-5.6-sol");
  expect(f.states.flatMap(e => e.ext?.switch_error ? [e.ext.switch_error] : [])).toContainEqual(
    { kind: "model", requested: "gpt-6-astra", reason: "turn_failed", rolled_back_to: "gpt-5.6-sol" });
  await f.host.send("next");await f.until(3);
  expect(f.turns()[2]?.params).toMatchObject({ model: "gpt-5.6-sol", effort: "high" });f.terminal();
});

it("retires queued inputs once after an active disconnect without dispatching them", async () => {
  const f = fixture();
  for (const text of ["A", "B", "C"]) await f.host.send(text, undefined, [], text);
  await f.until(1);f.exit();await f.running;
  expect(f.starts.mock.calls.map(([x]) => x.turnToken)).toEqual(["A"]);
  expect(f.ends.mock.calls.map(([x]) => x.turnToken).sort()).toEqual(["A", "B", "C"]);
  expect(f.finals.mock.calls.map(([x]) => x.turnToken).sort()).toEqual(["A", "B", "C"]);
  expect(f.logs.filter(e => e.type === "result")).toHaveLength(1);
});

it("keeps watchdog fail-stop closed without a late active result or settlement", async () => {
  const f = fixture();await f.host.send("A", undefined, [], "A");await f.host.send("B", undefined, [], "B");await f.until(1);
  expect(f.host.failStopTurnForWatchdog("A")).toBe(true);await f.running;
  expect(f.turns()).toHaveLength(1);expect(f.logs.filter(e => e.type === "result")).toHaveLength(0);
  expect(f.ends.mock.calls.map(([x]) => x.turnToken)).toEqual(["B"]);
  expect(f.ends.mock.calls[0]?.[0]).toMatchObject({ cancellation: { kind: "watchdog_fail_stop", started: false } });
  expect(f.finals.mock.calls.map(([x]) => x.turnToken).sort()).toEqual(["A", "B"]);
  expect(f.states.at(-1)?.state).toBe("error");
});


it.each([
  { action: "start", enabled: undefined }, { action: "resume", enabled: undefined },
  { action: "start", enabled: true }, { action: "resume", enabled: true },
  { action: "start", enabled: false }, { action: "resume", enabled: false },
])("relays sub-agent override $enabled to thread/$action", async ({ action, enabled }) => {
  const f = fixture(action === "resume" ? { resumeSessionId: "thread" } : {}, {
    ...config,
    ...(enabled === undefined ? {} : { codex_internal_subagents: enabled }),
  });
  await f.host.send("go");
  await f.until(1);
  f.terminal();

  const open = f.sent.find(request => request.method === `thread/${action}`);
  const settings = (open?.params as { config: Record<string, unknown> }).config;
  expect(settings.features).toEqual(
    enabled === undefined ? { goals: false } : {
      goals: false,
      multi_agent: enabled,
      ...(enabled ? {} : { multi_agent_v2: false }),
    },
  );
  if (enabled === false) expect(settings.agents).toEqual({ enabled: false });
  else expect(settings).not.toHaveProperty("agents");
});

it("reads resume history before any turn, using one session without lifecycle callbacks", async () => {
  const f = fixture({ resumeSessionId: "thread" }), snapshots: unknown[] = [];
  f.host.scheduleHistoryReplay(async read => { snapshots.push(await read()); });
  await vi.waitFor(() => expect(snapshots).toHaveLength(1));
  expect(snapshots[0]).toMatchObject({ coverage: "full", logs: [{ payload: { text: "PAST" } }] });
  expect(f.sent.filter(r => r.method === "thread/resume")).toHaveLength(1);expect(f.turns()).toHaveLength(0);
  expect(f.starts).not.toHaveBeenCalled();expect(f.ends).not.toHaveBeenCalled();expect(f.finals).not.toHaveBeenCalled();
  await f.host.send("next");await f.until(1);f.terminal();expect(f.createSession).toHaveBeenCalledTimes(1);
});

it("replays an empty fresh display without allocating a child or thread", async () => {
  const f = fixture(), snapshots: unknown[] = [];
  f.host.scheduleHistoryReplay(async read => { snapshots.push(await read()); });
  await vi.waitFor(() => expect(snapshots).toEqual([{ coverage: "full", logs: [] }]));
  expect(f.createSession).not.toHaveBeenCalled();expect(f.sent).toEqual([]);
});

it("coalesces pending history after settlement and holds the next turn through publication", async () => {
  const f = fixture(), gate = deferred(), publication = deferred(), order: string[] = [];
  await f.host.send("A");await f.until(1);await f.host.send("B");
  f.host.scheduleHistoryReplay(async () => { order.push("obsolete"); });
  f.holdHistory = gate.promise;
  f.host.scheduleHistoryReplay(async read => {
    order.push("read");expect(f.finals).toHaveBeenCalledTimes(1);
    const snapshot = await read();expect(snapshot.coverage).toBe("full");
    order.push("publish");await publication.promise;order.push("complete");
  });
  f.send({ method: "item/completed", params: { threadId: "thread", turnId: "turn-1",
    item: { id: "active", type: "agentMessage", text: "STILL_ACTIVE" } } });
  await vi.waitFor(() => expect(f.logs.some(e => e.payload.text === "STILL_ACTIVE")).toBe(true));
  expect(order).toEqual([]);
  f.terminal();await vi.waitFor(() => expect(order).toEqual(["read"]));
  expect(f.turns()).toHaveLength(1);gate.resolve();await vi.waitFor(() => expect(order).toEqual(["read", "publish"]));
  expect(f.turns()).toHaveLength(1);publication.resolve();await f.until(2);
  expect(order).toEqual(["read", "publish", "complete"]);expect(f.maxActive).toBe(1);f.terminal();
  await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(2));expect(f.ends.mock.calls.every(([x]) => x.terminal === "turn.completed")).toBe(true);
});

it("keeps turn admission open after an incomplete resume history read", async () => {
  const f = fixture({ resumeSessionId: "thread" });f.invalidHistory = true;let coverage: string | undefined;
  f.host.scheduleHistoryReplay(async read => { coverage = (await read()).coverage; });
  await vi.waitFor(() => expect(coverage).toBe("incomplete"));
  await f.host.send("live");await f.until(1);f.terminal();await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(1));
  expect(f.ends.mock.calls[0]?.[0].terminal).toBe("turn.completed");expect(f.createSession).toHaveBeenCalledTimes(1);
});

it.each(["close", "disconnect"])("releases a pending history read on %s without inventing a result", async mode => {
  const f = fixture({ resumeSessionId: "thread" }), gate = deferred();f.holdHistory = gate.promise;
  let published = false;
  f.host.scheduleHistoryReplay(async read => { await read();published = true; });
  await vi.waitFor(() => expect(f.sent.some(r => r.method === "thread/read")).toBe(true));
  if (mode === "close") f.host.close();else f.exit();
  await f.running;expect(published).toBe(false);expect(f.logs.filter(e => e.type === "result")).toHaveLength(0);
  expect(f.starts).not.toHaveBeenCalled();expect(f.ends).not.toHaveBeenCalled();expect(f.finals).not.toHaveBeenCalled();
});

// issue #391 S1: AppServerRpc's own shutdownTimeoutMs default (5000ms)
// leaves almost no margin below the runner's RESET_TERMINATION_GRACE_MS
// (5000ms, runner/src/supervisor.ts) -- a SIGKILL escalation racing the
// runner's own SIGKILL. Pin that CodexHost's app-server wiring overrides
// it below that grace, not that AppServerRpc's own default changed (that
// default is a separate, deliberately conservative fallback for direct
// AppServerRpc/AppServerTransport callers that never construct through
// CodexHost).
it("wires the app-server child's shutdownTimeoutMs below the runner's reset grace", async () => {
  const f = fixture();
  await f.host.send("A");
  await vi.waitFor(() => expect(f.createSession).toHaveBeenCalledTimes(1));
  const options = f.createSession.mock.calls[0]?.[0] as { transport?: { shutdownTimeoutMs?: number } };
  expect(options.transport?.shutdownTimeoutMs).toBe(2_000);
});

// The runtime buffers notifications until the turn/start response, so these
// controls hold or reorder the response to separate "accepted" from dispatch
// and from the first notification.
const HANDOFF = { turnToken: "A", handoff: "turn_start_accepted" };
const settleWindow = () => new Promise<void>(resolve => setTimeout(resolve, 30));

it("reports the input handoff at the turn/start response, not at dispatch or the first notification", async () => {
  const handed = vi.fn(), f = fixture({ onInputHandedOff: handed });f.startReply = "held";
  await f.host.send("A", undefined, [], "A");await f.until(1);
  await vi.waitFor(() => expect(f.starts).toHaveBeenCalledTimes(1));await settleWindow();
  expect(handed).not.toHaveBeenCalled();
  f.releaseReply();await vi.waitFor(() => expect(handed).toHaveBeenCalledTimes(1));
  expect(handed).toHaveBeenCalledWith(HANDOFF);
  f.terminal();await vi.waitFor(() => expect(f.ends).toHaveBeenCalledTimes(1));
  expect(handed).toHaveBeenCalledTimes(1);
});

it("reports the input handoff once the response arrives even when no notification follows", async () => {
  const handed = vi.fn(), f = fixture({ onInputHandedOff: handed });f.startReply = "silent";
  await f.host.send("A", undefined, [], "A");
  await vi.waitFor(() => expect(handed).toHaveBeenCalledWith(HANDOFF));
  expect(f.ends).not.toHaveBeenCalled();f.terminal();
});

it("reports the input handoff before the turn ends when the terminal precedes the response", async () => {
  const order: string[] = [], f = fixture({ onInputHandedOff: () => order.push("handoff"), onTurnEnd: () => order.push("end") });
  f.startReply = "held-terminal";
  await f.host.send("A", undefined, [], "A");await f.until(1);await settleWindow();
  expect(order).toEqual([]);
  f.releaseReply();await vi.waitFor(() => expect(order).toEqual(["handoff", "end"]));
});

it("reports no input handoff when turn/start is rejected", async () => {
  const handed = vi.fn(), f = fixture({ onInputHandedOff: handed });f.startReply = "error";
  await f.host.send("A", undefined, [], "A");
  await vi.waitFor(() => expect(f.ends).toHaveBeenCalledTimes(1));
  expect(f.ends.mock.calls[0]?.[0]).toMatchObject({ turnToken: "A", error: { detail: expect.stringContaining("rejected") } });
  expect(handed).not.toHaveBeenCalled();
});

it("reports no input handoff for an input skipped before turn/start", async () => {
  const handed = vi.fn(), f = fixture({ onInputHandedOff: handed, prepareInput: () => null });
  await f.host.send("A", undefined, [], "A");
  await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(1));
  expect(f.turns()).toHaveLength(0);expect(handed).not.toHaveBeenCalled();
});

it("reports the input handoff exactly once after a superseded admission is retried", async () => {
  const { effort: _effort, ...withoutEffort } = config;
  const handed = vi.fn(), f = fixture({ onInputHandedOff: handed }, withoutEffort), gate = deferred();f.holdConfig = gate.promise;
  await f.host.setModel("gpt-6-astra");await f.host.send("A", undefined, [], "A");
  await vi.waitFor(() => expect(f.sent.some(r => r.method === "config/read")).toBe(true));
  await f.host.setModel("gpt-5.6-sol");gate.resolve();await f.until(1);
  await vi.waitFor(() => expect(handed).toHaveBeenCalledTimes(1));
  expect(f.sent.filter(r => r.method === "config/read").length).toBeGreaterThan(1);
  f.terminal();await vi.waitFor(() => expect(f.ends).toHaveBeenCalledTimes(1));
  expect(handed).toHaveBeenCalledTimes(1);
});

it("keeps the turn running when the input handoff callback throws", async () => {
  const f = fixture({ onInputHandedOff: () => { throw new Error("report failed"); } });
  await f.host.send("A", undefined, [], "A");await f.until(1);f.terminal();
  await vi.waitFor(() => expect(f.ends).toHaveBeenCalledTimes(1));
  expect(f.ends.mock.calls[0]?.[0].error).toBeUndefined();expect(f.createSession).toHaveBeenCalledTimes(1);
});

it("marks only the active turn's outcome unknown when the app-server ends after turn/start was written", async () => {
  const f = fixture({ modelSource: "launch", effortSource: "launch" });
  f.startReply = "exit";
  await f.host.send("A", undefined, [], "A");await f.host.send("B", undefined, [], "B");
  await vi.waitFor(() => expect(f.ends).toHaveBeenCalledTimes(2));
  const ended = (token: string) => f.ends.mock.calls.map(([info]) => info).find(info => info.turnToken === token)!;
  expect(ended("A").handoff).toEqual({ outcome: "unknown", reason: "turn_start_disconnected" });
  expect(ended("A").error?.reason).toBe("timeout");
  expect(ended("B")).not.toHaveProperty("handoff");
  expect(ended("B").error).toBeDefined();
  expect(ended("B").error).not.toHaveProperty("reason");
  expect(f.host.statusSnapshot()).toMatchObject({
    model: config.model, model_source: "launch",
    effort: "high", effort_source: "launch",
  });
});

it("does not mark the outcome unknown when turn/start is rejected, skipped or succeeds", async () => {
  const rejected = fixture();rejected.startReply = "error";
  await rejected.host.send("A", undefined, [], "A");
  await vi.waitFor(() => expect(rejected.ends).toHaveBeenCalledTimes(1));
  expect(rejected.ends.mock.calls[0]![0]).not.toHaveProperty("handoff");
  expect(rejected.ends.mock.calls[0]![0].error).not.toHaveProperty("reason");

  const skipped = fixture({ prepareInput: () => null });
  await skipped.host.send("A", undefined, [], "A");
  await vi.waitFor(() => expect(skipped.finals).toHaveBeenCalledTimes(1));
  expect(skipped.ends).not.toHaveBeenCalled();

  const ok = fixture();
  await ok.host.send("A", undefined, [], "A");await ok.until(1);ok.terminal();
  await vi.waitFor(() => expect(ok.ends).toHaveBeenCalledTimes(1));
  expect(ok.ends.mock.calls[0]![0]).not.toHaveProperty("handoff");
});

it.each(["item", "completed", "failed", "interrupted", "exit", "close",
  "fail-stop"])("clears the compaction marker at %s before any next turn", async end => {
  const f = fixture();await f.host.send("compact");await f.until(1);
  const compact = (phase: string, turn = "turn-1") => contextFact(f,
    `item/${phase}`, { item: { id: "c", type: "contextCompaction" } }, turn);
  compact("started");
  await vi.waitFor(() => expect(f.states.at(-1)?.ext?.compacting).toBe(true));
  expect(f.host.statusExtSnapshot().compacting).toBe(true);
  const n = f.states.length;compact("started");
  await new Promise(resolve => setImmediate(resolve));expect(f.states).toHaveLength(n);
  if (end === "item") compact("completed");
  else if (end === "exit") f.exit();
  else if (end === "close") f.host.close();
  else if (end === "fail-stop") f.host.failStopForWatchdogAttributionUnknown();
  else f.terminal(end);
  if (end === "close" || end === "fail-stop") {
    expect(f.host.statusExtSnapshot()).not.toHaveProperty("compacting");
  }
  await vi.waitFor(() => expect(f.states.at(-1)?.ext).not.toHaveProperty("compacting"));
  expect(f.host.statusExtSnapshot()).not.toHaveProperty("compacting");
  if (end === "item") {
    expect(f.finals).not.toHaveBeenCalled();f.terminal();
    await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(1));
    compact("started", "foreign");
    await new Promise(resolve => setImmediate(resolve));
    expect(f.states.at(-1)?.ext).not.toHaveProperty("compacting");
  }
});
it.each([false, true])("adopts only the latest owned pre-reply compaction (completed=%s)", async completed => {
  const f = fixture();await f.host.send("first");await f.until(1);f.terminal();
  await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(1));
  f.startReply = "held";await f.host.send("compact");await f.until(2);
  const item = { id: "c", type: "contextCompaction" };
  contextFact(f, "item/started", { item }, "turn-2");
  if (completed) contextFact(f, "item/completed", { item }, "turn-2");
  await new Promise(resolve => setImmediate(resolve));
  expect(f.states.at(-1)?.ext).not.toHaveProperty("compacting");
  f.releaseReply();
  await vi.waitFor(() => expect(f.host.activeInterAgentTurnToken()).not.toBeNull());
  await new Promise(resolve => setImmediate(resolve));
  expect(f.host.statusExtSnapshot().compacting).toBe(completed ? undefined : true);
  contextFact(f, "item/started", { item }, "foreign");
  await new Promise(resolve => setImmediate(resolve));
  expect(f.host.statusExtSnapshot().compacting).toBe(completed ? undefined : true);
  contextFact(f, "item/completed", { item }, "foreign");
  await new Promise(resolve => setImmediate(resolve));
  expect(f.host.statusExtSnapshot().compacting).toBe(completed ? undefined : true);
  f.terminal();await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(2));
  expect(f.states.at(-1)?.ext).not.toHaveProperty("compacting");
});

it("ignores a late compaction start after close and handoff", async () => {
  const Runtime = appRuntime.AppServerHostRuntime;
  const create = vi.spyOn(appRuntime, "AppServerHostRuntime")
    .mockImplementation(options => new Runtime(options));
  const run = vi.spyOn(Runtime.prototype, "run");
  const f = fixture();await f.host.send("compact");await f.until(1);
  const observe = create.mock.calls[0]![0].onContext!;
  const identity = { threadId: "thread", turnId: "turn-1",
    hostTurnToken: "A", requestId: 1 };
  f.host.close();run.mock.calls[0]![1].onHandoff!(identity);
  const n = f.states.length;
  observe({ ...identity, kind: "compaction", itemId: "late",
    phase: "started", sequence: 1 });
  expect(f.states).toHaveLength(n);
  expect(f.host.statusExtSnapshot()).not.toHaveProperty("compacting");
});

it("clears compaction on a rebound thread, without a context reading", async () => {
  const f = fixture();await f.host.send("compact");await f.until(1);
  contextFact(f, "item/started", { item: { id: "c", type: "contextCompaction" } });
  await vi.waitFor(() => expect(f.host.statusExtSnapshot().compacting).toBe(true));
  f.createSession.mock.calls[0]![0].onContext?.({ kind: "bound", threadId: "new" });
  expect(f.states.at(-1)?.ext).not.toHaveProperty("compacting");
});

it.each(["thread", "turn"])("rejects mismatched pre-handoff %s and live-thread compaction", async mismatch => {
  const f = fixture();f.startReply = "held";
  await f.host.send("compact");await f.until(1);
  const observe = f.createSession.mock.calls[0]![0].onContext!;
  const event = { kind: "compaction" as const, threadId: "thread", turnId: "foreign",
    itemId: "c", phase: "started" as const, sequence: 1 };
  observe({ ...event, threadId: mismatch === "thread" ? "other" : "thread",
    turnId: mismatch === "thread" ? "turn-1" : "foreign" });f.releaseReply();
  await vi.waitFor(() => expect(f.host.activeInterAgentTurnToken()).not.toBeNull());
  await new Promise(resolve => setImmediate(resolve));
  expect(f.host.statusExtSnapshot()).not.toHaveProperty("compacting");
  observe({ ...event, turnId: "turn-1", threadId: "other" });
  expect(f.host.statusExtSnapshot()).not.toHaveProperty("compacting");
  f.terminal();
});

const contextCounts = { inputTokens: 23955, cachedInputTokens: 100, outputTokens: 263, reasoningOutputTokens: 252, totalTokens: 24218 };
const contextUsage = (window: number | null = 258400) => ({ last: contextCounts, total: { ...contextCounts, totalTokens: 900000 }, modelContextWindow: window });
const contextOf = (f: ReturnType<typeof fixture>) => f.states.at(-1)?.ext?.context;
function contextFact(f: ReturnType<typeof fixture>, method: string, extra: Record<string, unknown>, turnId = "turn-1", threadId = "thread") {
  f.send({ method, params: { threadId, turnId, ...extra } });
}
function contextResponse(f: ReturnType<typeof fixture>, turn = "turn-1", window: number | null = 258400) {
  contextFact(f, "item/completed", { item: { id: "reply", type: "agentMessage", text: "DONE" } }, turn);
  contextFact(f, "thread/tokenUsage/updated", { tokenUsage: contextUsage(window) }, turn);
}
it("publishes committed context through transport, session and runtime, then retracts an idle boundary immediately", async () => {
  const f = fixture();await f.host.send("ordinary");await f.until(1);
  expect(f.states[0]?.ext?.session_capabilities).toMatchObject({ supports_context_usage: true });
  contextResponse(f);await new Promise(resolve => setImmediate(resolve));expect(contextOf(f)).toBeUndefined();
  f.terminal();await vi.waitFor(() => expect(contextOf(f)).toEqual({ used_tokens: 24218, max_tokens: 258400, used_percentage: 100 * (24218 / 258400) }));
  contextFact(f, "thread/tokenUsage/updated", { tokenUsage: contextUsage(null) }, "old");
  contextFact(f, "item/started", { item: { id: "other", type: "contextCompaction" } }, "manual", "other-thread");
  await new Promise(resolve => setImmediate(resolve));expect(contextOf(f)).toBeDefined();
  contextFact(f, "item/started", { item: { id: "compact", type: "contextCompaction" } }, "manual");
  await vi.waitFor(() => expect(contextOf(f)).toBeUndefined());
  contextFact(f, "item/completed", { item: { id: "compact", type: "contextCompaction" } }, "manual");
  contextFact(f, "thread/tokenUsage/updated", { tokenUsage: contextUsage() }, "turn-1");
  await new Promise(resolve => setImmediate(resolve));expect(contextOf(f)).toBeUndefined();
});
it("does not publish buffered usage across a compaction before its start reply", async () => {
  const f = fixture();f.startReply = "held";await f.host.send("buffered");await f.until(1);
  contextResponse(f);
  contextFact(f, "item/started", { item: { id: "compact", type: "contextCompaction" } });
  contextFact(f, "item/completed", { item: { id: "compact", type: "contextCompaction" } });
  f.terminal();f.releaseReply();await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(1));
  expect(contextOf(f)).toBeUndefined();
});
it("publishes buffered ordinary response only after the validated start and settings commit", async () => {
  const f = fixture();f.startReply = "held";await f.host.send("buffered");await f.until(1);contextResponse(f);f.terminal();
  await new Promise(resolve => setImmediate(resolve));expect(contextOf(f)).toBeUndefined();
  f.releaseReply();await vi.waitFor(() => expect(contextOf(f)).toBeDefined());
});
it("keeps a concurrent model request from publishing the old in-flight model, then recovers after the new model commits", async () => {
  const f = fixture();await f.host.send("old");await f.until(1);contextResponse(f);
  await f.host.setModel("gpt-6-sol");f.terminal();await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(1));expect(contextOf(f)).toBeUndefined();
  await f.host.send("new");await f.until(2);contextResponse(f, "turn-2");f.terminal();await vi.waitFor(() => expect(contextOf(f)).toBeDefined());
  await f.host.setModel("gpt-5.6-sol");expect(contextOf(f)).toBeUndefined();
});
it("retracts null windows and does not recover after failure or close", async () => {
  const f = fixture();await f.host.send("known");await f.until(1);contextResponse(f);f.terminal();await vi.waitFor(() => expect(contextOf(f)).toBeDefined());
  await f.host.send("null");await f.until(2);contextResponse(f, "turn-2", null);await vi.waitFor(() => expect(contextOf(f)).toBeUndefined());f.terminal();
  await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(2));await f.host.send("failure");await f.until(3);contextResponse(f, "turn-3");f.terminal("failed");
  await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(3));expect(contextOf(f)).toBeUndefined();
  await f.host.send("closing");await f.until(4);contextResponse(f, "turn-4");const beforeClose = f.states.length;f.host.close();await f.running;
  expect(f.states.slice(beforeClose).every(e => e.ext?.context === undefined)).toBe(true);
});
it("ignores old-turn and foreign-thread usage while an owned turn is active", async () => {
  const f = fixture();await f.host.send("known");await f.until(1);contextResponse(f);f.terminal();await vi.waitFor(() => expect(contextOf(f)).toBeDefined());
  await f.host.send("owned");await f.until(2);
  contextFact(f, "thread/tokenUsage/updated", { tokenUsage: contextUsage(null) }, "turn-1");
  contextFact(f, "thread/tokenUsage/updated", { tokenUsage: contextUsage(null) }, "turn-2", "foreign");
  await new Promise(resolve => setImmediate(resolve));expect(contextOf(f)).toBeDefined();
  contextResponse(f, "turn-2");f.terminal();await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(2));expect(contextOf(f)).toBeDefined();
});
it("keeps unknown across a failed model switch and recovers only on the rollback turn's response", async () => {
  const f = fixture();await f.host.send("known");await f.until(1);contextResponse(f);f.terminal();await vi.waitFor(() => expect(contextOf(f)).toBeDefined());
  await f.host.setModel("gpt-6-sol");expect(contextOf(f)).toBeUndefined();await f.host.send("switch");await f.until(2);contextResponse(f, "turn-2");f.terminal("failed");
  await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(2));expect(contextOf(f)).toBeUndefined();
  await f.host.send("rollback");await f.until(3);expect(contextOf(f)).toBeUndefined();contextResponse(f, "turn-3");f.terminal();await vi.waitFor(() => expect(contextOf(f)).toBeDefined());
});
it("does not qualify usage after a malformed response item", async () => {
  const f = fixture();await f.host.send("ordinary");await f.until(1);
  contextFact(f, "item/completed", { item: { type: "agentMessage", text: "no native identity" } });
  contextFact(f, "thread/tokenUsage/updated", { tokenUsage: contextUsage() });f.terminal();
  await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(1));expect(contextOf(f)).toBeUndefined();
});
it("withdraws at automatic compaction and publishes the post-boundary response in that same owned turn", async () => {
  const f = fixture();await f.host.send("known");await f.until(1);contextResponse(f);f.terminal();await vi.waitFor(() => expect(contextOf(f)).toBeDefined());
  await f.host.send("automatic");await f.until(2);
  contextFact(f, "item/started", { item: { id: "automatic", type: "contextCompaction" } }, "turn-2");
  await vi.waitFor(() => expect(contextOf(f)).toBeUndefined());
  contextFact(f, "thread/tokenUsage/updated", { tokenUsage: { ...contextUsage(), last: { ...contextCounts, inputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 69748 } } }, "turn-2");
  contextFact(f, "item/completed", { item: { id: "automatic", type: "contextCompaction" } }, "turn-2");
  contextFact(f, "item/completed", { item: { id: "reply", type: "agentMessage", text: "POST" } }, "turn-2");
  contextFact(f, "thread/tokenUsage/updated", { tokenUsage: { ...contextUsage(), last: { ...contextCounts, inputTokens: 136479, outputTokens: 7, reasoningOutputTokens: 0, totalTokens: 136486 } } }, "turn-2");
  await new Promise(resolve => setImmediate(resolve));expect(contextOf(f)).toBeUndefined();
  f.terminal();await vi.waitFor(() => expect(contextOf(f)).toMatchObject({ used_tokens: 136486, max_tokens: 258400 }));
});
it("withdraws a known context when close lands at the terminal before settings commit", async () => {
  let f!: ReturnType<typeof fixture>;
  f = fixture({ onTurnBoundary: event => { if (event.turnToken === "closing") f.host.close(); } });
  await f.host.send("known");await f.until(1);contextResponse(f);f.terminal();await vi.waitFor(() => expect(contextOf(f)).toBeDefined());
  await f.host.send("closing", undefined, [], "closing");await f.until(2);contextResponse(f, "turn-2");const beforeClose = f.states.length;f.terminal();await f.running;
  expect(f.states.slice(beforeClose).every(e => e.ext?.context === undefined)).toBe(true);
});
it("withdraws context from the watchdog error state", async () => {
  const f = fixture();await f.host.send("known");await f.until(1);contextResponse(f);f.terminal();await vi.waitFor(() => expect(contextOf(f)).toBeDefined());
  f.host.failStopForWatchdogAttributionUnknown();expect(f.states.at(-1)?.state).toBe("error");expect(contextOf(f)).toBeUndefined();
});
it("preserves the context when compatibility rejects a model request before acceptance", async () => {
  const launch = { ...config };delete launch.model;
  const f = fixture({ codexClientVersion: "0.144.1" }, launch);await f.host.send("known");await f.until(1);contextResponse(f);f.terminal();await vi.waitFor(() => expect(contextOf(f)).toBeDefined());
  await f.host.setModel("gpt-6-astra");expect(contextOf(f)).toBeDefined();expect(f.states.at(-1)?.ext?.switch_error).toMatchObject({ reason: "client_version_too_old" });
});

it("runs the app-server runtime when raw Host backend is omitted", async () => {
  const f = fixture({}, config, true);
  await f.host.send("omitted runtime", undefined, [], "default-turn");
  await f.until(1);
  expect(f.createSession).toHaveBeenCalledTimes(1);
  f.terminal(); await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(1));
});

it("settles permission sync expiry without opening app-server or losing pending settings",async()=>{
  let blocked=true;const f=fixture({waitForPermissionSync:()=>blocked?Promise.reject(new PermissionSyncTimeoutError()):Promise.resolve()});
  await f.host.setModel("gpt-6-sol");await f.host.send("blocked");await vi.waitFor(()=>expect(f.ends).toHaveBeenCalledTimes(1));
  expect(f.createSession).not.toHaveBeenCalled();expect(f.starts).not.toHaveBeenCalled();
  expect(f.logs.filter(e=>e.type==="result")).toEqual([expect.objectContaining({payload:expect.objectContaining({is_error:true,error_detail:expect.stringContaining("No execution was started")})})]);
  expect(f.host.statusExtSnapshot()).toMatchObject({pending_model:"gpt-6-sol"});expect(f.states.at(-1)?.state).toBe("waiting_input");
  blocked=false;await f.host.send("recovered");await f.until(1);f.terminal();await vi.waitFor(()=>expect(f.ends).toHaveBeenCalledTimes(2));
});

it("renames the display once per revision while preserving the persona through a turn", async () => {
  const f = fixture({}, { ...config });
  f.host.renameDisplayName("Renamed", 2);
  const before = f.states.length;
  f.host.renameDisplayName("Duplicate", 2);f.host.renameDisplayName("Stale", 1);
  expect(f.states).toHaveLength(before);
  await f.host.send("first");await f.until(1);f.terminal();
  await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(1));
  expect(f.states.at(-1)).toMatchObject({ display_name: "Renamed", persona: config.persona });
});

it("keeps effective settings and whoami unchanged until the successful next dispatch", async () => {
  const f = fixture({ modelSource: "config", effortSource: "config" });
  await f.host.send("first");await f.until(1);
  const before = f.host.statusSnapshot();
  await f.host.setModel("gpt-6-astra");await f.host.setEffort("low");
  expect(f.host.statusSnapshot().model).toBe(before.model);
  expect(f.sent.find(r => r.method === "thread/start")?.params).toMatchObject({ model: "gpt-5.6-sol" });
  expect(f.turns()[0]?.params).toMatchObject({ effort: "high" });
  f.terminal();await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(1));
  await f.host.send("second");await f.until(2);
  expect(f.turns()[1]?.params).toMatchObject({ model: "gpt-6-astra", effort: "low" });
  f.terminal();await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(2));
  expect(f.host.statusSnapshot()).toMatchObject({ model: "gpt-6-astra", effort: "low", session_id: "thread" });
  expect(f.host.statusExtSnapshot()).toMatchObject({ model: "gpt-6-astra", effort: "low" });
});

it("rolls a rejected model switch back on the same session and keeps the error for one stamp", async () => {
  const f = fixture({ modelSource: "config", effortSource: "config" });
  await f.host.send("first");await f.until(1);f.terminal();
  await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(1));
  await f.host.setModel("gpt-6-astra");f.startReply = "error";
  await f.host.send("rejected");await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(2));
  expect(f.host.statusSnapshot().model).toBe("gpt-5.6-sol");
  const errors = f.states.filter(e => e.ext?.switch_error);
  expect(errors).toHaveLength(1);
  expect(errors[0]?.ext.switch_error).toMatchObject({ kind: "model", requested: "gpt-6-astra", rolled_back_to: "gpt-5.6-sol" });
  f.startReply = "immediate";await f.host.send("retry");await f.until(3);
  expect(f.turns()[2]?.params).toMatchObject({ model: "gpt-5.6-sol" });
  f.terminal();await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(3));
  expect(f.createSession).toHaveBeenCalledTimes(1);
});

it("completes an app-server turn when diagnostic capture storage is unavailable", async () => {
  const f = fixture({ turnTraceDir: "/dev/null/kaoiro-trace" });
  await f.host.send("continue without diagnostic storage");
  await f.until(1);
  f.terminal();
  await vi.waitFor(() => expect(f.ends).toHaveBeenCalledOnce());
  expect(f.ends.mock.calls[0]?.[0]).not.toHaveProperty("error");
});

it("keeps an in-progress native thread candidate and confirms its actual terminal", async () => {
  const root = mkdtempSync(join(tmpdir(), "kaoiro-codex-recovery-")); const path = join(root, "checkpoint");
  const recovery = new RecoveryReporter({ ...config, recovery_checkpoint_path: path }, undefined, () => {});
  const f = fixture({ recovery }); cleanup.push(async () => { rmSync(root, { recursive: true, force: true }); });
  await f.host.send("first turn"); await f.until(1);
  expect(readRecoveryCheckpoint(path)).toMatchObject({ ok: true, record: { state: "unbound", candidate_id: "thread" } });
  f.terminal(); await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(1));
  expect(readRecoveryCheckpoint(path)).toMatchObject({ ok: true, record: { state: "live", session_id: "thread" } });
});

it.each([false,true])("preserves Codex completion for blocked recovery but stops write failure (fatal=%s)",async fatal=>{
 const root=mkdtempSync(join(tmpdir(),"kaoiro-codex-confirm-")),path=join(root,"checkpoint");
 const recovery=new RecoveryReporter({...config,recovery_checkpoint_path:path},undefined,()=>{});
 const f=fixture({recovery});cleanup.push(async()=>{rmSync(root,{recursive:true,force:true});});
 await f.host.send("first");await f.until(1);if(fatal)mkdirSync(path+".tmp");else recovery.block("watchdog");f.terminal();
 if(fatal)await vi.waitFor(()=>expect(recovery.failure?.exitCode).toBe(79));else await vi.waitFor(()=>expect(f.finals).toHaveBeenCalledOnce());
 await new Promise<void>(resolve=>setImmediate(resolve));
 expect(f.logs.filter(e=>e.type==="result"&&!e.payload.is_error)).toHaveLength(fatal?0:1);
 expect(readRecoveryCheckpoint(path)).toMatchObject({ok:true,record:{state:fatal?"unbound":"blocked"}});
});

it.each(["failed", "interrupted"])("keeps a fresh Codex candidate unbound after a %s terminal", async status => {
  const root = mkdtempSync(join(tmpdir(), "kaoiro-codex-terminal-"));
  const path = join(root, "checkpoint");
  const recovery = new RecoveryReporter({ ...config, recovery_checkpoint_path: path }, undefined, () => {});
  const f = fixture({ recovery });
  cleanup.push(async () => { rmSync(root, { recursive: true, force: true }); });
  await f.host.send("first turn");
  await f.until(1);
  const candidate = { ok: true, record: { version: 1, state: "unbound", candidate_id: "thread" } };
  expect(readRecoveryCheckpoint(path)).toEqual(candidate);
  f.terminal(status);
  await vi.waitFor(() => expect(f.ends).toHaveBeenCalledOnce());
  expect(f.ends.mock.calls[0]?.[0].error).toBeDefined();
  expect(readRecoveryCheckpoint(path)).toEqual(candidate);
  expect(recovery.failure).toBeUndefined();
});

it("passes the configured engine path into the app-server transport", async () => {
  const f = fixture({}, { ...config, engine_executable: "/engine/codex" });
  await f.host.send("start");
  await f.until(1);
  expect(f.createSession.mock.calls[0]![0].transport).toMatchObject({
    engineExecutable: "/engine/codex",
  });
  f.terminal();
});

it("switches a GPT-6.2 session to GPT-6.3-Astra and keeps a supported effort", async () => {
  const f = fixture({}, { ...config, model: "gpt-6.2-sol", effort: "low" });
  expect((f.host.statusExtSnapshot().models as { value: string }[])[0]?.value).toBe("gpt-6.3-astra");
  await f.host.send("before", undefined, [], "before");await f.until(1);f.terminal();
  await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(1));
  await f.host.setModel("gpt-6.3-astra");await f.host.send("after", undefined, [], "after");await f.until(2);
  expect(f.turns()[1]?.params).toMatchObject({ model: "gpt-6.3-astra", effort: "low" });f.terminal();
  await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(2));
  expect(f.host.statusSnapshot().model).toBe("gpt-6.3-astra");
});

// issue #1560: a model switch resets the pending effort against the live
// catalog the runner relayed, not the curated one. gpt-6-luna accepts max in
// the curated catalog; the live row here does not, so only the live run resets
// and the next turn takes the configured default (config/read answers low).
it("resets the effort against the relayed live catalog on a model switch", async () => {
  const live = [{ value: "gpt-6-luna", display_name: "GPT-6-Luna", effort_levels: ["low", "medium"], default_effort: "medium" }];
  const effortAfterSwitch = async (launch: WrapperConfig) => {
    const f = fixture({}, launch);
    await f.host.setModel("gpt-6-luna");
    await f.host.send("after switch", undefined, [], "after switch");
    await f.until(1);
    const params = f.turns()[0]?.params as { model?: string; effort?: string | null };
    f.terminal();
    return params;
  };
  const curated = await effortAfterSwitch({ ...config, effort: "max" });
  expect(curated).toMatchObject({ model: "gpt-6-luna", effort: "max" });
  const relayed = await effortAfterSwitch({ ...config, effort: "max", codex_engine_catalog: live });
  expect(relayed).toMatchObject({ model: "gpt-6-luna", effort: "low" });
});
