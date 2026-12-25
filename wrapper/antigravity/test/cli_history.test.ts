import "../../../scripts/test/fixtures/test-isolation.mjs";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { Envelope, ToolDescriptor, WrapperConfig } from "@kaoiro/agent-common";
import { runAntigravityCli } from "../src/cli.js";
import { AntigravityHost } from "../src/host.js";
import { writeFakeAgy } from "./fake_agy_executable.js";

async function waitFor(done: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 4_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await new Promise(r => setTimeout(r, 10));
  }
}

/** The production CLI and host on the fake `agy`, resuming session `s`. */
async function withCli(
  onHostCreated: (cli: { options: Record<string, any>; tools: ToolDescriptor[]; events: unknown[] }) => void,
  exercise: (cli: { host: AntigravityHost; options: Record<string, any>; events: unknown[] }) => Promise<void>,
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "kaoiro-agy-385-cli-"));
  let host: AntigravityHost | undefined;
  let running: Promise<void> | undefined;
  try {
    const path = join(root, "config.json");
    const config: WrapperConfig = {
      agent_id: "history", persona: { id: "p", name: "P", sprite_set: "p" },
      display_name: "P", server_url: "ws://unused", resume_session_id: "s",
      antigravity_cli_path: writeFakeAgy(root), sandbox: "danger-full-access",
      approval: "never", network_access: true,
    } as WrapperConfig;
    writeFileSync(path, JSON.stringify(config));
    const events: unknown[] = [];
    let options: Record<string, any> = {};
    let tools: ToolDescriptor[] = [];
    running = runAntigravityCli({
      parseCliArgs: () => ({ configPath: path }),
      probeSshAgentIdentities: async () => "unknown",
      createHost: (value, hostOptions) => {
        tools = hostOptions.toolDescriptors as ToolDescriptor[];
        return new AntigravityHost(value, hostOptions);
      },
      onHostCreated: value => { host = value; onHostCreated({ options, tools, events }); },
      createServerLink: (_url, _id, value) => {
        options = value as unknown as Record<string, any>;
        queueMicrotask(() => {
          options.onHydration({ replay_required: true, replay_id: "r" });
          options.onPersonaPrompt("persona");
          options.onInterAgentDeliveryStatus?.({ acked_seq: 0 });
        });
        return {
          captureHistoryReplayFence: () => () => true,
          sendHistoryReset: (id: string) => events.push(["reset", id]),
          sendHistoryReplayComplete: (id: string) => events.push(["complete", id]),
          sendReplayIa: () => {}, setSessionId: () => {}, close: () => {},
          send: (envelope: Envelope) => events.push(envelope),
          reportDisconnectIntent: () => {},
          waitForPermissionSyncNegotiation: async () => false,
        } as never;
      },
    });
    await waitFor(() => host !== undefined, "host");
    await exercise({ host: host!, options, events });
  } finally {
    await host?.close();
    await running?.catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
}

const completed = (events: unknown[]) => events.some(e => Array.isArray(e) && e[0] === "complete");
const envelopes = (events: unknown[], type: string) => events.filter((e): e is Envelope =>
  !!e && !Array.isArray(e) && typeof e === "object" && (e as Envelope).type === type);

it("restores a resumed session before publishing a queued instruction", async () => {
  await withCli(({ options, tools, events }) => {
    options.onInstruction("ECHO queued");
    // Only the instruction row is held; the approval request goes out at once.
    void tools.find(tool => tool.name === "request_session_reset")!.handler({ mode: "new" });
    const [request] = envelopes(events, "permission_request");
    expect(request).toBeDefined();
    expect(envelopes(events, "log")).toEqual([]);
    options.onPermissionDecision({ request_id: request!.payload.request_id, allow: false });
  }, async ({ events }) => {
    await waitFor(() => completed(events), "history");
    const rows = envelopes(events, "log");
    expect(rows.map(row => row.payload.text)).toEqual(expect.arrayContaining([
      "Restored history; original times are unavailable.", "past input", "past answer", "ECHO queued",
    ]));
    expect(rows.findIndex(row => row.payload.text === "ECHO queued"))
      .toBeGreaterThan(rows.findIndex(row => row.payload.text === "past answer"));
    expect(Date.parse(rows.find(row => row.payload.text === "ECHO queued")!.ts))
      .toBeGreaterThan(Date.parse(rows.find(row => row.payload.text === "past answer")!.ts));
    expect(events.some(e => Array.isArray(e) && e[0] === "reset")).toBe(true);
  });
});

it.each(["close", "fail-stop"])("still publishes the partial answer after a %s", async how => {
  await withCli(({ options }) => options.onInstruction("HANGTOOL run_command {}"), async ({ host, options, events }) => {
    // The turn runs before the replay, so its instruction row is still held.
    await waitFor(() => envelopes(events, "state_change").some(e => e.state === "thinking"), "answer text");
    expect(envelopes(events, "log").some(row => row.payload.kind === "user")).toBe(false);
    const before = events.length;
    const later = () => envelopes(events.slice(before), "log").map(row => row.payload.kind);
    if (how === "close") void host.close();
    else expect(host.failStopForWatchdogAttributionUnknown()).toBe(true);
    await waitFor(() => later().includes("assistant"), "the partial answer");
    expect(later()).toEqual(["user", "assistant"]);
    if (how === "close") return;
    options.onInstruction("after the stop");
    expect(envelopes(events, "log").at(-1)?.payload.text).toBe("after the stop");
  });
});
