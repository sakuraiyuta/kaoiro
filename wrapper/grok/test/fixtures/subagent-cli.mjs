import { runGrokCli } from "../../dist/cli.js";
import { GrokHost } from "../../dist/host.js";
import { fileURLToPath } from "node:url";

const envelopes = [];
const config = { agent_id: "grok-ring", display_name: "Grok",
  persona: { id: "default", name: "Default", sprite_set: "default" },
  server_url: "ws://127.0.0.1:1/agent", sandbox: "workspace-write",
  network_access: true };
let probe;
await runGrokCli({
  parseCliArgs: () => ({ configPath: "fixture" }), loadConfig: () => config,
  loadWrapperBuildInfo: () => ({ revision: "unknown", dirty: false,
    built_at: "unknown", version: "unknown", channel: "dev" }),
  cwd: process.argv[2],
  createHost: options => new GrokHost({ ...options,
    executable: fileURLToPath(new URL("./grok.mjs", import.meta.url)) }),
  createServerLink: (_url, _id, options) => {
    queueMicrotask(() => options.onPersonaPrompt?.("fixture"));
    return { send: envelope => envelopes.push(envelope), setSessionId: () => {},
      currentSessionId: () => null, reportDisconnectIntent: async () => {}, close: () => {} };
  },
  onHostCreated: host => {
    probe = (async () => {
      const deadline = Date.now() + 10_000;
      while (host.state !== "waiting_input") {
        if (Date.now() > deadline) throw new Error("host did not become ready");
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      await host.send("subagent-start");
      await host.send("parent-finished");
      await host.send("subagent-start-2");
      await host.send("subagent-finish");
      await host.send("subagent-finish-2");
    })().finally(() => host.close());
    void probe.catch(() => {});
  },
});
await probe;
process.stdout.write(JSON.stringify(envelopes));
