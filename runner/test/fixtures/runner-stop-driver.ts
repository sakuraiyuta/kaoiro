import "../../../scripts/test/fixtures/test-isolation.mjs";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runRunnerCli } from "../../src/runner-cli.js";
import { makeLauncher } from "../../src/spawn.js";
import type { RunnerLinkOptions } from "../../src/transport.js";

const cwd = process.argv[2]!;
const path = join(cwd, "runner.json");
const wrapper = fileURLToPath(new URL("./runner-stop-wrapper.mjs",
  import.meta.url));
writeFileSync(path, JSON.stringify({
  host_id: "fixture", cwd_allowlist: [cwd], capabilities: ["claude-code"],
  server_url: "ws://runner.invalid/runner",
}));
let controls!: RunnerLinkOptions;
await runRunnerCli({
  makeLauncher: () => {
    const launch = makeLauncher([process.execPath, wrapper]);
    return (...args) => {
      const child = launch(...args);
      child.on("exit", () => writeFileSync(join(cwd, args[0] + ".exit"), ""));
      return child;
    };
  },
  createRunnerLink: (_url, _host, options) => {
    controls = options;
    return {
      sendSpawnResult() {}, sendSessions() {}, sendResetResult() {},
      sendStopAgent() {}, sendCatalogResult() {}, updateRegister() {},
      close() {},
    };
  },
}, [path]);
process.on("SIGINT", () => writeFileSync(join(cwd, "runner.sigint"), ""));
for (const id of ["fixture.first", "fixture.second"]) {
  controls.onSpawn?.({
    agent_id: id, cwd, token: "dummy", engine: "claude-code",
    display_name: "Sample",
    persona: { id: "sample", name: "Sample", sprite_set: "sample" },
    server_url: "ws://runner.invalid/wrapper",
  });
}
