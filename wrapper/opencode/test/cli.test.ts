import "../../../scripts/test/fixtures/test-isolation.mjs";
import { afterEach, expect, it, vi } from "vitest";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { phoenixLoopback } from "../../../runner/test/fixtures/phoenix_loopback.js";
import * as agentCommon from "@kaoiro/agent-common";
import * as acpConnection from "@kaoiro/agent-common/dist/acp/connection.js";
import { ToolHost } from "@kaoiro/agent-common/dist/toolhost.js";
import { RecoveryReporter, ServerLink, TurnWatchdog } from "@kaoiro/wrapper-core";
import { runOpenCodeCli } from "../src/cli.js";
import { OpenCodeHost } from "../src/host.js";
import { OpenCodeProcess } from "../src/process.js";
import * as nativeSettings from "../src/settings.js";
import { describe, readSettings } from "../src/settings.js";
import type { Envelope } from "@kaoiro/protocol";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function setup(fault?: string) {
  const root = mkdtempSync(join(tmpdir(), "opencode-test-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const fixture = readFileSync(new URL("./fixtures/agent.mjs", import.meta.url));
  const executable = join(root, "agent");
  writeFileSync(executable, Buffer.concat([
    Buffer.from(`#!${process.execPath}\n`), fixture,
  ]), { mode: 0o700 });
  const settings = join(root, "wrapper.json");
  const config = join(root, "native.json");
  const checkpoint = join(root, "launch.recovery");
  writeFileSync(settings, JSON.stringify({
    executable, config,
    defaultModel: "local/first",
    models: [
      { value: "local/first", display_name: "First" },
      { value: "local/second", display_name: "Second" },
    ],
  }));
  writeFileSync(config, JSON.stringify({
    fixture: root,
    fixtureFault: fault,
    model: "local/first",
    providers: { local: {
      settings: { baseURL: "http://127.0.0.1:11434/v1" },
      models: { first: {}, second: {} },
    } },
  }));
  return { root, settings, checkpoint };
}

it("declares a bounded catalog and rejects extra verb arguments", async () => {
  const { settings } = setup();
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  try {
    await runOpenCodeCli(["--settings", settings, "describe"]);
    expect(stdout.mock.calls).toEqual([[describe(readSettings(settings))]]);
    await expect(runOpenCodeCli(["--settings", settings, "describe", "--extra"]))
      .rejects.toMatchObject({ name: "CliUsageError" });
    expect(stdout.mock.calls).toHaveLength(1);
  } finally {
    stdout.mockRestore();
  }
});

async function start(
  model?: string, fault?: string,
  modelSource = model === undefined ? undefined : "config",
) {
  const { root, settings, checkpoint } = setup(fault);
  vi.stubEnv("KAOIRO_AGENT", "parent");
  vi.stubEnv("KAOIRO_TEST_SECRET", "do-not-inherit");
  const server = await phoenixLoopback(
    () => ({ hydration: { replay_required: true, replay_id: "replay" } }),
    event => event === "envelope" ? { ingress_stamp: [1, 1] } : {},
  );
  const launch = join(root, "launch.json");
  writeFileSync(launch, JSON.stringify({
    agent_id: "fixture.openc",
    display_name: "OpenCode test",
    persona: { id: "default", name: "Default", sprite_set: "default" },
    server_url: server.url,
    server_token: "test-wrapper-token",
    transition_id: "launch",
    recovery_checkpoint_path: checkpoint,
    ...(model === undefined ? {} : { model }),
    ...(modelSource === undefined ? {} : { model_source: modelSource }),
  }), { mode: 0o600 });
  const before = new Set(process.listeners("SIGTERM"));
  const run = runOpenCodeCli(["--settings", settings, "run", launch]);
  const outcome = run.catch(error => error as Error);
  const shutdown = () => process.listeners("SIGTERM").find(fn => !before.has(fn));
  cleanups.push(async () => {
    shutdown()?.("SIGTERM");
    await outcome;
    await server.close();
  });
  await vi.waitFor(() => expect(server.joins).toBe(1));
  server.push("persona_prompt", { version: "0", prompt: "Persona marker" });
  const events = () => server.received.flatMap(
    frame => frame.event === "envelope" ? [frame.payload as unknown as Envelope] : [],
  );
  return {
    root, checkpoint, server, events, outcome,
    ready: () => vi.waitFor(() => expect(server.received.some(
      frame => frame.event === "history_replay_complete",
    )).toBe(true)),
    stop() {
      const stop = shutdown();
      if (!stop) throw new Error("wrapper shutdown handler unavailable");
      stop("SIGTERM");
    },
  };
}

it("rejects an unpinned executable on the default startup path", async () => {
  const { root, events, outcome, ready } = await start();
  const result = await Promise.race([outcome, ready().then(() => "ready")]);
  expect(result).toMatchObject({
    message: "OpenCode executable does not match the pinned SHA-256",
  });
  expect(existsSync(join(root, "events"))).toBe(false);
  expect(events().filter(frame => frame.state === "waiting_input")).toEqual([]);
});

it("joins, hydrates and admits the real ToolHost call only on allow", async () => {
  vi.spyOn(nativeSettings, "verifyExecutable").mockResolvedValue();
  const { root, checkpoint, server, events, outcome, ready } =
    await start("local/second");
  await ready();
  expect(server.received.filter(frame => frame.event.startsWith("history_"))
    .map(frame => [frame.event, frame.payload.replay_id])).toEqual([
    ["history_reset", "replay"], ["history_replay_complete", "replay"],
  ]);
  expect(events().find(frame => frame.type === "state_change")?.ext)
    .toMatchObject({ effective: { model: "local/second", model_source: "config" } });
  expect(JSON.parse(readFileSync(checkpoint, "utf8"))).toEqual({
    version: 1, state: "unbound",
  });
  for (const [i, allow] of [false, true, true, true].entries()) {
    server.push("instruction", { version: "0", text: "permission" });
    await vi.waitFor(() => expect(events().filter(
      frame => frame.type === "permission_request",
    )).toHaveLength(i + 1));
    const request = events().filter(frame => frame.type === "permission_request")[i]!;
    server.push("permission_decision", {
      version: "0", request_id: request.payload.request_id, allow,
    });
    await vi.waitFor(() => expect(events().filter(
      frame => frame.type === "result",
    )).toHaveLength(i + 1));
    expect(events().filter(frame => frame.type === "inter_agent_message"))
      .toHaveLength(i);
    const result = events().filter(frame => frame.type === "result")[i]?.payload;
    expect(result).toMatchObject({ is_error: false });
    expect(result).not.toHaveProperty("error_code");
    // Checked before turn 1: its fork would confirm the checkpoint anyway.
    if (i === 0) {
      expect(JSON.parse(readFileSync(checkpoint, "utf8"))).toMatchObject({
        state: "live", session_id: expect.any(String),
      });
    }
  }
  const nativeEvents = () => readFileSync(join(root, "events"), "utf8").trim()
    .split("\n");
  expect(nativeEvents().filter(event => event === "delete")).toHaveLength(3);
  const interrupt = vi.spyOn(OpenCodeHost.prototype, "interrupt");
  const hold = join(root, "hold");
  writeFileSync(hold, "");
  cleanups.push(() => { if (existsSync(hold)) unlinkSync(hold); });
  server.push("instruction", { version: "0", text: "suppress this prompt" });
  await vi.waitFor(() => expect(nativeEvents().at(-1)).toBe("fork"));
  server.push("interrupt", { version: "0" });
  await vi.waitFor(() => expect(interrupt).toHaveBeenCalledOnce());
  unlinkSync(hold);
  await vi.waitFor(() => {
    expect(events().filter(frame => frame.type === "result")).toHaveLength(5);
    expect(events().filter(frame => frame.type === "result").at(-1)?.ext)
      .toMatchObject({ interrupted: true });
  });
  expect(nativeEvents()).not.toContain("suppress this prompt");
  expect(nativeEvents()).not.toContain("cancel-rpc");
  expect(nativeEvents().filter(event => event === "delete")).toHaveLength(4);

  server.push("envelope", {
    version: "0", type: "inter_agent_message", state: "waiting_input",
    agent_id: "fixture.peer", display_name: "Peer",
    persona: { id: "default", name: "Default", sprite_set: "default" },
    ts: new Date().toISOString(), delivery_seq: 1,
    payload: {
      to: "fixture.openc", conversation_id: "fixture-interrupt", turn_number: 1,
      kind: "request", body: "fixture peer cancellation", new_conversation: true,
      owner: { kind: "user", id: "operator" },
      meta: { done: false, propose_next: "" },
    },
  });
  await vi.waitFor(() => expect(nativeEvents().some(
    line => line.endsWith("request: fixture peer cancellation"),
  )).toBe(true));
  server.push("interrupt", { version: "0" });
  await vi.waitFor(() => {
    const frames = events();
    const results = frames.filter(frame => frame.type === "result");
    expect(results).toHaveLength(6);
    expect(results.at(-1)?.ext).toMatchObject({ interrupted: true });
    const completion = frames[frames.indexOf(results.at(-1)!) + 1];
    expect(completion?.state).toBe("waiting_input");
    expect(completion?.ext.turn_origin).toBeUndefined();
  });
  expect(events().every(frame => frame.session_id === undefined)).toBe(true);
  expect(process.env.KAOIRO_AGENT).toBe("parent");
  expect(JSON.parse(readFileSync(checkpoint, "utf8"))).toMatchObject({
    state: "live", session_id: expect.any(String),
  });
  expect(nativeEvents().filter(event => event === "delete")).toHaveLength(5);
  expect(nativeEvents().at(-1)).toBe("cancel-rpc");
  server.closeNormally();
  await expect(outcome).resolves.toMatchObject({
    message: "OpenCode server connection lost",
  });
}, 15_000);

it("restores the configured default after Stop with no explicit model", async () => {
  vi.spyOn(nativeSettings, "verifyExecutable").mockResolvedValue();
  const oldInput = "old turn marker before Stop";
  const prior = await start();
  await prior.ready();
  expect(prior.events().find(frame => frame.type === "state_change")?.ext)
    .toMatchObject({ effective: { model: "local/first", model_source: "config" } });
  prior.server.push("instruction", { version: "0", text: oldInput });
  await vi.waitFor(() => expect(prior.events().some(
    frame => frame.type === "result",
  )).toBe(true));
  expect(readFileSync(join(prior.root, "events"), "utf8")).toContain(oldInput);
  const snapshot = JSON.parse(readFileSync(prior.checkpoint, "utf8"));
  prior.stop();
  await expect(prior.outcome).resolves.toBeUndefined();
  const restored = await start(undefined, undefined, "config");
  await restored.ready();
  expect(restored.events().find(frame => frame.type === "state_change")?.ext)
    .toMatchObject({ effective: { model: "local/first", model_source: "config" } });
  restored.server.push("instruction", { version: "0", text: "fresh prompt" });
  await vi.waitFor(() => {
    const result = restored.events().find(frame => frame.type === "result");
    expect(result?.payload).toMatchObject({ text: "local/first:Persona marker" });
    expect(result?.agent_id).toBe("fixture.openc");
  });
  const checkpoint = JSON.parse(readFileSync(restored.checkpoint, "utf8"));
  expect(checkpoint.state).toBe("live");
  expect(checkpoint.session_id).not.toBe(snapshot.session_id);
  expect(readFileSync(join(restored.root, "events"), "utf8"))
    .toBe("spawn\nfresh prompt\n");
});

it("rejects attachments without prompting OpenCode", async () => {
  vi.spyOn(nativeSettings, "verifyExecutable").mockResolvedValue();
  const { root, server, events, ready } = await start();
  await ready();
  server.push("instruction", {
    version: "0", text: "refused", attachment_ids: ["a"],
  });
  server.push("instruction", { version: "0", text: "plain" });
  await vi.waitFor(() => expect(events().some(e => e.type === "result"))
    .toBe(true));
  expect(readFileSync(join(root, "events"), "utf8")).toBe("spawn\nplain\n");
  expect(events().filter(e => e.type === "instruction_rejected")
    .map(e => e.payload)).toEqual([{
      attachment_ids: ["a"], reason: "sdk_error",
      detail: "OpenCode does not support attachments.",
    }]);
});

it("reports an ACP rejection after partial output as an error", async () => {
  vi.spyOn(nativeSettings, "verifyExecutable").mockResolvedValue();
  const { server, events, ready } = await start();
  await ready();
  server.push("instruction", { version: "0", text: "healthy prompt" });
  await vi.waitFor(() => expect(events().find(frame => frame.type === "result")
    ?.payload).toMatchObject({
    is_error: false, text: "local/first:Persona marker",
  }));

  server.push("instruction", { version: "0", text: "partial failure" });
  await vi.waitFor(() => {
    const results = events().filter(frame => frame.type === "result");
    expect(results.map(frame => frame.payload)).toEqual([
      expect.objectContaining({ is_error: false }),
      expect.objectContaining({
        text: "partial answer", is_error: true,
        error_code: "opencode_prompt_failed",
      }),
    ]);
  });
  expect(events().some(frame => frame.type === "inter_agent_message"))
    .toBe(false);
});

it("rejects invalid ToolHost arguments before a peer send and completes the turn", async () => {
  vi.spyOn(nativeSettings, "verifyExecutable").mockResolvedValue();
  const { server, events, ready } = await start();
  await ready();
  server.push("instruction", {
    version: "0", text: "invalid tool arguments",
  });
  await vi.waitFor(() => expect(events().find(frame => frame.type === "result")
    ?.payload).toMatchObject({
    is_error: false,
    text: expect.stringContaining("send_to_agent failed: invalid input"),
  }));
  expect(events().find(frame => frame.type === "result")?.payload)
    .not.toHaveProperty("error_code");
  expect(events().some(frame => frame.type === "inter_agent_message"))
    .toBe(false);
});

it("completes the turn after a failed tool when a later send was accepted", async () => {
  vi.spyOn(nativeSettings, "verifyExecutable").mockResolvedValue();
  const { server, events, ready } = await start();
  await ready();
  server.push("instruction", { version: "0", text: "failed tool then send" });
  await vi.waitFor(() => expect(events().some(
    frame => frame.type === "permission_request",
  )).toBe(true));
  const request = events().find(frame => frame.type === "permission_request")!;
  server.push("permission_decision", {
    version: "0", request_id: request.payload.request_id, allow: true,
  });
  await vi.waitFor(() => expect(events().find(frame => frame.type === "result")
    ?.payload).toMatchObject({
    is_error: false, text: "native turn ended",
  }));
  expect(events().find(frame => frame.type === "result")?.payload)
    .not.toHaveProperty("error_code");
  expect(events().filter(frame => frame.type === "inter_agent_message"))
    .toHaveLength(1);
});

it("still reports an incomplete stop reason although a tool failed first", async () => {
  vi.spyOn(nativeSettings, "verifyExecutable").mockResolvedValue();
  const { server, events, ready } = await start();
  await ready();
  server.push("instruction", {
    version: "0", text: "failed tool then max tokens",
  });
  await vi.waitFor(() => expect(events().find(frame => frame.type === "result")
    ?.payload).toMatchObject({
    is_error: true, error_code: "opencode_incomplete",
  }));
});

it("fails an active prompt locally when the server link drops", async () => {
  vi.spyOn(nativeSettings, "verifyExecutable").mockResolvedValue();
  const send = vi.spyOn(ServerLink.prototype, "send");
  const listen = vi.spyOn(ToolHost, "listen");
  const closeProcess = vi.spyOn(OpenCodeProcess.prototype, "close");
  const { server, events, outcome, ready } = await start();
  await ready();
  const toolHost: ToolHost = await listen.mock.results[0]!.value;
  const toolUrl = toolHost.stats().url;

  server.push("instruction", { version: "0", text: "child handoff" });
  await vi.waitFor(() => expect(events().find(frame => frame.type === "result")
    ?.payload).toMatchObject({ is_error: false }));
  server.push("instruction", { version: "0", text: "permission" });
  await vi.waitFor(() => expect(events().some(
    frame => frame.type === "permission_request",
  )).toBe(true));

  expect(events().filter(frame => frame.type === "task" &&
    frame.payload.kind === "started")).toHaveLength(4);
  const received = server.received.length;
  const attempted = send.mock.calls.length;
  server.drop();
  await server.close();
  await expect(outcome).resolves.toMatchObject({
    message: "OpenCode server connection lost",
  });
  const sent = send.mock.calls.slice(attempted).map(([frame]) => frame);
  expect(sent.filter(frame => frame.type === "result")).toEqual([
    expect.objectContaining({
      payload: expect.objectContaining({
        is_error: true,
        error_code: expect.stringMatching(
          /^opencode_(prompt_failed|disconnected)$/,
        ),
      }),
    }),
  ]);
  expect(sent.some(frame => frame.type === "task")).toBe(false);
  expect(sent.some(frame => frame.type === "inter_agent_message")).toBe(false);
  expect(server.joins).toBe(1);
  expect(server.received.slice(received).filter(frame =>
    frame.event === "disconnect_intent" ||
    (frame.event === "envelope" &&
      ["result", "inter_agent_message"].includes(String(frame.payload.type))),
  )).toEqual([]);
  expect(closeProcess).toHaveBeenCalled();
  const { child } = closeProcess.mock.contexts[0] as OpenCodeProcess;
  expect(child.exitCode ?? child.signalCode).not.toBeNull();
  await expect(fetch(toolUrl)).rejects.toThrow("fetch failed");
});

it.each([
  ["accepted", "fixture reply", ["next"]],
  ["rejected", "peer reply missing", ["next", "reply"]],
  ["rejected in a closed conversation", "peer reply missing", []],
] as const)("handles a peer reply that a wait took: send %s", async (send, answer, later) => {
  vi.spyOn(nativeSettings, "verifyExecutable").mockResolvedValue();
  const acks = vi.spyOn(ServerLink.prototype, "acknowledgeInterAgentDelivery").mockReturnValue();
  const inbound = vi.spyOn(agentCommon.InterAgentTool.prototype, "receiveInbound");
  const taken = () => vi.waitFor(() =>
    expect(inbound).toHaveResolvedWith(expect.objectContaining({ consumed: true })));
  const push = ServerLink.prototype.sendInterAgent;
  vi.spyOn(ServerLink.prototype, "sendInterAgent").mockImplementation(
    async function (this: ServerLink, ...args) {
      const accepted = await push.apply(this, args);
      if (send === "accepted") return accepted;
      await taken();
      return { kind: "rejected", reason: "inter_agent_disconnected", send_not_attempted: true };
    });
  const { root, server, events, ready } = await start();
  await ready();
  const peer = (delivery_seq: number, turn_number: number, kind: string, body: string) => {
    server.push("envelope", {
      version: "0", type: "inter_agent_message", state: "waiting_input", delivery_seq,
      agent_id: turn_number === 0 ? "server" : "fixture.peer", display_name: "Peer",
      persona: { id: "default", name: "Default", sprite_set: "default" },
      ts: new Date().toISOString(),
      payload: {
        to: "fixture.openc", conversation_id: "fixture-wait",
        turn_number, kind, body, new_conversation: turn_number === 1,
        owner: { kind: "user", id: "operator" },
        meta: { done: turn_number === 0, propose_next: "" },
      },
    });
  };
  peer(1, 1, "request", "fixture asks for a reply");
  await vi.waitFor(() => expect(events().find(
    frame => frame.type === "inter_agent_message",
  )?.payload).toMatchObject({
    conversation_id: "fixture-wait", turn_number: 2, body: "fixture question",
  }));
  peer(2, send.endsWith("closed conversation") ? 0 : 3, "response", "fixture reply");
  peer(3, 4, "request", "fixture next ordinary message");
  await vi.waitFor(() => expect(events().find(
    frame => frame.type === "result",
  )).toBeDefined(), { timeout: 3000 });
  expect(events().find(frame => frame.type === "result")?.payload)
    .toMatchObject({ is_error: false, text: answer });
  await vi.waitFor(() => expect(events().filter(
    frame => frame.type === "result",
  )).toHaveLength(1 + later.length));
  const prompts = readFileSync(join(root, "events"), "utf8");
  expect((prompts.match(/(?<=fixture )(next|reply)/g) ?? []).sort()).toEqual(later);
  if (send === "accepted") {
    expect(acks.mock.calls).toEqual([[1], [2], [3]]);
    const done = events().findIndex(e => e.type === "result");
    await vi.waitFor(() => expect(events()[done + 1]).toMatchObject({
      type: "state_change", state: "waiting_input", ext: { turn_origin: "peer" },
    }));
    server.push("instruction", { version: "0", text: "fixture operator" });
    await vi.waitFor(() => {
      const frames = events();
      const finals = frames.flatMap((e, i) =>
        e.type === "result" ? [frames[i + 1]] : []);
      expect(finals.map(e => [e?.state, e?.ext.turn_origin])).toEqual([
        ["waiting_input", "peer"], ["waiting_input", "peer"],
        ["waiting_input", undefined],
      ]);
    });
  }
  expect(acks.mock.calls.at(-1)).toEqual([3]);
});

it("queues an early-tagged instruction as an ordinary text turn", async () => {
  vi.spyOn(nativeSettings, "verifyExecutable").mockResolvedValue();
  const send = vi.spyOn(OpenCodeHost.prototype, "send");
  const { server, events, ready } = await start();
  await ready();
  server.push("instruction", {
    version: "0", text: "fixture queued instruction", delivery_intent: "early",
  });
  server.push("instruction", { version: "0", text: "ordinary witness" });
  await vi.waitFor(() => expect(events().some(frame =>
    frame.type === "log" && frame.payload.text === "ordinary witness",
  )).toBe(true));
  expect(send.mock.calls.map(([text]) => text)).toEqual([
    "fixture queued instruction", "ordinary witness",
  ]);
});

it("stops when a failed first prompt leaves an empty session to fork", async () => {
  vi.spyOn(nativeSettings, "verifyExecutable").mockResolvedValue();
  const { root, checkpoint, server, events, outcome, ready } = await start();
  await ready();
  server.push("instruction", { version: "0", text: "empty" });
  await vi.waitFor(() => expect(events().find(frame => frame.type === "result")
    ?.payload).toMatchObject({ is_error: true }));
  const record = JSON.parse(readFileSync(checkpoint, "utf8"));
  expect(record).toEqual({
    version: 1, state: "unbound", candidate_id: expect.any(String),
  });
  server.push("instruction", { version: "0", text: "no fallback" });
  await expect(outcome).resolves.toMatchObject({
    message: "OpenCode session handoff failed",
  });
  expect(readFileSync(join(root, "events"), "utf8")).toBe("spawn\nempty\nfork\n");
  expect(JSON.parse(readFileSync(checkpoint, "utf8"))).toEqual(record);
});

it("requires both native session capabilities before readiness", async () => {
  vi.spyOn(nativeSettings, "verifyExecutable").mockResolvedValue();
  const { outcome, events } = await start(undefined, "capability");
  await expect(outcome).resolves.toMatchObject({
    message: "OpenCode requires ACP v1, HTTP MCP, fork and delete",
  });
  expect(events().some(frame => frame.state === "waiting_input")).toBe(false);
});

it.each(["id", "model", "delete"])(
  "stops before prompting when the fork fails its %s check", async (fault) => {
    vi.spyOn(nativeSettings, "verifyExecutable").mockResolvedValue();
    const { root, server, events, outcome, ready } = await start(undefined, fault);
    await ready();
    server.push("instruction", { version: "0", text: "first" });
    await vi.waitFor(() => expect(events().some(f => f.type === "result")).toBe(true));
    server.push("instruction", { version: "0", text: "do not prompt" });
    await expect(outcome).resolves.toMatchObject({
      message: "OpenCode session handoff failed",
    });
    const expected = "spawn\nfirst\nfork\n" + (fault === "delete" ? "delete\n" : "");
    expect(readFileSync(join(root, "events"), "utf8")).toBe(expected);
    expect(events().some(frame => frame.type === "inter_agent_message")).toBe(false);
  },
);

it.each([["observe", "live"], ["confirm", "unbound"]] as const)(
  "keeps post-input recovery blocked when the fork cannot %s",
  async (method, state) => {
    vi.spyOn(nativeSettings, "verifyExecutable").mockResolvedValue();
    const { root, checkpoint, server, events, outcome, ready } = await start();
    await ready();
    server.push("instruction", { version: "0", text: "first" });
    await vi.waitFor(() => expect(events().some(f => f.type === "result")).toBe(true));
    const write = RecoveryReporter.prototype[method];
    vi.spyOn(RecoveryReporter.prototype, method).mockImplementationOnce(
      function (this: RecoveryReporter, id: string, personaDelivered?: boolean) {
        mkdirSync(checkpoint + ".tmp");
        return write.call(this, id, personaDelivered);
      },
    );
    server.push("instruction", { version: "0", text: "do not prompt" });
    await expect(outcome).resolves.toMatchObject({ exitCode: 79 });
    const record = JSON.parse(readFileSync(checkpoint, "utf8"));
    expect(record.state).toBe(state);
    expect(typeof (record.candidate_id ?? record.session_id)).toBe("string");
    expect(readFileSync(join(root, "events"), "utf8")).toBe("spawn\nfirst\nfork\n");
  },
);

type FixtureRun = Awaited<ReturnType<typeof start>>;
const tasks = (run: FixtureRun) =>
  run.events().filter(frame => frame.type === "task");
const results = (run: FixtureRun) =>
  run.events().filter(frame => frame.type === "result");
const childPayloads = (run: FixtureRun) => tasks(run).map(frame => frame.payload);
function instruct({ server }: FixtureRun, text: string) {
  server.push("instruction", { version: "0", text });
}
async function childFixture(fault?: string) {
  vi.spyOn(nativeSettings, "verifyExecutable").mockResolvedValue();
  const run = await start(undefined, fault);
  await run.ready();
  return run;
}

it.each(["child-missing", "child-false", "child-malformed"])(
  "stops before session/new on %s support",
  async fault => {
    vi.spyOn(nativeSettings, "verifyExecutable").mockResolvedValue();
    const run = await start(undefined, fault);
    await expect(run.outcome).resolves.toMatchObject({
      message: "OpenCode requires ACP child session updates",
    });
    expect(readFileSync(join(run.root, "startup"), "utf8")).toBe("true\n");
    expect(readFileSync(join(run.root, "events"), "utf8")).toBe("spawn\n");
    expect(tasks(run)).toEqual([]);
  },
);

it.each(["end_turn", "cancelled"])(
  "keeps independent child tasks around parent %s",
  async reason => {
    const run = await childFixture();
    expect(readFileSync(join(run.root, "startup"), "utf8")).toBe("true\nnew\n");
    instruct(run, reason === "cancelled" ? "child cancel" : "child lifecycle");
    await vi.waitFor(() => expect(tasks(run)).toHaveLength(3));
    if (reason === "cancelled") {
      run.server.push("interrupt", { version: "0" });
    }
    await vi.waitFor(() => expect(results(run)).toHaveLength(1));
    expect(results(run)[0]?.payload.is_error).toBe(false);
    expect(results(run)[0]?.ext.interrupted === true).toBe(reason === "cancelled");
    expect(tasks(run)).toHaveLength(3);
    writeFileSync(join(run.root, "release-child"), "");
    await vi.waitFor(() => expect(tasks(run)).toHaveLength(4));
    const expected = JSON.parse(readFileSync(new URL(
      "./child_task_envelopes.json", import.meta.url,
    ), "utf8"));
    expect(tasks(run).map(({ ts: _, seq: __, ...frame }) => frame)).toEqual(expected);
  },
);

it("admits a direct child created after the parent response", async () => {
  const run = await childFixture();
  instruct(run, "child wake");
  await vi.waitFor(() => expect(results(run)).toHaveLength(1));
  expect(tasks(run)).toEqual([]);
  writeFileSync(join(run.root, "release-child"), "");
  await vi.waitFor(() => expect(tasks(run)).toHaveLength(2));
  expect(tasks(run).map(frame => [frame.payload.kind, frame.state])).toEqual([
    ["started", "waiting_input"], ["completed", "waiting_input"],
  ]);
});

it("preserves standard parent projection through the matching response", async () => {
  const connect = acpConnection.connectAcp;
  const seen: unknown[] = [];
  vi.spyOn(acpConnection, "connectAcp").mockImplementation(
    (child, handlers, extension) => connect(child, {
      ...handlers, update: message => {
        const childMeta = message.update._meta?.["opencode/child-session"];
        if (childMeta && typeof childMeta === "object" &&
            "parentID" in childMeta && childMeta.parentID === message.sessionId) {
          seen.push({ ...message.update, _meta: {
            "opencode/child-session": { ...childMeta, parentID: "root" },
          } });
        } else {
          seen.push(message.update);
        }
        handlers.update(message);
      },
    }, extension),
  );
  const progress = vi.spyOn(TurnWatchdog.prototype, "progress");
  const run = await childFixture();
  const observe = async (mode: string, count: number) => {
    const eventsFrom = run.events().length;
    const updatesFrom = seen.length;
    const progressFrom = progress.mock.calls.length;
    instruct(run, "child projection " + mode);
    await vi.waitFor(() => {
      expect(results(run)).toHaveLength(count);
      expect(run.events().at(-1)?.state).toBe("waiting_input");
    });
    return {
      result: results(run).at(-1)?.payload,
      states: run.events().slice(eventsFrom)
        .filter(frame => frame.type === "state_change").map(frame => frame.state),
      updates: seen.slice(updatesFrom),
      watchdog: progress.mock.calls.length - progressFrom,
    };
  };
  const standard = await observe("standard", 1);
  expect(standard.result).toMatchObject({
    text: "child;grandchild;parent", is_error: false,
  });
  expect(standard.watchdog).toBeGreaterThanOrEqual(5);
  expect(standard.states).toContain("tool_running");
  expect(await observe("extension", 2)).toEqual(standard);
  const failed = await observe("failed", 3);
  expect(failed.result).toEqual(standard.result);
  const errored = await observe("error", 4);
  expect(errored.updates).toHaveLength(5);
  expect(errored.result).toMatchObject({
    text: "child;grandchild;parent", error_code: "opencode_prompt_failed",
  });
});

it("bounds UTF-8 IDs, past starts per root and active tasks across forks", async () => {
  const warning = vi.spyOn(console, "error").mockImplementation(() => {});
  const run = await childFixture();
  instruct(run, "child limits");
  await vi.waitFor(() => expect(results(run)).toHaveLength(1));
  expect(childPayloads(run).map(p => p.task_id)).toEqual([
    "é".repeat(128), ...Array.from({ length: 63 }, (_, i) => "b" + i), "b0",
  ]);
  expect(childPayloads(run).at(-1)).toMatchObject({ kind: "completed" });
  expect(warning.mock.calls).toEqual([["OpenCode child task admission limit reached"]]);

  instruct(run, "child next limits");
  await vi.waitFor(() => expect(results(run)).toHaveLength(2));
  expect(childPayloads(run).slice(65).map(p => [p.task_id, p.kind])).toEqual([
    ["new-root", "started"], ["b1", "completed"], ["now-fits", "started"],
  ]);
  expect(warning.mock.calls).toEqual(Array(2).fill(
    ["OpenCode child task admission limit reached"],
  ));
});

it("skips an oversized start even if admission diagnostics cannot write", async () => {
  const warning = vi.spyOn(console, "error").mockImplementationOnce(() => {
    throw new Error("fixture stderr unavailable");
  });
  const makeTask = agentCommon.makeTask;
  vi.spyOn(agentCommon, "makeTask").mockImplementation((...args) => ({
    ...makeTask(...args), display_name: "x".repeat(16 * 1024),
  }));
  const run = await childFixture();
  instruct(run, "child retry");
  await vi.waitFor(() => expect(results(run)).toHaveLength(1));
  expect(results(run)[0]?.payload).toMatchObject({ is_error: false });
  expect(warning.mock.calls).toEqual([["OpenCode child task admission limit reached"]]);
  expect(tasks(run)).toEqual([]);
});

it("keeps a terminal routable across start and terminal send exceptions", async () => {
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  const original = ServerLink.prototype.send;
  const run = await childFixture();
  let failedStart = false;
  let failedTerminal = false;
  vi.spyOn(ServerLink.prototype, "send").mockImplementation(
    function (this: ServerLink, frame) {
      if (frame.type === "task" && frame.payload.task_id === "retry" &&
          frame.payload.status === "failed") {
        failedTerminal = true;
        throw new Error("fixture terminal send failed");
      }
      original.call(this, frame);
      if (frame.type === "task" && frame.payload.task_id === "retry" &&
          frame.payload.kind === "started") {
        failedStart = true;
        throw new Error("fixture start send failed after caching");
      }
    },
  );
  instruct(run, "child retry");
  await vi.waitFor(() => expect(results(run)).toHaveLength(1));
  expect(failedStart && failedTerminal).toBe(true);
  expect(warn.mock.calls).toEqual([["OpenCode child task publication failed"]]);
  expect(childPayloads(run).map(p => [p.task_id, p.kind, p.status])).toEqual([
    ["retry", "started", "running"], ["retry", "completed", "stopped"],
    ["failure", "started", "running"], ["failure", "completed", "failed"],
  ]);
  expect(results(run)[0]?.payload).toMatchObject({
    text: "parent survives", is_error: false,
  });
});

it.each(["promote", "delete"])("retains old terminals through %s", async mode => {
  const run = await childFixture(mode === "delete" ? mode : undefined);
  instruct(run, "child handoff");
  await vi.waitFor(() => expect(results(run)).toHaveLength(1));
  expect(childPayloads(run).map(p => p.task_id)).toEqual([
    "before", "after", "missing", "collision",
  ]);
  instruct(run, "next child root");
  if (mode === "delete") {
    await expect(run.outcome).resolves.toMatchObject({
      message: "OpenCode session handoff failed",
    });
    expect(childPayloads(run).slice(4).map(p => [p.task_id, p.kind]))
      .toEqual([["before", "completed"]]);
  } else {
    await vi.waitFor(() => expect(results(run)).toHaveLength(2));
    expect(childPayloads(run).slice(4).map(p => [p.task_id, p.kind])).toEqual([
      ["before", "completed"], ["after", "completed"],
      ["new", "started"], ["new", "completed"],
    ]);
    run.stop();
    await expect(run.outcome).resolves.toBeUndefined();
    expect(run.server.received.some(f => f.event === "disconnect_intent"))
      .toBe(true);
  }
});

it("preserves the parent permission and native outcome after child progress", async () => {
  const run = await childFixture();
  const permissions = () => run.events().filter(f => f.type === "permission_request");
  for (const [i, mode] of ["standard", "extension", "standard", "extension"].entries()) {
    const allow = i < 2;
    instruct(run, "permission " + mode);
    await vi.waitFor(() => expect(permissions()).toHaveLength(i + 1));
    const { payload } = permissions()[i]!;
    expect(payload).toMatchObject({ request_id: expect.any(String) });
    run.server.push("permission_decision", {
      version: "0", request_id: payload.request_id, allow,
    });
    await vi.waitFor(() => expect(results(run)).toHaveLength(i + 1));
    expect(results(run)[i]?.payload).toEqual({
      text: "child before permissionnative turn ended", is_error: false,
    });
    expect(permissions()).toHaveLength(i + 1);
    expect(run.events().filter(f => f.type === "inter_agent_message"))
      .toHaveLength(Math.min(i + 1, 2));
  }
});
