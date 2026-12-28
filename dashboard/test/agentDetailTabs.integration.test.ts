import "./isolation.setup";
// @vitest-environment jsdom
// Issue 1075: the AgentDetail detail area is split into an engine tab and a
// kaoiro tab. Both panels stay mounted; the inactive one is `hidden`. jsdom
// has no layout, so visibility is read from the `hidden` property here and
// pinned in the browser by e2e/detailTabs.spec.ts.
import { flushSync, mount, tick, unmount } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AgentDetail from "../src/lib/AgentDetail.svelte";
import {
  SETTINGS_STORAGE_KEY,
  loadSettings,
  updateSettings,
} from "../src/lib/settings.svelte";
import { DeliveryPolicyStore } from "../src/lib/deliveryPolicyStore.svelte";
import type { InterAgentDeliveryStatus, KaoiroConnection } from "../src/lib/protocol";
import {
  ITEM_SELECTORS,
  connection,
  envelope,
  failSandboxRequest,
  inputProps,
  renderInput,
  unmountAll,
  type InputName,
  type Rendered,
} from "./fixtures/agentDetailTabInputs";
import { makeReactiveAgentDetailProps, reactiveProps } from "./reactiveProps.svelte";

const rendered: Rendered[] = [];
const mounted: object[] = [];

beforeEach(() => {
  localStorage.clear();
  updateSettings({ detailTab: "engine" });
  localStorage.clear();
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe(): void {}
      disconnect(): void {}
      unobserve(): void {}
    },
  );
});

afterEach(async () => {
  await unmountAll(rendered);
  for (const component of mounted.splice(0)) await unmount(component);
  document.body.innerHTML = "";
  localStorage.clear();
  vi.unstubAllGlobals();
});

async function show(name: InputName): Promise<HTMLElement> {
  const r = await renderInput(name);
  rendered.push(r);
  return r.target;
}

function panel(target: HTMLElement, tab: "engine" | "kaoiro"): HTMLElement {
  const el = target.querySelector<HTMLElement>(`#agent-detail-panel-${tab}`);
  if (el === null) throw new Error(`no ${tab} panel`);
  return el;
}

/** The dt labels and marker items inside `root`, sorted. */
function items(root: Element): string[] {
  const dts = [...root.querySelectorAll("dt")].map((dt) => dt.textContent?.trim() ?? "");
  const markers = ITEM_SELECTORS.flatMap((sel) =>
    [...root.querySelectorAll(sel)].map(() => sel),
  );
  return [...dts, ...markers].sort();
}

it("shows a restore path alone while offline", async () => {
  const props = {
    ...inputProps("I0"),
    connection: null, operator: true, restoreCwd: "/launch",
  };
  mounted.push(mount(AgentDetail, {
    target: document.body, props: props as never,
  }));
  await tick();
  expect(document.querySelector(".cc-cwd")?.textContent).toBe("/launch");
});

it("hides both cwd values even if a viewer receives both paths", async () => {
  const props = { ...inputProps("I1c"), operator: false };
  mounted.push(mount(AgentDetail, {
    target: document.body, props: props as never,
  }));
  await tick();
  expect(document.querySelector(".cc-cwd")).toBeNull();
  expect(document.body.innerHTML).not.toContain("/w/");
});

