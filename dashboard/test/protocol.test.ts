import "./isolation.setup";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EngineCatalogResult } from "../src/lib/protocol";
import {
  applyProjectionEpoch,
  ATTACH_CHUNK_SIZE,
  buildChunkPayload,
  dropLatestError,
  EMPTY_ERROR_INDEX,
  errorSubtypeLabel,
  fetchAuthMethods,
  fetchPersonaManifest,
  fetchPersonaPackDetail,
  fetchServerHealth,
  findPrecedingUserPrompt,
  findRetryContext,
  formatAgentLabel,
  hostIdFromAgentId,
  interAgentMessageOf,
  messageDelivery,
  isReplyEnvelope,
  logOf,
  mergeTranscriptEntries,
  noteIfNewestError,
  recomputeLatestError,
  referenceLatestErrorKeyByAgent,
  modelsFrom,
  modelSwitchStateFrom,
  switchErrorFrom,
  parseDirectory,
  parseDeliverySnapshot,
  parseDeliveryStatus,
  parseHosts,
  parseWrapperBuildInfo,
  parseWrapperBuildInfoSnapshot,
  parseSessions,
  parseTasks,
  pendingPermissionFrom,
  pendingQuestionFrom,
  permissionControlFrom,
  parseHistoryReplayComplete,
  parseHistoryReset,
  parseHistoryPayload,
  filterInterAgentTargetsByWatermark,
  filterAfterHistoryCleared,
  mergeHistories,
  resultOf,
  taskOf,
  applyTaskEnvelope,
  purgeTasksForAgent,
  computeActiveTaskCountByAgent,
  activeTaskCountForDetail,
  createTranscriptIdentityIndex,
  mergeLiveTranscriptEntry,
  resolveLaunchDefaultEffort,
  resumeDriftFrom,
  SELECTABLE_APPROVAL_VALUES,
  SELECTABLE_SANDBOX_VALUES,
  parseSessionResetCompleted,
  parseSessionResetFailed,
  describeResetRequester,
  parseSessionResetStarted,
  reservedSessionResetMode,
  sessionCapabilitiesFrom,
  sessionResetAvailability,
  shouldInterceptAsSessionReset,
  transcriptEntryKey,
  userInputDialogAvailability,
  warnOnServerVersionMismatch,
} from "../src/lib/protocol";
import type {
  Envelope,
  ErrorIndexState,
  SessionCapabilities,
  TaskTable,
} from "../src/lib/protocol";

describe("ADR-0015 stage 2 server -> client version check", () => {
  it("欠落・不一致は warn し、一致は無警告で後続処理を妨げない", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const continueAfterCheck = (payload: unknown) => {
      warnOnServerVersionMismatch("snapshot", payload);
      return "continued";
    };
    expect(continueAfterCheck({})).toBe("continued");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(continueAfterCheck({ version: "9" })).toBe("continued");
    expect(warn).toHaveBeenCalledTimes(2);
    expect(continueAfterCheck({ version: "0" })).toBe("continued");
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});

describe("parseDeliveryStatus (issue #237)", () => {
  it("confirmed watermark と pending gap を受理する", () => {
    expect(
      parseDeliveryStatus({
        issued_seq: 4,
        acked_seq: 3,
        pending_since: "2026-08-17T00:00:00Z",
      }),
    ).toEqual({
      issued_seq: 4,
      acked_seq: 3,
      pending_since: "2026-08-17T00:00:00Z",
    });
    expect(parseDeliveryStatus({ issued_seq: 4, acked_seq: 3 })).toBeNull();
    expect(parseDeliveryStatus({ issued_seq: 3, acked_seq: 4 })).toBeNull();
  });

  it("keeps the durable uncertainty count while omitting malformed detail", () => {
    expect(parseDeliveryStatus({ issued_seq: 3, acked_seq: 3, lost_count: 0, uncertain_count: 2,
      last_uncertain: { at: "2026-10-01T00:00:00Z", incarnation: "inc", generation: "gen",
        delivery_seq: 3, reason: "turn_steer_timeout" } })).toMatchObject({
      lost_count: 0, uncertain_count: 2, last_uncertain: { delivery_seq: 3 },
    });
    const malformed = parseDeliveryStatus({ issued_seq: 3, acked_seq: 3, uncertain_count: -1,
      last_uncertain: { at: "T", incarnation: "inc", generation: "gen", delivery_seq: 0, reason: "x" } });
    expect(malformed).toEqual({ issued_seq: 3, acked_seq: 3 });
  });

  it("snapshot では malformed agent entry だけを落とす", () => {
    expect(
      parseDeliverySnapshot({
        momo: { issued_seq: 2, acked_seq: 2 },
        malformed: { issued_seq: 1, acked_seq: 0 },
      }),
    ).toEqual({ momo: { issued_seq: 2, acked_seq: 2 } });
  });

  it("valid agent_id __proto__ を own entry として保持し、prototype を汚染しない", () => {
    const parsed = parseDeliverySnapshot(JSON.parse(
      '{"__proto__":{"issued_seq":1,"acked_seq":1}}',
    ));

    expect(Object.getPrototypeOf(parsed)).toBeNull();
    expect(Object.hasOwn(parsed, "__proto__")).toBe(true);
    expect(parsed.__proto__).toEqual({ issued_seq: 1, acked_seq: 1 });
  });
});

describe("fetchPersonaManifest", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("マニフェスト JSON を返す", async () => {
    const manifest = { version: "abc", personas: {} };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => manifest })),
    );

    expect(await fetchPersonaManifest()).toEqual({ kind: "ok", manifest });
    expect(fetch).toHaveBeenCalledWith("/api/personas", { credentials: "same-origin", cache: "no-store" });
  });

  it("non-2xx uses unavailable fallback", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false })));
    expect(await fetchPersonaManifest()).toEqual({ kind: "unavailable" });
  });

  it("network failures use unavailable fallback", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );
    expect(await fetchPersonaManifest()).toEqual({ kind: "unavailable" });
  });
  it("distinguishes 401 and forwards cancellation", async () => {
    const controller = new AbortController();
    vi.stubGlobal("fetch", vi.fn(async () => ({ status: 401, ok: false })));
    expect(await fetchPersonaManifest("", controller.signal)).toEqual({ kind: "unauthorized" });
    expect(fetch).toHaveBeenCalledWith("/api/personas", { credentials: "same-origin", cache: "no-store", signal: controller.signal });
  });
  it.each([null, {}, {version: "v", personas: null}, {version: "v", personas: {p: {states: {idle: {url: 1}}}}}])("rejects malformed manifests: %j", async value => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => value })));
    expect(await fetchPersonaManifest()).toEqual({ kind: "unavailable" });
  });

});

describe("fetchPersonaPackDetail (issue #232)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("pack detail JSON を id で GET して返す", async () => {
    const detail = {
      id: "fuji",
      name: "ふじ",
      sprite_set: "fuji",
      version: "1.0.2",
      license: "CC0-1.0",
      min_kaoiro_version: "0.1.0",
      states: ["idle"],
      personality: "body",
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => detail })),
    );

    expect(await fetchPersonaPackDetail("fuji")).toEqual(detail);
    expect(fetch).toHaveBeenCalledWith("/api/personas/fuji");
  });

  it("id を URL エンコードする", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => ({}) })),
    );

    await fetchPersonaPackDetail("a/b");
    expect(fetch).toHaveBeenCalledWith("/api/personas/a%2Fb");
  });

  it("404 は null(未知 id へのフォールバック用)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 404 })));
    expect(await fetchPersonaPackDetail("nope")).toBeNull();
  });

  it("ネットワークエラーは null", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );
    expect(await fetchPersonaPackDetail("fuji")).toBeNull();
  });
});

describe("fetchAuthMethods (issue #65 / ADR-0042)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("auth-methods JSON を返す", async () => {
    const methods = { token: true, oauth: ["google", "github"] };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => methods })),
    );

    expect(await fetchAuthMethods()).toEqual(methods);
    expect(fetch).toHaveBeenCalledWith("/session/auth-methods");
  });

  it("standalone が真偽値でなければ null", async () => {
    const methods = { token: false, oauth: [], standalone: "false" };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => methods })),
    );
    expect(await fetchAuthMethods()).toBeNull();
  });

  it("404 は null(#65 以前の server へのフォールバック用)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 404 })));
    expect(await fetchAuthMethods()).toBeNull();
  });

  it("形の壊れたレスポンスは null", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => ({ token: true }) })),
    );
    expect(await fetchAuthMethods()).toBeNull();
  });

  it("ネットワークエラーは null", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );
    expect(await fetchAuthMethods()).toBeNull();
  });
});

describe("fetchServerHealth (issue #218)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("health JSON を返す (no-store でフェッチする)", async () => {
    const health = {
      status: "ok",
      build_version: "2026.9.0",
      build_channel: "release",
      build_revision: "0123456789abcdef0123456789abcdef01234567",
      build_dirty: false,
      protocol_version: "0",
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => health })),
    );

    expect(await fetchServerHealth()).toEqual(health);
    // issue #218 round 2 MF-4 (ふじ 差し戻し): LaunchDialog open / channel
    // rejoin ごとに再取得するので、キャッシュされた古い応答を返してはい
    // けない。
    expect(fetch).toHaveBeenCalledWith("/api/health", { cache: "no-store" });
  });

  it("404 は null(#218 以前の server へのフォールバック用)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 404 })));
    expect(await fetchServerHealth()).toBeNull();
  });

  it("形の壊れたレスポンスは null", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => ({ status: "ok" }) })),
    );
    expect(await fetchServerHealth()).toBeNull();
  });

  // issue #218 round 2 MF-3 (ふじ 差し戻し): build_dirty 欠落は型崩れと
  // 同じ扱いで null に落ちる — round 1 は build_dirty を検証していな
  // かった。
  it("build_dirty が欠けたレスポンスは null", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          status: "ok",
          build_version: "2026.9.0",
          build_channel: "release",
          build_revision: "0123456789abcdef0123456789abcdef01234567",
          protocol_version: "0",
        }),
      })),
    );
    expect(await fetchServerHealth()).toBeNull();
  });

  // issue #218 round 2 MF-3: build_revision が値域外 (40 桁 hex でも
  // "unknown" でもない) なら型が string でも null に落ちる。
  it("build_revision が値域外の文字列なら null", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          status: "ok",
          build_revision: "not-a-real-sha",
          build_dirty: false,
          protocol_version: "0",
        }),
      })),
    );
    expect(await fetchServerHealth()).toBeNull();
  });

  it("build_channel が値域外なら null", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          status: "ok",
          build_version: "2026.9.0",
          build_channel: "main",
          build_revision: "0123456789abcdef0123456789abcdef01234567",
          build_dirty: false,
          protocol_version: "0",
        }),
      })),
    );
    expect(await fetchServerHealth()).toBeNull();
  });

  it("release の矛盾した provenance は null", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          status: "ok",
          build_version: "2026.9.0",
          build_channel: "release",
          build_revision: "unknown",
          build_dirty: true,
          protocol_version: "0",
        }),
      })),
    );
    expect(await fetchServerHealth()).toBeNull();
  });

  it("ネットワークエラーは null", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );
    expect(await fetchServerHealth()).toBeNull();
  });
});

describe("pendingPermissionFrom (ADR-0022)", () => {
  const base: Envelope = {
    version: "0",
    agent_id: "a",
    ts: "2026-06-11T00:00:00Z",
    type: "state_change",
    state: "waiting_permission",
  };

  it("shows only complete session offers with known item shapes", () => {
    const prefix = { tool: "Bash", match: "prefix", value: "npm run" };
    const offer = { id: "017935d7-b37c-4b66-8c01-178b9c54acc8",
      scope: "session", allows: [prefix] };
    const pending = { request_id: "p", tool_name: "Bash" };
    const read = (remember: unknown, other = {}) =>
      pendingPermissionFrom({ ...base, ext: {
        pending_permission: { ...pending, ...other, remember },
      } });
    expect(read(offer)?.remember).toEqual(offer);
    expect(read(offer, { truncated: true })).toEqual({ ...pending, truncated: true });
    for (const bad of [
      null, "offer", { ...offer, id: 2 }, { ...offer, id: [offer.id] }, { ...offer, id: "" },
      { ...offer, scope: "project" }, { ...offer, allows: {} },
      { ...offer, expires: "never" },
      { ...offer, allows: [] }, { ...offer, allows: Array(6).fill(prefix) },
      { ...offer, allows: Array(2).fill({ ...prefix, value: "字".repeat(400) }) },
    ]) expect(read(bad)).toEqual(pending);
    for (const item of [
      null, { ...prefix, match: "any" }, { ...prefix, tool: "unknown" },
      { ...prefix, except: "npm run x" },
      { ...prefix, value: 1 }, { ...prefix, value: " " },
      { ...prefix, value: "x".repeat(501) }, { ...prefix, value: "a\u200bb" },
      { ...prefix, value: "node *" },
      { tool: "Read", match: "directory", value: "/" },
      { tool: "Read", match: "directory", value: "relative" },
      { tool: "Read", match: "directory", value: "/a*" },
      { tool: "Read", match: "domain", value: "/data" },
      { tool: "Other", match: "domain", value: "a.test" },
      { tool: "WebFetch", match: "domain", value: "a/b" },
      { tool: "WebFetch", match: "exact", value: "host" },
      { tool: "WebSearch", match: "any", value: "q" },
      { tool: "WebSearch", match: "domain" },
    ]) expect(read({ ...offer, allows: [prefix, item] })).toEqual(pending);
  });

  it("state_change.ext.pending_permission を絞り込む", () => {
    const envelope: Envelope = {
      ...base,
      ext: {
        pending_permission: {
          request_id: "req-1",
          tool_name: "Bash",
          input: { c: "ls" },
          ts: "2026-06-11T00:00:00Z",
        },
      },
    };
    expect(pendingPermissionFrom(envelope)).toEqual({
      request_id: "req-1",
      tool_name: "Bash",
      input: { c: "ls" },
      ts: "2026-06-11T00:00:00Z",
    });
  });

  it("waiting_permission 以外の state_change(thinking 等)でも ext に乗っていれば拾う", () => {
    // ADR-0022 F3 の主眼: pending は state_change 種別を問わず持続する。
    const envelope: Envelope = {
      ...base,
      state: "thinking",
      ext: {
        pending_permission: {
          request_id: "req-1",
          tool_name: "Bash",
          ts: "2026-06-11T00:00:00Z",
        },
      },
    };
    expect(pendingPermissionFrom(envelope)?.request_id).toBe("req-1");
  });

  it("ext 無し・pending_permission 無し・形不正は null", () => {
    expect(pendingPermissionFrom(base)).toBeNull();
    expect(pendingPermissionFrom({ ...base, ext: {} })).toBeNull();
    expect(
      pendingPermissionFrom({
        ...base,
        ext: { pending_permission: { tool_name: "Bash" } },
      }),
    ).toBeNull();
  });
});

describe("pendingQuestionFrom (ADR-0027)", () => {
  const base: Envelope = {
    version: "0",
    agent_id: "a",
    ts: "2026-07-03T00:00:00Z",
    type: "state_change",
    state: "waiting_question",
  };
  const questions = [
    {
      question: "どれ?",
      header: "選択",
      multiSelect: false,
      options: [
        { label: "A", description: "a" },
        { label: "B", description: "b" },
      ],
    },
  ];

  it("state_change.ext.pending_question を絞り込む", () => {
    const envelope: Envelope = {
      ...base,
      ext: {
        pending_question: {
          request_id: "q-1",
          questions,
          ts: "2026-07-03T00:00:00Z",
        },
      },
    };
    expect(pendingQuestionFrom(envelope)?.request_id).toBe("q-1");
    expect(pendingQuestionFrom(envelope)?.questions).toEqual(questions);
  });

  it("waiting_question 以外の state_change でも ext に乗っていれば拾う", () => {
    const envelope: Envelope = {
      ...base,
      state: "tool_running",
      ext: { pending_question: { request_id: "q-1", questions } },
    };
    expect(pendingQuestionFrom(envelope)?.request_id).toBe("q-1");
  });

  it("ext 無し・pending_question 無し・questions 非配列は null", () => {
    expect(pendingQuestionFrom(base)).toBeNull();
    expect(pendingQuestionFrom({ ...base, ext: {} })).toBeNull();
    expect(
      pendingQuestionFrom({
        ...base,
        ext: { pending_question: { request_id: "q-1", questions: "no" } },
      }),
    ).toBeNull();
  });
});

describe("permissionControlFrom — turn_id optional (issue #359 M1)", () => {
  const base: Envelope = {
    version: "0",
    agent_id: "a",
    ts: "2026-09-17T00:00:00Z",
    type: "state_change",
    state: "idle",
  };

  const cell = { sandbox: "workspace-write", network_access: false };
  const submitted = { revision: 1, requested: cell, execution_id: "e1" };
  const effectiveNoTurn = {
    revision: 1,
    requested: cell,
    execution_id: "e1",
    session_id: "s1",
    network_access: false,
    permission: { sandbox: "workspace-write", approval: "never", enforcement: "advisory" },
  };
  const appliedControl = {
    revision: 1,
    requested: cell,
    status: "applied",
    constraints: { approval: "never", enforcement: "advisory" },
    submitted,
    effective: effectiveNoTurn,
  };

  it("accepts an applied control whose effective observation omits turn_id (advisory antigravity)", () => {
    const parsed = permissionControlFrom({
      ...base,
      ext: { permission_control: appliedControl },
    });
    expect(parsed).not.toBeNull();
    expect(parsed?.status).toBe("applied");
  });

  it("still rejects an applied control whose effective turn_id is present but empty", () => {
    const parsed = permissionControlFrom({
      ...base,
      ext: {
        permission_control: {
          ...appliedControl,
          effective: { ...effectiveNoTurn, turn_id: "" },
        },
      },
    });
    expect(parsed).toBeNull();
  });
});

