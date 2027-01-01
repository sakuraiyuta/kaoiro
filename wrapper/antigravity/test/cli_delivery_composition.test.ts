import "../../../scripts/test/fixtures/test-isolation.mjs";
import { describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Envelope, ToolDescriptor, WrapperConfig } from "@kaoiro/agent-common";
import { writeFakeAgy } from "./fake_agy_executable.js";
import { runAntigravityCli } from "../src/cli.js";
import { AntigravityHost } from "../src/host.js";

const config: WrapperConfig = {
  agent_id: "self.agent",
  persona: { id: "p", name: "P", sprite_set: "p" },
  display_name: "P",
  server_url: "ws://localhost:4000/wrapper",
};

function inbound(deliverySeq: number, turnNumber: number, body = "hello"): Envelope {
  return {
    version: "0",
    agent_id: "peer.agent",
    persona: { id: "peer", name: "Peer", sprite_set: "peer" },
    display_name: "Peer",
    ts: "2026-09-10T00:00:00Z",
    type: "inter_agent_message",
    state: "thinking",
    payload: {
      to: config.agent_id,
      conversation_id: `c-${deliverySeq}`,
      turn_number: turnNumber,
      kind: "inform",
      body,
      meta: { done: false, propose_next: "" },
      owner: { kind: "user", id: "operator" },
    },
    ext: {},
    delivery_seq: deliverySeq,
  } as unknown as Envelope;
}

