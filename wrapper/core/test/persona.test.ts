import "../../../scripts/test/fixtures/test-isolation.mjs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { WrapperConfig } from "@kaoiro/protocol";
import { ConfigError, parseConfig, parsePreToolUseGuards } from "../src/persona.js";

const valid = {
  agent_id: "lab-pc-1.claude-a",
  persona: { id: "mio", name: "澪", sprite_set: "mio" },
  display_name: "澪",
  server_url: "ws://localhost:4000/wrapper",
};

it("keeps the default effort validation when Muse handling is not requested", () => {
  for (const effort of ["", " ", "x".repeat(257), 42, null]) {
    expect(() => parseConfig({ ...valid, effort })).toThrow(ConfigError);
  }
});

// issue #157 (follow-up to #150): parseConfig copies WrapperConfig's optional
// fields by hand, one `if (raw.x !== undefined)` block per field — exactly
// the allow-list shape that let transition_id's copy line go missing once
// already, and (found while building this test, fixed alongside it)
// model_source/effort_source's copy blocks go missing a second time.
// WrapperConfigOptionalKey is derived from the WrapperConfig type itself, so
// ROUND_TRIP_CASES is a mapped type over that key set: adding a new optional
// field to WrapperConfig without adding a matching entry here is a compile
// error (`pnpm typecheck`), not a silently-skipped test case.
type OptionalKey<T> = {
  [K in keyof T]-?: undefined extends T[K] ? K : never;
}[keyof T];

type WrapperConfigOptionalKey = OptionalKey<WrapperConfig>;

const ROUND_TRIP_CASES: {
  [K in WrapperConfigOptionalKey]: { value: NonNullable<WrapperConfig[K]> };
} = {
  engine_executable: { value: "/opt/engines/engine" },
  initial_prompt: { value: "first instruction" },
  resume_session_id: { value: "session-1" },
  recovery_checkpoint_path: { value: "/tmp/checkpoint" },
  recovery_resume_kind: { value: "candidate" },
  muse_persona_delivered: { value: true },
  in_flight_delivery_enabled: { value: false },
  server_token: { value: "tok-1" },
  permission_timeout_ms: { value: 5000 },
  turn_watchdog_inactivity_ms: { value: 90_000 },
  turn_watchdog_abort_grace_ms: { value: 45_000 },
  antigravity_tool_timeout_ms: { value: 120_000 },
  antigravity_epoch_idle_ms: { value: 900_000 },
  approval_axis: { value: true },
  yield_claim_timeout_ms: { value: 2000 },
  pending_receipt_root_timeout_ms: { value: 2500 },
  urgent_overtake_limit: { value: 2 },
  folds_per_turn: { value: 3 },
  context_work_budget_percent: { value: 60 },
  permission_mode: { value: "acceptEdits" },
  allowed_tools: { value: ["Read", "Edit"] },
  model: { value: "sonnet" },
  effort: { value: "high" },
  // Deliberately distinct from effort_source's value below: if the copy
  // logic ever cross-wired the two fields, a shared value would not catch
  // it, but distinct ones will.
  model_source: { value: "config" },
  effort_source: { value: "env" },
  codex_auth_mode: { value: "chatgpt" },
  codex_chatgpt_plan: { value: "plus" },
  codex_extra_models: {
    value: [{ value: "gpt-6-astra", display_name: "GPT-6-Astra" }],
  },
  antigravity_extra_models: {
    value: [{ value: "gemini-3.7-flash", display_name: "Gemini 3.7 Flash" }],
  },
  antigravity_cli_path: { value: "/opt/agy tools/agy" },
  antigravity_probe_timeout_ms: { value: 30_000 },
  codex_internal_subagents: { value: true },
  codex_backend: { value: "app-server" },
  codex_tool_home: { value: "/tmp/kaoiro-tool-home" },
  claude_engine_catalog: {
    value: [{ value: "sonnet", display_name: "Sonnet", description: "" }],
  },
  sandbox: { value: "workspace-write" },
  network_access: { value: true },
  approval: { value: "local" },
  max_sandbox: { value: "danger-full-access" },
  max_network_access: { value: true },
  max_approval: { value: "never" },
  resume_snapshot: { value: { model: "sonnet" } },
  transition_id: { value: "tr-99" },
};

