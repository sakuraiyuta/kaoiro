import "./isolation.setup";
// @vitest-environment jsdom
import { mount, tick, unmount } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AgentDetail from "../src/lib/AgentDetail.svelte";
import LaunchDialog from "../src/lib/LaunchDialog.svelte";
import { makeReactiveAgentDetailProps } from "./reactiveProps.svelte";
import { setLocale } from "../src/lib/i18n/index.svelte";
import type {
  Envelope,
  HostInfo,
  KaoiroConnection,
  ModelOption,
} from "../src/lib/protocol";

// jsdom does not implement HTMLDialogElement.showModal/close (measured
// 2026-08-28, jsdom 29.1.1; same polyfill as modal.integration.test.ts).
// issue #277 moved LaunchDialog onto the shared Modal.svelte primitive.
if (
  typeof HTMLDialogElement !== "undefined" &&
  typeof HTMLDialogElement.prototype.showModal !== "function"
) {
  HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
    this.removeAttribute("open");
    this.dispatchEvent(new Event("close"));
  };
}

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

function connection(overrides: Partial<KaoiroConnection> = {}): KaoiroConnection {
  return {
    spawn: vi.fn(async () => undefined),
    enumerateSessions: vi.fn(async () => undefined),
    setModel: vi.fn(async () => undefined),
    setEffort: vi.fn(async () => undefined),
    // ADR-0039 F9 v2 = 藤 review turn-10 must-fix 3: refreshModels now
    // returns a Promise<RefreshModelsResult>; stubbing undefined would let
    // `result.ok` access throw and be silently caught as "success". Return
    // a well-shaped result so the tested behaviour is real.
    refreshModels: vi.fn(async () => ({
      agent_id: "host-a.fuji",
      request_id: "test-req",
      ok: true,
      models_count: 0,
    })),
    // Kept for backwards compat of Codex path tests; Claude uses
    // refreshModels only in v2 (refreshEngineCatalog is not called).
    refreshEngineCatalog: vi.fn(async () => ({
      host_id: "host-a",
      engine: "claude-code",
      request_id: "test-req",
      ok: true,
      models_count: 0,
    })),
    // issue #88: LaunchDialog fetches this unconditionally on mount; this
    // suite is not exercising the persona-default feature, so an empty
    // resolve keeps chooseModel's existing default_effort behavior intact.
    getLaunchDefaults: vi.fn(async () => ({})),
    ...overrides,
  } as unknown as KaoiroConnection;
}

function host(models: ModelOption[], engine: "claude-code" | "codex" | "muse" | "grok" = "codex"): HostInfo {
  return {
    host_id: "host-a",
    personas: [{ id: "fuji", name: "藤", sprite_set: "fuji" }],
    cwd_allowlist: ["/workspace"],
    capabilities: [engine],
    engines: [{ id: engine, models }],
  };
}

async function renderLaunch(
  models: ModelOption[],
  conn = connection(),
  engine: "claude-code" | "codex" | "muse" | "grok" = "codex",
) {
  const target = document.createElement("div");
  document.body.append(target);
  const component = mount(LaunchDialog, {
    target,
    props: { hosts: [host(models, engine)], connection: conn, sessions: null, onClose: vi.fn() },
  });
  mounted.push(component);
  await tick();
  return { target, conn };
}

function selectFor(target: Element, label: string): HTMLSelectElement {
  const labels = [...target.querySelectorAll("label")];
  const found = labels.find((node) => node.textContent?.includes(label));
  const select = found?.querySelector("select");
  if (!(select instanceof HTMLSelectElement)) throw new Error(`${label} select not found`);
  return select;
}

function switchEnvelope(ext: Record<string, unknown>): Envelope {
  return {
    version: "0",
    agent_id: "host-a.fuji",
    ts: "2026-07-13T00:00:00Z",
    type: "state_change",
    state: "idle",
    payload: {},
    ext,
    persona: { id: "fuji", name: "藤", sprite_set: "fuji" },
  };
}

async function renderDetail(ext: Record<string, unknown>, conn = connection()) {
  const target = document.createElement("div");
  document.body.append(target);
  const component = mount(AgentDetail, {
    target,
    props: {
      envelope: switchEnvelope(ext),
      connection: conn,
      onClose: vi.fn(),
    },
  });
  mounted.push(component);
  await tick();
  return { target, conn };
}

function rowFor(target: Element, name: string): Element | undefined {
  return [...target.querySelectorAll(".cc-row")].find(
    (row) => row.querySelector("dt")?.textContent?.trim() === name,
  );
}

const terra: ModelOption = {
  value: "gpt-terra",
  display_name: "Terra",
  effort_levels: ["low", "medium", "high"],
  default_effort: "medium",
};
const sol: ModelOption = {
  value: "gpt-sol",
  display_name: "Sol",
  effort_levels: ["high", "xhigh"],
  default_effort: "high",
};
const claudeBootstrap: ModelOption[] = [
  {
    value: "default",
    display_name: "Default (recommended)",
    effort_levels: ["low", "medium", "high", "xhigh", "max"],
  },
  {
    value: "claude-fable-5[1m]",
    display_name: "Fable",
    effort_levels: ["low", "medium", "high", "xhigh", "max"],
  },
  // Haiku does not support effort; keep its SDK row without effort_levels.
  { value: "haiku", display_name: "Haiku" },
];

