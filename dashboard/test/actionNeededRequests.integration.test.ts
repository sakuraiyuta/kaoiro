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
  askBack: vi.fn(),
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
        askBackOperatorQuestion: captured.askBack,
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
    expect(captured.answer).toHaveBeenCalledWith(q, 2, "local", []);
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
    expect(captured.answer).toHaveBeenCalledWith(q, 0, "local", []);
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

describe("questions asked back, ordered or tied to a matter", () => {
  const row = (over: Partial<OperatorQuestion> = {}): OperatorQuestion => ({
    id: "older", agent_id: "a", asked_at: "2026-01-01T00:00:00Z",
    revision: 1, room_name: null, state: "open", delivery: null,
    answer: null, withdraw_reason: null,
    content: { decision: "First?", background: "b", recommendation: "r",
      meanwhile: "m", waiting: true, options: [
        { label: "A", description: "first" }, { label: "B", description: "second" },
      ] },
    ...over,
  });
  const q = row();
  const other = row({ id: "later", asked_at: "2026-01-02T00:00:00Z",
    content: { ...q.content, decision: "Second?" } });
  const asked = row({ exchanges: [{ text: "Why?", delivery: "kept", reply: null }] });
  const revised = row({ revision: 2,
    content: { ...q.content, decision: "First, rewritten?" },
    exchanges: [{ text: "Why?", delivery: "accepted", reply: "Because." }] });
  const get = <E extends Element = HTMLButtonElement>(s: string) =>
    document.querySelector<E>(s)!;
  const card = (id = "older") => [...document.querySelectorAll(".operator-question")]
    .find(a => a.textContent!.includes(id === "older" ? "First" : "Second"))!;
  const area = () => get<HTMLTextAreaElement>("textarea#older");
  const askArea = () => get<HTMLTextAreaElement>("textarea#ask-older");
  const send = () => get(".operator-question .answer");
  const askSend = () => get(".ask-send");
  const askToggle = () => get(".ask-toggle");
  const option = () => [...document.querySelectorAll<HTMLInputElement>("input[name=older]")];
  const headings = () => [...document.querySelectorAll(".marker-drawer h3")]
    .map(h => h.textContent);
  const body = () => get(".marker-drawer").textContent!;
  const statuses = () => [...card().querySelectorAll('[role="status"]')]
    .map(e => e.textContent!.trim()).filter(Boolean);

  async function type(el: HTMLTextAreaElement, value: string) {
    el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    await tick();
  }

  async function start(rows: OperatorQuestion[] = [q, other], askBack = true) {
    const h = await mountApp();
    join(h, [peer("a")], {});
    h.onQuestionJoin?.(true, askBack);
    h.onQuestionSnapshot?.(rows);
    await tick();
    toggle().click(); await tick();
    (card().querySelector(".summary") as HTMLButtonElement).click();
    await tick();
    return h;
  }

  async function reconnect(
    h: KaoiroHandlers, rows: OperatorQuestion[], askBack = true,
  ) {
    h.onJoinEnded?.(); h.onJoined?.(); h.onQuestionJoin?.(true, askBack);
    join(h, [peer("a")], {});
    h.onQuestionSnapshot?.(rows);
    await tick();
    toggle().click(); await tick();
  }

  // Both drafts filled, the second option selected.
  async function draft(text = "Why?") {
    option()[1].click();
    await type(area(), "local");
    askToggle().click(); await tick();
    await type(askArea(), text);
  }

  function pendingAsk() {
    let finish!: (reply: object) => void;
    captured.askBack.mockReturnValueOnce(new Promise(r => { finish = r; }));
    return (reply: object) => finish(reply);
  }
  const settle = async () => { await tick(); await tick(); await tick(); };
  // Both drafts filled and the question back sent, its reply still open.
  async function sendingAsk(text?: string) {
    await draft(text);
    const finish = pendingAsk();
    askSend().click(); await tick();
    return finish;
  }

  it("counts an asked back question only when it returns", async () => {
    const h = await start();
    expect(toggle().textContent).toContain("2件");
    expect(headings()).toEqual(["未回答の質問"]);

    h.onQuestionChange?.(asked, []); await tick();
    expect(toggle().textContent).toContain("1件");
    expect(headings()).toEqual(["未回答の質問", "agent の返事待ち"]);
    expect(card().querySelector("strong")!.textContent).toBe("預かり中");
    expect(card().textContent).toContain("operator の聞き返し");
    expect(card().textContent).toContain("返事はありません。");
    expect(card().textContent).toContain("返事を待たずに決められます。");
    expect(send()).not.toBeNull();
    expect(askToggle()).toBeNull();

    h.onQuestionChange?.({ ...asked, exchanges: [
      { text: "Why?", delivery: "handed_over", reply: null }] }, []);
    await tick();
    expect(card().textContent).toContain("渡した (届いたか分からない)");
    expect(card().textContent).toContain("agent は聞き返しを読めます。");

    h.onQuestionChange?.(revised, []); await tick();
    expect(toggle().textContent).toContain("2件");
    expect(headings()).toEqual(["未回答の質問"]);
    // Back at its place by the time of asking, with the whole exchange.
    expect(body()).toMatch(/First, rewritten\?.*Second\?/s);
    expect(card().textContent).toContain("agent の返事");
    expect(card().textContent).toContain("Because.");
    expect(card().querySelector("strong")).toBeNull();
    expect(askToggle()).not.toBeNull();
  });

  it("keeps a waiting question out of the history of a withdrawn one", async () => {
    await start([{ ...asked, state: "withdrawn", withdraw_reason: "gone" }, other]);
    expect(headings()).toEqual(["未回答の質問", "答えた質問"]);
    expect(card().textContent).toContain("返事はありません。");
    expect(askToggle()).toBeNull();
  });

  it("offers nothing to a server that cannot take a question back", async () => {
    await start([q, other], false);
    expect(askToggle()).toBeNull();
    await type(area(), "local");
    expect(send().disabled).toBe(false);
  });

  const round = { text: "Why?", delivery: "accepted" as const, reply: "r" };
  it("says so after three rounds instead of the button", async () => {
    await start([row({ revision: 4, exchanges: [round, round, round] })]);
    expect(askToggle()).toBeNull();
    expect(card().textContent).toContain("聞き返しは 3 回までです。");
  });

  it("sends the question back with its own draft and keeps the answer draft", async () => {
    await start();
    await draft();
    expect(askToggle().getAttribute("aria-expanded")).toBe("true");
    captured.askBack.mockResolvedValueOnce({ question: asked });
    askSend().click(); await settle();
    expect(captured.askBack).toHaveBeenCalledExactlyOnceWith(q, "Why?");
    expect(captured.answer).not.toHaveBeenCalled();
    expect(area()).toHaveProperty("value", "local");
    expect(option()[1].checked).toBe(true);
    expect(askArea()).toBeNull();
    expect(headings()).toEqual(["未回答の質問", "agent の返事待ち"]);
  });

  it("keeps both texts through a refusal, a reconnect and a rewrite", async () => {
    const h = await start();
    await draft();
    captured.askBack.mockResolvedValueOnce({ reason: "ask_back_unsupported" });
    askSend().click(); await settle();
    expect(askArea()).toHaveProperty("value", "Why?");
    expect(statuses()).toEqual([expect.stringContaining("今は聞き返せません。")]);

    await reconnect(h, [q, other]);
    expect(area()).toHaveProperty("value", "local");
    expect(askArea()).toHaveProperty("value", "Why?");
    expect(option()[1].checked).toBe(true);
    expect(statuses()).toEqual([]);

    h.onQuestionChange?.(row({ revision: 2 }), []); await tick();
    expect(area()).toHaveProperty("value", "local");
    expect(askArea()).toHaveProperty("value", "Why?");
    expect(option()[1].checked).toBe(false);
    expect(option()[2].checked).toBe(true);
    expect(statuses()).toEqual(["質問が書き直されました。"]);
    // At the top of the card, where it is seen on opening it.
    expect(card().querySelector(".rewritten")!.nextElementSibling!.textContent)
      .toBe("決めてほしいこと");
    // Sending confirms the draft against the new revision.
    captured.answer.mockResolvedValueOnce({ reason: "invalid_answer" });
    send().click(); await settle();
    expect(captured.answer).toHaveBeenCalledWith(
      row({ revision: 2 }), 0, "local", []);
    expect(statuses()).toEqual(["回答が受け付けられませんでした。"]);
  });

  it("drops the selection of a rewritten question found after a reconnect", async () => {
    const h = await start();
    option()[1].click(); await tick();
    await reconnect(h, [row({ revision: 2 }), other]);
    expect(option()[1].checked).toBe(false);
    expect(statuses()).toEqual(["質問が書き直されました。"]);
  });

  it("says nothing about a rewrite when there was no draft", async () => {
    const h = await start();
    h.onQuestionChange?.(row({ revision: 2 }), []); await tick();
    expect(statuses()).toEqual([]);
  });

  it.each(["change first", "reply first"])(
    "shows a rewrite to an answer in flight, %s", async order => {
      const h = await start();
      await type(area(), "local");
      let finish!: (reply: object) => void;
      captured.answer.mockReturnValueOnce(new Promise(r => { finish = r; }));
      send().click(); await tick();
      if (order === "change first") {
        h.onQuestionChange?.(row({ revision: 2 }), []); await tick();
        expect(statuses()).toEqual(["質問が書き直されました。"]);
      }
      finish({ reason: "stale_revision" }); await settle();
      expect(statuses()).toEqual(["質問が書き直されました。"]);
      if (order === "reply first") {
        h.onQuestionChange?.(row({ revision: 2 }), []); await tick();
        expect(statuses()).toEqual(["質問が書き直されました。"]);
      }
      expect(area()).toHaveProperty("value", "local");
      expect(send().disabled).toBe(false);
    });

  it("keeps a send disabled while a counter-question changes around it", async () => {
    const h = await start([asked, other]);
    await type(area(), "local");
    captured.answer.mockReturnValueOnce(new Promise(() => {}));
    send().click(); await tick();
    h.onQuestionChange?.({ ...asked, exchanges: [
      { text: "Why?", delivery: "accepted", reply: null }] }, []);
    await tick();
    expect(send().disabled).toBe(true);
  });

  it.each([
    ["the reply first", ["reply", "asked"]],
    ["the change first", ["asked", "reply"]],
    ["a rewrite first", ["asked", "revised", "reply"]],
    ["a rewrite after the reply", ["asked", "reply", "revised"]],
  ])("ends with the newer row with %s", async (_, steps) => {
    const h = await start();
    const finish = await sendingAsk();
    expect(askSend().disabled).toBe(true);
    for (const step of steps) {
      if (step === "reply") finish({ question: asked });
      else h.onQuestionChange?.(step === "asked" ? asked : revised, []);
      await settle();
    }
    const rewritten = steps.includes("revised");
    expect(headings()).toEqual(rewritten
      ? ["未回答の質問"] : ["未回答の質問", "agent の返事待ち"]);
    expect(card().textContent!.includes("First, rewritten?")).toBe(rewritten);
    expect(area()).toHaveProperty("value", "local");
    // The sent text is gone: no field, no copy, and none after a rewrite.
    expect(get("textarea#ask-older")).toBeNull();
    if (rewritten) {
      askToggle().click(); await tick();
      expect(askArea()).toHaveProperty("value", "");
      expect(askSend().disabled).toBe(true);
    }
    expect(body()).not.toContain("聞き返しの下書き");
  });

  // Stored texts are trimmed, so another's may equal ours.
  it.each(["Theirs", "Why?"])("keeps a question back that lost to %s", async theirs => {
    const h = await start();
    const finish = await sendingAsk(" Why? ");
    h.onQuestionChange?.(row({ exchanges: [
      { text: theirs, delivery: "kept", reply: null }] }), []);
    await tick();
    finish({ reason: "already_asked_back" }); await settle();
    expect(askArea().readOnly).toBe(true);
    expect(askArea()).toHaveProperty("value", " Why? ");
    expect(card().textContent).toContain("聞き返しの下書き");
    expect(statuses()).toEqual(["先に別の聞き返しがありました。書いた文はコピーできます。"]);
  });

  it("takes the final row of a lost race and keeps the text", async () => {
    await start();
    await draft();
    const closed = row({ state: "closed" });
    captured.askBack.mockResolvedValueOnce(
      { question: closed, reason: "question_final" });
    askSend().click(); await settle();
    expect(headings()).toEqual(["未回答の質問", "答えた質問"]);
    expect(askArea().readOnly).toBe(true);
    expect(statuses()).toEqual(["先に別の操作が確定したため、聞き返せませんでした。"]);
  });

  it.each(["timeout", "question_change_unconfirmed"])(
    "waits after %s, keeps the draft and still answers", async reason => {
      const h = await start();
      await draft();
      captured.askBack.mockResolvedValueOnce({ reason });
      askSend().click(); await settle();
      expect(askSend().disabled).toBe(true);
      captured.answer.mockReturnValueOnce(new Promise(() => {}));
      send().click();
      expect(captured.answer).toHaveBeenCalledOnce();
      // The change cannot say whose text this is.
      h.onQuestionChange?.(revised, []); await tick();
      expect(askArea()).toHaveProperty("value", "Why?");
      expect(askSend().disabled).toBe(false);
      expect(captured.askBack).toHaveBeenCalledOnce();
    });

  it.each(["a change", "the list"])(
    "keeps a draft equal to another's question back, seen in %s", async by => {
      const h = await start();
      await draft();
      if (by === "the list") await reconnect(h, [asked, other]);
      else h.onQuestionChange?.(asked, []);
      await tick();
      expect(askArea()).toHaveProperty("value", "Why?");
    });

  it("takes no timeout of a question back on a rewritten question", async () => {
    const h = await start();
    const finish = await sendingAsk();
    for (const next of [asked, revised, revised]) h.onQuestionChange?.(next, []);
    await tick();
    expect(askSend().disabled).toBe(false);
    finish({ reason: "timeout" }); await settle();
    expect(askSend().disabled).toBe(false);
    expect(statuses()).toEqual(["質問が書き直されました。"]);
  });

  it.each(["timeout", "question_final"])(
    "takes no late %s of an answer on a rewritten list", async reason => {
    const h = await start([asked, other]);
    await type(area(), "local");
    let finish!: (reply: object) => void;
    captured.answer.mockReturnValueOnce(new Promise(r => { finish = r; }));
    send().click(); await tick();
    h.onQuestionSnapshot?.([revised, other]); await tick();
    expect(send().disabled).toBe(false);
    finish({ reason }); await settle();
    expect(send().disabled).toBe(false);
    expect(statuses()).toEqual(["質問が書き直されました。"]);
  });

  it("does not reopen a question that ended before the reply", async () => {
    const h = await start();
    const finish = await sendingAsk();
    h.onQuestionChange?.({ ...asked, state: "closed" }, []); await tick();
    finish({ question: asked }); await settle();
    expect(headings()).toEqual(["未回答の質問", "答えた質問"]);
  });

  it.each(["answer", "question back"])(
    "holds both sends after a stale %s until the new text is here", async kind => {
      const h = await start();
      await draft();
      (kind === "answer" ? captured.answer : captured.askBack)
        .mockResolvedValueOnce({ reason: "stale_revision" });
      (kind === "answer" ? send() : askSend()).click(); await settle();
      h.onQuestionSnapshot?.(null); h.onQuestionSnapshot?.([q]); await tick();
      expect([send().disabled, askSend().disabled]).toEqual([true, true]);
      expect(statuses()).toEqual(["質問が書き直されました。"]);
      h.onQuestionChange?.(row({ revision: 2 }), []); await tick();
      expect([send().disabled, askSend().disabled]).toEqual([false, false]);
      expect(statuses()).toEqual(["質問が書き直されました。"]);
    });

  it.each(["agent_revoked", "questions_unavailable", "timeout", "success"])(
    "holds both sends when an answer then ends in %s", async end => {
      const h = await start();
      const finish = await sendingAsk();
      let answered!: (reply: object) => void;
      captured.answer.mockReturnValueOnce(new Promise(r => { answered = r; }));
      send().click(); await tick();
      finish({ reason: "stale_revision" }); await settle();
      answered(end !== "success" ? { reason: end } : { question: row({
        state: "answered", delivery: "kept",
        answer: { option: null, comment: "local" } }) });
      await settle();
      expect([send()?.disabled, askSend()?.disabled]).not.toContain(false);
      if (end !== "success") h.onQuestionChange?.(q, []); await tick();
      for (const button of [send(), askSend()])
        expect(button?.disabled ?? true).toBe(true);
    });

  it("keeps a question back typed again while the old send is out", async () => {
    const h = await start();
    const finish = await sendingAsk();
    for (const next of [asked, revised]) h.onQuestionChange?.(next, []);
    await tick();
    await type(askArea(), "");
    await type(askArea(), "Why?");
    finish({ question: asked }); await settle();
    expect(askArea()).toHaveProperty("value", "Why?");
  });

  it.each(["while", "after"])(
    "clears a sent question back that succeeds %s the list is away", async when => {
      const h = await start();
      const finish = await sendingAsk();
      h.onQuestionSnapshot?.(null); await tick();
      if (when === "after") h.onQuestionSnapshot?.([q, other]);
      finish({ question: asked }); await settle();
      h.onQuestionSnapshot?.([revised, other]); await tick();
      askToggle().click(); await tick();
      expect(askArea()).toHaveProperty("value", "");
    });

  // S5: the refusal holds although no card shows the question at that moment.
  it.each(["answer", "question back"])(
    "holds both sends for a stale %s that arrives while the list is away", async kind => {
      const h = await start();
      await draft();
      let reply!: (value: object) => void;
      (kind === "answer" ? captured.answer : captured.askBack)
        .mockReturnValueOnce(new Promise(r => { reply = r; }));
      (kind === "answer" ? send() : askSend()).click(); await tick();
      h.onQuestionSnapshot?.(null); await tick();
      reply({ reason: "stale_revision" }); await settle();
      h.onQuestionSnapshot?.([q]); await tick();
      expect([send().disabled, askSend().disabled]).toEqual([true, true]);
    });

  it.each(["at once", "after an outage"])(
    "sends again after a reconnect %s that brings the refused revision", async when => {
      const h = await start();
      await draft();
      captured.answer.mockResolvedValueOnce({ reason: "stale_revision" });
      send().click(); await settle();
      if (when === "after an outage") h.onQuestionSnapshot?.(null);
      await reconnect(h, [q, other]);
      expect([send().disabled, askSend().disabled]).toEqual([false, false]);
    });

  it.each([
    ["the server takes none", (h: KaoiroHandlers) => reconnect(h, [q, other], false)],
    ["the rounds are used up", async (h: KaoiroHandlers) => h.onQuestionChange?.(
      row({ revision: 4, exchanges: [round, round, round] }), [])],
  ])("keeps an unsent question back to copy when %s", async (_, lose) => {
    const h = await start();
    await draft();
    await lose(h);
    await tick();
    expect(askArea().readOnly).toBe(true);
    expect(askArea()).toHaveProperty("value", "Why?");
  });

  it("forgets a pending question back on reconnect", async () => {
    const h = await start();
    const finish = await sendingAsk();
    await reconnect(h, [q, other]);
    expect(askSend().disabled).toBe(false);
    finish({ question: asked }); await settle();
    expect(headings()).toEqual(["未回答の質問"]);
    expect(askArea()).toHaveProperty("value", "Why?");
  });

  it("leaves a history row in place when only its input is accepted", async () => {
    const answered = (id: string, delivery: "kept" | "handed_over" | "accepted",
      exchange: "handed_over" | "accepted") => row({
      id, state: "answered", delivery, answer: { option: 1, comment: null },
      content: { ...q.content, decision: id === "older" ? "First?" : "Second?" },
      exchanges: [{ text: "Why?", delivery: exchange, reply: null }],
    });
    const h = await mountApp();
    join(h, [peer("a")], {});
    h.onQuestionJoin?.(true, true);
    h.onQuestionSnapshot?.([answered("older", "kept", "handed_over"),
      answered("later", "kept", "handed_over")]);
    await tick();
    toggle().click(); await tick();
    expect(body()).toMatch(/Second\?.*First\?/s);
    // The late acceptance of the older counter-question, not of an answer.
    h.onQuestionChange?.(answered("older", "kept", "accepted"), []);
    await tick();
    expect(body()).toMatch(/Second\?.*First\?/s);
  });

  const three = [
    { label: "A", description: "first" }, { label: "B", description: "second" },
    { label: "C", description: "third" },
  ];
  const ordering = row({
    content: { ...q.content, order: true, options: three } });
  const answeredWith = (order: number[]): OperatorQuestion => ({
    ...ordering, state: "answered", delivery: "kept",
    answer: { option: null, comment: null, order },
  });
  const boxes = () => [...card().querySelectorAll<HTMLInputElement>(
    "input[type=checkbox]")];
  const squeeze = (e: Element) => e.textContent!.replace(/\s+/g, " ").trim();
  const labels = () => [...card().querySelectorAll("fieldset label")]
    .map(squeeze);
  const placed = () => squeeze(card().querySelector('fieldset [role="status"]')!);
  const restart = () => card().querySelector<HTMLButtonElement>(".restart")!;
  const lists = () => [...card().querySelectorAll("ol")]
    .map(ol => [...ol.querySelectorAll("li")].map(squeeze));
  const headed = () => [...card().querySelectorAll("h4")].map(squeeze);
  async function place(...numbers: number[]) {
    for (const n of numbers) { boxes()[n - 1].click(); await tick(); }
  }

  it("numbers options as they are ticked and closes a gap", async () => {
    await start([ordering]);
    expect(card().querySelector("legend")!.textContent)
      .toContain("順番を付ける");
    expect(card().querySelectorAll("input[type=radio]")).toHaveLength(0);
    await place(3, 1, 2);
    expect(labels()).toEqual(["2. A", "3. B", "1. C"]);
    expect(placed()).toBe("3 件中 3 件に順番");
    await place(3);
    expect(labels()).toEqual(["1. A", "2. B", "C"]);
    expect(placed()).toBe("3 件中 2 件に順番");
    await place(3);
    expect(labels()).toEqual(["1. A", "2. B", "3. C"]);
    restart().click(); await tick();
    expect(labels()).toEqual(["A", "B", "C"]);
    expect(boxes().some(b => b.checked)).toBe(false);
    expect(restart().disabled).toBe(true);
  });

  it("sends only a whole order, or a comment without any", async () => {
    await start([ordering]);
    expect(send().disabled).toBe(true);
    await place(3);
    expect(send().disabled).toBe(true);
    await type(area(), "local");
    expect(send().disabled).toBe(true);
    restart().click(); await tick();
    captured.answer.mockResolvedValueOnce({ reason: "invalid_answer" });
    send().click(); await settle();
    expect(captured.answer).toHaveBeenLastCalledWith(ordering, 0, "local", []);
    await place(3, 1);
    expect(send().disabled).toBe(true);
    await place(2);
    await type(area(), "");
    captured.answer.mockResolvedValueOnce({ reason: "invalid_answer" });
    send().click(); await settle();
    expect(captured.answer).toHaveBeenLastCalledWith(
      ordering, 0, "", [3, 1, 2]);
    expect(labels()).toEqual(["2. A", "3. B", "1. C"]);
  });

  it("keeps the order over a reconnect and clears it on a rewrite", async () => {
    const h = await start([ordering]);
    await place(2, 3, 1);
    await reconnect(h, [ordering]);
    expect(labels()).toEqual(["3. A", "1. B", "2. C"]);
    const rewritten = { ...ordering, revision: 2 };
    h.onQuestionChange?.(rewritten, []); await tick();
    expect(labels()).toEqual(["A", "B", "C"]);
    expect(statuses()).toContain("質問が書き直されました。");
    expect(send().disabled).toBe(true);
  });

  it("keeps the order of the losing operator beside the saved one", async () => {
    const h = await start([ordering]);
    await place(1, 2, 3);
    let finish!: (reply: object) => void;
    captured.answer.mockReturnValueOnce(new Promise(r => { finish = r; }));
    send().click(); await tick();
    const first = answeredWith([3, 2, 1]);
    h.onQuestionChange?.(first, []);
    finish({ question: first, reason: "question_final" }); await settle();
    expect(body()).toContain("先に別の操作");
    expect(headed()).toContain("確定しなかった順番");
    expect(lists()).toEqual([["C", "B", "A"], ["A", "B", "C"]]);
  });

  it.each([
    ["differing", "morning", "evening"], ["equal", "noon", "noon"],
  ])("tells two options of one name apart with %s descriptions", async (
    _, first, second,
  ) => {
    const twins = row({ content: { ...q.content, order: true, options: [
      { label: "same", description: first },
      { label: "same", description: second },
      { label: "other", description: "alone" },
    ] } });
    const saved: OperatorQuestion = { ...twins, state: "answered",
      delivery: "kept",
      answer: { option: null, comment: null, order: [2, 1, 3] } };
    const h = await start([twins]);
    await place(1, 2, 3);
    captured.answer.mockImplementationOnce(async () => {
      h.onQuestionChange?.(saved, []);
      return { question: saved, reason: "question_final" };
    });
    send().click(); await settle();
    const one = `same (選択肢 1) ${first}`;
    const two = `same (選択肢 2) ${second}`;
    expect(lists()).toEqual([[two, one, "other"], [one, two, "other"]]);
  });

  it("lists the saved order without a leftover when it was sent", async () => {
    await start([ordering]);
    await place(2, 1, 3);
    const saved = answeredWith([2, 1, 3]);
    saved.answer!.comment = "not in a hurry";
    captured.answer.mockResolvedValueOnce({ question: saved });
    send().click(); await settle();
    expect(lists()).toEqual([["B", "A", "C"]]);
    expect(headed()).not.toContain("確定しなかった順番");
    expect(card().textContent).toContain("not in a hurry");
  });

  it("names the matter, by id without a title, or says it is unknown", async () => {
    const named = (id: string, matter?: OperatorQuestion["matter"]) => row({
      id, content: { ...q.content, decision: id },
      ...(matter === undefined ? {} : { matter }),
    });
    const h = await mountApp();
    join(h, [peer("a")], {});
    h.onQuestionSnapshot?.([
      named("titled", { id: "m1", title: "<img src=x>" }),
      named("untitled", { id: "m2", title: null }),
      named("unread", null), named("older"),
    ]);
    await tick(); toggle().click(); await tick();
    const lines = [...document.querySelectorAll(".operator-question")]
      .map(a => a.querySelector(".matter"))
      .map(line => line && squeeze(line));
    expect(lines).toEqual(["質問した時の案件 · <img src=x>",
      "質問した時の案件 · m2", "案件は分かりませんでした", null]);
    expect(document.querySelector(".operator-question img")).toBeNull();
  });

  it("shows 20 finished questions and 20 more on request", async () => {
    const h = await mountApp();
    join(h, [peer("a")], {});
    h.onQuestionSnapshot?.(Array.from({ length: 45 }, (_, i) => row({
      id: `h${i}`, state: "closed", asked_at: "2026-01-01T00:00:00Z",
      content: { ...q.content, decision: `number ${i}.` },
    })));
    await tick(); toggle().click(); await tick();
    const shown = () => document.querySelectorAll(".operator-question");
    const more = () => get(".more");
    expect(shown()).toHaveLength(20);
    expect(shown()[0].textContent).toContain("number 44.");
    expect(shown()[19].textContent).toContain("number 25.");
    more().click(); await tick();
    expect(shown()).toHaveLength(40);
    more().click(); await tick();
    expect(shown()).toHaveLength(45);
    expect(more()).toBeNull();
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
