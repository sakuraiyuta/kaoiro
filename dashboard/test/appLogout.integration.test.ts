import "./isolation.setup";
// @vitest-environment jsdom
// Issue #1879: logging out ends every tab of the browser. Each mounted App is
// one tab; the fake channel stands in for the browser's.
import { mount, tick, unmount } from "svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { KaoiroHandlers } from "../src/lib/protocol";
import { PushDevice } from "../src/lib/push.svelte";

const refused = vi.hoisted(() => ({ last: undefined as (() => void) | undefined }));
const unauthorized = () => refused.last!();
const links = vi.hoisted(() => [] as Array<{ closed: boolean }>);
vi.mock("../src/lib/protocol", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/protocol")>()),
  connectKaoiro: (_url: string, _handlers: KaoiroHandlers, options: { onTicketRefreshUnauthorized?: () => void }) => {
    refused.last = options.onTicketRefreshUnauthorized;
    const link = { closed: false };
    links.push(link);
    return { disconnect: () => { link.closed = true; }, reconnect: () => {}, notifyOnline: () => {} };
  },
  fetchPersonaManifest: async () => ({ kind: "unavailable" }),
  fetchAuthMethods: async () => ({ token: true, oauth: [] }),
}));
const App = (await import("../src/App.svelte")).default;

if (typeof HTMLDialogElement.prototype.showModal !== "function") {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };
}

class Channel {
  static open = new Set<Channel>();
  static posts = 0;
  onmessage: (() => void) | null = null;
  constructor(readonly name: string) { Channel.open.add(this); }
  postMessage(): void {
    Channel.posts++;
    for (const c of Channel.open) if (c !== this && c.name === this.name) queueMicrotask(() => { if (Channel.open.has(c)) c.onmessage?.(); });
  }
  close(): void { Channel.open.delete(this); }
}

type Answer = { ok: boolean; status: number; json: () => Promise<unknown> };
const answer = (body: unknown = {}, status = 200): Answer => ({ ok: status < 300, status, json: async () => body });
const ticket = () => answer({ ticket: "t" });
let onTicket: () => Answer | Promise<Answer>;
let onDelete: () => Answer | Promise<Answer>;
let onNew: () => Answer | Promise<Answer>;
let onRefresh: () => Answer;
let onWeb: () => Answer | Promise<Answer>;
let deletes: number;
const tabs: Array<{ app: object; root: HTMLElement }> = [];

function openTab() {
  const root = document.body.appendChild(document.createElement("div"));
  const tab = { app: mount(App, { target: root }), root };
  tabs.push(tab);
  return tab;
}
const settle = async () => { for (let i = 0; i < 10; i++) { await Promise.resolve(); await tick(); } await new Promise((r) => setTimeout(r, 0)); await tick(); };
const atLogin = (tab: { root: HTMLElement }) => tab.root.querySelector('input[type="password"]') !== null;
const clickLogout = (tab: { root: HTMLElement }) => tab.root.querySelector<HTMLButtonElement>("header button.logout")!.click();
async function submitLogin(tab: { root: HTMLElement }) {
  const input = tab.root.querySelector<HTMLInputElement>('input[type="password"]')!;
  input.value = "token"; input.dispatchEvent(new Event("input", { bubbles: true })); await tick();
  tab.root.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); await settle();
}
function held() {
  let release!: (a: Answer) => void;
  const promise = new Promise<Answer>((r) => { release = r; });
  return { promise, release };
}

beforeEach(() => {
  links.length = 0; Channel.open.clear(); Channel.posts = 0; deletes = 0;
  onTicket = ticket; onDelete = () => answer({}, 204); onNew = answer; onRefresh = answer;
  onWeb = () => answer({}, 404);
  vi.stubGlobal("BroadcastChannel", Channel);
  vi.stubGlobal("confirm", () => true);
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: { method?: string }) => {
    if (String(input) === "/web/index.html" && init?.method === "HEAD") return onWeb();
    if (init?.method === "DELETE") { deletes++; return onDelete(); }
    if (String(input) === "/session/new") return onNew();
    if (String(input) === "/session/refresh") return onRefresh();
    return String(input).includes("/session/ticket") ? onTicket() : answer();
  }));
  Object.defineProperty(window, "matchMedia", { configurable: true, value: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }) });
});

it.each([200, 404, 302])("shows the web link only for status 200 (%i)", async (status) => {
  onWeb = () => answer({}, status);
  const tab = openTab(); await settle();
  tab.root.querySelector<HTMLButtonElement>("header button.settings-toggle")!.click();
  await settle();
  expect(!!tab.root.querySelector('a[href="/web/index.html"]')).toBe(status === 200);
  expect(vi.mocked(fetch).mock.calls.filter(([url]) => url === "/web/index.html"))
    .toEqual([["/web/index.html", { method: "HEAD", redirect: "manual" }]]);
});

