import "../../../scripts/test/fixtures/test-isolation.mjs";
import { describe, expect, it } from "vitest";
import { canonicalJson, stateChangeKey, type Envelope } from "../src/index.js";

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
