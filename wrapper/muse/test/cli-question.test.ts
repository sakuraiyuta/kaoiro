// issue #2299: a question ends with its call, and a wait with its turn.
import "../../../scripts/test/fixtures/test-isolation.mjs";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import type { ServerLink, ServerLinkOptions } from "@kaoiro/wrapper-core";
import type { Envelope } from "@kaoiro/agent-common";
import { runMuseCli } from "../src/cli.js";
import { MuseHost } from "../src/host.js";

const until = (check: () => void) => vi.waitFor(check, { timeout: 5_000 });
const states = (all: Envelope[]) => all.filter((e) => e.type === "state_change");
const shown = (e: Envelope) => e.ext.pending_question !== undefined;

async function withCli(exercise: (host: MuseHost, sent: Envelope[], root: string) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "muse-question-cli-"));
  const envelopes: Envelope[] = [];
  let host!: MuseHost;
  const work = runMuseCli({
    parseCliArgs: () => ({ configPath: "unused" }),
    loadConfig: () => ({ agent_id: "muse-test", server_url: "ws://localhost",
      persona: { id: "p", name: "P", sprite_set: "p" }, display_name: "P" }),
    loadWrapperBuildInfo: () => ({ revision: "", dirty: false, built_at: "", version: "", channel: "dev" }),
    createServerLink: (_url, _id, options: ServerLinkOptions) => {
      queueMicrotask(() => options.onPersonaPrompt?.("persona"));
      return { send: (e: Envelope) => envelopes.push(e), close() {}, setSessionId() {},
        reportDisconnectIntent: async () => {} } as unknown as ServerLink;
    },
    createHost: (options) => new MuseHost({ ...options, cwd: root, watchdogTimeoutMs: 1_000,
      executable: fileURLToPath(new URL("./fixtures/muse.mjs", import.meta.url)),
      env: { ...process.env, HOME: root, XDG_CONFIG_HOME: join(root, "config"),
        KAOIRO_TEST_CANCEL_FILE: join(root, "cancels") } }),
    onHostCreated: (value) => { host = value; },
  });
  try {
    await until(() => expect(host?.state).toBe("waiting_input"));
    await exercise(host, envelopes, root);
  } finally {
    host?.close();
    await work;
    rmSync(root, { recursive: true, force: true });
  }
}

it("closes in its turn when Muse gives the call up", async () => {
  await withCli(async (host, envelopes) => {
    const turn = host.send("question:own:300");
    await until(() => expect(states(envelopes).some(shown)).toBe(true));
    await until(() => expect(shown(states(envelopes).at(-1)!)).toBe(false));
    expect(envelopes.some((e) => e.type === "result")).toBe(false);
    await host.interrupt();
    await turn;
  });
});

it("stays open when it was asked outside a turn, where other tools are void", async () => {
  await withCli(async (host, envelopes) => {
    await host.send("question:late");
    await until(() => expect(envelopes.some((e) => e.type === "question_request")).toBe(true));
    expect(states(envelopes).some(shown)).toBe(false);
    await host.send("hello");
    expect(states(envelopes).some(shown)).toBe(true);
    expect(envelopes.some((e) => e.type === "permission_request")).toBe(false);
  });
});

it("shows no step when the host closes with it open", async () => {
  await withCli(async (host, envelopes) => {
    void host.send("question:own").catch(() => {});
    await until(() => expect(host.state).toBe("waiting_question"));
    const before = states(envelopes).length;
    host.close();
    await host.closed;
    // What a turn without a question sends when the host closes.
    expect(states(envelopes).slice(before).map((e) => e.state)).toEqual(["error", "waiting_input"]);
  });
});

it.each(["hold-permission", "question:own"])(
  "a turn cancelled during %s leaves no tool state and no running watchdog", async (text) => {
    await withCli(async (host, envelopes, root) => {
      const turn = host.send(text);
      await until(() => expect(host.state).toMatch(/^waiting_[pq]/));
      await host.interrupt();
      await turn;
      await new Promise((resolve) => setTimeout(resolve, 1_400));
      const end = envelopes.findIndex((e) => e.type === "result");
      expect(states(envelopes.slice(end)).map((e) => e.state)).toEqual(["waiting_input"]);
      expect(readFileSync(join(root, "cancels"), "utf8")).toBe("cancel\n");
      await host.send("hello");
    });
  });
