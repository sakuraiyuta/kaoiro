import "../../../scripts/test/fixtures/test-isolation.mjs";
import { expect, vi } from "vitest";
import type { ToolDescriptor } from "../src/index.js";

// Issue 1597. Each engine CLI binds these tools to its server link through
// optional providers, so a dropped binding still compiles. Argument and state
// rules are tested once in link_tools.test.ts; this only checks that the real
// CLI composition reaches the live link and which tools the model sees.

const MARKER_ID = "AbCdEfGhIjKlMnOpQrStUv";
const WORK_TOOLS = ["work_status", "work_op_result", "delivery_status"];
const MARKER_TOOLS = ["raise_action_needed", "withdraw_action_needed"];

/** Link methods to spread into an engine test's stand-in link. */
export function linkToolStubs() {
  const marker = async () => ({ kind: "ok" as const, id: MARKER_ID, markers: [] });
  return {
    workControlSupported: () => true,
    requestWorkStatus: vi.fn(async (_request: unknown) => ({ works: [] })),
    raiseActionNeeded: vi.fn(async (_reason: string) => marker()),
    withdrawActionNeeded: vi.fn(async (_id: string) => marker()),
  };
}

export async function expectLinkToolsReachLink(
  stubs: ReturnType<typeof linkToolStubs>,
  wired: ToolDescriptor[],
  exposed: string[],
  workExposed: boolean,
): Promise<void> {
  const call = (name: string, input: Record<string, unknown>) =>
    wired.find((d) => d.name === name)!.handler(input);
  const results = [
    await call("work_status", { work_id: "w1" }),
    await call("raise_action_needed", { reason: "check" }),
    await call("withdraw_action_needed", { id: MARKER_ID }),
  ];
  for (const result of results) expect(result.isError).not.toBe(true);
  expect(stubs.requestWorkStatus.mock.calls).toEqual([[{ work_id: "w1" }]]);
  expect(stubs.raiseActionNeeded.mock.calls).toEqual([["check"]]);
  expect(stubs.withdrawActionNeeded.mock.calls).toEqual([[MARKER_ID]]);

  expect(wired.map((d) => d.name)).toEqual(
    expect.arrayContaining([...WORK_TOOLS, ...MARKER_TOOLS]));
  expect(exposed).toEqual(expect.arrayContaining(MARKER_TOOLS));
  expect(WORK_TOOLS.filter((name) => exposed.includes(name)))
    .toEqual(workExposed ? WORK_TOOLS : []);
}