describe("Antigravity CLI delivery composition", () => {
  it.each([false, true])("keeps the shared root failure contract; accepted reply=%s", async reply => {
    let linkOptions!: Record<string, any>, hostOptions!: Record<string, any>, token: string | null = null;
    const sends: Envelope[] = [];
    let finish!: () => void, ready!: () => void, endTurn!: () => void;
    const finished = new Promise<void>(resolve => { finish = resolve; });
    const started = new Promise<void>(resolve => { ready = resolve; });
    const turnEnded = new Promise<void>(resolve => { endTurn = resolve; });
    const link = { close: () => {}, send: () => {},
      noticeAttributionMode: () => "v1", acknowledgeInterAgentDelivery: () => {},
      sendInterAgent: async (envelope: Envelope) => { sends.push(envelope); return { kind: "accepted", stamp: null }; } };
    const host = { state: "thinking", statusExtSnapshot: () => ({}), activeInterAgentTurnToken: () => token,
      run: async () => { ready(); await finished; },
      send: async (_text: string, _attachments: unknown, conversationIds: readonly string[], turnToken: string) => {
        hostOptions.prepareInput(turnToken);
        token = turnToken; hostOptions.onTurnStart({ turnToken, conversationIds });
        if (reply) {
          const descriptor = hostOptions.toolDescriptors.find((tool: { name: string }) => tool.name === "send_to_agent");
          const signal = new AbortController().signal;
          const result = await descriptor.handler({ to: "peer.agent", conversation_id: conversationIds[0], kind: "response", body: "ANSWER" }, { signal, origin: { token: turnToken, signal } });
          expect(result.isError).toBeFalsy();
        }
        hostOptions.onTurnEnd({ turnToken, conversationIds, error: { reason: "api_error" } });
        hostOptions.onTurnBoundary({ turnToken });
        endTurn();
      },
    };
    const signals = process.listeners("SIGINT");
    const running = runAntigravityCli({
      parseCliArgs: () => ({ configPath: "test" }), loadConfig: () => ({ ...config }),
      createServerLink: (_url, _id, options) => {
        linkOptions = options as unknown as Record<string, any>;
        options.onReplyBasisMode?.("legacy");
        queueMicrotask(() => options.onPersonaPrompt?.("PERSONA")); return link as never;
      }, createHost: (_config, options) => { hostOptions = options as unknown as Record<string, any>; return host as never; },
    });
    try {
      await started;
      await linkOptions.onInterAgentMessage(inbound(1, 1));
      await vi.waitFor(() => expect(token).not.toBeNull());
      await turnEnded;
      await vi.waitFor(() => expect(sends).toHaveLength(1));
      if (reply) expect((sends[0]!.payload as any).error).toBeUndefined();
      if (!reply) expect((sends[0]!.payload as any).error).toMatchObject({ code: "api_error" });
      if (!reply) expect((sends[0]!.payload as any).error.affected_deliveries).toBeUndefined();
    } finally {
      finish(); await running;
      for (const listener of process.listeners("SIGINT")) if (!signals.includes(listener)) process.removeListener("SIGINT", listener);
    }
  });

  it("drains work notices received before host construction through the instruction chain", async () => {
    const sends: string[] = [];
    let linkOptions!: Record<string, any>;
    let finishHost!: () => void;
    const finished = new Promise<void>(resolve => { finishHost = resolve; });
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    let running: Promise<void> | undefined;
    const notice = {
      version: "0",
      op: "assign",
      reason: "assignment_created",
      work: { work_id: "wrk_1" },
    };
    const link = {
      close: () => {},
      send: () => {},
      reportDisconnectIntent: async () => true,
    };
    const host = {
      state: "idle",
      statusExtSnapshot: () => ({}),
      activeInterAgentTurnToken: () => null,
      requestInterruptForTurn: () => true,
      failStopTurnForWatchdog: () => true,
      failStopForWatchdogAttributionUnknown: () => true,
      send: async (text: string) => { sends.push(text); },
      run: async () => { started(); await finished; },
    };
    running = runAntigravityCli({
      parseCliArgs: () => ({ configPath: "test" }),
      loadConfig: () => ({ ...config }),
      createServerLink: (_url, _agentId, options) => {
        linkOptions = options as unknown as Record<string, any>;
        options.onWorkNotice?.(notice as never);
        queueMicrotask(() => options.onPersonaPrompt?.("system prompt"));
        return link as never;
      },
      createHost: () => host as never,
    });

    try {
      await ready;
      await vi.waitFor(() => expect(sends).toHaveLength(1));
      expect(sends[0]).toContain("Work notice:");
      expect(sends[0]).toContain("assignment_created");
      expect(linkOptions.onWorkNotice).toBeTypeOf("function");
    } finally {
      finishHost();
      await running;
    }
  });

  it("connects the server handler, agy turn start, token, and delivery acknowledgement", async () => {
    const acknowledgements: number[] = [];
    const disconnectReasons: string[] = [];
    const sends: Array<{ text: string; conversationIds: readonly string[]; turnToken: string }> = [];
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    let linkOptions!: Record<string, any>;
    let hostOptions!: Record<string, any>;
    const link = {
      close: () => {},
      send: () => {},
      reportDisconnectIntent: async (reason: string) => {
        disconnectReasons.push(reason);
        return true;
      },
      acknowledgeInterAgentDelivery: (sequence: number) => acknowledgements.push(sequence),
    };
    let startHost!: () => void;
    let finishHost!: () => void;
    const ready = new Promise<void>((resolve) => { startHost = resolve; });
    const finished = new Promise<void>((resolve) => { finishHost = resolve; });
    let running: Promise<void> | undefined;
    const host = {
      state: "idle",
      statusExtSnapshot: () => ({}),
      activeInterAgentTurnToken: () => null,
      requestInterruptForTurn: () => true,
      failStopTurnForWatchdog: () => true,
      failStopForWatchdogAttributionUnknown: () => true,
      run: async () => { startHost(); await finished; },
      send: async (
        text: string,
        _attachments: unknown,
        conversationIds: readonly string[],
        turnToken: string,
      ) => {
        sends.push({ text, conversationIds, turnToken });
        // Queue admission must not acknowledge delivery. The child-spawn boundary does.
        expect(acknowledgements).toEqual([2]);
        hostOptions.onTurnStart({ turnToken, conversationIds });
        hostOptions.onTurnEnd({ turnToken, conversationIds });
        hostOptions.onTurnBoundary({ turnToken });
      },
    };

    try {
      running = runAntigravityCli({
        parseCliArgs: () => ({ configPath: "test" }),
        loadConfig: () => ({ ...config }),
        createServerLink: (_url, _agentId, options) => {
          linkOptions = options as unknown as Record<string, any>;
          queueMicrotask(() => options.onPersonaPrompt?.("system prompt"));
          return link as never;
        },
        createHost: (_config, options) => {
          hostOptions = options as unknown as Record<string, any>;
          return host as never;
        },
      });
      await ready;
      expect(hostOptions.prepareInput).toBeTypeOf("function");

      (linkOptions.onInterAgentDeliveryStatus as (status: { acked_seq: number }) => void)({
        acked_seq: 1,
      });
      // A stale delivery is intentionally non-injected and therefore acked immediately.
      await (linkOptions.onInterAgentMessage as (envelope: Envelope) => Promise<void>)(
        inbound(2, 0),
      );
      expect(acknowledgements).toEqual([2]);
      expect(sends).toEqual([]);

      await (linkOptions.onInterAgentMessage as (envelope: Envelope) => Promise<void>)(
        inbound(3, 1, "INBOUND_BODY_SENTINEL"),
      );
      await vi.waitFor(() => expect(acknowledgements).toEqual([2, 3]));
      expect(sends).toEqual([
        expect.objectContaining({
          text: expect.stringContaining("INBOUND_BODY_SENTINEL"),
          conversationIds: ["c-3"],
          turnToken: expect.any(String),
        }),
      ]);
      expect(stderr.mock.calls.map(([line]) => String(line))).toContainEqual(
        expect.stringMatching(/^\[kaoiro\]\[antigravity-lifecycle\] .*"event":"turn_start"/),
      );
    } finally {
      finishHost();
      await running;
      stderr.mockRestore();
    }
    expect(disconnectReasons).toEqual(["stop"]);
  });

  it("issue #1005: a server batch above 10 drops a closed interior item, keeps order and acks once", async () => {
    const acknowledgements: number[] = [];
    const inputs: Array<{ text: string; conversationIds: readonly string[]; turnToken: string }> = [];
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    let linkOptions!: Record<string, any>;
    let hostOptions!: Record<string, any>;
    let active: string | null = null;
    let holdStart = false;
    const held: string[] = [];
    const start = (turnToken: string) => {
      const prepared = hostOptions.prepareInput(turnToken);
      if (prepared === null || prepared === undefined) return;
      inputs.push({ text: prepared.text, conversationIds: prepared.conversationIds, turnToken });
      active = turnToken;
      hostOptions.onTurnStart({ turnToken, conversationIds: prepared.conversationIds });
    };
    const link = {
      close: () => {}, send: () => {}, reportDisconnectIntent: async () => true,
      acknowledgeInterAgentDelivery: (sequence: number) => acknowledgements.push(sequence),
    };
    let startHost!: () => void;
    let finishHost!: () => void;
    const ready = new Promise<void>((resolve) => { startHost = resolve; });
    const finished = new Promise<void>((resolve) => { finishHost = resolve; });
    const host = {
      state: "idle", statusExtSnapshot: () => ({}),
      activeInterAgentTurnToken: () => active,
      requestInterruptForTurn: () => true, failStopTurnForWatchdog: () => true,
      failStopForWatchdogAttributionUnknown: () => true,
      run: async () => { startHost(); await finished; },
      send: async (_text: string, _attachments: unknown, _cids: readonly string[], turnToken: string) => {
        if (holdStart) { held.push(turnToken); return; }
        start(turnToken);
      },
    };
    const notice = (seq: number, cid: string, body: string): Envelope => {
      const envelope = inbound(seq, 0, body) as any;
      envelope.agent_id = "server";
      envelope.payload.conversation_id = cid;
      return envelope as Envelope;
    };
    let running: Promise<void> | undefined;
    try {
      running = runAntigravityCli({
        parseCliArgs: () => ({ configPath: "test" }),
        loadConfig: () => ({ ...config }),
        createServerLink: (_url, _agentId, options) => {
          linkOptions = options as unknown as Record<string, any>;
          queueMicrotask(() => options.onPersonaPrompt?.("system prompt"));
          return link as never;
        },
        createHost: (_config, options) => {
          hostOptions = options as unknown as Record<string, any>;
          return host as never;
        },
      });
      await ready;
      linkOptions.onInterAgentDeliveryStatus({ acked_seq: 0 });
      await linkOptions.onInterAgentMessage(notice(1, "server-0", "first notice"));
      await vi.waitFor(() => expect(inputs).toHaveLength(1));
      const first = inputs[0]!;
      for (let i = 1; i <= 12; i++) {
        const queued = notice(i + 1, `server-${i}`, `notice ${i}`);
        if (i === 7) (queued.payload as any).error = { code: "delivery_lost", message: "notice 7 lost" };
        await linkOptions.onInterAgentMessage(queued);
      }
      const closure = notice(14, "server-5", "conversation closed: done");
      closure.payload.kind = "done";
      (closure.payload as any).meta = { done: true, propose_next: "" };
      await linkOptions.onInterAgentMessage(closure);
      expect(inputs).toHaveLength(1);
      expect(Math.max(...acknowledgements)).toBe(1);

      active = null;
      holdStart = true;
      hostOptions.onTurnEnd({ turnToken: first.turnToken, conversationIds: first.conversationIds });
      hostOptions.onTurnBoundary({ turnToken: first.turnToken });
      await vi.waitFor(() => expect(held).toHaveLength(1));
      // Queued in the host but not started: no ack yet.
      expect(Math.max(...acknowledgements)).toBe(1);
      start(held[0]!);
      await vi.waitFor(() => expect(inputs).toHaveLength(2));
      const second = inputs[1]!;
      const order = [1, 2, 3, 4, 6, 7, 8, 9, 10, 11, 12];
      expect(second.conversationIds).toEqual(order.map(i => `server-${i}`));
      const positions = order.map(i => second.text.indexOf(`conversation_id=server-${i},`));
      expect(positions.every(position => position >= 0)).toBe(true);
      expect([...positions].sort((a, b) => a - b)).toEqual(positions);
      expect(second.text).toContain("notice 7 lost");
      await vi.waitFor(() => expect(Math.max(...acknowledgements)).toBe(14));
    } finally {
      finishHost();
      await running;
      stderr.mockRestore();
    }
  });

  /** Runs the production CLI against a link that reports a delivery identity.
   *  `incarnation: null` models a detected disconnect. */
  async function startWithDeliveryIdentity() {
    const acknowledgements: number[] = [];
    const turnStarts: string[] = [];
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const state = { incarnation: "old" as string | null, holdTurn: null as Promise<void> | null };
    let linkOptions!: Record<string, any>;
    let hostOptions!: Record<string, any>;
    const link = {
      close: () => {},
      send: () => {},
      reportDisconnectIntent: async () => true,
      acknowledgeInterAgentDelivery: (sequence: number) => acknowledgements.push(sequence),
      deliveryIncarnation: () => state.incarnation,
      deliveryGeneration: () => "generation",
    };
    let startHost!: () => void;
    let finishHost!: () => void;
    const ready = new Promise<void>((resolve) => { startHost = resolve; });
    const finished = new Promise<void>((resolve) => { finishHost = resolve; });
    const host = {
      state: "idle",
      statusExtSnapshot: () => ({}),
      activeInterAgentTurnToken: () => null,
      requestInterruptForTurn: () => true,
      failStopTurnForWatchdog: () => true,
      failStopForWatchdogAttributionUnknown: () => true,
      run: async () => { startHost(); await finished; },
      send: async (
        _text: string,
        _attachments: unknown,
        conversationIds: readonly string[],
        turnToken: string,
      ) => {
        await state.holdTurn;
        hostOptions.onTurnStart({ turnToken, conversationIds });
        turnStarts.push(turnToken);
        hostOptions.onTurnEnd({ turnToken, conversationIds });
        hostOptions.onTurnBoundary({ turnToken });
      },
    };
    const running = runAntigravityCli({
      parseCliArgs: () => ({ configPath: "test" }),
      loadConfig: () => ({ ...config }),
      createServerLink: (_url, _agentId, options) => {
        linkOptions = options as unknown as Record<string, any>;
        queueMicrotask(() => options.onPersonaPrompt?.("system prompt"));
        return link as never;
      },
      createHost: (_config, options) => {
        hostOptions = options as unknown as Record<string, any>;
        return host as never;
      },
    });
    await ready;
    return {
      acknowledgements,
      turnStarts,
      state,
      deliver: (envelope: Envelope) =>
        (linkOptions.onInterAgentMessage as (envelope: Envelope) => Promise<void>)(envelope),
      status: (ackedSeq: number) =>
        (linkOptions.onInterAgentDeliveryStatus as (status: { acked_seq: number }) => void)({
          acked_seq: ackedSeq,
        }),
      stop: async () => {
        finishHost();
        await running;
        stderr.mockRestore();
      },
    };
  }

  function heldTurn(): { held: Promise<void>; release: () => void } {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    return { held, release };
  }

  it("acknowledges a new delivery incarnation's sequence space from 1", async () => {
    const cli = await startWithDeliveryIdentity();
    try {
      cli.status(2);
      await cli.deliver(inbound(3, 1));
      await vi.waitFor(() => expect(cli.acknowledgements).toEqual([3]));

      // The server lost its ledger entry: a new incarnation restarts at 0.
      cli.state.incarnation = "new";
      cli.status(0);
      await cli.deliver(inbound(1, 1));
      await vi.waitFor(() => expect(cli.acknowledgements).toEqual([3, 1]));
    } finally {
      await cli.stop();
    }
  });

  it("does not acknowledge an input received under a replaced delivery identity", async () => {
    const cli = await startWithDeliveryIdentity();
    const turn = heldTurn();
    try {
      cli.status(2);
      cli.state.holdTurn = turn.held;
      await cli.deliver(inbound(3, 1));

      // The new incarnation continues the sequence and still reports 3 as
      // unacknowledged, so only the identity fence can withhold the ACK.
      cli.state.incarnation = "new";
      cli.status(2);
      turn.release();
      await vi.waitFor(() => expect(cli.turnStarts).toHaveLength(1));
      expect(cli.acknowledgements).toEqual([]);
    } finally {
      turn.release();
      await cli.stop();
    }
  });

  it("holds a completion made while disconnected and sends it once after a same-identity rejoin", async () => {
    const cli = await startWithDeliveryIdentity();
    const turn = heldTurn();
    try {
      cli.status(2);
      cli.state.holdTurn = turn.held;
      await cli.deliver(inbound(3, 1));

      cli.state.incarnation = null;
      turn.release();
      await vi.waitFor(() => expect(cli.turnStarts).toHaveLength(1));
      expect(cli.acknowledgements).toEqual([]);

      cli.state.incarnation = "old";
      cli.status(2);
      await vi.waitFor(() => expect(cli.acknowledgements).toEqual([3]));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(cli.acknowledgements).toEqual([3]);
    } finally {
      turn.release();
      await cli.stop();
    }
  });

  it("runs an inbound delivery through the production default CLI and host to an agy child", async () => {
    const root = mkdtempSync(join(tmpdir(), "kaoiro-agy-inbound-default-"));
    const executable = writeFakeAgy(root);
    const configPath = join(root, "wrapper.config.json");
    writeFileSync(configPath, JSON.stringify({
      ...config,
      antigravity_cli_path: executable,
      antigravity_probe_timeout_ms: 45_000,
    }));
    const acknowledgements: number[] = [];
    let options!: Record<string, any>;
    let host: { close(): void } | undefined;
    let resultSeen!: () => void;
    const result = new Promise<void>((resolve) => { resultSeen = resolve; });

    try {
      const run = runAntigravityCli({
        parseCliArgs: () => ({ configPath }),
        onHostCreated: (created) => {
          host = created;
          queueMicrotask(() => {
            void (options.onInterAgentMessage as (envelope: Envelope) => Promise<void>)(
              inbound(1, 1, "DEFAULT_COMPOSITION_SENTINEL"),
            );
          });
        },
        createServerLink: (_url, _agentId, createdOptions) => {
          options = createdOptions as unknown as Record<string, any>;
          queueMicrotask(() => {
            options.onPersonaPrompt("persona");
            options.onInterAgentDeliveryStatus({ acked_seq: 0 });
          });
          return {
            close: () => {},
            setSessionId: () => {},
            acknowledgeInterAgentDelivery: (sequence: number) => acknowledgements.push(sequence),
            send: (envelope: Envelope) => {
              if (envelope.type === "result") resultSeen();
            },
          } as never;
        },
      });

      await result;
      host?.close();
      await run;
      expect(acknowledgements).toEqual([1]);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("acknowledges a caught fatal disconnect intent before closing the link", async () => {
    const events: string[] = [];

    await expect(runAntigravityCli({
      parseCliArgs: () => ({ configPath: "test" }),
      loadConfig: () => ({ ...config }),
      createServerLink: (_url, _agentId, options) => {
        queueMicrotask(() => options.onPersonaPrompt?.("system prompt"));
        return {
          close: () => events.push("close"),
          send: () => {},
          reportDisconnectIntent: async (reason: string) => {
            events.push(`intent:${reason}`);
            return true;
          },
        } as never;
      },
      createHost: () => ({
        state: "idle",
        statusExtSnapshot: () => ({}),
        run: async () => { throw new Error("caught fatal"); },
      }) as never,
    })).rejects.toThrow("caught fatal");

    expect(events).toEqual(["intent:crash", "close"]);
  });
});

it("retires a sync-failed batch without ACK or peer notice and resumes ACKs at the next input",async()=>{
  let options:any,hostOptions:any,finish!:()=>void,ready!:()=>void,turn=0;
  const done=new Promise<void>(r=>{finish=r;}), started=new Promise<void>(r=>{ready=r;});
  const retired:Envelope[]=[],notices:Envelope[]=[],acks:number[]=[];
  const signals=process.listeners("SIGINT");
  const link={close:()=>{},send:(e:Envelope)=>{if(e.type==="inter_agent_message")notices.push(e);},noticeAttributionMode:()=>"v1",deliveryIncarnation:()=>"i",deliveryGeneration:()=>"g",acknowledgeInterAgentDelivery:(seq:number)=>acks.push(seq),retireInterAgentDeliveries:(items:Envelope[])=>{retired.push(...items);options.onInterAgentDeliveryStatus({issued_seq:1,acked_seq:1});return true;}};
  const host={state:"waiting_input",statusExtSnapshot:()=>({}),activeInterAgentTurnToken:()=>null,run:async()=>{ready();await done;},send:async(_text:string,_ids:unknown,conversationIds:string[],turnToken:string)=>{
    if(turn++===0)hostOptions.onTurnEnd({turnToken,conversationIds,error:{reason:"permission_sync_timeout"}});
    else {hostOptions.onTurnStart({turnToken,conversationIds});hostOptions.onTurnEnd({turnToken,conversationIds});}hostOptions.onTurnBoundary({turnToken});}};
  const running=runAntigravityCli({parseCliArgs:()=>({configPath:"test"}),loadConfig:()=>({...config}),createServerLink:(_u,_id,opts)=>{options=opts;queueMicrotask(()=>{opts.onPersonaPrompt?.("persona");opts.onInterAgentDeliveryStatus?.({issued_seq:0,acked_seq:0});});return link as never;},createHost:(_cfg,opts)=>{hostOptions=opts;return host as never;}});
  try{await started;options.onInterAgentMessage(inbound(1,1));await vi.waitFor(()=>expect(retired).toHaveLength(1));expect(acks).toEqual([]);expect(notices).toEqual([]);
    options.onInterAgentMessage(inbound(2,1));await vi.waitFor(()=>expect(acks).toEqual([2]));
  }finally{finish();await running;for(const listener of process.listeners("SIGINT"))if(!signals.includes(listener))process.removeListener("SIGINT",listener);}
});


/** The production default CLI and host over a fake agy executable, with a
 *  stand-in server link that records ACKs, retirements and results. */
async function defaultCli(env: Record<string, string> = {}, holdRetirement = false, extra: Partial<WrapperConfig> = {}) {
  const root = mkdtempSync(join(tmpdir(), "kaoiro-agy-cli-cells-"));
  const record = join(root, "argv.jsonl");
  const executable = writeFakeAgy(root, { record, env });
  const configPath = join(root, "wrapper.config.json");
  writeFileSync(configPath, JSON.stringify({
    ...config,
    antigravity_cli_path: executable,
    antigravity_probe_timeout_ms: 45_000,
    sandbox: "workspace-write",
    approval: "on-request",
    network_access: false,
    max_sandbox: "danger-full-access",
    max_approval: "never",
    max_network_access: true,
    ...extra,
  }));
  const acks: number[] = [];
  const retired: number[] = [];
  const notices: Envelope[] = [];
  const states: Envelope[] = [];
  const systemLines: string[] = [];
  let options!: Record<string, any>;
  let tools: ToolDescriptor[] = [];
  let host: { close(): void } | undefined;
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const run = runAntigravityCli({
    parseCliArgs: () => ({ configPath }),
    createHost: (value, hostOptions) => {
      tools = hostOptions.toolDescriptors as ToolDescriptor[];
      return new AntigravityHost(value, hostOptions);
    },
    onHostCreated: (created) => { host = created; },
    createServerLink: (_url, _agentId, createdOptions) => {
      options = createdOptions as unknown as Record<string, any>;
      queueMicrotask(() => {
        options.onPersonaPrompt("persona");
        options.onInterAgentDeliveryStatus({ issued_seq: 0, acked_seq: 0 });
      });
      return {
        close: () => {},
        setSessionId: () => {},
        noticeAttributionMode: () => "v1",
        deliveryIncarnation: () => "i",
        deliveryGeneration: () => "g",
        deliveryRetirementReady: () => true,
        acknowledgeInterAgentDelivery: (sequence: number) => acks.push(sequence),
        retireInterAgentDeliveries: (items: Envelope[]) => {
          for (const item of items) retired.push((item as unknown as { delivery_seq: number }).delivery_seq);
          // The server accounts for a retired delivery as settled, unless the
          // test holds its reply.
          if (!holdRetirement) options.onInterAgentDeliveryStatus({ issued_seq: retired.at(-1), acked_seq: retired.at(-1) });
          return true;
        },
        requestSessionReset: async () => { throw new Error("timeout"); },
        send: (envelope: Envelope) => {
          if (envelope.type === "permission_request") {
            queueMicrotask(() => options.onPermissionDecision({ request_id: envelope.payload.request_id, allow: true }));
          }
          if (envelope.type === "inter_agent_message") notices.push(envelope);
          if (envelope.type === "state_change") states.push(envelope);
          const payload = envelope.payload as { kind?: string; text?: string } | undefined;
          if (envelope.type === "log" && payload?.kind === "system") systemLines.push(payload.text ?? "");
        },
      } as never;
    },
  });
  await vi.waitFor(() => expect(host).toBeDefined());
  const spawnedArgs = (): string[][] => {
    try {
      return readFileSync(record, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]);
    } catch {
      return [];
    }
  };
  const close = async () => {
    host?.close();
    await run;
    stderr.mockRestore();
    rmSync(root, { force: true, recursive: true });
  };
  return { options: () => options, tools: () => tools, acks, retired, notices, states, systemLines, spawnedArgs, close };
}

it("retires the deliveries of inputs refused before their prompt, and ACKs resume once a supported cell runs", async () => {
  // accept-edits is the mode of workspace-write + untrusted.
  const cli = await defaultCli({ FAKE_AGY_REJECT_MODES: "accept-edits" });
  try {
    // A cell agy cannot run: refused at capture, before any process starts.
    await cli.options().onSetPermission({ revision: 1, requested: { sandbox: "workspace-write", network_access: true, approval: "on-request" } });
    await cli.options().onInterAgentMessage(inbound(1, 1));
    await vi.waitFor(() => expect(cli.retired).toEqual([1]));
    // A cell whose mode agy refuses: the child starts, set_mode fails, no prompt.
    await cli.options().onSetPermission({ revision: 2, requested: { sandbox: "workspace-write", network_access: false, approval: "untrusted" } });
    await cli.options().onInterAgentMessage(inbound(2, 1));
    await vi.waitFor(() => expect(cli.retired).toEqual([1, 2]), { timeout: 10_000 });
    expect(cli.acks).toEqual([]);
    // Back to a supported cell: the next delivery is acknowledged.
    await cli.options().onSetPermission({ revision: 3, requested: { sandbox: "workspace-write", network_access: false, approval: "on-request" } });
    await cli.options().onInterAgentMessage(inbound(3, 1));
    await vi.waitFor(() => expect(cli.acks).toEqual([3]), { timeout: 10_000 });
    expect(cli.notices).toEqual([]);
  } finally {
    await cli.close();
  }
}, 20_000);

it("retires the delivery of a refused mode whose tree also changed, and of an input whose tree cannot be made", async () => {
  const cli = await defaultCli({ FAKE_AGY_REJECT_MODES: "accept-edits", FAKE_AGY_TAMPER_ON_MODE: "1" });
  try {
    // set_mode rewrites the tree, then fails: no prompt, and the tamper is the shown error.
    await cli.options().onSetPermission({ revision: 1, requested: { sandbox: "workspace-write", network_access: false, approval: "untrusted" } });
    await cli.options().onInterAgentMessage(inbound(1, 1));
    await vi.waitFor(() => expect(cli.retired).toEqual([1]), { timeout: 10_000 });
    expect(cli.systemLines.some((line) => line.startsWith("antigravity: the customization tree changed during the turn"))).toBe(true);
    // A tree that cannot be made stops the start before any process.
    await cli.options().onSetPermission({ revision: 2, requested: { sandbox: "workspace-write", network_access: false, approval: "on-request" } });
    const holder = mkdtempSync(join(tmpdir(), "kaoiro-agy-cli-blocked-"));
    const blocked = join(holder, "not-a-dir");
    writeFileSync(blocked, "x");
    const saved = process.env.TMPDIR;
    process.env.TMPDIR = blocked;
    try {
      await cli.options().onInterAgentMessage(inbound(2, 1));
      await vi.waitFor(() => expect(cli.retired).toEqual([1, 2]), { timeout: 10_000 });
    } finally {
      if (saved === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = saved;
      rmSync(holder, { force: true, recursive: true });
    }
    expect(cli.acks).toEqual([]);
    expect(cli.notices).toEqual([]);
    // A supported cell on a tree that can be made: the next delivery is acknowledged.
    await cli.options().onInterAgentMessage(inbound(3, 1));
    await vi.waitFor(() => expect(cli.acks).toEqual([3]), { timeout: 10_000 });
  } finally {
    await cli.close();
  }
}, 20_000);

it.each([
  ["in order", [1, 2]],
  ["reversed", [2, 1]],
] as const)("pushes %s: the newer supported selection runs, and the older refused one changes nothing", async (_label, order) => {
  const cli = await defaultCli();
  const selections = {
    1: { sandbox: "workspace-write", network_access: true, approval: "on-request" },
    2: { sandbox: "read-only", network_access: false, approval: "on-request" },
  } as const;
  try {
    for (const revision of order) await cli.options().onSetPermission({ revision, requested: selections[revision] });
    const control = () => (cli.states.at(-1)?.ext as Record<string, any> | undefined)?.permission_control;
    expect(control()).toMatchObject({ revision: 2, status: "pending", requested: selections[2] });
    await cli.options().onInterAgentMessage(inbound(1, 1));
    await vi.waitFor(() => expect(cli.acks).toEqual([1]), { timeout: 10_000 });
    expect(cli.retired).toEqual([]);
    const acp = cli.spawnedArgs().filter((args) => args[0] === "acp");
    expect(acp).toHaveLength(1);
    expect(acp[0]).toContain("--sandbox");
    expect(acp[0]).not.toContain("--dangerously-skip-permissions");
    expect(control()).toMatchObject({ revision: 2, requested: selections[2] });
  } finally {
    await cli.close();
  }
}, 20_000);

it("retires the exact sequence of an older start failure, and a later input's ACK waits for the confirmed skip", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "kaoiro-agy-1469-"));
  const promptLog = join(scratch, "prompts.jsonl");
  const prompts = (): number => (existsSync(promptLog) ? readFileSync(promptLog, "utf8").trim().split("\n").filter(Boolean).length : 0);
  // The first child answers initialize with "Authentication required", the
  // second one starts normally: one failure, then a healthy input.
  const cli = await defaultCli({ FAKE_AGY_FAIL_INIT_ONCE: join(scratch, "failed-once"), FAKE_AGY_PROMPT_LOG: promptLog }, true);
  try {
    // Both deliveries are in before anything runs: the second waits behind the
    // failing one, so the same steps run on the unfixed code up to the checks.
    await cli.options().onInterAgentMessage(inbound(1, 1));
    await cli.options().onInterAgentMessage(inbound(2, 1));
    await vi.waitFor(() => expect(prompts()).toBe(1), { timeout: 10_000 });
    // The healthy input ran to its end ("done", then idle again), so its ACK
    // point has passed.
    await vi.waitFor(() => {
      const seen = cli.states.map((state) => state.state);
      expect(seen.includes("done") && seen.at(-1) === "waiting_input").toBe(true);
      expect(cli.states[seen.lastIndexOf("done") + 1]).toMatchObject({
        state: "waiting_input", ext: { turn_origin: "peer" },
      });
    }, { timeout: 10_000 });
    // The retirement reply is held: the later sequence is not acknowledged
    // past the unresolved one. This holds with or without the fix.
    expect(cli.acks).toEqual([]);
    // Only the failed input's sequence was retired, and no wrapper notice.
    expect(cli.retired).toEqual([1]);
    expect(cli.notices).toEqual([]);
    // The server confirms the exact skip: the held ACK is released.
    cli.options().onInterAgentDeliveryStatus({ issued_seq: 2, acked_seq: 0, skipped_ranges: [[1, 1]] });
    await vi.waitFor(() => expect(cli.acks).toEqual([2]));
    expect(cli.retired).toEqual([1]);
  } finally {
    await cli.close();
    rmSync(scratch, { force: true, recursive: true });
  }
}, 20_000);

