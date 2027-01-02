import "../../../scripts/test/fixtures/test-isolation.mjs";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { ServerLink, ServerLinkOptions } from "@kaoiro/wrapper-core";
import {
  CLOSE_CONVERSATION_TOOL_FQN,
  REQUEST_SESSION_RESET_TOOL_FQN,
  type Envelope,
  type WrapperConfig,
} from "@kaoiro/agent-common";
import { runGrokCli, type GrokCliDependencies } from "../src/cli.js";
import { GrokHost } from "../src/host.js";

// Issue #658: request_session_reset on Grok, through the real CLI and host
// against the fixture agent, which calls the tool over the ToolHost.

const baseConfig: WrapperConfig = {
  agent_id: "reset.grok",
  display_name: "Reset fixture",
  server_url: "ws://127.0.0.1:1/agent",
  sandbox: "workspace-write",
  network_access: true,
  persona: { id: "default", name: "Default", sprite_set: "default" },
};
const buildInfo = {
  revision: "unknown", dirty: false, built_at: "unknown", version: "unknown", channel: "dev" as const,
};
const executable = fileURLToPath(new URL("./fixtures/grok.mjs", import.meta.url));

type ResetCall = { kind: "reset"; mode: string; reason?: string };
type Entry = { kind: "envelope"; envelope: Envelope } | ResetCall;
interface Context {
  host: GrokHost;
  options: ServerLinkOptions;
  log: Entry[];
  envelopes: () => Envelope[];
  results: () => string[];
  resets: () => ResetCall[];
  permissionRequests: () => Envelope[];
  events: () => Record<string, unknown>[];
}
interface Setup {
  answer?: "allow" | "deny" | "none";
  config?: Partial<WrapperConfig>;
  replies?: ({ requestId: string } | Error)[];
  dependencies?: Pick<GrokCliDependencies, "resetApprovalTimeoutMs">;
  build?: { line: string; running: string };
  link?: Partial<ServerLink>;
}

const settle = (ms = 300) => new Promise((resolve) => setTimeout(resolve, ms));
const reservedNotice = "[kaoiro] The session reset you reserved (mode: new) was cancelled: ";
const refusedNotice = "[kaoiro] The session reset you requested (mode: new) was not carried out. ";

