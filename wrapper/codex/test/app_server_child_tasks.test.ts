import "../../../scripts/test/fixtures/test-isolation.mjs";
import { expect, it, vi } from "vitest";
import { AppServerChildTasks } from "../src/app_server_child_tasks.js";

function fixture(limit = 5_000) {
  const publish = vi.fn();
  const observer = new AppServerChildTasks(publish, limit);
  const turn = (threadId: string, id: string, status?: string) =>
    observer.observe("root", {
      method: status ? "turn/completed" : "turn/started",
      params: { threadId, turn: { id, status } },
    });
  const launch = (id: unknown, threadId = "root", turnId = "P",
    method = "item/started", kind = "started", type = "subAgentActivity") =>
    observer.observe("root", { method, params: { threadId, turnId,
      item: { type, kind, agentThreadId: id } } });
  const events = () => publish.mock.calls.map(([t]) => [t.task_id, t.status]);
  turn("root", "P");
  return { turn, launch, events };
}

it("correlates only direct launches and their initial turn outcomes", () => {
  const { turn, launch, events } = fixture();
  for (const invalid of ["root", "", null, "tasklist", "é".repeat(129)]) {
    launch(invalid);
  }
  launch("wrong-turn", "root", "foreign");
  launch("wrong-phase", "root", "P", "item/completed");
  launch("wrong-kind", "root", "P", "item/started", "completed");
  launch("wrong-type", "root", "P", "item/started", "started", "unknown");
  launch("a");
  launch("nested", "a");
  launch("b");
  turn("a", "first");
  turn("a", "followup");
  turn("a", "followup", "completed");
  turn("a", "", "completed");
  turn("a", "first", "unknown");
  turn("a", "first", "stopped");
  turn("b", "fast", "failed");
  turn("root", "P");
  launch("b");
  launch("a");
  turn("root", "P", "completed");
  launch("late");
  turn("root", "Q");
  launch("a", "root", "Q");
  turn("a", "first", "interrupted");
  turn("a", "first", "interrupted");
  turn("b", "followup");
  turn("b", "followup", "completed");
  expect(events()).toEqual([["a", "running"], ["b", "running"],
    ["b", "failed"], ["a", "stopped"]]);
});

it("bounds launches per turn and active children across turns independently", () => {
  const { turn, launch, events } = fixture(1);
  launch("a");
  turn("root", "Q");
  launch("b", "root", "Q");
  turn("a", "T", "completed");
  launch("c", "root", "Q");
  turn("c", "T", "completed");
  launch("d", "root", "Q");
  expect(events()).toEqual([["a", "running"], ["a", "completed"],
    ["c", "running"], ["c", "completed"]]);
});
