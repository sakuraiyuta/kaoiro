import "../../../scripts/test/fixtures/test-isolation.mjs";
import { afterEach, describe, expect, it } from "vitest";
import { STATE_CHANGE_REFRESH_MS, stateChangeKey, type Envelope, type WrapperConfig } from "@kaoiro/agent-common";
import { createTestHost, type TestHost } from "./acp_fake.js";

const baseConfig: WrapperConfig = {
  agent_id: "a1",
  persona: { id: "p", name: "P", sprite_set: "p" },
  display_name: "P",
  server_url: "ws://localhost:4000",
  sandbox: "workspace-write",
  approval: "on-request",
  network_access: false,
} as WrapperConfig;

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("timed out");
}

function adjacentDuplicateCount(states: readonly Envelope[]): number {
  let dupes = 0;
  for (let i = 1; i < states.length; i += 1) {
    if (stateChangeKey(states[i]!) === stateChangeKey(states[i - 1]!)) dupes += 1;
  }
  return dupes;
}

const hosts: TestHost[] = [];
afterEach(async () => {
  for (const test of hosts.splice(0)) {
    for (const agy of test.agys) agy.exit(0);
    await test.host.close();
  }
});

describe("AntigravityHost state_change deduplication (issue #632)", () => {
  it("suppresses repeated identical state_change envelopes across thought and message chunks while preserving transitions", async () => {
    const states: Envelope[] = [];
    const ends: unknown[] = [];
    const test = createTestHost(baseConfig, {
      onState: (e) => states.push(e),
      onTurnEnd: (info) => ends.push(info),
      abortGraceMs: 200,
      closeGraceMs: 50,
      preAckBoundMs: 2_000,
    });
    hosts.push(test);

    await test.host.send("run", undefined, undefined, "t1");
    await waitFor(() => test.agys.length >= 1 && test.agys[0]!.promptOpen);
    const agy = test.agys[0]!;

    for (let i = 0; i < 5; i += 1) {
      agy.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: `t-${i}` } });
    }
    agy.toolCall("call-1", "read_file", { Path: "/tmp/a" });
    await agy.preToolUse("call-1", "read_file", { Path: "/tmp/a" });
    agy.toolDone("call-1", "read_file", { Path: "/tmp/a" }, "completed");
    for (let i = 0; i < 5; i += 1) agy.message(`w-${i} `);
    agy.respond("end_turn");
    await waitFor(() => ends.length >= 1);

    expect(adjacentDuplicateCount(states)).toBe(0);
    const afterSending = states.filter((e) => e.state !== "sending").map((e) => e.state);
    expect(afterSending).toEqual(["thinking", "tool_running", "thinking", "done", "waiting_input"]);
  });

  it("publishes ext-only changes and suppresses unchanged applyPermissionSync calls", async () => {
    const states: Envelope[] = [];
    const test = createTestHost(baseConfig, {
      onState: (e) => states.push(e),
      abortGraceMs: 200,
      closeGraceMs: 50,
      preAckBoundMs: 2_000,
    });
    hosts.push(test);

    test.host.setPermissionSyncSupported(true);
    test.host.applyPermissionSync({ version: "0", control: null, next: null });
    const afterFirstNull = states.length;

    // An unchanged permission sync must publish nothing.
    test.host.applyPermissionSync({ version: "0", control: null, next: null });
    expect(states).toHaveLength(afterFirstNull);

    // A permission sync that changes permission_control must publish even though state stays idle.
    const requested = {
      revision: 1,
      requested: { sandbox: "read-only" as const, network_access: false },
    };
    test.host.applyPermissionSync({
      version: "0",
      next: requested,
      control: {
        revision: 1,
        status: "pending",
        requested: requested.requested,
        constraints: { approval: "on-request", enforcement: "advisory" },
      },
    });
    expect(states).toHaveLength(afterFirstNull + 1);
    expect(states.at(-1)?.state).toBe("idle");
    expect(states.at(-1)?.ext?.permission_control).toMatchObject({ revision: 1, status: "pending" });

    // Repeating the same permission sync publishes nothing.
    test.host.applyPermissionSync({
      version: "0",
      next: requested,
      control: {
        revision: 1,
        status: "pending",
        requested: requested.requested,
        constraints: { approval: "on-request", enforcement: "advisory" },
      },
    });
    expect(states).toHaveLength(afterFirstNull + 1);

    // Pending model change (ext-only) also publishes.
    await test.host.setModel("gemini-4-neon");
    expect(states).toHaveLength(afterFirstNull + 2);
    expect(states.at(-1)?.ext?.pending_model).toBe("gemini-4-neon");
  });

  it("publishes one-shot switch_error notices across repeated failures", async () => {
    const states: Envelope[] = [];
    const ends: unknown[] = [];
    const test = createTestHost(
      { ...baseConfig, model: "gemini-4-carbon" },
      {
        onState: (e) => states.push(e),
        onTurnEnd: (info) => ends.push(info),
        abortGraceMs: 200,
        closeGraceMs: 50,
        preAckBoundMs: 2_000,
      },
    );
    hosts.push(test);

    for (const turn of [1, 2]) {
      await test.host.setModel("not-a-model");
      await test.host.send(`turn-${turn}`, undefined, undefined, `t-${turn}`);
      await waitFor(() => test.agys.length >= turn && test.agys[turn - 1]!.promptOpen);
      test.agys[turn - 1]!.respond("end_turn");
      await waitFor(() => ends.length >= turn);
    }

    const errors = states.map((e) => e.ext?.switch_error).filter(Boolean);
    expect(errors).toHaveLength(2);
    expect(errors[0]).toMatchObject({ kind: "model", requested: "not-a-model", reason: "control_rejected" });
    expect(errors[1]).toMatchObject({ kind: "model", requested: "not-a-model", reason: "control_rejected" });
  });

  it("re-publishes an identical state_change once the refresh interval elapses during streaming", async () => {
    let clock = Date.parse("2026-12-07T00:00:00.000Z");
    let progress = 0;
    const states: Envelope[] = [];
    const ends: unknown[] = [];
    const test = createTestHost(baseConfig, {
      now: () => new Date(clock).toISOString(),
      onState: (e) => states.push(e),
      onTurnProgress: () => { progress += 1; },
      onTurnEnd: (info) => ends.push(info),
      abortGraceMs: 200,
      closeGraceMs: 50,
      preAckBoundMs: 2_000,
    });
    hosts.push(test);

    await test.host.send("run", undefined, undefined, "t-refresh");
    await waitFor(() => test.agys.length >= 1 && test.agys[0]!.promptOpen);
    const agy = test.agys[0]!;

    agy.message("chunk-0 ");
    await waitFor(() => states.at(-1)?.state === "thinking");
    const afterFirstThinking = states.length;

    // Before the refresh interval: suppressed.
    clock += STATE_CHANGE_REFRESH_MS - 1;
    const before1 = progress;
    agy.message("chunk-1 ");
    await waitFor(() => progress > before1);
    expect(states).toHaveLength(afterFirstThinking);

    // At the refresh interval: re-published.
    clock += 1;
    const before2 = progress;
    agy.message("chunk-2 ");
    await waitFor(() => progress > before2);
    expect(states).toHaveLength(afterFirstThinking + 1);
    expect(states.at(-1)?.state).toBe("thinking");

    // Before a second interval elapses: suppressed again.
    clock += STATE_CHANGE_REFRESH_MS - 1;
    const before3 = progress;
    agy.message("chunk-3 ");
    await waitFor(() => progress > before3);
    expect(states).toHaveLength(afterFirstThinking + 1);

    agy.respond("end_turn");
    await waitFor(() => ends.length >= 1);
  });
});