describe("phase-16 dashboard model switch integration", () => {
  it.each([
    ["Free", [terra], ["gpt-terra"]],
    ["Go", [terra], ["gpt-terra"]],
    ["Plus+", [sol, terra], ["gpt-sol", "gpt-terra"]],
    ["apikey", [{ ...terra, value: "gpt-api" }], ["gpt-api"]],
    ["未申告", [], []],
  ])("LaunchDialog reflects the %s catalog", async (_plan, models, expected) => {
    const { target } = await renderLaunch(models as ModelOption[]);
    const modelSelect = [...target.querySelectorAll("label")]
      .find((node) => node.textContent?.includes("モデル"))
      ?.querySelector("select");
    if (expected.length === 0) {
      expect(modelSelect).toBeUndefined();
      return;
    }
    expect([...modelSelect!.options].slice(1).map((option) => option.value)).toEqual(expected);
  });

  it("LaunchDialog applies default_effort and submits the explicit catalog choice", async () => {
    const conn = connection();
    const { target } = await renderLaunch([terra, sol], conn);
    const model = selectFor(target, "モデル");
    model.value = "gpt-sol";
    model.dispatchEvent(new Event("change", { bubbles: true }));
    await tick();
    expect(selectFor(target, "effort").value).toBe("high");
    target.querySelector("form")!.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true }));
    await tick();
    expect(conn.spawn).toHaveBeenCalledWith(expect.objectContaining({
      engine: "codex",
      model: "gpt-sol",
      effort: "high",
    }));
  });

  it.each([false, true])(
    "uses Muse defaults unless effort is chosen (explicit=%s)", async (explicit) => {
      const conn = connection({ getLaunchDefaults: vi.fn(async () => ({ fuji: "low" })) });
      const { target } = await renderLaunch([
        { value: "default", display_name: "Account default" },
        { value: "muse-spark-1.2", display_name: "Spark", effort_levels: ["low", "high"] },
      ], conn, "muse");
      const model = selectFor(target, "モデル");
      expect([...model.options].map((o) => o.value)).toEqual(["", "muse-spark-1.2"]);
      model.value = "muse-spark-1.2";
      model.dispatchEvent(new Event("change", { bubbles: true }));
      await tick();
      const effort = selectFor(target, "effort");
      expect(effort.value).toBe("");
      expect([...effort.options].map((o) => o.value)).toEqual(["", "low", "high"]);
      if (explicit) {
        effort.value = "low";
        effort.dispatchEvent(new Event("change", { bubbles: true }));
        await tick();
      }
      target.querySelector("form")!.requestSubmit();
      await tick();
      expect(conn.spawn).toHaveBeenCalledWith(expect.objectContaining({
        engine: "muse", model: "muse-spark-1.2",
      }));
      const [payload] = vi.mocked(conn.spawn).mock.calls[0]!;
      if (explicit) expect(payload.effort).toBe("low");
      else expect(payload).not.toHaveProperty("effort");
    },
  );

  it("submits a default-only Muse catalog without either override", async () => {
    const { target, conn } = await renderLaunch([
      { value: "default", display_name: "Account default" },
    ], connection(), "muse");
    const model = selectFor(target, "モデル");
    expect([...model.options].map((o) => o.value)).toEqual([""]);
    target.querySelector("form")!.requestSubmit();
    await tick();
    expect(conn.spawn).toHaveBeenCalledTimes(1);
    const [payload] = vi.mocked(conn.spawn).mock.calls[0]!;
    expect(payload).not.toHaveProperty("model");
    expect(payload).not.toHaveProperty("effort");
  });

  it("LaunchDialog offers the Claude bootstrap catalog before spawn (#107)", async () => {
    const conn = connection();
    const { target } = await renderLaunch(claudeBootstrap, conn, "claude-code");
    const model = selectFor(target, "モデル");
    expect([...model.options].slice(1).map((option) => option.value)).toEqual([
      "default",
      "claude-fable-5[1m]",
      "haiku",
    ]);
    model.value = "claude-fable-5[1m]";
    model.dispatchEvent(new Event("change", { bubbles: true }));
    await tick();
    const effort = selectFor(target, "effort");
    effort.value = "max";
    effort.dispatchEvent(new Event("change", { bubbles: true }));
    target.querySelector("form")!.dispatchEvent(
      new SubmitEvent("submit", { bubbles: true, cancelable: true }),
    );
    await tick();
    expect(conn.spawn).toHaveBeenCalledWith(expect.objectContaining({
      engine: "claude-code",
      model: "claude-fable-5[1m]",
      effort: "max",
    }));
  });

  it("fresh idle keeps model/effort/ctx rows stable and switchable (#107)", async () => {
    // ADR-0040 phase-21: supports_context_usage を stamp した Claude 相当
    // envelope で ctx 行が capability-driven に「取得中」placeholder を出す
    // ことを確認。旧固定文言「初回応答後に取得」はここで撤回される。
    const { target } = await renderDetail({
      engine: "claude-code",
      models: claudeBootstrap,
      session_capabilities: {
        supports_attachments: true,
        supports_user_input_dialog: true,
        supports_model_switch: true,
        supports_effort_switch: true,
        supports_context_usage: true,
      },
    });
    expect(target.textContent).toContain("model");
    expect(target.textContent).toContain("確認待ち");
    expect(target.textContent).toContain("effort");
    expect(target.textContent).toContain("既定");
    expect(target.textContent).toContain("ctx");
    expect(target.textContent).toContain("取得中");
    expect(target.textContent).not.toContain("初回応答後に取得");
    expect(target.querySelector('[title="モデルを切替"]')).not.toBeNull();
    expect(target.querySelector('[title="effort を切替"]')).not.toBeNull();
  });

  it("permission switch uses the shrink-safe specialized class (#107)", async () => {
    // issue #305: the picker is capability-gated now, and the two-axis
    // hint only renders for a mode that was actually reported — the
    // fixture therefore stamps what the Claude adapter really sends
    // (initialStatusExt's supports_permission_mode_switch, plus the
    // permission_mode the SDK echoes) instead of relying on the old
    // "absent data means switchable, label it default" fallback.
    const { target } = await renderDetail({
      engine: "claude-code",
      permission_mode: "acceptEdits",
      session_capabilities: {
        supports_attachments: false,
        supports_user_input_dialog: true,
        supports_permission_mode_switch: true,
      },
    });
    const button = target.querySelector(".cc-perm-switch");
    expect(button).not.toBeNull();
    expect(button?.textContent).toContain("作業ディレクトリ内の編集は確認なし");
    expect(button?.textContent).not.toContain("書込:");
    expect(button?.textContent).not.toContain("承認:");
  });

  it("hides both switch controls unless their capabilities are explicitly stamped", async () => {
    const { target } = await renderDetail({ model: "gpt-terra", models: [terra] });
    expect(target.querySelector('[title="モデルを切替"]')).toBeNull();
    expect(target.querySelector('[title="effort を切替"]')).toBeNull();
  });

  // Same advertised fields as the wrapper's GPT-6.3-Astra and GPT-6.2-Sol rows
  // (wrapper/codex/src/catalog.ts, issue #1559).
  const astra63: ModelOption = {
    value: "gpt-6.3-astra",
    display_name: "GPT-6.3-Astra",
    description: "Our most capable and intuitive model.",
    effort_levels: ["low", "medium", "high", "xhigh", "max", "ultra"],
    default_effort: "medium",
  };
  const sol62: ModelOption = {
    value: "gpt-6.2-sol",
    display_name: "GPT-6.2-Sol",
    description: "Fast, go-to model for coding and everyday work.",
    effort_levels: ["low", "medium", "high", "xhigh", "max", "ultra"],
    default_effort: "low",
  };

  it("LaunchDialog offers GPT-6.3-Astra with its medium default and no persistent effort", async () => {
    const conn = connection();
    const { target } = await renderLaunch([astra63, sol62], conn);
    const model = selectFor(target, "モデル");
    expect([...model.options].map((o) => o.value)).toContain("gpt-6.3-astra");
    model.value = "gpt-6.3-astra";
    model.dispatchEvent(new Event("change", { bubbles: true }));
    await tick();
    const effort = selectFor(target, "effort");
    expect(effort.value).toBe("medium");
    const levels = [...effort.options].map((o) => o.value).filter((v) => v !== "");
    expect(levels).toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);
    target.querySelector("form")!.requestSubmit();
    await tick();
    expect(conn.spawn).toHaveBeenCalledWith(expect.objectContaining({
      engine: "codex", model: "gpt-6.3-astra", effort: "medium",
    }));
  });

  it("switches a GPT-6.2 session to GPT-6.3-Astra and offers its efforts", async () => {
    const conn = connection();
    const capabilities = { supports_attachments: false, supports_user_input_dialog: true, supports_model_switch: true, supports_effort_switch: true };
    const { target } = await renderDetail({
      model: "gpt-6.2-sol", models: [astra63, sol62], session_capabilities: capabilities, effective: { effort: "low" },
    }, conn);
    (target.querySelector('[title="モデルを切替"]') as HTMLButtonElement).click();
    await tick();
    const astra = [...target.querySelectorAll('[role="option"]')]
      .find((button) => button.textContent === "GPT-6.3-Astra") as HTMLButtonElement;
    astra.click();
    await tick();
    expect(conn.setModel).toHaveBeenCalledWith("host-a.fuji", "gpt-6.3-astra");

    const pending = await renderDetail({
      model: "gpt-6.2-sol", models: [astra63, sol62], session_capabilities: capabilities,
      pending_model: "gpt-6.3-astra", effective: { effort: "low" },
    });
    (pending.target.querySelector('[title="effort を切替"]') as HTMLButtonElement).click();
    await tick();
    const choices = [...pending.target.querySelectorAll('[aria-label="effort 候補"] [role="option"]')]
      .map((button) => button.textContent);
    expect(choices).toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);
  });

  it("drives model pending UI through the connection and renders effective state", async () => {
    const conn = connection();
    const { target } = await renderDetail({
      model: "gpt-terra",
      models: [terra, sol],
      session_capabilities: { supports_attachments: false, supports_user_input_dialog: true, supports_model_switch: true, supports_effort_switch: true },
      effective: { effort: "medium" },
    }, conn);
    (target.querySelector('[title="モデルを切替"]') as HTMLButtonElement).click();
    await tick();
    const solButton = [...target.querySelectorAll('[role="option"]')]
      .find((button) => button.textContent === "Sol") as HTMLButtonElement;
    solButton.click();
    await tick();
    expect(conn.setModel).toHaveBeenCalledWith("host-a.fuji", "gpt-sol");
    expect(target.textContent).toContain("pending: Sol");

    const effective = await renderDetail({
      model: "gpt-sol",
      models: [terra, sol],
      session_capabilities: { supports_attachments: false, supports_user_input_dialog: true, supports_model_switch: true, supports_effort_switch: true },
      effective: { effort: "high" },
    });
    expect(effective.target.textContent).toContain("gpt-sol");
    expect(effective.target.textContent).toContain("high");
    expect(effective.target.textContent).not.toContain("pending: Sol");
  });

  it("settles a staged Antigravity return to the unchanged default", async () => {
    const conn = connection();
    const target = document.createElement("div");
    document.body.append(target);
    const base = {
      engine: "antigravity", model: "",
      models: [{ value: "", display_name: "Account default" }, sol],
      session_capabilities: {
        supports_attachments: false, supports_user_input_dialog: true,
        supports_model_switch: true,
      },
    };
    const props = makeReactiveAgentDetailProps({
      envelope: switchEnvelope(base), connection: conn, onClose: vi.fn(),
    });
    mounted.push(mount(AgentDetail, { target, props }));
    async function choose(label: string) {
      target.querySelector<HTMLButtonElement>('[title="モデルを切替"]')!.click();
      await tick();
      [...target.querySelectorAll<HTMLButtonElement>('[role="option"]')]
        .find(button => button.textContent?.trim() === label)!.click();
      await tick();
    }
    await choose("Account default");
    expect(conn.setModel).toHaveBeenLastCalledWith("host-a.fuji", "");
    const confirmed = { ...base, model_source: "default" };
    props.envelope = switchEnvelope({ ...confirmed, pending_model: "" });
    await tick();
    props.envelope = switchEnvelope(confirmed);
    await tick();

    await choose("Sol");
    expect(target.querySelector(".cc-model")?.textContent).toContain("pending: Sol");
    props.envelope = switchEnvelope({ ...confirmed, pending_model: "gpt-sol" });
    await tick();
    await choose("Account default");
    props.envelope = switchEnvelope({ ...confirmed, pending_model: "" });
    await tick();
    expect(target.querySelector(".cc-model")?.textContent).toContain("pending:");
    props.envelope = switchEnvelope(confirmed);
    await tick();
    expect(target.querySelector(".cc-model")?.textContent?.trim()).toBe("アカウント既定");
  });

  it("renders host pending state, loud failure, and last-good rollback", async () => {
    const pending = await renderDetail({
      model: "gpt-terra",
      models: [terra, sol],
      session_capabilities: { supports_attachments: false, supports_user_input_dialog: true, supports_model_switch: true },
      pending_model: "gpt-sol",
    });
    expect(pending.target.textContent).toContain("pending: Sol");

    const failed = await renderDetail({
      model: "gpt-terra",
      models: [terra, sol],
      session_capabilities: { supports_attachments: false, supports_user_input_dialog: true, supports_model_switch: true },
      switch_error: {
        kind: "model",
        requested: "bad-slug",
        reason: "turn_failed",
        rolled_back_to: "gpt-terra",
      },
    });
    expect(failed.target.textContent).toContain("モデル切替に失敗");
    expect(failed.target.textContent).toContain("bad-slug は実効に反映されていません");
    expect(failed.target.textContent).toContain("旧値 gpt-terra に戻しました");
  });

  it("local catalog-unavailable effort rejection explains the next step without a rollback claim", async () => {
    const { target } = await renderDetail({
      engine: "claude-code",
      model: "sonnet",
      models: [
        {
          value: "default",
          display_name: "Default",
          effort_levels: ["low", "medium", "high", "xhigh", "max"],
        },
      ],
      session_capabilities: {
        supports_attachments: true,
        supports_user_input_dialog: true,
        supports_model_switch: true,
        supports_effort_switch: false,
      },
      effective: { effort: "xhigh" },
      switch_error: {
        kind: "effort",
        requested: "high",
        reason: "effort_catalog_unavailable",
      },
    });

    expect(target.textContent).toContain("切替をローカルで止めました");
    expect(target.textContent).toContain("カタログを更新 (↻) するか、初回 turn の後に切り替えてください");
    expect(target.textContent).not.toContain("実効に反映されていません");
    expect(target.textContent).not.toContain("旧値");
  });

  it("local unsupported-level rejection names the catalog miss without a rollback claim", async () => {
    const { target } = await renderDetail({
      engine: "claude-code",
      model: "sonnet",
      models: [
        { value: "default", display_name: "Default", effort_levels: ["low"] },
        { value: "sonnet", display_name: "Sonnet", effort_levels: ["low"] },
      ],
      session_capabilities: {
        supports_attachments: true,
        supports_user_input_dialog: true,
        supports_model_switch: true,
        supports_effort_switch: true,
      },
      effective: { effort: "low" },
      switch_error: {
        kind: "effort",
        requested: "high",
        reason: "effort_level_unsupported",
      },
    });

    expect(target.textContent).toContain("現在のモデルのカタログに high がないため、切替をローカルで止めました");
    expect(target.textContent).not.toContain("実効に反映されていません");
    expect(target.textContent).not.toContain("旧値");
  });

  it("does not offer an invalid old effort for a pending model and announces reset", async () => {
    const { target } = await renderDetail({
      model: "gpt-terra",
      models: [terra, sol],
      session_capabilities: { supports_attachments: false, supports_user_input_dialog: true, supports_model_switch: true, supports_effort_switch: true },
      pending_model: "gpt-sol",
      effective: { effort: "medium" },
      effort_reset: true,
    });
    expect(target.textContent).toContain(
      "選んだ effort はこのモデルの一覧に無いため、次の送信では既定の値を使います",
    );
    (target.querySelector('[title="effort を切替"]') as HTMLButtonElement).click();
    await tick();
    const choices = [...target.querySelectorAll('[aria-label="effort 候補"] [role="option"]')]
      .map((button) => button.textContent);
    expect(choices).toEqual(["high", "xhigh"]);
    expect(choices).not.toContain("medium");
  });

  it("supports_effort_switch=false でも effective.effort があれば read-only 表示する (#109)", async () => {
    const { target } = await renderDetail({
      engine: "codex",
      model: "gpt-terra",
      models: [terra],
      session_capabilities: {
        supports_attachments: false,
        supports_user_input_dialog: true,
        supports_model_switch: false,
        supports_effort_switch: false,
      },
      permission: { sandbox: "workspace-write", approval: "never" },
      effective: { effort: "medium" },
    });
    const dts = [...target.querySelectorAll("dt")].map((el) => el.textContent);
    expect(dts).toContain("effort");
    expect(target.textContent).toContain("medium");
    expect(target.textContent).toContain("書込: workspace-write");
    expect(target.textContent).toContain("承認: never");
    expect(target.textContent).toContain("host-fixed");
    expect(target.querySelector('[title="effort を切替"]')).toBeNull();
  });

  it("viewer + supports_effort_switch=false + effective 無しでは effort 行を隠す (#109)", async () => {
    const { target } = await renderDetail(
      {
        engine: "codex",
        session_capabilities: {
          supports_attachments: false,
          supports_user_input_dialog: false,
          supports_model_switch: false,
          supports_effort_switch: false,
        },
      },
      null as unknown as KaoiroConnection,
    );
    const dts = [...target.querySelectorAll("dt")].map((el) => el.textContent);
    expect(dts).not.toContain("effort");
  });

  it("refresh button sends refresh_models and briefly disables the button (ADR-0037 F6, phase-18-9)", async () => {
    // The mock resolves synchronously, so the button re-enables on the next
    // microtask. What we pin here is (1) the wire — connection.refreshModels
    // received the agent_id, and (2) the button existed with its a11y label.
    const conn = connection();
    const { target } = await renderDetail({
      engine: "claude-code",
      model: "default",
      models: claudeBootstrap,
      session_capabilities: {
        supports_attachments: true,
        supports_user_input_dialog: true,
        supports_model_switch: true,
        supports_effort_switch: true,
      },
    }, conn);
    const button = target.querySelector(
      '[aria-label="モデル一覧を再取得"]',
    ) as HTMLButtonElement | null;
    expect(button).not.toBeNull();
    button!.click();
    await tick();
    expect(conn.refreshModels).toHaveBeenCalledWith("host-a.fuji");
  });

  it("refresh button は result 到着まで disabled、成功で再有効化 (藤 review turn-10 must-fix 3)", async () => {
    // Deferred: 手動で resolve するまで refreshModels() が settle しない
    // → button loading が最後まで維持されることを pin。
    type RefreshResult = {
      agent_id: string;
      request_id: string;
      ok: boolean;
      models_count?: number;
    };
    let resolveRefresh: (r: RefreshResult) => void = () => {};
    const conn = connection({
      refreshModels: (async () =>
        new Promise<RefreshResult>((resolve) => {
          resolveRefresh = resolve;
        })) as unknown as (agentId: string) => Promise<RefreshResult>,
    });
    const { target } = await renderDetail(
      {
        engine: "claude-code",
        model: "default",
        models: claudeBootstrap,
        session_capabilities: {
          supports_attachments: true,
          supports_user_input_dialog: true,
          supports_model_switch: true,
          supports_effort_switch: true,
        },
      },
      conn,
    );
    const btn = () =>
      target.querySelector(
        '[aria-label="モデル一覧を再取得"]',
      ) as HTMLButtonElement | null;
    btn()!.click();
    await tick();
    // Ack fired but result not yet arrived: button stays disabled.
    expect(btn()?.disabled).toBe(true);
    resolveRefresh({
      agent_id: "host-a.fuji",
      request_id: "req-1",
      ok: true,
      models_count: 3,
    });
    // Two ticks: microtask + svelte reactivity.
    await tick();
    await tick();
    expect(btn()?.disabled).toBe(false);
  });

  it("refresh failure reason は switchNotice error 表示 (藤 review turn-10 must-fix 3)", async () => {
    const conn = connection({
      refreshModels: vi.fn(async () => ({
        agent_id: "host-a.fuji",
        request_id: "req-fail",
        ok: false,
        reason: "auth_failed",
      })),
    });
    const { target } = await renderDetail(
      {
        engine: "claude-code",
        model: "default",
        models: claudeBootstrap,
        session_capabilities: {
          supports_attachments: true,
          supports_user_input_dialog: true,
          supports_model_switch: true,
          supports_effort_switch: true,
        },
      },
      conn,
    );
    const btn = target.querySelector(
      '[aria-label="モデル一覧を再取得"]',
    ) as HTMLButtonElement | null;
    btn!.click();
    // microtask + reactivity
    await tick();
    await tick();
    const notice = target.textContent ?? "";
    expect(notice).toContain("auth_failed");
  });

  it("refresh button click 後、reactive envelope 更新で default-only → rich models へ遷移し effort 切替 button が出る (藤 review turn-13 追加指示)", async () => {
    // 同じ mount 済み AgentDetail 上で:
    // 1) 初期は models=[default] のみで effort_levels 空 → effort 切替 button 非表示
    // 2) refresh button click で refreshingModels=true (button disabled)
    // 3) wrapper からの state_change (envelope 更新) が rich models +
    //    supports_effort_switch=true を持って先に到達 → 選択肢が増え、
    //    active model の effort_levels により effort 切替 button が出る
    // 4) その後 refresh_models_result が Promise を resolve するが、
    //    completion result envelope 自体は AgentDetail の generic state に
    //    入らない (wrapper/agents_channel の gating 契約) 前提で、UI 側は
    //    button の disabled 解除だけが起きる
    let resolveRefresh: (r: {
      agent_id: string;
      request_id: string;
      ok: boolean;
      models_count?: number;
    }) => void = () => {};
    const conn = connection({
      refreshModels: (async () =>
        new Promise((resolve) => {
          resolveRefresh = resolve;
        })) as unknown as (agentId: string) => Promise<{
        agent_id: string;
        request_id: string;
        ok: boolean;
        models_count?: number;
      }>,
    });

    // 初期: default-only、effort_levels 未提供 → supports_effort_switch=false
    // (wrapper 側 host.ts が active model の effort_levels 有無で narrow)。
    const defaultOnlyEnv: Envelope = switchEnvelope({
      engine: "claude-code",
      model: "default",
      models: [{ value: "default", display_name: "Default" }],
      session_capabilities: {
        supports_attachments: true,
        supports_user_input_dialog: true,
        supports_model_switch: true,
        supports_effort_switch: false,
      },
    });

    const target = document.createElement("div");
    document.body.append(target);
    const props = makeReactiveAgentDetailProps({
      envelope: defaultOnlyEnv,
      connection: conn,
      onClose: vi.fn(),
    });
    const component = mount(AgentDetail, { target, props });
    mounted.push(component);
    await tick();

    // Pre-refresh: effort 切替 button 非表示。model 切替 button は存在。
    expect(target.querySelector('[title="effort を切替"]')).toBeNull();
    const modelBtn = target.querySelector(
      '[title="モデルを切替"]',
    ) as HTMLButtonElement | null;
    expect(modelBtn).not.toBeNull();
    // 選択肢を開いて 1 件しかないことを確認、閉じる。
    modelBtn!.click();
    await tick();
    let options = [...target.querySelectorAll('[role="option"]')].map(
      (n) => n.textContent,
    );
    expect(options).toEqual(["Default"]);
    modelBtn!.click();
    await tick();

    // Refresh を発火 (完了は保留、button disabled のまま)。
    const refreshBtn = target.querySelector(
      '[aria-label="モデル一覧を再取得"]',
    ) as HTMLButtonElement;
    expect(refreshBtn).not.toBeNull();
    refreshBtn.click();
    await tick();
    expect(refreshBtn.disabled).toBe(true);

    // Wrapper が rich models を stamp した state_change を先に emit する経路
    // (ADR-0039 F9 v2 = 藤 review turn-7 D2a)。AgentDetail に届く形は envelope
    // の reactive 差替え。effort_levels を active model が持つので、
    // supports_effort_switch も true に narrow される。
    props.envelope = switchEnvelope({
      engine: "claude-code",
      model: "default",
      models: [
        {
          value: "default",
          display_name: "Default",
          effort_levels: ["low", "medium", "high"],
        },
        {
          value: "sonnet",
          display_name: "Sonnet",
          effort_levels: ["low", "medium", "high", "xhigh"],
        },
        { value: "haiku", display_name: "Haiku", effort_levels: ["low", "medium"] },
      ],
      session_capabilities: {
        supports_attachments: true,
        supports_user_input_dialog: true,
        supports_model_switch: true,
        supports_effort_switch: true,
      },
    });
    await tick();

    // effort 切替 button が現れる。
    expect(target.querySelector('[title="effort を切替"]')).not.toBeNull();

    // Model dropdown を再度開くと選択肢が増えている。
    const modelBtnAfter = target.querySelector(
      '[title="モデルを切替"]',
    ) as HTMLButtonElement;
    modelBtnAfter.click();
    await tick();
    options = [...target.querySelectorAll('[role="option"]')]
      .filter((n) => n.closest('[aria-label="モデル候補"]') !== null)
      .map((n) => n.textContent);
    expect(options).toEqual(["Default", "Sonnet", "Haiku"]);

    // 対の refresh_models_result が最後に Promise を settle。completion result
    // envelope 自体は refresh_models_result type で、agents_channel の allow-list
    // gating (:viewer drop / :operator forward) と wrapper_channel の非 store
    // 契約により generic state slot には反映されない。ここでは UI 面で
    // refresh button の disabled 解除のみが起きることを pin する。
    resolveRefresh({
      agent_id: "host-a.fuji",
      request_id: "req-e2e",
      ok: true,
      models_count: 3,
    });
    await tick();
    await tick();
    expect(refreshBtn.disabled).toBe(false);
  });

  it("refresh button is hidden on codex engine (ADR-0035 no-op cross-engine)", async () => {
    // codex has no refresh_models handler (catalog is static per ADR-0035),
    // so the dashboard must not render a button that would be dead on click.
    const { target } = await renderDetail({
      engine: "codex",
      model: "gpt-terra",
      models: [terra],
      session_capabilities: {
        supports_attachments: false,
        supports_user_input_dialog: true,
        supports_model_switch: true,
        supports_effort_switch: true,
      },
    });
    expect(
      target.querySelector('[aria-label="モデル一覧を再取得"]'),
    ).toBeNull();
  });

  it("ext.models_error は switchNotice と ↻ button の error class を同時に立てる (ADR-0037 F6, phase-18-10)", async () => {
    // The transient switchNotice fires once via a rising-edge tracker; the
    // persistent .cc-refresh-error class stays for the whole duration
    // ext.models_error is true, so the operator can still see the degraded
    // state after any unrelated click clears switchNotice. ふじ の 18-10 監督
    // で最も重要な穴 (清算後 silent 化) はこの class binding で塞がれる。
    const { target } = await renderDetail({
      engine: "claude-code",
      model: "default",
      models: claudeBootstrap,
      models_error: true,
      session_capabilities: {
        supports_attachments: true,
        supports_user_input_dialog: true,
        supports_model_switch: true,
        supports_effort_switch: true,
      },
    });
    expect(target.textContent).toContain("セッション中のモデル一覧更新に繰り返し失敗");
    const button = target.querySelector(
      '[aria-label="モデル一覧を再取得"]',
    ) as HTMLButtonElement;
    expect(button.classList.contains("cc-refresh-error")).toBe(true);
  });

  it("ext.models_error 無しの状態では error class も switchNotice も立たない (phase-18-10 negative)", async () => {
    const { target } = await renderDetail({
      engine: "claude-code",
      model: "default",
      models: claudeBootstrap,
      session_capabilities: {
        supports_attachments: true,
        supports_user_input_dialog: true,
        supports_model_switch: true,
        supports_effort_switch: true,
      },
    });
    expect(target.textContent).not.toContain("モデル一覧の取得に繰り返し失敗");
    const button = target.querySelector(
      '[aria-label="モデル一覧を再取得"]',
    ) as HTMLButtonElement;
    expect(button.classList.contains("cc-refresh-error")).toBe(false);
  });

  it("persist_alias_unknown は info tone で自動 fallback 用の文面へ (ADR-0037 F8, phase-18-10)", async () => {
    // The persist-alias validation (18-7) surfaces via switch_error with
    // reason=persist_alias_unknown. It is a startup silent-fallback, not an
    // operator-initiated switch failure — the message must reflect that.
    const { target } = await renderDetail({
      engine: "claude-code",
      model: "default",
      models: claudeBootstrap,
      session_capabilities: {
        supports_attachments: true,
        supports_user_input_dialog: true,
        supports_model_switch: true,
        supports_effort_switch: true,
      },
      switch_error: {
        kind: "model",
        requested: "opus[1m]",
        reason: "persist_alias_unknown",
        rolled_back_to: "default",
      },
    });
    expect(target.textContent).toContain("保存されていた opus[1m] は現在の catalog にないので default で開始しました");
    // Info tone: no "モデル切替に失敗" (that phrasing stays for genuine
    // operator-initiated failures like turn_failed).
    expect(target.textContent).not.toContain("モデル切替に失敗");
    // The switch-notice row must render in the .switch-notice container
    // WITHOUT the .error modifier so the tone reads as info visually.
    const notice = target.querySelector(".switch-notice");
    expect(notice?.classList.contains("error")).toBe(false);
  });

  it("sdk_fallback は info tone で退避と設定保持を伝え、model_source=fallback の行に注記が出る (issue #363)", async () => {
    // The engine's safeguard retried the turn on another model. Not an
    // operator-initiated failure: info tone, and the row says the pick is
    // kept so the operator knows a relaunch comes back on it.
    const { target } = await renderDetail({
      engine: "claude-code",
      model: "claude-opus-4-8",
      model_source: "fallback",
      models: claudeBootstrap,
      session_capabilities: {
        supports_attachments: true,
        supports_user_input_dialog: true,
        supports_model_switch: true,
        supports_effort_switch: true,
      },
      switch_error: {
        kind: "model",
        requested: "claude-opus-5[1m]",
        reason: "sdk_fallback",
        rolled_back_to: "claude-opus-4-8",
      },
    });
    expect(target.textContent).toContain(
      "安全機構により claude-opus-5[1m] から claude-opus-4-8 に退避しました",
    );
    expect(target.textContent).toContain("設定 claude-opus-5[1m] は保持され再起動で復帰します");
    expect(target.textContent).not.toContain("モデル切替に失敗");
    expect(target.querySelector(".switch-notice")?.classList.contains("error")).toBe(false);
    expect(target.textContent).toContain("設定とは別の model で動作中 (設定は保持し、次回の起動で再試行)");
    // issue #444: the fallback hint must sit directly under <dd> outside
    // .cc-switchbox so it doesn't crush .cc-model into single-character wrapping.
    const modelRow = [...target.querySelectorAll(".cc-row")].find(
      (row) => row.querySelector("dt")?.textContent?.trim() === "model",
    );
    expect(modelRow).toBeDefined();
    const switchbox = modelRow?.querySelector(".cc-switchbox");
    expect(switchbox?.querySelector(".axes-hint")).toBeNull();
    const hint = modelRow?.querySelector("dd > .axes-hint");
    expect(hint?.textContent).toContain("設定とは別の model で動作中 (設定は保持し、次回の起動で再試行)");
  });

  it("model_source=config の通常表示には退避注記が出ない (issue #363 negative control)", async () => {
    const { target } = await renderDetail({
      engine: "claude-code",
      model: "claude-opus-5[1m]",
      model_source: "config",
      models: claudeBootstrap,
      session_capabilities: {
        supports_attachments: true,
        supports_user_input_dialog: true,
        supports_model_switch: true,
        supports_effort_switch: true,
      },
    });
    expect(target.textContent).not.toContain("安全機構による退避");
    // issue #649: the negative control must check the current wording and
    // the hint slot itself, or an always-on hint would pass unnoticed.
    expect(target.textContent).not.toContain("設定とは別の model で動作中");
    expect(rowFor(target, "model")?.querySelector("dd > .axes-hint")).toBeNull();
  });

  describe("issue #649: engine-neutral fallback hint and an effort hold hint", () => {
    // The ext shapes below copy what the Grok wrapper's restore hold stamps,
    // pinned in wrapper/grok/test/resume.test.ts ("restore hold"): the
    // running value at top level, the requested pair in ext.effective.
    const grokCatalog: ModelOption[] = [
      { value: "grok-4.7", display_name: "Grok 4.7", effort_levels: ["low", "medium", "high"] },
      { value: "grok-4.6", display_name: "Grok 4.6", effort_levels: ["low", "medium", "high"] },
    ];
    const switchable = {
      supports_attachments: true,
      supports_user_input_dialog: true,
      supports_model_switch: true,
      supports_effort_switch: true,
    };
    const effortHold = {
      engine: "grok",
      model: "grok-4.7",
      model_source: "config",
      effort: "high",
      effort_source: "default",
      effective: { model: "grok-4.7", model_source: "config", effort: "low", effort_source: "launch" },
      models: grokCatalog,
      session_capabilities: switchable,
    };
    const effortValue = (target: Element) =>
      rowFor(target, "effort")?.querySelector(".cc-model")?.textContent?.trim();
    const effortHint = (target: Element) =>
      rowFor(target, "effort")?.querySelector("dd > .axes-hint") ?? null;

    it("shows the neutral model hint for Grok's held model, with no safeguard wording", async () => {
      const { target } = await renderDetail({
        engine: "grok",
        model: "grok-4.7",
        model_source: "fallback",
        effort: "high",
        effort_source: "default",
        effective: { model: "grok-4.6", model_source: "env", effort: "low", effort_source: "launch" },
        models: grokCatalog,
        session_capabilities: switchable,
      });
      const hint = rowFor(target, "model")?.querySelector("dd > .axes-hint");
      expect(hint?.textContent).toBe("設定とは別の model で動作中 (設定は保持し、次回の起動で再試行)");
      expect(target.textContent).not.toContain("安全機構");
      expect(target.textContent).not.toContain("再起動で復帰");
    });

    it("keeps the setting on the effort row and names the running effort in a hint", async () => {
      const { target } = await renderDetail(effortHold);
      expect(effortValue(target)).toBe("low");
      expect(effortHint(target)?.textContent)
        .toBe("実際は high で動作中 (設定は保持し、次回の起動で再試行)");
      // The model is not held here, so the model row has no hint.
      expect(rowFor(target, "model")?.querySelector("dd > .axes-hint")).toBeNull();
    });

    it("renders the effort hint in English", async () => {
      setLocale("en");
      try {
        const { target } = await renderDetail(effortHold);
        expect(effortHint(target)?.textContent)
          .toBe("Actually running high (the setting is kept and retried on the next start)");
      } finally {
        setLocale("ja");
      }
    });

    it("drops the hint once the running effort matches the setting", async () => {
      const props = makeReactiveAgentDetailProps({
        envelope: switchEnvelope(effortHold),
        connection: connection(),
        onClose: vi.fn(),
      });
      const target = document.createElement("div");
      document.body.append(target);
      mounted.push(mount(AgentDetail, { target, props }));
      await tick();
      expect(effortHint(target)).not.toBeNull();
      props.envelope = switchEnvelope({
        ...effortHold,
        effort: "low",
        effort_source: "launch",
      });
      await tick();
      expect(effortHint(target)).toBeNull();
      expect(effortValue(target)).toBe("low");
    });

    it.each([
      ["Claude Code with equal values", {
        engine: "claude-code", model: "claude-fable-5[1m]", model_source: "config",
        effort: "high", effort_source: "config",
        effective: { model: "claude-fable-5[1m]", model_source: "config", effort: "high", effort_source: "config" },
        models: claudeBootstrap, session_capabilities: switchable,
      }, "high"],
      ["Codex with equal values", {
        engine: "codex", model: "gpt-terra", model_source: "config",
        effort: "medium", effort_source: "config",
        effective: { model: "gpt-terra", model_source: "config", effort: "medium", effort_source: "config" },
        models: [terra], session_capabilities: switchable,
      }, "medium"],
      ["an older wrapper with a top-level effort and no effective", {
        ...effortHold, effective: undefined,
      }, "既定"],
      ["Grok with no top-level effort (running effort unknown)", {
        ...effortHold, effort: undefined, effort_source: undefined,
      }, "low"],
      ["a blank top-level effort", { ...effortHold, effort: "   " }, "low"],
      ["a blank effective effort", {
        ...effortHold, effective: { ...effortHold.effective, effort: "\t" },
      }, "\t"],
      ["a non-string top-level effort", { ...effortHold, effort: 3 }, "low"],
      ["an array effective", { ...effortHold, effective: ["low"] }, "既定"],
    ])("shows no effort hint for %s", async (_name, ext, shown) => {
      const { target } = await renderDetail(ext as Record<string, unknown>);
      expect(effortHint(target)).toBeNull();
      expect(target.textContent).not.toContain("で動作中 (設定は保持し、次回の起動で再試行)");
      expect(rowFor(target, "effort")?.querySelector(".cc-model")?.textContent?.trim())
        .toBe(shown.trim() === "" ? "" : shown);
    });

    it("leaves the effort switch as it was during a hold", async () => {
      const conn = connection();
      const { target } = await renderDetail(effortHold, conn);
      const pick = async (level: string) => {
        (target.querySelector('[title="effort を切替"]') as HTMLButtonElement).click();
        await tick();
        const option = [...target.querySelectorAll('[aria-label="effort 候補"] [role="option"]')]
          .find((button) => button.textContent === level) as HTMLButtonElement;
        expect(option).toBeDefined();
        return option;
      };
      // The row value stays the setting, so picking it is still a no-op
      // (the guard compares with effective.effort, as before).
      (await pick("low")).click();
      await tick();
      expect(conn.setEffort).not.toHaveBeenCalled();
      (await pick("medium")).click();
      await tick();
      expect(conn.setEffort).toHaveBeenCalledTimes(1);
      expect(conn.setEffort).toHaveBeenCalledWith("host-a.fuji", "medium");
    });
  });

  it("codex engine には models_error 通知も class も届かない (cross-engine, phase-18-10)", async () => {
    // Same negative surface as 18-9's button-hidden test, but for the toast
    // path — the effect gates naturally because host derive is Claude-only.
    const { target } = await renderDetail({
      engine: "codex",
      model: "gpt-terra",
      models: [terra],
      models_error: true,
      session_capabilities: {
        supports_attachments: false,
        supports_user_input_dialog: true,
        supports_model_switch: true,
        supports_effort_switch: true,
      },
    });
    expect(target.textContent).not.toContain("モデル一覧の取得に繰り返し失敗");
    // Refresh button itself is hidden (18-9 gate); the class question is
    // moot but we still assert absence to catch any accidental leak.
    expect(target.querySelector(".cc-refresh-error")).toBeNull();
  });

  it("LaunchDialog は縮小 BOOTSTRAP (default 1 エントリ) でも spawn まで到達する (ADR-0037 F1, phase-18-11)", async () => {
    // Phase 18-3 shrank the wrapper BOOTSTRAP to just `default`. This test
    // pins that the dashboard's launch flow keeps working with that shape:
    // the model select renders with the single option, effort_levels are
    // taken from the entry, and spawn receives model="default".
    const shrunk: ModelOption[] = [
      {
        value: "default",
        display_name: "Default (recommended)",
        effort_levels: ["low", "medium", "high", "xhigh", "max"],
      },
    ];
    const conn = connection();
    const { target } = await renderLaunch(shrunk, conn, "claude-code");
    const model = selectFor(target, "モデル");
    expect([...model.options].slice(1).map((o) => o.value)).toEqual(["default"]);
    model.value = "default";
    model.dispatchEvent(new Event("change", { bubbles: true }));
    await tick();
    // effort select is present with the FULL_EFFORT levels the entry carries.
    const effort = selectFor(target, "effort");
    expect([...effort.options].slice(1).map((o) => o.value)).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    effort.value = "high";
    effort.dispatchEvent(new Event("change", { bubbles: true }));
    target
      .querySelector("form")!
      .dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true }));
    await tick();
    expect(conn.spawn).toHaveBeenCalledWith(
      expect.objectContaining({
        engine: "claude-code",
        model: "default",
        effort: "high",
      }),
    );
  });

  it("LaunchDialog は codex の空 catalog でも spawn まで到達する (?? [] fallback, ADR-0035 F1, phase-18-11)", async () => {
    // codex returns [] for unknown-auth / no-plan hosts (ADR-0035 F1). The
    // dashboard's ?? [] fallback (engineModels / effortLevels) must let the
    // launch complete with no model / effort selection. The spawn payload
    // OMITS model and effort (conditional-spread in LaunchDialog:168-169),
    // NOT sends empty string — so both fields must be absent, not "".
    const conn = connection();
    const { target } = await renderLaunch([], conn, "codex");
    // Model / effort selects are hidden when the catalog is empty
    // (LaunchDialog:272 / 284 gate on length > 0).
    expect(
      [...target.querySelectorAll("label")].find((n) =>
        n.textContent?.includes("モデル"),
      ),
    ).toBeUndefined();
    expect(
      [...target.querySelectorAll("label")].find(
        (n) => n.textContent?.trim() === "effort",
      ),
    ).toBeUndefined();
    target
      .querySelector("form")!
      .dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true }));
    await tick();
    expect(conn.spawn).toHaveBeenCalledTimes(1);
    const spawnArg = (conn.spawn as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(spawnArg).toMatchObject({ engine: "codex" });
    // Field-omission pin: neither model nor effort must reach the wire,
    // so the wrapper falls through to its own engine default.
    expect(spawnArg).not.toHaveProperty("model");
    expect(spawnArg).not.toHaveProperty("effort");
  });

  it("models_error の toggle (false→true→false→true) で switchNotice が 2 回 fire (rising-edge, phase-18-12 A1)", async () => {
    // Phase 18-10 could pin the initial rising-edge fire but NOT the
    // second fire after a manual retry succeeded and the wrapper's next
    // catalog fetch failed again — mount() with a static props object
    // never re-runs the AgentDetail effect on prop changes. This test
    // closes that gap by driving a $state proxy through a .svelte.ts
    // harness (see reactiveProps.svelte.ts) so the effect DOES observe
    // the transitions within a single component instance. ふじ 18-10
    // 監督で最重要と指定された穴を e2e で塞ぐ (18-12 A1)。
    const buildEnv = (modelsError: boolean): Envelope => ({
      ...switchEnvelope({
        engine: "claude-code",
        model: "default",
        models: claudeBootstrap,
        session_capabilities: {
          supports_attachments: true,
          supports_user_input_dialog: true,
          supports_model_switch: true,
          supports_effort_switch: true,
        },
        models_error: modelsError,
      }),
      // ts varies between the two states so an observer that keys on ts
      // (e.g. a would-be state_change log) sees distinct events. It is
      // NOT what drives $effect re-runs — Svelte's rune reactivity keys
      // on the boolean models_error value itself, which changes here.
      ts: `2026-07-13T00:00:0${modelsError ? "1" : "0"}Z`,
    });
    const target = document.createElement("div");
    document.body.append(target);
    const props = makeReactiveAgentDetailProps({
      envelope: buildEnv(false),
      connection: connection(),
      onClose: vi.fn(),
    });
    const component = mount(AgentDetail, { target, props });
    mounted.push(component);
    await tick();
    // Initial: models_error=false → notice absent.
    expect(target.textContent).not.toContain("モデル一覧の取得に繰り返し失敗");

    // First rising edge: false → true fires the notice.
    props.envelope = buildEnv(true);
    await tick();
    expect(target.textContent).toContain("セッション中のモデル一覧更新に繰り返し失敗");

    // Persistent-surface pin: the .cc-refresh-error class must be present
    // while models_error is true, regardless of whether switchNotice is
    // still on screen (this is the fix ふじ demanded in 18-10).
    const button = target.querySelector(
      '[aria-label="モデル一覧を再取得"]',
    ) as HTMLButtonElement;
    expect(button.classList.contains("cc-refresh-error")).toBe(true);

    // Click the ↻ button — refreshModels() sets switchNotice = null.
    // Without this explicit clear, the assertion after the second rising
    // edge below could not distinguish "notice re-appeared" from "the
    // first fire's text lingered in the DOM". This click is what makes
    // the sawModelsError re-fire genuinely observable — pinning what
    // 18-10 could not (ふじ 18-10 監督で最重要と指定された gap を塞ぐ)。
    button.click();
    await tick();
    expect(target.textContent).not.toContain(
      "モデル一覧の取得に繰り返し失敗",
    );

    // Falling edge (true → false): tracker auto-resets via saw = err at
    // the end of the effect. No new fire on this transition.
    props.envelope = buildEnv(false);
    await tick();
    expect(target.textContent).not.toContain(
      "モデル一覧の取得に繰り返し失敗",
    );

    // Second rising edge: false → true again — the tracker resets on the
    // falling edge, so this transition MUST re-fire the notice. This is
    // the mandate ふじ set in 18-10: retry succeeded then cap again →
    // the operator must see the alert a second time.
    props.envelope = buildEnv(true);
    await tick();
    expect(target.textContent).toContain("セッション中のモデル一覧更新に繰り返し失敗");

    // Prove reactivity of the harness itself: model change through props
    // MUST propagate to the mounted component, otherwise this test would
    // pass trivially even if $effect never re-ran. The class binding
    // reads `modelsError` derived from `envelope.ext.models_error` — if
    // the harness is broken, the class would be stuck at its initial
    // state (false → no cc-refresh-error class), which the assertions
    // above would fail.
    props.envelope = buildEnv(false);
    await tick();
    expect(button.classList.contains("cc-refresh-error")).toBe(false);
  });

  it("refresh reject surfaces via switchNotice in error tone (phase-18-9)", async () => {
    // Refresh has no ext.switch_error path, so the reject must be brought
    // into the same switchNotice line the operator already watches for
    // switch failures.
    const conn = connection({
      refreshModels: vi.fn(async () => {
        throw new Error("session_reset_pending");
      }),
    });
    const { target } = await renderDetail({
      engine: "claude-code",
      model: "default",
      models: claudeBootstrap,
      session_capabilities: {
        supports_attachments: true,
        supports_user_input_dialog: true,
        supports_model_switch: true,
        supports_effort_switch: true,
      },
    }, conn);
    (target.querySelector(
      '[aria-label="モデル一覧を再取得"]',
    ) as HTMLButtonElement).click();
    // The catch runs on the microtask after the awaited rejection settles;
    // one tick is enough to flush it.
    await tick();
    await tick();
    expect(target.textContent).toContain("モデル一覧の再取得に失敗");
    expect(target.textContent).toContain("session_reset_pending");
  });

  it("canonical status はaliasを主表示し、menuはcanonicalも識別してaliasを送る", async () => {
    const conn = connection();
    const { target } = await renderDetail({
      engine: "claude-code",
      model: "claude-sonnet-5",
      models: [
        {
          value: "sonnet",
          display_name: "Sonnet",
          resolved_model: "claude-sonnet-5",
          effort_levels: ["low", "medium", "high"],
        },
      ],
      session_capabilities: {
        supports_attachments: true,
        supports_user_input_dialog: true,
        supports_model_switch: true,
        supports_effort_switch: true,
      },
    }, conn);

    const modelValue = target.querySelector(".cc-model");
    expect(modelValue?.textContent).toContain("sonnet");
    expect(modelValue?.textContent).toContain("claude-sonnet-5");

    (target.querySelector('[title="モデルを切替"]') as HTMLButtonElement).click();
    await tick();
    const option = target.querySelector(
      '[aria-label="モデル候補"] [role="option"]',
    ) as HTMLButtonElement;
    expect(option.textContent).toContain("Sonnet (sonnet → claude-sonnet-5)");
    expect(option.getAttribute("aria-selected")).toBe("true");
    option.click();
    await tick();
    expect(conn.setModel).not.toHaveBeenCalled();

    // A different active alias still sends its selectable value, never the
    // resolved_model display metadata.
    const { target: alternate } = await renderDetail({
      engine: "claude-code",
      model: "default",
      models: [
        {
          value: "default",
          display_name: "Default",
          resolved_model: "claude-default-5",
        },
        {
          value: "sonnet",
          display_name: "Sonnet",
          resolved_model: "claude-sonnet-5",
        },
      ],
      session_capabilities: {
        supports_attachments: true,
        supports_user_input_dialog: true,
        supports_model_switch: true,
        supports_effort_switch: false,
      },
    }, conn);
    (alternate.querySelector('[title="モデルを切替"]') as HTMLButtonElement).click();
    await tick();
    (alternate.querySelectorAll('[aria-label="モデル候補"] [role="option"]')[1] as HTMLButtonElement).click();
    await tick();
    expect(conn.setModel).toHaveBeenCalledWith("host-a.fuji", "sonnet");
    // Metadataがある行はoptimistic pending中もfriendly nameではなくaliasを
    // 主表示し、canonical IDを副表示する。
    expect(alternate.textContent).toContain("pending: sonnet");
    expect(alternate.textContent).toContain("claude-sonnet-5");
  });

  it("canonical multi-match はaliasを捏造せずmenuの全候補を未選択にする", async () => {
    const { target } = await renderDetail({
      engine: "claude-code",
      model: "claude-shared-5",
      models: [
        {
          value: "default",
          display_name: "Default",
          resolved_model: "claude-shared-5",
        },
        {
          value: "opus[1m]",
          display_name: "Opus 1M",
          resolved_model: "claude-shared-5",
        },
      ],
      session_capabilities: {
        supports_attachments: true,
        supports_user_input_dialog: true,
        supports_model_switch: true,
        supports_effort_switch: false,
      },
    });

    const modelValue = target.querySelector(".cc-model");
    expect(modelValue?.textContent?.trim()).toBe("claude-shared-5");
    (target.querySelector('[title="モデルを切替"]') as HTMLButtonElement).click();
    await tick();
    const options = [
      ...target.querySelectorAll('[aria-label="モデル候補"] [role="option"]'),
    ];
    expect(options).toHaveLength(2);
    expect(options.every((option) => option.getAttribute("aria-selected") === "false")).toBe(true);
  });
});

