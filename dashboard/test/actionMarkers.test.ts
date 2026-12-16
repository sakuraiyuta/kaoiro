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
      .toEqual({ agentId: "a", markers: [], raisedId: undefined, requests: [] });
    expect(parseActionMarkerSnapshot({ agents: { a: [row("b")] } })?.markers.get("a"))
      .toEqual([row("b")]);
    expect(parseActionMarkerSnapshot({ agents: { a: [{ id: "ab" }] } })).toBeNull();
  });

  const permission = { kind: "permission" };
  const question = { kind: "question" };
  const recovery = { kind: "permission_recovery", engine: "grok", gate: { revision: 3 } };
  it.each([
    ["no requests field", undefined, []],
    ["every kind in the display order", [recovery, question, permission],
      [permission, question, recovery]],
    ["unknown kinds before the known ones", [
      ...Array.from({ length: 50 }, (_, i) => ({ kind: `later-${i}`, gate: {} })),
      permission, question,
    ], [permission, question]],
    ["only an unknown kind", [{ kind: "later" }], []],
    ["a repeated kind", [question, question, question], [question]],
    ["rows of another shape", [null, "permission", ["permission"], { kind: 1 }, question],
      [question]],
    ["a list that is not one", { kind: "permission" }, []],
  ])("keeps three markers and the known requests with %s", (_name, requests, kept) => {
    const markers = [row("a"), row("b"), row("c")];
    expect(parseActionMarkerChange({
      agent_id: "peer", markers, raised_id: row("c").id, requests,
    })).toEqual({ agentId: "peer", markers, raisedId: row("c").id, requests: kept });
    const snapshot = parseActionMarkerSnapshot({
      agents: { peer: markers }, requests: { peer: requests },
    });
    expect(snapshot?.markers).toEqual(new Map([["peer", markers]]));
    expect(snapshot?.requests).toEqual(new Map(kept.length ? [["peer", kept]] : []));
  });

  it("limits the agents of a snapshot after dropping unknown kinds", () => {
    const frame = (count: number, kind: string) => ({
      agents: { peer: [row("a")] },
      requests: Object.fromEntries(
        Array.from({ length: count }, (_, i) => [`host.${i}`, [{ kind }]]),
      ),
    });
    expect(parseActionMarkerSnapshot(frame(1_000, "question"))?.requests.size).toBe(1_000);
    expect(parseActionMarkerSnapshot(frame(1_001, "question"))).toBeNull();
    expect(parseActionMarkerSnapshot(frame(1_001, "later"))?.markers.size).toBe(1);
  });
});
