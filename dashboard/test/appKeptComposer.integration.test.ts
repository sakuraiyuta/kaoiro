import "./isolation.setup";
// @vitest-environment jsdom
// Issue #1927 through the real App: what the composer held at a 401 comes back
// after the next login, for the same user only. A new mount is a page load.
import { mount, tick, unmount } from "svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { agentDetail as text } from "../src/lib/i18n/ja/agentDetail";
import type { Envelope, KaoiroHandlers, TicketRefreshResult } from "../src/lib/protocol";

type Options = { onTicketRefreshUnauthorized: () => void; refreshTicket: (signal: AbortSignal) => Promise<TicketRefreshResult> };
const link = vi.hoisted(() => ({ handlers: null as unknown, options: null as unknown, send: async () => {}, upload: async () => "up" }));
vi.mock("../src/lib/protocol", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/protocol")>()),
  connectKaoiro: (_url: string, handlers: unknown, options: unknown) => {
    Object.assign(link, { handlers, options });
    return { disconnect() {}, reconnect() {}, notifyOnline() {}, getRestoreCwd: async () => null, sendInstruction: () => link.send(), uploadFile: () => link.upload() };
  },
  fetchPersonaManifest: async () => ({ kind: "unavailable" }),
  fetchAuthMethods: async () => ({ token: true, oauth: ["github"] }),
}));
const App = (await import("../src/App.svelte")).default;

const never = () => new Promise<never>(() => {});
const settle = async () => { for (let i = 0; i < 3; i++) { await new Promise((r) => setTimeout(r, 0)); await tick(); } };
const $ = <T extends Element>(selector: string) => document.querySelector<T>(selector);
const kept = () => sessionStorage.getItem("kaoiro:kept-composer");
const list = (...ids: string[]) => Object.fromEntries(ids.map((id): [string, Envelope] => [id, {
  version: "0", agent_id: id, display_name: id, ts: "2026-12-01T10:00:00Z", type: "state_change", state: "idle", payload: {},
  persona: { id: "p", name: "P", sprite_set: "p" }, ext: { session_capabilities: { supports_attachments: true, supports_user_input_dialog: true } },
}]));
const handlers = () => link.handlers as KaoiroHandlers;
let app: object | null = null;
let user: string | undefined;
let hold: string | undefined, release: (status: number) => void; // one request waits for its answer

async function load(as: string | undefined, agents = ["a", "b"]) {
  if (app) await unmount(app);
  user = as;
  app = mount(App, { target: document.body }); await settle();
  handlers().onJoined?.(); handlers().onSnapshot?.(list(...agents)); handlers().onHosts?.([], false); handlers().onStatus("connected"); await settle();
}
const open = async (id: string) => { $<HTMLButtonElement>(`button[aria-label="${id} の詳細を開く"]`)!.click(); await settle(); };
const area = () => $<HTMLTextAreaElement>("form.instruct textarea");
async function type(value: string) { area()!.value = value; area()!.dispatchEvent(new Event("input", { bubbles: true })); await settle(); }
async function send() { $("form.instruct")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); await settle(); }
async function pick() {
  const input = $<HTMLInputElement>('.attach input[type="file"]')!;
  Object.defineProperty(input, "files", { configurable: true, value: [new File(["x"], "x.png", { type: "image/png" })] });
  input.dispatchEvent(new Event("change", { bubbles: true })); await settle();
}
async function end401() { (link.options as Options).onTicketRefreshUnauthorized(); await settle(); expect($("main.login")).not.toBeNull(); }
async function logoutElsewhere() { const tab = new BroadcastChannel("kaoiro-logout"); tab.postMessage(null); await vi.waitFor(() => expect(kept()).toBeNull(), { timeout: 10_000 }); tab.close(); }
const refresh = (as: string) => { user = as; return (link.options as Options).refreshTicket(new AbortController().signal); };
/** The open agent, its text, and the notices under it; null on the grid. */
const seen = () => area() && [area()!.getAttribute("aria-label")!.replace("instruction for ", ""), area()!.value,
  ...[...document.querySelectorAll(".composer-notice")].map((n) => n.textContent)];

