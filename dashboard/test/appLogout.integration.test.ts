import "./isolation.setup";
// @vitest-environment jsdom
// Issue #1879: logging out ends every tab of the browser. Each mounted App is
// one tab; the fake channel stands in for the browser's.
import { mount, tick, unmount } from "svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { KaoiroHandlers } from "../src/lib/protocol";

const links = vi.hoisted(() => [] as Array<{ closed: boolean }>);
vi.mock("../src/lib/protocol", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/protocol")>()),
  connectKaoiro: (_url: string, _handlers: KaoiroHandlers) => {
    const link = { closed: false };
    links.push(link);
    return { disconnect: () => { link.closed = true; }, reconnect: () => {}, notifyOnline: () => {} };
  },
  fetchPersonaManifest: async () => ({ kind: "unavailable" }),
  fetchAuthMethods: async () => ({ token: true, oauth: [] }),
}));
const App = (await import("../src/App.svelte")).default;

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
function held() {
  let release!: (a: Answer) => void;
  const promise = new Promise<Answer>((r) => { release = r; });
  return { promise, release };
}

beforeEach(() => {
  links.length = 0; Channel.open.clear(); Channel.posts = 0; deletes = 0;
  onTicket = ticket; onDelete = () => answer({}, 204); onNew = answer;
  vi.stubGlobal("BroadcastChannel", Channel);
  vi.stubGlobal("confirm", () => true);
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: { method?: string }) => {
    if (init?.method === "DELETE") { deletes++; return onDelete(); }
    if (String(input) === "/session/new") return onNew();
    return String(input).includes("/session/ticket") ? onTicket() : answer();
  }));
  Object.defineProperty(window, "matchMedia", { configurable: true, value: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }) });
});
afterEach(async () => {
  for (const { app } of tabs.splice(0)) await unmount(app);
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

it("ends the other tabs before the logout is answered, and they send nothing", async () => {
  const [own, other] = [openTab(), openTab()]; await settle();
  const hold = held(); onDelete = () => hold.promise;
  clickLogout(own); await settle();
  expect([atLogin(other), links[1]!.closed, atLogin(own)]).toEqual([true, true, false]);
  hold.release(answer({}, 204)); await settle();
  expect([atLogin(own), links[0]!.closed, deletes, Channel.posts, links.length]).toEqual([true, true, 1, 2, 2]);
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
  onTicket = ticket;
  const input = tab.root.querySelector<HTMLInputElement>('input[type="password"]')!;
  input.value = "token"; input.dispatchEvent(new Event("input", { bubbles: true })); await tick();
  tab.root.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); await settle();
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

it("works without BroadcastChannel and closes the channel on unmount", async () => {
  const tab = openTab(); await settle(); expect(Channel.open.size).toBe(1);
  await unmount(tabs.pop()!.app); expect(Channel.open.size).toBe(0);
  vi.stubGlobal("BroadcastChannel", undefined);
  const own = openTab(); await settle();
  clickLogout(own); await settle();
  expect([atLogin(own), deletes]).toEqual([true, 1]); void tab;
});
