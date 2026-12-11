import "../../../scripts/test/fixtures/test-isolation.mjs";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type { Envelope, WrapperConfig } from "@kaoiro/agent-common";
import type { PermissionConfiguration, PermissionControlExt } from "@kaoiro/protocol";
import { createTestHost, type TestHost } from "./acp_fake.js";

// A selection Antigravity cannot run (design r4 §A, r5 §A).
const FIXTURE = JSON.parse(readFileSync(new URL("../../../protocol/fixtures/antigravity-permission-refusal.json", import.meta.url), "utf8")) as {
  selections: Record<"launch" | "b" | "c", Required<PermissionConfiguration>>;
  uniform: PermissionControlExt;
  launch: PermissionControlExt;
};
const { launch: A, b: B, c: C } = FIXTURE.selections;
const SUPPORTED = { sandbox: "read-only", network_access: false, approval: "on-request" } as const;
const UNSUPPORTED = "antigravity_unsupported_permission_cell";

const hosts: TestHost[] = [];

afterEach(async () => {
  for (const test of hosts.splice(0)) {
    for (const agy of test.agys) agy.exit(0);
    await test.host.close();
  }
});

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("timed out");
}

function setup(launch: Required<PermissionConfiguration> = A, options: { negotiated?: boolean; maxSandbox?: string } = {}) {
  const states: Envelope[] = [];
  const logs: Envelope[] = [];
  const ends: { turnToken: string; error?: { detail?: string } }[] = [];
  const lifecycle: unknown[] = [];
  const negotiated = options.negotiated ?? true;
  const test = createTestHost({
    agent_id: "a1",
    persona: { id: "p", name: "P", sprite_set: "p" },
    display_name: "P",
    server_url: "ws://localhost:4000",
    ...launch,
    max_sandbox: options.maxSandbox ?? "danger-full-access",
    max_approval: "never",
    max_network_access: true,
  } as WrapperConfig, {
    onState: (envelope) => states.push(envelope),
    onLog: (envelope) => logs.push(envelope),
    onTurnEnd: (info) => ends.push(info as never),
    onPermissionLifecycle: (event) => lifecycle.push(event),
    permissionSyncSupported: negotiated,
    waitForPermissionSync: async () => {},
    abortGraceMs: 200,
    closeGraceMs: 50,
  });
  hosts.push(test);
  const ext = () => states.at(-1)!.ext as Record<string, any>;
  const controls = () => states.map((envelope) => (envelope.ext as Record<string, any>).permission_control)
    .filter((control) => control !== undefined) as PermissionControlExt[];
  const systemLines = () => logs.filter((envelope) => envelope.type === "log" && (envelope.payload as { kind?: string }).kind === "system");
  const input = async (token: string) => {
    const before = ends.length;
    await test.host.send("go", undefined, undefined, token);
    await waitFor(() => ends.length > before || test.agys.some((agy) => agy.promptOpen));
  };
  return { test, states, logs, ends, lifecycle, ext, controls, systemLines, input };
}