describe("modelsFrom (#54)", () => {
  const base: Envelope = {
    version: "0",
    agent_id: "a",
    ts: "2026-06-11T00:00:00Z",
    type: "state_change",
    state: "idle",
  };

  it("ext.models を ModelOption[] に整形する(effort_levels/description の有無)", () => {
    const envelope: Envelope = {
      ...base,
      ext: {
        models: [
          {
            value: "default",
            display_name: "Default",
            description: "d",
            effort_levels: ["low", "high", "max"],
            default_effort: "high",
            resolved_model: "claude-sonnet-5",
          },
          { value: "haiku", display_name: "Haiku" },
        ],
      },
    };
    expect(modelsFrom(envelope)).toEqual([
      {
        value: "default",
        display_name: "Default",
        description: "d",
        effort_levels: ["low", "high", "max"],
        default_effort: "high",
        resolved_model: "claude-sonnet-5",
      },
      { value: "haiku", display_name: "Haiku" },
    ]);
  });

  it("ext 無し・models 非配列・必須欠落エントリは除外し空配列", () => {
    expect(modelsFrom(base)).toEqual([]);
    expect(modelsFrom({ ...base, ext: {} })).toEqual([]);
    expect(modelsFrom({ ...base, ext: { models: "x" } })).toEqual([]);
    expect(
      modelsFrom({
        ...base,
        ext: { models: [{ value: "x" }, { display_name: "y" }] },
      }),
    ).toEqual([]);
  });

  it("effort_levels の非文字列要素は除去し、非配列は省略する", () => {
    const envelope: Envelope = {
      ...base,
      ext: {
        models: [
          { value: "m", display_name: "M", effort_levels: ["low", 3, "high"] },
          { value: "n", display_name: "N", effort_levels: "high" },
        ],
      },
    };
    const out = modelsFrom(envelope);
    expect(out[0]?.effort_levels).toEqual(["low", "high"]);
    expect(out[1]).not.toHaveProperty("effort_levels");
  });

  it("resolved_model は文字列だけを保持し、欠落・不正値では property を生やさない", () => {
    const out = modelsFrom({
      ...base,
      ext: {
        models: [
          {
            value: "sonnet",
            display_name: "Sonnet",
            resolved_model: "claude-sonnet-5",
          },
          { value: "haiku", display_name: "Haiku" },
          { value: "empty", display_name: "Empty", resolved_model: "" },
          { value: "bad", display_name: "Bad", resolved_model: 42 },
        ],
      },
    });
    expect(out[0]?.resolved_model).toBe("claude-sonnet-5");
    expect(out[1]).not.toHaveProperty("resolved_model");
    expect(out[2]).not.toHaveProperty("resolved_model");
    expect(out[3]).not.toHaveProperty("resolved_model");
  });
});

describe("logOf / resultOf / isReplyEnvelope", () => {
  const log: Envelope = {
    version: "0",
    agent_id: "a",
    ts: "2026-06-11T00:00:00Z",
    type: "log",
    state: "thinking",
  };

  it("log payload を絞り込み、kind 無し・他 type は null", () => {
    expect(logOf({ ...log, payload: { kind: "assistant", text: "hi" } })).toEqual(
      { kind: "assistant", text: "hi" },
    );
    expect(logOf({ ...log, payload: { kind: "user", text: "go" } })).toEqual(
      { kind: "user", text: "go" },
    );
    expect(logOf({ ...log, payload: {} })).toBeNull();
    expect(logOf({ ...log, type: "state_change" })).toBeNull();
  });

  it("result payload を絞り込み、他 type は null", () => {
    expect(
      resultOf({
        ...log,
        type: "result",
        state: "done",
        payload: { text: "done", is_error: false },
      }),
    ).toEqual({ text: "done", is_error: false });
    expect(resultOf(log)).toBeNull();
  });

  it("isReplyEnvelope は log/result/inter_agent_message/session_boundary が true", () => {
    expect(isReplyEnvelope(log)).toBe(true);
    expect(isReplyEnvelope({ ...log, type: "result" })).toBe(true);
    expect(isReplyEnvelope({ ...log, type: "inter_agent_message" })).toBe(true);
    // phase-17 17-7: session_boundary は transcript 用 marker で
    // latest-state map を上書きしない。review round 1 finding 対応。
    expect(isReplyEnvelope({ ...log, type: "session_boundary" })).toBe(true);
    expect(isReplyEnvelope({ ...log, type: "state_change" })).toBe(false);
    expect(isReplyEnvelope({ ...log, type: "permission_request" })).toBe(false);
  });
});

describe("taskOf / parseTasks (ADR-0019/0047/0048, issue #170)", () => {
  const base: Envelope = {
    version: "0",
    agent_id: "host-a.p",
    ts: "2026-08-09T00:00:00Z",
    type: "task",
    state: "tool_running",
  };
  const validPayload = {
    kind: "started" as const,
    agent_id: "host-a.p",
    task_id: "t1",
    task_type: "local_agent",
    status: "running" as const,
  };

  it("整形済み payload を絞り込む", () => {
    expect(taskOf({ ...base, payload: validPayload })).toEqual(validPayload);
  });

  it("type が task 以外なら null", () => {
    expect(
      taskOf({ ...base, type: "state_change", payload: validPayload }),
    ).toBeNull();
  });

  it.each([
    ["kind 欠落", { ...validPayload, kind: undefined }],
    ["kind 不正値", { ...validPayload, kind: "bogus" }],
    ["agent_id 欠落", { ...validPayload, agent_id: undefined }],
    ["task_id 欠落", { ...validPayload, task_id: undefined }],
    ["task_type 欠落", { ...validPayload, task_type: undefined }],
    ["status 欠落", { ...validPayload, status: undefined }],
    ["payload 無し", undefined],
  ])("%s は null (fail-visible, coerce しない)", (_label, payload) => {
    expect(taskOf({ ...base, payload } as unknown as Envelope)).toBeNull();
  });

  // N2 (クロエ 2026-08-09): status は前方互換のため非空文字列チェックのみ —
  // 閉じた4値 enum に一致しなくても null にしない。
  it("status が未知値でも(閉じた4値に一致しなくても)前方互換で narrowing する (N2)", () => {
    const event = taskOf({
      ...base,
      payload: { ...validPayload, status: "future-status-value" },
    });
    expect(event).not.toBeNull();
    expect(event?.status).toBe("future-status-value");
  });

  it("parseTasks は outer key と envelope/payload identity が一致する task だけを受け入れる", () => {
    const t2 = { ...base, payload: { ...validPayload, task_id: "t2" } };
    // t3 は payload が不正なので、snapshot 内に残して後段の consumer へ
    // 送るのではなく parse boundary で落とす。
    const t3 = { ...base, payload: { kind: "started" } };
    expect(
      parseTasks({
        "host-a.p": {
          t1: { ...base, payload: validPayload },
          t2,
          t3,
        },
        // agent_id の枝自体が非オブジェクトなら drop。
        "host-b.p": "not an object",
        // envelope 自体が不正 (agent_id 欠落) なものは枝ごと drop
        // (中身が空になるので上位キーごと落ちる)。
        "host-c.p": { t4: { ...base, agent_id: undefined, payload: validPayload } },
        // type が task でない値も drop。
        "host-d.p": { t5: { ...base, type: "state_change", payload: validPayload } },
      }),
    ).toEqual({
      "host-a.p": { t1: { ...base, payload: validPayload }, t2 },
    });
  });

  it("parseTasks は snapshot outer agent/task key と envelope/payload の不一致を拒否する", () => {
    const foreignChild = {
      ...base,
      agent_id: "host-b.p",
      payload: { ...validPayload, agent_id: "host-b.p" },
    };
    const mismatchedTaskId = {
      ...base,
      payload: { ...validPayload, task_id: "payload-t1" },
    };
    const mismatchedPayloadAgent = {
      ...base,
      payload: { ...validPayload, agent_id: "host-b.p" },
    };

    expect(
      parseTasks({
        "host-a.p": {
          t2: { ...foreignChild, payload: { ...foreignChild.payload, task_id: "t2" } },
          "outer-t1": mismatchedTaskId,
          t1: mismatchedPayloadAgent,
        },
      }),
    ).toEqual({});
  });

  it("parseTasks は非オブジェクト入力を {} に倒す", () => {
    expect(parseTasks(undefined)).toEqual({});
    expect(parseTasks(null)).toEqual({});
    expect(parseTasks("nope")).toEqual({});
  });

  // Security review (issue #170 fix-round, 2026-08-09): agent_id/task_id
  // の wire charset は "__proto__" を禁止していない — 素の {} への bracket
  // 代入だと Object.prototype の __proto__ アクセサ経由で対象オブジェクトの
  // [[Prototype]] を書き換えてしまう(prototype pollution)。fix 後は
  // Object.create(null) ベースなのでキー名に関わらず通常の own property に
  // なる。
  //
  // JS のオブジェクトリテラル構文はリテラルキー "__proto__" 自体を特別
  // 扱いする(Annex B、own property の作成ではなく [[Prototype]] 設定に
  // なる)ため、この攻撃入力はオブジェクトリテラルは経由できない(内側は
  // もちろん、外側のリテラルキーとして "__proto__" を書いた時点で
  // JSON.stringify にすら乗らない own property が消える)。実配線と同じ
  // 生の JSON テキストを JSON.parse する経路でのみ、CreateDataProperty
  // 由来の本物の own property "__proto__" を持つ値を再現できる。
  it("parseTasks は agent_id/task_id が \"__proto__\" でも prototype pollution を起こさない", () => {
    const polluted = {
      ...base,
      agent_id: "__proto__",
      payload: { ...validPayload, agent_id: "__proto__", task_id: "__proto__" },
    };
    const t2 = {
      ...base,
      agent_id: "__proto__",
      payload: { ...validPayload, agent_id: "__proto__", task_id: "t2" },
    };
    const wire = JSON.parse(
      `{"__proto__": {"__proto__": ${JSON.stringify(polluted)}, "t2": ${JSON.stringify(t2)}}}`,
    );
    expect(Object.prototype.hasOwnProperty.call(wire, "__proto__")).toBe(true);

    const tasks = parseTasks(wire);

    // 汚染されていれば Object.prototype 自体に task_id/kind 等が生え、
    // 無関係の新規オブジェクトにも波及する。
    expect(({}) as Record<string, unknown>).not.toHaveProperty("task_id");
    expect(Object.getPrototypeOf({})).toBe(Object.prototype);
    // 正常な own property としては拾われている(値そのものは壊れていない)。
    expect(
      Object.prototype.hasOwnProperty.call(tasks, "__proto__"),
    ).toBe(true);
    const agentTasks = tasks["__proto__"] as Record<string, Envelope>;
    expect(Object.prototype.hasOwnProperty.call(agentTasks, "__proto__")).toBe(
      true,
    );
    expect(agentTasks["__proto__"]).toEqual(polluted);
    expect(agentTasks["t2"]).toBeDefined();
  });

  describe("applyTaskEnvelope", () => {
    it("kind=started/updated は (agent_id, task_id) をキーに upsert する (ADR-0019 F4 +1)", () => {
      const started = { ...base, payload: validPayload };
      const afterStart = applyTaskEnvelope({}, started);
      expect(afterStart).toEqual({ "host-a.p": { t1: started } });

      const updated = {
        ...base,
        payload: { ...validPayload, kind: "updated" as const, summary: "half" },
      };
      const afterUpdate = applyTaskEnvelope(afterStart, updated);
      expect(afterUpdate).toEqual({ "host-a.p": { t1: updated } });
    });

    it("outer agent_id と payload.agent_id が違う live task は取り込まない", () => {
      const mismatched = {
        ...base,
        payload: { ...validPayload, agent_id: "host-b.p" },
      };
      const tasks: TaskTable = {};
      expect(applyTaskEnvelope(tasks, mismatched)).toBe(tasks);
    });

    it("kind=completed は (agent_id, task_id) を除去し、空になった agent の枝も剪定する (ADR-0019 F4 -1)", () => {
      const started = { ...base, payload: validPayload };
      const seeded = applyTaskEnvelope({}, started);
      const completed = {
        ...base,
        payload: { ...validPayload, kind: "completed" as const, status: "completed" as const },
      };
      expect(applyTaskEnvelope(seeded, completed)).toEqual({});
    });

    it("他の task_id は完了しても残る", () => {
      const t2 = {
        ...base,
        payload: { ...validPayload, task_id: "t2" },
      };
      let tasks = applyTaskEnvelope({}, { ...base, payload: validPayload });
      tasks = applyTaskEnvelope(tasks, t2);
      const completeT1 = {
        ...base,
        payload: { ...validPayload, kind: "completed" as const, status: "completed" as const },
      };
      expect(applyTaskEnvelope(tasks, completeT1)).toEqual({
        "host-a.p": { t2 },
      });
    });

    // M1 fix-round (2026-08-09, ふじ round1 must-fix): 同一 task_id を持つ
    // 2 agent は独立に管理され、片方の completed が他方を消してはならない。
    it("同一 task_id を持つ 2 agent は独立に管理される (M1 fix-round)", () => {
      const agentA = { ...base, agent_id: "host-a.p", payload: validPayload };
      const agentB = {
        ...base,
        agent_id: "host-b.p",
        payload: { ...validPayload, agent_id: "host-b.p" },
      };
      let tasks = applyTaskEnvelope({}, agentA);
      tasks = applyTaskEnvelope(tasks, agentB);
      expect(tasks).toEqual({
        "host-a.p": { t1: agentA },
        "host-b.p": { t1: agentB },
      });

      const completeA = {
        ...base,
        agent_id: "host-a.p",
        payload: { ...validPayload, kind: "completed" as const, status: "completed" as const },
      };
      const afterCompleteA = applyTaskEnvelope(tasks, completeA);
      expect(afterCompleteA).toEqual({ "host-b.p": { t1: agentB } });
    });

    // Security review round 2 (issue #170, 2026-08-09): round 1 のコメント
    // は「agentTasks が truthy になるのは先行する safe な upsert 経由の
    // みで、それが __proto__ アクセサを既に shadow している」と主張して
    // いたが、これは誤りだった — round 2 レビューが指摘し実測で反証: 素の
    // `{}`(App.svelte の初期値そのもの)に対して `tasks["__proto__"]` を
    // 読むだけで、一度も書き込みが無くても継承された Object.prototype が
    // 返り(truthy)、"toString"/"constructor" 等も `in` 演算子でプロトタ
    // イプチェーン越しに真になる。実害は prototype pollution ではなく
    // 「同一参照を返す」契約違反(無駄な再描画)に留まるが、本物の穴では
    // あった。fix: agentTasks の読み取りと task_id の存在確認を両方
    // hasOwnProperty ベースへ変更(コード側コメント参照)。
    it("agent_id/task_id が Object.prototype のメンバ名と衝突しても同一参照を返す (round2 fix-round)", () => {
      const tasks: TaskTable = {};
      // 一度も書き込みの無い素の {} に対し、Object.prototype のメンバ名を
      // agent_id/task_id に持つ completed envelope を投げる — hasOwnProperty
      // ガード無しだと tasks["__proto__"] は継承された Object.prototype
      // (truthy) を返し、"toString" in agentTasks も真になってしまう。
      const phantomComplete = {
        ...base,
        agent_id: "__proto__",
        payload: {
          ...validPayload,
          agent_id: "__proto__",
          task_id: "toString",
          kind: "completed" as const,
          status: "completed" as const,
        },
      };
      expect(applyTaskEnvelope(tasks, phantomComplete)).toBe(tasks);
    });

    it("task 以外の envelope 型・不正 payload は no-op で同一参照を返す", () => {
      const tasks = applyTaskEnvelope({}, { ...base, payload: validPayload });
      expect(applyTaskEnvelope(tasks, { ...base, type: "state_change" })).toBe(
        tasks,
      );
      expect(
        applyTaskEnvelope(tasks, { ...base, payload: { kind: "started" } }),
      ).toBe(tasks);
    });

    it("未知 task_id への completed は no-op で同一参照を返す", () => {
      const tasks = applyTaskEnvelope({}, { ...base, payload: validPayload });
      const completeUnknown = {
        ...base,
        payload: {
          ...validPayload,
          task_id: "never-started",
          kind: "completed" as const,
          status: "completed" as const,
        },
      };
      expect(applyTaskEnvelope(tasks, completeUnknown)).toBe(tasks);
    });

    it("未知 agent_id への completed は no-op で同一参照を返す", () => {
      const tasks = applyTaskEnvelope({}, { ...base, payload: validPayload });
      const completeUnknownAgent = {
        ...base,
        agent_id: "host-never-seen.p",
        payload: {
          ...validPayload,
          agent_id: "host-never-seen.p",
          kind: "completed" as const,
          status: "completed" as const,
        },
      };
      expect(applyTaskEnvelope(tasks, completeUnknownAgent)).toBe(tasks);
    });
  });

  // M3/クロエ M1 fix-round (2026-08-09, issue #170): client 側の disconnect
  // purge 契約。App.svelte の onEnvelope が state_change disconnected 受信
  // 時に呼ぶ。
  describe("purgeTasksForAgent", () => {
    it("該当 agent_id の task を全て除去する", () => {
      const agentA = { ...base, agent_id: "host-a.p", payload: validPayload };
      const agentB = {
        ...base,
        agent_id: "host-b.p",
        payload: { ...validPayload, agent_id: "host-b.p" },
      };
      let tasks = applyTaskEnvelope({}, agentA);
      tasks = applyTaskEnvelope(tasks, agentB);

      expect(purgeTasksForAgent(tasks, "host-a.p")).toEqual({
        "host-b.p": { t1: agentB },
      });
    });

    it("未知 agent_id は no-op で同一参照を返す", () => {
      const tasks = applyTaskEnvelope({}, { ...base, payload: validPayload });
      expect(purgeTasksForAgent(tasks, "host-never-seen.p")).toBe(tasks);
    });

    // Security review round 2 (issue #170, 2026-08-09): 同じ hasOwnProperty
    // ガードが purgeTasksForAgent 側にも要る — `in` はプロトタイプ
    // チェーンを辿るため、素の {} でも "toString" 等は真になる。
    it("agent_id が Object.prototype のメンバ名と衝突しても同一参照を返す (round2 fix-round)", () => {
      const tasks: TaskTable = {};
      expect(purgeTasksForAgent(tasks, "toString")).toBe(tasks);
      expect(purgeTasksForAgent(tasks, "__proto__")).toBe(tasks);
    });
  });

  // M2 fix-round (2026-08-09, ふじ round 2): App.svelte の
  // activeTaskCountByAgent 派生を抽出した純粋関数。ここも既存規約通り
  // mount 無しで固定する。
  describe("computeActiveTaskCountByAgent", () => {
    it("agent ごとの active task 件数を数える", () => {
      const agentA = { ...base, agent_id: "host-a.p", payload: validPayload };
      const agentB = {
        ...base,
        agent_id: "host-b.p",
        payload: { ...validPayload, agent_id: "host-b.p", task_id: "t2" },
      };
      let tasks = applyTaskEnvelope({}, agentA);
      tasks = applyTaskEnvelope(tasks, agentB);
      tasks = applyTaskEnvelope(tasks, {
        ...base,
        agent_id: "host-a.p",
        payload: { ...validPayload, task_id: "t3" },
      });

      expect(computeActiveTaskCountByAgent(tasks)).toEqual({
        "host-a.p": 2,
        "host-b.p": 1,
      });
    });

    it("空の tasks table では空の Record を返す", () => {
      expect(computeActiveTaskCountByAgent({})).toEqual({});
    });

    // Literal counts: deriving them from the excluded set would keep passing
    // after a type fell out of it.
    it.each([
      ["local_agent", 1], ["local_workflow", 1], ["remote_agent", 1],
      ["in_process_teammate", 1], ["local_bash", 0], ["monitor_ws", 0],
      ["monitor_mcp", 0], ["mcp_task", 0], ["dream", 0],
      ["a_type_from_a_later_cli", 1],
    ])("counts a %s task as %i", (taskType, expected) => {
      const payload = { ...validPayload, task_type: taskType };
      const tasks = applyTaskEnvelope({}, { ...base, payload });
      expect(computeActiveTaskCountByAgent(tasks)).toEqual({
        [base.agent_id]: expected,
      });
    });

    // M2 の本体: agent_id="__proto__" は plain {} 上の bracket 代入
    // (counts[agentId] = n) では own property にならず、count が消える
    // (リングが点かない) — Object.create(null) でないと再発する。
    it("agent_id が __proto__ でも own count entry が作られる (M2 fix-round)", () => {
      const envelope = {
        ...base,
        agent_id: "__proto__",
        payload: { ...validPayload, agent_id: "__proto__" },
      };
      const tasks = applyTaskEnvelope({}, envelope);

      const counts = computeActiveTaskCountByAgent(tasks);
      expect(Object.prototype.hasOwnProperty.call(counts, "__proto__")).toBe(
        true,
      );
      expect(counts["__proto__"]).toBe(1);
    });
  });

  it.each(["live", "snapshot"])("filters the reserved checklist pair on %s input", source => {
    const id = base.agent_id;
    const child = { ...base, payload: validPayload };
    const legacy = {
      ...base,
      payload: {
        ...validPayload,
        kind: "updated",
        task_id: "tasklist",
        task_type: "tasklist",
        items: [{ text: "retired checklist", status: "pending" }],
      },
    };
    const tasks = source === "live"
      ? applyTaskEnvelope(applyTaskEnvelope({}, child), legacy)
      : parseTasks({ [id]: { t1: child, tasklist: legacy } });
    expect(tasks).toEqual({ [id]: { t1: child } });
    expect(computeActiveTaskCountByAgent(tasks)).toEqual({ [id]: 1 });
  });

  it.each([
    ["tasklist", "local_agent"],
    ["t1", "tasklist"],
  ])("keeps the previous child behavior for a one-sided reservation %s/%s", (taskId, taskType) => {
    const id = base.agent_id;
    const child = { ...base, payload: { ...validPayload, task_id: taskId, task_type: taskType } };
    expect(applyTaskEnvelope({}, child)).toEqual({ [id]: { [taskId]: child } });
    expect(parseTasks({ [id]: { [taskId]: child } })).toEqual({ [id]: { [taskId]: child } });
  });

  // issue #170 follow-up (2026-08-10, マスター指摘): AgentDetail 用の
  // ガード付き活性タスク数。disconnected な envelope
  // (`directoryEnvelope()` の合成 envelope も state: "disconnected" を
  // 共有する) では stale な activeTaskCountByAgent を素通ししない
  // (クロエ 2026-08-10)。
  describe("activeTaskCountForDetail", () => {
    it("disconnected でなければ activeTaskCountByAgent をそのまま返す", () => {
      const envelope = { ...base, agent_id: "host-a.p" };
      expect(activeTaskCountForDetail(envelope, { "host-a.p": 2 })).toBe(2);
    });

    it("activeTaskCountByAgent に該当エントリが無ければ 0", () => {
      const envelope = { ...base, agent_id: "host-a.p" };
      expect(activeTaskCountForDetail(envelope, {})).toBe(0);
    });

    it("disconnected なら activeTaskCountByAgent に値があっても 0 (クロエ 2026-08-10)", () => {
      const envelope = {
        ...base,
        agent_id: "host-a.p",
        state: "disconnected" as const,
      };
      // stale な tasks purge 漏れ・directoryEnvelope() 合成 envelope の
      // どちらもこの一本の分岐でガードされることを固定する。
      expect(activeTaskCountForDetail(envelope, { "host-a.p": 3 })).toBe(0);
    });
  });

  // ふじ round1 M3 必須 regression: started -> parent disconnect -> live
  // accumulator empty。App.svelte の onEnvelope は type="task" を
  // applyTaskEnvelope で処理し、state_change disconnected を
  // purgeTasksForAgent で処理する — この 2 関数の合成が実際の client 側
  // フローそのものなので、mount 無しでここに固定する(このリポジトリの
  // 既存規約: App.svelte 内の配線はテストせず、protocol.ts の純粋関数側で
  // 固定する)。
  it("started -> 親の disconnected state_change -> tasks が空になる (M3 必須 regression)", () => {
    const started = { ...base, payload: validPayload };
    let tasks = applyTaskEnvelope({}, started);
    expect(tasks).toEqual({ "host-a.p": { t1: started } });

    // App.svelte: envelope.state === "disconnected" を受けたら
    // purgeTasksForAgent(tasks, envelope.agent_id) を呼ぶ。
    tasks = purgeTasksForAgent(tasks, "host-a.p");
    expect(tasks).toEqual({});
  });
});