describe("operator actions", () => {
  it.each([
    ["thinking", ".terminate"],
    ["thinking", ".interrupt"],
    ["disconnected", ".remove"],
    ["thinking", ".clear-history"],
  ])("updates %s %s on role changes without remounting", async (state, selector) => {
    const props = reactiveProps({
      envelope: envelope(undefined, state),
      connection: connection(),
      operator: false,
      canOperate: () => false,
      onClose: vi.fn(),
    });
    mounted.push(mount(AgentDetail, { target: document.body, props }));
    await tick();
    const button = () => document.querySelector(selector);
    expect(button()).toBeNull();

    // A snapshot establishes the role. Keep the connection object
    // through a transport outage, even when canOperate() is false.
    props.envelope = { ...props.envelope, session_id: "current" };
    props.operator = true;
    await tick();
    expect(button()).not.toBeNull();

    // Rejoining resets the role before any stale session ID clears.
    props.operator = false;
    await tick();
    expect(button()).toBeNull();
    props.operator = true;
    await tick();
    expect(button()).not.toBeNull();
  });

  it("requires a current session and confirmation to clear history", async () => {
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    vi.stubGlobal("confirm", confirm);
    const clearHistory = vi.fn(async () => undefined);
    const props = reactiveProps({
      envelope: envelope(undefined),
      connection: { ...connection(), clearHistory },
      operator: true,
      onClose: vi.fn(),
    });
    mounted.push(mount(AgentDetail, { target: document.body, props }));
    await tick();
    const clear = () => document.querySelector<HTMLButtonElement>(".clear-history")!;
    expect(clear().disabled).toBe(true);
    clear().click();
    expect(confirm).not.toHaveBeenCalled();

    props.envelope = { ...props.envelope, session_id: "current" };
    await tick();
    expect(clear().disabled).toBe(false);
    clear().click();
    expect(clearHistory).not.toHaveBeenCalled();
    clear().click();
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(clearHistory).toHaveBeenCalledExactlyOnceWith(props.envelope.agent_id);
  });
});

// The union of the inputs holds all 20 row kinds of the status panel.
const ENGINE_CLAUDE = [
  "model", "effort", "switch", "実行 cwd", "復元 cwd", "engine", "resume",
  "permission mode(作業意図)", "fast",
];
const KAOIRO_FULL = ["wrapper", "IA 配送", ".session-lifecycle-open", ".delivery-policy"];
const EXPECTED: Record<
  Exclude<InputName, "I1r" | "I3d">,
  { engine: string[]; kaoiro: string[] }
> = {
  I0: { engine: ["model", "effort", ".resume-swap", ".terminate"], kaoiro: [".clear-history"] },
  I1c: {
    engine: [...ENGINE_CLAUDE, ".resume-swap", ".terminate"],
    kaoiro: [...KAOIRO_FULL, ".clear-history"],
  },
  I1x: {
    engine: [
      "model", "effort", "engine", "実効書込範囲", "network_access", "sandbox 変更",
      "network 変更", "承認 変更", "権限要求", "権限要求エラー", ".resume-swap", ".terminate",
    ],
    kaoiro: [".clear-history"],
  },
  I1u: {
    engine: [
      "model", "effort", "engine", "実効書込範囲", "過去の観測", "network_access",
      "sandbox 変更", "network 変更", "承認 変更", "権限要求", ".resume-swap", ".terminate",
    ],
    kaoiro: [".clear-history"],
  },
  I1g: {
    engine: ["model", "effort", "engine", "grok policy", ".resume-swap", ".terminate"],
    kaoiro: [".clear-history"],
  },
  I2: {
    engine: [...ENGINE_CLAUDE, ".resume-swap", ".restore", ".remove"],
    kaoiro: [...KAOIRO_FULL, ".clear-history"],
  },
  I3: {
    engine: ENGINE_CLAUDE.filter((label) => label !== "effort"),
    kaoiro: KAOIRO_FULL,
  },
};

