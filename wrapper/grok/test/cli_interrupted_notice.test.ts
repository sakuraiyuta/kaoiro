import "../../../scripts/test/fixtures/test-isolation.mjs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { ServerLink, ServerLinkOptions } from "@kaoiro/wrapper-core";
import type { Envelope, WrapperConfig } from "@kaoiro/agent-common";
import { runGrokCli } from "../src/cli.js";
import { GrokHost } from "../src/host.js";

const config: WrapperConfig = {
  agent_id: "test.grok",
  server_url: "ws://127.0.0.1:1/agent",
  persona: { id: "default", name: "Default", sprite_set: "default" },
  display_name: "Default",
};
const buildInfo = {
  revision: "unknown",
  dirty: false,
  built_at: "unknown",
  version: "unknown",
  channel: "dev" as const,
};
const executable = fileURLToPath(
  new URL("./fixtures/grok.mjs", import.meta.url),
);

function recordingLink(
  options: ServerLinkOptions,
  envelopes: Envelope[],
  outbound: Envelope[],
  rejectReplies = false,
): ServerLink {
  queueMicrotask(() => {
    options.onPersonaPrompt?.("COMPOSED_PERSONA_AND_FOOTER");
    options.onNoticeAttributionMode?.("legacy");
    options.onInterAgentDeliveryStatus?.({ issued_seq: 1, acked_seq: 0 });
  });
  return {
    send: (envelope: Envelope) => envelopes.push(envelope),
    setSessionId: () => {},
    deliveryIncarnation: () => "fixture-incarnation",
    deliveryGeneration: () => "fixture-generation",
    acknowledgeInterAgentDelivery: () => {},
    noticeAttributionMode: () => "legacy",
    reportDisconnectIntent: async () => {},
    close: () => {},
    requestDirectory: async () => ({ agents: [], users: [] }),
    requestInterAgentDeliveryStatus: async () => ({
      issued_seq: 1,
      acked_seq: 1,
      lost_count: 0,
    }),
    sendInterAgent: async (envelope: Envelope) => {
      outbound.push(envelope);
      // An accepted reply drops the pending injection, so a later
      // failure notice has nothing left to address.
      return rejectReplies
        ? { kind: "rejected", reason: "probe" }
        : { kind: "accepted", stamp: null };
    },
    setStatusLine: async () => ({ kind: "ok" }),
    readStatusLine: async () => ({ kind: "error", reason: "not_found" }),
  } as unknown as ServerLink;
}

function peerMessage(conversationId: string): Envelope {
  return {
    ...config,
    version: "0",
    agent_id: "peer",
    ts: "2026-12-17T00:00:00Z",
    type: "inter_agent_message",
    state: "idle",
    delivery_seq: 1,
    payload: {
      to: config.agent_id,
      conversation_id: conversationId,
      turn_number: 1,
      kind: "request",
      body: "Reply through send_to_agent",
      meta: { done: false, propose_next: "" },
      owner: { kind: "user", id: "operator" },
    },
    ext: {},
  } as Envelope;
}

function failureNotices(envelopes: Envelope[]): Envelope[] {
  return envelopes.filter(
    (envelope) =>
      envelope.type === "inter_agent_message" &&
      envelope.payload.error !== undefined,
  );
}

async function runPeerTurn(
  conversationId: string,
  env: NodeJS.ProcessEnv,
  check: (host: GrokHost, envelopes: Envelope[], outbound: Envelope[],
    callbacks: ServerLinkOptions) => Promise<void>,
  rejectReplies = false,
  permissionTimeoutMs?: number,
  operatorInstruction = false,
): Promise<void> {
  const envelopes: Envelope[] = [];
  const outbound: Envelope[] = [];
  let callbacks!: ServerLinkOptions;
  let probe!: Promise<void>;
  const work = runGrokCli({
    parseCliArgs: () => ({ configPath: "fixture" }),
    loadConfig: () => ({ ...config, ...(permissionTimeoutMs === undefined
      ? {} : { permission_timeout_ms: permissionTimeoutMs }) }),
    loadWrapperBuildInfo: () => buildInfo,
    createHost: (options) =>
      new GrokHost({ ...options, executable, env }),
    createServerLink: (_url, _id, options) => {
      callbacks = options;
      return recordingLink(options, envelopes, outbound, rejectReplies);
    },
    onHostCreated: (host) => {
      probe = (async () => {
        await vi.waitFor(() => expect(host.state).toBe("waiting_input"), {
          timeout: 5_000,
        });
        if (operatorInstruction) callbacks.onInstruction?.("permission");
        else callbacks.onInterAgentMessage?.(peerMessage(conversationId));
        await check(host, envelopes, outbound, callbacks);
      })().finally(() => host.close());
      void probe.catch(() => host.close());
    },
  });
  await work;
  await probe;
}

