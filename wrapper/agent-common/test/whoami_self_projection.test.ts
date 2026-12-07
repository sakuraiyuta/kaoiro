import "../../../scripts/test/fixtures/test-isolation.mjs";
import { describe, expect, it } from "vitest";
import {
  MODEL_SOURCES,
  PERMISSION_APPROVALS,
  PERMISSION_ENFORCEMENTS,
  PERMISSION_MODES,
  PERMISSION_SANDBOXES,
} from "@kaoiro/wrapper-core";
import { InterAgentTool, type WhoamiSnapshot } from "../src/inter_agent.js";
import type { WorkToolHandlers } from "../src/work_tools.js";
import type { WrapperConfig } from "../src/types.js";

// Issue #222: the self allow-list for whoami. Each `describe` is one row of
// the decision inventory (issue #222 design delta for round 5); every case goes
// through InterAgentTool.whoami(), feeding each value through its own source.

type Options = ConstructorParameters<typeof InterAgentTool>[0];

const persona = { id: "ao", name: "あお", sprite_set: "ao" };
const config: WrapperConfig = {
  agent_id: "self.agent",
  persona,
  display_name: "あお",
  server_url: "ws://localhost:4000/wrapper",
};
const build = {
  revision: "b12a5dc13406c3deeb963f83e711c38188ad50fb",
  dirty: false,
  version: "2026.12.06.1",
  channel: "dev",
  branch: "develop",
};
const unknownBuild = { revision: "unknown", dirty: false, version: "unknown", channel: "dev" };
const ledger = { issued_seq: 3, acked_seq: 3, lost_count: 2, uncertain_count: 1 };
const lastLoss = { at: "2026-12-07T00:00:00Z", first_seq: 2, last_seq: 3, count: 2, reason: "loss" };
const lastUncertain = {
  at: "2026-12-07T00:00:00Z", incarnation: "inc", generation: "gen", delivery_seq: 3, reason: "turn_steer_timeout",
};
const modes = { early: "fold", yield: "tool_boundary", stage_reports: true };

/** Every host row of the self allow-list, each with a valid value. */
const host: Record<string, unknown> = {
  agent_id: "self.agent",
  persona,
  state: "idle",
  engine: "codex",
  model: "model-a",
  effort: "high",
  cwd: "/work",
  session_id: "session-1",
  fast_mode: "off",
  model_source: "config",
  effort_source: "config",
  permission_mode: "default",
  permission: { sandbox: "workspace-write", approval: "never", enforcement: "os" },
  network_access: false,
  approval_mode: { id: "ask", name: "Ask", available: ["ask", "auto"] },
  context: { used_tokens: 1, max_tokens: 10, used_percentage: 10 },
  rate_limits: { seven_day: { status: "allowed", utilization: 0.2, resets_at: 1797048000 } },
  build,
};

/** Valid values of the five provider keys, placed in a host snapshot. */
const hostLookalikes = {
  display_name: "Host Name",
  room: { id: "room-1", name: null },
  inter_agent_delivery: ledger,
  delivery_modes: modes,
  inter_agent_reply_basis: "v1",
};

async function whoami(
  snapshot: Record<string, unknown> | undefined,
  options: Partial<Options> = {},
): Promise<Record<string, unknown>> {
  const tool = new InterAgentTool({
    config,
    getState: () => "idle",
    send: () => {},
    ...(snapshot === undefined ? {} : { getWhoami: () => snapshot as unknown as WhoamiSnapshot }),
    ...options,
  });
  const result = await tool.whoami();
  return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
}

const withHost = (patch: Record<string, unknown>) => whoami({ ...host, ...patch });
const workTools = (value: unknown) => ({ deliveryModes: () => value }) as unknown as WorkToolHandlers;
const identity = (value: Record<string, unknown>) => ({
  requestSelfIdentity: async () => ({ agent_id: config.agent_id, ...value }) as never,
});