describe("effort choices follow engine catalog rules", () => {
  it("exact match: active model の effort_levels をそのまま返す (通常経路)", async () => {
    const { target } = await renderDetail({
      engine: "codex",
      model: "gpt-terra",
      models: [terra, sol],
      session_capabilities: {
        supports_attachments: false,
        supports_user_input_dialog: true,
        supports_model_switch: true,
        supports_effort_switch: true,
      },
    });
    const effortBtn = target.querySelector(
      '[title="effort を切替"]',
    ) as HTMLButtonElement | null;
    expect(effortBtn).not.toBeNull();
    effortBtn!.click();
    await tick();
    // terra は low/medium/high。sol の xhigh は現在の model の catalog に無いので提示しない。
    const options = [...target.querySelectorAll('[role="option"]')].map(
      (n) => n.textContent?.trim(),
    );
    expect(options).toEqual(["low", "medium", "high"]);
  });

  it("Tier 1 はcanonical model keyをalias rowのresolved_modelで解決する", async () => {
    const { target } = await renderDetail({
      engine: "claude-code",
      model: "claude-sonnet-5",
      models: [
        {
          value: "default",
          display_name: "Default",
          effort_levels: ["low"],
          resolved_model: "claude-default-5",
        },
        {
          value: "sonnet",
          display_name: "Sonnet",
          effort_levels: ["medium", "high", "xhigh"],
          resolved_model: "claude-sonnet-5",
        },
      ],
      session_capabilities: {
        supports_attachments: true,
        supports_user_input_dialog: true,
        supports_model_switch: true,
        supports_effort_switch: true,
      },
    });
    const effortBtn = target.querySelector(
      '[title="effort を切替"]',
    ) as HTMLButtonElement | null;
    expect(effortBtn).not.toBeNull();
    effortBtn!.click();
    await tick();
    const options = [...target.querySelectorAll('[role="option"]')].map(
      (n) => n.textContent?.trim(),
    );
    // No value-exact row exists, so the canonical match selects Sonnet; the
    // default row is not used for the active model.
    expect(options).toEqual(["medium", "high", "xhigh"]);
  });

  it("canonical multi-match の同一effort domainは維持する", async () => {
    const { target } = await renderDetail({
      engine: "claude-code",
      model: "claude-shared-5",
      models: [
        {
          value: "default",
          display_name: "Default",
          effort_levels: ["low", "high"],
          resolved_model: "claude-shared-5",
        },
        {
          value: "opus[1m]",
          display_name: "Opus 1M",
          effort_levels: ["low", "high"],
          resolved_model: "claude-shared-5",
        },
      ],
      session_capabilities: {
        supports_attachments: true,
        supports_user_input_dialog: true,
        supports_model_switch: true,
        supports_effort_switch: true,
      },
    });
    const effortBtn = target.querySelector(
      '[title="effort を切替"]',
    ) as HTMLButtonElement | null;
    expect(effortBtn).not.toBeNull();
    effortBtn!.click();
    await tick();
    const options = [...target.querySelectorAll('[role="option"]')].map(
      (n) => n.textContent?.trim(),
    );
    expect(options).toEqual(["low", "high"]);
  });

  it("canonical multi-match はeffort intersectionだけを提示し、欠落はfail closed", async () => {
    const { target } = await renderDetail({
      engine: "claude-code",
      model: "claude-shared-5",
      models: [
        {
          value: "default",
          display_name: "Default",
          effort_levels: ["low", "high"],
          resolved_model: "claude-shared-5",
        },
        {
          value: "opus[1m]",
          display_name: "Opus 1M",
          effort_levels: ["medium", "high"],
          resolved_model: "claude-shared-5",
        },
      ],
      session_capabilities: {
        supports_attachments: true,
        supports_user_input_dialog: true,
        supports_model_switch: true,
        supports_effort_switch: true,
      },
    });
    (target.querySelector('[title="effort を切替"]') as HTMLButtonElement).click();
    await tick();
    expect([...target.querySelectorAll('[role="option"]')].map((n) => n.textContent?.trim())).toEqual([
      "high",
    ]);

    const { target: missing } = await renderDetail({
      engine: "claude-code",
      model: "claude-shared-5",
      models: [
        {
          value: "default",
          display_name: "Default",
          effort_levels: ["high"],
          resolved_model: "claude-shared-5",
        },
        {
          value: "opus[1m]",
          display_name: "Opus 1M",
          resolved_model: "claude-shared-5",
        },
      ],
      session_capabilities: {
        supports_attachments: true,
        supports_user_input_dialog: true,
        supports_model_switch: true,
        // Host must advertise false for this shape. Keep this true here to
        // prove the dashboard's derived effort domain also fails closed.
        supports_effort_switch: true,
      },
    });
    expect(missing.querySelector('[title="effort を切替"]')).toBeNull();
  });

  it("singleton default floor does not enable effort choices for the default model", async () => {
    const { target } = await renderDetail({
      engine: "claude-code",
      model: "default",
      models: [claudeBootstrap[0]!],
      session_capabilities: {
        supports_attachments: true,
        supports_user_input_dialog: true,
        supports_model_switch: true,
        supports_effort_switch: true,
      },
    });
    expect(target.querySelector('[title="effort を切替"]')).toBeNull();
    expect(target.textContent).toContain("カタログを更新 (↻) するか、初回 turn の後に effort を切り替えてください");
    expect(target.querySelector('[aria-label="モデル一覧を再取得"]')).not.toBeNull();
  });

  it("rich catalog miss does not fall back to the default row", async () => {
    const { target } = await renderDetail({
      engine: "claude-code",
      model: "opus",
      models: [
        { value: "default", display_name: "Default", effort_levels: ["low", "high"] },
        { value: "sonnet", display_name: "Sonnet", effort_levels: ["low", "medium"] },
      ],
      session_capabilities: {
        supports_attachments: true,
        supports_user_input_dialog: true,
        supports_model_switch: true,
        supports_effort_switch: true,
      },
    });
    expect(target.querySelector('[title="effort を切替"]')).toBeNull();
    expect(target.textContent).toContain("カタログを更新 (↻) するか、初回 turn の後に effort を切り替えてください");
  });

  // 藤指示 (b): default 無し + levels 欠落 entry ありなら tier 3 intersection
  // が fail-closed で button 非表示。
  it("(b) default 無し + levels 欠落 entry は intersection fail-closed (button 非表示)", async () => {
    const { target } = await renderDetail({
      engine: "codex",
      models: [
        {
          value: "m1",
          display_name: "M1",
          effort_levels: ["low", "medium", "high"],
        },
        { value: "m2", display_name: "M2" }, // effort_levels 欠落、default 名なし
      ],
      session_capabilities: {
        supports_attachments: false,
        supports_user_input_dialog: true,
        supports_model_switch: true,
        supports_effort_switch: true,
      },
    });
    // exact miss + default 名無し → tier 3 → 欠落あり → [] fail-closed → 非表示
    expect(target.querySelector('[title="effort を切替"]')).toBeNull();
  });

  // 藤指示 (c): exact match で該当 model の levels が欠落していても
  // tier 2/3 に fallback しない (仕様の一貫性、fail-fast)。
  it("(c) exact match で該当 model の effort_levels 欠落は [] を返し fallback しない", async () => {
    const { target } = await renderDetail({
      engine: "claude-code",
      model: "haiku", // exact hit だが Haiku は levels 欠落
      models: claudeBootstrap,
      session_capabilities: {
        supports_attachments: true,
        supports_user_input_dialog: true,
        supports_model_switch: true,
        supports_effort_switch: true,
      },
    });
    // Haiku exact match → [] → button 非表示 (default entry には fallback
    // しない、藤修正版方針 tier 1 の欠落=空契約)
    expect(target.querySelector('[title="effort を切替"]')).toBeNull();
  });

  // 藤指示 (d): Codex 既存 intersection matrix を dashboard 側でも維持
  // (Codex catalog は default entry を持たないので tier 3 に進む)。
  it("(d) Codex model 未報告 (default entry 無 catalog) → tier 3 intersection", async () => {
    const { target } = await renderDetail({
      engine: "codex",
      // model 未指定、catalog に "default" alias entry 無し
      models: [terra, sol], // terra: low/medium/high, sol: high/xhigh
      session_capabilities: {
        supports_attachments: false,
        supports_user_input_dialog: true,
        supports_model_switch: true,
        supports_effort_switch: true,
      },
    });
    const effortBtn = target.querySelector(
      '[title="effort を切替"]',
    ) as HTMLButtonElement | null;
    expect(effortBtn).not.toBeNull();
    effortBtn!.click();
    await tick();
    const options = [...target.querySelectorAll('[role="option"]')].map(
      (n) => n.textContent?.trim(),
    );
    // intersection = ["high"]。terra 固有の low/medium と sol 固有の xhigh
    // は intersection から除外 (union 提示禁止)。
    expect(options).toEqual(["high"]);
  });

  // 藤 G1 追加: concrete key があるが exact miss + real default 無し
  // → button 非表示 (intersection にフォールバックしない)。models 全 entry
  // に levels 有でも future/stale concrete model が catalog 候補のいずれか
  // である保証がなく、intersection を「必ず valid」と主張できない。
  it("(藤 G1) concrete key + exact miss + real default 無し + 全 entry levels 有でも button 非表示", async () => {
    const { target } = await renderDetail({
      engine: "codex",
      model: "gpt-future-2027", // catalog に無い concrete id
      // real default 無し、全 entry に levels 有 (intersection は非空だが
      // concrete miss 経路では fallback しないので button 非表示)
      models: [terra, sol],
      session_capabilities: {
        supports_attachments: false,
        supports_user_input_dialog: true,
        supports_model_switch: true,
        supports_effort_switch: true,
      },
    });
    // Tier 4 fail-closed → effortLevels=[] → button 非表示
    expect(target.querySelector('[title="effort を切替"]')).toBeNull();
    expect(target.textContent).not.toContain("カタログを更新 (↻)");
  });

  it("exact match の model は default/intersection より優先 (union 固有 xhigh 単独 model でも維持)", async () => {
    const { target } = await renderDetail({
      engine: "codex",
      model: "gpt-sol",
      models: [terra, sol],
      session_capabilities: {
        supports_attachments: false,
        supports_user_input_dialog: true,
        supports_model_switch: true,
        supports_effort_switch: true,
      },
    });
    const effortBtn = target.querySelector(
      '[title="effort を切替"]',
    ) as HTMLButtonElement | null;
    effortBtn!.click();
    await tick();
    const options = [...target.querySelectorAll('[role="option"]')].map(
      (n) => n.textContent?.trim(),
    );
    // sol の effort_levels = ["high", "xhigh"] を tier 1 でそのまま提示
    // (intersection ["high"] にも default fallback にも落ちない)。
    expect(options).toEqual(["high", "xhigh"]);
  });
});