describe("interAgentMessageOf (protocol-inter-agent, phase-8)", () => {
  const base: Envelope = {
    version: "0",
    agent_id: "agent-a",
    ts: "2026-06-29T00:00:00Z",
    type: "inter_agent_message",
    state: "tool_running",
  };

  const project = (delivery_authority: unknown, payload = {}) =>
    messageDelivery({ ...base, payload: { delivery_authority, ...payload } });

  it("hides only confirmed normal and separates synthetic notices", () => {
    const normal = { requested: "normal", granted: "normal" };
    expect(project(normal)).toBeNull();
    expect(project(normal, { delivery_intent: "normal" })).toBeNull();
    expect(messageDelivery({ ...base, type: "log" })).toBeNull();
    expect(messageDelivery({
      ...base, agent_id: "server", payload: { turn_number: 0 },
    })).toBe("notice");
    expect(messageDelivery({
      ...base, agent_id: "server", payload: { turn_number: 1 },
    })).toMatchObject({ requested: "normal", granted: null });
  });

  it.each([
    ["early", "early"], ["early", "normal"], ["yield", "yield"],
    ["yield", "early"], ["yield", "normal"],
  ])("projects only display fields for %s to %s", (requested, granted) => {
    const result = project({
      requested, granted, downgrade: "early_quota", work_id: "work",
      yield_token: "private", authority_epoch: 100,
    }, { delivery_intent: "normal", work_id: "other" });
    expect(result).toStrictEqual({
      requested, granted,
      downgrade: requested !== granted ? "early_quota" : undefined,
      work_id: requested === "yield" ? "work" : undefined,
    });
  });

  it("never supplies a missing or impossible grant", () => {
    const unrecorded = (requested: string | null) =>
      expect.objectContaining({ requested, granted: null });
    expect(project(undefined)).toEqual(unrecorded("normal"));
    expect(project(null, { delivery_intent: "early" }))
      .toEqual(unrecorded("early"));
    expect(project({ granted: "normal" })).toEqual(unrecorded("normal"));
    expect(project({ requested: "future", granted: "normal" }))
      .toEqual(unrecorded(null));
    expect(project([], { delivery_intent: 123 })).toEqual(unrecorded(null));
    expect(project({ requested: "future", granted: "normal" },
      { delivery_intent: "early" })).toEqual(unrecorded("early"));
    expect(project({ requested: "normal", granted: "early" }))
      .toEqual(unrecorded("normal"));
    expect(project({ requested: "normal", granted: "yield" }))
      .toEqual(unrecorded("normal"));
    expect(project({ requested: "early", granted: "yield" }))
      .toEqual(unrecorded("early"));
    expect(project({ requested: "yield", granted: {} }))
      .toEqual(unrecorded("yield"));
  });

  it("bounds the two free text fields on both copies", () => {
    const grant = { requested: "yield", granted: "normal" };
    const work_id = "w".repeat(128);
    const downgrade = "d".repeat(64);
    expect(project({ ...grant, work_id, downgrade }))
      .toMatchObject({ work_id, downgrade });
    expect(project({ ...grant, work_id: work_id + "x",
      downgrade: downgrade + "x" }))
      .toMatchObject({ work_id: null, downgrade: null });
    expect(project(grant, { work_id: work_id + "x" }))
      .toMatchObject({ work_id: null, downgrade: undefined });
    expect(project({ ...grant, work_id: {}, downgrade: ["reason"] }))
      .toMatchObject({ work_id: null, downgrade: null });
  });

  it("to/kind/body を備えた inter_agent_message を返す", () => {
    const env: Envelope = {
      ...base,
      payload: {
        to: "agent-b",
        conversation_id: "cnv-1",
        turn_number: 2,
        kind: "propose",
        body: "CSV にしよう",
        meta: { done: false, propose_next: "B の意見" },
        owner: { kind: "user", id: "operator" },
      },
    };
    const out = interAgentMessageOf(env);
    expect(out?.to).toBe("agent-b");
    expect(out?.kind).toBe("propose");
    expect(out?.body).toBe("CSV にしよう");
  });

  it("型違いの envelope や payload 欠落は null", () => {
    expect(interAgentMessageOf({ ...base, type: "log" })).toBeNull();
    // base にそもそも payload は無いのでスプレッドのみで「payload 欠落」を表現
    // (exactOptionalPropertyTypes 下で `payload: undefined` を渡すと型エラー)。
    expect(interAgentMessageOf({ ...base })).toBeNull();
    expect(
      interAgentMessageOf({ ...base, payload: { to: "b", kind: "propose" } }),
    ).toBeNull();
  });
});

