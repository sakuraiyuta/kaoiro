import "../../../scripts/test/fixtures/test-isolation.mjs";
import { appendFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  PermissionControlExt,
  PermissionObservation,
  PermissionSelection,
  WrapperPermissionLifecycleMessage,
} from "@kaoiro/protocol";
import { appServerHostFixture } from "./fixtures/host_app_server.js";
import type { CodexHostOptions } from "../src/host.js";
import { effectiveNetworkAccess } from "../src/network_access.js";

const SESSION_ID = "permission-boundary-session";
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function selection(
  revision: number,
  sandbox: PermissionSelection["requested"]["sandbox"] = "workspace-write",
  network_access = true,
): PermissionSelection {
  return { revision, requested: { sandbox, network_access } };
}

function priorObservation(selected: PermissionSelection): PermissionObservation {
  return {
    ...selected,
    execution_id: "prior-process-execution",
    session_id: SESSION_ID,
    turn_id: "prior-process-turn",
    permission: {
      sandbox: selected.requested.sandbox,
      approval: "never",
      enforcement: "os",
    },
    network_access: effectiveNetworkAccess(
      selected.requested.sandbox,
      selected.requested.network_access,
    ),
  };
}

function pending(selected: PermissionSelection): PermissionControlExt {
  return {
    ...selected,
    constraints: { approval: "never", enforcement: "os" },
    status: "pending",
  };
}

function applied(selected: PermissionSelection): PermissionControlExt {
  return {
    ...selected,
    constraints: { approval: "never", enforcement: "os" },
    status: "applied",
    submitted: { ...selected, execution_id: "prior-process-execution" },
    effective: priorObservation(selected),
  };
}

function rejected(
  selected: PermissionSelection,
  previous: PermissionSelection,
  lastEffective?: PermissionObservation,
): PermissionControlExt {
  return {
    ...selected,
    constraints: { approval: "never", enforcement: "os" },
    status: "failed",
    reason: "rejected_before_application",
    rolled_back_to: previous.requested,
    ...(lastEffective === undefined ? {} : { last_effective: lastEffective }),
  };
}

