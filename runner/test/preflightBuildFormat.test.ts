import "../../scripts/test/fixtures/test-isolation.mjs";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

type CheckBuildFormat = (
  root: string,
  configPath: string,
  env: NodeJS.ProcessEnv,
  allowUntagged?: boolean,
) => Promise<void>;

const PREFLIGHT = new URL("../deploy/preflight-build-format.mjs", import.meta.url).href;

interface Listener {
  server: Server;
  url: string;
  requests: () => number;
}

async function listen(): Promise<Listener> {
  let count = 0;
  const server = createServer((_request, response) => {
    count += 1;
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ status: "ok", build_identity_formats: ["landing-calver-v1"] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return { server, url: `ws://127.0.0.1:${address.port}/runner`, requests: () => count };
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

describe("preflight-build-format server_url (issue #1483)", () => {
  async function fixture() {
    const { checkBuildFormat } = (await import(PREFLIGHT)) as { checkBuildFormat: CheckBuildFormat };
    const fileTarget = await listen();
    const variableTarget = await listen();
    const root = mkdtempSync(join(tmpdir(), "hisui1483-preflight-"));
    cleanups.push(() => {
      fileTarget.server.close();
      variableTarget.server.close();
      rmSync(root, { recursive: true, force: true });
    });
    mkdirSync(join(root, "dist"));
    writeFileSync(join(root, "dist/build-info.json"), JSON.stringify({ version: "2026.12.10.1" }));
    const configPath = join(root, "runner.config.json");
    writeFileSync(configPath, JSON.stringify({ server_url: fileTarget.url }));
    return { checkBuildFormat, fileTarget, variableTarget, root, configPath };
  }

  it("asks the file's server only when the variable is unset or empty", async () => {
    const f = await fixture();
    await f.checkBuildFormat(f.root, f.configPath, {});
    await f.checkBuildFormat(f.root, f.configPath, { KAOIRO_RUNNER_SERVER_URL: "" });
    expect([f.fileTarget.requests(), f.variableTarget.requests()]).toEqual([2, 0]);
  });

  it("refuses a nonempty variable before any request, without echoing it", async () => {
    const f = await fixture();
    await expect(
      f.checkBuildFormat(f.root, f.configPath, { KAOIRO_RUNNER_SERVER_URL: f.variableTarget.url }),
    ).rejects.toThrow("KAOIRO_RUNNER_SERVER_URL is no longer read");
    await f.checkBuildFormat(f.root, f.configPath, { KAOIRO_RUNNER_SERVER_URL: f.variableTarget.url })
      .catch((error: Error) => expect(error.message).not.toContain(f.variableTarget.url));
    expect([f.fileTarget.requests(), f.variableTarget.requests()]).toEqual([0, 0]);
  });
});
