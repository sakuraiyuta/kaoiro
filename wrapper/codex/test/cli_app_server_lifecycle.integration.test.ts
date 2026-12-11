import "../../../scripts/test/fixtures/test-isolation.mjs";
import { requireBuiltRunner } from "../../../scripts/test/fixtures/built-runner.mjs";
import { createServer, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { ServerLink, readRecoveryCheckpoint } from "@kaoiro/wrapper-core";
import { AppServerRpc } from "../src/app_server_rpc.js";
import { AppServerSession } from "../src/app_server_session.js";
import { runCodexCli } from "../src/cli.js";
import { phoenixLoopback } from "../../../runner/test/fixtures/phoenix_loopback.js";
import { watchdogClock } from "./fixtures/cli_app_server.js";

type Input = { type?: string; role?: string; output?: unknown; content?: { text?: string }[] };
// The provider and Phoenix wire peer are fixtures. CLI, Host, Session, ToolHost,
// IA coordinator/lease/ack, and watchdog clock all use their production defaults.
// The pinned CLI can contact update services; model/auth stay on loopback.
it.each([false, true])("runs CLI components through MCP IA wait, mid-turn batching and dispatch-only acknowledgement (watchdog interrupt=%s)", async interrupt => {
  requireBuiltRunner();
  const begun = performance.now();
  const stages: Array<{ elapsedMs: number; stage: string; detail?: string }> = [];
  const mark = (stage: string, detail?: string) => stages.push({ elapsedMs: Math.round(performance.now() - begun), stage,
    ...(detail === undefined ? {} : { detail }) });
  const rpcIds = new WeakMap<AppServerRpc, number>(), rpcInstances: AppServerRpc[] = [];
  const sessions: AppServerSession[] = [];
  const originalRequest = AppServerRpc.prototype.request;
  const requestSpy = vi.spyOn(AppServerRpc.prototype, "request").mockImplementation(function (this: AppServerRpc, method, params, timeout) {
    let id = rpcIds.get(this);
    if (id === undefined) { id = rpcInstances.push(this);rpcIds.set(this, id); }
    mark("rpc_request", `${id}:${method}`);
    const ticket = originalRequest.call(this, method, params, timeout);
    void ticket.result.then(() => mark("rpc_ok", `${id}:${method}`), error => mark("rpc_error", `${id}:${method}:${String(error)}`));
    return ticket;
  });
  const originalCreate = AppServerSession.create.bind(AppServerSession);
  const createSpy = vi.spyOn(AppServerSession, "create").mockImplementation(async options => {
    const session = await originalCreate(options);sessions.push(session);mark("session_created");return session;
  });
  // Raw child stdout, in arrival order: separates the turn/start response from
  // the first notification before the transport reorders them.
  const decode = TextDecoder.prototype.decode;
  const decodeSpy = vi.spyOn(TextDecoder.prototype, "decode").mockImplementation(function (this: InstanceType<typeof TextDecoder>, ...args) {
    const text = decode.apply(this, args);
    if (/"method"\s*:\s*"turn\/started"/.test(text)) mark("raw_turn_started");
    if (/"result"\s*:\s*\{\s*"turn"/.test(text)) mark("raw_turn_start_response");
    return text;
  });
  const clock = watchdogClock();
  const home = await mkdtemp(join(tmpdir(), "fuji-348-cli-ia-"));
  const agentId = `cli-${randomUUID()}`, peer = "peer.agent";
  const wire = await phoenixLoopback(() => ({
    inter_agent_delivery_modes: "v1", inter_agent_delivery_incarnation: "inc-450",
    inter_agent_reply_basis: "v1",
  }), (event) => event === "directory_request"
    ? { agents: [{ agent_id: peer, persona: { id: "p", name: "Peer", sprite_set: "p" }, state: "waiting_input" }], users: [] }
    : { ingress_stamp: [1, 1] });
  const originalPush = wire.received.push.bind(wire.received);
  wire.received.push = (...events) => {
    for (const event of events) if (event.event === "envelope" && event.payload.type === "inter_agent_message" &&
      (event.payload.payload as { body?: string }).body === "WAITING") mark("waiting_received");
    return originalPush(...events);
  };
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const requests: Input[][] = [], toolOutputs: unknown[] = [], userTurns: string[] = [];
  let toolIssued = false, held = false, ticketUsed = false;
  const respond = (response: ServerResponse, script?: string) => {
    const id = `response-${requests.length}`;
    const output = script === undefined
      ? [{ type: "message", id, role: "assistant", phase: "final_answer", status: "completed", content: [{ type: "output_text", text: "DONE", annotations: [] }] }]
      : [{ type: "custom_tool_call", id, call_id: id, name: "exec", status: "completed", input: script }];
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of [
      { type: "response.created", response: { id, object: "response", status: "in_progress", output: [] } },
      ...output.flatMap((item, output_index) => [{ type: "response.output_item.added", output_index, item }, { type: "response.output_item.done", output_index, item }]),
      { type: "response.completed", response: { id, object: "response", status: "completed", output, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
    ]) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    response.end();
  };
  const provider = createServer(async (request, response) => {
    mark("provider_request");
    let body = "";for await (const chunk of request) body += chunk;
    const input = (JSON.parse(body) as { input: Input[] }).input;requests.push(input);
    const text = input.filter(i => i.role === "user").at(-1)?.content?.map(c => c.text ?? "").join("\n") ?? "";
    if (input.at(-1)?.role === "user") userTurns.push(text);
    toolOutputs.push(...input.filter(i => i.type === "custom_tool_call_output").map(i => i.output));
    if (!toolIssued) {
      toolIssued = true;
      respond(response, `text(await tools.mcp__kaoiro__list_agents({})); text(await tools.mcp__kaoiro__send_to_agent({to:"${peer}",conversation_id:"waiting-cid",kind:"response",body:"WAITING",wait_for_response:true,timeout_ms:10000}));`);
    } else {
      if (text.includes("FIRST")) { held = true;await blocked; }
      const output = JSON.stringify(toolOutputs).replace(/\\+"/g, '"');
      const ticket = /"reply_ticket"\s*:\s*"([^"]+)"/.exec(output)?.[1];
      const basis = /"in_reply_to"\s*:\s*(\d+)/.exec(output)?.[1];
      if (!interrupt && !ticketUsed && ticket && basis) {
        ticketUsed = true;
        const input = {
          to: peer, conversation_id: "waiting-cid", kind: "response", body: "TICKET-USED",
          in_reply_to: Number(basis), reply_ticket: ticket,
        };
        respond(response, `text(await tools.mcp__kaoiro__send_to_agent(${JSON.stringify(input)}));`);
      } else {
        respond(response);
      }
    }
  });
  await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
  const address = provider.address();if (!address || typeof address === "string") throw new Error("Missing local port");
  const signals = process.listeners("SIGINT");
  const output = vi.spyOn(process.stdout, "write");
  const ackSent = vi.spyOn(ServerLink.prototype, "acknowledgeInterAgentDelivery");
  const originalSend = ServerLink.prototype.send;
  const sendSpy = vi.spyOn(ServerLink.prototype, "send").mockImplementation(function (this: ServerLink, envelope) {
    if (envelope.type === "inter_agent_message" && (envelope.payload as { body?: string }).body === "WAITING") mark("waiting_send");
    return originalSend.call(this, envelope);
  });
  let running: Promise<void> | undefined;
  const outbound = () => wire.received.filter(e => e.event === "envelope" && e.payload.type === "inter_agent_message");
  const results = () => wire.received.filter(e => e.event === "envelope" && e.payload.type === "result");
  const acks = () => wire.received.filter(e => e.event === "delivery_ack").map(e => e.payload.delivery_seq);
  const inbound = (seq: number, cid: string, body: string, from = peer, turn = 1) => wire.push("envelope", {
    version: "0", agent_id: from, persona: { id: "p", name: "Peer", sprite_set: "p" }, display_name: "Peer",
    ts: new Date().toISOString(), type: "inter_agent_message", state: "tool_running", delivery_seq: seq,
    ingress_stamp: [1, seq], payload: { to: agentId, conversation_id: cid, turn_number: turn, kind: "inform", body },
  });
  let failure: unknown;
  try {
    await writeFile(join(home, "config.toml"), `model = "gpt-5.6-sol"\nmodel_provider = "local"\n[model_providers.local]\nname = "Lifecycle test"\nbase_url = "http://127.0.0.1:${address.port}/v1"\nwire_api = "responses"\n[features]\nshell_snapshot = false\nplugins = false\n[analytics]\nenabled = false\n`);
    vi.stubEnv("HOME", home);vi.stubEnv("CODEX_HOME", home);
    for (const key of ["OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL", "OPENAI_ORG_ID"]) vi.stubEnv(key, undefined);
    running = runCodexCli({ ...(interrupt ? { watchdogClock: clock } : {}),
      parseCliArgs: () => ({ configPath: "fixture" }),
      loadConfig: () => ({ agent_id: agentId, persona: { id: "p", name: "P", sprite_set: "p" }, display_name: "P", recovery_checkpoint_path: join(home, "recovery-checkpoint"), server_url: wire.url, model: "gpt-5.6-sol", codex_backend: "app-server", ...(interrupt ? { turn_watchdog_inactivity_ms: 60_000 } : {}) }),
    });
    await vi.waitFor(() => expect(wire.joins).toBe(1));wire.push("persona_prompt", { prompt: "Lifecycle test" });
    await vi.waitFor(() => expect(wire.received.some(e => e.event === "envelope" && e.payload.type === "state_change")).toBe(true));
    inbound(1, "c1", "FIRST");
    // The 35-second wait equals the production bridge thread-open deadline.
    // Child-stage evidence distinguishes a slow stage from a missing outbound event.
    await vi.waitFor(() => expect(outbound().some(e => (e.payload.payload as { body?: string }).body === "WAITING")).toBe(true), { timeout: 35_000 });
    expect(acks()).toEqual([1]);expect(wire.received.some(e => e.event === "directory_request")).toBe(true);
    inbound(2, "c2", "SECOND");inbound(3, "c3", "THIRD");inbound(4, "c4", "OTHER", "other.peer");
    // The inbound log and coordinator injection share a synchronous segment.
    // Observing it does not substitute for observing the outbound socket.
    await vi.waitFor(() => expect(output.mock.calls.filter(([line]) =>
      /^  inter_agent_message: (peer\.agent|other\.peer)\n$/.test(String(line)))).toHaveLength(4));
    expect(ackSent.mock.calls.map(([seq]) => seq)).toEqual([1]);
    await (ackSent.mock.contexts[0] as ServerLink).requestDirectory();
    expect(acks()).toEqual([1]);expect(userTurns).toHaveLength(1);
    // The live waiter consumes this reply; it must not create another Host turn.
    if (interrupt) {
      clock.advance(60000);
      await vi.waitFor(() => expect(results().length).toBeGreaterThan(0), { timeout: 15_000 });
      expect(results()[0]?.payload.payload).toMatchObject({
        is_error: true, error_subtype: "watchdog_interrupted",
      });
      expect(results()[0]?.payload.payload).not.toHaveProperty("error_summary");
      const message = "the peer's turn was interrupted by its inactivity watchdog";
      const notices = () => outbound().filter(e => {
        const payload = e.payload.payload as { conversation_id?: string; error?: unknown };
        return payload.conversation_id === "c1" && payload.error !== undefined;
      });
      await vi.waitFor(() => expect(notices()).toHaveLength(1));
      expect(notices()[0]?.payload.payload).toMatchObject({
        to: peer, conversation_id: "c1", notice_type: "turn_failure",
        body: `peer error (watchdog_interrupted): ${message}`,
        error: { code: "watchdog_interrupted", message },
      });
      expect(JSON.stringify(notices()[0]?.payload.payload)).not.toContain(
        "App-server turn interrupted",
      );
    } else {
      inbound(5, "waiting-cid", "REPLY", peer, 3);
      await vi.waitFor(() => expect(held).toBe(true), { timeout: 15_000 });
      expect(toolOutputs.some(value => JSON.stringify(value).includes("REPLY")), JSON.stringify(toolOutputs)).toBe(true);
      expect(userTurns).toHaveLength(1);expect(results()).toHaveLength(0);
      expect(readRecoveryCheckpoint(join(home, "recovery-checkpoint"))).toMatchObject({ ok: true, record: { state: "unbound", candidate_id: expect.any(String) } });
    }
    release();await vi.waitFor(() => expect(results()).toHaveLength(3), { timeout: 25_000 });
    expect(readRecoveryCheckpoint(join(home, "recovery-checkpoint"))).toMatchObject({ ok: true, record: { state: "live", session_id: expect.any(String) } });
    expect(userTurns).toHaveLength(3);
    expect(userTurns[0]).toContain("FIRST");expect(userTurns[1]).toContain("OTHER");
    expect(userTurns[2]).toContain("SECOND");expect(userTurns[2]).toContain("THIRD");
    expect(userTurns[2]!.indexOf("SECOND")).toBeLessThan(userTurns[2]!.indexOf("THIRD"));
    expect(userTurns.filter(text => text.includes("REPLY"))).toHaveLength(0);
    expect(acks().at(-1)).toBe(interrupt ? 4 : 5);
    // Each host-dispatched delivery is submitted once, at the turn/start
    // response, and only then settled.
    const stageReports = () => wire.received.filter(e => e.event === "delivery_stage").map(e => e.payload);
    if (!interrupt) {
      await vi.waitFor(() => expect(stageReports().filter(r =>
        r.delivery_seq === 5 && r.stage === "included",
      )).toEqual([expect.objectContaining({ evidence: "ticket_used" })]));
      const waiterStages = stageReports().filter(r => r.delivery_seq === 5);
      expect(waiterStages.findIndex(r => r.stage === "included")).toBeGreaterThan(
        waiterStages.findIndex(r => r.stage === "submitted" && r.handoff === "tool_result"),
      );
      expect(waiterStages).toContainEqual(expect.objectContaining({
        stage: "submitted", handoff: "tool_result",
      }));
      expect(outbound().filter(e =>
        (e.payload.payload as { body?: string }).body === "TICKET-USED",
      )).toHaveLength(1);
    }
    await vi.waitFor(() => expect(stageReports().filter(r => r.stage === "settled" && [1, 2, 3, 4].includes(r.delivery_seq as number))).toHaveLength(4));
    for (const seq of [1, 2, 3, 4]) {
      const forSeq = stageReports().filter(r => r.delivery_seq === seq);
      const submitted = forSeq.filter(r => r.stage === "submitted");
      expect(submitted, `submitted for seq ${seq}`).toHaveLength(1);
      expect(submitted[0]).toMatchObject({ handoff: "turn_start_accepted", incarnation: "inc-450" });
      expect(forSeq.findIndex(r => r.stage === "settled")).toBeGreaterThan(forSeq.findIndex(r => r.stage === "submitted"));
      expect(forSeq.find(r => r.stage === "settled")).toMatchObject({ reason: "turn_end" });
    }
    const first = (stage: string) => stages.find(entry => entry.stage === stage)?.elapsedMs;
    const startOk = stages.find(entry => entry.stage === "rpc_ok" && entry.detail?.endsWith(":turn/start"))?.elapsedMs;
    console.info("CODEX_TURN_START_TIMING", JSON.stringify({ interrupt, turn_start_rpc_ok_ms: startOk,
      raw_turn_start_response_ms: first("raw_turn_start_response"), raw_turn_started_ms: first("raw_turn_started") }));
    if (!interrupt) expect(outbound().filter(e => (e.payload.payload as { meta?: { peer_error?: unknown } }).meta?.peer_error)).toHaveLength(0);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    if (failure !== undefined) console.error("CODEX_LIFECYCLE_STAGES", JSON.stringify({ interrupt, stages,
      rpcStderrTails: rpcInstances.map((rpc, index) => ({ id: index + 1, tail: rpc.stderrTail.slice(-2000) })),
      sessionStderrTails: sessions.map(session => session.stderrTail.slice(-2000)),
      failure: String(failure),
    }));
    release();
    // Invoke only the handler installed by this CLI lifetime, never unrelated listeners.
    for (const listener of process.listeners("SIGINT")) if (!signals.includes(listener)) { listener("SIGINT");process.removeListener("SIGINT", listener); }
    await running;output.mockRestore();ackSent.mockRestore();await wire.close();provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));vi.unstubAllEnvs();await rm(home, { recursive: true, force: true });
    requestSpy.mockRestore();createSpy.mockRestore();sendSpy.mockRestore();decodeSpy.mockRestore();
  }
}, 90_000);