describe("a pushed selection agy cannot run", () => {
  it("is staged: one system line, a pending control, the config unchanged", async () => {
    const r = setup();
    await r.test.host.setPermission({ revision: 1, requested: B });
    expect(r.systemLines()).toHaveLength(1);
    expect(r.ext().permission_control).toMatchObject({ revision: 1, status: "pending" });
    expect(r.controls().some((control) => control.status === "failed")).toBe(false);
    expect(r.ext().permission).toMatchObject({ sandbox: A.sandbox, approval: A.approval });
    expect(r.lifecycle).toEqual([]);
  });

  it("A, then B, then C: each input fails before spawn with the uniform report for C and one terminal error", async () => {
    const r = setup();
    await r.test.host.setPermission({ revision: 1, requested: B });
    await r.test.host.setPermission({ revision: 2, requested: C });
    await r.input("t1");
    expect(r.test.agys).toHaveLength(0);
    expect(r.ends).toHaveLength(1);
    expect(r.ends[0]!.error).toEqual({ detail: UNSUPPORTED });
    expect(r.ends[0]).toMatchObject({ undispatched: true, preDispatchRefusal: true });
    expect(r.ext().permission_control).toEqual(FIXTURE.uniform);
    await r.input("t2");
    expect(r.test.agys).toHaveLength(0);
    expect(r.ends[1]!.error).toEqual({ detail: UNSUPPORTED });
    expect(r.ext().permission_control).toMatchObject({ ...FIXTURE.uniform, submitted: { ...FIXTURE.uniform.submitted, execution_id: "t2" } });
    expect(r.controls().some((control) => control.status === "applied" || control.status === "applying")).toBe(false);
    expect(r.controls().some((control) => "rolled_back_to" in control)).toBe(false);
  });

  it("reports the pair as received, also when approval was omitted", async () => {
    const r = setup();
    const omitted = { sandbox: "workspace-write", network_access: true } as const;
    await r.test.host.setPermission({ revision: 1, requested: omitted });
    await r.input("t1");
    expect(r.ext().permission_control).toMatchObject({
      revision: 1, status: "failed", reason: "unsupported_permission_pair", requested: omitted,
      submitted: { revision: 1, requested: omitted, execution_id: "t1" },
    });
    expect(r.ext().permission_control.requested).not.toHaveProperty("approval");
  });

  it("only a later supported selection clears it; the next input then runs that cell", async () => {
    const r = setup();
    await r.test.host.setPermission({ revision: 2, requested: C });
    await r.test.host.setPermission({ revision: 2, requested: SUPPORTED });
    await r.test.host.setPermission({ revision: 1, requested: SUPPORTED });
    await r.input("t1");
    expect(r.ends[0]!.error).toEqual({ detail: UNSUPPORTED });
    await r.test.host.setPermission({ revision: 3, requested: SUPPORTED });
    await r.input("t2");
    const agy = r.test.agys[0]!;
    expect(agy.args.slice(3)).toEqual(["--sandbox"]);
    expect(agy.modes).toEqual(["default"]);
    expect(r.ext().permission_control).toMatchObject({ revision: 3, status: "applying", requested: SUPPORTED });
  });
});

describe("an over-ceiling selection after a refused one", () => {
  it("keeps the refused selection: the base rejection is published, and the next input is still refused", async () => {
    const r = setup(A, { maxSandbox: "workspace-write" });
    await r.test.host.setPermission({ revision: 2, requested: C });
    await r.test.host.setPermission({ revision: 3, requested: { sandbox: "danger-full-access", network_access: false, approval: "on-request" } });
    expect(r.ext().permission_control).toMatchObject({ revision: 3, status: "failed", reason: "exceeds_launch_ceiling", rolled_back_to: A });
    await r.input("t1");
    expect(r.test.agys).toHaveLength(0);
    expect(r.ends[0]!.error).toEqual({ detail: UNSUPPORTED });
  });
});

describe("an older refused selection after a newer one", () => {
  it("does not replace the newer staged refusal: capture reports the newer one", async () => {
    const r = setup();
    await r.test.host.setPermission({ revision: 2, requested: C });
    r.test.host.applyPermissionSync({
      version: "0",
      next: { revision: 1, requested: B },
      control: { revision: 2, requested: C, status: "pending", constraints: { approval: "never", enforcement: "advisory" } },
    });
    await r.input("t1");
    expect(r.ends[0]!.error).toEqual({ detail: UNSUPPORTED });
    expect(r.ext().permission_control).toEqual(FIXTURE.uniform);
  });
});

describe("a synced selection agy cannot run", () => {
  it("is staged even when its control is applied; the config is not mutated, and capture reports it", async () => {
    const r = setup();
    const submitted = { revision: 2, requested: C, execution_id: "old" };
    r.test.host.applyPermissionSync({
      version: "0",
      next: { revision: 2, requested: C },
      control: {
        revision: 2, requested: C, status: "applied", submitted,
        effective: { ...submitted, session_id: "s0", permission: { sandbox: C.sandbox, approval: C.approval, enforcement: "advisory" }, network_access: false },
        constraints: { approval: "never", enforcement: "advisory" },
      },
    });
    expect(r.ext().permission).toMatchObject({ sandbox: A.sandbox, approval: A.approval });
    await r.input("t1");
    expect(r.test.agys).toHaveLength(0);
    expect(r.ends[0]!.error).toEqual({ detail: UNSUPPORTED });
    expect(r.ext().permission_control).toMatchObject({
      revision: 2, status: "failed", reason: "unsupported_permission_pair",
      submitted: { revision: 2, requested: C, execution_id: "t1" },
    });
    expect(r.ext().permission_control).not.toHaveProperty("rolled_back_to");
  });
});