beforeEach(async () => {
  sessionStorage.clear(); hold = undefined; link.send = async () => {}; link.upload = async () => "up";
  vi.stubGlobal("confirm", () => true);
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const status = `${init?.method ?? "GET"} ${input}` === hold ? await new Promise<number>((r) => { release = r; }) : 200;
    return { ok: status < 300, status, json: async () => (String(input) === "/session/ticket" ? { ticket: "t", user } : {}) };
  }));
  Object.defineProperty(window, "matchMedia", { configurable: true, value: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }) });
  await load("u1"); await open("b"); await type("draft");
});
afterEach(async () => { if (app) await unmount(app); app = null; document.body.innerHTML = ""; vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it("keeps the focused editor, draft, attachment and composition across operator rejoin", async () => {
  const h = handlers();
  h.onDirectory?.({
    b: { persona: { id: "p" }, display_name: "b", last_seen: null },
  });
  await pick();
  const editor = area()!;
  editor.focus();
  editor.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
  editor.value = "draft中";
  editor.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true }));
  const end = vi.fn();
  editor.addEventListener("compositionend", end);
  const check = async () => {
    await settle();
    expect(area()).toBe(editor);
    expect(document.activeElement).toBe(editor);
    expect(editor.value).toBe("draft中");
    expect($(".staged-name")?.textContent).toContain("x.png");
    expect(end).not.toHaveBeenCalled();
  };

  h.onClientListSupport?.(false);
  h.onJoinEnded?.();
  h.onStatus("disconnected");
  await check();
  h.onClientListSupport?.(true);
  h.onJoined?.();
  await check();
  h.onSnapshot(list("a", "b"));
  await check();
  h.onHosts?.([], false);
  h.onStatus("connected");
  await check();

  // Even if hosts has not arrived yet, a second transport loss must
  // not revoke the hint copied from the last join.
  h.onClientListSupport?.(true);
  h.onJoined?.();
  await check();
  h.onClientListSupport?.(false);
  h.onStatus("disconnected");
  await check();
  editor.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
  expect(end).toHaveBeenCalledOnce();

  // A viewer rejoin must forget the former operator's hint.
  h.onJoined?.();
  h.onSnapshot(list("a", "b"));
  await settle();
  expect($(".detail")).not.toBeNull();
  expect($(".composer")).toBeNull();
});

async function joinAsOperator() {
  const h = handlers();
  h.onClientListSupport?.(true);
  h.onJoined?.();
  h.onSnapshot(list("a", "b"));
  h.onDirectory?.({
    b: { persona: { id: "p" }, display_name: "b", last_seen: null },
  });
  h.onHosts?.([], false);
  h.onStatus("connected");
  await settle();
  expect($(".composer")).not.toBeNull();
  return h;
}

it("hides the composer on the first rejoin as a viewer", async () => {
  const h = await joinAsOperator();
  h.onClientListSupport?.(false);
  h.onJoinEnded?.();
  h.onStatus("disconnected");
  h.onJoined?.();
  h.onSnapshot(list("a", "b"));
  h.onStatus("connected");
  await settle();
  expect($(".detail")).not.toBeNull();
  expect($(".composer")).toBeNull();
});

it("forgets the operator hint before the next login joins", async () => {
  const previous = await joinAsOperator();
  await end401();
  // Sign back in without remounting. The old agent is still visible
  // while we wait for the new connection's first join reply.
  const input = $<HTMLInputElement>("form.login-card input")!;
  input.value = "test";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await tick();
  $<HTMLButtonElement>("form.login-card button[type=submit]")!.click();
  await settle();
  expect(handlers()).not.toBe(previous);
  expect($(".detail")).not.toBeNull();
  expect($(".composer")).toBeNull();
});

it("gives the text back to the same user, once", async () => {
  await end401(); expect(document.body.innerHTML).not.toContain("draft");
  await load("u1"); expect([seen(), kept()]).toEqual([["b", "draft"], null]);
  await load("u1"); expect(seen()).toBeNull();
  await open("b"); await end401(); expect(kept()).toBeNull();
});

