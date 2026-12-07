import "../../../scripts/test/fixtures/test-isolation.mjs";
import { describe, expect, it } from "vitest";
import {
  STATE_CHANGE_REFRESH_MS,
  StateChangeDedup,
  canonicalJson,
  stateChangeKey,
  type Envelope,
} from "../src/index.js";

function envelope(overrides: Partial<Envelope> = {}): Envelope {
  return {
    version: "0",
    agent_id: "a1",
    persona: { id: "p", name: "P", sprite_set: "p" },
    display_name: "P",
    ts: "2026-12-07T00:00:00.000Z",
    type: "state_change",
    state: "thinking",
    payload: {},
    ext: { engine: "codex", permission: { sandbox: "read-only" } },
    ...overrides,
  };
}

describe("canonicalJson", () => {
  it("ignores object key order recursively while preserving array order", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [1, { z: 1, y: 2 }] } })).toBe(
      canonicalJson({ a: { c: [1, { y: 2, z: 1 }], d: 2 }, b: 1 }),
    );
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
    expect(canonicalJson({ a: 1 })).not.toBe(canonicalJson({ a: 2 }));
    expect(canonicalJson({ a: "1" })).not.toBe(canonicalJson({ a: 1 }));
  });

  it("gives the same string for an object built with conditional keys in either order", () => {
    const build = (first: boolean, second: boolean) => ({
      ...(first ? { alpha: 1 } : {}),
      ...(second ? { beta: 2 } : {}),
    });
    const reversed = { beta: 2, alpha: 1 };
    expect(canonicalJson(build(true, true))).toBe(canonicalJson(reversed));
  });

  it("drops undefined object properties and encodes undefined array elements as null", () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
    expect(canonicalJson([undefined])).toBe("[null]");
  });
});

describe("stateChangeKey", () => {
  it("ignores ts and object key order in ext", () => {
    expect(stateChangeKey(envelope({ ts: "2026-12-07T01:00:00.000Z" }))).toBe(
      stateChangeKey(envelope()),
    );
    expect(
      stateChangeKey(
        envelope({ ext: { permission: { sandbox: "read-only" }, engine: "codex" } }),
      ),
    ).toBe(stateChangeKey(envelope()));
  });

  it("changes when state, ext, or header fields differ", () => {
    expect(stateChangeKey(envelope({ state: "tool_running" }))).not.toBe(
      stateChangeKey(envelope()),
    );
    expect(stateChangeKey(envelope({ display_name: "Q" }))).not.toBe(
      stateChangeKey(envelope()),
    );
    expect(
      stateChangeKey(envelope({ ext: { engine: "codex", permission: { sandbox: "workspace-write" } } })),
    ).not.toBe(stateChangeKey(envelope()));
  });
});

describe("StateChangeDedup", () => {
  it("suppresses identical envelopes before the refresh interval and re-publishes at or after it", () => {
    const dedup = new StateChangeDedup();
    const t0 = 1_000_000;
    const env = envelope();

    expect(dedup.shouldPublish(env, t0)).toBe(true);
    expect(dedup.shouldPublish(env, t0 + STATE_CHANGE_REFRESH_MS - 1)).toBe(false);
    expect(dedup.shouldPublish(env, t0 + STATE_CHANGE_REFRESH_MS)).toBe(true);

    // Timer resets after the refresh publish.
    expect(dedup.shouldPublish(env, t0 + STATE_CHANGE_REFRESH_MS * 2 - 1)).toBe(false);
    expect(dedup.shouldPublish(env, t0 + STATE_CHANGE_REFRESH_MS * 2)).toBe(true);
  });

  it("always publishes when forced even within the refresh interval and resets the refresh timer", () => {
    const dedup = new StateChangeDedup();
    const t0 = 1_000_000;
    const tForced = t0 + 10_000;
    const env = envelope();

    expect(dedup.shouldPublish(env, t0)).toBe(true);
    expect(dedup.shouldPublish(env, tForced, true)).toBe(true);

    // Refresh interval is measured from the forced publish, not t0.
    expect(dedup.shouldPublish(env, tForced + STATE_CHANGE_REFRESH_MS - 1)).toBe(false);
    expect(dedup.shouldPublish(env, tForced + STATE_CHANGE_REFRESH_MS)).toBe(true);
  });
});
