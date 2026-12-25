import "../../../scripts/test/fixtures/test-isolation.mjs";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { Envelope, WrapperConfig } from "@kaoiro/agent-common";
import { runAntigravityCli } from "../src/cli.js";
import type { AntigravityHost } from "../src/host.js";
import { writeFakeAgy } from "./fake_agy_executable.js";

it("restores a resumed session before publishing a queued instruction", async () => {
  const root = mkdtempSync(join(tmpdir(), "momo-385-cli-"));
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
    running = runAntigravityCli({
      parseCliArgs: () => ({ configPath: path }),
      probeSshAgentIdentities: async () => "unknown",
      onHostCreated: value => { host = value; options.onInstruction("ECHO queued"); },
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
    const deadline = Date.now() + 10_000;
    while (!events.some(e => Array.isArray(e) && e[0] === "complete")) {
      if (Date.now() > deadline) throw new Error("history did not complete");
      await new Promise(r => setTimeout(r, 10));
    }
    const rows = events.filter((e): e is Envelope => !!e && !Array.isArray(e) &&
      typeof e === "object" && (e as Envelope).type === "log");
    expect(rows.map(row => row.payload.text)).toEqual(expect.arrayContaining([
      "Restored history; original times are unavailable.", "past input", "past answer", "ECHO queued",
    ]));
    expect(rows.findIndex(row => row.payload.text === "ECHO queued"))
      .toBeGreaterThan(rows.findIndex(row => row.payload.text === "past answer"));
    expect(Date.parse(rows.find(row => row.payload.text === "ECHO queued")!.ts))
      .toBeGreaterThan(Date.parse(rows.find(row => row.payload.text === "past answer")!.ts));
    expect(events.some(e => Array.isArray(e) && e[0] === "reset")).toBe(true);
  } finally {
    await host?.close();
    await running?.catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});
