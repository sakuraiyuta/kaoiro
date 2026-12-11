import "../../../scripts/test/fixtures/test-isolation.mjs";
import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ChildProcess } from "node:child_process";
import {
  parseProbeStdout,
  runClaudeProbe,
} from "../src/probe-client.js";

/** Minimal ChildProcess double: EventEmitter with .stdout / .stderr streams
 *  as EventEmitters and a kill() spy. Enough for runClaudeProbe's paths. */
function fakeChild(): ChildProcess & {
  stdoutEmit: (chunk: string) => void;
  stderrEmit: (chunk: string) => void;
  kill: ReturnType<typeof vi.fn>;
} {
  const ee = new EventEmitter() as ChildProcess & {
    stdoutEmit: (chunk: string) => void;
    stderrEmit: (chunk: string) => void;
    kill: ReturnType<typeof vi.fn>;
  };
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  ee.stdout = stdout as unknown as ChildProcess["stdout"];
  ee.stderr = stderr as unknown as ChildProcess["stderr"];
  ee.stdoutEmit = (chunk) => stdout.emit("data", Buffer.from(chunk, "utf8"));
  ee.stderrEmit = (chunk) => stderr.emit("data", Buffer.from(chunk, "utf8"));
  ee.kill = vi.fn(() => true);
  return ee;
}