describe("C1 host keys: key admission", () => {
  it("admits each host key with a valid value", async () => {
    expect(await whoami(host)).toEqual(host);
  });

  it("omits keys outside the self allow-list", async () => {
    const forbidden = {
      slash_commands: ["/x"], models: [{ value: "m" }], models_error: "e", resume_snapshot: { model: "m" },
      resume_drift: [{ field: "model" }], session_capabilities: { supports_attachments: true },
      pending_model: "m", pending_effort: "e", effort_reset: true, switch_error: "e",
      supports_effort_switch: true, pending_permission: { input: "secret" }, pending_question: { text: "q" },
      cost: { usd: 1 }, context_budget: { remaining: 1 }, effective: { model: "m" },
      permission_control: { status: "applied" }, permission_gate: {}, permission_policy: {},
      api_key: "k", auth_token: "t",
    };
    expect(await whoami({ ...host, ...forbidden })).toEqual(host);
  });
});

describe("C2 startup fallback: source selection", () => {
  const fallback = { agent_id: config.agent_id, persona, state: "idle", build: unknownBuild };

  it("wired providers still contribute when getWhoami is absent", async () => {
    expect(await whoami(undefined, {
      ...identity({ display_name: "Name" }),
      requestInterAgentDeliveryStatus: async () => ledger,
      replyBasisMode: () => "v1",
      workTools: workTools(modes),
    })).toEqual({
      ...fallback, display_name: "Name", inter_agent_delivery: ledger, inter_agent_reply_basis: "v1", delivery_modes: modes,
    });
  });

  it("without providers it carries only config identity, state and the unknown build", async () => {
    expect(await whoami(undefined)).toEqual(fallback);
  });
});

describe("P1 display_name: source selection", () => {
  it("comes from the identity provider", async () => {
    expect((await whoami(host, identity({ display_name: "Name" }))).display_name).toBe("Name");
  });

  it("is absent when the provider is missing or rejects, even with a host value", async () => {
    expect(await whoami({ ...host, ...hostLookalikes })).not.toHaveProperty("display_name");
    const rejecting = await whoami({ ...host, ...hostLookalikes }, {
      requestSelfIdentity: async () => { throw new Error("down"); },
    });
    expect(rejecting).not.toHaveProperty("display_name");
  });
});

describe("P2 display_name: invalid-value dropping", () => {
  it("drops an invalid name from the provider", async () => {
    expect(await whoami(host, identity({ display_name: "bad\nname" }))).not.toHaveProperty("display_name");
  });
});

describe("P3 room: source selection", () => {
  it("comes from the identity provider", async () => {
    expect((await whoami(host, identity({ room: { id: "r1", name: null } }))).room).toEqual({ id: "r1", name: null });
  });

  it("is absent when the provider is missing, even with a host value", async () => {
    expect(await whoami({ ...host, ...hostLookalikes })).not.toHaveProperty("room");
  });
});

describe("P4 / P5 room: container rebuild and invalid-value dropping", () => {
  it("keeps exactly id and name", async () => {
    expect((await whoami(host, identity({ room: { id: "r1", name: "Blue", extra: "x" } }))).room)
      .toEqual({ id: "r1", name: "Blue" });
  });

  it("drops a room with a non-string id", async () => {
    expect(await whoami(host, identity({ room: { id: 1, name: null } }))).not.toHaveProperty("room");
  });
});

describe("P6 inter_agent_delivery: source selection", () => {
  it("comes from the delivery read", async () => {
    expect((await whoami(host, { requestInterAgentDeliveryStatus: async () => ledger })).inter_agent_delivery)
      .toEqual(ledger);
  });

  it("is absent when the read is missing, null or rejected, even with a host ledger", async () => {
    const snapshot = { ...host, ...hostLookalikes };
    expect(await whoami(snapshot)).not.toHaveProperty("inter_agent_delivery");
    expect(await whoami(snapshot, { requestInterAgentDeliveryStatus: async () => null }))
      .not.toHaveProperty("inter_agent_delivery");
    expect(await whoami(snapshot, { requestInterAgentDeliveryStatus: async () => { throw new Error("down"); } }))
      .not.toHaveProperty("inter_agent_delivery");
  });
});

describe("P7 / P8 inter_agent_delivery: container rebuild and invalid-value dropping", () => {
  const read = (value: unknown) => ({ requestInterAgentDeliveryStatus: async () => value as never });

  it("rebuilds the ledger and both children without unknown members", async () => {
    const delivered = {
      ...ledger, extra: "x", last_loss: { ...lastLoss, extra: "x" }, last_uncertain: { ...lastUncertain, extra: "x" },
    };
    expect((await whoami(host, read(delivered))).inter_agent_delivery)
      .toEqual({ ...ledger, last_loss: lastLoss, last_uncertain: lastUncertain });
  });

  it("drops a ledger whose acked_seq is above issued_seq", async () => {
    expect(await whoami(host, read({ issued_seq: 1, acked_seq: 2 }))).not.toHaveProperty("inter_agent_delivery");
  });
});