describe("runGrokCli interrupted peer notice (issue 1733)", () => {
  it("reports an operator denial as an interrupted peer notice", async () => {
    await runPeerTurn("denied-peer", {
      ...process.env, KAOIRO_TEST_GROK_DENY_PEER: "1",
    }, async (_host, envelopes, _outbound, callbacks) => {
      await vi.waitFor(() => expect(envelopes.some(e =>
        e.type === "permission_request")).toBe(true));
      const request = envelopes.find(e => e.type === "permission_request")!;
      callbacks.onPermissionDecision?.({
        request_id: String(request.payload.request_id), allow: false,
      });
      await vi.waitFor(() => expect(failureNotices(envelopes)).toHaveLength(1));
      expect(failureNotices(envelopes)[0]?.payload.error).toMatchObject({
        code: "interrupted",
      });
      expect(envelopes.filter(e => e.type === "log" &&
        e.payload.text === "grok turn failed")).toHaveLength(0);
    });
  }, 15_000);

  it("logs a failed operator turn after a permission timeout", async () => {
    await runPeerTurn("timeout", { ...process.env }, async (_host, envelopes) => {
      await vi.waitFor(() => expect(envelopes.filter(e => e.type === "log" &&
        e.payload.text === "grok turn failed")).toHaveLength(1));
    }, false, 10, true);
  }, 15_000);

  it("does not log a failure after an operator denies permission", async () => {
    await runPeerTurn("denied", { ...process.env },
      async (_host, envelopes, _outbound, callbacks) => {
        await vi.waitFor(() => expect(envelopes.some(e =>
          e.type === "permission_request")).toBe(true));
        const request = envelopes.find(e => e.type === "permission_request")!;
        callbacks.onPermissionDecision?.({
          request_id: String(request.payload.request_id), allow: false,
        });
        await vi.waitFor(() => expect(envelopes.some(e => e.type === "result")).toBe(true));
        expect(envelopes.filter(e => e.type === "log" &&
          e.payload.text === "grok turn failed")).toHaveLength(0);
      }, false, undefined, true);
  }, 15_000);

  it("sends one interrupted notice when a peer turn is interrupted", async () => {
    await runPeerTurn(
      "held-peer",
      { ...process.env, KAOIRO_TEST_GROK_HOLD_PEER: "1" },
      async (host, envelopes) => {
        await vi.waitFor(() => expect(host.state).toBe("tool_running"), {
          timeout: 5_000,
        });
        await host.interrupt();
        await vi.waitFor(() => expect(failureNotices(envelopes)).toHaveLength(1), {
          timeout: 5_000,
        });
        expect(host.state).toBe("waiting_input");
        expect(failureNotices(envelopes)).toHaveLength(1);
        expect(failureNotices(envelopes)[0]?.payload).toMatchObject({
          to: "peer",
          conversation_id: "held-peer",
          kind: "inform",
          error: { code: "interrupted" },
        });
        expect(envelopes.find((envelope) => envelope.type === "result")?.ext)
          .toMatchObject({ interrupted: true });
      },
    );
  }, 15_000);

  it("sends no failure notice when a successful turn leaves the reply unaccepted", async () => {
    await runPeerTurn(
      "ok-peer",
      { ...process.env },
      async (_host, envelopes, outbound) => {
        await vi.waitFor(
          () => expect(envelopes.some((envelope) => envelope.type === "result")).toBe(true),
          { timeout: 5_000 },
        );
        const result = envelopes.find((envelope) => envelope.type === "result");
        expect(result?.payload).toMatchObject({ is_error: false });
        expect(result?.payload).toEqual(expect.objectContaining({
          text: expect.stringContaining("server rejected the message"),
        }));
        expect(outbound).toHaveLength(1);
        expect(outbound[0]?.payload).toMatchObject({
          to: "peer",
          conversation_id: "ok-peer",
          kind: "response",
        });
        expect(failureNotices(envelopes)).toEqual([]);
      },
      true,
    );
  }, 15_000);
});
