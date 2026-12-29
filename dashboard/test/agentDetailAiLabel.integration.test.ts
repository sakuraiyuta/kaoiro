import "./isolation.setup";
// @vitest-environment jsdom
// issue #2141: the conversation page says next to the agent's name that it is
// an AI agent, in both locales, with or without the rename button, and in the
// bar as well. Which copy is heard at which width is CSS, so that is pinned in
// e2e/aiAgentLabel.spec.ts.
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

const visibleCopy = (root: Element) =>
  root.querySelector<HTMLElement>('[aria-hidden="true"]')!;

describe("AgentDetail AI agent label", () => {
  it("follows the name, with the full sentence for screen readers and the title", async () => {
    const target = await render();
    const label = () =>
      target.querySelector<HTMLElement>(".name-row h2 + .ai-label")!;
    const visible = () => visibleCopy(label()).textContent;
    const title = () => visibleCopy(label()).title;
    const spoken = () => label().querySelector(".sr-only")!.textContent;

    expect(label()).not.toBeNull();
    expect(visible()).toBe("AI エージェント");
    expect(spoken()).toBe("このエージェントは AI です");
    expect(title()).toBe("このエージェントは AI です");

    setLocale("en");
    await tick();

    expect(visible()).toBe("AI agent");
    expect(spoken()).toBe("This agent is an AI");
    expect(title()).toBe("This agent is an AI");
  });

  // The bar is a button when there is a status to open and a plain box if
  // not; both carry the label.
  it.each([
    ["DIV", envelope],
    ["BUTTON", { ...envelope, ext: { model: "claude-sonnet-5" } }],
  ] as const)("also shows it in the bar when that is a %s", async (tag, env) => {
    const target = await render({ envelope: env });
    const bar = target.querySelector(".detail .bar")!;
    const who = bar.querySelector(".who")!;
    const label = () => who.querySelector<HTMLElement>(".who-name + .who-ai")!;
    const notice = () => bar.querySelector(":scope > .sr-only.who-ai-notice")!;

    expect(who.tagName).toBe(tag);
    expect(label().textContent).toBe("AI エージェント");
    expect(label().getAttribute("aria-hidden")).toBe("true");
    expect(label().title).toBe("このエージェントは AI です");
    expect(notice().textContent).toBe("このエージェントは AI です");

    setLocale("en");
    await tick();

    expect(label().textContent).toBe("AI agent");
    expect(label().title).toBe("This agent is an AI");
    expect(notice().textContent).toBe("This agent is an AI");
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
