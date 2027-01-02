import "../../../scripts/test/fixtures/test-isolation.mjs";
import { describe, expect, it } from "vitest";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { Envelope, WrapperConfig } from "@kaoiro/agent-common";
import { AgentHost } from "../src/host.js";
import type { AgentHostOptions } from "../src/host.js";
import { parseProbeStdout } from "../src/probe-client.js";
import type { ProbeRateLimits } from "../src/probe-client.js";

// Issue #1090: per-model weekly windows (`model_scoped`) published as
// `seven_day_<name>` next to the all-models `seven_day`.

const config: WrapperConfig = {
  agent_id: "test.agent",
  persona: { id: "p", name: "P", sprite_set: "p" },
  display_name: "P",
  server_url: "ws://localhost:4000/wrapper",
};

const RESET_A = "2026-12-14T00:00:00Z";
const RESET_A_SEC = 1797206400;
const RESET_B = "2026-12-21T00:00:00Z";
const RESET_B_SEC = 1797811200;

type Windows = Record<
  string,
  { status?: string; utilization?: number; resets_at?: number }
>;

const row = (
  display_name: string,
  utilization: number | null = 5,
  resets_at: string | null = RESET_A,
) => ({ display_name, utilization, resets_at });

interface Driver {
  host: AgentHost;
  usageOptions: unknown[];
  /** Delivers one live `/usage` reply through the refresh that follows a
   *  rate-limit event, and waits until the host has applied it. */
  native(rateLimits: Record<string, unknown>): Promise<void>;
  /** Delivers one rate-limit event; its refresh gets no usage reply. */
  event(info: Record<string, unknown>): Promise<void>;
  /** Runs the startup probe with this reading. */
  probe(rateLimits: ProbeRateLimits): Promise<void>;
  windows(): Windows;
  close(): Promise<void>;
}