describe("AgentDetail detail tabs (issue 1075)", () => {
  it.each(["I0", "I1c", "I1x", "I1u", "I1g", "I2", "I3"] as const)(
    "%s: every item sits in its panel",
    async (name) => {
      const target = await show(name);
      const scroll = target.querySelector(".status-scroll")!;

      expect(items(panel(target, "engine"))).toEqual([...EXPECTED[name].engine].sort());
      expect(items(panel(target, "kaoiro"))).toEqual([...EXPECTED[name].kaoiro].sort());
      // Nothing else in the scroll area outside the two panels.
      expect(items(scroll)).toEqual(
        [...EXPECTED[name].engine, ...EXPECTED[name].kaoiro].sort(),
      );
    },
  );

  it("puts delete in the engine panel and nowhere above the composer", async () => {
    const target = await show("I2");

    expect(panel(target, "engine").querySelectorAll(".remove")).toHaveLength(1);
    expect(target.querySelectorAll(".remove")).toHaveLength(1);
    expect(target.querySelector(".main .remove")).toBeNull();
  });

  it("keeps interrupt above the composer", async () => {
    const target = await show("I1r");

    expect(target.querySelectorAll(".interrupt")).toHaveLength(1);
    expect(target.querySelector(".main .interrupt")).not.toBeNull();
    expect(target.querySelector(".status-scroll .interrupt")).toBeNull();
  });

  it.each(["I0", "I1c", "I2", "I3"] as const)(
    "%s: the tab bar is shown exactly with a connection, and then no panel is empty",
    async (name) => {
      const target = await show(name);
      const hasConnection = name !== "I3";

      expect(target.querySelectorAll('[role="tablist"]')).toHaveLength(hasConnection ? 1 : 0);
      if (hasConnection) {
        expect(items(panel(target, "engine")).length).toBeGreaterThan(0);
        expect(items(panel(target, "kaoiro")).length).toBeGreaterThan(0);
      }
    },
  );

  it("without a connection shows both panels and no tabs", async () => {
    const target = await show("I3");

    expect(target.querySelector('[role="tab"]')).toBeNull();
    expect(panel(target, "engine").hidden).toBe(false);
    expect(panel(target, "kaoiro").hidden).toBe(false);
    expect(panel(target, "engine").getAttribute("role")).toBeNull();
  });

  it("offers no delete or restore for a disconnected agent without a connection", async () => {
    const target = await show("I3d");

    expect(target.querySelector('[role="tab"]')).toBeNull();
    expect(target.querySelectorAll(".remove")).toHaveLength(0);
    expect(target.querySelectorAll(".restore")).toHaveLength(0);
  });

  it("shows the engine tab first and hides the other panel", async () => {
    const target = await show("I1c");
    const tabs = [...target.querySelectorAll<HTMLElement>('[role="tab"]')];

    expect(tabs.map((t) => t.getAttribute("aria-selected"))).toEqual(["true", "false"]);
    expect(tabs.map((t) => t.getAttribute("aria-controls"))).toEqual([
      "agent-detail-panel-engine",
      "agent-detail-panel-kaoiro",
    ]);
    expect(panel(target, "engine").hidden).toBe(false);
    expect(panel(target, "kaoiro").hidden).toBe(true);
    expect(panel(target, "kaoiro").getAttribute("aria-labelledby")).toBe(
      "agent-detail-tab-kaoiro",
    );
  });

  it("stores a clicked tab so a reload reads it", async () => {
    const target = await show("I1c");
    target.querySelector<HTMLElement>("#agent-detail-tab-kaoiro")!.click();
    await tick();

    expect(JSON.parse(localStorage.getItem(SETTINGS_STORAGE_KEY)!).detailTab).toBe("kaoiro");
    expect(loadSettings().detailTab).toBe("kaoiro");
    expect(panel(target, "engine").hidden).toBe(true);
    expect(panel(target, "kaoiro").hidden).toBe(false);
  });

  it("keeps the shown tab when the detail switches agent", async () => {
    const target = document.createElement("div");
    document.body.append(target);
    const props = makeReactiveAgentDetailProps({
      envelope: envelope(undefined, "idle", "host-a.p"),
      connection: connection(),
      onClose: vi.fn(),
    });
    mounted.push(mount(AgentDetail, { target, props }));
    await tick();
    target.querySelector<HTMLElement>("#agent-detail-tab-kaoiro")!.click();
    await tick();

    props.envelope = envelope(undefined, "idle", "host-b.q");
    await tick();
    flushSync();

    expect(target.querySelector("#agent-detail-tab-kaoiro")?.getAttribute("aria-selected")).toBe(
      "true",
    );
    expect(panel(target, "kaoiro").hidden).toBe(false);
  });

  it("moves selection and focus with the arrow keys, Home and End", async () => {
    const target = await show("I1c");
    const tab = (name: string) => target.querySelector<HTMLElement>(`#agent-detail-tab-${name}`)!;
    const press = async (key: string) => {
      (document.activeElement as HTMLElement).dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true }),
      );
      await tick();
    };
    tab("engine").focus();

    const seen: string[] = [];
    for (const key of ["ArrowRight", "ArrowRight", "ArrowLeft", "End", "Home"]) {
      await press(key);
      seen.push(`${key}:${document.activeElement?.id}:${tab("kaoiro").getAttribute("aria-selected")}`);
    }
    expect(seen).toEqual([
      "ArrowRight:agent-detail-tab-kaoiro:true",
      "ArrowRight:agent-detail-tab-engine:false",
      "ArrowLeft:agent-detail-tab-kaoiro:true",
      "End:agent-detail-tab-kaoiro:true",
      "Home:agent-detail-tab-engine:false",
    ]);
    expect(tab("engine").tabIndex).toBe(0);
    expect(tab("kaoiro").tabIndex).toBe(-1);
  });

  it("keeps both panels mounted across tab switches", async () => {
    const target = await show("I1c");
    target.querySelector<HTMLElement>(".resume-swap")!.click();
    await tick();
    const menu = target.querySelector(".resume-menu");
    const policy = target.querySelector(".delivery-policy");
    expect(menu).not.toBeNull();
    expect(policy).not.toBeNull();

    for (const name of ["kaoiro", "engine", "kaoiro"]) {
      target.querySelector<HTMLElement>(`#agent-detail-tab-${name}`)!.click();
      await tick();
    }

    // The same nodes, not re-created ones: a hidden panel keeps its DOM and
    // its child components' state.
    expect(target.querySelector(".resume-menu")).toBe(menu);
    expect(target.querySelector(".delivery-policy")).toBe(policy);
  });
});

