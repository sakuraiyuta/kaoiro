import "./isolation.setup";
// @vitest-environment jsdom
// Issue #1657: the server-listed rows of the Action needed list, through the
// default App -> ActionMarkerDrawer / AgentDetail wiring.
import { mount, tick, unmount } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import cases from "../../protocol/fixtures/action-needed-requests.json" with { type: "json" };
import recoveryCases from "../../protocol/fixtures/permission-recovery.json" with { type: "json" };
import type { ActionRequest, ActionRequestKind } from "../src/lib/actionMarkers";
import type { Envelope, KaoiroHandlers } from "../src/lib/protocol";
import type { OperatorQuestion } from "../src/lib/protocol";

const captured = vi.hoisted(() => ({
  handlers: null as KaoiroHandlers | null,
  user: "one",
  refresh: null as null | ((signal: AbortSignal) => Promise<unknown>),
  setPermission: vi.fn(async (_id: string, _patch: object) => null),
  sendInstruction: vi.fn(),
  answer: vi.fn(),
  sendSessionReset: vi.fn(async () => {}),
}));

vi.mock("../src/lib/protocol", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/protocol")>();
  return {
    ...actual,
    connectKaoiro: (_url: string, handlers: KaoiroHandlers,
      options: { refreshTicket: typeof captured.refresh }) => {
      captured.handlers = handlers;
      captured.refresh = options.refreshTicket;
      return {
        disconnect: () => {}, reconnect: () => {}, notifyOnline: () => {},
        clearActionMarker: async () => {}, getRestoreCwd: async () => null,
        setPermission: captured.setPermission,
        sendInstruction: captured.sendInstruction,
        answerOperatorQuestion: captured.answer,
        sendSessionReset: captured.sendSessionReset,
      };
    },
    fetchPersonaManifest: async () => ({ kind: "unavailable" }),
    fetchAuthMethods: async () => ({ token: true, oauth: [] }),
  };
});

const App = (await import("../src/App.svelte")).default;
let component: object | null = null;

const CAPABILITIES = {
  supports_attachments: true, supports_user_input_dialog: true,
  supports_model_switch: true, supports_session_reset: true,
  session_reset_modes: ["new", "clear"],
};
const PERMISSION = { pending_permission: { request_id: "p-1", tool_name: "Bash" } };
const QUESTION = {
  pending_question: {
    request_id: "q-1",
    questions: [{
      question: "Which?", header: "Pick", multiSelect: false,
      options: [{ label: "A", description: "a" }, { label: "B", description: "b" }],
    }],
  },
};
const marker = (letter: string) => ({
  id: letter.repeat(22), reason: `reason ${letter}`, updated_at: "2026-12-16T00:00:00Z",
});

function peer(
  id: string, ext: Record<string, unknown> = {}, state = "thinking", type = "state_change",
): Envelope {
  return {
    version: "0", agent_id: id, display_name: id.toUpperCase(),
    persona: { id, name: id.toUpperCase(), sprite_set: id },
    ts: "2026-12-16T00:00:00Z", type, state, payload: {}, ext,
  } as unknown as Envelope;
}

type Requests = Record<string, (ActionRequestKind | ActionRequest)[]>;
const rowsOf = (...rows: Requests[string]): ActionRequest[] =>
  rows.map((row) => typeof row === "string" ? { kind: row } : row);

function join(
  h: KaoiroHandlers, peers: Envelope[], requests: Requests,
  markers: Record<string, ReturnType<typeof marker>[]> = {},
): void {
  h.onActionMarkerUnavailable?.();
  h.onActionMarkerJoin?.(true, true);
  h.onHosts?.([]);
  h.onSnapshot(Object.fromEntries(peers.map((p) => [p.agent_id, p])));
  h.onActionMarkerSnapshot?.(
    new Map(Object.entries(markers)),
    new Map(Object.entries(requests).map(([id, rows]) => [id, rowsOf(...rows)])),
  );
}

