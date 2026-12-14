import "../../../scripts/test/fixtures/test-isolation.mjs";
import { describe, expect, it, vi } from "vitest";
import { linkActionMarkers, linkWorkTools } from "../src/link_tools.js";

const modes = { version: "v1", early: "none", yield: "none", stage_reports: false };

function fakeLink(state: unknown, negotiated: unknown) {
  return {
    workControlSupported: () => true,
    deliveryModes: () => negotiated,
    deliveryModesState: () => state,
    requestWorkStatus: vi.fn(async () => ({ works: [] })),
    requestWorkOpResult: vi.fn(async () => ({ outcome: "unknown" })),
    requestDeliveryStatus: vi.fn(async () => ({})),
    raiseActionNeeded: vi.fn(async () => ({ kind: "ok", id: "raised" })),
    withdrawActionNeeded: vi.fn(async () => ({ kind: "ok", id: "gone" })),
  };
}

type Link = ReturnType<typeof fakeLink>;

describe("link-bound work tools and action markers", () => {
  it("reports an absent link as pending and sends nothing", async () => {
    for (const absent of [undefined, null]) {
      const work = linkWorkTools(() => absent);
      expect(work.workControlSupported()).toBe(false);
      expect(work.deliveryModesSupported()).toBe(false);
      expect(work.deliveryModes()).toBe("pending");
      for (const call of [
        work.workStatus({}), work.workOpResult({ operation_id: "op" }),
        work.deliveryStatus({}),
      ]) await expect(call).rejects.toThrow("work_control_unavailable");
      const markers = linkActionMarkers(() => absent);
      for (const result of [
        await markers.raiseActionNeeded("r"), await markers.withdrawActionNeeded("i"),
      ]) expect(result).toEqual({ kind: "error", reason: "not_connected" });
    }
  });

  it.each([
    ["pending", null, "pending", false],
    ["legacy", null, "legacy", false],
    ["negotiated", modes, modes, true],
  ])("keeps the link's %s state", (_name, negotiated, state, supported) => {
    const work = linkWorkTools(() => fakeLink(state, negotiated) as never);
    expect(work.deliveryModes()).toBe(state);
    expect(work.deliveryModesSupported()).toBe(supported);
    expect(work.workControlSupported()).toBe(true);
  });

  it("maps arguments onto the link requests", async () => {
    const link = fakeLink("legacy", null);
    const work = linkWorkTools(() => link as never);
    await work.workStatus({});
    await work.workStatus({ work_id: "w" });
    await work.workOpResult({ operation_id: "op" });
    await work.deliveryStatus({});
    await work.deliveryStatus({ conversation_id: "c" });
    await work.deliveryStatus({ conversation_id: "c", turn_number: 3 });
    expect(link.requestWorkStatus.mock.calls).toEqual([[{}], [{ work_id: "w" }]]);
    expect(link.requestWorkOpResult.mock.calls).toEqual([[{ operation_id: "op" }]]);
    expect(link.requestDeliveryStatus.mock.calls).toEqual([
      [{}], [{}], [{ conversation_id: "c", turn_number: 3 }],
    ]);
  });

  it("follows a link that arrives late or is replaced", async () => {
    let current: Link | undefined;
    const work = linkWorkTools(() => current as never);
    const markers = linkActionMarkers(() => current as never);
    expect(work.deliveryModes()).toBe("pending");
    for (const next of [fakeLink("legacy", null), fakeLink(modes, modes)]) {
      current = next;
      expect(work.deliveryModes()).toBe(next.deliveryModesState());
      await work.workStatus({ work_id: "w" });
      expect(await markers.raiseActionNeeded("reason")).toEqual({ kind: "ok", id: "raised" });
      expect(await markers.withdrawActionNeeded("id")).toEqual({ kind: "ok", id: "gone" });
      expect(next.requestWorkStatus).toHaveBeenCalledOnce();
      expect(next.raiseActionNeeded).toHaveBeenCalledWith("reason");
      expect(next.withdrawActionNeeded).toHaveBeenCalledWith("id");
    }
  });

  it("treats a partial test link as unsupported instead of throwing", () => {
    const work = linkWorkTools(() => ({}) as never);
    expect(work.workControlSupported()).toBe(false);
    expect(work.deliveryModesSupported()).toBe(false);
    expect(work.deliveryModes()).toBe("pending");
  });
});