// issue 1853: the model menu's filter field and the Grok launch label (B1 to B13).
it("drops a refused permission mode once, and keeps other picks (#2076)", async () => {
  vi.spyOn(window, "confirm").mockReturnValue(true);
  const base = { engine: "claude-code", model: "default", effort: "high", permission_mode: "default",
    models: claudeBootstrap, session_capabilities: { supports_attachments: true,
      supports_user_input_dialog: true, supports_permission_mode_switch: true } };
  const target = document.createElement("div");
  document.body.append(target);
  const props = makeReactiveAgentDetailProps({ envelope: switchEnvelope(base), onClose: vi.fn(),
    connection: connection({ setPermissionMode: vi.fn(async () => undefined) }) });
  mounted.push(mount(AgentDetail, { target, props }));
  await tick();
  const button = () => target.querySelector<HTMLButtonElement>(".cc-perm-switch")!;
  const label = () => button().firstChild!.textContent!.trim();
  const notice = () => target.querySelector(".switch-notice dd")?.textContent ?? null;
  const pick = async (mode: string) => {
    button().click();
    await tick();
    [...target.querySelectorAll<HTMLButtonElement>('.mode-menu [role="option"]')]
      .find(option => option.textContent?.trim().startsWith(mode))!.click();
    await tick();
  };
  const refuse = async (requested: string, error = {}, ext = {}) => {
    props.envelope = switchEnvelope({ ...base, ...ext,
      switch_error: { kind: "permission_mode", requested, reason: "control_rejected", ...error } });
    await tick();
  };
  // The refusal stays the latest envelope of an idle agent: a second pick
  // of the same mode must survive it, and the old notice must go.
  for (let round = 0; round < 2; round++) {
    await pick("bypassPermissions");
    expect([label(), notice()]).toEqual(["bypassPermissions", null]);
    await refuse("bypassPermissions", { rolled_back_to: "default" });
    expect(label()).toBe("default");
    expect(notice()).toMatch(/今は default.*選び直さなければ、次の起動では bypassPermissions/);
  }
  await pick("plan");
  await refuse("auto", {}, { pending_model: "claude-fable-5[1m]" });
  expect(label()).toBe("plan");
  expect(rowFor(target, "model")?.textContent).toContain("Fable");
  expect(notice()).toContain("auto");
  expect(notice()).not.toContain("high");
  // Once another mode is in place, that refusal is out of date. A failed
  // model switch is not about the mode and stays.
  const report = async (permission_mode: string, ext = {}) => {
    props.envelope = switchEnvelope({ ...base, permission_mode, ...ext });
    await tick();
  };
  await report("plan");
  expect(notice()).toBeNull();
  await report("plan", { switch_error: { kind: "model", requested: "x", reason: "control_rejected" } });
  await report("default");
  expect(notice()).toContain("モデル");
});