it.each([["another user", "u2"], ["a shared token", undefined]])("gives %s nothing, and removes it", async (_name, as) => {
  await end401(); expect(kept()).toContain("draft");
  await load(as); expect([seen(), kept()]).toEqual([null, null]);
  await open("b"); expect(seen()).toEqual(["b", ""]);
  await type("theirs"); await end401(); await load("u1"); expect(seen()).toBeNull();
});

it("keeps nothing once another user's ticket arrived, also when the first user returns", async () => {
  await end401(); await load("u1", ["a"]);
  await refresh("u2"); await refresh("u1");
  handlers().onSnapshot?.(list("a", "b")); await settle(); await open("b"); expect(seen()).toEqual(["b", ""]);
  await type("theirs"); await end401(); expect(kept()).toBeNull();
});

it("drops it on a logout here, also when a 401 comes before the answer, and on a logout in another tab", async () => {
  hold = "DELETE /session"; $<HTMLButtonElement>("header button.logout")!.click(); await end401(); expect(kept()).toBeNull();
  release(204); await settle(); await end401(); expect(kept()).toBeNull();
  await load("u1"); await open("b"); await type("draft"); await end401(); expect(kept()).not.toBeNull(); await logoutElsewhere();
}, 20_000);

it("a refused refresh that arrives at the login form keeps nothing after a logout, and replaces no newer text", async () => {
  hold = "GET /session/refresh"; await end401(); await load("u1", ["a"]); await end401(); await logoutElsewhere();
  release(401); await settle(); expect(kept()).toBeNull(); await end401(); expect(kept()).toBeNull();
  await load("u1"); await open("b"); await type("draft"); await end401(); await load("u1", ["a"]);
  await open("a"); await type("newer"); await end401(); release(401); await settle(); expect(kept()).toContain("newer");
}, 20_000);

it("opens the agent only for the first list, and fills only a detail opened for it", async () => {
  await end401(); await load("u1", ["a", "c"]); expect(seen()).toBeNull();
  handlers().onSnapshot?.(list("a", "b", "c")); await settle(); expect(seen()).toBeNull();
  await open("a"); $<HTMLButtonElement>("button.agent-switch.next")!.click(); await settle(); expect(seen()).toEqual(["b", ""]);
  const reopen = async () => { $<HTMLButtonElement>(".detail .back")!.click(); await settle(); await open("b"); return seen(); };
  expect(await reopen()).toEqual(["b", "draft"]); expect(await reopen()).toEqual(["b", ""]);
});

it("keeps it through a second 401 before the list", async () => {
  await end401(); await load("u1", []); await end401(); await load("u1"); expect(seen()).toEqual(["b", "draft"]);
});

it.each([["waiting for its reply", never], ["timed out", async () => { throw new Error("instruction_unconfirmed"); }]])("an instruction %s is unconfirmed", async (_name, outcome) => {
  link.send = outcome; await send(); await end401();
  await load("u1"); expect(seen()).toEqual(["b", "draft", text.sendUnconfirmed]);
});

it("says that files are gone, and nothing about delivery while they were uploading", async () => {
  link.upload = never; await pick(); await send();
  for (let i = 0; i < 2; i++) { await end401(); await load("u1"); expect(seen()).toEqual(["b", "draft", text.attachmentsLost]); }
  await pick(); expect(seen()).toEqual(["b", "draft"]);
  await end401(); await load("u1"); await send(); expect(seen()).toEqual(["b", ""]);
  await end401(); expect(kept()).toBeNull();
});

it("shows the login form when storage refuses, and the grid when it holds something else", async () => {
  const set = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("full"); });
  await end401(); set.mockRestore();
  for (const raw of ["{", '{"user":"u1","agentId":"b"}']) { sessionStorage.setItem("kaoiro:kept-composer", raw); await load("u1"); expect([seen(), kept()]).toEqual([null, null]); }
});