async function mountApp(): Promise<KaoiroHandlers> {
  component = mount(App, { target: document.body });
  await vi.waitFor(() => expect(captured.handlers).not.toBeNull());
  return captured.handlers!;
}

const toggle = () => document.querySelector<HTMLButtonElement>(".marker-toggle")!;
const items = () => [...document.querySelectorAll(".marker-drawer li")];
const texts = () => items().map((li) => li.textContent!.replace(/\s+/g, " ").trim());
const docks = () => [
  ...(document.querySelector(".permission-dock") ? ["permission"] : []),
  ...(document.querySelector(".question-dock") ? ["question"] : []),
];

async function select(id: string, label: string): Promise<void> {
  toggle().click();
  await tick();
  const row = items().find((li) =>
    li.textContent!.includes(id.toUpperCase()) && li.textContent!.includes(label))!;
  row.querySelector("button")!.click();
  await tick();
  expect(document.querySelector(".marker-drawer")).toBeNull();
}

beforeEach(() => {
  captured.handlers = null;
  captured.user = "one";
  vi.clearAllMocks();
  // jsdom does not implement showModal/close.
  HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
    this.removeAttribute("open");
  };
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => ({
    ok: true, status: 200,
    json: async () => String(input).includes("/session/ticket")
      ? { ticket: "t", user: captured.user } : {},
  })));
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn(() => ({
      matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    })),
  });
});