describe("P9 delivery_modes: source selection", () => {
  it("comes from workTools", async () => {
    expect((await whoami(host, { workTools: workTools(modes) })).delivery_modes).toEqual(modes);
  });

  it("is absent without workTools, even with a host value", async () => {
    expect(await whoami({ ...host, ...hostLookalikes })).not.toHaveProperty("delivery_modes");
  });
});

describe("P10 / P11 / P12 delivery_modes: rebuild, invalid values and the string branch", () => {
  it("keeps exactly early, yield and stage_reports", async () => {
    const declared = { version: "v1", ...modes, extra: "x" };
    expect((await whoami(host, { workTools: workTools(declared) })).delivery_modes).toEqual(modes);
  });

  it("drops an object with an out-of-domain leaf", async () => {
    expect(await whoami(host, { workTools: workTools({ ...modes, early: "bogus" }) }))
      .not.toHaveProperty("delivery_modes");
  });

  it("keeps legacy and pending, and drops another string", async () => {
    for (const value of ["legacy", "pending"]) {
      expect((await whoami(host, { workTools: workTools(value) })).delivery_modes).toBe(value);
    }
    expect(await whoami(host, { workTools: workTools("other") })).not.toHaveProperty("delivery_modes");
  });
});

describe("P13 / P14 inter_agent_reply_basis: source selection and leaf domain", () => {
  it("comes from the callback, for each of v1, legacy and pending", async () => {
    for (const value of ["v1", "legacy", "pending"] as const) {
      expect((await whoami(host, { replyBasisMode: () => value })).inter_agent_reply_basis).toBe(value);
    }
  });

  it("is absent without the callback, even with a host value", async () => {
    expect(await whoami({ ...host, ...hostLookalikes })).not.toHaveProperty("inter_agent_reply_basis");
  });

  it("drops a value outside the domain", async () => {
    expect(await whoami(host, { replyBasisMode: () => "v2" as never })).not.toHaveProperty("inter_agent_reply_basis");
  });
});

describe("H1 / H4 / H5 / H13 scalar host keys: invalid-value dropping", () => {
  for (const key of ["agent_id", "engine", "model", "effort", "cwd", "session_id", "fast_mode"]) {
    it(`${key}: an empty string and a number are absent`, async () => {
      expect(await withHost({ [key]: "" })).not.toHaveProperty(key);
      expect(await withHost({ [key]: 1 })).not.toHaveProperty(key);
    });
  }

  it("state: a number is absent", async () => {
    expect(await withHost({ state: 1 })).not.toHaveProperty("state");
  });

  it("network_access: a string is absent", async () => {
    expect(await withHost({ network_access: "true" })).not.toHaveProperty("network_access");
  });
});

describe("H2 / H3 persona: container rebuild and invalid-value dropping", () => {
  it("keeps exactly the three string leaves", async () => {
    expect((await withHost({ persona: { ...persona, personality: "secret" } })).persona).toEqual(persona);
  });

  for (const leaf of ["id", "name", "sprite_set"] as const) {
    it(`drops a non-string ${leaf} and keeps the others`, async () => {
      const { [leaf]: _dropped, ...rest } = persona;
      expect((await withHost({ persona: { ...persona, [leaf]: 1 } })).persona).toEqual(rest);
    });

    it(`drops an empty ${leaf} and keeps the others`, async () => {
      const { [leaf]: _dropped, ...rest } = persona;
      expect((await withHost({ persona: { ...persona, [leaf]: "" } })).persona).toEqual(rest);
    });
  }
});

