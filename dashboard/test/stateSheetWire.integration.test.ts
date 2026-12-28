import "./isolation.setup";
// @vitest-environment jsdom
// Issue #2094: an agent ID that names an object member, from the socket to the
// state sheet. Only the WebSocket is a fake; the parsers and App are real.
import { mount, tick, unmount } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";

const ID = "__proto__";
const ROOM = { id: "lobby", name: null };
const AT = "2026-12-29T00:00:00Z";

vi.mock("../src/lib/protocol", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/protocol")>();
  return {
    ...actual,
    connectKaoiro: (...[url, handlers, options]:
      Parameters<typeof actual.connectKaoiro>) =>
      actual.connectKaoiro(url, handlers,
        { ...options, transport: FakeSocket as never }),
    fetchPersonaManifest: async () => ({ kind: "unavailable" }),
    fetchAuthMethods: async () => ({ token: true, oauth: [] }),
  };
});

/** What one server holds: who is live, who is only listed, and the sheet. */
let world: { live: boolean; report: boolean };

const row = (name: string) => ({
  version: "0", agent_id: ID, display_name: name,
  persona: { id: "ao", name, sprite_set: "ao" },
  ts: AT, type: "state_change", state: "idle", payload: {}, ext: {},
});

class FakeSocket {
  static OPEN = 1;
  readyState = 0;
  onopen: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onmessage: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  constructor(public url: string) {
    setTimeout(() => { this.readyState = 1; this.onopen?.({}); }, 0);
  }

  close(): void { this.readyState = 3; }

  send(data: unknown): void {
    if (typeof data !== "string") return;
    const [join, ref, topic, event, payload] = JSON.parse(data);
    const push = (name: string, body: object) => this.onmessage?.({
      data: JSON.stringify([null, null, "agents:lobby", name,
        { version: "0", ...body }]),
    });
    setTimeout(() => {
      this.onmessage?.({ data: JSON.stringify([join, ref, topic, "phx_reply", {
        status: "ok",
        response: { matters: "v1", state_sheet: "v1", panels: "v1" },
      }]) });
      if (event === "read_state_sheet") {
        push("state_sheet_snapshot", {
          room_id: payload.room_id, request_id: payload.request_id,
          target: "none:room:lobby",
          rows: world.report ? [{ agent_id: ID, display_name: "Reporter",
            reported_at: AT, revision: 1, reached: "reached-it", course: [] }]
            : [],
          panels: [{ agent_id: ID, reported_at: AT, revision: 1, title: "t",
            surface: {}, text: "panel-text" }],
        });
      }
      if (event !== "phx_join") return;
      push("snapshot",
        { agents: world.live ? { [ID]: row("Proto") } : {} });
      push("directory", { entries: world.live ? {} : { [ID]: {
        persona: { id: "ao", name: "Proto" }, display_name: "Proto",
        last_seen: null } } });
      push("hosts", { hosts: {} });
      push("rooms_snapshot", { rooms: [ROOM], memberships: { [ID]: "lobby" } });
      push("status_line_snapshot", { agents: { [ID]: {
        seq: 1, head: "status-head", truncated: false, bytes: 11,
        updated_at: AT } } });
      push("matters_snapshot", { matters: [] });
    }, 0);
  }
}

const App = (await import("../src/App.svelte")).default;
let component: object | null = null;

afterEach(async () => {
  if (component) await unmount(component);
  component = null;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe.each([
  ["live", true], ["only listed", false],
])("an agent named like an object member, %s", (_, live) => {
  it.each([["with a report", true], ["without one", false]])(
    "stays a member of its room %s", async (__, report) => {
      world = { live, report };
      HTMLDialogElement.prototype.showModal =
        function (this: HTMLDialogElement) { this.setAttribute("open", ""); };
      HTMLDialogElement.prototype.close =
        function (this: HTMLDialogElement) { this.removeAttribute("open"); };
      vi.stubGlobal("fetch", vi.fn(async (input: unknown) => ({
        ok: true, status: 200,
        json: async () => String(input).includes("/session/ticket")
          ? { ticket: "t", user: "one" } : {},
      })));
      Object.defineProperty(window, "matchMedia", { configurable: true,
        value: () => ({ matches: true, addEventListener: () => {},
          removeEventListener: () => {} }) });
      component = mount(App, { target: document.body });
      const button = await vi.waitFor(() => {
        const found = document.querySelector<HTMLButtonElement>(
          ".sheet-toggle");
        expect(found).not.toBeNull();
        return found!;
      });
      button.click();
      await tick();
      const sheet = () => document.querySelector(".sheet-drawer")!;
      await vi.waitFor(() =>
        expect(sheet().textContent).toContain("panel-text"));
      const frame = sheet().querySelector(".panel .meta")!;
      expect(frame.textContent).toContain(report ? "Reporter" : "Proto");
      expect(sheet().textContent).not.toContain("この部屋を離れた");
      if (report) {
        expect(sheet().querySelector(".status-line")!.textContent)
          .toContain("status-head");
      }
    });
});