describe("a launch cell agy cannot run", () => {
  it("negotiated, then an empty sync: capture reports revision 0 with a submission", async () => {
    const r = setup(C);
    r.test.host.applyPermissionSync({ version: "0", control: null, next: null } as never);
    await r.input("t1");
    expect(r.test.agys).toHaveLength(0);
    expect(r.ends[0]!.error).toEqual({ detail: UNSUPPORTED });
    expect(r.ext().permission_control).toEqual(FIXTURE.launch);
  });

  it("sync not negotiated: the input fails with one terminal error and no failure is reported for any revision", async () => {
    const r = setup(C, { negotiated: false });
    await r.input("t1");
    expect(r.test.agys).toHaveLength(0);
    expect(r.ends).toHaveLength(1);
    expect(r.ends[0]!.error).toEqual({ detail: UNSUPPORTED });
    expect(r.controls()).toEqual([]);
  });

  it("a later supported selection lets the next input run", async () => {
    const r = setup(C);
    r.test.host.applyPermissionSync({ version: "0", control: null, next: null } as never);
    await r.input("t1");
    await r.test.host.setPermission({ revision: 1, requested: SUPPORTED });
    await r.input("t2");
    expect(r.test.agys).toHaveLength(1);
    expect(r.ext().permission_control).toMatchObject({ revision: 1, status: "applying" });
  });
});

describe("a revision 0 control whose status is unknown", () => {
  const unknown = (next: PermissionConfiguration) => ({
    version: "0",
    next: { revision: 0, requested: next },
    control: { revision: 0, requested: next, status: "unknown", constraints: { approval: "never", enforcement: "advisory" } },
  }) as never;

  it("with a durable next agy cannot run: the control stays unknown, and even a supported launch cell spawns nothing", async () => {
    const r = setup(A);
    r.test.host.applyPermissionSync(unknown(B));
    expect(r.ext().permission_control).toMatchObject({ revision: 0, status: "unknown" });
    await r.input("t1");
    expect(r.test.agys).toHaveLength(0);
    expect(r.ends[0]!.error).toEqual({ detail: UNSUPPORTED });
    expect(r.ext().permission_control).toMatchObject({
      revision: 0, status: "failed", reason: "unsupported_permission_pair", requested: B,
      submitted: { revision: 0, requested: B, execution_id: "t1" },
    });
    expect(r.ext().permission_control).not.toHaveProperty("rolled_back_to");
  });

  it("with a supported durable next: the launch cell runs", async () => {
    const r = setup(A);
    r.test.host.applyPermissionSync(unknown(SUPPORTED));
    await r.input("t1");
    expect(r.test.agys).toHaveLength(1);
  });

  it("an explicit empty sync and an unnegotiated session both run a supported launch cell", async () => {
    const empty = setup(A);
    empty.test.host.applyPermissionSync({ version: "0", control: null, next: null } as never);
    await empty.input("t1");
    expect(empty.test.agys).toHaveLength(1);
    const unnegotiated = setup(A, { negotiated: false });
    await unnegotiated.input("t1");
    expect(unnegotiated.test.agys).toHaveLength(1);
  });
});

describe("a supported selection whose approval was omitted", () => {
  it("is shown, submitted and applied as received, while the input runs the current approval", async () => {
    const r = setup(A);
    const omitted = { sandbox: "read-only", network_access: false } as const;
    await r.test.host.setPermission({ revision: 1, requested: omitted });
    expect(r.ext().permission_control).toMatchObject({ revision: 1, status: "pending", requested: omitted });
    expect(r.ext().permission_control.requested).not.toHaveProperty("approval");
    await r.input("t1");
    const agy = r.test.agys[0]!;
    expect(agy.modes).toEqual(["default"]);
    expect(r.ext().permission_control).toMatchObject({
      revision: 1, status: "applying", requested: omitted, submitted: { revision: 1, requested: omitted, execution_id: "t1" },
    });
    expect(r.ext().permission_control.submitted.requested).not.toHaveProperty("approval");
    agy.respond("end_turn");
    await waitFor(() => r.ext().permission_control?.status === "applied");
    expect(r.ext().permission_control.requested).toEqual(omitted);
    expect(r.ext().permission_control.effective.permission).toMatchObject({ sandbox: "read-only", approval: A.approval });
  });
});