afterEach(async () => {
  if (component) await unmount(component);
  component = null;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("operator questions", () => {
  const q: OperatorQuestion = {
    id: "older", agent_id: "a", asked_at: "2026-01-01T00:00:00Z",
    revision: 1, room_name: null, state: "open", delivery: null,
    answer: null, withdraw_reason: null,
    content: { decision: "First?", background: "b", recommendation: "r",
      meanwhile: "m", waiting: true, options: [
        { label: "A", description: "first" }, { label: "B", description: "second" },
      ] },
  };
  const later = { ...q, id: "later", asked_at: "2026-01-02T00:00:00Z",
    content: { ...q.content, decision: "Second?" } };
  const kept = { ...q, state: "answered", delivery: "kept", final_at: null,
    answer: { option: null, comment: "**saved**" } } as const;
  const get = (s: string) => document.querySelector<HTMLButtonElement>(s)!;
  const area = () => document.querySelector("textarea#older")!;
  const send = () => get(".operator-question .answer");
  const body = () => get(".marker-drawer").textContent!;
  async function start() {
    const h = await mountApp();
    join(h, [peer("a")], { a: ["permission"] });
    h.onQuestionSnapshot?.([later, q]); await tick();
    expect(toggle().textContent).toContain("3件");
    toggle().click(); await tick();
    expect(body()).toMatch(/First\?.*Second\?/s);
    get(".operator-question .summary").click(); await tick();
    expect(send().disabled).toBe(true);
    Object.assign(area(), { value: "local" });
    area().dispatchEvent(new Event("input", { bubbles: true })); await tick();
    return h;
  }

  const second = () => document.querySelectorAll<HTMLInputElement>("input[name=older]")[1];
  async function reconnect(h: KaoiroHandlers) {
    h.onJoinEnded?.(); h.onJoinEnded?.(); h.onJoined?.(); h.onQuestionJoin?.(true);
    join(h, [peer("a")], {}); await tick();
    expect(toggle().textContent).toContain("0件");
    h.onQuestionSnapshot?.([q]); await tick();
    toggle().click(); await tick();
  }

  it("keeps drafts by ID across reconnect and sends the second option as 2", async () => {
    const h = await start();
    second().click(); await tick();
    h.onJoinEnded?.();
    await captured.refresh!(new AbortController().signal);
    await reconnect(h);
    expect(area()).toHaveProperty("value", "local");
    expect(second().checked).toBe(true);
    captured.answer.mockResolvedValueOnce({ reason: "questions_unavailable" });
    const status = send().nextElementSibling!;
    expect(status.getAttribute("role")).toBe("status");
    send().click(); await vi.waitFor(() => expect(status.textContent).toContain("利用できない"));
    expect(captured.answer).toHaveBeenCalledWith(q, 2, "local");
    expect(send().nextElementSibling).toBe(status);
    expect(send().disabled).toBe(false);
    h.onQuestionSnapshot?.(null); await tick();
    expect(body()).not.toContain("First?");
    h.onQuestionSnapshot?.([q]); await tick();
    expect(area()).toHaveProperty("value", "local");
    expect(second().checked).toBe(true);
  });

  it.each(["logout", "downgrade", "missing ID", "new user"])("drops drafts on %s", async cause => {
    let h = await start();
    second().click(); await tick();
    h.onJoinEnded?.();
    if (cause === "logout") {
      vi.stubGlobal("confirm", () => true);
      get("header button.logout").click();
      await vi.waitFor(() => expect(get("form.login-card input")).not.toBeNull());
      captured.user = "two";
      const input = get("form.login-card input");
      input.value = "test";
      input.dispatchEvent(new Event("input", { bubbles: true })); await tick();
      get("form.login-card button[type=submit]").click();
      await vi.waitFor(() => expect(captured.handlers).not.toBe(h));
      h = captured.handlers!;
    } else if (cause === "new user") {
      captured.user = "two";
      await captured.refresh!(new AbortController().signal);
    } else if (cause === "downgrade") {
      h.onJoined?.(); h.onQuestionJoin?.(false);
    } else {
      h.onQuestionSnapshot?.([later]);
    }
    await reconnect(h);
    expect(area()).toBeNull();
    get(".operator-question .summary").click(); await tick();
    expect(area()).toHaveProperty("value", "");
    expect(second().checked).toBe(false);
  });

  it("keeps a pending send disabled across an owner snapshot", async () => {
    const h = await start();
    let finish!: (reply: object) => void;
    captured.answer.mockReturnValueOnce(new Promise(r => { finish = r; }));
    send().click(); h.onQuestionSnapshot?.([{ ...q }]); await tick();
    expect(send().disabled).toBe(true);
    h.onQuestionSnapshot?.(null); await tick();
    expect(send()).toBeNull();
    h.onQuestionSnapshot?.([q]); await tick();
    expect(send().disabled).toBe(true);
    send().click(); expect(captured.answer).toHaveBeenCalledOnce();
    finish({ reason: "invalid_answer" });
    await vi.waitFor(() => expect(send().disabled).toBe(false));
  });

  it("keeps history in place on receipt and omits an already saved comment", async () => {
    const h = await start();
    const first = { ...kept, delivery: "handed_over" as const,
      answer: { option: null, comment: "local" } };
    h.onQuestionSnapshot?.([first, { ...first, id: "later", content: later.content }]);
    h.onQuestionChange?.({ ...first, delivery: "accepted" }, []); await tick();
    expect(body()).toMatch(/Second\?.*First\?/s);
    expect(get("textarea[readonly]")).toBeNull();
  });

  it.each(["reconnect", "removal", "omission"])("forgets a pending send on %s", async cause => {
    const h = await start();
    let finish!: (reply: object) => void;
    captured.answer.mockReturnValueOnce(new Promise(r => { finish = r; }));
    send().click();
    if (cause === "reconnect") await reconnect(h);
    else {
      if (cause === "removal") h.onQuestionChange?.(later, [q.id]);
      else h.onQuestionSnapshot?.([later]);
      h.onQuestionSnapshot?.([q]); await tick();
      get(".operator-question .summary").click(); await tick();
      second().click(); await tick();
    }
    expect(send().disabled).toBe(false);
    let retry!: (reply: object) => void;
    captured.answer.mockReturnValueOnce(new Promise(r => { retry = r; }));
    send().click(); await tick();
    finish({ question: kept }); await tick(); await tick();
    expect(send().disabled).toBe(true);
    retry({ reason: "invalid_answer" });
    await vi.waitFor(() => expect(send().disabled).toBe(false));
  });

  it("keeps questions out of the viewer's header", async () => {
    const h = await mountApp();
    h.onSnapshot({ a: peer("a") });
    h.onQuestionSnapshot?.([q]); await tick();
    expect(toggle()).toBeNull();
  });

  it("keeps a refused draft until removal, then forgets it", async () => {
    const h = await start();
    captured.answer.mockResolvedValueOnce({ reason: "invalid_answer" });
    send().click(); await vi.waitFor(() => expect(body()).toContain("受け付け"));
    expect(captured.answer).toHaveBeenCalledWith(q, 0, "local");
    h.onQuestionChange?.(later, []); h.onQuestionChange?.({ ...q }, []); await tick();
    get(".marker-drawer header button").click(); await tick();
    toggle().click(); await tick();
    expect(area()).toHaveProperty("value", "local");
    h.onQuestionChange?.(later, [q.id]); await tick();
    expect(body()).not.toContain("First?");
    h.onQuestionSnapshot?.([q]); await tick();
    get(".operator-question .summary").click(); await tick();
    expect(area()).toHaveProperty("value", "");
    h.onQuestionSnapshot?.(null); await tick();
    expect(body()).toContain("利用できない");
    expect(send()).toBeNull();
  });

  it("closes a kept answer and reports a conflict without rolling back a push", async () => {
    const h = await start();
    let finish!: (reply: object) => void;
    captured.answer.mockReturnValueOnce(new Promise(r => { finish = r; }));
    send().click(); await tick();
    expect(send().disabled).toBe(true);
    h.onQuestionChange?.(kept, []); await tick();
    expect(send()).toBeNull();
    expect(body()).toContain("預かり中");
    expect(toggle().textContent).toContain("2件");
    h.onQuestionChange?.({ ...kept, delivery: "accepted" }, []);
    finish({ question: kept, reason: "question_final" });
    await vi.waitFor(() => expect(body()).toContain("先に別の操作"));
    expect(body()).toContain("受け取った");
    expect(get(".untrusted-markdown strong").textContent).toBe("saved");
    expect(get("textarea[readonly]")).toHaveProperty("value", "local");
    expect(body()).toContain("送らなかった回答文");
  });

  it("ignores a successful reply from before a reconnect", async () => {
    const h = await start();
    let finish!: (reply: object) => void;
    captured.answer.mockReturnValueOnce(new Promise(r => { finish = r; }));
    send().click(); await tick();
    h.onJoinEnded?.(); join(h, [peer("a")], {});
    h.onQuestionSnapshot?.([{ ...kept, delivery: "accepted" }]); await tick();
    toggle().click(); finish({ question: kept }); await tick(); await tick();
    expect(body()).toContain("受け取った");
    expect(captured.answer).toHaveBeenCalledOnce();
  });

  it.each(["timeout", "question_change_unconfirmed"])("waits after %s without resending", async reason => {
    const h = await start();
    captured.answer.mockResolvedValueOnce({ reason });
    send().click(); await vi.waitFor(() => expect(body()).toContain("送信結果"));
    expect(send().disabled).toBe(true);
    expect(area()).toHaveProperty("value", "local");
    h.onJoinEnded?.(); join(h, [peer("a")], {}); await tick();
    expect(toggle().textContent).toContain("0件");
    h.onQuestionChange?.(later, []); h.onQuestionSnapshot?.([kept]); await tick();
    toggle().click(); await tick();
    expect(body()).toContain("預かり中");
    expect(body()).not.toContain("Second?");
    expect(captured.answer).toHaveBeenCalledOnce();
  });
});

describe("the Action needed list", () => {
  it("counts rows, puts requests first and offers Clear on markers only", async () => {
    const h = await mountApp();
    join(
      h, [peer("b", { ...PERMISSION, ...QUESTION }), peer("a", PERMISSION)],
      { b: ["permission", "question"], a: ["permission"] },
      { b: [marker("x"), marker("y"), marker("z")] },
    );
    await tick();
    expect(toggle().textContent).toContain("6");
    toggle().click();
    await tick();
    expect(texts().slice(0, 3)).toEqual(["A 許可待ち", "B 許可待ち", "B 回答待ち"]);
    expect(texts().slice(3).every((text) => text.includes("reason"))).toBe(true);
    expect(items().map((li) =>
      [...li.querySelectorAll("button")].some((b) => b.textContent?.trim() === "解除"),
    )).toEqual([false, false, false, true, true, true]);

    h.onActionMarkerChange?.("b", [marker("x")], undefined, rowsOf("question"));
    await tick();
    expect(texts().slice(0, 2)).toEqual(["A 許可待ち", "B 回答待ち"]);
    expect(toggle().textContent).toContain("3");
    h.onActionMarkerChange?.("b", [], undefined, []);
    h.onActionMarkerChange?.("a", [], undefined, []);
    await tick();
    expect(items()).toHaveLength(0);
    expect(toggle().textContent).toContain("0");
  });

  it("follows the snapshot of each connection", async () => {
    const h = await mountApp();
    join(h, [peer("a", PERMISSION)], { a: ["permission"] });
    await tick();
    expect(toggle().textContent).toContain("1");
    h.onActionMarkerUnavailable?.();
    await tick();
    expect(toggle()).toBeNull();
    join(h, [peer("a")], {});
    await tick();
    expect(toggle().textContent).toContain("0");
  });

  it("adds no alert of its own, and none between two waits", async () => {
    const page = vi.fn(function () {});
    vi.stubGlobal("Notification", Object.assign(page, { permission: "granted" }));
    const play = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("Audio", vi.fn(function () { return { play }; }));
    const h = await mountApp();
    join(h, [peer("a")], {});
    h.onActionMarkerChange?.("a", [], undefined, rowsOf("permission"));
    h.onActionMarkerChange?.("a", [], undefined, rowsOf("permission", "question"));
    expect(page).not.toHaveBeenCalled();
    expect(play).not.toHaveBeenCalled();

    h.onEnvelope(peer("a", PERMISSION, "waiting_permission"));
    expect(page).toHaveBeenCalledOnce();
    h.onActionMarkerChange?.("a", [], undefined, rowsOf("question"));
    h.onEnvelope(peer("a", QUESTION, "waiting_question"));
    expect(page).toHaveBeenCalledOnce();
    expect(play).toHaveBeenCalledOnce();
  });
});

describe("the dialogs behind a row", () => {
  it("shows the dialogs of the shared cases and no other", async () => {
    const h = await mountApp();
    join(h, [peer("a")], { a: ["permission"] });
    await tick();
    await select("a", "許可待ち");
    h.onActionMarkerChange?.("a", [], undefined, []);
    const shown: unknown[] = [];
    for (const { name, ext } of cases) {
      h.onEnvelope(peer("a"));
      await tick();
      h.onEnvelope(peer("a", ext as Record<string, unknown>));
      await tick();
      shown.push([name, docks()]);
    }
    expect(shown).toEqual(cases.map(({ name, kinds }) => [name, kinds]));
  });

  it("keeps a listed question answerable and nothing else without capabilities", async () => {
    const h = await mountApp();
    const supported = peer("a", { ...QUESTION, session_capabilities: CAPABILITIES });
    join(h, [supported], { a: ["question"] });
    await tick();
    await select("a", "回答待ち");
    expect(docks()).toEqual(["question"]);
    const attach = () => document.querySelector<HTMLInputElement>("input[type=file]");
    const attachable = () => attach() !== null && !attach()!.disabled;
    expect(attachable()).toBe(true);

    h.onEnvelope(peer("a", QUESTION, "waiting_question", "instruction_rejected"));
    await tick();
    expect(docks()).toEqual(["question"]);
    expect(attachable()).toBe(false);

    // The list of the current connection decides, not what was shown before.
    h.onActionMarkerChange?.("a", [], undefined, rowsOf("permission"));
    await tick();
    expect(docks()).toEqual([]);
    h.onActionMarkerChange?.("a", [], undefined, rowsOf("question"));
    await tick();
    expect(docks()).toEqual(["question"]);
    h.onActionMarkerUnavailable?.();
    await tick();
    expect(docks()).toEqual([]);

    // A server that lists markers only.
    join(h, [peer("a", QUESTION)], {});
    await tick();
    expect(docks()).toEqual([]);
  });

  it.each([
    ["null", null], ["false", false],
    ["unsupported", { ...CAPABILITIES, supports_user_input_dialog: false }],
  ])("lets an envelope that says %s decide over the list", async (_name, capabilities) => {
    const h = await mountApp();
    join(h, [peer("a", { ...QUESTION, session_capabilities: CAPABILITIES })], { a: ["question"] });
    await tick();
    await select("a", "回答待ち");
    expect(docks()).toEqual(["question"]);
    h.onEnvelope(peer("a", { ...QUESTION, session_capabilities: capabilities }));
    await tick();
    expect(docks()).toEqual([]);
  });
});

describe("the permission settings row", () => {
  type Ext = Record<string, unknown>;
  const recoveryCase = (name: string) => {
    const found = recoveryCases.find((item) => item.name === name)!;
    return { ext: found.ext as Ext, row: found.row as unknown as ActionRequest };
  };
  /** What the server stores after a rejected instruction: it carries the last
   *  control forward and nothing else of the report. */
  const gap = (id: string, ext: Ext, more: Ext = {}) => peer(id, {
    ...(ext.permission_control === undefined
      ? {} : { permission_control: ext.permission_control }),
    ...more,
  }, "thinking", "instruction_rejected");

  const text = (node: Element | null | undefined) =>
    node?.textContent?.replace(/\s+/g, " ").trim() ?? null;
  const setting = (label: string) =>
    [...document.querySelectorAll(".cc-row")].find((row) =>
      text(row.querySelector("dt")) === label)?.querySelector("dd") ?? null;
  /** Every option of a setting and whether it can be chosen. */
  async function choices(label: string) {
    const menu = setting(label)?.querySelector<HTMLButtonElement>(".cc-perm-switch");
    if (menu?.getAttribute("aria-expanded") === "false") {
      menu.click();
      await tick();
    }
    return [...setting(label)?.querySelectorAll<HTMLButtonElement>("button") ?? []]
      .map((button) => [text(button), button.disabled]);
  }
  const screen = async () => ({
    dock: text(document.querySelector(".permission-dock")),
    sandbox: await choices("sandbox 変更"),
    network: [await choices("network 変更"), text(setting("network 変更"))],
    approval: await choices("承認 変更"),
    request: text(setting("権限要求")),
  });
  const NOTHING = {
    dock: null, sandbox: [], network: [[], null], approval: [], request: null,
  };
  const choose = async (label: string, value: string) => {
    await choices(label);
    [...setting(label)!.querySelectorAll<HTMLButtonElement>('[role="option"]')]
      .find((option) => text(option)!.startsWith(value))!.click();
    await tick();
  };
  const reapply = () =>
    document.querySelector<HTMLButtonElement>(".permission-dock .allow");

  async function open(h: KaoiroHandlers, ext: Ext, row: ActionRequest | null) {
    h.onStatus("connected");
    join(h, [peer("a", ext)], row ? { a: [row] } : {}, { a: [marker("x")] });
    await tick();
    await select("a", "reason x");
  }

  // Both directions of one claim: a row exists exactly for a report whose
  // screen offers the recovery, and the row alone rebuilds that screen.
  it("agrees with the screen of each shared report", async () => {
    const h = await mountApp();
    h.onStatus("connected");
    expect(recoveryCases.length).toBe(96);
    const listed: unknown[] = [];
    const kept: unknown[] = [];
    const reported: unknown[] = [];
    const unlisted: unknown[] = [];
    for (const [i, { name, row, ...report }] of recoveryCases.entries()) {
      // One peer each: the screen remembers a peer's newest revision.
      const id = `p${i}`;
      const ext = report.ext as Ext;
      join(h, [peer(id, ext)], {}, { [id]: [marker("x")] });
      await tick();
      await select(id, "reason x");
      const full = await screen();
      const gate = document.querySelector(".permission-gate-dock") !== null;
      listed.push([name, gate
        ? ext.engine === "grok" && full.sandbox.length > 0
        : reapply() !== null]);
      h.onEnvelope(gap(id, ext));
      await tick();
      unlisted.push([name, await screen()]);
      if (row === null) continue;
      h.onActionMarkerChange?.(id, [marker("x")], undefined, rowsOf(row as never));
      await tick();
      reported.push([name, full]);
      kept.push([name, await screen()]);
    }
    expect(listed).toEqual(recoveryCases.map(({ name, row }) => [name, row !== null]));
    expect(kept).toEqual(reported);
    expect(unlisted).toEqual(recoveryCases.map(({ name }) => [name, NOTHING]));
  }, 60_000);

  it.each([
    ["codex, unconfirmed", async () => reapply()!.click(),
      { sandbox: "workspace-write", network_access: false }],
    ["grok, unconfirmed", () => choose("sandbox 変更", "read-only"),
      { sandbox: "read-only" }],
  ])("sends the choice of %s, also after a rejected instruction", async (name, act, patch) => {
    const h = await mountApp();
    const { ext, row } = recoveryCase(name);
    await open(h, ext, row);
    expect(toggle().textContent).toContain("2");
    toggle().click();
    await tick();
    expect(texts()[0]).toBe("A 権限の再設定");
    expect(items()[0]!.querySelectorAll("button")).toHaveLength(1);
    items()[0]!.querySelector("button")!.click();
    await tick();
    await act();
    h.onEnvelope(gap("a", ext));
    await tick();
    await act();
    expect(captured.setPermission.mock.calls).toEqual([["a", patch], ["a", patch]]);

    captured.setPermission.mockRejectedValueOnce(new Error("permission_not_ready"));
    await act();
    await vi.waitFor(() =>
      expect(text(setting("権限要求エラー"))).toBe("権限情報の準備待ちです"));
  });

  it.each([
    ["codex", "axes, complete"], ["grok", "grok, unconfirmed"],
  ])("leaves the dialog of an open prompt alone for %s", async (_engine, name) => {
    const h = await mountApp();
    const { ext, row } = recoveryCase(name);
    await open(h, { ...ext, ...PERMISSION }, row);
    const prompt = () => text(document.querySelector(".permission-dock"));
    expect(prompt()).toContain("Bash");
    h.onEnvelope(gap("a", ext, PERMISSION));
    h.onActionMarkerChange?.("a", [], undefined, rowsOf("permission", row));
    await tick();
    expect(document.querySelectorAll(".permission-dock")).toHaveLength(1);
    expect(prompt()).toContain("Bash");
    await choose("sandbox 変更", "read-only");
    expect(captured.setPermission.mock.calls).toEqual([["a", { sandbox: "read-only" }]]);

    h.onEnvelope(gap("a", ext));
    h.onActionMarkerChange?.("a", [], undefined, rowsOf(row));
    await tick();
    expect(prompt()).toContain("止まっています");
  });

  it("turns on nothing but the recovery", async () => {
    const h = await mountApp();
    const { ext, row } = recoveryCase("axes, complete");
    const models = { models: [{ value: "m", display_name: "M" }], model: "m" };
    const attachable = () =>
      !document.querySelector<HTMLInputElement>("input[type=file]")!.disabled;
    const modelSwitch = () => setting("model")!.querySelector(".cc-switch");
    const send = async () => {
      const box = document.querySelector<HTMLTextAreaElement>("form.instruct textarea")!;
      box.value = "/new";
      box.dispatchEvent(new Event("input", { bubbles: true }));
      await tick();
      box.form!.requestSubmit();
      await tick();
    };
    await open(h, {
      ...ext, ...models,
      session_capabilities: { ...ext.session_capabilities as Ext, ...CAPABILITIES },
    }, row);
    expect(attachable()).toBe(true);
    expect(modelSwitch()).not.toBeNull();
    expect(setting("network_access")).not.toBeNull();

    h.onEnvelope(gap("a", ext, { ...models, ...QUESTION }));
    await tick();
    expect(reapply()).not.toBeNull();
    expect(attachable()).toBe(false);
    expect(modelSwitch()).toBeNull();
    expect(setting("network_access")).toBeNull();
    expect(docks()).toEqual(["permission"]);
    await send();
    expect(captured.sendSessionReset).not.toHaveBeenCalled();
    expect(captured.sendInstruction).not.toHaveBeenCalled();
  });

  it("is read from the current list and only without the key", async () => {
    const h = await mountApp();
    const { ext, row } = recoveryCase("axes, complete");
    await open(h, ext, row);
    h.onEnvelope(gap("a", ext));
    await tick();
    const kept = await screen();
    expect(kept.dock).not.toBeNull();

    for (const session_capabilities of [null, false, CAPABILITIES]) {
      h.onEnvelope(gap("a", ext, { engine: "codex", session_capabilities }));
      await tick();
      expect(await screen()).toEqual(NOTHING);
    }
    h.onEnvelope(gap("a", ext));
    await tick();
    expect(await screen()).toEqual(kept);

    // Only the advertised axes, each up to its limit.
    h.onActionMarkerChange?.("a", [], undefined, rowsOf({
      ...row, switch_axes: { sandbox: { max: "workspace-write" }, network_access: { max: false } },
    }));
    await tick();
    const limited = await screen();
    expect(limited.sandbox.slice(1).map(([, disabled]) => disabled))
      .toEqual([false, false, true]);
    expect(limited.network[0]).toEqual([[expect.any(String), true]]);
    expect(limited.approval).toEqual([]);

    // An engine that this build cannot recover is still listed.
    h.onActionMarkerChange?.("a", [], undefined, rowsOf({ ...row, engine: "later" }));
    await tick();
    expect(toggle().textContent).toContain("1");
    expect(await screen()).toEqual(NOTHING);
    h.onActionMarkerChange?.("a", [], undefined, rowsOf("permission", "question"));
    await tick();
    expect(await screen()).toEqual(NOTHING);

    h.onActionMarkerChange?.("a", [], undefined, rowsOf(row));
    await tick();
    expect(await screen()).toEqual(kept);
    h.onActionMarkerUnavailable?.();
    await tick();
    expect(await screen()).toEqual(NOTHING);
    join(h, [gap("a", ext)], { a: [row] });
    await tick();
    expect(await screen()).toEqual(kept);
  });

  it("raises no alert", async () => {
    const page = vi.fn(function () {});
    vi.stubGlobal("Notification", Object.assign(page, { permission: "granted" }));
    const play = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("Audio", vi.fn(function () { return { play }; }));
    const h = await mountApp();
    join(h, [peer("a")], {});
    h.onActionMarkerChange?.(
      "a", [], undefined, rowsOf(recoveryCase("grok, unconfirmed").row),
    );
    await tick();
    expect(toggle().textContent).toContain("1");
    expect(page).not.toHaveBeenCalled();
    expect(play).not.toHaveBeenCalled();
  });
});
