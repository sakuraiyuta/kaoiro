import "./isolation.setup";
// @vitest-environment jsdom
// issue #2141: the conversation page says next to the agent's name that it is
// an AI agent, in both locales and with or without the rename button.
import { mount, tick, unmount } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AgentDetail from "../src/lib/AgentDetail.svelte";
import { setLocale } from "../src/lib/i18n/index.svelte";
import type { Envelope } from "../src/lib/protocol";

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

const envelope: Envelope = {
  version: "0",
  agent_id: "host-a.p",
  ts: "2026-12-29T00:00:00Z",
  type: "state_change",
  state: "idle",
  payload: {},
  persona: { id: "p", name: "P", sprite_set: "p" },
};

async function render(props: Record<string, unknown> = {}) {
  const target = document.createElement("div");
  document.body.append(target);
  mounted.push(
    mount(AgentDetail, {
      target,
      props: { envelope, manifest: null, onClose: vi.fn(), ...props },
    }),
  );
  await tick();
  return target;
}

describe("AgentDetail AI agent label", () => {
  it("follows the name, with the full sentence for screen readers and the title", async () => {
    const target = await render();
    const label = () =>
      target.querySelector<HTMLElement>(".name-row h2 + .ai-label")!;
    const visible = () =>
      label().querySelector('[aria-hidden="true"]')!.textContent;
    const spoken = () => label().querySelector(".sr-only")!.textContent;

    expect(label()).not.toBeNull();
    expect(visible()).toBe("AI エージェント");
    expect(spoken()).toBe("このエージェントは AI です");
    expect(label().title).toBe("このエージェントは AI です");

    setLocale("en");
    await tick();

    expect(visible()).toBe("AI agent");
    expect(spoken()).toBe("This agent is an AI");
    expect(label().title).toBe("This agent is an AI");
  });

  it("stays between the name and the rename button", async () => {
    const target = await render({ onRename: vi.fn() });
    const row = target.querySelector(".name-row")!;

    expect(row.children).toHaveLength(3);
    expect(row.children[0]!.tagName).toBe("H2");
    expect(row.children[1]!.classList.contains("ai-label")).toBe(true);
    expect(row.children[2]!.classList.contains("rename-switchbox")).toBe(true);
  });
});