it("the default probe child does not inherit the Codex state home", async () => {
  const root = mkdtempSync(join(tmpdir(), "fuji464-claude-probe-"));
  const preload = join(root, "capture.cjs"), marker = join(root, "observed");
  writeFileSync(preload, `require('node:fs').writeFileSync(process.env.FUJI464_PROBE_MARKER, process.env.CODEX_HOME ?? '<unset>'); process.exit(0);`);
  const prior = { CODEX_HOME: process.env.CODEX_HOME, NODE_OPTIONS: process.env.NODE_OPTIONS,
    FUJI464_PROBE_MARKER: process.env.FUJI464_PROBE_MARKER };
  try {
    process.env.CODEX_HOME = join(root, "hostile-state");
    process.env.NODE_OPTIONS = `--require=${preload}`;
    process.env.FUJI464_PROBE_MARKER = marker;
    await runClaudeProbe({ hardTimeoutMs: 5_000, probeCommand: [process.execPath,
      fileURLToPath(new URL("../../../runner/dist/kaoiro.js", import.meta.url)), "wrapper", "claude-code", "probe"] });
    expect(existsSync(marker)).toBe(true);
    expect(readFileSync(marker, "utf8")).toBe("<unset>");
  } finally {
    if (prior.CODEX_HOME === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prior.CODEX_HOME;
    if (prior.NODE_OPTIONS === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = prior.NODE_OPTIONS;
    if (prior.FUJI464_PROBE_MARKER === undefined) delete process.env.FUJI464_PROBE_MARKER;
    else process.env.FUJI464_PROBE_MARKER = prior.FUJI464_PROBE_MARKER;
    rmSync(root, { recursive: true, force: true });
  }
});

it("passes the engine executable to the probe process", async () => {
  const child = fakeChild();
  const spawn = vi.fn((_command: string, _args: string[]) => {
    queueMicrotask(() => child.emit("close", 1));
    return child;
  });
  await runClaudeProbe({ spawn, probeCommand: ["probe"],
    engineExecutable: "/engine/claude" });
  expect(spawn.mock.calls[0]![1]).toContain("--engine-executable");
  expect(spawn.mock.calls[0]![1]).toContain("/engine/claude");
});

describe("parseProbeStdout", () => {
  it("成功 JSON をそのまま返す", () => {
    const out = parseProbeStdout(
      JSON.stringify({
        ok: true,
        models: [{ value: "sonnet", display_name: "Sonnet", description: "" }],
        elapsed_ms: 100,
        source: "init",
      }) + "\n",
    );
    expect(out?.ok).toBe(true);
    expect(out?.models?.[0]?.value).toBe("sonnet");
  });

  it("preserves only raw usage window fields for the host conversion", () => {
    const out = parseProbeStdout(JSON.stringify({
      ok: true,
      models: [{ value: "sonnet", display_name: "Sonnet", description: "" }],
      rate_limits: {
        five_hour: { utilization: 17, resets_at: "2026-09-26T03:00:00Z", limit_dollars: 50 },
        seven_day: { utilization: 6, resets_at: null },
        extra_usage: { utilization: 99 },
      },
    }));
    expect(out?.rate_limits).toEqual({
      five_hour: { utilization: 17, resets_at: "2026-09-26T03:00:00Z" },
      seven_day: { utilization: 6, resets_at: null },
    });
  });

  it("keeps valid model_scoped rows and drops a malformed row alone (issue #1090)", () => {
    const out = parseProbeStdout(JSON.stringify({
      ok: false,
      reason: "timeout",
      rate_limits: {
        model_scoped: [
          { display_name: "Fable", utilization: 6, resets_at: "2026-12-14T00:00:00Z", extra: 1 },
          { display_name: 7, utilization: 1, resets_at: null },
          { display_name: "Zeta", utilization: "3", resets_at: null },
          null,
          { display_name: "Omega", utilization: null, resets_at: null },
        ],
      },
    }));
    expect(out?.rate_limits).toEqual({
      model_scoped: [
        { display_name: "Fable", utilization: 6, resets_at: "2026-12-14T00:00:00Z" },
        { display_name: "Omega", utilization: null, resets_at: null },
      ],
    });
  });

  it("commands 配列を parse 結果に残す (issue #424)", () => {
    const out = parseProbeStdout(
      JSON.stringify({
        ok: true,
        models: [{ value: "sonnet", display_name: "Sonnet", description: "" }],
        commands: ["clear", "anthropic-skills:built-in-browser"],
        elapsed_ms: 100,
        source: "init",
      }),
    );
    expect(out?.commands).toEqual(["clear", "anthropic-skills:built-in-browser"]);
  });

  it("resolved_model を落とさず parse 結果に残す (isEngineModelInfo は行を丸ごと通す)", () => {
    const out = parseProbeStdout(
      JSON.stringify({
        ok: true,
        models: [
          {
            value: "sonnet",
            display_name: "Sonnet",
            description: "",
            resolved_model: "claude-sonnet-5",
          },
          { value: "haiku", display_name: "Haiku", description: "" },
        ],
        elapsed_ms: 100,
        source: "init",
      }),
    );
    expect(out?.models?.[0]?.resolved_model).toBe("claude-sonnet-5");
    const second = out?.models?.[1];
    expect(second !== undefined && "resolved_model" in second).toBe(false);
  });

  it("ok:true でも空 models は invalid_output に落とす", () => {
    const out = parseProbeStdout(
      JSON.stringify({ ok: true, models: [], elapsed_ms: 10 }),
    );
    expect(out?.ok).toBe(false);
    expect(out?.reason).toBe("invalid_output");
  });

  it("失敗 JSON の reason を closed-vocab に正規化する", () => {
    const out = parseProbeStdout(
      JSON.stringify({ ok: false, reason: "auth_failed", elapsed_ms: 5 }),
    );
    expect(out?.ok).toBe(false);
    expect(out?.reason).toBe("auth_failed");
  });

  it("空 / 不正 JSON は null", () => {
    expect(parseProbeStdout("")).toBeNull();
    expect(parseProbeStdout("not json")).toBeNull();
  });
});

describe("runClaudeProbe (spawn injection)", () => {
  it("host abort terminates an outstanding probe and escalates if it stays open", async () => {
    vi.useFakeTimers();
    try {
      const child = fakeChild();
      const controller = new AbortController();
      const pending = runClaudeProbe({ spawnProbe: () => child,
        signal: controller.signal, killEscalateMs: 20 });
      controller.abort();
      expect((await pending).detail).toBe("aborted");
      expect(child.kill).toHaveBeenNthCalledWith(1, "SIGTERM");
      await vi.advanceTimersByTimeAsync(20);
      expect(child.kill).toHaveBeenNthCalledWith(2, "SIGKILL");
    } finally {
      vi.useRealTimers();
    }
  });

  it("close event の stdout を parse して ProbeOutcome を返す", async () => {
    const child = fakeChild();
    const p = runClaudeProbe({ spawnProbe: () => child });
    child.stdoutEmit(
      JSON.stringify({
        ok: true,
        models: [{ value: "sonnet", display_name: "Sonnet", description: "" }],
        elapsed_ms: 42,
        source: "init",
      }),
    );
    child.emit("close", 0);
    const outcome = await p;
    expect(outcome.ok).toBe(true);
    expect(outcome.models?.[0]?.value).toBe("sonnet");
  });

  it("hard timeout で SIGTERM を送り、close 未達なら SIGKILL escalation", async () => {
    vi.useFakeTimers();
    try {
      const child = fakeChild();
      const p = runClaudeProbe({
        spawnProbe: () => child,
        hardTimeoutMs: 100,
        killEscalateMs: 200,
      });
      await vi.advanceTimersByTimeAsync(100);
      expect(child.kill).toHaveBeenNthCalledWith(1, "SIGTERM");
      await vi.advanceTimersByTimeAsync(200);
      expect(child.kill).toHaveBeenNthCalledWith(2, "SIGKILL");
      const outcome = await p;
      expect(outcome.reason).toBe("timeout");
    } finally {
      vi.useRealTimers();
    }
  });

  it("timeout 後に close が来たら SIGKILL は撃たない", async () => {
    vi.useFakeTimers();
    try {
      const child = fakeChild();
      const p = runClaudeProbe({
        spawnProbe: () => child,
        hardTimeoutMs: 100,
        killEscalateMs: 200,
      });
      await vi.advanceTimersByTimeAsync(100);
      expect(child.kill).toHaveBeenCalledTimes(1);
      child.emit("close", null);
      await vi.advanceTimersByTimeAsync(200);
      expect(child.kill).toHaveBeenCalledTimes(1);
      const outcome = await p;
      expect(outcome.reason).toBe("timeout");
    } finally {
      vi.useRealTimers();
    }
  });

  it("stdout 空は invalid_output", async () => {
    const child = fakeChild();
    const p = runClaudeProbe({ spawnProbe: () => child });
    child.emit("close", 1);
    const outcome = await p;
    expect(outcome.reason).toBe("invalid_output");
  });

  it("spawn error は spawn_failed", async () => {
    const child = fakeChild();
    const p = runClaudeProbe({ spawnProbe: () => child });
    child.emit("error", new Error("ENOENT"));
    const outcome = await p;
    expect(outcome.reason).toBe("spawn_failed");
  });
});