function driver(): Driver {
  const inbox: SDKMessage[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  const replies: unknown[] = [];
  const usageOptions: unknown[] = [];
  let answered: (() => void) | undefined;
  let probeReading: ProbeRateLimits | undefined;
  async function* stream(): AsyncGenerator<SDKMessage, void> {
    for (;;) {
      const next = inbox.shift();
      if (next !== undefined) {
        yield next;
        continue;
      }
      if (closed) return;
      await new Promise<void>((resolve) => { wake = resolve; });
    }
  }
  const push = (message: SDKMessage): void => {
    inbox.push(message);
    const resume = wake;
    wake = undefined;
    resume?.();
  };
  const host = new AgentHost(config, {
    onState: () => {},
    queryFn: (() =>
      Object.assign(stream(), {
        interrupt: async () => {},
        usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async (
          options: unknown,
        ) => {
          usageOptions.push(options);
          const reply = replies.shift();
          answered?.();
          return reply;
        },
      })) as unknown as NonNullable<AgentHostOptions["queryFn"]>,
    probeFn: async () => ({
      ok: true,
      models: [],
      elapsed_ms: 1,
      ...(probeReading === undefined ? {} : { rate_limits: probeReading }),
    }),
    now: () => "T",
  });
  const running = host.run();
  const deliver = async (info: Record<string, unknown>): Promise<void> => {
    const called = new Promise<void>((resolve) => { answered = resolve; });
    push({ type: "rate_limit_event", rate_limit_info: info } as unknown as SDKMessage);
    await called;
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  return {
    host,
    usageOptions,
    native: async (rateLimits) => {
      replies.push({ rate_limits_available: true, rate_limits: rateLimits });
      await deliver({ status: "allowed", rateLimitType: "five_hour" });
    },
    event: async (info) => {
      replies.push(undefined);
      await deliver(info);
    },
    probe: async (rateLimits) => {
      probeReading = rateLimits;
      await host.probeRateLimits();
    },
    windows: () => (host.statusSnapshot().rate_limits ?? {}) as Windows,
    close: async () => {
      closed = true;
      wake?.();
      await running;
    },
  };
}

async function withDriver(body: (d: Driver) => Promise<void>): Promise<void> {
  const d = driver();
  try {
    await body(d);
  } finally {
    await d.close();
  }
}

describe("seven_day_overage_included events (W1)", () => {
  it.each([
    ["seven_day first", ["seven_day", "seven_day_overage_included"]],
    ["overage first", ["seven_day_overage_included", "seven_day"]],
  ])("keep the all-models seven_day value (%s)", async (_label, order) => {
    await withDriver(async (d) => {
      const events: Record<string, Record<string, unknown>> = {
        seven_day: {
          status: "allowed", rateLimitType: "seven_day",
          utilization: 0.18, resetsAt: RESET_A_SEC,
        },
        seven_day_overage_included: {
          status: "allowed_warning", rateLimitType: "seven_day_overage_included",
          utilization: 0.05, resetsAt: RESET_B_SEC,
        },
      };
      for (const type of order) await d.event(events[type]!);
      expect(d.windows().seven_day).toEqual({
        status: "allowed", utilization: 0.18, resets_at: RESET_A_SEC,
      });
      expect(d.windows()).not.toHaveProperty("seven_day_overage_included");
    });
  });
});

describe("usage refresh options (W6)", () => {
  it("asks for the reply without the local behaviors scan", async () => {
    await withDriver(async (d) => {
      await d.native({ seven_day: { utilization: 18, resets_at: RESET_A } });
      expect(d.usageOptions).toEqual([{ skipBehaviors: true }]);
    });
  });
});

describe("probe precedence (W3 rule 5, W4)", () => {
  it("a late probe after a native seven_day event supplies the scoped window only", async () => {
    await withDriver(async (d) => {
      await d.event({
        status: "allowed", rateLimitType: "seven_day",
        utilization: 0.31, resetsAt: RESET_A_SEC,
      });
      await d.probe({
        seven_day: { utilization: 7, resets_at: RESET_B },
        model_scoped: [row("Fable", 6)],
      });
      expect(d.windows().seven_day).toEqual({
        status: "allowed", utilization: 0.31, resets_at: RESET_A_SEC,
      });
      expect(d.windows().seven_day_fable).toEqual({
        utilization: 0.06, resets_at: RESET_A_SEC,
      });
    });
  });

  it.each(["native first", "probe first"])(
    "a native reply listing only another model leaves Fable to the probe (%s)",
    async (order) => {
      await withDriver(async (d) => {
        const native = () => d.native({ model_scoped: [row("Zeta", 3)] });
        const probe = () => d.probe({ model_scoped: [row("Fable", 6)] });
        if (order === "native first") { await native(); await probe(); }
        else { await probe(); await native(); }
        expect(d.windows().seven_day_fable?.utilization).toBe(0.06);
        expect(d.windows().seven_day_zeta?.utilization).toBe(0.03);
      });
    },
  );

  it.each(["native first", "probe first"])(
    "a native Fable row wins over the probe (%s)",
    async (order) => {
      await withDriver(async (d) => {
        const native = () => d.native({ model_scoped: [row("Fable", 5)] });
        const probe = () => d.probe({ model_scoped: [row("Fable", 6)] });
        if (order === "native first") { await native(); await probe(); }
        else { await probe(); await native(); }
        expect(d.windows().seven_day_fable?.utilization).toBe(0.05);
      });
    },
  );

  it("an explicitly empty native array blocks a later probe row", async () => {
    await withDriver(async (d) => {
      await d.native({ model_scoped: [] });
      await d.probe({ model_scoped: [row("Fable", 6)] });
      expect(d.windows()).not.toHaveProperty("seven_day_fable");
    });
  });

  it("a non-empty native array with no usable row does not block the probe", async () => {
    await withDriver(async (d) => {
      await d.native({ model_scoped: [row("Model A", 9), row("Fable", null, null)] });
      await d.probe({ model_scoped: [row("Fable", 6)] });
      expect(d.windows().seven_day_fable?.utilization).toBe(0.06);
    });
  });
});

describe("removal and updates (W3 rules 3 and 4)", () => {
  it("only an explicitly empty native array removes scoped keys, never event-owned ones", async () => {
    await withDriver(async (d) => {
      await d.native({ model_scoped: [row("Fable", 5)] });
      await d.event({
        status: "allowed", rateLimitType: "seven_day_opus",
        utilization: 0.4, resetsAt: RESET_A_SEC,
      });
      await d.native({ model_scoped: [] });
      expect(d.windows()).not.toHaveProperty("seven_day_fable");
      expect(d.windows().seven_day_opus).toEqual({
        status: "allowed", utilization: 0.4, resets_at: RESET_A_SEC,
      });
    });
  });

  it("an absent array or a reply without Fable keeps the known Fable value", async () => {
    await withDriver(async (d) => {
      await d.native({ model_scoped: [row("Fable", 5)] });
      await d.native({ seven_day: { utilization: 18, resets_at: RESET_A } });
      expect(d.windows().seven_day_fable?.utilization).toBe(0.05);
      await d.native({ model_scoped: [row("Zeta", 3)] });
      expect(d.windows().seven_day_fable?.utilization).toBe(0.05);
      expect(d.windows().seven_day_zeta?.utilization).toBe(0.03);
    });
  });

  it("a new reset without utilization does not carry the old period's value", async () => {
    await withDriver(async (d) => {
      await d.native({ model_scoped: [row("Fable", 5, RESET_A)] });
      await d.native({ model_scoped: [row("Fable", null, RESET_B)] });
      expect(d.windows().seven_day_fable).toEqual({ resets_at: RESET_B_SEC });
    });
  });

  it("a native row that leaves one field out keeps the known one", async () => {
    await withDriver(async (d) => {
      await d.native({ model_scoped: [row("Fable", 5)] });
      await d.native({ model_scoped: [row("Fable", null)] });
      expect(d.windows().seven_day_fable).toEqual({ utilization: 0.05, resets_at: RESET_A_SEC });
      await d.native({ model_scoped: [row("Fable", 6, null)] });
      expect(d.windows().seven_day_fable).toEqual({ utilization: 0.06, resets_at: RESET_A_SEC });
    });
  });
});

describe("keys and identity (W3 rules 1 and 2)", () => {
  it("skips rejected names and applies the valid sibling", async () => {
    await withDriver(async (d) => {
      await d.event({
        status: "allowed", rateLimitType: "seven_day_opus",
        utilization: 0.4, resetsAt: RESET_A_SEC,
      });
      await d.native({
        model_scoped: [
          row("Model A", 11),
          row("Model-A", 12),
          row("Abcdefghijklmnopqrstuvw", 13),
          row("Opus", 90),
          row("Abcdefghijklmnopqrstuv", 14),
          row("Fable", 5),
        ],
      });
      expect(Object.keys(d.windows()).sort()).toEqual([
        "five_hour",
        "seven_day_abcdefghijklmnopqrstuv",
        "seven_day_fable",
        "seven_day_opus",
      ]);
      expect(d.windows().seven_day_opus?.utilization).toBe(0.4);
    });
  });

  it("a second spelling hides the key for the wrapper lifetime", async () => {
    await withDriver(async (d) => {
      await d.native({ model_scoped: [row("Fable", 5), row("Zeta", 3)] });
      await d.native({ model_scoped: [row("FABLE", 7)] });
      expect(d.windows()).not.toHaveProperty("seven_day_fable");
      await d.native({ model_scoped: [row("Fable", 8)] });
      await d.native({ model_scoped: [] });
      await d.native({ model_scoped: [row("Fable", 9)] });
      expect(d.windows()).not.toHaveProperty("seven_day_fable");
    });
  });

  it("keeps an unrelated key when another key becomes ambiguous", async () => {
    await withDriver(async (d) => {
      await d.native({ model_scoped: [row("Fable", 5), row("Zeta", 3)] });
      await d.native({ model_scoped: [row("FABLE", 7)] });
      await d.native({ model_scoped: [row("Fable", 8)] });
      expect(d.windows()).not.toHaveProperty("seven_day_fable");
      expect(d.windows().seven_day_zeta?.utilization).toBe(0.03);
    });
  });

  it("two rows for one key in the same reply hide the key", async () => {
    await withDriver(async (d) => {
      await d.native({ model_scoped: [row("Fable", 5), row("FABLE", 6)] });
      expect(d.windows()).not.toHaveProperty("seven_day_fable");
      await d.native({ model_scoped: [row("Fable", 8)] });
      expect(d.windows()).not.toHaveProperty("seven_day_fable");
    });
  });

  it.each(["native first", "probe first"])(
    "a native and a probe spelling conflict hides the key (%s)",
    async (order) => {
      await withDriver(async (d) => {
        const native = () => d.native({ model_scoped: [row("Fable", 5)] });
        const probe = () => d.probe({ model_scoped: [row("FABLE", 6)] });
        if (order === "native first") { await native(); await probe(); }
        else { await probe(); await native(); }
        expect(d.windows()).not.toHaveProperty("seven_day_fable");
        await d.native({ model_scoped: [row("Fable", 8)] });
        expect(d.windows()).not.toHaveProperty("seven_day_fable");
      });
    },
  );
});

describe("startup probe decoding (W2)", () => {
  it.each([
    ["success", { ok: true, models: [{ value: "sonnet", display_name: "Sonnet", description: "" }] }],
    ["failure", { ok: false, reason: "timeout" }],
  ])("a scoped-only %s result reaches the snapshot and the envelope", async (_label, shape) => {
    const envs: Envelope[] = [];
    const serialized = JSON.stringify({
      ...shape,
      rate_limits: {
        five_hour: null,
        seven_day: null,
        model_scoped: [row("Fable", 6), { display_name: "Zeta", utilization: "x", resets_at: null }],
      },
    });
    const host = new AgentHost(config, {
      onState: (event) => envs.push(event),
      probeFn: async () => parseProbeStdout(serialized)!,
      now: () => "T",
    });
    await host.probeRateLimits();
    const expected = { seven_day_fable: { utilization: 0.06, resets_at: RESET_A_SEC } };
    expect(host.statusSnapshot().rate_limits).toEqual(expected);
    expect(envs.at(-1)?.ext.rate_limits).toEqual(expected);
  });
});