describe("inter-agent history replay (#102)", () => {
  const message: Envelope = {
    version: "0",
    agent_id: "agent-a",
    ts: "2026-07-13T05:00:00Z",
    type: "inter_agent_message",
    state: "idle",
    payload: {
      to: "agent-b",
      conversation_id: "cnv-105",
      turn_number: 1,
      kind: "inform",
      body: "復元対象",
    },
  };
  const log: Envelope = {
    ...message,
    ts: "2026-07-13T04:59:00Z",
    type: "log",
  };

  it("parseHistoryReset does not read preserve_inter_agent, whatever its value", () => {
    for (const preserve of [undefined, true, false, "yes"]) {
      const payload = preserve === undefined
        ? { agent_id: "agent-a" }
        : { agent_id: "agent-a", preserve_inter_agent: preserve };
      expect(parseHistoryReset(payload)).toEqual({ agent_id: "agent-a" });
    }
    expect(
      parseHistoryReset({
        agent_id: "agent-a",
        preserve_inter_agent: true,
        replay_id: "replay-1",
      }),
    ).toEqual({ agent_id: "agent-a", replay_id: "replay-1" });
  });

  it("parseHistoryReset rejects a malformed payload and drops an empty replay_id", () => {
    expect(parseHistoryReset(null)).toBeNull();
    expect(parseHistoryReset("agent-a")).toBeNull();
    expect(parseHistoryReset({})).toBeNull();
    expect(parseHistoryReset({ agent_id: 1 })).toBeNull();
    expect(parseHistoryReset({ agent_id: "agent-a", replay_id: "" })).toEqual({
      agent_id: "agent-a",
    });
  });

  it("resume replay completion は agent_id と replay_id が揃う場合だけ受け取る", () => {
    expect(
      parseHistoryReplayComplete({ agent_id: "agent-a", replay_id: "replay-1" }),
    ).toEqual({ agent_id: "agent-a", replay_id: "replay-1" });
    expect(parseHistoryReplayComplete({ agent_id: "agent-a" })).toBeNull();
    expect(parseHistoryReplayComplete({ replay_id: "replay-1" })).toBeNull();
  });

  it("server synthetic IA は同 ts/seq でも recipient ごとに merge で別行を保つ", () => {
    const first: Envelope = {
      ...message,
      agent_id: "server",
      session_id: "quota-session",
      seq: 42,
      payload: { ...message.payload!, to: "agent-a" },
    };
    const second: Envelope = {
      ...first,
      payload: { ...first.payload!, to: "agent-b" },
    };
    expect(mergeTranscriptEntries([], [first, second])).toEqual([first, second]);
  });

  // issue #128: 同一ペアが 2 本以上の conversation を並行中に片方が
  // 切断すると、server は各 conversation ごとに disconnected 通知を
  // 合成する (docs/specs/protocol-inter-agent.md 「server 合成
  // (disconnected) の規則」) — agent_id="server" / ts / payload.to は
  // 全て同一 (同じ受信者への通知が複数本届く)、conversation_id だけが
  // 異なる。上のテストが pin する recipient 分岐 (#127) は「同一
  // conversation・複数 recipient」用で、これは逆に「同一 recipient・
  // 複数 conversation」なので recipient だけでは区別できない。
  it("transcriptEntryKey は同一 recipient・異なる conversation_id の server synthetic IA を区別する (#128)", () => {
    const first: Envelope = {
      ...message,
      agent_id: "server",
      session_id: "",
      payload: {
        ...message.payload!,
        to: "agent-b",
        conversation_id: "cnv-parallel-1",
      },
    };
    const second: Envelope = {
      ...first,
      payload: { ...first.payload!, conversation_id: "cnv-parallel-2" },
    };
    expect(transcriptEntryKey(first)).not.toBe(transcriptEntryKey(second));
    expect(mergeTranscriptEntries([], [first, second])).toEqual([
      first,
      second,
    ]);
  });

  it("conversation_id を持たない envelope 同士は従来どおり key が同一になる (inter_agent_message 以外は元々 conversation_id を持たない)", () => {
    // #128 の修正は synthetic server IA の分岐にだけ conversation_id を
    // 足す。log 等の他 type は元から conversation_id を持たないので、
    // 追加後も key の末尾セグメントは常に空文字のまま — 新しい衝突源には
    // ならないことを確認する (あお注意点4)。
    const firstLog = { ...log, agent_id: "agent-a", seq: 9 };
    const secondLog = { ...log, agent_id: "agent-a", seq: 9 };
    expect(transcriptEntryKey(firstLog)).toBe(transcriptEntryKey(secondLog));
  });

  describe("parseHistoryPayload", () => {
    it("keeps inherited names through parsing and one-sided history merges", () => {
      const id = "__proto__";
      const agents = { [id]: [message] };
      const clear_watermarks = { [id]: message.ts };
      expect(Object.hasOwn(agents, id)).toBe(true);
      expect(Object.hasOwn(clear_watermarks, id)).toBe(true);
      const parsed = parseHistoryPayload({ agents, clear_watermarks });
      expect(Object.hasOwn(parsed.histories, id)).toBe(true);
      expect(parsed.clearWatermarks[id]).toBe(message.ts);
      const local = { constructor: [log] };
      const merged = mergeHistories(parsed.histories, local);
      expect(Object.hasOwn(merged, id)).toBe(true);
      expect(merged[id]).toEqual([message]);
      expect(merged["constructor"]).toEqual([log]);
      expect(mergeHistories({}, agents)[id]).toEqual([message]);
      expect(Object.getPrototypeOf(merged)).toBe(Object.prototype);
    });

    it("reads histories, clear watermarks and history_incomplete", () => {
      const parsed = parseHistoryPayload({
        agents: { "agent-a": [message] },
        clear_watermarks: { "agent-a": "2026-07-23T15:00:00Z" },
        history_projection: "per-pane-v1",
        history_incomplete: true,
      });
      expect(parsed.histories["agent-a"]).toEqual([message]);
      expect(parsed.clearWatermarks["agent-a"]).toBe("2026-07-23T15:00:00Z");
      expect(parsed.incomplete).toBe(true);
    });

    it("reads the same payload whatever history_projection holds", () => {
      const base = {
        agents: { "agent-a": [message] },
        clear_watermarks: { "agent-b": "2026-07-23T15:00:00Z" },
        projection_epoch: "epoch-1",
        history_incomplete: true,
      };
      const expected = parseHistoryPayload(base);
      expect(expected).toStrictEqual({
        histories: Object.assign(Object.create(null), { "agent-a": [message] }),
        clearWatermarks: Object.assign(Object.create(null), {
          "agent-b": "2026-07-23T15:00:00Z",
        }),
        projectionEpoch: "epoch-1",
        incomplete: true,
      });
      for (const marker of ["per-pane-v1", "per-pane-v2", "", 42, null]) {
        expect(
          parseHistoryPayload({ ...base, history_projection: marker }),
        ).toStrictEqual(expected);
      }
    });

    it("payload 全体が壊れていても空 map を返す (fail-safe)", () => {
      expect(parseHistoryPayload(null)).toEqual({
        histories: {},
        clearWatermarks: {},
      });
      expect(parseHistoryPayload("string")).toEqual({
        histories: {},
        clearWatermarks: {},
      });
    });
  });

  // ふじ R4 must-fix (2026-07-23): live 経路の best-effort watermark
  // filter を pin。server pre-fanout は reload 経路の authoritative filter、
  // live は wire ts を watermark 文字列と比較する best-effort 版。
  describe("R4 live watermark filter", () => {
    it("filterInterAgentTargetsByWatermark: pane watermark が envelope.ts 以上なら pane を drop", () => {
      const kept = filterInterAgentTargetsByWatermark(
        message, // message.ts = "2026-07-13T05:00:00Z"
        ["agent-a", "agent-b"],
        {
          "agent-a": "2026-07-14T00:00:00Z",
          "agent-b": "2026-01-01T00:00:00Z",
        },
      );
      // agent-a は watermark > ts で drop。agent-b は watermark < ts で keep。
      expect(kept).toEqual(["agent-b"]);
    });

    it("filterInterAgentTargetsByWatermark: watermark 未設定 pane は常に keep", () => {
      const kept = filterInterAgentTargetsByWatermark(
        message,
        ["agent-a", "agent-b"],
        {},
      );
      expect(kept).toEqual(["agent-a", "agent-b"]);
    });

    it("filterInterAgentTargetsByWatermark: 同 ts (境界) は drop (server の <= と semantics 一致)", () => {
      const kept = filterInterAgentTargetsByWatermark(
        message,
        ["agent-a"],
        { "agent-a": message.ts },
      );
      expect(kept).toEqual([]);
    });

    it("filterAfterHistoryCleared: 旧 session の非 IA は session_id filter で drop", () => {
      const stale = { ...log, session_id: "sess-old" };
      const current = { ...log, session_id: "sess-cur" };
      const kept = filterAfterHistoryCleared([stale, current], "sess-cur");
      expect(kept).toEqual([current]);
    });

    it("filterAfterHistoryCleared: 同 session の IA でも boundary >= ts なら drop (R4 helper 仕様)", () => {
      // 実機検収 2 (2026-07-23) 以降、`clearWatermark` 引数の意味は
      // 「clear 時点」から「A の現行 session 開始 (=IA 表示 boundary)」に
      // shift 済み。 pre-boundary IA が同 session_id でも drop される
      // 挙動は helper level では不変 (呼び手の意味が変わっただけ)。
      const preBoundary = {
        ...message,
        ts: "2026-07-13T05:00:00Z",
        session_id: "sess-cur",
      };
      const postBoundary = {
        ...message,
        ts: "2026-07-13T07:00:00Z",
        session_id: "sess-cur",
      };
      const kept = filterAfterHistoryCleared(
        [preBoundary, postBoundary],
        "sess-cur",
        "2026-07-13T06:00:00Z",
      );
      expect(kept).toEqual([postBoundary]);
    });

    it("filterAfterHistoryCleared: watermark 未指定なら watermark filter は無効", () => {
      const ia = { ...message, session_id: "sess-cur" };
      const kept = filterAfterHistoryCleared([ia], "sess-cur");
      expect(kept).toEqual([ia]);
    });

    it("filterAfterHistoryCleared: 非 IA は watermark filter を bypass (session_id filter のみ)", () => {
      // log は clear watermark に関係なく session_id で判断される
      // (session_id === sess-cur なら残る)。
      const nonIa = { ...log, session_id: "sess-cur" };
      const kept = filterAfterHistoryCleared(
        [nonIa],
        "sess-cur",
        "2099-01-01T00:00:00Z",
      );
      expect(kept).toEqual([nonIa]);
    });
  });

  // Exercise the production merge path (parse → applyProjectionEpoch) for
  // pane-keyed history and the live buffer.
  describe("history merge (parse → applyProjectionEpoch)", () => {
    // IA の 1 turn。sender = agent-a, receiver = agent-b。
    const ia: Envelope = {
      version: "0",
      agent_id: "agent-a",
      ts: "2026-07-23T05:00:00Z",
      seq: 1,
      type: "inter_agent_message",
      state: "tool_running",
      payload: {
        to: "agent-b",
        conversation_id: "cid-comp",
        turn_number: 1,
        kind: "inform",
        body: "hello",
      },
    };

    // The first history push of a page load (no held epoch), so the merge
    // runs against `local` as the baseline, as App.svelte's glue does.
    function applyOnHistory(
      payload: unknown,
      local: Record<string, Envelope[]> = {},
    ): Record<string, Envelope[]> {
      const parsed = parseHistoryPayload(payload);
      return applyProjectionEpoch({
        previousEpoch: null,
        incomingEpoch: parsed.projectionEpoch,
        histories: parsed.histories,
        incomingWatermarks: parsed.clearWatermarks,
        previousWatermarks: {},
        baseline: local,
        sinceJoin: local,
      }).logs;
    }

    it("pane-keyed history: merges each pane as sent", () => {
      // server pre-fan-out 済み: sender pane / receiver pane 双方に copy 済み。
      const payload = {
        agents: { "agent-a": [ia], "agent-b": [ia] },
        clear_watermarks: {},
      };
      const merged = applyOnHistory(payload);
      expect(merged["agent-a"]).toEqual([ia]);
      expect(merged["agent-b"]).toEqual([ia]);
    });

    it("does not copy an inter-agent row from the sender's pane to the receiver's", () => {
      const payload = {
        agents: { "agent-a": [ia] },
        clear_watermarks: {},
      };
      const merged = applyOnHistory(payload);
      expect(merged["agent-a"]).toEqual([ia]);
      expect(merged["agent-b"]).toBeUndefined();
    });

    it("local 側 live-buffer との merge も pane ごとに identity dedupe される", () => {
      // 実運用: join と history push の間に onEnvelope で live IA が
      // 届いていることがある。history 到達時に merge して同じ envelope
      // が 2 度描画されないことを pin (mergeHistories の invariant)。
      const payload = {
        agents: { "agent-a": [ia], "agent-b": [ia] },
        clear_watermarks: {},
      };
      const local: Record<string, Envelope[]> = {
        "agent-a": [ia],
        "agent-b": [ia],
      };
      const merged = applyOnHistory(payload, local);
      expect(merged["agent-a"]).toEqual([ia]);
      expect(merged["agent-b"]).toEqual([ia]);
    });
  });

  it("durable IA と SPA 残留 log を timestamp 順に merge する", () => {
    const ia2 = { ...message, ts: "2026-07-13T05:00:02Z", seq: 2 };
    const ia4 = { ...message, ts: "2026-07-13T05:00:04Z", seq: 4 };
    const log1 = { ...log, ts: "2026-07-13T05:00:01Z", seq: 1 };
    const log3 = { ...log, ts: "2026-07-13T05:00:03Z", seq: 3 };
    const log5 = { ...log, ts: "2026-07-13T05:00:05Z", seq: 5 };

    expect(
      mergeTranscriptEntries([ia2, ia4], [log1, log3, log5]).map((e) => e.seq),
    ).toEqual([1, 2, 3, 4, 5]);
  });

  it("inserts sequential replay logs between inter-agent rows already restored by replay_ia", () => {
    const ia2 = { ...message, ts: "2026-07-13T05:00:02Z", seq: 2 };
    const ia4 = { ...message, ts: "2026-07-13T05:00:04Z", seq: 4 };
    const replay = [
      { ...log, ts: "2026-07-13T05:00:01Z", seq: 1 },
      { ...log, ts: "2026-07-13T05:00:03Z", seq: 3 },
      { ...log, ts: "2026-07-13T05:00:05Z", seq: 5 },
    ];
    let transcript: Envelope[] = [ia2, ia4];
    for (const envelope of replay) {
      transcript = mergeTranscriptEntries(transcript, [envelope]);
    }

    expect(transcript.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
  });

  it("history と buffered の重複 envelope は一度だけ保持する", () => {
    expect(mergeTranscriptEntries([log, message], [log, message])).toEqual([
      log,
      message,
    ]);
  });

  it("別 sender の同 ts/seq/type envelope は fan-out transcript で潰さない", () => {
    const fromB = { ...message, agent_id: "agent-b", seq: 7 };
    const fromC = { ...message, agent_id: "agent-c", seq: 7 };
    expect(mergeTranscriptEntries([fromB], [fromC])).toEqual([fromB, fromC]);
  });
});

describe("parseHosts (#22)", () => {
  const mio = { id: "mio", name: "澪", sprite_set: "mio" };

  it("hosts マップを HostInfo 配列へ変換する", () => {
    expect(
      parseHosts({
        "lab-pc-1": {
          personas: [mio],
          cwd_allowlist: ["/home/user/proj"],
          capabilities: ["claude"],
          runner_pid: "ignored",
        },
      }),
    ).toEqual([
      {
        host_id: "lab-pc-1",
        personas: [mio],
        cwd_allowlist: ["/home/user/proj"],
        capabilities: ["claude"],
      },
    ]);
  });

  it("Antigravity CLI version は UTF-8 byte cap 内だけ保持する", () => {
    const atLimit = "界".repeat(85) + "a";
    const overLimit = "界".repeat(85) + "ab";
    expect(new TextEncoder().encode(atLimit).byteLength).toBe(256);
    expect(new TextEncoder().encode(overLimit).byteLength).toBe(257);

    const hosts = parseHosts({
      accepted: {
        personas: [mio],
        cwd_allowlist: ["/p"],
        antigravity_cli_version: atLimit,
      },
      over_limit: {
        personas: [mio],
        cwd_allowlist: ["/p"],
        antigravity_cli_version: overLimit,
      },
      malformed: {
        personas: [mio],
        cwd_allowlist: ["/p"],
        antigravity_cli_version: "agy\nversion",
      },
    });

    expect(hosts[0]?.antigravity_cli_version).toBe(atLimit);
    expect("antigravity_cli_version" in hosts[1]!).toBe(false);
    expect("antigravity_cli_version" in hosts[2]!).toBe(false);
  });

  it("personas / cwd_allowlist が欠けるエントリは捨てる", () => {
    expect(
      parseHosts({
        bad: { personas: [mio] },
        ok: { personas: [mio], cwd_allowlist: ["/p"] },
      }),
    ).toEqual([
      { host_id: "ok", personas: [mio], cwd_allowlist: ["/p"] },
    ]);
  });

  it("マップでない値は空配列", () => {
    expect(parseHosts(null)).toEqual([]);
    expect(parseHosts(undefined)).toEqual([]);
  });

  it("build_revision/build_dirty (issue #218) を保持する", () => {
    expect(
      parseHosts({
        "lab-pc-1": {
          personas: [mio],
          cwd_allowlist: ["/home/user/proj"],
          build_revision: "0123456789abcdef0123456789abcdef01234567",
          build_dirty: true,
        },
      }),
    ).toEqual([
      {
        host_id: "lab-pc-1",
        personas: [mio],
        cwd_allowlist: ["/home/user/proj"],
        build_revision: "0123456789abcdef0123456789abcdef01234567",
        build_dirty: true,
      },
    ]);
  });

  it("pre-#218 runner (build_revision/build_dirty 無し) はそのフィールド自体を持たない", () => {
    const [host] = parseHosts({
      "lab-pc-1": { personas: [mio], cwd_allowlist: ["/p"] },
    });
    expect(host).toBeDefined();
    expect("build_revision" in host!).toBe(false);
    expect("build_dirty" in host!).toBe(false);
  });

  it("build_revision/build_dirty の型崩れは無視して落とす (spoofing 防止)", () => {
    const [host] = parseHosts({
      "lab-pc-1": {
        personas: [mio],
        cwd_allowlist: ["/p"],
        build_revision: 12345,
        build_dirty: "yes",
      },
    });
    expect(host).toBeDefined();
    expect("build_revision" in host!).toBe(false);
    expect("build_dirty" in host!).toBe(false);
  });

  // issue #218 round 2 MF-3 (ふじ 差し戻し): typeof だけでは弾けない値域外
  // 文字列 (40 桁 hex でも "unknown" でもない) — round 1 は string である
  // ことしか見ておらず、任意の文字列を revision として通していた。
  // issue #218 round 3 MF-2 (ふじ 差し戻し): revision/dirty は一対の
  // narrow — round 2 はここで build_dirty が「道連れで落ちずに残る」こと
  // を意図として pin していたが、それ自体が fail-open な spoofing 経路
  // だった(malformed revision + 有効な dirty:false が生き残ると、
  // server の revision と一致したときに「確認済み clean」と誤読され
  // うる)。両方とも valid のときのみ両方残し、それ以外は両方落とす。
  it("build_revision が文字列でも値域外なら build_dirty も道連れで落とす (pair invariant)", () => {
    const [host] = parseHosts({
      "lab-pc-1": {
        personas: [mio],
        cwd_allowlist: ["/p"],
        build_revision: "not-a-real-sha",
        build_dirty: false,
      },
    });
    expect(host).toBeDefined();
    expect("build_revision" in host!).toBe(false);
    expect("build_dirty" in host!).toBe(false);
  });

  it("build_revision が valid でも build_dirty の型崩れがあれば build_revision も道連れで落とす (pair invariant 逆方向)", () => {
    const [host] = parseHosts({
      "lab-pc-1": {
        personas: [mio],
        cwd_allowlist: ["/p"],
        build_revision: "0123456789abcdef0123456789abcdef01234567",
        build_dirty: "yes",
      },
    });
    expect(host).toBeDefined();
    expect("build_revision" in host!).toBe(false);
    expect("build_dirty" in host!).toBe(false);
  });

  it("build_revision/build_dirty が両方 valid なら両方残る", () => {
    const [host] = parseHosts({
      "lab-pc-1": {
        personas: [mio],
        cwd_allowlist: ["/p"],
        build_revision: "0123456789abcdef0123456789abcdef01234567",
        build_dirty: true,
      },
    });
    expect(host).toBeDefined();
    expect(host!.build_revision).toBe("0123456789abcdef0123456789abcdef01234567");
    expect(host!.build_dirty).toBe(true);
  });

  it("build_version/build_channel も valid な pair なら保持する", () => {
    const [host] = parseHosts({
      "lab-pc-1": {
        personas: [mio],
        cwd_allowlist: ["/p"],
        build_revision: "0123456789abcdef0123456789abcdef01234567",
        build_dirty: false,
        build_version: "2026.9.0",
        build_channel: "release",
      },
    });
    expect(host?.build_version).toBe("2026.9.0");
    expect(host?.build_channel).toBe("release");
  });

  it("build_version/build_channel の pair が不完全または不正なら両方落とす", () => {
    const [partial] = parseHosts({
      "partial-host": {
        personas: [mio],
        cwd_allowlist: ["/p"],
        build_version: "2026.9.0",
      },
    });
    expect("build_version" in partial!).toBe(false);
    expect("build_channel" in partial!).toBe(false);

    const [invalid] = parseHosts({
      "invalid-host": {
        personas: [mio],
        cwd_allowlist: ["/p"],
        build_version: "not-calver",
        build_channel: "release",
      },
    });
    expect("build_version" in invalid!).toBe(false);
    expect("build_channel" in invalid!).toBe(false);
  });

  it("release pair は完全な provenance が無ければ落とす", () => {
    const [withoutProvenance] = parseHosts({
      "release-without-provenance": {
        personas: [mio],
        cwd_allowlist: ["/p"],
        build_version: "2026.9.0",
        build_channel: "release",
      },
    });
    expect("build_version" in withoutProvenance!).toBe(false);
    expect("build_channel" in withoutProvenance!).toBe(false);

    const [contradictory] = parseHosts({
      "contradictory-release": {
        personas: [mio],
        cwd_allowlist: ["/p"],
        build_revision: "unknown",
        build_dirty: true,
        build_version: "2026.9.0",
        build_channel: "release",
      },
    });
    expect("build_revision" in contradictory!).toBe(false);
    expect("build_dirty" in contradictory!).toBe(false);
    expect("build_version" in contradictory!).toBe(false);
    expect("build_channel" in contradictory!).toBe(false);
  });
});

describe("parseWrapperBuildInfo (#288)", () => {
  const info = {
    build_revision: "0123456789abcdef0123456789abcdef01234567",
    build_dirty: false,
    build_version: "2026.9.0",
    build_channel: "dev" as const,
  };

  it("accepts a complete identity", () => {
    expect(parseWrapperBuildInfo(info)).toEqual(info);
  });

  it("drops a release identity with contradictory provenance", () => {
    expect(
      parseWrapperBuildInfo({
        ...info,
        build_revision: "unknown",
        build_dirty: true,
        build_channel: "release",
      }),
    ).toBeNull();
  });

  it("drops malformed identities and keeps valid snapshot siblings", () => {
    expect(parseWrapperBuildInfo({ ...info, build_channel: "preview" })).toBeNull();
    expect(
      parseWrapperBuildInfoSnapshot({
        good: info,
        bad: { ...info, build_revision: "spoofed" },
      }),
    ).toEqual({ good: info });
  });

  it("keeps a wrapper identity under the prototype accessor name", () => {
    const snapshot = { ["__proto__"]: info };
    expect(Object.hasOwn(snapshot, "__proto__")).toBe(true);
    const parsed = parseWrapperBuildInfoSnapshot(snapshot);
    expect(Object.hasOwn(parsed, "__proto__")).toBe(true);
    expect(parsed["__proto__"]).toEqual(info);
  });

  it("treats non-map snapshots as empty", () => {
    expect(parseWrapperBuildInfoSnapshot(null)).toEqual({});
    expect(parseWrapperBuildInfoSnapshot([])).toEqual({});
  });
});

describe("parseDirectory (ADR-0030, revised issue #209 D19/D21)", () => {
  const mio = { id: "mio", name: "澪", sprite_set: "mio" };

  it("directory マップを DirectoryEntry の Record へ変換する (display_name 込み)", () => {
    expect(
      parseDirectory({
        "lab-pc-1.rev1": { persona: mio, display_name: "澪(通称)", last_seen: 1_720_000_000 },
        "lab-pc-1.rev2": { persona: mio, display_name: "澪", last_seen: null },
      }),
    ).toEqual({
      "lab-pc-1.rev1": { persona: mio, display_name: "澪(通称)", last_seen: 1_720_000_000 },
      "lab-pc-1.rev2": { persona: mio, display_name: "澪", last_seen: null },
    });
  });

  it("persona 欠落 / display_name 欠落 / 不正な entry は捨てる", () => {
    expect(
      parseDirectory({
        bad_no_persona: { display_name: "x", last_seen: 1 },
        bad_persona_null: { persona: null, display_name: "x", last_seen: 1 },
        bad_persona_no_id: { persona: { name: "x" }, display_name: "x", last_seen: 1 },
        bad_no_display_name: { persona: mio, last_seen: 1 },
        ok: { persona: mio, display_name: "澪", last_seen: 1 },
      }),
    ).toEqual({
      ok: { persona: mio, display_name: "澪", last_seen: 1 },
    });
  });

  it("last_seen が number でなければ null 化する", () => {
    expect(
      parseDirectory({
        agent: { persona: mio, display_name: "澪", last_seen: "not-a-number" },
      }),
    ).toEqual({
      agent: { persona: mio, display_name: "澪", last_seen: null },
    });
  });

  // issue #209 D21: pack が消えた entry は persona.name / sprite_set を
  // OMIT した "typed unresolved" として届く — sentinel 文字列ではなく、
  // フィールド自体が無い。id だけの persona でも display_name さえあれば
  // entry は保持される(捨てない)。
  it("persona.name / sprite_set が無い (typed unresolved) entry は id のみの persona として保持する", () => {
    expect(
      parseDirectory({
        "gone.agent": { persona: { id: "gone" }, display_name: "消えたパック", last_seen: null },
      }),
    ).toEqual({
      "gone.agent": { persona: { id: "gone" }, display_name: "消えたパック", last_seen: null },
    });
  });

  it("マップでない値は空 record", () => {
    expect(parseDirectory(null)).toEqual({});
    expect(parseDirectory(undefined)).toEqual({});
  });
});

describe("parseSessions (#22 phase-1)", () => {
  it("session 候補を絞り込み optional メタを保つ", () => {
    expect(
      parseSessions([
        { session_id: "s1", summary: "作業A", mtime: "2026-06-24T00:00:00Z" },
        { session_id: "s2" },
        { summary: "no id" },
        "bad",
      ]),
    ).toEqual([
      { session_id: "s1", summary: "作業A", mtime: "2026-06-24T00:00:00Z" },
      { session_id: "s2" },
    ]);
  });

  it("配列でない値は空配列", () => {
    expect(parseSessions(null)).toEqual([]);
    expect(parseSessions({})).toEqual([]);
  });
});

describe("hostIdFromAgentId (#22 terminate routing)", () => {
  it("末尾ドット前を host_id として復元する", () => {
    expect(hostIdFromAgentId("lab-pc-1.AbC123")).toBe("lab-pc-1");
  });
  it("host_id 自体にドットがあっても最後のドットで分割する", () => {
    expect(hostIdFromAgentId("lab.pc.1.AbC123")).toBe("lab.pc.1");
  });
  it("ドット無しはそのまま返す(runner 不在=no-op)", () => {
    expect(hostIdFromAgentId("nodot")).toBe("nodot");
  });
});

describe("buildChunkPayload (ファイルアップロード wire, ADR-0025)", () => {
  function parse(buf: ArrayBuffer): {
    upload_id: string;
    chunk_index: number;
    bytes: Uint8Array;
  } {
    const u8 = new Uint8Array(buf);
    const view = new DataView(buf);
    const idLen = view.getUint32(0, false);
    const upload_id = new TextDecoder().decode(u8.subarray(4, 4 + idLen));
    const chunk_index = view.getUint32(4 + idLen, false);
    const bytes = u8.subarray(4 + idLen + 4);
    return { upload_id, chunk_index, bytes };
  }

  it("spec layout (u32 BE upload_id_len + utf8 id + u32 BE chunk_index + bytes) で組み立てる", () => {
    const buf = buildChunkPayload("u-7a3f", 2, new Uint8Array([1, 2, 3, 4]));
    const parsed = parse(buf);
    expect(parsed.upload_id).toBe("u-7a3f");
    expect(parsed.chunk_index).toBe(2);
    expect(Array.from(parsed.bytes)).toEqual([1, 2, 3, 4]);
  });

  it("UTF-8 マルチバイト upload_id を運べる", () => {
    const buf = buildChunkPayload("う1", 0, new Uint8Array([9]));
    expect(parse(buf).upload_id).toBe("う1");
  });

  it("ATTACH_CHUNK_SIZE は spec 推奨の 64 KB", () => {
    expect(ATTACH_CHUNK_SIZE).toBe(64 * 1024);
  });
});

describe("formatAgentLabel (name(id) helper)", () => {
  const persona = { id: "ao", name: "あお", sprite_set: "ao" };
  function makeEnvelope(
    id: string,
    name?: string,
    displayName?: string,
  ): Envelope {
    return {
      version: "0",
      agent_id: id,
      ts: "2026-06-29T00:00:00Z",
      type: "state_change",
      state: "idle",
      ...(name !== undefined ? { persona: { ...persona, name } } : {}),
      ...(displayName !== undefined ? { display_name: displayName } : {}),
    };
  }

  it("persona.name と id が揃っていれば name(id) 形式", () => {
    const agents = { "lab.alpha": makeEnvelope("lab.alpha", "あお") };
    expect(formatAgentLabel(agents, "lab.alpha")).toBe("あお(lab.alpha)");
  });

  it("persona 未登録の id は bare id を返す", () => {
    expect(formatAgentLabel({}, "lab.unknown")).toBe("lab.unknown");
  });

  it("name が無い envelope は bare id を返す", () => {
    const agents = {
      "lab.beta": {
        version: "0",
        agent_id: "lab.beta",
        ts: "x",
        type: "state_change",
        state: "idle",
      } as Envelope,
    };
    expect(formatAgentLabel(agents, "lab.beta")).toBe("lab.beta");
  });

  it("synthetic server sender は server だけを返す", () => {
    expect(formatAgentLabel({}, "server")).toBe("server");
  });

  it("name が id と同一の冗長ケースは name 単体に畳む", () => {
    const id = "lab.same";
    const agents = { [id]: makeEnvelope(id, id) };
    expect(formatAgentLabel(agents, id)).toBe(id);
  });

  // issue #209 D23 追撃 (クロエ実測検証 must-fix): canonical persona.name
  // と display_name をわざと違う文字列にする食い違い fixture (D27 方針) —
  // 同じ文字列を両方に送る fixture では canonical/display_name の取り違え
  // バグを検出できない。
  it("display_name が canonical persona.name と異なる場合は display_name を優先する", () => {
    const agents = {
      "lab.gamma": makeEnvelope("lab.gamma", "あお", "改名後のあお"),
    };
    expect(formatAgentLabel(agents, "lab.gamma")).toBe(
      "改名後のあお(lab.gamma)",
    );
  });

  it("display_name の無い legacy envelope は persona.name にフォールバックする", () => {
    const agents = { "lab.delta": makeEnvelope("lab.delta", "あお") };
    expect(formatAgentLabel(agents, "lab.delta")).toBe("あお(lab.delta)");
  });
});

describe("resumeDriftFrom (ADR-0014 F1 addendum, phase-15 D8)", () => {
  const base: Envelope = {
    version: "0",
    agent_id: "a",
    ts: "2026-07-12T00:00:00Z",
    type: "state_change",
    state: "idle",
  };

  it("ext.resume_drift 未 stamp (fresh spawn) は null", () => {
    expect(resumeDriftFrom(base)).toBeNull();
    expect(resumeDriftFrom({ ...base, ext: {} })).toBeNull();
  });

  it("clean resume は空配列を返す", () => {
    const envelope: Envelope = { ...base, ext: { resume_drift: [] } };
    expect(resumeDriftFrom(envelope)).toEqual([]);
  });

  it("drift エントリを field/prev/now でパースする", () => {
    const envelope: Envelope = {
      ...base,
      ext: {
        resume_drift: [
          { field: "model", prev: "claude-opus-4-7", now: "claude-sonnet-4-6" },
          { field: "network_access", prev: false, now: true },
        ],
      },
    };
    expect(resumeDriftFrom(envelope)).toEqual([
      { field: "model", prev: "claude-opus-4-7", now: "claude-sonnet-4-6" },
      { field: "network_access", prev: false, now: true },
    ]);
  });

  it("field が欠けた malformed entry は落として残りを返す", () => {
    const envelope: Envelope = {
      ...base,
      ext: {
        resume_drift: [
          { field: "model", prev: "a", now: "b" },
          { prev: "x", now: "y" },
          "not-an-object",
          { field: "sandbox", prev: undefined, now: "workspace-write" },
        ],
      },
    };
    expect(resumeDriftFrom(envelope)).toEqual([
      { field: "model", prev: "a", now: "b" },
      { field: "sandbox", prev: undefined, now: "workspace-write" },
    ]);
  });

  it("ext.resume_drift が配列でなければ null (fresh spawn 扱い)", () => {
    const envelope: Envelope = {
      ...base,
      ext: { resume_drift: "unexpected" },
    };
    expect(resumeDriftFrom(envelope)).toBeNull();
  });
});

describe("modelSwitchStateFrom (ADR-0035 F3)", () => {
  const base: Envelope = {
    version: "0",
    agent_id: "a",
    ts: "2026-07-13T00:00:00Z",
    type: "state_change",
    state: "idle",
  };

  it("pending / effort reset / rollback error を防御的に読む", () => {
    expect(
      modelSwitchStateFrom({
        ...base,
        ext: {
          pending_model: "gpt-sol",
          pending_effort: "high",
          effort_reset: true,
          switch_error: {
            kind: "model",
            requested: "bad-slug",
            reason: "turn_failed",
            rolled_back_to: "gpt-terra",
          },
        },
      }),
    ).toEqual({
      pending_model: "gpt-sol",
      pending_effort: "high",
      effort_reset: true,
      switch_error: {
        kind: "model",
        requested: "bad-slug",
        reason: "turn_failed",
        rolled_back_to: "gpt-terra",
      },
    });
  });

  it("未指定・malformed は fail-closed default", () => {
    expect(
      modelSwitchStateFrom({
        ...base,
        ext: {
          pending_model: 1,
          effort_reset: "true",
          switch_error: { kind: "model", reason: "unknown" },
        },
      }),
    ).toEqual({
      pending_model: null,
      pending_effort: null,
      effort_reset: false,
      switch_error: null,
    });
  });

  it("switchErrorFrom はreasonを開いたstringとして保持する", () => {
    expect(
      switchErrorFrom({
        ...base,
        ext: {
          switch_error: {
            kind: "effort",
            requested: "ultra",
            reason: "future_reason",
          },
        },
      }),
    ).toEqual({
      kind: "effort",
      requested: "ultra",
      reason: "future_reason",
    });
  });
});

describe("sessionCapabilitiesFrom (ADR-0034 F1/F2)", () => {
  const base: Envelope = {
    version: "0",
    agent_id: "a",
    ts: "2026-07-12T00:00:00Z",
    type: "state_change",
    state: "idle",
  };

  it("ext.session_capabilities 未 stamp は null (fail-closed)", () => {
    expect(sessionCapabilitiesFrom(base)).toBeNull();
    expect(sessionCapabilitiesFrom({ ...base, ext: {} })).toBeNull();
  });

  it("両 boolean field が揃えばパース (Claude 相当)", () => {
    const envelope: Envelope = {
      ...base,
      ext: {
        session_capabilities: {
          supports_attachments: true,
          supports_user_input_dialog: true,
        },
      },
    };
    expect(sessionCapabilitiesFrom(envelope)).toEqual({
      supports_attachments: true,
      supports_user_input_dialog: true,
    });
  });

  it("supports_context_usage は tri-state を保存し malformed は drop (ADR-0040)", () => {
    // absent は field を出力しない — svelte 側で `=== undefined` が hide 判定。
    // explicit true / false は保存されて 3-state 分岐に流れる。
    const absent: Envelope = {
      ...base,
      ext: {
        session_capabilities: {
          supports_attachments: true,
          supports_user_input_dialog: true,
        },
      },
    };
    expect(sessionCapabilitiesFrom(absent)?.supports_context_usage).toBeUndefined();

    const supported: Envelope = {
      ...base,
      ext: {
        session_capabilities: {
          supports_attachments: true,
          supports_user_input_dialog: true,
          supports_context_usage: true,
        },
      },
    };
    expect(sessionCapabilitiesFrom(supported)?.supports_context_usage).toBe(true);

    const unsupported: Envelope = {
      ...base,
      ext: {
        session_capabilities: {
          supports_attachments: false,
          supports_user_input_dialog: true,
          supports_context_usage: false,
        },
      },
    };
    expect(sessionCapabilitiesFrom(unsupported)?.supports_context_usage).toBe(
      false,
    );

    // malformed (non-boolean) は field を drop、fail-closed で absent 相当。
    const malformed: Envelope = {
      ...base,
      ext: {
        session_capabilities: {
          supports_attachments: true,
          supports_user_input_dialog: true,
          supports_context_usage: "true",
        },
      },
    };
    expect(
      sessionCapabilitiesFrom(malformed)?.supports_context_usage,
    ).toBeUndefined();
  });

  it("model / effort switch capability は boolean のみ保持し未指定は fail-closed", () => {
    const advertised: Envelope = {
      ...base,
      ext: {
        session_capabilities: {
          supports_attachments: false,
          supports_user_input_dialog: true,
          supports_model_switch: true,
          supports_effort_switch: false,
        },
      },
    };
    expect(sessionCapabilitiesFrom(advertised)).toEqual({
      supports_attachments: false,
      supports_user_input_dialog: true,
      supports_model_switch: true,
      supports_effort_switch: false,
    });

    const malformed: Envelope = {
      ...base,
      ext: {
        session_capabilities: {
          supports_attachments: false,
          supports_user_input_dialog: true,
          supports_model_switch: "true",
          supports_effort_switch: 1,
        },
      },
    };
    const parsed = sessionCapabilitiesFrom(malformed);
    expect(parsed?.supports_model_switch === true).toBe(false);
    expect(parsed?.supports_effort_switch === true).toBe(false);
  });

  it("Codex 相当: image-only attachment capability を保持する", () => {
    const envelope: Envelope = {
      ...base,
      ext: {
        session_capabilities: {
          supports_attachments: true,
          attachment_types: ["image"],
          supports_user_input_dialog: true,
        },
      },
    };
    expect(sessionCapabilitiesFrom(envelope)).toEqual({
      supports_attachments: true,
      attachment_types: ["image"],
      supports_user_input_dialog: true,
    });
  });

  it("attachment_types は closed vocabulary にし、unknown は空 restriction として fail-closed", () => {
    const envelope: Envelope = {
      ...base,
      ext: { session_capabilities: {
        supports_attachments: true,
        supports_user_input_dialog: true,
        attachment_types: ["image", "text", "pdf"],
      } },
    };
    expect(sessionCapabilitiesFrom(envelope)?.attachment_types)
      .toEqual(["image", "text"]);
    expect(sessionCapabilitiesFrom({ ...envelope, ext: { session_capabilities: {
      supports_attachments: true, supports_user_input_dialog: true, attachment_types: ["pdf"],
    } } })?.attachment_types).toEqual([]);
  });

  it("boolean が欠けたら null (partial 判定は許可しない)", () => {
    const envelope: Envelope = {
      ...base,
      ext: { session_capabilities: { supports_attachments: true } },
    };
    expect(sessionCapabilitiesFrom(envelope)).toBeNull();
  });

  it("user_input_modes は string 配列だけ pass、malformed は drop", () => {
    const envelope: Envelope = {
      ...base,
      ext: {
        session_capabilities: {
          supports_attachments: true,
          supports_user_input_dialog: true,
          user_input_modes: ["default", 42, "plan", null],
        },
      },
    };
    expect(sessionCapabilitiesFrom(envelope)).toEqual({
      supports_attachments: true,
      supports_user_input_dialog: true,
      user_input_modes: ["default", "plan"],
    });
  });

  it("user_input_modes が空配列なら field 省略 (unconditional 扱い)", () => {
    const envelope: Envelope = {
      ...base,
      ext: {
        session_capabilities: {
          supports_attachments: true,
          supports_user_input_dialog: true,
          user_input_modes: [],
        },
      },
    };
    expect(sessionCapabilitiesFrom(envelope)).toEqual({
      supports_attachments: true,
      supports_user_input_dialog: true,
    });
  });

  it("supports_session_reset=false は field を保持 (明示 unsupported)", () => {
    const envelope: Envelope = {
      ...base,
      ext: {
        session_capabilities: {
          supports_attachments: true,
          supports_user_input_dialog: true,
          supports_session_reset: false,
        },
      },
    };
    expect(sessionCapabilitiesFrom(envelope)).toEqual({
      supports_attachments: true,
      supports_user_input_dialog: true,
      supports_session_reset: false,
    });
  });

  it("supports_session_reset=true + valid modes 配列を保持", () => {
    const envelope: Envelope = {
      ...base,
      ext: {
        session_capabilities: {
          supports_attachments: true,
          supports_user_input_dialog: true,
          supports_session_reset: true,
          session_reset_modes: ["new", "clear"],
        },
      },
    };
    expect(sessionCapabilitiesFrom(envelope)).toEqual({
      supports_attachments: true,
      supports_user_input_dialog: true,
      supports_session_reset: true,
      session_reset_modes: ["new", "clear"],
    });
  });

  it("supports_session_reset=true + modes 未指定は fail-closed (両 field drop)", () => {
    // ADR-0036 F5: true + missing/empty modes は invalid advertisement。
    // parser は両 field を drop し、availability judge が "unsupported" に
    // 落ちる (SessionCapabilities 自体は valid のまま他 capability を保持)。
    const envelope: Envelope = {
      ...base,
      ext: {
        session_capabilities: {
          supports_attachments: true,
          supports_user_input_dialog: true,
          supports_session_reset: true,
        },
      },
    };
    expect(sessionCapabilitiesFrom(envelope)).toEqual({
      supports_attachments: true,
      supports_user_input_dialog: true,
    });
  });

  it("supports_session_reset=true + 空 modes は fail-closed (両 field drop)", () => {
    const envelope: Envelope = {
      ...base,
      ext: {
        session_capabilities: {
          supports_attachments: true,
          supports_user_input_dialog: true,
          supports_session_reset: true,
          session_reset_modes: [],
        },
      },
    };
    expect(sessionCapabilitiesFrom(envelope)).toEqual({
      supports_attachments: true,
      supports_user_input_dialog: true,
    });
  });

  it("session_reset_modes の malformed 要素は drop、残り non-empty で保持", () => {
    const envelope: Envelope = {
      ...base,
      ext: {
        session_capabilities: {
          supports_attachments: true,
          supports_user_input_dialog: true,
          supports_session_reset: true,
          session_reset_modes: ["new", "invalid", null, "clear"],
        },
      },
    };
    expect(sessionCapabilitiesFrom(envelope)).toEqual({
      supports_attachments: true,
      supports_user_input_dialog: true,
      supports_session_reset: true,
      session_reset_modes: ["new", "clear"],
    });
  });
});

describe("sessionResetAvailability (ADR-0036 F5, phase-17)", () => {
  it("caps=null なら unsupported (fail-closed)", () => {
    expect(sessionResetAvailability(null, "new")).toBe("unsupported");
    expect(sessionResetAvailability(null, "clear")).toBe("unsupported");
  });

  it("supports_session_reset 未指定なら unsupported", () => {
    expect(
      sessionResetAvailability(
        { supports_attachments: true, supports_user_input_dialog: true },
        "new",
      ),
    ).toBe("unsupported");
  });

  it("supports_session_reset=false なら unsupported", () => {
    expect(
      sessionResetAvailability(
        {
          supports_attachments: true,
          supports_user_input_dialog: true,
          supports_session_reset: false,
        },
        "new",
      ),
    ).toBe("unsupported");
  });

  it("supports=true + modes=[] (parser drop 後の invalid) は unsupported", () => {
    expect(
      sessionResetAvailability(
        {
          supports_attachments: true,
          supports_user_input_dialog: true,
          supports_session_reset: true,
          session_reset_modes: [],
        },
        "new",
      ),
    ).toBe("unsupported");
  });

  it("supports=true + 要求 mode が modes に含まれれば on", () => {
    const caps: SessionCapabilities = {
      supports_attachments: true,
      supports_user_input_dialog: true,
      supports_session_reset: true,
      session_reset_modes: ["new", "clear"],
    };
    expect(sessionResetAvailability(caps, "new")).toBe("on");
    expect(sessionResetAvailability(caps, "clear")).toBe("on");
  });

  it("supports=true でも要求 mode が modes に無ければ conditional-off", () => {
    const capsOnlyNew: SessionCapabilities = {
      supports_attachments: true,
      supports_user_input_dialog: true,
      supports_session_reset: true,
      session_reset_modes: ["new"],
    };
    expect(sessionResetAvailability(capsOnlyNew, "clear")).toBe(
      "conditional-off",
    );
    const capsOnlyClear: SessionCapabilities = {
      supports_attachments: true,
      supports_user_input_dialog: true,
      supports_session_reset: true,
      session_reset_modes: ["clear"],
    };
    expect(sessionResetAvailability(capsOnlyClear, "new")).toBe(
      "conditional-off",
    );
  });
});

describe("userInputDialogAvailability (ADR-0034 F3, phase-15 D5)", () => {
  it("caps が null なら unsupported (fail-closed)", () => {
    expect(userInputDialogAvailability(null, "default")).toBe("unsupported");
    expect(userInputDialogAvailability(null, null)).toBe("unsupported");
  });

  it("supports_user_input_dialog=false なら unsupported", () => {
    expect(
      userInputDialogAvailability(
        { supports_attachments: true, supports_user_input_dialog: false },
        "default",
      ),
    ).toBe("unsupported");
  });

  it("user_input_modes 未指定なら unconditional on", () => {
    expect(
      userInputDialogAvailability(
        { supports_attachments: true, supports_user_input_dialog: true },
        "default",
      ),
    ).toBe("on");
    // currentMode が null でも user_input_modes 未指定なら on
    expect(
      userInputDialogAvailability(
        { supports_attachments: true, supports_user_input_dialog: true },
        null,
      ),
    ).toBe("on");
  });

  it("user_input_modes に currentMode が含まれれば on", () => {
    expect(
      userInputDialogAvailability(
        {
          supports_attachments: true,
          supports_user_input_dialog: true,
          user_input_modes: ["default", "plan"],
        },
        "plan",
      ),
    ).toBe("on");
  });

  it("user_input_modes 指定 + currentMode 非該当なら conditional-off", () => {
    expect(
      userInputDialogAvailability(
        {
          supports_attachments: true,
          supports_user_input_dialog: true,
          user_input_modes: ["default"],
        },
        "bypassPermissions",
      ),
    ).toBe("conditional-off");
    // currentMode が null なら照合が成立しないので conditional-off
    expect(
      userInputDialogAvailability(
        {
          supports_attachments: true,
          supports_user_input_dialog: true,
          user_input_modes: ["default"],
        },
        null,
      ),
    ).toBe("conditional-off");
  });
});

describe("shouldInterceptAsSessionReset (ADR-0036 F1, phase-17 17-8)", () => {
  const supportedCaps: SessionCapabilities = {
    supports_attachments: true,
    supports_user_input_dialog: true,
    supports_session_reset: true,
    session_reset_modes: ["new", "clear"],
  };

  it("exact /new + no attachments + capability on → 'new'", () => {
    expect(shouldInterceptAsSessionReset("/new", undefined, supportedCaps)).toBe("new");
    expect(shouldInterceptAsSessionReset("/new", [], supportedCaps)).toBe("new");
  });

  it("exact /clear + no attachments + capability on → 'clear'", () => {
    expect(shouldInterceptAsSessionReset("/clear", undefined, supportedCaps)).toBe(
      "clear",
    );
  });

  it("exact /reset (the CLI's alias of /clear) + capability on → 'clear'", () => {
    expect(shouldInterceptAsSessionReset("/reset", undefined, supportedCaps)).toBe("clear");
    expect(shouldInterceptAsSessionReset("/reset", ["att-1"], supportedCaps)).toBeNull();
    expect(shouldInterceptAsSessionReset("/resetx", undefined, supportedCaps)).toBeNull();
  });

  it("trim 前後空白 (/new に空白) も intercept", () => {
    expect(shouldInterceptAsSessionReset("  /new\n", undefined, supportedCaps)).toBe(
      "new",
    );
  });

  it("引数付きでも先頭 token が予約語なら intercept する (CLI が同じ reset として実行する)", () => {
    expect(shouldInterceptAsSessionReset("/new hello", undefined, supportedCaps)).toBe("new");
    expect(shouldInterceptAsSessionReset("/clear foo", undefined, supportedCaps)).toBe("clear");
    expect(shouldInterceptAsSessionReset("/reset now", undefined, supportedCaps)).toBe("clear");
    expect(shouldInterceptAsSessionReset("  /reset\tnow  ", undefined, supportedCaps)).toBe("clear");
  });

  it("先頭 token が別名でなければ通常 instruction", () => {
    for (const text of ["/resetx", "/clearing now", "/newer foo", "/RESET", "/Clear now", "x /reset", "/reset-now"]) {
      expect(shouldInterceptAsSessionReset(text, undefined, supportedCaps)).toBeNull();
    }
  });

  it("引数付きの予約語も attachment 付きなら通常 instruction", () => {
    expect(shouldInterceptAsSessionReset("/reset now", ["u1"], supportedCaps)).toBeNull();
  });

  it("attachment 付き /new は通常 instruction (fall through)", () => {
    expect(shouldInterceptAsSessionReset("/new", ["u1"], supportedCaps)).toBeNull();
  });

  it("caps null (旧 wrapper) は fall through", () => {
    expect(shouldInterceptAsSessionReset("/new", undefined, null)).toBeNull();
  });

  it("supports=false は fall through", () => {
    expect(
      shouldInterceptAsSessionReset("/new", undefined, {
        supports_attachments: true,
        supports_user_input_dialog: true,
        supports_session_reset: false,
      }),
    ).toBeNull();
  });

  it("mode 非対応 (modes に new 無し) の /new は fall through", () => {
    expect(
      shouldInterceptAsSessionReset("/new", undefined, {
        supports_attachments: true,
        supports_user_input_dialog: true,
        supports_session_reset: true,
        session_reset_modes: ["clear"],
      }),
    ).toBeNull();
  });

  it("空文字 / 通常 text は fall through", () => {
    expect(shouldInterceptAsSessionReset("", undefined, supportedCaps)).toBeNull();
    expect(
      shouldInterceptAsSessionReset("ふつうの指示です", undefined, supportedCaps),
    ).toBeNull();
  });
});

describe("reservedSessionResetMode (issue #392)", () => {
  it("returns the mode for exact reserved commands", () => {
    expect(reservedSessionResetMode("/new")).toBe("new");
    expect(reservedSessionResetMode("/clear")).toBe("clear");
  });

  it("treats /reset, the CLI's alias of /clear, as the clear mode", () => {
    expect(reservedSessionResetMode("/reset")).toBe("clear");
    expect(reservedSessionResetMode(" /reset\n")).toBe("clear");
  });

  it("trims surrounding whitespace before matching", () => {
    expect(reservedSessionResetMode(" /new ")).toBe("new");
    expect(reservedSessionResetMode("/clear\t")).toBe("clear");
  });

  it("keys on the first whitespace-delimited token and drops the arguments", () => {
    expect(reservedSessionResetMode("/new hello")).toBe("new");
    expect(reservedSessionResetMode("/clear foo")).toBe("clear");
    expect(reservedSessionResetMode("/reset now")).toBe("clear");
    expect(reservedSessionResetMode("/reset\tnow")).toBe("clear");
    expect(reservedSessionResetMode("/new\nhello")).toBe("new");
    expect(reservedSessionResetMode("/reset\u00a0now")).toBe("clear");
    expect(reservedSessionResetMode("  /clear   foo bar  ")).toBe("clear");
  });

  it("does not match escaped, extended, differently cased, or empty text", () => {
    expect(reservedSessionResetMode("\\/new")).toBeNull();
    expect(reservedSessionResetMode("/newer")).toBeNull();
    expect(reservedSessionResetMode("/newer foo")).toBeNull();
    expect(reservedSessionResetMode("/resetx")).toBeNull();
    expect(reservedSessionResetMode("/clearing now")).toBeNull();
    expect(reservedSessionResetMode("/RESET")).toBeNull();
    expect(reservedSessionResetMode("/Clear now")).toBeNull();
    expect(reservedSessionResetMode("x /reset")).toBeNull();
    expect(reservedSessionResetMode("\\/reset")).toBeNull();
    expect(reservedSessionResetMode("")).toBeNull();
  });
});

describe("parseSessionResetStarted (ADR-0036 F7, phase-17 17-9)", () => {
  it("valid payload を型付きで返す", () => {
    expect(
      parseSessionResetStarted({
        request_id: "rs_1",
        agent_id: "a.1",
        mode: "new",
        origin: "operator",
        previous_session_id: "sess-old",
      }),
    ).toEqual({
      request_id: "rs_1",
      agent_id: "a.1",
      mode: "new",
      origin: "operator",
      previous_session_id: "sess-old",
    });
  });

  it("previous_session_id 省略も許容", () => {
    expect(
      parseSessionResetStarted({
        request_id: "rs_1",
        agent_id: "a.1",
        mode: "clear",
      }),
    ).toEqual({
      request_id: "rs_1",
      agent_id: "a.1",
      mode: "clear",
      origin: "operator",
    });
  });

  // phase-28 CR-MF3 / ADR-0043 D1. 表示はまだ無いが、parser が field を
  // 落とすと後から UI を足すときに再導出が要る。
  it("agent_self origin と reason を保持する (CR-MF3)", () => {
    expect(
      parseSessionResetStarted({
        request_id: "rs_2",
        agent_id: "a.1",
        mode: "clear",
        origin: "agent_self",
        reason: "行き止まりの調査で会話が埋まった",
      }),
    ).toEqual({
      request_id: "rs_2",
      agent_id: "a.1",
      mode: "clear",
      origin: "agent_self",
      reason: "行き止まりの調査で会話が埋まった",
    });
  });

  // origin だけを理由に event ごと捨てると、composer が disable のまま
  // 対応する Completed を待ち続ける。旧 server の payload は origin を
  // 持たず、そこでは全ての reset が operator 起点だった。
  it("origin 不正・欠落は operator に degrade する (CR-MF3)", () => {
    for (const origin of [undefined, "", "self", 1, null, {}]) {
      expect(
        parseSessionResetStarted({
          request_id: "rs_3",
          agent_id: "a.1",
          mode: "new",
          origin,
        }),
      ).toEqual({
        request_id: "rs_3",
        agent_id: "a.1",
        mode: "new",
        origin: "operator",
      });
    }
  });

  it("reason が文字列でない・空なら field ごと落とす (CR-MF3)", () => {
    for (const reason of [42, "", null, ["x"]]) {
      expect(
        parseSessionResetStarted({
          request_id: "rs_4",
          agent_id: "a.1",
          mode: "new",
          origin: "agent_self",
          reason,
        }),
      ).toEqual({
        request_id: "rs_4",
        agent_id: "a.1",
        mode: "new",
        origin: "agent_self",
      });
    }
  });

  // issue #677: the server stamps a director-origin reset with who asked and
  // under which grant. Without "director" in the origin vocabulary this
  // parser would present it as an operator's own action.
  it("keeps director origin, requested_by, work_id and reason (issue #677)", () => {
    expect(
      parseSessionResetStarted({
        request_id: "rs_5",
        agent_id: "a.1",
        mode: "new",
        origin: "director",
        requested_by: { kind: "agent", id: "d.1" },
        work_id: "wrk_1",
        reason: "fresh start",
      }),
    ).toEqual({
      request_id: "rs_5",
      agent_id: "a.1",
      mode: "new",
      origin: "director",
      requested_by: { kind: "agent", id: "d.1" },
      work_id: "wrk_1",
      reason: "fresh start",
    });
  });

  it("an unknown origin still degrades to operator when a director shape is present (issue #677)", () => {
    expect(
      parseSessionResetStarted({
        request_id: "rs_6",
        agent_id: "a.1",
        mode: "new",
        origin: "Director",
        requested_by: { kind: "agent", id: "d.1" },
        work_id: "wrk_1",
      }),
    ).toEqual({
      request_id: "rs_6",
      agent_id: "a.1",
      mode: "new",
      origin: "operator",
    });
  });

  it("drops a malformed attribution but keeps the director origin (issue #677)", () => {
    for (const extra of [
      {},
      { requested_by: { kind: "agent", id: "d.1" } },
      { work_id: "wrk_1" },
      { requested_by: { kind: "user", id: "d.1" }, work_id: "wrk_1" },
      { requested_by: { kind: "agent", id: "" }, work_id: "wrk_1" },
      { requested_by: { kind: "agent", id: 7 }, work_id: "wrk_1" },
      { requested_by: "d.1", work_id: "wrk_1" },
      { requested_by: null, work_id: "wrk_1" },
      { requested_by: { kind: "agent", id: "d.1" }, work_id: "" },
      { requested_by: { kind: "agent", id: "d.1" }, work_id: 7 },
    ]) {
      expect(
        parseSessionResetStarted({
          request_id: "rs_7",
          agent_id: "a.1",
          mode: "new",
          origin: "director",
          ...extra,
        }),
      ).toEqual({
        request_id: "rs_7",
        agent_id: "a.1",
        mode: "new",
        origin: "director",
      });
    }
  });

  it("ignores requested_by and work_id on a non-director origin (issue #677)", () => {
    for (const origin of ["operator", "agent_self"]) {
      expect(
        parseSessionResetStarted({
          request_id: "rs_8",
          agent_id: "a.1",
          mode: "new",
          origin,
          requested_by: { kind: "agent", id: "d.1" },
          work_id: "wrk_1",
        }),
      ).toEqual({
        request_id: "rs_8",
        agent_id: "a.1",
        mode: "new",
        origin,
      });
    }
  });

  it("mode 不正は null (fail-closed)", () => {
    expect(
      parseSessionResetStarted({
        request_id: "rs_1",
        agent_id: "a.1",
        mode: "restart",
      }),
    ).toBeNull();
  });

  it("非 object / 必須 field 欠落は null", () => {
    expect(parseSessionResetStarted(null)).toBeNull();
    expect(parseSessionResetStarted("x")).toBeNull();
    expect(parseSessionResetStarted({ request_id: "x", mode: "new" })).toBeNull();
  });
});

describe("parseSessionResetCompleted (ADR-0036 F7, phase-17 17-9)", () => {
  it("valid + to_session_id string", () => {
    expect(
      parseSessionResetCompleted({
        request_id: "rs_1",
        agent_id: "a.1",
        mode: "new",
        previous_session_id: "sess-old",
        to_session_id: "sess-new",
      }),
    ).toEqual({
      request_id: "rs_1",
      agent_id: "a.1",
      mode: "new",
      previous_session_id: "sess-old",
      to_session_id: "sess-new",
    });
  });

  it("to_session_id=null (Codex lazy) も許容", () => {
    expect(
      parseSessionResetCompleted({
        request_id: "rs_2",
        agent_id: "a.2",
        mode: "new",
        to_session_id: null,
      }),
    ).toEqual({
      request_id: "rs_2",
      agent_id: "a.2",
      mode: "new",
      to_session_id: null,
    });
  });

  it("mode 不正は null", () => {
    expect(
      parseSessionResetCompleted({
        request_id: "rs_1",
        agent_id: "a.1",
        mode: "reset",
        to_session_id: null,
      }),
    ).toBeNull();
  });

  it("clear_watermark 文字列は保持 (ADR-0036 F3 復元, 2026-07-24)", () => {
    expect(
      parseSessionResetCompleted({
        request_id: "rs_3",
        agent_id: "a.3",
        mode: "clear",
        to_session_id: "sess-new",
        clear_watermark: "2026-07-24T00:00:00.000Z",
      }),
    ).toEqual({
      request_id: "rs_3",
      agent_id: "a.3",
      mode: "clear",
      to_session_id: "sess-new",
      clear_watermark: "2026-07-24T00:00:00.000Z",
    });
  });

  it("clear_watermark が空文字/非文字列/欠落なら key を落とす", () => {
    expect(
      parseSessionResetCompleted({
        request_id: "rs_4",
        agent_id: "a.4",
        mode: "clear",
        to_session_id: null,
        clear_watermark: "",
      }),
    ).toEqual({
      request_id: "rs_4",
      agent_id: "a.4",
      mode: "clear",
      to_session_id: null,
    });

    expect(
      parseSessionResetCompleted({
        request_id: "rs_5",
        agent_id: "a.5",
        mode: "new",
        to_session_id: null,
      }),
    ).toEqual({
      request_id: "rs_5",
      agent_id: "a.5",
      mode: "new",
      to_session_id: null,
    });
  });
});

describe("parseSessionResetFailed (ADR-0036 F7, phase-17 17-9)", () => {
  it("valid + closed vocab reason", () => {
    expect(
      parseSessionResetFailed({
        request_id: "rs_1",
        agent_id: "a.1",
        mode: "new",
        reason: "spawn_failed",
      }),
    ).toEqual({
      request_id: "rs_1",
      agent_id: "a.1",
      mode: "new",
      reason: "spawn_failed",
    });
  });

  it("closed vocab 外の reason は null (fail-closed)", () => {
    expect(
      parseSessionResetFailed({
        request_id: "rs_1",
        agent_id: "a.1",
        mode: "new",
        reason: "not-in-vocab",
      }),
    ).toBeNull();
  });

  it("必須 field 欠落は null", () => {
    expect(
      parseSessionResetFailed({ request_id: "rs_1", agent_id: "a.1", mode: "new" }),
    ).toBeNull();
  });

  // issue #397: permission_ceiling_conflict carries a structured per-axis
  // detail so the UI can show which axis to narrow.
  it("permission_ceiling_conflict + 有効な ceiling_conflict をそのまま透過する", () => {
    expect(
      parseSessionResetFailed({
        request_id: "rs_1",
        agent_id: "a.1",
        mode: "new",
        reason: "permission_ceiling_conflict",
        ceiling_conflict: [
          { axis: "approval", current: "never", ceiling: "local" },
          { axis: "network_access", current: true, ceiling: false },
        ],
      }),
    ).toEqual({
      request_id: "rs_1",
      agent_id: "a.1",
      mode: "new",
      reason: "permission_ceiling_conflict",
      ceiling_conflict: [
        { axis: "approval", current: "never", ceiling: "local" },
        { axis: "network_access", current: true, ceiling: false },
      ],
    });
  });

  it("ceiling_conflict の axis が閉集合外なら payload 全体でなく detail だけ落とす", () => {
    const result = parseSessionResetFailed({
      request_id: "rs_1",
      agent_id: "a.1",
      mode: "new",
      reason: "permission_ceiling_conflict",
      ceiling_conflict: [
        { axis: "permission_mode", current: "auto", ceiling: "never" },
      ],
    });
    expect(result).not.toBeNull();
    expect(result?.ceiling_conflict).toBeUndefined();
  });

  it("ceiling_conflict の値が axis の値域外なら detail を落とす", () => {
    const result = parseSessionResetFailed({
      request_id: "rs_1",
      agent_id: "a.1",
      mode: "new",
      reason: "permission_ceiling_conflict",
      ceiling_conflict: [
        { axis: "sandbox", current: "hacked", ceiling: "read-only" },
      ],
    });
    expect(result?.ceiling_conflict).toBeUndefined();
  });

  it("ceiling_conflict 不在の他 reason はキー自体を持たない", () => {
    const result = parseSessionResetFailed({
      request_id: "rs_1",
      agent_id: "a.1",
      mode: "new",
      reason: "spawn_failed",
    });
    expect(result).not.toBeNull();
    expect(result).not.toHaveProperty("ceiling_conflict");
  });
});

describe("EngineCatalogResult (Option E, ADR-0039)", () => {
  // parseCatalogResult は module-private だが channel.on 経由でしか触れない。
  // 型の shape 契約を pin する: 必須 field / optional field の presence を
  // client 側でも保証。
  it("EngineCatalogResult 型に必須 field / optional field が揃っている", () => {
    const ok: EngineCatalogResult = {
      host_id: "lab-1",
      engine: "claude-code",
      request_id: "req-1",
      ok: true,
      models_count: 6,
    };
    const fail: EngineCatalogResult = {
      host_id: "lab-1",
      engine: "claude-code",
      request_id: "req-2",
      ok: false,
      reason: "auth_failed",
    };
    expect(ok.ok).toBe(true);
    expect(fail.reason).toBe("auth_failed");
  });
});

describe("resolveLaunchDefaultEffort (issue #88)", () => {
  it("manual pick 済みなら常に undefined (現在値を変えない)", () => {
    expect(
      resolveLaunchDefaultEffort({
        manualPick: true,
        preferred: "high",
        effortLevels: ["low", "high"],
      }),
    ).toBeUndefined();
  });

  it("preferred が現在モデルの effort_levels に含まれれば採用", () => {
    expect(
      resolveLaunchDefaultEffort({
        manualPick: false,
        preferred: "high",
        effortLevels: ["low", "medium", "high"],
      }),
    ).toBe("high");
  });

  it("preferred が現在モデルの effort_levels に無ければ undefined (default_effort へ fallback は呼び出し側)", () => {
    expect(
      resolveLaunchDefaultEffort({
        manualPick: false,
        preferred: "ultra",
        effortLevels: ["low", "medium", "high"],
      }),
    ).toBeUndefined();
  });

  it("preferred が未知 (undefined) なら undefined", () => {
    expect(
      resolveLaunchDefaultEffort({
        manualPick: false,
        preferred: undefined,
        effortLevels: ["low", "high"],
      }),
    ).toBeUndefined();
  });
});

describe("errorSubtypeLabel (issue #123)", () => {
  it("既知の 4 subtype を日本語ラベルに変換", () => {
    expect(errorSubtypeLabel("error_max_turns")).toBe("最大ターン数到達");
    expect(errorSubtypeLabel("error_during_execution")).toBe("実行中エラー");
    expect(errorSubtypeLabel("error_max_budget_usd")).toBe("予算上限到達");
    expect(errorSubtypeLabel("error_max_structured_output_retries")).toBe(
      "構造化出力リトライ上限",
    );
  });

  it("Codex アダプタ独自の rollout 破損 subtype を日本語ラベルに変換 (issue #253)", () => {
    expect(errorSubtypeLabel("error_rollout_corrupted")).toBe(
      "セッション破損 (再開不可)",
    );
  });

  it("未知 / 空 / undefined は null (caller 側で omit または fallback)", () => {
    expect(errorSubtypeLabel(undefined)).toBeNull();
    expect(errorSubtypeLabel("")).toBeNull();
    expect(errorSubtypeLabel("some_new_subtype")).toBeNull();
  });
});

describe("findPrecedingUserPrompt (issue #124)", () => {
  function userLog(seq: number, text: string): Envelope {
    return {
      version: "0",
      agent_id: "agent-a",
      session_id: "s1",
      ts: `2026-07-25T00:00:0${seq}Z`,
      seq,
      type: "log",
      state: "thinking",
      payload: { kind: "user", text },
    } as unknown as Envelope;
  }

  function assistantLog(seq: number, text: string): Envelope {
    return {
      version: "0",
      agent_id: "agent-a",
      session_id: "s1",
      ts: `2026-07-25T00:00:0${seq}Z`,
      seq,
      type: "log",
      state: "thinking",
      payload: { kind: "assistant", text },
    } as unknown as Envelope;
  }

  function errorResult(seq: number): Envelope {
    return {
      version: "0",
      agent_id: "agent-a",
      session_id: "s1",
      ts: `2026-07-25T00:00:0${seq}Z`,
      seq,
      type: "result",
      state: "error",
      payload: { is_error: true, error_subtype: "error_during_execution" },
    } as unknown as Envelope;
  }

  it("直近の user log の text を返す (同 turn 内)", () => {
    const entries = [
      userLog(1, "問題を解いて"),
      assistantLog(2, "考え中…"),
      errorResult(3),
    ];
    expect(findPrecedingUserPrompt(entries, 2)).toBe("問題を解いて");
  });

  it("前 turn の result envelope で走査を止める (別 turn の user は再送対象外)", () => {
    const entries = [
      userLog(1, "旧 turn の質問"),
      errorResult(2),
      // 現 turn: user log が無く先頭が assistant のみ
      assistantLog(3, "reply"),
      errorResult(4),
    ];
    expect(findPrecedingUserPrompt(entries, 3)).toBeNull();
  });

  it("同 turn 内に user log が無ければ null", () => {
    const entries = [assistantLog(1, "hi"), errorResult(2)];
    expect(findPrecedingUserPrompt(entries, 1)).toBeNull();
  });

  it("text が空文字なら null", () => {
    const entries = [userLog(1, ""), errorResult(2)];
    expect(findPrecedingUserPrompt(entries, 1)).toBeNull();
  });

  it("resultIndex=0 (先頭) では走査対象なしで null", () => {
    const entries = [errorResult(1)];
    expect(findPrecedingUserPrompt(entries, 0)).toBeNull();
  });

  it("複数 user log があれば最後 (直近) の text", () => {
    const entries = [
      userLog(1, "first"),
      userLog(2, "second"),
      errorResult(3),
    ];
    expect(findPrecedingUserPrompt(entries, 2)).toBe("second");
  });

  it("session_boundary で走査を止める (クロエ round 2 must-fix 1)", () => {
    // /new が積む session_boundary marker を越えると前 session の user prompt
    // を拾ってしまう。/new 直後の inter-agent 起因エラー turn は user log を
    // 持たないため boundary で null 返しにしないと stale text が飛ぶ。
    function sessionBoundary(seq: number): Envelope {
      return {
        version: "0",
        agent_id: "agent-a",
        session_id: "s2",
        ts: `2026-07-25T00:00:0${seq}Z`,
        seq,
        type: "session_boundary",
        state: "thinking",
        payload: {},
      } as unknown as Envelope;
    }
    const entries = [
      userLog(1, "前 session の prompt"),
      sessionBoundary(2),
      // 現 session に user log 無し (inter-agent 起因)
      assistantLog(3, "reply"),
      errorResult(4),
    ];
    expect(findPrecedingUserPrompt(entries, 3)).toBeNull();
  });

  it("truncated:true の user log は null (原文再送保証、クロエ round 2 must-fix 2)", () => {
    // wrapper 側 16KB クリップ済の user log。原文そのまま再送できないので
    // ボタン非表示 (null 返し)。
    const truncated: Envelope = {
      version: "0",
      agent_id: "agent-a",
      session_id: "s1",
      ts: "2026-07-25T00:00:01Z",
      seq: 1,
      type: "log",
      state: "thinking",
      payload: { kind: "user", text: "truncated head…", truncated: true },
    } as unknown as Envelope;
    expect(findPrecedingUserPrompt([truncated, errorResult(2)], 1)).toBeNull();
  });
});

describe("findRetryContext (issue #1394)", () => {
  const row = (seq: number, agent_id: string, type: string, payload: object) =>
    ({
      version: "0", agent_id, session_id: "s1",
      ts: `2026-12-06T00:00:${String(seq).padStart(2, "0")}Z`,
      seq, type, state: "thinking", payload,
    }) as unknown as Envelope;
  const user = (seq: number, text = "prompt") =>
    row(seq, "agent-a", "log", { kind: "user", text });
  const assistant = (seq: number) =>
    row(seq, "agent-a", "log", { kind: "assistant", text: "answer" });
  const result = (seq: number, is_error = true) =>
    row(seq, "agent-a", "result", { is_error });
  const message = (seq: number, from: string, to: string, extra: object = {}) =>
    row(seq, from, "inter_agent_message", {
      to, conversation_id: "c1", turn_number: 1, kind: "inform", body: "b",
      meta: { done: false, propose_next: "" },
      owner: { kind: "user", id: "operator" },
      ...extra,
    });
  const sent = (seq: number) => message(seq, "agent-a", "agent-b");
  const error = { code: "turn_failed", message: "peer turn failed" };
  const context = (entries: Envelope[]) =>
    findRetryContext(entries, entries.length - 1);

  it("counts the agent's own messages between the prompt and the result", () => {
    expect(context([user(1), sent(2), result(3)]))
      .toEqual({ prompt: "prompt", sent: 1 });
    expect(context([user(1), sent(2), assistant(3), sent(4), result(5)]))
      .toEqual({ prompt: "prompt", sent: 2 });
  });

  it("counts nothing when the turn sent no message", () => {
    expect(context([user(1), assistant(2), result(3)]))
      .toEqual({ prompt: "prompt", sent: 0 });
  });

  it("ignores a message received from a peer", () => {
    expect(context([user(1), message(2, "agent-b", "agent-a"), result(3)]).sent)
      .toBe(0);
  });

  it.each([
    ["with a notice type", { notice_type: "turn_failure", error }],
    ["without a notice type", { error }],
  ])("ignores the wrapper's own failure notice %s", (_name, extra) => {
    const notice = message(2, "agent-a", "agent-b", extra);
    expect(context([user(1), notice, result(3)]).sent).toBe(0);
  });

  it("stops at the prompt when replayed history has no result rows", () => {
    expect(context([user(1, "old"), sent(2), assistant(3), user(4), result(5)]))
      .toEqual({ prompt: "prompt", sent: 0 });
    expect(context([sent(1), user(2, "old"), assistant(3), user(4), result(5)]))
      .toEqual({ prompt: "prompt", sent: 0 });
  });

  it("does not reach back past an earlier result", () => {
    expect(context([sent(1), result(2, false), user(3), result(4)]).sent).toBe(0);
  });

  it("reports nothing for a turn that has no prompt to resend", () => {
    expect(context([sent(1), result(2)])).toEqual({ prompt: null, sent: 0 });
    expect(context([result(1, false), sent(2), result(3)]))
      .toEqual({ prompt: null, sent: 0 });
  });
});

// ADR-0051 D4 — projection epoch. Failure-matrix row (i): an epoch
// mismatch must drop the ghost baseline WITHOUT losing live envelopes that
// arrived on this connection before the history push.
//
// These are unit tests of the merge rule ONLY. They hand `sinceJoin` in, so
// they say nothing about what actually fills it — which is where ふじ 30-10
// M1 found the defect (the buffer's window was wrong, not the merge). The
// behavioural pin lives in projectionEpochWindow.integration.test.ts, which
// drives App.svelte's real handlers.
describe("applyProjectionEpoch", () => {
  function log(agentId: string, ts: string, text: string): Envelope {
    return {
      version: "0",
      agent_id: agentId,
      persona: { id: "ao", name: "あお", sprite_set: "ao" },
      ts,
      type: "log",
      state: "idle",
      payload: { kind: "assistant", text },
      ext: {},
    } as unknown as Envelope;
  }

  const base = {
    incomingWatermarks: {} as Record<string, string>,
    previousWatermarks: {} as Record<string, string>,
  };

  it("(i) epoch 不一致では亡霊 baseline を捨て、この接続の live 行は残す", () => {
    const ghost = log("a", "2026-08-01T00:00:00Z", "再起動前の亡霊");
    const live = log("a", "2026-08-08T00:00:02Z", "join 後 history 前の live");
    const authoritative = log("a", "2026-08-08T00:00:01Z", "再構築された履歴");

    const result = applyProjectionEpoch({
      ...base,
      previousEpoch: "epoch-old",
      incomingEpoch: "epoch-new",
      histories: { a: [authoritative] },
      baseline: { a: [ghost, live] },
      sinceJoin: { a: [live] },
    });

    expect(result.discarded).toBe(true);
    expect(result.epoch).toBe("epoch-new");
    expect(result.logs.a?.map((e) => e.payload?.text)).toEqual([
      "再構築された履歴",
      "join 後 history 前の live",
    ]);
  });

  it("epoch 一致なら従来どおり baseline へ merge する", () => {
    const local = log("a", "2026-08-08T00:00:02Z", "local");
    const authoritative = log("a", "2026-08-08T00:00:01Z", "history");

    const result = applyProjectionEpoch({
      ...base,
      previousEpoch: "epoch-1",
      incomingEpoch: "epoch-1",
      histories: { a: [authoritative] },
      baseline: { a: [local] },
      sinceJoin: { a: [local] },
    });

    expect(result.discarded).toBe(false);
    expect(result.logs.a?.map((e) => e.payload?.text)).toEqual([
      "history",
      "local",
    ]);
  });

  it("with an epoch held, a push without a valid epoch discards the baseline and keeps the held epoch", () => {
    const old = log("a", "2026-08-08T00:00:00Z", "baseline only");
    const live = log("a", "2026-08-08T00:00:02Z", "live since join");
    const history = log("a", "2026-08-08T00:00:01Z", "history");

    const result = applyProjectionEpoch({
      ...base,
      previousEpoch: "epoch-1",
      incomingEpoch: undefined,
      previousWatermarks: { a: "2026-01-01T00:00:00Z", gone: "2026-01-01T00:00:00Z" },
      incomingWatermarks: { a: "2026-08-08T00:00:00Z" },
      histories: { a: [history] },
      baseline: { a: [old, live] },
      sinceJoin: { a: [live] },
    });

    expect(result.discarded).toBe(true);
    expect(result.epoch).toBe("epoch-1");
    expect(result.logs.a?.map((e) => e.payload?.text)).toEqual([
      "history",
      "live since join",
    ]);
    expect(result.clearWatermarks).toEqual({ a: "2026-08-08T00:00:00Z" });
  });

  it("without an epoch held, a push without a valid epoch merges and holds none", () => {
    const local = log("a", "2026-08-08T00:00:02Z", "local");

    const result = applyProjectionEpoch({
      ...base,
      previousEpoch: null,
      incomingEpoch: undefined,
      histories: {},
      baseline: { a: [local] },
      sinceJoin: {},
    });

    expect(result.discarded).toBe(false);
    expect(result.epoch).toBeNull();
    expect(result.logs.a?.map((e) => e.payload?.text)).toEqual(["local"]);
  });

  it("初回 push (保持 epoch なし) は破棄しない — 亡霊たり得る baseline が無い", () => {
    const local = log("a", "2026-08-08T00:00:02Z", "local");

    const result = applyProjectionEpoch({
      ...base,
      previousEpoch: null,
      incomingEpoch: "epoch-1",
      histories: {},
      baseline: { a: [local] },
      sinceJoin: {},
    });

    expect(result.discarded).toBe(false);
    expect(result.epoch).toBe("epoch-1");
    expect(result.logs.a?.map((e) => e.payload?.text)).toEqual(["local"]);
  });

  it("破棄時は clearWatermarks も新 projection のものだけにする", () => {
    const result = applyProjectionEpoch({
      ...base,
      previousEpoch: "epoch-old",
      incomingEpoch: "epoch-new",
      previousWatermarks: { a: "2026-01-01T00:00:00Z", gone: "2026-01-01T00:00:00Z" },
      incomingWatermarks: { a: "2026-08-08T00:00:00Z" },
      histories: {},
      baseline: {},
      sinceJoin: {},
    });

    expect(result.clearWatermarks).toEqual({ a: "2026-08-08T00:00:00Z" });
  });

  it("一致時は clearWatermarks を従来どおり merge する", () => {
    const result = applyProjectionEpoch({
      ...base,
      previousEpoch: "epoch-1",
      incomingEpoch: "epoch-1",
      previousWatermarks: { a: "2026-01-01T00:00:00Z", b: "2026-02-01T00:00:00Z" },
      incomingWatermarks: { a: "2026-08-08T00:00:00Z" },
      histories: {},
      baseline: {},
      sinceJoin: {},
    });

    expect(result.clearWatermarks).toEqual({
      a: "2026-08-08T00:00:00Z",
      b: "2026-02-01T00:00:00Z",
    });
  });
});

describe("parseHistoryPayload — projection_epoch (ADR-0051 D4)", () => {
  it("文字列の projection_epoch を取り出す", () => {
    const parsed = parseHistoryPayload({
      agents: {},
      projection_epoch: "epoch-1",
    });
    expect(parsed.projectionEpoch).toBe("epoch-1");
  });

  it("欠落 / 空 / 非文字列は undefined (有効な epoch なし)", () => {
    expect(parseHistoryPayload({ agents: {} }).projectionEpoch).toBeUndefined();
    expect(
      parseHistoryPayload({ agents: {}, projection_epoch: "" }).projectionEpoch,
    ).toBeUndefined();
    expect(
      parseHistoryPayload({ agents: {}, projection_epoch: 7 }).projectionEpoch,
    ).toBeUndefined();
  });
});

describe("error index (noteIfNewestError / recomputeLatestError / dropLatestError, issue #304)", () => {
  function errorEnvelope(
    agentId: string,
    ts: string,
    seq: number,
    sessionId?: string,
  ): Envelope {
    return {
      version: "0",
      agent_id: agentId,
      session_id: sessionId,
      ts,
      seq,
      type: "result",
      state: "error",
      payload: { is_error: true },
    } as unknown as Envelope;
  }

  function nonErrorResultEnvelope(
    agentId: string,
    ts: string,
    seq: number,
    sessionId?: string,
  ): Envelope {
    return {
      version: "0",
      agent_id: agentId,
      session_id: sessionId,
      ts,
      seq,
      type: "result",
      state: "done",
      payload: { is_error: false },
    } as unknown as Envelope;
  }

  function logEnvelope(agentId: string, ts: string, seq: number): Envelope {
    return {
      version: "0",
      agent_id: agentId,
      ts,
      seq,
      type: "log",
      state: "thinking",
      payload: { kind: "assistant", text: "x" },
    } as unknown as Envelope;
  }

  it("noteIfNewestError は O(1): 新しい is_error だけ採用し、古い/非errorは無視する", () => {
    const e1 = errorEnvelope("a", "2026-09-01T00:00:01Z", 1);
    let index = noteIfNewestError(EMPTY_ERROR_INDEX, "a", [e1]);
    expect(index.keyByAgent.a).toBe(transcriptEntryKey(e1));

    // 非error は badge を消さない (旧 $derived.by と同じ意味論)。
    const log = logEnvelope("a", "2026-09-01T00:00:02Z", 2);
    index = noteIfNewestError(index, "a", [log]);
    expect(index.keyByAgent.a).toBe(transcriptEntryKey(e1));

    // より古い(ts 順で前の) is_error は上書きしない -- 順序入れ替え耐性。
    const older = errorEnvelope("a", "2026-08-01T00:00:00Z", 0);
    index = noteIfNewestError(index, "a", [older]);
    expect(index.keyByAgent.a).toBe(transcriptEntryKey(e1));

    // より新しい is_error は上書きする。
    const newer = errorEnvelope("a", "2026-09-02T00:00:00Z", 3);
    index = noteIfNewestError(index, "a", [newer]);
    expect(index.keyByAgent.a).toBe(transcriptEntryKey(newer));
  });

  // noteIfNewestError's contract (see its doc comment) requires callers to
  // pass only candidates mergeTranscriptEntries actually accepted,
  // detected via `merged.length > previous.length` (App.svelte's
  // onEnvelope/onHistoryReplayEnvelope both do this). This pins the two
  // premises that detection relies on, so a future change to
  // mergeTranscriptEntries's semantics breaks THIS test loudly instead of
  // silently breaking the detection everywhere it's used.
  it("mergeTranscriptEntries: 受理時は length が+1、history 側の要素は同一参照のまま", () => {
    const previous = [
      logEnvelope("a", "2026-09-01T00:00:00Z", 0),
      logEnvelope("a", "2026-09-01T00:00:01Z", 1),
    ];
    const candidate = logEnvelope("a", "2026-09-01T00:00:02Z", 2);
    const merged = mergeTranscriptEntries(previous, [candidate]);
    expect(merged.length).toBe(previous.length + 1);
    for (const entry of previous) {
      expect(merged).toContain(entry);
    }
  });

  it("mergeTranscriptEntries: 同一identityの重複は length が変わらず先着が残る", () => {
    const previous = [errorEnvelope("a", "2026-09-01T00:00:01Z", 1)];
    // 別オブジェクトだが identity (agent_id/session_id/ts/seq/type) は同一。
    const duplicate = errorEnvelope("a", "2026-09-01T00:00:01Z", 1);
    expect(duplicate).not.toBe(previous[0]);
    const merged = mergeTranscriptEntries(previous, [duplicate]);
    expect(merged.length).toBe(previous.length);
    expect(merged[0]).toBe(previous[0]);
  });

  it("live transcript index: warmed ordered append avoids a full merge", () => {
    const previous = [
      logEnvelope("a", "2026-09-01T00:00:00Z", 0),
      logEnvelope("a", "2026-09-01T00:00:01Z", 1),
    ];
    const incoming = logEnvelope("a", "2026-09-01T00:00:02Z", 2);
    const result = mergeLiveTranscriptEntry(
      previous,
      createTranscriptIdentityIndex(previous),
      incoming,
    );

    expect(result.usedFullMerge).toBe(false);
    expect(result.accepted).toBe(true);
    expect(result.transcript).toEqual(
      mergeTranscriptEntries(previous, [incoming]),
    );
    expect(result.index.source).toBe(result.transcript);
  });

  it("live transcript index: duplicate is an O(1) no-op and is not accepted", () => {
    const previous = [logEnvelope("a", "2026-09-01T00:00:01Z", 1)];
    const duplicate = logEnvelope("a", "2026-09-01T00:00:01Z", 1);
    const index = createTranscriptIdentityIndex(previous);
    const result = mergeLiveTranscriptEntry(previous, index, duplicate);

    expect(result.usedFullMerge).toBe(false);
    expect(result.accepted).toBe(false);
    expect(result.transcript).toBe(previous);
    expect(result.index).toBe(index);
    expect(result.transcript).toEqual(
      mergeTranscriptEntries(previous, [duplicate]),
    );
  });

  it("live transcript index: out-of-order input uses stable upper-bound insertion", () => {
    const first = logEnvelope("a", "2026-09-01T00:00:01Z", 1);
    const sameOrderFirst = logEnvelope("a", "2026-09-01T00:00:02Z", 2);
    const last = logEnvelope("a", "2026-09-01T00:00:03Z", 3);
    const incoming = {
      ...logEnvelope("a", "2026-09-01T00:00:02Z", 2),
      session_id: "another-session",
    };
    const previous = [first, sameOrderFirst, last];
    const result = mergeLiveTranscriptEntry(
      previous,
      createTranscriptIdentityIndex(previous),
      incoming,
    );

    expect(result.usedFullMerge).toBe(false);
    expect(result.transcript).toEqual(
      mergeTranscriptEntries(previous, [incoming]),
    );
    expect(result.transcript.indexOf(sameOrderFirst)).toBeLessThan(
      result.transcript.indexOf(incoming),
    );
  });

  it("live transcript index: absent or stale sidecar falls back to full merge", () => {
    const previous = [logEnvelope("a", "2026-09-01T00:00:01Z", 1)];
    const incoming = logEnvelope("a", "2026-09-01T00:00:02Z", 2);
    const absent = mergeLiveTranscriptEntry(previous, undefined, incoming);
    const stale = mergeLiveTranscriptEntry(
      [...previous],
      createTranscriptIdentityIndex(previous),
      incoming,
    );

    for (const result of [absent, stale]) {
      expect(result.usedFullMerge).toBe(true);
      expect(result.accepted).toBe(true);
      expect(result.transcript).toEqual(
        mergeTranscriptEntries(previous, [incoming]),
      );
      expect(result.index.source).toBe(result.transcript);
    }
  });

  // 増分 index が merge の実際の受理/棄却と一致しない回帰の再発防止
  // (noteIfNewestError の CONTRACT: merge が棄却した候補を渡さないこと)。
  it("(a) 同ts/seq/type だが session_id 違いの error A→B は両方 merge に残り、後着 B が index を勝ち取る", () => {
    const a = errorEnvelope("a", "2026-09-01T00:00:01Z", 1, "s1");
    const b = errorEnvelope("a", "2026-09-01T00:00:01Z", 1, "s2");

    let logs: Envelope[] = [];
    let index = EMPTY_ERROR_INDEX;
    for (const candidate of [a, b]) {
      const merged = mergeTranscriptEntries(logs, [candidate]);
      if (merged.length > logs.length) {
        index = noteIfNewestError(index, "a", [candidate]);
      }
      logs = merged;
    }

    expect(logs.length).toBe(2);
    expect(index.keyByAgent.a).toBe(transcriptEntryKey(b));
    expect(index.keyByAgent).toEqual(referenceLatestErrorKeyByAgent({ a: logs }));
  });

  it("(b) 同一identityの non-error A → is_error B は B が merge に棄却され、index にも記録されない (phantom badge 無し)", () => {
    const a = nonErrorResultEnvelope("a", "2026-09-01T00:00:01Z", 1);
    const b = errorEnvelope("a", "2026-09-01T00:00:01Z", 1); // A と同一 identity

    let logs: Envelope[] = [];
    let index = EMPTY_ERROR_INDEX;
    for (const candidate of [a, b]) {
      const merged = mergeTranscriptEntries(logs, [candidate]);
      if (merged.length > logs.length) {
        index = noteIfNewestError(index, "a", [candidate]);
      }
      logs = merged;
    }

    expect(logs.length).toBe(1);
    expect(logs[0]).toBe(a);
    expect(index.keyByAgent.a).toBeUndefined();
    expect(index.keyByAgent).toEqual(referenceLatestErrorKeyByAgent({ a: logs }));
  });

  it("同一エラーの重複再送は merge に棄却され index が no-op (同一参照を返す)", () => {
    const e1 = errorEnvelope("a", "2026-09-01T00:00:01Z", 1);
    let logs: Envelope[] = [];
    let index = EMPTY_ERROR_INDEX;

    let merged = mergeTranscriptEntries(logs, [e1]);
    if (merged.length > logs.length) index = noteIfNewestError(index, "a", [e1]);
    logs = merged;
    const indexAfterFirst = index;

    merged = mergeTranscriptEntries(logs, [e1]);
    expect(merged.length).toBe(logs.length);
    if (merged.length > logs.length) index = noteIfNewestError(index, "a", [e1]);
    expect(index).toBe(indexAfterFirst);
  });

  it("recomputeLatestError / dropLatestError は referenceLatestErrorKeyByAgent と一致する", () => {
    const transcript = [
      logEnvelope("a", "2026-09-01T00:00:00Z", 0),
      errorEnvelope("a", "2026-09-01T00:00:01Z", 1),
      logEnvelope("a", "2026-09-01T00:00:02Z", 2),
    ];
    const index = recomputeLatestError(EMPTY_ERROR_INDEX, "a", transcript);
    expect(index.keyByAgent).toEqual(
      referenceLatestErrorKeyByAgent({ a: transcript }),
    );

    const dropped = dropLatestError(index, "a");
    expect(dropped.keyByAgent).toEqual({});
    expect(dropped.envelopeByAgent).toEqual({});
  });

  // agent_id の wire charset は "__proto__" などの Object.prototype
  // メンバ名を禁止していない(TaskTable 側の既存ハードニングと同じ前提)。
  // 素の {} への bracket 読み取り/`in` は prototype chain を辿るため、
  // hasOwnProperty ガード無しだと agentId="__proto__" の is_error を
  // 静かに無視してしまう。
  it("agentId が \"__proto__\" でも is_error を正しく記録・削除できる (prototype 読み取り穴の回帰防止)", () => {
    const e1 = errorEnvelope("__proto__", "2026-09-01T00:00:01Z", 1);
    let index: ErrorIndexState = noteIfNewestError(
      EMPTY_ERROR_INDEX,
      "__proto__",
      [e1],
    );
    expect(
      Object.prototype.hasOwnProperty.call(index.keyByAgent, "__proto__"),
    ).toBe(true);
    expect(index.keyByAgent.__proto__).toBe(transcriptEntryKey(e1));

    index = dropLatestError(index, "__proto__");
    expect(
      Object.prototype.hasOwnProperty.call(index.keyByAgent, "__proto__"),
    ).toBe(false);
    expect(index.keyByAgent).toEqual({});
  });

  // referenceLatestErrorKeyByAgent (the differential test's oracle) has
  // the SAME class via a bare bracket ASSIGNMENT (`result[agentId] = ...`,
  // a distinct write form from the functions above -- see its own
  // comment).
  it("referenceLatestErrorKeyByAgent も agentId=\"__proto__\" を own property として記録する", () => {
    const e1 = errorEnvelope("__proto__", "2026-09-01T00:00:01Z", 1);
    // An OBJECT-LITERAL key `__proto__` gets Annex B special-casing (sets
    // [[Prototype]] instead of creating an own property) -- JSON.parse
    // uses CreateDataProperty instead, matching the real wire path and
    // the file's own established test technique (see the parseTasks
    // "__proto__" test above).
    const logs = JSON.parse(
      `{"__proto__": ${JSON.stringify([e1])}}`,
    ) as Record<string, Envelope[]>;
    expect(Object.prototype.hasOwnProperty.call(logs, "__proto__")).toBe(
      true,
    );

    const result = referenceLatestErrorKeyByAgent(logs);
    expect(Object.prototype.hasOwnProperty.call(result, "__proto__")).toBe(
      true,
    );
    expect(result.__proto__).toBe(transcriptEntryKey(e1));
  });
});

describe("permission approval axis (issue #359, ADR-0057 F4c)", () => {
  const base: Envelope = {
    version: "0",
    agent_id: "a",
    ts: "2026-09-18T00:00:00Z",
    type: "state_change",
    state: "idle",
  };

  function controlWith(requested: Record<string, unknown>) {
    return permissionControlFrom({
      ...base,
      ext: {
        permission_control: {
          revision: 3,
          requested,
          constraints: { approval: "on-request", enforcement: "advisory" },
          status: "pending",
        },
      },
    });
  }

  it("parses a requested config carrying a selectable approval", () => {
    const parsed = controlWith({
      sandbox: "workspace-write",
      network_access: false,
      approval: "local",
    });
    expect(parsed?.requested.approval).toBe("local");
  });

  it("stays back-compatible when requested omits approval", () => {
    const parsed = controlWith({
      sandbox: "workspace-write",
      network_access: false,
    });
    expect(parsed).not.toBeNull();
    expect(parsed?.requested.approval).toBeUndefined();
  });

  it("rejects the display-only on-failure as a requested approval", () => {
    // on-failure is an observed label, never a switch target — the server's
    // set_permission enum excludes it, so a requested config carrying it is
    // malformed, not a dropped extra field.
    expect(
      controlWith({
        sandbox: "workspace-write",
        network_access: false,
        approval: "on-failure",
      }),
    ).toBeNull();
  });

  it("rejects an out-of-domain approval", () => {
    expect(
      controlWith({
        sandbox: "workspace-write",
        network_access: false,
        approval: "yolo",
      }),
    ).toBeNull();
  });

  it("SELECTABLE_APPROVAL_VALUES stays in server @approval_values order", () => {
    // Permissive order the ceiling clamp depends on. MUST match the server's
    // @approval_values (agents_channel.ex) — if the two orders diverge, the
    // UI would disable different options than the server rejects.
    expect([...SELECTABLE_APPROVAL_VALUES]).toEqual([
      "untrusted",
      "on-request",
      "local",
      "never",
    ]);
  });

  // The `applied` arm binds its evidence to THIS record's selection. With
  // approval mutable, an observation of `never` must not stand as proof that
  // `local` was applied (もも round 1 M1).
  function appliedWith(
    topApproval: string,
    evidenceApproval: string,
  ) {
    const requestedTop = {
      sandbox: "workspace-write",
      network_access: false,
      approval: topApproval,
    };
    const requestedEvidence = { ...requestedTop, approval: evidenceApproval };
    const submitted = {
      revision: 3,
      requested: requestedEvidence,
      execution_id: "e3",
    };
    return permissionControlFrom({
      ...base,
      ext: {
        permission_control: {
          revision: 3,
          requested: requestedTop,
          constraints: { approval: "on-request", enforcement: "advisory" },
          status: "applied",
          submitted,
          effective: {
            ...submitted,
            session_id: "s3",
            network_access: false,
            permission: {
              sandbox: "workspace-write",
              approval: evidenceApproval,
              enforcement: "advisory",
            },
          },
        },
      },
    });
  }

  it("rejects an applied control whose evidence approval disagrees with the requested approval", () => {
    expect(appliedWith("local", "never")).toBeNull();
  });

  it("binds an applied control whose evidence approval matches (positive control)", () => {
    const parsed = appliedWith("local", "local");
    expect(parsed?.status).toBe("applied");
    expect(parsed?.requested.approval).toBe("local");
  });
});

describe("sessionCapabilitiesFrom — permission_switch_axes ceilings", () => {
  const base: Envelope = {
    version: "0",
    agent_id: "a",
    ts: "2026-09-18T00:00:00Z",
    type: "state_change",
    state: "idle",
  };

  function capsWith(axes: unknown) {
    return sessionCapabilitiesFrom({
      ...base,
      ext: {
        session_capabilities: {
          supports_attachments: false,
          supports_user_input_dialog: true,
          supports_permission_switch: true,
          permission_switch_axes: axes,
        },
      },
    });
  }

  function capsWithoutAxes() {
    return sessionCapabilitiesFrom({
      ...base,
      ext: {
        session_capabilities: {
          supports_attachments: false,
          supports_user_input_dialog: true,
          supports_permission_switch: true,
        },
      },
    });
  }

  it("SELECTABLE_SANDBOX_VALUES stays in server @sandbox_values order", () => {
    expect([...SELECTABLE_SANDBOX_VALUES]).toEqual([
      "read-only",
      "workspace-write",
      "danger-full-access",
    ]);
  });

  it("exposes all well-formed ceilings independently", () => {
    expect(
      capsWith({
        sandbox: { max: "workspace-write" },
        network_access: { max: false },
        approval: { max: "local" },
      })?.permission_switch_axes,
    ).toEqual({
      sandbox: { max: "workspace-write" },
      network_access: { max: false },
      approval: { max: "local" },
    });
  });

  it("keeps a well-formed approval values list (ADR-0064)", () => {
    expect(
      capsWith({
        approval: { max: "never", values: ["untrusted", "on-request", "never"] },
      })?.permission_switch_axes,
    ).toEqual({
      approval: { max: "never", values: ["untrusted", "on-request", "never"] },
    });
  });

  it.each([
    ["empty", []],
    ["duplicate", ["untrusted", "untrusted", "never"]],
    ["outside the selectable set", ["untrusted", "on-failure", "never"]],
    ["max missing", ["untrusted", "on-request"]],
    ["not a list", "never"],
  ])("drops the approval arm for a malformed values list (%s)", (_label, values) => {
    expect(
      capsWith({
        sandbox: { max: "danger-full-access" },
        approval: { max: "never", values },
      })?.permission_switch_axes,
    ).toEqual({ sandbox: { max: "danger-full-access" } });
  });

  it("exposes a well-formed approval ceiling", () => {
    expect(capsWith({ approval: { max: "local" } })?.permission_switch_axes).toEqual(
      { approval: { max: "local" } },
    );
  });

  it("drops an out-of-domain approval max without erasing valid siblings", () => {
    // on-failure is not a selectable ceiling; the server treats such a max as
    // unsupported, so the arm is dropped and the picker stays hidden.
    expect(
      capsWith({
        sandbox: { max: "read-only" },
        approval: { max: "on-failure" },
      })?.permission_switch_axes,
    ).toEqual({ sandbox: { max: "read-only" } });
  });

  it("drops malformed sandbox and network arms independently", () => {
    expect(
      capsWith({
        sandbox: { max: "outside" },
        network_access: { max: "true" },
        approval: { max: "never" },
      })?.permission_switch_axes,
    ).toEqual({ approval: { max: "never" } });
    expect(
      capsWith({ sandbox: { max: 3 }, network_access: 1 })
        ?.permission_switch_axes,
    ).toEqual({});
  });

  it("distinguishes absent legacy axes from a present malformed advertisement", () => {
    expect(capsWithoutAxes()?.permission_switch_axes).toBeUndefined();
    expect(capsWith({})?.permission_switch_axes).toEqual({});
    expect(capsWith(null)?.permission_switch_axes).toEqual({});
    expect(capsWith("broken")?.permission_switch_axes).toEqual({});
  });
});

describe("describeResetRequester (issue #677)", () => {
  const nameOf = (id: string) => (id === "d.1" ? "ひすい" : id);

  it("names the director and the work", () => {
    expect(
      describeResetRequester(
        {
          origin: "director",
          requested_by: { kind: "agent", id: "d.1" },
          work_id: "wrk_1",
        },
        nameOf,
      ),
    ).toBe("director ひすい (work wrk_1) が要求");
  });

  it("falls back to the agent id when the directory has no name", () => {
    expect(
      describeResetRequester(
        {
          origin: "director",
          requested_by: { kind: "agent", id: "gone.1" },
          work_id: "wrk_1",
        },
        nameOf,
      ),
    ).toBe("director gone.1 (work wrk_1) が要求");
  });

  it("still says a director asked when the attribution did not survive", () => {
    expect(describeResetRequester({ origin: "director" }, nameOf)).toBe(
      "director が要求",
    );
  });

  it("says nothing for the other origins", () => {
    for (const origin of ["operator", "agent_self"] as const) {
      expect(
        describeResetRequester(
          { origin, requested_by: { kind: "agent", id: "d.1" }, work_id: "w" },
          nameOf,
        ),
      ).toBeNull();
    }
  });
});