describe("parseConfig", () => {
  it("uses only strict true as Muse persona delivery evidence", () => {
    for (const value of [false, null, "true", 1, {}]) {
      expect(parseConfig({ ...valid, muse_persona_delivered: value })
        .muse_persona_delivered).toBeUndefined();
    }
  });
  it("preserves explicit ceiling false and rejects non-booleans", () => {
    expect(parseConfig({ ...valid, in_flight_delivery_enabled: false }).in_flight_delivery_enabled).toBe(false);
    for (const value of [null, "false", 0, [], {}]) {
      expect(() => parseConfig({ ...valid, in_flight_delivery_enabled: value })).toThrow();
    }
  });
  // Clear the env var across all tests so a developer who exports it in their
  // shell to test #60's env path does not break unrelated assertions that
  // expect parseConfig to leave permission_timeout_ms unset.
  beforeEach(() => {
    delete process.env.KAOIRO_WRAPPER_PERMISSION_TIMEOUT_MS;
    delete process.env.KAOIRO_CLAUDE_YIELD_CLAIM_TIMEOUT_MS;
    delete process.env.KAOIRO_CLAUDE_PENDING_RECEIPT_ROOT_TIMEOUT_MS;
    delete process.env.KAOIRO_CLAUDE_URGENT_OVERTAKE_LIMIT;
    delete process.env.KAOIRO_CLAUDE_FOLDS_PER_TURN;
  });

  it.each([
    ["yield_claim_timeout_ms", "KAOIRO_CLAUDE_YIELD_CLAIM_TIMEOUT_MS"],
    ["pending_receipt_root_timeout_ms", "KAOIRO_CLAUDE_PENDING_RECEIPT_ROOT_TIMEOUT_MS"],
  ] as const)("%s accepts a positive configured duration with an environment fallback", (key, envName) => {
    process.env[envName] = "3000";
    expect(parseConfig(valid)[key]).toBe(3000);
    expect(parseConfig({ ...valid, [key]: 2000 })[key]).toBe(2000);
    for (const bad of [0, -1, 1.5, 60001, "invalid"]) {
      expect(() => parseConfig({ ...valid, [key]: bad })).toThrow(ConfigError);
    }
    delete process.env[envName];
  });

  it.each([
    ["urgent_overtake_limit", "KAOIRO_CLAUDE_URGENT_OVERTAKE_LIMIT"],
    ["folds_per_turn", "KAOIRO_CLAUDE_FOLDS_PER_TURN"],
  ] as const)("%s uses config ahead of env and rejects values outside 1..64", (key, envName) => {
    process.env[envName] = "4";
    expect(parseConfig(valid)[key]).toBe(4);
    expect(parseConfig({ ...valid, [key]: 2 })[key]).toBe(2);
    expect(parseConfig({ ...valid, [key]: 1 })[key]).toBe(1);
    expect(parseConfig({ ...valid, [key]: 64 })[key]).toBe(64);
    for (const bad of [0, -1, 1.5, 65, "invalid"]) {
      expect(() => parseConfig({ ...valid, [key]: bad })).toThrow(ConfigError);
    }
    process.env[envName] = "65";
    expect(() => parseConfig(valid)).toThrow(ConfigError);
    expect(parseConfig({ ...valid, [key]: 3 })[key]).toBe(3);
    delete process.env[envName];
  });

  it("正しい設定をそのまま受け入れる", () => {
    expect(parseConfig(valid)).toEqual(valid);
  });

  it("codex_tool_home must be a nonempty local handoff path", () => {
    expect(() => parseConfig({ ...valid, codex_tool_home: "" })).toThrow("codex_tool_home");
    expect(() => parseConfig({ ...valid, codex_tool_home: 42 })).toThrow("codex_tool_home");
  });

  it("antigravity CLI fields reject relative, empty, NUL, and invalid timeout values", () => {
    for (const cliPath of ["", "agy", "./agy", "/opt/agy\0shim"]) {
      expect(() => parseConfig({ ...valid, antigravity_cli_path: cliPath })).toThrow(ConfigError);
    }
    for (const timeout of [999, 120_001, 1.5, "30000"]) {
      expect(() => parseConfig({ ...valid, antigravity_probe_timeout_ms: timeout })).toThrow(ConfigError);
    }
  });

  describe("antigravity_pre_tool_use_guards (issue #1427, ignored since issue #1461)", () => {
    const guard = { hook_name: "op", command: "/opt/guards/pre-tool-use.sh ", self_test_command: "env", self_test_reason_prefix: "op-guard:" };

    it("a wrapper ignores the field an older runner still sends, valid or not", () => {
      for (const value of [[guard], "not a list"]) {
        expect(parseConfig({ ...valid, antigravity_pre_tool_use_guards: value })).not.toHaveProperty("antigravity_pre_tool_use_guards");
      }
    });

    it("the runner's validator keeps the command byte for byte and defaults the timeout to 10 seconds", () => {
      expect(parsePreToolUseGuards([guard], "f")).toEqual([{ ...guard, timeout_seconds: 10 }]);
      expect(parsePreToolUseGuards([{ ...guard, timeout_seconds: 30 }], "f")[0]!.timeout_seconds).toBe(30);
    });

    it.each([
      ["not an array", guard],
      ["more than 8 entries", Array.from({ length: 9 }, (_, i) => ({ ...guard, hook_name: `g${i}` }))],
      ["a duplicate hook_name", [guard, guard]],
      ["an unknown key", [{ ...guard, matcher: "run_command" }]],
      ["a bad hook_name", [{ ...guard, hook_name: "a b" }]],
      ["a relative command", [{ ...guard, command: "guard.sh" }]],
      ["a command with NUL", [{ ...guard, command: "/opt/g\0" }]],
      ["timeout 0", [{ ...guard, timeout_seconds: 0 }]],
      ["timeout 31", [{ ...guard, timeout_seconds: 31 }]],
      ["a fractional timeout", [{ ...guard, timeout_seconds: 1.5 }]],
      ["a null timeout", [{ ...guard, timeout_seconds: null }]],
      ["a missing self_test_command", [{ ...guard, self_test_command: undefined }]],
      ["an empty self_test_reason_prefix", [{ ...guard, self_test_reason_prefix: " " }]],
    ])("the runner's validator rejects %s", (_label, value) => {
      expect(() => parsePreToolUseGuards(value, "f")).toThrow(ConfigError);
    });
  });

  it.each([60.5, 100])(
    "context_work_budget_percent の有限な (0, 100] の値 %p を受け入れる",
    (percent) => {
      expect(
        parseConfig({ ...valid, context_work_budget_percent: percent }),
      ).toMatchObject({ context_work_budget_percent: percent });
    },
  );
  it("context_work_budget_percent は不正な値を弾く", () => {
    for (const invalid of [0, -1, 100.1, Infinity, NaN, "60"]) {
      expect(() =>
        parseConfig({ ...valid, context_work_budget_percent: invalid }),
      ).toThrowError(
        "context_work_budget_percent must be a finite number greater than 0 and at most 100",
      );
    }
  });

  it("agent_id 欠落を弾く", () => {
    const { agent_id: _omit, ...rest } = valid;
    void _omit;
    expect(() => parseConfig(rest)).toThrow(ConfigError);
  });

  it("空文字の agent_id を弾く", () => {
    expect(() => parseConfig({ ...valid, agent_id: "  " })).toThrow(
      ConfigError,
    );
  });

  it("上限超過の文字列を弾く", () => {
    expect(() =>
      parseConfig({ ...valid, agent_id: "a".repeat(257) }),
    ).toThrow(ConfigError);
  });

  it("文字種制約外の agent_id を弾く", () => {
    for (const bad of ["lab/claude", "a b", "日本語", "a:b"]) {
      expect(() => parseConfig({ ...valid, agent_id: bad })).toThrow(
        ConfigError,
      );
    }
  });

  it("許容文字種と上限境界の agent_id を受け入れる", () => {
    for (const good of ["lab_pc_1.claude-a", "A.b_c-9", "a".repeat(256)]) {
      expect(() => parseConfig({ ...valid, agent_id: good })).not.toThrow();
    }
  });

  it("persona 欠落を弾く", () => {
    expect(() => parseConfig({ agent_id: "x", server_url: valid.server_url })).toThrow(
      ConfigError,
    );
  });

  it("persona の必須フィールド欠落を弾く", () => {
    expect(() =>
      parseConfig({ ...valid, persona: { id: "mio", name: "澪" } }),
    ).toThrow(ConfigError);
  });

  it("persona.id の path traversal / 不正文字を弾く (ADR-0029)", () => {
    // persona.id rides join params and the sprite URL path; the charset
    // guard blocks '/' and '\\' so a malformed value cannot escape either.
    for (const bad of ["../etc", "a/b", "a\\b", "/abs", "日本語", "a:b"]) {
      expect(() =>
        parseConfig({
          ...valid,
          persona: { ...valid.persona, id: bad },
        }),
      ).toThrow(ConfigError);
    }
  });

  it("オブジェクト以外を弾く", () => {
    expect(() => parseConfig(null)).toThrow(ConfigError);
    expect(() => parseConfig("nope")).toThrow(ConfigError);
  });

  it("server_url 欠落は弾く (ADR-0029 F3 fail-closed)", () => {
    const { server_url: _omit, ...rest } = valid;
    void _omit;
    expect(() => parseConfig(rest)).toThrow(ConfigError);
  });

  it("ws:// / wss:// 以外の server_url を弾く", () => {
    expect(() =>
      parseConfig({ ...valid, server_url: "http://localhost:4000" }),
    ).toThrow(ConfigError);
    expect(() => parseConfig({ ...valid, server_url: "" })).toThrow(
      ConfigError,
    );
  });

  it("server_token を受け入れる(任意フィールド)", () => {
    const withToken = { ...valid, server_token: "tok-1" };
    expect(parseConfig(withToken)).toEqual(withToken);
    expect(() => parseConfig({ ...valid, server_token: "" })).toThrow(
      ConfigError,
    );
  });

  it("transition_id を保持する (phase-27, #150)", () => {
    expect(parseConfig({ ...valid, transition_id: "tr-1" })).toMatchObject({
      transition_id: "tr-1",
    });
  });

  it("transition_id 欠落は undefined のまま (legacy runner)", () => {
    expect(parseConfig(valid)).not.toHaveProperty("transition_id");
  });

  it("空文字 / 型不正の transition_id は throw せず落とす", () => {
    expect(parseConfig({ ...valid, transition_id: "" })).not.toHaveProperty(
      "transition_id",
    );
    expect(parseConfig({ ...valid, transition_id: 42 })).not.toHaveProperty(
      "transition_id",
    );
  });

  it.each(["plus", "prolite", "promax"] as const)(
    "Codex catalog context %s を受け入れる",
    (plan) => {
      expect(
        parseConfig({
          ...valid,
          codex_auth_mode: "chatgpt",
          codex_chatgpt_plan: plan,
        }),
      ).toMatchObject({
        codex_auth_mode: "chatgpt",
        codex_chatgpt_plan: plan,
      });
    },
  );

  it("未知のCodex catalog contextを弾く", () => {
    expect(() =>
      parseConfig({ ...valid, codex_auth_mode: "oauth" }),
    ).toThrow(ConfigError);
    expect(() =>
      parseConfig({ ...valid, codex_chatgpt_plan: "team" }),
    ).toThrow(ConfigError);
  });

  it("codex_internal_subagents の boolean を受け入れ、非 boolean を弾く", () => {
    expect(
      parseConfig({ ...valid, codex_internal_subagents: false }),
    ).toMatchObject({ codex_internal_subagents: false });
    expect(
      parseConfig({ ...valid, codex_internal_subagents: true }),
    ).toMatchObject({ codex_internal_subagents: true });
    expect(() =>
      parseConfig({ ...valid, codex_internal_subagents: "yes" }),
    ).toThrow(ConfigError);
  });

  it("claude_engine_catalog を array として受け入れ、非 array を弾く (ADR-0039 F9)", () => {
    const catalog = [
      { value: "sonnet", display_name: "Sonnet", description: "" },
    ];
    expect(
      parseConfig({ ...valid, claude_engine_catalog: catalog }),
    ).toMatchObject({ claude_engine_catalog: catalog });
    // 空 array も pass (runner 側で empty は輸送しない契約だが shape のみ検証)
    expect(
      parseConfig({ ...valid, claude_engine_catalog: [] }).claude_engine_catalog,
    ).toEqual([]);
    expect(() =>
      parseConfig({ ...valid, claude_engine_catalog: "not-array" }),
    ).toThrow(ConfigError);
  });

  it("claude_engine_catalog: effort_levels の非文字列 / 空文字要素を弾く", () => {
    // Error message 「non-empty strings」と判定を一致させるための実装ガード
    // (以前は typeof string のみで "" を許してしまっていた)。
    for (const bad of [[""], ["low", ""], ["low", 1], ["low", null]]) {
      expect(() =>
        parseConfig({
          ...valid,
          claude_engine_catalog: [
            {
              value: "sonnet",
              display_name: "Sonnet",
              description: "",
              effort_levels: bad,
            },
          ],
        }),
      ).toThrow(/effort_levels must be an array of non-empty strings/);
    }
  });

  it("claude_engine_catalog: default_effort の空文字 / 非文字列を弾く", () => {
    for (const bad of ["", 1, null, {}]) {
      expect(() =>
        parseConfig({
          ...valid,
          claude_engine_catalog: [
            {
              value: "sonnet",
              display_name: "Sonnet",
              description: "",
              default_effort: bad,
            },
          ],
        }),
      ).toThrow(/default_effort must be a non-empty string/);
    }
  });

  it("claude_engine_catalog: 有効な effort_levels + default_effort をそのまま受け入れる", () => {
    const catalog = [
      {
        value: "sonnet",
        display_name: "Sonnet",
        description: "",
        effort_levels: ["low", "medium", "high"],
        default_effort: "medium",
      },
    ];
    const parsed = parseConfig({ ...valid, claude_engine_catalog: catalog });
    expect(parsed.claude_engine_catalog).toEqual(catalog);
  });

  // issue #292: this object rides every state_change broadcast verbatim
  // (host.ts stamps it into ext.models), so it gets the same
  // nonEmptyString/MAX_FIELD_LENGTH + count-cap treatment as every other
  // identity-string / list field in this file (round-1 review finding).
  it("codex_extra_models: rejects an empty value / display_name", () => {
    expect(() =>
      parseConfig({
        ...valid,
        codex_extra_models: [{ value: "", display_name: "GPT-6-Astra" }],
      }),
    ).toThrow(/codex_extra_models\[0\]\.value must be a non-empty string/);
    expect(() =>
      parseConfig({
        ...valid,
        codex_extra_models: [{ value: "gpt-6-astra", display_name: "" }],
      }),
    ).toThrow(
      /codex_extra_models\[0\]\.display_name must be a non-empty string/,
    );
  });

  it("codex_extra_models: rejects a value exceeding MAX_FIELD_LENGTH", () => {
    expect(() =>
      parseConfig({
        ...valid,
        codex_extra_models: [
          { value: "x".repeat(257), display_name: "GPT-6-Astra" },
        ],
      }),
    ).toThrow(/codex_extra_models\[0\]\.value must be at most 256 characters/);
  });

  it("codex_extra_models: rejects 33+ declarations (MAX_EXTRA_MODELS=32)", () => {
    const rows = Array.from({ length: 33 }, (_, i) => ({
      value: `model-${i}`,
      display_name: `Model ${i}`,
    }));
    expect(() =>
      parseConfig({ ...valid, codex_extra_models: rows }),
    ).toThrow(/codex_extra_models must have at most 32 entries/);
  });

  it("codex_extra_models: rejects 17+ effort_levels (MAX_EFFORT_LEVELS=16)", () => {
    const effort_levels = Array.from({ length: 17 }, (_, i) => `level-${i}`);
    expect(() =>
      parseConfig({
        ...valid,
        codex_extra_models: [
          { value: "gpt-6-astra", display_name: "GPT-6-Astra", effort_levels },
        ],
      }),
    ).toThrow(
      /codex_extra_models\[0\]\.effort_levels must have at most 16 entries/,
    );
  });

  it("codex_extra_models: accepts a valid effort_levels + default_effort as-is", () => {
    const models = [
      {
        value: "gpt-6-astra",
        display_name: "GPT-6-Astra",
        effort_levels: ["low", "medium", "high"],
        default_effort: "low",
      },
    ];
    expect(
      parseConfig({ ...valid, codex_extra_models: models })
        .codex_extra_models,
    ).toEqual(models);
  });

  it("codex_extra_models: preserves minimal_client_version", () => {
    const models = [
      {
        value: "gpt-6-astra",
        display_name: "GPT-6-Astra",
        minimal_client_version: "0.153.0",
      },
    ];
    expect(
      parseConfig({ ...valid, codex_extra_models: models })
        .codex_extra_models,
    ).toEqual(models);
  });

  it("codex_extra_models: rejects malformed minimal_client_version", () => {
    expect(() =>
      parseConfig({
        ...valid,
        codex_extra_models: [
          {
            value: "gpt-6-astra",
            display_name: "GPT-6-Astra",
            minimal_client_version: "0.153",
          },
        ],
      }),
    ).toThrow(
      /codex_extra_models\[0\]\.minimal_client_version must be a major\.minor\.patch version/,
    );
  });

  // issue #292 round 2 must-fix MF-1: parseConfig's extra_models validation
  // was looser than runner/src/config.ts's parseEngineModelInfo, which
  // enforces these same three invariants. Pinned here through the shared
  // parseExtraModelsField helper so codex_extra_models and
  // antigravity_extra_models cannot silently regress independently.
  it("codex_extra_models: rejects default_effort declared without effort_levels", () => {
    expect(() =>
      parseConfig({
        ...valid,
        codex_extra_models: [
          { value: "gpt-6-astra", display_name: "GPT-6-Astra", default_effort: "low" },
        ],
      }),
    ).toThrow(
      /codex_extra_models\[0\]\.default_effort requires codex_extra_models\[0\]\.effort_levels/,
    );
  });

  it("codex_extra_models: rejects default_effort absent from effort_levels", () => {
    expect(() =>
      parseConfig({
        ...valid,
        codex_extra_models: [
          {
            value: "gpt-6-astra",
            display_name: "GPT-6-Astra",
            effort_levels: ["low", "high"],
            default_effort: "medium",
          },
        ],
      }),
    ).toThrow(
      /codex_extra_models\[0\]\.default_effort must be one of codex_extra_models\[0\]\.effort_levels/,
    );
  });

  it("codex_extra_models: rejects a duplicate value within one declaration", () => {
    expect(() =>
      parseConfig({
        ...valid,
        codex_extra_models: [
          { value: "gpt-6-astra", display_name: "GPT-6-Astra" },
          { value: "gpt-6-astra", display_name: "duplicate" },
        ],
      }),
    ).toThrow(/codex_extra_models has a duplicate value: gpt-6-astra/);
  });

  // antigravity_extra_models (issue #292 MF-2, phase-34 Stage B6) routes
  // through the same parseExtraModelsField helper as codex_extra_models
  // above, so this pins only that the wiring reaches the field -- the
  // shared invariants are covered exhaustively by the codex_extra_models
  // tests above and are not re-duplicated per engine.
  it("antigravity_extra_models: rejects an empty value / display_name", () => {
    expect(() =>
      parseConfig({
        ...valid,
        antigravity_extra_models: [{ value: "", display_name: "Gemini 3.7 Flash" }],
      }),
    ).toThrow(/antigravity_extra_models\[0\]\.value must be a non-empty string/);
  });

  it("antigravity_extra_models: accepts a valid effort_levels + default_effort as-is", () => {
    const models = [
      {
        value: "gemini-3.7-flash",
        display_name: "Gemini 3.7 Flash",
        effort_levels: ["low", "high"],
        default_effort: "low",
      },
    ];
    expect(
      parseConfig({ ...valid, antigravity_extra_models: models })
        .antigravity_extra_models,
    ).toEqual(models);
  });

  it("permission_timeout_ms は正の整数のみ受け入れる", () => {
    expect(
      parseConfig({ ...valid, permission_timeout_ms: 1000 }),
    ).toMatchObject({ permission_timeout_ms: 1000 });
    expect(
      parseConfig({ ...valid, permission_timeout_ms: 2_147_483_647 }),
    ).toMatchObject({ permission_timeout_ms: 2_147_483_647 });

    for (const bad of [0, -1, 1.5, "1000", null, 2_147_483_648]) {
      expect(() =>
        parseConfig({ ...valid, permission_timeout_ms: bad }),
      ).toThrow(ConfigError);
    }
  });

  describe("KAOIRO_WRAPPER_PERMISSION_TIMEOUT_MS env (#60)", () => {
    const ENV_KEY = "KAOIRO_WRAPPER_PERMISSION_TIMEOUT_MS";

    beforeEach(() => {
      delete process.env[ENV_KEY];
    });
    afterEach(() => {
      delete process.env[ENV_KEY];
    });

    it("config が無ければ env を取り込む", () => {
      process.env[ENV_KEY] = "5000";
      expect(parseConfig({ ...valid })).toMatchObject({
        permission_timeout_ms: 5000,
      });
    });

    it("accepts the timer ceiling and rejects values above it", () => {
      process.env[ENV_KEY] = "2147483647";
      expect(parseConfig({ ...valid }).permission_timeout_ms).toBe(2_147_483_647);
      process.env[ENV_KEY] = "2147483648";
      expect(() => parseConfig({ ...valid })).toThrow(
        "KAOIRO_WRAPPER_PERMISSION_TIMEOUT_MS must be a positive integer",
      );
    });

    it("config が明示されていれば env より優先する", () => {
      process.env[ENV_KEY] = "5000";
      expect(
        parseConfig({ ...valid, permission_timeout_ms: 1234 }),
      ).toMatchObject({ permission_timeout_ms: 1234 });
    });

    it("env が空文字なら未設定扱い (broker は SDK デフォルト)", () => {
      process.env[ENV_KEY] = "";
      expect(parseConfig({ ...valid })).not.toHaveProperty(
        "permission_timeout_ms",
      );
    });

    it("env が不正値なら ConfigError", () => {
      for (const bad of ["0", "-1", "1.5", "abc"]) {
        process.env[ENV_KEY] = bad;
        expect(() => parseConfig({ ...valid })).toThrow(ConfigError);
      }
    });
  });

  describe("permission_mode (#58)", () => {
    it("有効な PermissionMode を受け入れる", () => {
      for (const mode of [
        "default",
        "acceptEdits",
        "bypassPermissions",
        "plan",
        "dontAsk",
        "auto",
      ]) {
        expect(
          parseConfig({ ...valid, permission_mode: mode }),
        ).toMatchObject({ permission_mode: mode });
      }
    });

    it("不正な permission_mode は ConfigError", () => {
      for (const bad of ["", "yolo", "DEFAULT", 1, null]) {
        expect(() =>
          parseConfig({ ...valid, permission_mode: bad }),
        ).toThrow(ConfigError);
      }
    });
  });

  describe("model_source / effort_source (#157, ADR-0014 F1 追補 P1)", () => {
    it("有効な ModelSource を受け入れる", () => {
      for (const source of ["launch", "env", "config", "default"]) {
        expect(
          parseConfig({ ...valid, model_source: source }),
        ).toMatchObject({ model_source: source });
        expect(
          parseConfig({ ...valid, effort_source: source }),
        ).toMatchObject({ effort_source: source });
      }
    });

    it("不正な model_source / effort_source は ConfigError", () => {
      for (const bad of ["", "yolo", "LAUNCH", 1, null]) {
        expect(() =>
          parseConfig({ ...valid, model_source: bad }),
        ).toThrow(ConfigError);
        expect(() =>
          parseConfig({ ...valid, effort_source: bad }),
        ).toThrow(ConfigError);
      }
    });
  });

  it("allowed_tools は非空文字列の配列のみ受け入れる", () => {
    expect(
      parseConfig({ ...valid, allowed_tools: ["Read", "Edit", "Bash"] }),
    ).toMatchObject({ allowed_tools: ["Read", "Edit", "Bash"] });

    for (const bad of ["Read", [""], [1], [null], {}]) {
      expect(() => parseConfig({ ...valid, allowed_tools: bad })).toThrow(
        ConfigError,
      );
    }
  });

  it("allowed_tools の要素長は 256 が境界", () => {
    expect(
      parseConfig({ ...valid, allowed_tools: ["a".repeat(256)] }),
    ).toMatchObject({ allowed_tools: ["a".repeat(256)] });

    expect(() =>
      parseConfig({ ...valid, allowed_tools: ["a".repeat(257)] }),
    ).toThrow(ConfigError);
  });

  it("allowed_tools の件数上限は 64", () => {
    const max = Array.from({ length: 64 }, (_, i) => `Tool${i}`);
    expect(parseConfig({ ...valid, allowed_tools: max })).toMatchObject({
      allowed_tools: max,
    });

    expect(() =>
      parseConfig({ ...valid, allowed_tools: [...max, "Extra"] }),
    ).toThrow(ConfigError);
  });

  // Nested inside "parseConfig" (not a sibling top-level describe) so this
  // inherits the outer beforeEach clearing KAOIRO_WRAPPER_PERMISSION_TIMEOUT_MS
  // (藤 review #157 S2): 15 of these 16 cases leave permission_timeout_ms
  // unset, so without that cleanup a leftover/invalid env value made
  // parseConfig throw for every one of them when this describe ran standalone.
  describe("WrapperConfig optional field round-trip (issue #157, 型駆動)", () => {
    for (const field of Object.keys(
      ROUND_TRIP_CASES,
    ) as WrapperConfigOptionalKey[]) {
      it(`${field} が config JSON → parseConfig を round-trip する`, () => {
        const { value } = ROUND_TRIP_CASES[field];
        const raw = { ...valid, [field]: value };
        const parsed = parseConfig(raw);
        expect(parsed[field]).toEqual(value);
      });
    }
  });
});

it.each(["app-server"])("accepts the explicit Codex backend %s", backend => {
  expect(parseConfig({ ...valid, codex_backend: backend }).codex_backend).toBe(backend);
});
it.each([null, "", "auto", true, {}, []])("rejects malformed Codex backend %#", backend => {
  expect(() => parseConfig({ ...valid, codex_backend: backend })).toThrow("codex_backend must be app-server");
});
it("does not infer a backend from unknown config fields", () => {
  expect(parseConfig({ ...valid, backend: "app-server", codex: { backend: "app-server" } }).codex_backend).toBeUndefined();
});

it("refuses the retired exec selector with migration guidance", () => {
  expect(() => parseConfig({ ...valid, codex_backend: "exec" })).toThrow("exec is retired");
});

it.each([null, "", "strict", true, {}])("rejects malformed recovery resume kind %#", recovery_resume_kind => {
  expect(() => parseConfig({ ...valid, recovery_resume_kind })).toThrow("invalid recovery_resume_kind");
});
it.each([null, "", 1])("rejects malformed recovery checkpoint path %#", recovery_checkpoint_path => {
  expect(() => parseConfig({ ...valid, recovery_checkpoint_path })).toThrow("recovery_checkpoint_path");
});
