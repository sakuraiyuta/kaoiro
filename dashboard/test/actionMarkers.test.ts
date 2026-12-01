import "./isolation.setup";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ActionMarkerAlerts,
  parseActionMarkerChange,
  parseActionMarkerSnapshot,
} from "../src/lib/actionMarkers";
import { notifyActionMarker, notifyWait, soundUrlFor } from "../src/lib/notify";
import type { Envelope } from "../src/lib/protocol";

const row = (letter: string) => ({
  id: letter.repeat(22), reason: "manual work", updated_at: "2026-12-02T00:00:00Z",
});

afterEach(() => vi.unstubAllGlobals());

describe("marker alerts", () => {
  it("silences restored and duplicate IDs and rate-limits only the same peer", () => {
    const alerts = new ActionMarkerAlerts();
    alerts.seed([[row("a")]]);
    expect(alerts.attempt("one", row("a").id, [], 0)).toBe(false);
    expect(alerts.attempt("one", row("b").id, [], 0)).toBe(true);
    expect(alerts.attempt("one", row("c").id, [], 9_999)).toBe(false);
    expect(alerts.attempt("two", row("d").id, [], 9_999)).toBe(true);
    expect(alerts.attempt("one", row("c").id, [], 10_000)).toBe(false);
    expect(alerts.attempt("one", row("e").id, [], 10_000)).toBe(true);
    alerts.resetConnection();
    expect(alerts.attempt("one", row("f").id, [], 10_001)).toBe(false);
    alerts.resetSession();
    expect(alerts.attempt("one", row("f").id, [], 10_001)).toBe(true);
  });

  it.each([true, false])("coexists with the wait cue, marker first %s", (first) => {
    const shown = new Map<string, { title: string; body: string | undefined }>();
    const sounds: string[] = [];
    vi.stubGlobal("Notification", class {
      static permission = "granted";
      constructor(title: string, options: NotificationOptions) {
        shown.set(options.tag!, { title, body: options.body });
      }
    });
    vi.stubGlobal("Audio", class {
      constructor(url: string) { sounds.push(url); }
      play() { return Promise.resolve(); }
    });
    const marker = () => notifyActionMarker("agent", row("a").id, "Peer",
      "Action needed", () => true);
    const wait = () => notifyWait({
      agent_id: "agent", state: "waiting_permission", display_name: "Peer",
    } as Envelope);
    for (const call of first ? [marker, wait] : [wait, marker]) call();
    expect(shown.get("kaoiro:agent")?.body).toBe("permission?");
    expect(shown.get("kaoiro:action-needed:agent:" + row("a").id)).toEqual({
      title: "Peer", body: "Action needed",
    });
    expect(sounds).toContain(soundUrlFor("waiting_input"));
    expect(sounds).toContain(soundUrlFor("waiting_permission"));
  });

  it("honors denied browser permission independently of sound", () => {
    const show = vi.fn();
    const play = vi.fn(() => Promise.reject(new Error("autoplay")));
    vi.stubGlobal("Notification", Object.assign(function () { show(); },
      { permission: "denied" }));
    vi.stubGlobal("Audio", class { play = play; });
    notifyActionMarker("agent", row("a").id, "Peer", "Action needed", () => true);
    expect(show).not.toHaveBeenCalled();
    expect(play).toHaveBeenCalledOnce();
  });
});

describe("marker frames", () => {
  it("accepts an empty delete bucket and ignores unknown raise IDs", () => {
    expect(parseActionMarkerChange({ agent_id: "a", markers: [], raised_id: "x" }))
      .toEqual({ agentId: "a", markers: [], raisedId: undefined });
    expect(parseActionMarkerSnapshot({ agents: { a: [row("b")] } })?.get("a"))
      .toEqual([row("b")]);
    expect(parseActionMarkerSnapshot({ agents: { a: [{ id: "ab" }] } })).toBeNull();
  });
});