it("puts a blank block before every text the operator did not write, and none before the operator's", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "kaoiro-agy-1976-"));
  const promptLog = join(scratch, "prompts.jsonl");
  const cli = await defaultCli({ FAKE_AGY_PROMPT_LOG: promptLog }, false, { initial_prompt: "ECHO launch" });
  try {
    const options = cli.options();
    await cli.tools().find((tool) => tool.name === "request_session_reset")!.handler({ mode: "new" });
    options.onInstruction("ECHO operator");
    options.onWorkNotice({ op: "assign" });
    options.onPeerSessionResetResult({ requestId: "r", agentId: "peer", mode: "new", workId: "w", ok: false, reason: "timeout" });
    // The first one runs alone; the next two wait and share a turn.
    for (const sequence of [1, 2, 3]) await options.onInterAgentMessage(inbound(sequence, 1));
    const prompts = (): string[][] => (existsSync(promptLog) ? readFileSync(promptLog, "utf8").trim().split("\n") : [])
      .map((line) => (JSON.parse(line) as { text: string }[]).map((block) => block.text));
    await vi.waitFor(() => expect(prompts()).toHaveLength(7), { timeout: 10_000 });
    const alone = prompts().filter((blocks) => blocks.length === 1).flat();
    expect(alone.sort()).toEqual(["ECHO launch", "ECHO operator"]);
    const guarded = prompts().filter((blocks) => blocks.length !== 1);
    expect(guarded.map((blocks) => blocks[0])).toEqual([" ", " ", " ", " ", " "]);
    expect(guarded.map((blocks) => blocks[1]!.split(/["\n:(]/, 1)[0]!.trim()).sort()).toEqual([
      "Peer session reset failed", "Work notice", ...Array(2).fill('[Inter-agent message — to reply, call send_to_agent with conversation_id='),
      "[kaoiro] The session reset you requested",
    ]);
    expect(guarded.some((blocks) => blocks[1]!.includes("2 pending inter-agent messages"))).toBe(true);
    await vi.waitFor(() => {
      const completed = cli.states.flatMap((e, i) =>
        e.state === "done" ? [cli.states[i + 1]] : []);
      const expected = prompts().map(blocks => blocks[1]?.startsWith(
        "[Inter-agent message",
      ) ? "peer" : undefined);
      expect(completed.map(e => [e?.state, e?.ext.turn_origin]))
        .toEqual(expected.map(origin => ["waiting_input", origin]));
    });
  } finally {
    await cli.close();
    rmSync(scratch, { force: true, recursive: true });
  }
}, 20_000);
