import "./isolation.setup";
// @vitest-environment jsdom
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mount, tick, unmount } from "svelte";
import { expect, it } from "vitest";
import TaskRing from "../src/lib/TaskRing.svelte";
import { applyTaskEnvelope, computeActiveTaskCountByAgent } from "../src/lib/protocol";
import type { Envelope, TaskTable } from "../src/lib/protocol";

it("renders the observed child through the CLI task stream", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "kaoiro-grok-ring-"));
  const target = document.createElement("div");
  document.body.append(target);
  try {
    const script = join(process.cwd(), "../wrapper/grok/test/fixtures/subagent-cli.mjs");
    const output = execFileSync(process.execPath, [script, cwd], {
      encoding: "utf8", timeout: 20_000,
    });
    const envelopes = JSON.parse(output) as Envelope[];
    let tasks: TaskTable = {};
    const checkpoints: number[] = [0];
    for (const envelope of envelopes) {
      tasks = applyTaskEnvelope(tasks, envelope);
      if (envelope.type === "task" || envelope.type === "result") {
        const count = computeActiveTaskCountByAgent(tasks)["grok-ring"] ?? 0;
        checkpoints.push(count);
        const component = mount(TaskRing, { target, props: { count } });
        await tick();
        expect(target.querySelectorAll(".task-ring")).toHaveLength(count);
        await unmount(component);
      }
    }
    expect(checkpoints).toEqual([0, 1, 1, 1, 2, 2, 1, 1, 0, 0]);
  } finally {
    target.remove();
    rmSync(cwd, { recursive: true, force: true });
  }
});