describe("issue 1853: model menu filter", () => {
  const menuModels = (count: number): ModelOption[] => [
    { value: "default", display_name: "Auto" },
    { value: "grok-x", display_name: "Grok X" },
    ...Array.from({ length: count - 2 }, (_, i) => ({
      value: `grok-m${i}`,
      display_name: `Model ${i}`,
    })),
  ];

  function menuEnvelope(models: ModelOption[], model = "grok-x"): Envelope {
    return switchEnvelope({
      engine: "grok",
      model,
      models,
      session_capabilities: {
        supports_attachments: true,
        supports_user_input_dialog: true,
        supports_model_switch: true,
      },
    });
  }

  function mountMenu(models: ModelOption[], conn = connection(), model = "grok-x") {
    const target = document.createElement("div");
    document.body.append(target);
    const props = makeReactiveAgentDetailProps({
      envelope: menuEnvelope(models, model),
      connection: conn,
      onClose: vi.fn(),
    });
    mounted.push(mount(AgentDetail, { target, props }));
    return { target, props, conn };
  }

  const toggleButton = (target: Element) =>
    target.querySelector<HTMLButtonElement>('[title="モデルを切替"]')!;
  const filterInput = (target: Element) =>
    target.querySelector<HTMLInputElement>('input[type="search"]');
  const optionTexts = (target: Element) =>
    [...target.querySelectorAll<HTMLButtonElement>('[role="option"]')].map(
      (n) => n.textContent?.trim(),
    );

  async function openMenu(target: Element) {
    toggleButton(target).click();
    await tick();
  }

  async function typeQuery(input: HTMLInputElement, query: string) {
    input.value = query;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await tick();
  }

  it("B1: the field is shown only above ten entries, live; LaunchDialog has none", async () => {
    const { target, props } = mountMenu(menuModels(10));
    await openMenu(target);
    expect(filterInput(target)).toBeNull();
    props.envelope = menuEnvelope(menuModels(11));
    await tick();
    expect(filterInput(target)).not.toBeNull();
    await typeQuery(filterInput(target)!, "xyz");
    expect(optionTexts(target)).toEqual([]);
    props.envelope = menuEnvelope(menuModels(10));
    await tick();
    expect(filterInput(target)).toBeNull();
    expect(optionTexts(target)).toHaveLength(10);
    props.envelope = menuEnvelope(menuModels(11));
    await tick();
    expect(filterInput(target)!.value).toBe("xyz");
    expect(optionTexts(target)).toEqual([]);
    const launch = await renderLaunch(menuModels(11), connection(), "codex");
    expect(launch.target.querySelector('input[type="search"]')).toBeNull();
  });

  it("B4: a query with no match shows the status line and no option", async () => {
    const { target } = mountMenu(menuModels(11));
    await openMenu(target);
    await typeQuery(filterInput(target)!, "zzz");
    expect(target.querySelector('[role="status"]')?.textContent?.trim()).toBe(
      "一致するモデルがありません",
    );
    expect(optionTexts(target)).toEqual([]);
    expect(filterInput(target)).not.toBeNull();
  });

  it("B5: the default row reads (default) only without resolved_model", async () => {
    const { target } = mountMenu([
      { value: "default", display_name: "Auto" },
      { value: "grok-big", display_name: "Big", resolved_model: "grok-big-2" },
      { value: "grok-plain", display_name: "Plain" },
    ]);
    await openMenu(target);
    expect(optionTexts(target)).toEqual([
      "Auto (default)",
      "Big (grok-big → grok-big-2)",
      "Plain",
    ]);
    const resolved = mountMenu([
      { value: "default", display_name: "Auto", resolved_model: "grok-auto" },
    ]);
    await openMenu(resolved.target);
    expect(optionTexts(resolved.target)).toEqual(["Auto (default → grok-auto)"]);
    // A row whose display name is the id (ignoring case) gets no suffix.
    const named = mountMenu([{ value: "default", display_name: "Default" }]);
    await openMenu(named.target);
    expect(optionTexts(named.target)).toEqual(["Default"]);
  });

  it("B6: opening focuses the field; a click in it keeps the menu; a click outside closes it", async () => {
    const { target } = mountMenu(menuModels(11));
    await openMenu(target);
    expect(document.activeElement).toBe(filterInput(target));
    filterInput(target)!.click();
    await tick();
    expect(filterInput(target)).not.toBeNull();
    document.body.click();
    await tick();
    expect(filterInput(target)).toBeNull();
    // Every opening focuses the field, not only the first one.
    await openMenu(target);
    expect(document.activeElement).toBe(filterInput(target));
  });

  it("B7: the query is cleared when the menu reopens", async () => {
    const { target } = mountMenu(menuModels(11));
    await openMenu(target);
    await typeQuery(filterInput(target)!, "xyz");
    await openMenu(target); // closes
    await openMenu(target); // reopens
    expect(filterInput(target)!.value).toBe("");
    expect(optionTexts(target)).toHaveLength(11);
  });

  it("B8: the Grok default option reads Account default in each UI language", async () => {
    const grok = await renderLaunch(
      [
        { value: "default", display_name: "Account default" },
        { value: "grok-x", display_name: "Grok X" },
      ],
      connection(),
      "grok",
    );
    const claude = await renderLaunch(
      [{ value: "default", display_name: "Default (recommended)" }],
      connection(),
      "claude-code",
    );
    const texts = (target: Element, label: string) =>
      [...selectFor(target, label).options].map((o) => o.textContent?.trim());
    expect(texts(grok.target, "モデル")).toEqual(["既定", "アカウント既定", "Grok X"]);
    expect(texts(claude.target, "モデル")).toEqual(["既定", "Default (recommended)"]);
    setLocale("en");
    await tick();
    expect(texts(grok.target, "Model")).toEqual(["Default", "Account default", "Grok X"]);
    expect(texts(claude.target, "Model")).toEqual(["Default", "Default (recommended)"]);
  });

  it("B9: a filtered row keeps aria-selected and sends its value", async () => {
    const conn = connection();
    const { target } = mountMenu(menuModels(11), conn, "grok-x");
    await openMenu(target);
    await typeQuery(filterInput(target)!, "x");
    expect(optionTexts(target)).toEqual(["Grok X"]);
    expect(target.querySelector('[role="option"]')!.getAttribute("aria-selected")).toBe("true");
    await typeQuery(filterInput(target)!, "auto");
    expect(optionTexts(target)).toEqual(["Auto (default)"]);
    (target.querySelector('[role="option"]') as HTMLButtonElement).click();
    await tick();
    expect(conn.setModel).toHaveBeenLastCalledWith("host-a.fuji", "default");
  });

  it("B10: launch sends the same model values for Grok's default and no-request rows", async () => {
    const options = [
      { value: "default", display_name: "Account default" },
      { value: "grok-x", display_name: "Grok X" },
    ];
    const first = connection();
    const picked = await renderLaunch(options, first, "grok");
    const model = selectFor(picked.target, "モデル");
    model.value = "default";
    model.dispatchEvent(new Event("change", { bubbles: true }));
    await tick();
    picked.target.querySelector("form")!.requestSubmit();
    await tick();
    expect(first.spawn).toHaveBeenLastCalledWith(
      expect.objectContaining({ engine: "grok", model: "default" }),
    );
    const none = connection();
    const blank = await renderLaunch(options, none, "grok");
    blank.target.querySelector("form")!.requestSubmit();
    await tick();
    const [payload] = vi.mocked(none.spawn).mock.calls[0]!;
    expect(payload).not.toHaveProperty("model");
  });

  it("B11: a list that grows to eleven while the menu is open does not take focus", async () => {
    const { target, props } = mountMenu(menuModels(10));
    const toggle = toggleButton(target);
    await openMenu(target);
    expect(filterInput(target)).toBeNull();
    // Focus is on the body when the list grows. Svelte's autofocus takes focus
    // only from the body, so an autofocus attribute would move it here.
    toggle.blur();
    expect(document.activeElement).toBe(document.body);
    props.envelope = menuEnvelope(menuModels(11));
    await tick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(filterInput(target)).not.toBeNull();
    expect(document.activeElement).toBe(document.body);
  });

  it("B13: Escape clears the query first, then closes the menu, and never closes the detail", async () => {
    const { target, props } = mountMenu(menuModels(11));
    const onClose = props.onClose;
    await openMenu(target);
    const input = filterInput(target)!;
    await typeQuery(input, "xyz");
    const first = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    input.dispatchEvent(first);
    await tick();
    // The window listener of the sheet ignores an Escape that was already prevented.
    expect(first.defaultPrevented).toBe(true);
    expect(filterInput(target)!.value).toBe("");
    expect(filterInput(target)).not.toBeNull();
    const second = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    filterInput(target)!.dispatchEvent(second);
    await tick();
    expect(second.defaultPrevented).toBe(true);
    expect(filterInput(target)).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    // During IME composition, Escape keeps the query and the menu, and the sheet never sees it.
    await openMenu(target);
    await typeQuery(filterInput(target)!, "xyz");
    const seen = vi.fn();
    window.addEventListener("keydown", seen);
    const composing = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, isComposing: true });
    filterInput(target)!.dispatchEvent(composing);
    await tick();
    window.removeEventListener("keydown", seen);
    expect(seen).not.toHaveBeenCalled();
    expect(filterInput(target)!.value).toBe("xyz");
    expect(onClose).not.toHaveBeenCalled();
  });
});