describe("H6 / H7 / H8 provenance and mode: leaf domain", () => {
  it("model_source keeps MODEL_SOURCES and fallback, and drops another string", async () => {
    for (const value of [...MODEL_SOURCES, "fallback"]) {
      expect((await withHost({ model_source: value })).model_source).toBe(value);
    }
    expect(await withHost({ model_source: "bogus" })).not.toHaveProperty("model_source");
  });

  it("effort_source keeps MODEL_SOURCES and drops fallback", async () => {
    for (const value of MODEL_SOURCES) {
      expect((await withHost({ effort_source: value })).effort_source).toBe(value);
    }
    expect(await withHost({ effort_source: "fallback" })).not.toHaveProperty("effort_source");
  });

  it("permission_mode keeps PERMISSION_MODES and drops another string", async () => {
    for (const value of PERMISSION_MODES) {
      expect((await withHost({ permission_mode: value })).permission_mode).toBe(value);
    }
    expect(await withHost({ permission_mode: "bogus" })).not.toHaveProperty("permission_mode");
  });
});

describe("H9-H12 permission: container rebuild and leaf domains", () => {
  const base = { sandbox: "workspace-write", approval: "never" };

  it("keeps exactly the axes, with and without enforcement", async () => {
    expect((await withHost({ permission: base })).permission).toEqual(base);
    expect((await withHost({ permission: { ...base, enforcement: "mode", extra: "x" } })).permission)
      .toEqual({ ...base, enforcement: "mode" });
  });

  it("sandbox: keeps each value and drops permission for another string", async () => {
    for (const sandbox of PERMISSION_SANDBOXES) {
      expect((await withHost({ permission: { ...base, sandbox } })).permission).toEqual({ ...base, sandbox });
    }
    expect(await withHost({ permission: { ...base, sandbox: "bogus" } })).not.toHaveProperty("permission");
  });

  it("approval: keeps each value and drops permission for another string", async () => {
    for (const approval of PERMISSION_APPROVALS) {
      expect((await withHost({ permission: { ...base, approval } })).permission).toEqual({ ...base, approval });
    }
    expect(await withHost({ permission: { ...base, approval: "bogus" } })).not.toHaveProperty("permission");
  });

  it("enforcement: keeps each value and drops permission for a present other string", async () => {
    for (const enforcement of PERMISSION_ENFORCEMENTS) {
      expect((await withHost({ permission: { ...base, enforcement } })).permission)
        .toEqual({ ...base, enforcement });
    }
    expect(await withHost({ permission: { ...base, enforcement: "bogus" } })).not.toHaveProperty("permission");
  });
});

describe("H14 / H15 approval_mode: container rebuild and invalid-value dropping", () => {
  const mode = { id: "ask", name: "Ask", available: ["ask", "auto"] };

  it("keeps exactly id, name and available", async () => {
    expect((await withHost({ approval_mode: { ...mode, extra: "x" } })).approval_mode).toEqual(mode);
  });

  for (const [name, broken] of [
    ["a non-string id", { ...mode, id: 1 }],
    ["a number in available", { ...mode, available: ["ask", 1] }],
    ["a present non-string name", { ...mode, name: 1 }],
  ] as const) {
    it(`drops the field for ${name}`, async () => {
      expect(await withHost({ approval_mode: broken })).not.toHaveProperty("approval_mode");
    });
  }
});

describe("H16-H21 context, rate_limits and build: container rebuild and invalid-value dropping", () => {
  it("context keeps exactly the three numbers and drops a non-number", async () => {
    const context = { used_tokens: 1, max_tokens: 10, used_percentage: 10 };
    expect((await withHost({ context: { ...context, extra: 1 } })).context).toEqual(context);
    expect(await withHost({ context: { ...context, max_tokens: "10" } })).not.toHaveProperty("context");
  });

  it("rate_limits rebuilds a window and drops a malformed one", async () => {
    const window = { status: "allowed", utilization: 0.2, resets_at: 1797048000 };
    expect((await withHost({ rate_limits: { seven_day: { ...window, extra: 1 } } })).rate_limits)
      .toEqual({ seven_day: window });
    expect((await withHost({ rate_limits: { seven_day: window, five_hour: { ...window, utilization: "x" } } }))
      .rate_limits).toEqual({ seven_day: window });
  });

  it("build keeps exactly the identity leaves and falls back to the unknown identity", async () => {
    expect((await withHost({ build: { ...build, extra: "x" } })).build).toEqual(build);
    expect((await withHost({ build: { ...build, revision: "not-a-sha" } })).build).toEqual(unknownBuild);
  });
});