async function createHarness(options: {
  writeContext?: boolean;
  observedNetwork?: boolean;
  host?: Pick<CodexHostOptions, "resumeSnapshot" | "waitForPermissionSync">;
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "kaoiro-permission-boundaries-"));
  const rollout = join(root, `rollout-${SESSION_ID}.jsonl`);
  function context(turnId: string, sandbox: string, network: boolean): string {
    return JSON.stringify({
      type: "turn_context",
      payload: {
        turn_id: turnId,
        approval_policy: "never",
        sandbox_policy: { type: sandbox, network_access: network },
      },
    }) + "\n";
  }
  await writeFile(rollout, context("prior-process-turn", "read-only", false));
  let dispatches = 0;
  let running: Promise<void> | undefined;
  let releaseCleanupWait = () => {};
  const audits: WrapperPermissionLifecycleMessage[] = [];
  const f = appServerHostFixture({
    appendSystemPrompt: "p",
    resumeSessionId: SESSION_ID,
    permissionRolloutRoot: root,
    permissionSyncSupported: true,
    turnTraceDir: join(root, "traces"),
    onPermissionLifecycle: (event) => audits.push(event),
    ...options.host,
    ...(options.host?.resumeSnapshot ? { resumeSnapshot: {
      model: "gpt-5.6-sol", model_source: "default", effort: "medium", effort_source: "default",
      ...options.host.resumeSnapshot,
    } } : {}),
  }, {
    agent_id: "permission.boundary",
    display_name: "Permission boundary",
    persona: { id: "p", name: "P", sprite_set: "p" },
    server_url: "ws://localhost:4000/wrapper",
    sandbox: "read-only",
    network_access: false,
  }, false, { threadId: SESSION_ID, onTurnStart: (_request, number) => {
    dispatches = number;
    if (options.writeContext !== false) appendFileSync(rollout, context(
      `turn-${number}`, "workspace-write", options.observedNetwork ?? true,
    ));
    queueMicrotask(() => f.terminal());
  } });
  const { host } = f;
  // A sync-capable host dispatches only after its join sync; supply the
  // explicit empty sync so the projection is published as in production.
  host.applyPermissionSync({ version: "0", control: null, next: null });
  cleanups.push(async () => {
    host.close();
    releaseCleanupWait();
    try {
      await f.running;
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  return {
    host,
    audits,
    get turnRequests() { return f.turns(); },
    get dispatches() { return dispatches; },
    ext: () => host.statusExtSnapshot(),
    run() {
      void host.send("first");
      running = f.running;
      return running;
    },
    setCleanupRelease(release: () => void) { releaseCleanupWait = release; },
  };
}

async function expectStatus(
  harness: Awaited<ReturnType<typeof createHarness>>,
  status: PermissionControlExt["status"],
): Promise<void> {
  await vi.waitFor(() => expect(harness.ext()).toMatchObject({
    permission_control: { status },
  }));
}

describe("permission state boundaries", () => {
  it("observes a matching selection with one audit and no intentional drift", async () => {
    const h = await createHarness({ host: {
      resumeSnapshot: { sandbox: "read-only", network_access: false },
    } });
    await h.host.setPermission(selection(1));
    void h.run();
    await expectStatus(h, "applied");
    expect(h.ext()).toMatchObject({
      permission: { sandbox: "workspace-write", approval: "never" },
      resume_drift: [],
    });
    expect(h.audits.filter(e => e.kind === "permission_applied")).toHaveLength(1);
  });

  it("uses authoritative prior next after an already selected request is rejected", async () => {
    const h = await createHarness();
    const request = selection(2);
    const baseline = selection(0, "read-only", false);
    await h.host.setPermission(request);
    h.host.applyPermissionSync({
      version: "0", control: rejected(request, baseline), next: baseline,
    });
    void h.run();
    await vi.waitFor(() => expect(h.turnRequests).toHaveLength(1));
    expect(h.turnRequests[0]?.params).toMatchObject({ sandboxPolicy: { type: "readOnly" } });
  });

  it("keeps a prior process observation historical before the first dispatch", async () => {
    const h = await createHarness();
    const request = selection(1);
    h.host.applyPermissionSync({ version: "0", control: applied(request), next: request });
    expect(h.dispatches).toBe(0);
    expect(h.ext().permission).toBeUndefined();
    expect(h.ext().permission_control).not.toHaveProperty("effective");
  });

  it("does not regress a settled revision on delayed same-revision pending sync", async () => {
    const h = await createHarness();
    const request = selection(1);
    await h.host.setPermission(request);
    void h.run();
    await expectStatus(h, "applied");
    h.host.applyPermissionSync({ version: "0", control: pending(request), next: request });
    expect(h.ext()).toMatchObject({ permission_control: { status: "applied" } });
  });

  it("does not fabricate launch permissions when an unknown observation loses capability", async () => {
    const h = await createHarness({ writeContext: false });
    await h.host.setPermission(selection(1));
    void h.run();
    await expectStatus(h, "unknown");
    h.host.setPermissionSyncSupported(false);
    expect(h.ext().permission).toBeUndefined();
    expect(h.ext().effective).not.toHaveProperty("sandbox");
  });

  it("rejects a live revision older than the latest failed request", async () => {
    const h = await createHarness();
    const baseline = selection(0, "read-only", false);
    h.host.applyPermissionSync({
      version: "0", control: rejected(selection(2), baseline), next: baseline,
    });
    await h.host.setPermission(selection(1));
    expect(h.ext()).toMatchObject({ permission_control: { revision: 2 } });
  });

  it("excludes matching sandbox intent independently of mismatched network", async () => {
    const h = await createHarness({ observedNetwork: false, host: {
      resumeSnapshot: { sandbox: "read-only", network_access: true },
    } });
    await h.host.setPermission(selection(1));
    void h.run();
    await expectStatus(h, "failed");
    expect(h.ext()).toMatchObject({ permission: { sandbox: "workspace-write" } });
    const drift = h.ext().resume_drift as Array<{ field: string }>;
    expect(drift.map(entry => entry.field)).toEqual(["network_access"]);
  });

  it("close cancels the sync wait reached after waking a blocked dispatch", async () => {
    let gate: Promise<void> = Promise.resolve();
    let release = () => {};
    const h = await createHarness({ writeContext: false, host: {
      waitForPermissionSync: () => gate,
    } });
    h.setCleanupRelease(() => release());
    await h.host.setPermission(selection(1));
    const running = h.run();
    await expectStatus(h, "unknown");
    await h.host.send("second");
    await new Promise(resolve => setTimeout(resolve, 20));
    gate = new Promise<void>(resolve => { release = resolve; });
    h.host.close();
    const finished = await Promise.race([
      running.then(() => true),
      new Promise<boolean>(resolve => setTimeout(() => resolve(false), 100)),
    ]);
    expect(finished).toBe(true);
    expect(h.dispatches).toBe(1);
  });

  it("does not re-audit prior applied next after a rejected successor and restart", async () => {
    const h = await createHarness();
    const previous = selection(1);
    h.host.applyPermissionSync({
      version: "0",
      control: rejected(selection(2, "read-only", false), previous, priorObservation(previous)),
      next: previous,
    });
    void h.run();
    await vi.waitFor(() => expect(h.ext()).toMatchObject({
      permission: { sandbox: "workspace-write" },
    }));
    expect(h.audits.filter(e => e.kind === "permission_applied")).toHaveLength(0);
  });
});

it.each(["live", "sync"] as const)("reconciles a blocked request through a newer operator selection delivered by %s", async (delivery) => {
  const h = await createHarness({ writeContext: false });
  await h.host.setPermission(selection(1));
  void h.run();
  await expectStatus(h, "unknown");
  await h.host.send("second");
  const newer = selection(2);
  if (delivery === "live") await h.host.setPermission(newer);
  else h.host.applyPermissionSync({ version: "0", control: pending(newer), next: newer });
  await vi.waitFor(() => expect(h.dispatches).toBe(2), { timeout: 300 });
});

it("keeps a blocked selection stopped when a successor is rejected before application", async () => {
  const h = await createHarness({ writeContext: false });
  const blocked = selection(1);
  await h.host.setPermission(blocked);
  void h.run();
  await expectStatus(h, "unknown");
  await h.host.send("second");
  h.host.applyPermissionSync({
    version: "0",
    control: rejected(selection(2, "read-only", false), blocked),
    next: blocked,
  });
  await new Promise(resolve => setTimeout(resolve, 30));
  expect(h.dispatches).toBe(1);
});

it("keeps unknown permission drift suppressed after capability downgrade", async () => {
  const h = await createHarness({ writeContext: false, host: {
    resumeSnapshot: { sandbox: "read-only", network_access: false },
  } });
  await h.host.setPermission(selection(1));
  void h.run();
  await expectStatus(h, "unknown");
  h.host.setPermissionSyncSupported(false);
  expect(h.ext().resume_drift).toEqual([]);
});

it.each([false, true])("keeps a blocked selection blocked when a newer request is rejected (rejected=%s)", async (isRejected) => {
  const h = await createHarness({ writeContext: false });
  const a = selection(1);
  const b = selection(2, "read-only", false);
  await h.host.setPermission(a);
  void h.run();
  await expectStatus(h, "unknown");
  await h.host.send("second");
  h.host.applyPermissionSync({
    version: "0",
    control: isRejected ? rejected(b, a) : pending(b),
    next: isRejected ? a : b,
  });
  if (isRejected) {
    await new Promise(resolve => setTimeout(resolve, 80));
    expect(h.dispatches).toBe(1);
  } else {
    await vi.waitFor(() => expect(h.dispatches).toBe(2));
  }
});
