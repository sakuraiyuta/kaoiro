import "../../../scripts/test/fixtures/test-isolation.mjs";
import { access, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { defaultPendingDir, IaSidecar } from "@kaoiro/agent-common";
import { expect, it, vi } from "vitest";
import { cliAppFixture } from "./fixtures/cli_app_server.js";

it.each(["handoff", "turn end", "shutdown"] as const)(
  "binds a late rollout at %s without a second session ID report",
  async checkpoint => {
    vi.stubEnv("KAOIRO_IA_PENDING_DIR", undefined);
    const fixture = await cliAppFixture(false, "app-server", "legacy", {
      stages: true,
      turnStart: () => "hold",
    });
    try {
      const pendingDir = defaultPendingDir();
      const sessions = join(dirname(fixture.recoveryCheckpoint), "sessions");
      const target = join(sessions, "thread.ia.jsonl");
      await fixture.inbound(1, "c1", "pending IA");
      await vi.waitFor(() => expect(fixture.turns()).toHaveLength(1));
      const files = await readdir(pendingDir);
      expect(files).toHaveLength(1);
      const pending = join(pendingDir, files[0]!);
      const record = await readFile(pending, "utf8");
      expect(JSON.parse(record)).toMatchObject({
        ingress_stamp: [1, 1],
        envelope: { payload: { body: "pending IA" } },
      });

      await mkdir(sessions);
      await writeFile(join(sessions, "rollout-unrelated.jsonl"), "");
      if (checkpoint === "handoff") {
        await writeFile(join(sessions, "rollout-thread.jsonl"), "");
      }
      fixture.acknowledgeStart();
      await vi.waitFor(() => expect(fixture.stageReports(1)).toContainEqual(
        expect.objectContaining({ stage: "submitted" }),
      ));
      if (checkpoint !== "handoff") {
        await expect(access(target)).rejects.toMatchObject({ code: "ENOENT" });
        if (checkpoint === "turn end") {
          await writeFile(join(sessions, "rollout-thread.jsonl"), "");
        }
        fixture.terminal();
        await vi.waitFor(() => expect(fixture.finalized).toHaveLength(1));
      }
      if (checkpoint === "shutdown") {
        await expect(access(target)).rejects.toMatchObject({ code: "ENOENT" });
        await writeFile(join(sessions, "rollout-thread.jsonl"), "");
        fixture.host.close();
        await fixture.running;
      }
      expect(await readFile(target, "utf8")).toBe(record);
      await expect(access(pending)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(access(join(sessions, "unrelated.ia.jsonl")))
        .rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await fixture.close();
    }
  },
);

it("skips the shutdown retry before a session has been assigned", async () => {
  const fixture = await cliAppFixture();
  const bind = vi.spyOn(IaSidecar.prototype, "bind");
  try {
    fixture.host.close();
    await fixture.running;
    expect(bind).not.toHaveBeenCalled();
  } finally {
    bind.mockRestore();
    await fixture.close();
  }
});

it("reports an accepted handoff even if sidecar binding throws", async () => {
  const fixture = await cliAppFixture(false, "app-server", "legacy", {
    stages: true,
    turnStart: () => "hold",
  });
  const bind = vi.spyOn(IaSidecar.prototype, "bind");
  try {
    await fixture.inbound(1, "c1");
    await vi.waitFor(() => expect(fixture.turns()).toHaveLength(1));
    bind.mockClear();
    bind.mockImplementationOnce(() => {
      throw new Error("sidecar diagnostic failed");
    });
    fixture.acknowledgeStart();
    await vi.waitFor(() => expect(fixture.stageReports(1)).toContainEqual(
      expect.objectContaining({ stage: "submitted" }),
    ));
    expect(bind).toHaveBeenCalledTimes(1);
    expect(bind).toHaveBeenCalledWith("thread");
  } finally {
    bind.mockRestore();
    await fixture.close();
  }
});
