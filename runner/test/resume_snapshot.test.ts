import "../../scripts/test/fixtures/test-isolation.mjs";
// Unit tests for the resume snapshot validate + apply helpers
// (ADR-0014 F1 追補, resume-privilege-restoration).

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { EngineKind } from "@kaoiro/protocol";
import type { ParsedSpawn } from "../src/supervisor.js";
import {
  applyResumeSnapshot,
  validateResolvedSnapshot,
} from "../src/resume_snapshot.js";

const persona = { id: "p", name: "p", sprite_set: "s" } as const;

function makeParsed(engine: EngineKind = "codex"): ParsedSpawn {
  return { persona, displayName: "p", cwd: "/w", engine };
}

describe("validateResolvedSnapshot (藤 D2 read-side sanitize)", () => {
  test("完全に有効な 8 field は全て保持される", () => {
    const result = validateResolvedSnapshot({
      model: "gpt-5",
      model_source: "config",
      effort: "high",
      effort_source: "launch",
      permission_mode: "bypassPermissions",
      sandbox: "danger-full-access",
      network_access: true,
      approval: "local",
    });
    expect(result).toEqual({
      model: "gpt-5",
      model_source: "config",
      effort: "high",
      effort_source: "launch",
      permission_mode: "bypassPermissions",
      sandbox: "danger-full-access",
      network_access: true,
      approval: "local",
    });
  });

  test("malformed approval (on-failure 含む) は drop", () => {
    const warn = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(validateResolvedSnapshot({ approval: "on-failure" })).toEqual({});
    expect(validateResolvedSnapshot({ approval: "hacked" })).toEqual({});
    warn.mockRestore();
  });

  test("非 object は null (defensive drop)", () => {
    expect(validateResolvedSnapshot(undefined)).toBeNull();
    expect(validateResolvedSnapshot(null)).toBeNull();
    expect(validateResolvedSnapshot("string")).toBeNull();
    expect(validateResolvedSnapshot(42)).toBeNull();
    expect(validateResolvedSnapshot([1, 2])).toBeNull();
  });

  test("malformed sandbox は drop、他 field は保持", () => {
    const warn = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const result = validateResolvedSnapshot({
      sandbox: "hacked",
      permission_mode: "plan",
    });
    expect(result).toEqual({ permission_mode: "plan" });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("dropped invalid field"),
    );
    warn.mockRestore();
  });

  test("malformed permission_mode は drop", () => {
    const warn = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const result = validateResolvedSnapshot({ permission_mode: "GodMode" });
    expect(result).toEqual({});
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  test("network_access 非 boolean は drop", () => {
    const warn = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const result = validateResolvedSnapshot({ network_access: 1 });
    expect(result).toEqual({});
    warn.mockRestore();
  });

  test("network_access=false explicit は保持 (truthy 判定禁止 pin)", () => {
    const result = validateResolvedSnapshot({
      network_access: false,
      sandbox: "workspace-write",
    });
    expect(result).toEqual({
      network_access: false,
      sandbox: "workspace-write",
    });
  });

  test("unknown key は drop、known は保持", () => {
    const warn = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const result = validateResolvedSnapshot({
      model: "gpt-5",
      foo: "bar",
      __proto__: "danger",
    });
    expect(result).toEqual({ model: "gpt-5" });
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  test("empty string model / effort は drop", () => {
    const warn = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(validateResolvedSnapshot({ model: "" })).toEqual({});
    expect(validateResolvedSnapshot({ effort: "" })).toEqual({});
    warn.mockRestore();
  });

  test("malformed model_source は drop", () => {
    const warn = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(validateResolvedSnapshot({ model_source: "guess" })).toEqual({});
    warn.mockRestore();
  });
});

describe("applyResumeSnapshot (藤 D1/D2 engine-aware apply)", () => {
  test("snapshot が null なら no-op (fresh spawn / crash-restart / rollback)", () => {
    const parsed = { ...makeParsed(), sandbox: "read-only" as const };
    const next = applyResumeSnapshot(parsed, null, "codex");
    expect(next).toEqual(parsed);
    // Reference-equality is not required; identity is not part of the contract.
  });

  test("snapshot が undefined なら no-op", () => {
    const parsed = makeParsed();
    const next = applyResumeSnapshot(parsed, undefined, "codex");
    expect(next).toEqual(parsed);
  });

  // Grok work unit 3a (issue #644): the five pair cases for the grok engine,
  // with the permission pair applied beside them.
  describe("engine=grok", () => {
    const grok = (snapshot: Parameters<typeof applyResumeSnapshot>[1]) =>
      applyResumeSnapshot({ ...makeParsed("grok"), model: "stale", modelSource: "launch" }, snapshot, "grok");

    test("applies sandbox and network_access", () => {
      const next = grok({ sandbox: "read-only", network_access: false });
      expect(next.sandbox).toBe("read-only");
      expect(next.networkAccess).toBe(false);
    });
    test("case 1: no pair clears the model", () => {
      const next = grok({ sandbox: "workspace-write" });
      expect(next.model).toBeUndefined();
      expect(next.modelSource).toBeUndefined();
    });
    test("case 2: a default-source pair is not pinned", () => {
      const next = grok({ model: "grok-4.6", model_source: "default", effort: "low", effort_source: "default" });
      expect(next.model).toBeUndefined();
      expect(next.effort).toBeUndefined();
    });
    test.each(["launch", "env", "config"] as const)("case 3: an explicit %s source is kept", (source) => {
      const next = grok({ model: "grok-4.6", model_source: source, effort: "low", effort_source: source });
      expect(next).toMatchObject({ model: "grok-4.6", modelSource: source, effort: "low", effortSource: source });
    });
    test("case 4: a legacy value without a source becomes config", () => {
      const next = grok({ model: "grok-4.6", effort: "low" });
      expect(next).toMatchObject({ model: "grok-4.6", modelSource: "config", effort: "low", effortSource: "config" });
    });
    test("case 5: a source without a value is dropped", () => {
      const next = grok({ model_source: "env" });
      expect(next.model).toBeUndefined();
      expect(next.modelSource).toBeUndefined();
    });
  });

  describe("engine=codex", () => {
    test("snapshot.sandbox / network_access を parsed に上書き", () => {
      const parsed: ParsedSpawn = {
        ...makeParsed("codex"),
        sandbox: "read-only",
        networkAccess: false,
      };
      const next = applyResumeSnapshot(
        parsed,
        {
          sandbox: "danger-full-access",
          network_access: true,
          permission_mode: "plan",
        },
        "codex",
      );
      expect(next.sandbox).toBe("danger-full-access");
      expect(next.networkAccess).toBe(true);
      // Claude 用 permission_mode は Codex では apply しない。
      expect(next.permissionMode).toBeUndefined();
    });

    test("snapshot.sandbox absent → safe default workspace-write に降格", () => {
      const parsed: ParsedSpawn = {
        ...makeParsed("codex"),
        sandbox: "danger-full-access",
      };
      const next = applyResumeSnapshot(
        parsed,
        { network_access: true },
        "codex",
      );
      expect(next.sandbox).toBe("workspace-write");
      // 旧 danger 値保持禁止 (D2)。
    });

    test("snapshot.network_access absent → safe default false に降格", () => {
      const parsed: ParsedSpawn = {
        ...makeParsed("codex"),
        networkAccess: true,
      };
      const next = applyResumeSnapshot(
        parsed,
        { sandbox: "workspace-write" },
        "codex",
      );
      expect(next.networkAccess).toBe(false);
    });

    test("orphan network true without a sandbox stays true", () => {
      const next = applyResumeSnapshot(
        { ...makeParsed("codex"), networkAccess: false },
        { network_access: true },
        "codex",
      );
      expect(next.sandbox).toBe("workspace-write");
      expect(next.networkAccess).toBe(true);
    });

    test("snapshot.network_access=false explicit は保持 (truthy-drop 禁止 pin)", () => {
      const parsed: ParsedSpawn = {
        ...makeParsed("codex"),
        networkAccess: true,
      };
      const next = applyResumeSnapshot(
        parsed,
        { sandbox: "workspace-write", network_access: false },
        "codex",
      );
      expect(next.networkAccess).toBe(false);
    });

    test("空 snapshot {} → 両 field とも safe default に降格", () => {
      const parsed: ParsedSpawn = {
        ...makeParsed("codex"),
        sandbox: "danger-full-access",
        networkAccess: true,
      };
      const next = applyResumeSnapshot(parsed, {}, "codex");
      expect(next.sandbox).toBe("workspace-write");
      expect(next.networkAccess).toBe(false);
    });
  });

  describe("engine=claude-code", () => {
    test("snapshot.permission_mode を parsed に上書き", () => {
      const parsed: ParsedSpawn = {
        ...makeParsed("claude-code"),
        permissionMode: "plan",
      };
      const next = applyResumeSnapshot(
        parsed,
        {
          permission_mode: "bypassPermissions",
          // Claude で sandbox は permission_mode 写像。apply 対象外だが
          // sanitized snapshot には保持されている (D4)。
          sandbox: "danger-full-access",
          network_access: true,
        },
        "claude-code",
      );
      expect(next.permissionMode).toBe("bypassPermissions");
      // sandbox / networkAccess は Claude では apply しない。
      expect(next.sandbox).toBeUndefined();
      expect(next.networkAccess).toBeUndefined();
    });

    test("snapshot.permission_mode absent → safe default に降格", () => {
      const parsed: ParsedSpawn = {
        ...makeParsed("claude-code"),
        permissionMode: "bypassPermissions",
      };
      const next = applyResumeSnapshot(
        parsed,
        { sandbox: "workspace-write" },
        "claude-code",
      );
      expect(next.permissionMode).toBe("default");
    });
  });

  describe("engine=antigravity (ADR-0057 F4c)", () => {
    test("snapshot.sandbox / network_access / approval を parsed に上書き", () => {
      const parsed: ParsedSpawn = {
        ...makeParsed("antigravity"),
        sandbox: "read-only",
        networkAccess: false,
        approval: "untrusted",
      };
      const next = applyResumeSnapshot(
        parsed,
        {
          sandbox: "danger-full-access",
          network_access: true,
          approval: "local",
        },
        "antigravity",
      );
      expect(next.sandbox).toBe("danger-full-access");
      expect(next.networkAccess).toBe(true);
      expect(next.approval).toBe("local");
    });

    test("snapshot.approval absent → safe default on-request に降格", () => {
      const parsed: ParsedSpawn = {
        ...makeParsed("antigravity"),
        approval: "never",
      };
      const next = applyResumeSnapshot(
        parsed,
        { sandbox: "workspace-write", network_access: false },
        "antigravity",
      );
      expect(next.approval).toBe("on-request");
    });

    test("snapshot.approval='on-failure' (stale/不正値) → safe default on-request に降格", () => {
      // ADR-0057 F4c: この engine は on-failure を spawn 時に reject する。
      // resume 再適用でも "danger 値を保持しない" (D2) と同じ扱いにする。
      const parsed: ParsedSpawn = {
        ...makeParsed("antigravity"),
        approval: "on-request",
      };
      const next = applyResumeSnapshot(
        parsed,
        {
          sandbox: "workspace-write",
          network_access: false,
          approval: "on-failure" as never,
        },
        "antigravity",
      );
      expect(next.approval).toBe("on-request");
    });

    test.each([
      ["absent", {}],
      ["invalid", { sandbox: "nope" as never }],
    ] as const)("orphan network true with %s sandbox stays false", (_label, extra) => {
      const next = applyResumeSnapshot(
        { ...makeParsed("antigravity"), networkAccess: true },
        { ...extra, network_access: true },
        "antigravity",
      );
      expect(next.networkAccess).toBe(false);
    });

    test("空 snapshot {} → sandbox/networkAccess/approval とも safe default に降格", () => {
      const parsed: ParsedSpawn = {
        ...makeParsed("antigravity"),
        sandbox: "danger-full-access",
        networkAccess: true,
        approval: "never",
      };
      const next = applyResumeSnapshot(parsed, {}, "antigravity");
      expect(next.sandbox).toBe("workspace-write");
      expect(next.networkAccess).toBe(false);
      expect(next.approval).toBe("on-request");
    });
  });

  describe("P1 pair-aware apply (phase-23、両 engine 対象)", () => {
    describe("Case 3: value + explicit source は preserve", () => {
      test("codex", () => {
        const next = applyResumeSnapshot(
          makeParsed("codex"),
          {
            model: "gpt-5.6-sol",
            model_source: "launch",
            effort: "high",
            effort_source: "config",
          },
          "codex",
        );
        expect(next.model).toBe("gpt-5.6-sol");
        expect(next.modelSource).toBe("launch");
        expect(next.effort).toBe("high");
        expect(next.effortSource).toBe("config");
      });

      test("claude-code", () => {
        const next = applyResumeSnapshot(
          makeParsed("claude-code"),
          {
            model: "opus[1m]",
            model_source: "launch",
            effort: "medium",
            effort_source: "env",
          },
          "claude-code",
        );
        expect(next.model).toBe("opus[1m]");
        expect(next.modelSource).toBe("launch");
        expect(next.effort).toBe("medium");
        expect(next.effortSource).toBe("env");
      });
    });

    test("Case 1: both absent → 両 field とも unset", () => {
      const parsed: ParsedSpawn = {
        ...makeParsed("codex"),
        model: "stale",
        modelSource: "launch",
        effort: "stale",
        effortSource: "launch",
      };
      const next = applyResumeSnapshot(parsed, {}, "codex");
      expect(next.model).toBeUndefined();
      expect(next.modelSource).toBeUndefined();
      expect(next.effort).toBeUndefined();
      expect(next.effortSource).toBeUndefined();
    });

    test("Case 2: value + source=default → SDK 委任で unset", () => {
      const parsed: ParsedSpawn = {
        ...makeParsed("codex"),
        model: "old",
        modelSource: "launch",
      };
      const next = applyResumeSnapshot(
        parsed,
        {
          model: "gpt-5.6-terra",
          model_source: "default",
          effort: "medium",
          effort_source: "default",
        },
        "codex",
      );
      // default source は explicit pin にならない — SDK 側 default に委任。
      expect(next.model).toBeUndefined();
      expect(next.modelSource).toBeUndefined();
      expect(next.effort).toBeUndefined();
      expect(next.effortSource).toBeUndefined();
    });

    test("Case 4: legacy (value only, source absent) → source=config", () => {
      const next = applyResumeSnapshot(
        makeParsed("codex"),
        { model: "gpt-5.5", effort: "low" },
        "codex",
      );
      expect(next.model).toBe("gpt-5.5");
      expect(next.modelSource).toBe("config");
      expect(next.effort).toBe("low");
      expect(next.effortSource).toBe("config");
    });

    test("Case 5: source only, value absent → 両 unset + stderr warn", () => {
      const warn = vi
        .spyOn(process.stderr, "write")
        .mockImplementation(() => true);
      const parsed: ParsedSpawn = {
        ...makeParsed("codex"),
        model: "stale",
        modelSource: "launch",
      };
      const next = applyResumeSnapshot(
        parsed,
        { model_source: "config", effort_source: "env" },
        "codex",
      );
      expect(next.model).toBeUndefined();
      expect(next.modelSource).toBeUndefined();
      expect(next.effort).toBeUndefined();
      expect(next.effortSource).toBeUndefined();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("dropped source-only pair"),
      );
      warn.mockRestore();
    });

    test("model / effort ペアは独立に評価される (mix)", () => {
      // model は Case 3、effort は Case 2 (default → 委任) を同時 apply。
      const next = applyResumeSnapshot(
        makeParsed("codex"),
        {
          model: "gpt-5.6-sol",
          model_source: "launch",
          effort: "medium",
          effort_source: "default",
        },
        "codex",
      );
      expect(next.model).toBe("gpt-5.6-sol");
      expect(next.modelSource).toBe("launch");
      expect(next.effort).toBeUndefined();
      expect(next.effortSource).toBeUndefined();
    });

    test("P0 (sandbox / permission_mode) と P1 pair は同時に反映される", () => {
      const parsed: ParsedSpawn = {
        ...makeParsed("codex"),
        sandbox: "read-only",
        networkAccess: false,
      };
      const next = applyResumeSnapshot(
        parsed,
        {
          sandbox: "danger-full-access",
          network_access: true,
          model: "gpt-5.6-terra",
          model_source: "config",
        },
        "codex",
      );
      expect(next.sandbox).toBe("danger-full-access");
      expect(next.networkAccess).toBe(true);
      expect(next.model).toBe("gpt-5.6-terra");
      expect(next.modelSource).toBe("config");
    });
  });

  describe("issue #442 cross-language persisted snapshot fixture binding", () => {
    const fixturePath = path.resolve(__dirname, "fixtures/issue-442-persisted-snapshot.json");

    test("実 server が永続化した snapshot fixture を消費して effort pair を復元する (issue #442)", () => {
      const raw = fs.readFileSync(fixturePath, "utf8");
      const sha = crypto.createHash("sha256").update(raw).digest("hex");
      // SHA-256 drift check (pinned to server output)
      expect(sha).toBe("eb2b8b431d442f626b5647ebb0a2a478ea42a9c4394768880031fdcfc480b233");

      const snapshot = JSON.parse(raw);
      expect(snapshot.effort).toBe("high");
      expect(snapshot.effort_source).toBe("launch");

      const parsed: ParsedSpawn = {
        ...makeParsed("codex"),
      };

      const applied = applyResumeSnapshot(parsed, snapshot, "codex");
      // Explicit pick restored as a pin
      expect(applied.effort).toBe("high");
      expect(applied.effortSource).toBe("launch");
      expect(applied.model).toBe("gpt-5");
      expect(applied.modelSource).toBe("launch");
      expect(applied.sandbox).toBe("danger-full-access");
      expect(applied.networkAccess).toBe(true);
    });

    test("default source の場合は pin せず model 既定に委任する (operator decision, negative control)", () => {
      const raw = fs.readFileSync(fixturePath, "utf8");
      const snapshot = JSON.parse(raw);
      snapshot.effort_source = "default";

      const parsed: ParsedSpawn = {
        ...makeParsed("codex"),
      };

      const applied = applyResumeSnapshot(parsed, snapshot, "codex");
      // Default source drops effort (Case 2), delegating to model default
      expect(applied.effort).toBeUndefined();
      expect(applied.effortSource).toBeUndefined();
      expect(applied.model).toBe("gpt-5");
      expect(applied.modelSource).toBe("launch");
    });
  });
});
