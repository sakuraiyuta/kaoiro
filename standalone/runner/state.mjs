import { randomUUID } from "node:crypto";
import {
  linkSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";

const [command, ...engines] = process.argv.slice(2);
const home = process.env.HOME;
const envPath = join(home, "runner.env");
const configPath = join(home, "runner.config.json");

function refuse(reason) {
  console.error("standalone-runner:", reason);
  process.exit(78);
}

function owned(path, directory = false) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (stat.uid !== process.getuid() ||
      (directory ? !stat.isDirectory() : !stat.isFile()) ||
      (stat.mode & 0o777) !== (directory ? 0o700 : 0o600)) {
    refuse("check owner, type and private permissions of " + path);
  }
  return true;
}

// Publish only a complete file. Never replace a previously paired identity.
function create(path, data) {
  const temp = path + "." + randomUUID();
  writeFileSync(temp, data, { flag: "wx", mode: 0o600 });
  try {
    linkSync(temp, path);
  } finally {
    unlinkSync(temp);
  }
}

if (!owned(home, true)) mkdirSync(home, { mode: 0o700 });
const env = owned(envPath) ? readFileSync(envPath, "utf8") : undefined;
const configured = owned(configPath);

// The unchanged deploy scripts source this file as shell input.
if (env !== undefined && !/^KAOIRO_RUNNER_TOKEN=[0-9a-f]{64}\n$/.test(env)) {
  refuse("invalid runner.env");
}

if (command === "provision") {
  const input = readFileSync(0, "utf8");
  const pair = /^(trial-[0-9a-f]{16})\n([0-9a-f]{64})\n$/.exec(input);
  if (!pair) refuse("expected a host ID and runner token on separate lines");
  const [, host, token] = pair;
  const assignment = "KAOIRO_RUNNER_TOKEN=" + token + "\n";
  if (env !== undefined && env !== assignment) refuse("runner token mismatch");
  if (configured) {
    let config;
    try {
      config = JSON.parse(readFileSync(configPath, "utf8"));
    } catch {
      refuse("cannot read runner.config.json");
    }
    if (config?.host_id !== host) refuse("host ID mismatch");
  }

  const capabilities = engines.length ? engines : ["claude-code"];
  if (!capabilities.every(e => e === "claude-code" || e === "codex")) {
    refuse("expected claude-code or codex");
  }
  if (env === undefined) create(envPath, assignment);
  if (!configured) {
    const config = {
      host_id: host,
      server_url: "ws://server:4000/runner",
      cwd_allowlist: ["/workspace"],
      capabilities,
    };
    create(configPath, JSON.stringify(config, null, 2) + "\n");
  }
} else if (!configured || env === undefined) {
  refuse("configuration missing, run provision first");
}
