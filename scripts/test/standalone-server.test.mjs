import "./fixtures/test-isolation.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const repo = fileURLToPath(new URL("../..", import.meta.url));
const entrypoint = join(repo, "standalone/server/standalone-server");

function withFixture(fn) {
  const root = mkdtempSync(join(tmpdir(), "hiiro-standalone-server-"));
  const stateDir = join(root, "state");
  const serverBin = join(root, "mock-server");
  const serverRan = join(root, "server-ran");
  const serverEnvFile = join(root, "server-env.json");
  mkdirSync(stateDir, { mode: 0o700 });
  writeFileSync(
    serverBin,
    `#!/usr/bin/env node
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(serverRan)}, "ran\\n");
fs.writeFileSync(${JSON.stringify(serverEnvFile)}, JSON.stringify({
  SECRET_KEY_BASE: process.env.SECRET_KEY_BASE ?? null,
  KAOIRO_CLIENT_TOKENS: process.env.KAOIRO_CLIENT_TOKENS ?? null,
  KAOIRO_RUNNER_TOKENS: process.env.KAOIRO_RUNNER_TOKENS ?? null,
  LC_ALL: process.env.LC_ALL ?? null,
}));
`,
    { mode: 0o755 },
  );
  chmodSync(serverBin, 0o755);
  try {
    return fn({ root, stateDir, serverBin, serverRan, serverEnvFile });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function runScript(stateDir, serverBin, args = [], extraEnv = {}) {
  const env = {
    ...process.env,
    KAOIRO_STANDALONE_STATE_DIR: stateDir,
    KAOIRO_STANDALONE_SERVER_BIN: serverBin,
    ...extraEnv,
  };
  return spawnSync(entrypoint, args, { encoding: "utf8", env });
}

function validIdentityLines(overrides = {}) {
  const values = {
    SECRET_KEY_BASE: "a".repeat(128),
    ADMIN_CLIENT_TOKEN: "b".repeat(64),
    RUNNER_HOST_ID: `trial-${"c".repeat(16)}`,
    RUNNER_TOKEN: "d".repeat(64),
    ...overrides,
  };
  return [
    `SECRET_KEY_BASE=${values.SECRET_KEY_BASE}`,
    `ADMIN_CLIENT_TOKEN=${values.ADMIN_CLIENT_TOKEN}`,
    `RUNNER_HOST_ID=${values.RUNNER_HOST_ID}`,
    `RUNNER_TOKEN=${values.RUNNER_TOKEN}`,
  ];
}

test("first start creates private directory and 0600 identity, preserves locale, and exports runtime vars", () => {
  withFixture(({ stateDir, serverBin, serverRan, serverEnvFile }) => {
    const result = runScript(stateDir, serverBin, [], { LC_ALL: "C.UTF-8" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "");
    assert.equal(existsSync(serverRan), true);

    const standaloneDir = join(stateDir, "standalone");
    const identityFile = join(standaloneDir, "identity");
    assert.equal(statSync(standaloneDir).mode & 0o777, 0o700);
    assert.equal(statSync(identityFile).mode & 0o777, 0o600);

    const env = JSON.parse(readFileSync(serverEnvFile, "utf8"));
    assert.match(env.SECRET_KEY_BASE, /^[0-9a-f]{128}$/);
    assert.match(env.KAOIRO_CLIENT_TOKENS, /^[0-9a-f]{64}:admin$/);
    assert.match(env.KAOIRO_RUNNER_TOKENS, /^trial-[0-9a-f]{16}:[0-9a-f]{64}$/);
    assert.equal(env.LC_ALL, "C.UTF-8");

    const adminToken = env.KAOIRO_CLIENT_TOKENS.split(":")[0];
    const [hostId, runnerToken] = env.KAOIRO_RUNNER_TOKENS.split(":");
    assert.notEqual(adminToken, runnerToken);
    assert.match(hostId, /^trial-[0-9a-f]{16}$/);
    assert.match(runnerToken, /^[0-9a-f]{64}$/);
  });
});

test("restarts keep exact identity bytes and runner-identity prints only host ID and runner token", () => {
  withFixture(({ stateDir, serverBin, serverRan, serverEnvFile }) => {
    const first = runScript(stateDir, serverBin);
    assert.equal(first.status, 0, first.stderr);

    const identityFile = join(stateDir, "standalone/identity");
    const initialBytes = readFileSync(identityFile);
    const initialInode = statSync(identityFile).ino;
    const firstEnv = JSON.parse(readFileSync(serverEnvFile, "utf8"));
    const adminToken = firstEnv.KAOIRO_CLIENT_TOKENS.split(":")[0];
    const [hostId, runnerToken] = firstEnv.KAOIRO_RUNNER_TOKENS.split(":");

    rmSync(serverRan);
    rmSync(serverEnvFile);

    const second = runScript(stateDir, serverBin, [], {
      SECRET_KEY_BASE: "f".repeat(128),
      KAOIRO_CLIENT_TOKENS: "override:viewer",
      KAOIRO_RUNNER_TOKENS: "override:override",
    });
    assert.equal(second.status, 0, second.stderr);
    assert.equal(existsSync(serverRan), true);
    assert.deepEqual(readFileSync(identityFile), initialBytes);
    assert.equal(statSync(identityFile).ino, initialInode);
    assert.deepEqual(JSON.parse(readFileSync(serverEnvFile, "utf8")), firstEnv);

    rmSync(serverRan);
    const identityCmd = runScript(stateDir, serverBin, ["runner-identity"]);
    assert.equal(identityCmd.status, 0, identityCmd.stderr);
    assert.equal(identityCmd.stderr, "");
    assert.equal(identityCmd.stdout, `${hostId}\n${runnerToken}\n`);
    assert.equal(identityCmd.stdout.includes(firstEnv.SECRET_KEY_BASE), false);
    assert.equal(identityCmd.stdout.includes(adminToken), false);
    assert.equal(existsSync(serverRan), false);
    assert.deepEqual(readFileSync(identityFile), initialBytes);
    assert.equal(statSync(identityFile).ino, initialInode);
  });
});

test("independent installations generate distinct identities", () => {
  withFixture((a) => {
    withFixture((b) => {
      assert.equal(runScript(a.stateDir, a.serverBin).status, 0);
      assert.equal(runScript(b.stateDir, b.serverBin).status, 0);

      const envA = JSON.parse(readFileSync(a.serverEnvFile, "utf8"));
      const envB = JSON.parse(readFileSync(b.serverEnvFile, "utf8"));
      assert.notEqual(envA.SECRET_KEY_BASE, envB.SECRET_KEY_BASE);
      assert.notEqual(envA.KAOIRO_CLIENT_TOKENS, envB.KAOIRO_CLIENT_TOKENS);
      assert.notEqual(envA.KAOIRO_RUNNER_TOKENS, envB.KAOIRO_RUNNER_TOKENS);
    });
  });
});

test("leftover temporary files from an interrupted first start are recovered without deleting prior files", () => {
  withFixture(({ stateDir, serverBin, serverRan }) => {
    const standaloneDir = join(stateDir, "standalone");
    mkdirSync(standaloneDir, { mode: 0o700 });
    const leftoverTmp = join(standaloneDir, "identity.tmp.A1b2C3d4E5f6");
    writeFileSync(leftoverTmp, "SECRET_KEY_BASE=partial\n", { mode: 0o600 });

    const beforeRead = runScript(stateDir, serverBin, ["runner-identity"]);
    assert.notEqual(beforeRead.status, 0);
    assert.equal(beforeRead.stdout, "");
    assert.equal(existsSync(serverRan), false);

    const start = runScript(stateDir, serverBin);
    assert.equal(start.status, 0, start.stderr);
    assert.equal(existsSync(serverRan), true);
    assert.equal(readFileSync(leftoverTmp, "utf8"), "SECRET_KEY_BASE=partial\n");
    assert.equal(statSync(join(standaloneDir, "identity")).mode & 0o777, 0o600);

    rmSync(serverRan);
    const restart = runScript(stateDir, serverBin);
    assert.equal(restart.status, 0, restart.stderr);
    assert.equal(existsSync(serverRan), true);
  });
});

test("no-clobber commit never replaces an identity created before link", () => {
  withFixture(({ root, stateDir, serverBin, serverRan }) => {
    const binDir = join(root, "bin");
    mkdirSync(binDir);
    const identityFile = join(stateDir, "standalone/identity");
    const existingBody = `${validIdentityLines().join("\n")}\n`;

    const raceFile = join(root, "race-identity");
    writeFileSync(raceFile, existingBody, { mode: 0o600 });

    // Simulates a concurrent creator committing the identity file before the
    // script reaches its link step.
    const realOpenssl = spawnSync("which", ["openssl"], { encoding: "utf8" }).stdout.trim();
    assert.notEqual(realOpenssl, "");
    writeFileSync(
      join(binDir, "openssl"),
      `#!/usr/bin/env bash
set -euo pipefail
if [ ! -e ${JSON.stringify(identityFile)} ]; then
  cp ${JSON.stringify(raceFile)} ${JSON.stringify(identityFile)}
  chmod 0600 ${JSON.stringify(identityFile)}
fi
exec ${JSON.stringify(realOpenssl)} "$@"
`,
      { mode: 0o755 },
    );
    chmodSync(join(binDir, "openssl"), 0o755);

    const beforeInode = (() => {
      const result = runScript(stateDir, serverBin, [], {
        PATH: `${binDir}:${process.env.PATH}`,
      });
      assert.notEqual(result.status, 0);
      assert.equal(existsSync(serverRan), false);
      assert.equal(readFileSync(identityFile, "utf8"), existingBody);
      return statSync(identityFile).ino;
    })();

    const retry = runScript(stateDir, serverBin);
    assert.equal(retry.status, 0, retry.stderr);
    assert.equal(readFileSync(identityFile, "utf8"), existingBody);
    assert.equal(statSync(identityFile).ino, beforeInode);
  });
});

test("missing identity alongside existing store data or unexpected entries stops with recovery guidance", () => {
  withFixture(({ stateDir, serverBin, serverRan }) => {
    const storeFile = join(stateDir, "users.dets");
    writeFileSync(storeFile, "store-data");

    const result = runScript(stateDir, serverBin);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Recovery choices \(ADR-0085\)/);
    assert.equal(existsSync(serverRan), false);
    assert.equal(existsSync(join(stateDir, "standalone")), false);
    assert.equal(readFileSync(storeFile, "utf8"), "store-data");
  });

  for (const preservedName of ["launch.sock", "identity.tmp.backup", "identity.tmp"]) {
    withFixture(({ stateDir, serverBin, serverRan }) => {
      const standaloneDir = join(stateDir, "standalone");
      mkdirSync(standaloneDir, { mode: 0o700 });
      const unexpected = join(standaloneDir, preservedName);
      writeFileSync(unexpected, "marker");

      const result = runScript(stateDir, serverBin);
      assert.notEqual(result.status, 0, `expected failure when ${preservedName} is present`);
      assert.match(result.stderr, /Recovery choices \(ADR-0085\)/);
      assert.equal(existsSync(serverRan), false);
      assert.equal(existsSync(join(standaloneDir, "identity")), false);
      assert.equal(readFileSync(unexpected, "utf8"), "marker");
    });
  }
});

test("malformed, partial, duplicate, non-0600, symlinked, or injectable identity files stop before exec", () => {
  const keys = ["SECRET_KEY_BASE", "ADMIN_CLIENT_TOKEN", "RUNNER_HOST_ID", "RUNNER_TOKEN"];
  for (const missingKey of keys) {
    withFixture(({ stateDir, serverBin, serverRan }) => {
      const standaloneDir = join(stateDir, "standalone");
      mkdirSync(standaloneDir, { mode: 0o700 });
      const lines = validIdentityLines().filter((line) => !line.startsWith(`${missingKey}=`));
      writeFileSync(join(standaloneDir, "identity"), `${lines.join("\n")}\n`, { mode: 0o600 });

      const start = runScript(stateDir, serverBin);
      assert.notEqual(start.status, 0, `expected failure when ${missingKey} is missing`);
      assert.equal(existsSync(serverRan), false);

      const read = runScript(stateDir, serverBin, ["runner-identity"]);
      assert.notEqual(read.status, 0, `expected runner-identity failure when ${missingKey} is missing`);
      assert.equal(read.stdout, "");
    });
  }

  const malformedCases = [
    ["empty file", ""],
    ["bad secret length", `${validIdentityLines({ SECRET_KEY_BASE: "a".repeat(126) }).join("\n")}\n`],
    ["bad admin token length", `${validIdentityLines({ ADMIN_CLIENT_TOKEN: "b".repeat(62) }).join("\n")}\n`],
    ["bad host id prefix", `${validIdentityLines({ RUNNER_HOST_ID: `host-${"c".repeat(16)}` }).join("\n")}\n`],
    ["uppercase hex", `${validIdentityLines({ RUNNER_TOKEN: "D".repeat(64) }).join("\n")}\n`],
    ["equal admin and runner tokens", `${validIdentityLines({ RUNNER_TOKEN: "b".repeat(64) }).join("\n")}\n`],
    [
      "duplicate key",
      `${validIdentityLines().slice(0, 3).join("\n")}\nRUNNER_HOST_ID=trial-${"c".repeat(16)}\n`,
    ],
    ["extra unknown key", `${validIdentityLines().join("\n")}\nEXTRA_KEY=abcd\n`],
    ["missing trailing newline", validIdentityLines().join("\n")],
    ["CRLF line endings", `${validIdentityLines().join("\r\n")}\r\n`],
  ];

  for (const [label, body] of malformedCases) {
    withFixture(({ stateDir, serverBin, serverRan }) => {
      const standaloneDir = join(stateDir, "standalone");
      mkdirSync(standaloneDir, { mode: 0o700 });
      writeFileSync(join(standaloneDir, "identity"), body, { mode: 0o600 });

      const start = runScript(stateDir, serverBin);
      assert.notEqual(start.status, 0, `expected failure for ${label}`);
      assert.equal(existsSync(serverRan), false);

      const read = runScript(stateDir, serverBin, ["runner-identity"]);
      assert.notEqual(read.status, 0, `expected runner-identity failure for ${label}`);
      assert.equal(read.stdout, "");
    });
  }

  withFixture(({ root, stateDir, serverBin, serverRan }) => {
    const standaloneDir = join(stateDir, "standalone");
    mkdirSync(standaloneDir, { mode: 0o700 });
    const pwnMarker = join(root, "pwned");
    const lines = validIdentityLines({
      RUNNER_HOST_ID: `$(touch ${pwnMarker})`,
    });
    writeFileSync(join(standaloneDir, "identity"), `${lines.join("\n")}\n`, { mode: 0o600 });

    const start = runScript(stateDir, serverBin);
    assert.notEqual(start.status, 0);
    assert.equal(existsSync(pwnMarker), false);
    assert.equal(existsSync(serverRan), false);
  });

  withFixture(({ stateDir, serverBin, serverRan }) => {
    const standaloneDir = join(stateDir, "standalone");
    mkdirSync(standaloneDir, { mode: 0o700 });
    const identityFile = join(standaloneDir, "identity");
    writeFileSync(identityFile, `${validIdentityLines().join("\n")}\n`, { mode: 0o600 });
    chmodSync(identityFile, 0o644);

    const start = runScript(stateDir, serverBin);
    assert.notEqual(start.status, 0);
    assert.equal(existsSync(serverRan), false);
  });

  withFixture(({ root, stateDir, serverBin, serverRan }) => {
    const standaloneDir = join(stateDir, "standalone");
    mkdirSync(standaloneDir, { mode: 0o700 });
    const target = join(root, "real-identity");
    writeFileSync(target, `${validIdentityLines().join("\n")}\n`, { mode: 0o600 });
    symlinkSync(target, join(standaloneDir, "identity"));

    const start = runScript(stateDir, serverBin);
    assert.notEqual(start.status, 0);
    assert.equal(existsSync(serverRan), false);
  });

  withFixture(({ stateDir, serverBin, serverRan }) => {
    const badArgs = runScript(stateDir, serverBin, ["unknown-subcommand"]);
    assert.equal(badArgs.status, 2);
    assert.equal(existsSync(serverRan), false);
  });
});
