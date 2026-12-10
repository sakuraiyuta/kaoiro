import "./isolation.setup";
// @vitest-environment jsdom
import { mount, tick, unmount } from "svelte";
import { expect, it } from "vitest";
import childTaskEnvelopes from "../../wrapper/grok/test/child_task_envelopes.json";
import TaskRing from "../src/lib/TaskRing.svelte";
import { applyTaskEnvelope, computeActiveTaskCountByAgent } from "../src/lib/protocol";
import type { Envelope, TaskTable } from "../src/lib/protocol";

it("renders the observed child through the CLI task stream", async () => {
  const target = document.createElement("div");
  document.body.append(target);
  try {
    let tasks: TaskTable = {};
    const checkpoints: number[] = [0];
    for (const value of childTaskEnvelopes) {
      const envelope = value as unknown as Envelope;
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
  }
});