describe("AgentDetail detail tab notice mark (issue 1075, Q44)", () => {
  type Tab = "engine" | "kaoiro";

  async function mountProps(props: Record<string, unknown>, shown: Tab): Promise<HTMLElement> {
    updateSettings({ detailTab: shown });
    const target = document.createElement("div");
    document.body.append(target);
    mounted.push(mount(AgentDetail, { target, props: props as never }));
    await tick();
    flushSync();
    return target;
  }

  const tabEl = (target: HTMLElement, name: Tab) =>
    target.querySelector<HTMLElement>(`#agent-detail-tab-${name}`)!;
  const marked = (target: HTMLElement, name: Tab) =>
    tabEl(target, name).querySelector(".detail-tab-mark") !== null;

  const claude = (ext: Record<string, unknown>) => ({
    onClose: vi.fn(),
    connection: connection(),
    envelope: envelope({ engine: "claude-code", ...ext }),
  });
  const delivery = (status: InterAgentDeliveryStatus) => ({
    ...claude({}),
    deliveryStatus: status,
  });

  it("marks the closed engine tab for a switch notice", async () => {
    const target = await mountProps(claude({ models_error: true }), "kaoiro");

    expect(marked(target, "engine")).toBe(true);
    expect(marked(target, "kaoiro")).toBe(false);
  });

  it("marks the closed engine tab for resume drift", async () => {
    const target = await mountProps(
      claude({ resume_drift: [{ field: "model", prev: "a", now: "b" }] }),
      "kaoiro",
    );

    expect(marked(target, "engine")).toBe(true);
  });

  it("marks the closed engine tab for a rejected permission request", async () => {
    const target = await mountProps(inputProps("I1x"), "kaoiro");
    await failSandboxRequest(target);

    expect(marked(target, "engine")).toBe(true);
  });

  it("stops marking the error once its row is gone", async () => {
    const props = reactiveProps(inputProps("I1x"));
    const target = await mountProps(props, "kaoiro");
    await failSandboxRequest(target);
    expect(marked(target, "engine")).toBe(true);

    const ext = { ...(props.envelope as { ext: Record<string, unknown> }).ext };
    ext.session_capabilities = { supports_attachments: false, supports_user_input_dialog: true };
    props.envelope = envelope(ext);
    await tick();
    flushSync();

    expect(target.textContent).not.toContain("権限要求エラー");
    expect(marked(target, "engine")).toBe(false);
  });

  it("marks the closed kaoiro tab for lost deliveries", async () => {
    const target = await mountProps(
      delivery({ issued_seq: 3, acked_seq: 3, lost_count: 1, uncertain_count: 0 }),
      "engine",
    );

    expect(marked(target, "kaoiro")).toBe(true);
  });

  it("marks the closed kaoiro tab for uncertain deliveries", async () => {
    const target = await mountProps(
      delivery({ issued_seq: 3, acked_seq: 3, lost_count: 0, uncertain_count: 1 }),
      "engine",
    );

    expect(marked(target, "kaoiro")).toBe(true);
  });

  it("does not inherit a policy or notice before the first view arrives", async () => {
    const props = claude({});
    const policyStore = new DeliveryPolicyStore(() => ({
      connected: true, operator: true, connection: props.connection,
    }));
    const target = await mountProps({
      ...props, policyStore, policyConnected: true,
      envelope: { ...props.envelope, agent_id: "constructor" },
    }, "engine");
    const control = target.querySelector(".delivery-policy")!;
    expect(control.textContent).toContain("保存設定: unknown");
    expect(control.querySelector('[role="status"]')!.textContent).toBe("状態不明・通常配送");
    expect(marked(target, "kaoiro")).toBe(false);
  });

  it("marks the closed kaoiro tab for a delivery policy notice", async () => {
    const access = {
      operator: true,
      connected: true,
      connection: { setDeliveryPolicy: vi.fn(), getDeliveryPolicy: vi.fn() } as unknown as KaoiroConnection,
    };
    const policyStore = new DeliveryPolicyStore(() => access);
    policyStore.available = true;
    policyStore.notices = { "host-a.p": "保存に失敗しました" };
    const target = await mountProps({ ...claude({}), policyStore, policyConnected: true }, "engine");

    expect(marked(target, "kaoiro")).toBe(true);
  });

  it("does not mark for zero counts or undelivered messages", async () => {
    const target = await mountProps(
      delivery({ issued_seq: 3, acked_seq: 2, lost_count: 0, uncertain_count: 0 }),
      "engine",
    );

    expect(marked(target, "kaoiro")).toBe(false);
    expect(marked(target, "engine")).toBe(false);
  });

  it("never marks the shown tab", async () => {
    const target = await mountProps(claude({ models_error: true }), "engine");

    expect(target.textContent).toContain("switch");
    expect(marked(target, "engine")).toBe(false);
  });

  it("puts the notice in the tab's text for assistive technology", async () => {
    const target = await mountProps(
      delivery({ issued_seq: 3, acked_seq: 3, lost_count: 1, uncertain_count: 0 }),
      "engine",
    );

    // jsdom computes no accessible name; the tab's text is what it reads.
    expect(tabEl(target, "kaoiro").textContent).toContain("通知あり");
  });

  it("hides the dot from assistive technology", async () => {
    const target = await mountProps(
      delivery({ issued_seq: 3, acked_seq: 3, lost_count: 1, uncertain_count: 0 }),
      "engine",
    );

    expect(tabEl(target, "kaoiro").querySelector(".detail-tab-mark")?.getAttribute("aria-hidden")).toBe(
      "true",
    );
  });
});