async function withCli(setup: Setup, exercise: (context: Context) => Promise<void>) {
  const cwd = mkdtempSync(join(tmpdir(), "kaoiro-sakura658-reset-"));
  const eventsFile = join(cwd, "events.jsonl");
  const buildFile = join(cwd, "build.json");
  if (setup.build) writeFileSync(buildFile, JSON.stringify(setup.build));
  const log: Entry[] = [];
  const replies = [...(setup.replies ?? [{ requestId: "reset-1" }])];
  let linkOptions!: ServerLinkOptions;
  let probe!: Promise<void>;
  const envelopes = () => log.flatMap((entry) => entry.kind === "envelope" ? [entry.envelope] : []);
  try {
    await runGrokCli({
      parseCliArgs: () => ({ configPath: "fixture" }),
      loadConfig: () => ({ ...baseConfig, ...setup.config }),
      loadWrapperBuildInfo: () => buildInfo,
      ...setup.dependencies,
      createHost: (options) => new GrokHost({ ...options, executable,
        env: { ...(options.env ?? process.env), KAOIRO_TEST_GROK_EVENTS: eventsFile,
          ...(setup.build ? { KAOIRO_TEST_GROK_BUILD_FILE: buildFile } : {}) } }),
      createServerLink: (_url, _id, options) => {
        linkOptions = options;
        queueMicrotask(() => options.onPersonaPrompt?.("fixture rules"));
        const answer = setup.answer ?? "allow";
        return {
          send: (envelope: Envelope) => {
            log.push({ kind: "envelope", envelope });
            if (envelope.type !== "permission_request" || answer === "none") return;
            queueMicrotask(() => options.onPermissionDecision?.({
              request_id: String(envelope.payload.request_id), allow: answer === "allow",
            }));
          },
          requestSessionReset: (mode: string, reason?: string) => {
            log.push({ kind: "reset", mode, ...(reason !== undefined ? { reason } : {}) });
            const next = replies.shift() ?? new Error("unknown_error");
            return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
          },
          setSessionId: () => {},
          currentSessionId: () => null,
          requestDirectory: async () => ({ agents: [], users: [] }),
          requestInterAgentDeliveryStatus: async () => ({ issued_seq: 0, acked_seq: 0, lost_count: 0 }),
          noticeAttributionMode: () => "legacy",
          deliveryIncarnation: () => "fixture-incarnation",
          deliveryGeneration: () => "fixture-generation",
          reportDisconnectIntent: async () => {},
          acknowledgeInterAgentDelivery: () => {},
          sendInterAgent: async () => ({ kind: "accepted", stamp: null }),
          setStatusLine: async () => ({ kind: "ok" }),
          readStatusLine: async () => ({ kind: "error", reason: "not_found" }),
          close: () => {},
          ...setup.link,
        } as unknown as ServerLink;
      },
      cwd,
      onHostCreated: (host) => {
        probe = (async () => {
          await vi.waitFor(() => expect(host.state).toBe("waiting_input"), { timeout: 5_000 });
          await exercise({
            host,
            options: linkOptions,
            log,
            envelopes,
            results: () => envelopes().filter((e) => e.type === "result")
              .map((e) => String(e.payload.text ?? "")),
            resets: () => log.filter((entry): entry is ResetCall => entry.kind === "reset"),
            permissionRequests: () => envelopes().filter((e) => e.type === "permission_request"),
            events: () => existsSync(eventsFile)
              ? readFileSync(eventsFile, "utf8").trim().split("\n")
                .map((line) => JSON.parse(line) as Record<string, unknown>)
              : [],
          });
        })().finally(() => host.close());
        void probe.catch(() => {});
      },
    });
    await probe;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

describe("grok request_session_reset (issue #658)", () => {
  it("advertises session reset with both modes from the first state_change", async () => {
    await withCli({}, async ({ host, envelopes }) => {
      const advertised = { supports_session_reset: true, session_reset_modes: ["new", "clear"] };
      expect(host.statusExtSnapshot().session_capabilities).toMatchObject(advertised);
      const first = envelopes().find((e) => e.type === "state_change");
      expect(first?.ext?.session_capabilities).toMatchObject(advertised);
    });
  });

  it("sends an approved reservation after the turn's ready state_change", async () => {
    await withCli({}, async ({ host, log, resets, permissionRequests, results }) => {
      await host.send("reset:new:end");
      await vi.waitFor(() => expect(resets()).toHaveLength(1));
      expect(resets()[0]).toEqual({ kind: "reset", mode: "new", reason: "fixture reset" });
      expect(permissionRequests()).toHaveLength(1);
      expect(permissionRequests()[0]!.payload.tool_name).toBe(REQUEST_SESSION_RESET_TOOL_FQN);
      expect(results().at(-1)).not.toContain('"isError":true');
      const at = log.findIndex((entry) => entry.kind === "reset");
      const before = log.slice(0, at).flatMap((entry) => entry.kind === "envelope" ? [entry.envelope] : []);
      expect(before.filter((e) => e.type === "state_change").at(-1)?.state).toBe("waiting_input");
      expect(before.some((e) => e.type === "result")).toBe(true);
      await settle();
      expect(results().some((text) => text.startsWith("[kaoiro]"))).toBe(false);
    });
  });

  it("reserves nothing when the operator denies", async () => {
    await withCli({ answer: "deny" }, async ({ host, resets, results }) => {
      await host.send("reset:new:end");
      expect(results().at(-1)).toContain("was not approved by the operator");
      await settle();
      expect(resets()).toEqual([]);
      expect(results().some((text) => text.startsWith("[kaoiro]"))).toBe(false);
    });
  });

  it.each([
    ["cancel", "the turn was interrupted"],
    ["fail", "the turn failed"],
  ])("drops the reservation of a turn that ends %s, with a notice", async (end, why) => {
    await withCli({}, async ({ host, resets, results }) => {
      await host.send(`reset:new:${end}`).catch(() => {});
      await vi.waitFor(() => expect(results().some((text) => text.startsWith(reservedNotice + why)))
        .toBe(true), { timeout: 5_000 });
      expect(resets()).toEqual([]);
    });
  });

  it("refuses a call made after its turn ended before asking the operator", async () => {
    await withCli({}, async ({ host, events, permissionRequests, resets }) => {
      await host.send("reset-late");
      await vi.waitFor(() => expect(events().some((e) => e.event === "late-reset")).toBe(true),
        { timeout: 5_000 });
      const late = events().find((e) => e.event === "late-reset")!;
      expect(late.isError).toBe(true);
      expect(String(late.text)).toContain("is no longer live. Nothing was reserved");
      expect(permissionRequests()).toEqual([]);
      await settle();
      expect(resets()).toEqual([]);
    });
  });

  it("reserves nothing for an operator answer that arrives after an interrupt", async () => {
    await withCli({ answer: "none" }, async ({ host, options, permissionRequests, resets, results }) => {
      const turn = host.send("reset:new:end").catch(() => {});
      await vi.waitFor(() => expect(permissionRequests()).toHaveLength(1), { timeout: 5_000 });
      await host.interrupt();
      await turn;
      options.onPermissionDecision?.({
        request_id: String(permissionRequests()[0]!.payload.request_id), allow: true,
      });
      await settle();
      expect(resets()).toEqual([]);
      expect(host.statusExtSnapshot()).not.toHaveProperty("pending_permission");
      expect(results().some((text) => text.startsWith("[kaoiro]"))).toBe(false);
    });
  });

  it("denies an unanswered approval at the cap when no timeout is configured", async () => {
    await withCli({ answer: "none", dependencies: { resetApprovalTimeoutMs: 200 } },
      async ({ host, resets, results }) => {
        await host.send("reset:new:end");
        expect(results().at(-1)).toContain("permission request timed out");
        await settle();
        expect(resets()).toEqual([]);
      });
  });

  it("lets a shorter permission_timeout_ms win over the cap", async () => {
    await withCli({ answer: "none", config: { permission_timeout_ms: 200 },
      dependencies: { resetApprovalTimeoutMs: 60_000 } }, async ({ host, resets, results }) => {
      await host.send("reset:new:end");
      expect(results().at(-1)).toContain("permission request timed out");
      await settle();
      expect(resets()).toEqual([]);
    });
  });

  it("tells the agent about a lifecycle failure of its own request, behind earlier input", async () => {
    await withCli({}, async ({ host, options, resets, results }) => {
      await host.send("reset:new:end");
      await vi.waitFor(() => expect(resets()).toHaveLength(1));
      await settle(50);
      options.onSessionResetFailed?.({ requestId: "another-request", reason: "spawn_failed" });
      options.onInstruction?.("queued-first");
      options.onSessionResetFailed?.({ requestId: "reset-1", reason: "spawn_failed" });
      await vi.waitFor(() => expect(results().some((text) => text.startsWith(refusedNotice)))
        .toBe(true), { timeout: 5_000 });
      const texts = results();
      const notices = texts.filter((text) => text.startsWith(refusedNotice));
      expect(notices).toHaveLength(1);
      expect(notices[0]).toContain("The server refused it: spawn_failed");
      expect(texts.indexOf("queued-first")).toBeGreaterThan(-1);
      expect(texts.indexOf("queued-first")).toBeLessThan(texts.indexOf(notices[0]!));
    });
  });

  it("tells the agent about a lifecycle failure behind an inter-agent message received earlier", async () => {
    await withCli({}, async ({ host, options, resets, results }) => {
      await host.send("reset:new:end");
      await vi.waitFor(() => expect(resets()).toHaveLength(1));
      await settle(50);
      options.onInterAgentMessage?.({
        version: "0", agent_id: "peer", persona: { id: "peer", name: "Peer", sprite_set: "peer" },
        display_name: "Peer", ts: "2026-12-07T00:00:00Z", type: "inter_agent_message",
        state: "idle", delivery_seq: 1,
        payload: { to: "test.grok", conversation_id: "reset-order", turn_number: 1,
          kind: "request", body: "peer first", meta: { done: false, propose_next: "" },
          owner: { kind: "user", id: "operator" } },
        ext: {},
      } as unknown as Envelope);
      options.onSessionResetFailed?.({ requestId: "reset-1", reason: "spawn_failed" });
      await vi.waitFor(() => expect(results().some((text) => text.startsWith(refusedNotice)))
        .toBe(true), { timeout: 5_000 });
      const texts = results();
      const peer = texts.findIndex((text) => text.includes("conversation_id=reset-order"));
      const notice = texts.findIndex((text) => text.startsWith(refusedNotice));
      expect(peer).toBeGreaterThan(-1);
      expect(peer).toBeLessThan(notice);
    });
  });

  it("retries agent_busy once, then tells the agent it was not carried out", async () => {
    await withCli({ replies: [new Error("agent_busy"), new Error("agent_busy")] },
      async ({ host, resets, results }) => {
        await host.send("reset:new:end");
        await vi.waitFor(() => expect(results().some((text) => text.startsWith(refusedNotice)))
          .toBe(true), { timeout: 10_000 });
        expect(resets()).toHaveLength(2);
        expect(results().find((text) => text.startsWith(refusedNotice)))
          .toContain("The server refused it: agent_busy");
      });
  }, 15_000);
});

describe("tools with a dialog of their own, when Grok asks first (issue #1793)", () => {
  const build = { line: "grok 2.0.21 (87734434fd21, public 1.0.112) [unified]", running: "2.0.21" };
  const close = vi.fn(async (id: string) => ({ status: "closed", conversation_id: id }));
  const tools = [
    { name: "request_session_reset", fqn: REQUEST_SESSION_RESET_TOOL_FQN, args: { mode: "new" } },
    { name: "close_conversation", fqn: CLOSE_CONVERSATION_TOOL_FQN,
      args: { conversation_id: "0b0f3c1e-6f0b-4c1c-9a53-0f6a3c1d2e4f" } },
  ];
  it.each(tools.flatMap((tool) => (["deny", "allow"] as const).map((answer) => ({ ...tool, answer }))))(
    "$name still asks the operator once, and $answer decides it", async ({ name, fqn, args, answer }) => {
      close.mockClear();
      await withCli({ answer, build, link: { requestConversationClose: close,
        conversationToolsUnavailable: () => undefined } as unknown as Partial<ServerLink> },
        async ({ host, permissionRequests, resets, events, results }) => {
          await host.send("ask:" + JSON.stringify({
            options: [{ optionId: "allow-once", name: "Allow", kind: "allow_once" },
              { optionId: "reject-once", name: "Reject", kind: "reject_once" }],
            toolCall: { title: "ask", _meta: { "x.ai/requestingSessionId": "fixture-session" },
              rawInput: { variant: "MCPTool", tool_name: `kaoiro__${name}`, tool_input: args } },
            call: { name, arguments: args },
          }));
          expect(events().find((e) => e.event === "own-ask-response")?.answer)
            .toEqual({ outcome: "selected", optionId: "allow-once" });
          expect(permissionRequests().map((e) => e.payload.tool_name)).toEqual([fqn]);
          const effects = () => resets().length + close.mock.calls.length;
          if (answer === "allow") await vi.waitFor(() => expect(effects()).toBe(1));
          else {
            expect(results().at(-1)).toContain("not approved by the operator");
            await settle();
            expect(effects()).toBe(0);
          }
        });
    });
});

describe("a question and its call (issue #2299)", () => {
  const states = (all: Envelope[]) => all.filter((e) => e.type === "state_change");
  const shown = (e: Envelope | undefined) =>
    (e?.ext.pending_question as { request_id: string } | undefined)?.request_id;
  const after = (all: Envelope[]) => states(all.slice(all.map((e) => e.type).lastIndexOf("result")));
  const asked = async ({ envelopes }: Context) => {
    await vi.waitFor(() => expect(states(envelopes()).some(shown)).toBe(true), { timeout: 5_000 });
    return shown(states(envelopes()).find(shown))!;
  };
  const open = ({ envelopes }: Context, count: number) => vi.waitFor(() => expect(envelopes()
    .filter((e) => /^(permission|question)_request$/.test(e.type))).toHaveLength(count), { timeout: 5_000 });
  const gone = ({ envelopes }: Context) => vi.waitFor(() => expect(states(envelopes()).slice(-1)
    .map((e) => [e.state, shown(e)])).toEqual([["waiting_input", undefined]]), { timeout: 5_000 });

  it("closes outside a turn when Grok gives the call up", async () => {
    await withCli({}, async (context) => {
      await context.host.send("question:late:300");
      await asked(context);
      await gone(context);
    });
  });

  it("can be answered outside a turn", async () => {
    await withCli({}, async (context) => {
      await context.host.send("question:late");
      context.options.onQuestionResponse?.({
        request_id: await asked(context), answers: { "Go?": "Yes" } });
      await vi.waitFor(() => expect(String(context.events()
        .find((e) => e.event === "answer")?.text)).toContain("Yes"), { timeout: 5_000 });
      await gone(context);
    });
  });

  it("shows no step when the host closes with one open outside and one in a turn", async () => {
    await withCli({}, async (context) => {
      await context.host.send("question:late");
      await asked(context);
      void context.host.send("question:own").catch(() => {});
      await open(context, 2);
      const before = states(context.envelopes()).length;
      context.host.close();
      await context.host.closed;
      // What a turn without a question sends when the host closes.
      expect(states(context.envelopes()).slice(before).map((e) => e.state))
        .toEqual(["error", "waiting_input"]);
    });
  });

  it("leaves the end of a peer's turn one marked state without it", async () => {
    await withCli({}, async (context) => {
      await context.host.send("question:late");
      const id = await asked(context);
      context.options.onInterAgentMessage?.({
        version: "0", agent_id: "peer", type: "inter_agent_message", state: "idle", ext: {},
        payload: { to: "reset.grok", conversation_id: "c", turn_number: 1, kind: "request",
          body: "hi", meta: { done: false, propose_next: "" } },
      } as unknown as Envelope);
      await vi.waitFor(() => expect(context.results()).toHaveLength(2), { timeout: 5_000 });
      const all = states(context.envelopes());
      const ends = after(context.envelopes());
      expect(shown(all[all.indexOf(ends[0]!) - 1])).toBe(id);
      expect(ends.map((e) => [e.state, e.ext.turn_origin, shown(e)]))
        .toEqual([["waiting_input", "peer", undefined]]);
    });
  });

  it.each(["permission", "question:own", "question:late question:own"])(
    "a turn cancelled during %s leaves one state and no running watchdog", async (text) => {
      await withCli({ answer: "none", config: { turn_watchdog_inactivity_ms: 1_000 } },
        async (context) => {
          const { host, envelopes } = context;
          const [last, before] = text.split(" ").reverse();
          if (before) await host.send(before).then(() => open(context, 1));
          const turn = host.send(last!);
          await open(context, before ? 2 : 1);
          await host.interrupt();
          await turn;
          await settle(1_400);
          expect(after(envelopes()).map((e) => e.state)).toEqual(["waiting_input"]);
          await host.send("hello");
        });
    });
});