it("hides the web link when the check fails", async () => {
  onWeb = () => Promise.reject(new Error("offline"));
  const tab = openTab(); await settle();
  tab.root.querySelector<HTMLButtonElement>("header button.settings-toggle")!.click();
  await settle();
  expect(tab.root.querySelector('a[href="/web/index.html"]')).toBeNull();
});
afterEach(async () => {
  for (const { app } of tabs.splice(0)) await unmount(app);
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("ends the other tabs before the logout is answered, and they send nothing", async () => {
  const stop = vi.spyOn(PushDevice.prototype, "stop");
  const [own, other] = [openTab(), openTab()]; await settle();
  const hold = held(); onDelete = () => hold.promise;
  clickLogout(own); await settle();
  expect([atLogin(other), links[1]!.closed, atLogin(own)]).toEqual([true, true, false]);
  expect(stop).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledWith("/session", { method: "DELETE", keepalive: true });
  hold.release(answer({}, 204)); await settle();
  expect([atLogin(own), links[0]!.closed, deletes, Channel.posts, links.length]).toEqual([true, true, 1, 2, 2]);
  expect(stop).toHaveBeenCalledTimes(1);
});

it("stops a tab whose ticket is still on its way", async () => {
  const own = openTab(); await settle();
  const hold = held(); onTicket = () => hold.promise;
  const loading = openTab(); await settle();
  clickLogout(own); await settle();
  hold.release(ticket()); await settle();
  expect([links.length, atLogin(loading)]).toEqual([1, true]);
});

it("ends a tab that connected between the notice and the answer", async () => {
  const own = openTab(); await settle();
  const hold = held(); onDelete = () => hold.promise;
  clickLogout(own); await settle();
  const late = openTab(); await settle();
  expect(links[1]!.closed).toBe(false);
  hold.release(answer({}, 204)); await settle();
  expect([links[1]!.closed, atLogin(late)]).toEqual([true, true]);
});

it.each([
  ["no answer", () => { throw new Error("offline"); }],
  ["HTTP 500", () => answer({}, 500)],
])("a failed logout (%s) leaves a tab that logged in again alone", async (_name, outcome) => {
  const own = openTab(); await settle();
  const hold = held(); onDelete = () => hold.promise.then(outcome);
  clickLogout(own); await settle();
  const again = openTab(); await settle();
  hold.release(answer()); await settle();
  expect([links[1]!.closed, atLogin(again), atLogin(own)]).toEqual([false, false, true]);
});

it("an old ticket answer does not open a second connection after a new login", async () => {
  const own = openTab(); await settle();
  const old = held(); onTicket = () => old.promise;
  const tab = openTab(); await settle();
  clickLogout(own); await settle();
  onTicket = ticket; await submitLogin(tab);
  expect(links.length).toBe(2);
  old.release(ticket()); await settle();
  expect(links.length).toBe(2);
});

it("a tab opened with ?token= during a logout connects once its login succeeds", async () => {
  const own = openTab(); await settle();
  const hold = held(); onNew = () => hold.promise;
  history.replaceState(null, "", "/?token=t");
  const tab = openTab(); await settle();
  clickLogout(own); await settle();
  expect([atLogin(own), links.length]).toEqual([true, 1]);
  hold.release(answer()); await settle();
  expect([atLogin(tab), links.length, links[1]?.closed]).toEqual([false, 2, false]);
});

// A logout notice shows the form while the ?token= request is on its way, and
// the operator logs in there before that request is answered.
async function twoLogins(urlOutcome = answer) {
  const own = openTab(); await settle();
  const url = held(); onNew = () => url.promise.then(() => urlOutcome());
  history.replaceState(null, "", "/?token=t");
  const tab = openTab(); await settle();
  clickLogout(own); await settle();
  const form = held(); onNew = () => form.promise;
  await submitLogin(tab);
  return { tab, url, form };
}

it("a newer login replaces a ?token= login, and logout leaves no connection", async () => {
  const { tab, url, form } = await twoLogins();
  url.release(answer()); await settle();
  expect([links.length, atLogin(tab)]).toEqual([1, true]);
  form.release(answer()); await settle();
  expect([links.map((l) => l.closed), atLogin(tab)]).toEqual([[true, false], false]);
  [...Channel.open][0]!.postMessage(); await settle();
  expect([links.map((l) => l.closed), atLogin(tab)]).toEqual([[true, true], true]);
});

it.each([
  ["no answer", () => { throw new Error("offline"); }],
  ["HTTP 401", () => answer({}, 401)],
])("a replaced ?token= login that fails late (%s) does not touch the newer one", async (_name, outcome) => {
  for (const formFirst of [false, true]) {
    links.length = 0;
    const { tab, url, form } = await twoLogins(outcome);
    if (formFirst) { form.release(answer()); await settle(); }
    url.release(answer()); await settle();
    expect(tab.root.querySelector(".login-error")).toBeNull();
    if (!formFirst) { form.release(answer()); await settle(); }
    expect([links.map((l) => l.closed), atLogin(tab)]).toEqual([[true, false], false]);
  }
});

it("works without BroadcastChannel and closes the channel on unmount", async () => {
  const tab = openTab(); await settle(); expect(Channel.open.size).toBe(1);
  await unmount(tabs.pop()!.app); expect(Channel.open.size).toBe(0);
  vi.stubGlobal("BroadcastChannel", undefined);
  const own = openTab(); await settle();
  clickLogout(own); await settle();
  expect([atLogin(own), deletes]).toEqual([true, 1]); void tab;
});

it.each(["/session/refresh", "a reconnect"])("a login refused at %s says why the form is back", async (entry) => {
  const tab = openTab(); await settle();
  expect(tab.root.querySelector(".login-error")).toBeNull();
  if (entry === "a reconnect") unauthorized();
  else { onRefresh = () => answer({}, 401); openTab(); }
  await settle();
  const root = tabs.at(-1)!.root;
  expect([atLogin({ root }), root.querySelector(".login-error")?.textContent]).toEqual([true, "ログインが終了しました。もう一度ログインしてください。"]);
});
