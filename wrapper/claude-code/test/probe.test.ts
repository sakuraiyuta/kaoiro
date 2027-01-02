import "../../../scripts/test/fixtures/test-isolation.mjs";
// projectModel (src/probe.ts) の ModelInfo -> ProbeModel 射影を pin する。
// resolved_model は read-only metadata なので「SDK が報告したときだけ載る /
// 欠落時は property 自体 absent」を両方向で固定する (ADR-0037 追補)。

import { describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { projectCommand, projectModel, runProbe } from "../src/probe.js";
import type { query } from "@anthropic-ai/claude-agent-sdk";

describe("projectModel", () => {
  it("resolvedModel を resolved_model に透過する", () => {
    const out = projectModel({
      value: "sonnet",
      displayName: "Sonnet",
      description: "",
      resolvedModel: "claude-sonnet-5",
      supportedEffortLevels: ["low", "medium"],
    });
    expect(out?.resolved_model).toBe("claude-sonnet-5");
    expect(out?.effort_levels).toEqual(["low", "medium"]);
  });

  it("resolvedModel 欠落時は resolved_model を生やさない (absent = unknown)", () => {
    const out = projectModel({
      value: "sonnet",
      displayName: "Sonnet",
      description: "",
    });
    expect(out).not.toBeNull();
    expect("resolved_model" in out!).toBe(false);
    // 欠落行の wire 形状は field 追加前と完全一致する。
    expect(out).toEqual({
      value: "sonnet",
      display_name: "Sonnet",
      description: "",
    });
  });

  it("resolvedModel が空文字なら載せない (空/null を入れない不変条件)", () => {
    const out = projectModel({
      value: "sonnet",
      displayName: "Sonnet",
      description: "",
      resolvedModel: "",
    });
    expect("resolved_model" in out!).toBe(false);
  });

  it("resolvedModel が string 以外なら載せない", () => {
    const out = projectModel({
      value: "sonnet",
      displayName: "Sonnet",
      description: "",
      resolvedModel: 42,
    });
    expect("resolved_model" in out!).toBe(false);
  });
});

describe("projectCommand", () => {
  it("aliases にコロン付きのプレフィックスがあればそちらを優先する (issue #424)", () => {
    const out = projectCommand({
      name: "built-in-browser",
      description: "in-app browser",
      aliases: ["anthropic-skills:built-in-browser"],
    });
    expect(out).toBe("anthropic-skills:built-in-browser");
  });

  it("aliases にコロン付きが無ければ name を返す", () => {
    const out = projectCommand({
      name: "code-review",
      description: "review diff",
      aliases: ["review"],
    });
    expect(out).toBe("code-review");
  });

  it("aliases が空または未定義なら name を返す", () => {
    expect(
      projectCommand({
        name: "my-commit",
        description: "",
      }),
    ).toBe("my-commit");
    expect(
      projectCommand({
        name: "clear",
        description: "",
        aliases: [],
      }),
    ).toBe("clear");
  });

  it("name が無効またはオブジェクトでないなら null を返す", () => {
    expect(projectCommand(null)).toBeNull();
    expect(projectCommand("not-object")).toBeNull();
    expect(projectCommand({ name: "" })).toBeNull();
    expect(projectCommand({ name: 123 })).toBeNull();
  });
});

describe("optional usage probe", () => {
  it("passes an explicit engine path to the SDK", async () => {
    const queryFn = vi.fn((_input: unknown) => ({
      initializationResult: async () => ({ models: [{ value: "sonnet" }] }),
      close: () => {},
    }));
    await runProbe(["--engine-executable", "/engine/claude"], queryFn as never, () => {});
    expect(queryFn.mock.calls[0]![0]).toMatchObject({
      options: { pathToClaudeCodeExecutable: "/engine/claude" },
    });
  });

  it("uses an isolated cwd and minimal SDK options", async () => {
    let options: Record<string, unknown> | undefined;
    const fakeQuery = ((input: { options: Record<string, unknown> }) => {
      options = input.options;
      expect(existsSync(options.cwd as string)).toBe(true);
      return {
        initializationResult: async () => ({ models: [{ value: "sonnet", displayName: "Sonnet" }] }),
        close: () => {},
      };
    }) as unknown as typeof query;
    expect(await runProbe([], fakeQuery, () => {})).toBe(0);
    expect(options?.cwd).not.toBe(process.cwd());
    expect((options?.cwd as string).startsWith(`${tmpdir()}${sep}`)).toBe(true);
    expect(options).toMatchObject({ mcpServers: {}, tools: [], allowedTools: [], disallowedTools: [], agents: {} });
    for (const key of ["hooks", "systemPrompt", "canUseTool", "plugins"]) {
      expect(options).not.toHaveProperty(key);
    }
  });

  it("keeps the runner catalog output unchanged without --usage", async () => {
    const usage = vi.fn();
    const fakeQuery = (() => ({
      initializationResult: async () => ({ models: [{ value: "sonnet", displayName: "Sonnet" }] }),
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: usage,
      close: () => {},
    })) as unknown as typeof query;
    const emitted: unknown[] = [];
    expect(await runProbe([], fakeQuery, (result) => emitted.push(result))).toBe(0);
    expect(usage).not.toHaveBeenCalled();
    expect(emitted).toMatchObject([{ ok: true, models: [{ value: "sonnet" }], source: "init" }]);
    expect(emitted[0]).not.toHaveProperty("rate_limits");
  });

  it("reports a scoped-only usage reply (issue #1090)", async () => {
    const usage = vi.fn(async () => ({
      rate_limits_available: true,
      rate_limits: {
        five_hour: null,
        seven_day: null,
        model_scoped: [
          { display_name: "Fable", utilization: 6, resets_at: "2026-12-14T00:00:00Z", extra: 1 },
          null,
        ],
      },
    }));
    const fakeQuery = (() => ({
      initializationResult: async () => ({ models: [{ value: "sonnet", displayName: "Sonnet" }] }),
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: usage,
      close: () => {},
    })) as unknown as typeof query;
    const emitted: unknown[] = [];
    expect(await runProbe(["--usage"], fakeQuery, (result) => emitted.push(result))).toBe(0);
    expect(usage).toHaveBeenCalledWith({ skipBehaviors: true });
    expect((emitted[0] as { rate_limits?: unknown }).rate_limits).toEqual({
      five_hour: null,
      seven_day: null,
      model_scoped: [{ display_name: "Fable", utilization: 6, resets_at: "2026-12-14T00:00:00Z" }],
    });
  });

  const week = { utilization: 0, resets_at: null };
  it.each([
    ["not_offered", async () => ({ rate_limits_available: false, rate_limits: null })],
    // The form of an HTTP 429 (issue #2246).
    ["no_data", async () => ({ rate_limits_available: true, rate_limits: null })],
    ["no_data", async () => ({ rate_limits: null })],
    ["no_window", async () => ({ rate_limits_available: true, rate_limits: { five_hour: null } })],
    ["error", async () => { throw new Error("MARKER"); }],
    ["timeout", () => new Promise(() => {})],
    [undefined, async () => ({ rate_limits_available: true, rate_limits: { seven_day: week } })],
  ])("tells why a usage reply has no limits: %s", async (gap, usage) => {
    const fakeQuery = (() => ({
      initializationResult: async () => ({ models: [{ value: "sonnet", displayName: "Sonnet" }] }),
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: usage,
      close: () => {},
    })) as unknown as typeof query;
    const emitted: { usage_gap?: string; rate_limits?: unknown }[] = [];
    await runProbe(["--usage"], fakeQuery, (result) => emitted.push(result), 5);
    expect(emitted[0]!.usage_gap).toBe(gap);
    expect(emitted[0]!.rate_limits).toEqual(gap === undefined ? { seven_day: week } : undefined);
    expect(JSON.stringify(emitted)).not.toContain("MARKER");
  });

  it("reports the catalog when /usage times out", async () => {
    let closed = false;
    const fakeQuery = (() => ({
      initializationResult: async () => ({ models: [{ value: "sonnet", displayName: "Sonnet" }] }),
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: () => new Promise(() => {}),
      close: () => { closed = true; },
    })) as unknown as typeof query;
    const emitted: unknown[] = [];
    const code = await runProbe(["--usage"], fakeQuery, (result) => emitted.push(result), 5);
    expect(code).toBe(0);
    expect(emitted).toMatchObject([{ ok: true, models: [{ value: "sonnet" }] }]);
    expect(emitted[0]).not.toHaveProperty("rate_limits");
    expect(closed).toBe(true);
  });

  it("initializationResult の commands を射影して出力に含める (issue #424)", async () => {
    const fakeQuery = (() => ({
      initializationResult: async () => ({
        models: [{ value: "sonnet", displayName: "Sonnet" }],
        commands: [
          { name: "clear" },
          { name: "built-in-browser", aliases: ["anthropic-skills:built-in-browser"] },
        ],
      }),
      close: () => {},
    })) as unknown as typeof query;
    const emitted: any[] = [];
    const code = await runProbe([], fakeQuery, (result) => emitted.push(result));
    expect(code).toBe(0);
    expect(emitted[0].commands).toEqual(["clear", "anthropic-skills:built-in-browser"]);
  });
});


it("the internal cwd argument leaves deletion to its launcher", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "probe-owned-cwd-"));
  try {
    const queryFn = vi.fn((_options: unknown) => ({
      initializationResult: async () => ({
      models: [{ value: "default", displayName: "Default" }],
    }), close: () => {} }));
    await runProbe(["--probe-cwd", cwd], queryFn as never, () => {});
    const call = queryFn.mock.calls[0]![0] as {options: {cwd: string}};
    expect(call.options.cwd).toBe(cwd);
    expect(existsSync(cwd)).toBe(true);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
