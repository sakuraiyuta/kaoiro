import "../../../scripts/test/fixtures/test-isolation.mjs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { STATE_CHANGE_REFRESH_MS, stateChangeKey, type Envelope, type WrapperConfig } from "@kaoiro/agent-common";
import { appServerHostFixture } from "./fixtures/host_app_server.js";

const config: WrapperConfig = {
  agent_id: "host-dedup",
  persona: { id: "p", name: "P", sprite_set: "p" },
  display_name: "P",
  server_url: "ws://unused",
  model: "gpt-5.6-sol",
  effort: "high",
  codex_auth_mode: "chatgpt",
  codex_chatgpt_plan: "plus",
};

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
  vi.restoreAllMocks();
});

function fixture(...args: Parameters<typeof appServerHostFixture>) {
  const f = appServerHostFixture(...args);
  cleanup.push(f.close);
  return f;
}

function adjacentDuplicateCount(states: readonly Envelope[]): number {
  let dupes = 0;
  for (let i = 1; i < states.length; i += 1) {
    if (stateChangeKey(states[i]!) === stateChangeKey(states[i - 1]!)) dupes += 1;
  }
  return dupes;
}

describe("CodexHost state_change deduplication (issue #632)", () => {
  it("suppresses repeated identical state_change envelopes across streaming deltas while preserving state transitions", async () => {
    const f = fixture();
    await f.host.send("run", undefined, [], "t1");
    await f.until(1);
    const threadId = "thread";
    const turnId = "turn-1";

    f.send({ method: "item/started", params: { threadId, turnId, item: { id: "r1", type: "reasoning", summary: [] } } });
    for (let i = 0; i < 5; i += 1) {
      f.send({ method: "item/reasoning/summaryTextDelta", params: { threadId, turnId, itemId: "r1", delta: `r-${i}` } });
    }
    f.send({ method: "item/completed", params: { threadId, turnId, item: { id: "r1", type: "reasoning", summary: ["done"] } } });

    f.send({ method: "item/started", params: { threadId, turnId, item: { id: "cmd1", type: "commandExecution", command: "ls", status: "inProgress" } } });
    for (let i = 0; i < 5; i += 1) {
      f.send({ method: "item/commandExecution/outputDelta", params: { threadId, turnId, itemId: "cmd1", delta: `out-${i}\n` } });
    }
    f.send({ method: "item/completed", params: { threadId, turnId, item: { id: "cmd1", type: "commandExecution", command: "ls", status: "completed", aggregatedOutput: "ok", exitCode: 0 } } });

    f.send({ method: "item/started", params: { threadId, turnId, item: { id: "m1", type: "agentMessage", text: "" } } });
    for (let i = 0; i < 5; i += 1) {
      f.send({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "m1", delta: `w-${i} ` } });
    }
    f.send({ method: "item/completed", params: { threadId, turnId, item: { id: "m1", type: "agentMessage", text: "done", phase: "final_answer" } } });
    f.terminal();
    await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(1));

    expect(adjacentDuplicateCount(f.states)).toBe(0);
    expect(f.states.map((e) => e.state)).toEqual([
      "sending",
      "thinking",
      "tool_running",
      "thinking",
      "done",
      "waiting_input",
    ]);
  });

  it("publishes ext-only changes and suppresses unchanged applyPermissionSync calls", async () => {
    const f = fixture();
    f.host.setPermissionSyncSupported(true);
    f.host.applyPermissionSync({ version: "0", control: null, next: null });
    const afterFirstNull = f.states.length;

    // An unchanged permission sync must publish nothing.
    f.host.applyPermissionSync({ version: "0", control: null, next: null });
    expect(f.states).toHaveLength(afterFirstNull);

    // A permission sync that changes permission_control must publish even though state stays idle.
    const requested = {
      revision: 1,
      requested: { sandbox: "read-only" as const, network_access: false },
    };
    f.host.applyPermissionSync({
      version: "0",
      next: requested,
      control: {
        revision: 1,
        status: "pending",
        requested: requested.requested,
        constraints: { approval: "never", enforcement: "os" },
      },
    });
    expect(f.states).toHaveLength(afterFirstNull + 1);
    expect(f.states.at(-1)?.state).toBe("idle");
    expect(f.states.at(-1)?.ext?.permission_control).toMatchObject({ revision: 1, status: "pending" });

    // Repeating the same permission sync publishes nothing.
    f.host.applyPermissionSync({
      version: "0",
      next: requested,
      control: {
        revision: 1,
        status: "pending",
        requested: requested.requested,
        constraints: { approval: "never", enforcement: "os" },
      },
    });
    expect(f.states).toHaveLength(afterFirstNull + 1);

    // Pending model change (ext-only) also publishes.
    await f.host.setModel("gpt-6-astra");
    expect(f.states).toHaveLength(afterFirstNull + 2);
    expect(f.states.at(-1)?.ext?.pending_model).toBe("gpt-6-astra");
  });

  it("does not suppress consecutive identical one-shot switch_error notices", async () => {
    const launch = { ...config };
    delete launch.model;
    const f = fixture({ codexClientVersion: "0.144.1" }, launch);

    await f.host.setModel("gpt-6-astra");
    const firstCount = f.states.filter((e) => e.ext?.switch_error !== undefined).length;
    expect(firstCount).toBe(1);

    await f.host.setModel("gpt-6-astra");
    const secondCount = f.states.filter((e) => e.ext?.switch_error !== undefined).length;
    expect(secondCount).toBe(2);
  });

  it("re-publishes an identical state_change once the refresh interval elapses during streaming", async () => {
    let clock = Date.parse("2026-12-07T00:00:00.000Z");
    let progress = 0;
    const f = fixture({
      now: () => new Date(clock).toISOString(),
      onTurnProgress: () => { progress += 1; },
    });
    await f.host.send("run", undefined, [], "t-refresh");
    await f.until(1);
    const threadId = "thread";
    const turnId = "turn-1";

    f.send({ method: "item/started", params: { threadId, turnId, item: { id: "cmd1", type: "commandExecution", command: "test", status: "inProgress" } } });
    await vi.waitFor(() => expect(f.states.at(-1)?.state).toBe("tool_running"));
    const afterToolStart = f.states.length;

    // Before the refresh interval: identical tool_running outputDelta is suppressed.
    clock += STATE_CHANGE_REFRESH_MS - 1;
    const before1 = progress;
    f.send({ method: "item/commandExecution/outputDelta", params: { threadId, turnId, itemId: "cmd1", delta: "line-1\n" } });
    await vi.waitFor(() => expect(progress).toBeGreaterThan(before1));
    expect(f.states).toHaveLength(afterToolStart);

    // At the refresh interval: next delta re-publishes tool_running.
    clock += 1;
    const before2 = progress;
    f.send({ method: "item/commandExecution/outputDelta", params: { threadId, turnId, itemId: "cmd1", delta: "line-2\n" } });
    await vi.waitFor(() => expect(progress).toBeGreaterThan(before2));
    expect(f.states).toHaveLength(afterToolStart + 1);
    expect(f.states.at(-1)?.state).toBe("tool_running");

    // Before a second interval elapses: suppressed again.
    clock += STATE_CHANGE_REFRESH_MS - 1;
    const before3 = progress;
    f.send({ method: "item/commandExecution/outputDelta", params: { threadId, turnId, itemId: "cmd1", delta: "line-3\n" } });
    await vi.waitFor(() => expect(progress).toBeGreaterThan(before3));
    expect(f.states).toHaveLength(afterToolStart + 1);

    f.send({ method: "item/completed", params: { threadId, turnId, item: { id: "cmd1", type: "commandExecution", command: "test", status: "completed", aggregatedOutput: "ok", exitCode: 0 } } });
    f.terminal();
    await vi.waitFor(() => expect(f.finals).toHaveBeenCalledTimes(1));
  });
});
