import "./isolation.setup";
// @vitest-environment jsdom
import { flushSync, mount, tick, unmount } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AgentCard from "../src/lib/AgentCard.svelte";
import AgentDetail from "../src/lib/AgentDetail.svelte";
import type { Envelope } from "../src/lib/protocol";

import { SvelteMap } from "svelte/reactivity";
import { setLocale } from "../src/lib/i18n/index.svelte";

const mounted: object[] = [];

beforeEach(() => {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn(() => ({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });
});

afterEach(async () => {
  for (const component of mounted.splice(0)) await unmount(component);
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

function disconnected(ext: Record<string, unknown> = {}): Envelope {
  return {
    version: "0",
    agent_id: "host.agent",
    persona: { id: "momo", name: "もも", sprite_set: "momo" },
    ts: "2026-09-18T00:00:00Z",
    type: "state_change",
    state: "disconnected",
    payload: {},
    ext,
  };
}

async function renderBoth(envelope: Envelope): Promise<HTMLElement[]> {
  const cardTarget = document.createElement("div");
  const detailTarget = document.createElement("div");
  document.body.append(cardTarget, detailTarget);
  mounted.push(mount(AgentCard, { target: cardTarget, props: { envelope } }));
  mounted.push(
    mount(AgentDetail, {
      target: detailTarget,
      props: { envelope, agents: { [envelope.agent_id]: envelope }, onClose: vi.fn() },
    }),
  );
  await tick();
  return [cardTarget, detailTarget];
}

describe("disconnect origin display", () => {
  it("shows the same Japanese reason on the card and detail", async () => {
    const targets = await renderBoth(
      disconnected({ disconnect: { origin: "agent_self", reason: "crash" } }),
    );
    for (const target of targets) {
      expect(target.querySelector(".disconnect-reason")?.textContent).toBe(
        "エージェントの異常終了",
      );
      expect(target.textContent).not.toContain("agent_self");
      expect(target.textContent).not.toContain("crash");
    }
  });

  it("keeps the legacy fallback when attribution is absent or invalid", async () => {
    for (const envelope of [
      disconnected(),
      disconnected({ disconnect: { origin: "operator", reason: "crash" } }),
    ]) {
      const targets = await renderBoth(envelope);
      for (const target of targets) {
        expect(target.querySelector(".disconnect-reason")).toBeNull();
        expect(target.textContent).toContain("offline");
      }
      for (const component of mounted.splice(0)) await unmount(component);
      document.body.innerHTML = "";
    }
  });
});

it("shows live compaction in both views, changes locale and clears immediately", async () => {
  const envelope = { ...disconnected({ compacting: true }), state: "thinking" } as Envelope;
  const stateMap = new SvelteMap([["envelope", envelope]]);
  const markerText = () => [...document.querySelectorAll(".compacting")]
    .map(node => node.textContent);
  for (const View of [AgentCard, AgentDetail]) {
    const target = document.createElement("div");document.body.append(target);
    mounted.push(mount(View, { target, props: {
      get envelope() { return stateMap.get("envelope")!; }, onClose: vi.fn(),
    } }));
  }
  await tick();expect(markerText()).toEqual(["圧縮中", "圧縮中"]);
  setLocale("en");await tick();
  expect(markerText()).toEqual(["Compacting", "Compacting"]);
  for (const [state, ext] of [
    ["tool_running", {}], ["thinking", { compacting: false }],
    ["thinking", { compacting: "true" }],
    ["disconnected", { compacting: true }],
  ] as const) {
    flushSync(() => { stateMap.set("envelope", { ...envelope, state, ext }); });
    await tick();expect(markerText()).toEqual([]);
  }
  const target = document.createElement("div");document.body.append(target);
  mounted.push(mount(AgentCard, { target, props: {
    envelope, directoryOnly: true,
  } }));
  await tick();expect(target.querySelector(".compacting")).toBeNull();
  setLocale("ja");
});
