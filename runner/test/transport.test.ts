import "../../scripts/test/fixtures/test-isolation.mjs";
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  CONTROL_EVENT_BY_CALLBACK,
  PhoenixHeartbeatLogFilter,
  RUNNER_PROTOCOL_VERSION,
  bindControlEvents,
  createPhoenixWireLogger,
  warnOnVersionMismatch,
} from "../src/transport.js";

const CHANNEL_TOPIC = "runner:dev-host";

describe("受信 version の不一致検査 (ADR-0015 / issue #171)", () => {
  function capture(payload: unknown, event = "spawn"): string[] {
    const lines: string[] = [];
    warnOnVersionMismatch(event, payload, (line) => lines.push(line));
    return lines;
  }

  it("自 version と一致すれば何も出さない", () => {
    expect(capture({ version: RUNNER_PROTOCOL_VERSION, agent_id: "h.a" }))
      .toEqual([]);
  });

  it("不一致なら event 名と受信値を添えて warn する", () => {
    const [line, ...rest] = capture({ version: "1" }, "switch_session");

    expect(rest).toEqual([]);
    expect(line).toContain("switch_session");
    expect(line).toContain('server declared protocol version "1"');
    expect(line).toContain('accepting as "0"');
    expect(line).toContain("ADR-0015 best-effort accept");
    expect(line?.endsWith("\n")).toBe(true);
  });

  // server は runner 宛の全メッセージに "0" を stamp するので、欠落は
  // 「まだ追随していない送信者がいる」ではなく不変条件が壊れた印。
  it("version が無ければ (absent) として warn する", () => {
    const [line] = capture({ agent_id: "h.a" });

    expect(line).toContain("protocol version (absent)");
  });

  it("payload が object でなくても落ちずに warn する", () => {
    for (const payload of [null, undefined, "0", 0, []]) {
      expect(capture(payload)).toHaveLength(1);
    }
  });

  it("非文字列の version も型を保って出す", () => {
    expect(capture({ version: 0 })[0]).toContain("protocol version 0");
    expect(capture({ version: null })[0]).toContain("protocol version null");
    expect(capture({ version: { a: 1 } })[0]).toContain(
      'protocol version {"a":1}',
    );
  });

  it("長すぎる version は切り詰める (未検証の wire 入力なので)", () => {
    const [line] = capture({ version: "v".repeat(500) });

    expect(line).toContain("(truncated)");
    expect(line?.length).toBeLessThan(200);
  });

  // ADR-0015 のベストエフォート受理: warn は出しても処理は止めない。
  it("不一致でも例外を投げない", () => {
    expect(() => capture({ version: "1" })).not.toThrow();
  });
});

describe("CONTROL_EVENT_BY_CALLBACK", () => {
  // issue #171 の要求は「runner が受け取る全メッセージ」。checkが漏れる
  // 経路が生まれないよう、対応表そのものを固定する。
  it("maps all seven server-to-runner control events", () => {
    expect(CONTROL_EVENT_BY_CALLBACK).toEqual({
      onSpawn: "spawn",
      onStop: "stop",
      onRestart: "restart",
      onEnumerateSessions: "enumerate_sessions",
      onSwitchSession: "switch_session",
      onResetSession: "reset_session",
      onRefreshEngineCatalog: "refresh_engine_catalog",
    });
  });

  it("event 名は重複しない", () => {
    const events = Object.values(CONTROL_EVENT_BY_CALLBACK);

    expect(new Set(events).size).toBe(events.length);
  });
});

describe("bindControlEvents", () => {
  function fakeChannel(): {
    channel: { on(event: string, cb: (payload: unknown) => void): unknown };
    deliver(event: string, payload: unknown): void;
    boundEvents(): string[];
  } {
    const handlers = new Map<string, (payload: unknown) => void>();
    return {
      channel: {
        on(event, cb) {
          handlers.set(event, cb);
          return 0;
        },
      },
      deliver(event, payload) {
        const handler = handlers.get(event);
        if (handler === undefined) throw new Error(`unbound event: ${event}`);
        handler(payload);
      },
      boundEvents: () => [...handlers.keys()],
    };
  }

  function emptyCallbacks(): Record<string, undefined> {
    return Object.fromEntries(
      Object.keys(CONTROL_EVENT_BY_CALLBACK).map((key) => [key, undefined]),
    );
  }

  it("7 コマンドすべてを bind する", () => {
    const fake = fakeChannel();

    bindControlEvents(fake.channel, () => emptyCallbacks() as never);

    expect(fake.boundEvents().sort()).toEqual(
      Object.values(CONTROL_EVENT_BY_CALLBACK).sort(),
    );
  });

  // これが本命の回帰: 受信口の全 event で version 検査が実際に走ること。
  // 検査を bind から外すと、この test だけが落ちる。
  it("どの event でも version 不一致で warn が出る", () => {
    const fake = fakeChannel();
    const lines: string[] = [];

    bindControlEvents(fake.channel, () => emptyCallbacks() as never, (line) =>
      lines.push(line),
    );

    for (const event of Object.values(CONTROL_EVENT_BY_CALLBACK)) {
      fake.deliver(event, { version: "9" });
    }

    expect(lines).toHaveLength(
      Object.values(CONTROL_EVENT_BY_CALLBACK).length,
    );
    for (const event of Object.values(CONTROL_EVENT_BY_CALLBACK)) {
      expect(lines.some((line) => line.includes(`runner: ${event}:`))).toBe(
        true,
      );
    }
  });

  it("version が一致すれば warn は出ない", () => {
    const fake = fakeChannel();
    const lines: string[] = [];

    bindControlEvents(fake.channel, () => emptyCallbacks() as never, (line) =>
      lines.push(line),
    );

    for (const event of Object.values(CONTROL_EVENT_BY_CALLBACK)) {
      fake.deliver(event, { version: RUNNER_PROTOCOL_VERSION });
    }

    expect(lines).toEqual([]);
  });

  // ベストエフォート受理 (ADR-0015): warn を出しても handler は必ず呼ぶ。
  it("不一致でも payload をそのまま handler へ渡す", () => {
    const fake = fakeChannel();
    const seen: Array<[string, unknown]> = [];
    const callbacks = Object.fromEntries(
      Object.keys(CONTROL_EVENT_BY_CALLBACK).map((key) => [
        key,
        (payload: unknown) => seen.push([key, payload]),
      ]),
    );

    bindControlEvents(fake.channel, () => callbacks as never, () => {});

    const payload = { version: "9", agent_id: "lab-pc-1.claude-a" };
    for (const event of Object.values(CONTROL_EVENT_BY_CALLBACK)) {
      fake.deliver(event, payload);
    }

    expect(seen).toHaveLength(Object.keys(CONTROL_EVENT_BY_CALLBACK).length);
    for (const [, delivered] of seen) expect(delivered).toBe(payload);
  });

  // bindControlEvents 単体をいくら検証しても、受信口 (RunnerLink.#wire) が
  // それを通ることは担保されない。#wire に生の channel.on が 1 本増えれば
  // その event は検査を素通りし、しかも全テストは緑のまま — issue #171 が
  // 潰そうとした形そのものが復活する。RunnerLink は constructor で
  // `new Socket` を直に組むので注入点が無く、代わりにソースを読んで
  // 「生 bind が無いこと」を固定する。変数名を変えられるとすり抜ける弱い
  // ガードだが、seam を掘るより安く、狙いは正確に射抜ける。
  it("受信口は bindControlEvents だけを通す (検査を迂回する生 bind を増やさない)", async () => {
    const source = await readFile(
      new URL("../src/transport.ts", import.meta.url),
      "utf8",
    );

    expect(source.match(/channel\.on\(/g) ?? []).toHaveLength(1);
    expect(source).toContain(
      "bindControlEvents(channel, () => this.#callbacks)",
    );
  });

  it("callback は配送時に解決される (bind 時ではない)", () => {
    const fake = fakeChannel();
    let callbacks = emptyCallbacks() as Record<string, unknown>;

    bindControlEvents(fake.channel, () => callbacks as never, () => {});

    const calls: unknown[] = [];
    callbacks = { ...callbacks, onSpawn: (p: unknown) => calls.push(p) };
    fake.deliver("spawn", { version: RUNNER_PROTOCOL_VERSION });

    expect(calls).toHaveLength(1);
  });
});

describe("PhoenixHeartbeatLogFilter", () => {
  it("socket / runner channel heartbeat push と対応 reply だけを抑止する", () => {
    const filter = new PhoenixHeartbeatLogFilter(CHANNEL_TOPIC, false);

    expect(
      filter.shouldWrite("push", "phoenix heartbeat (undefined, 101)", {}),
    ).toBe(false);
    expect(
      filter.shouldWrite("receive", "ok phoenix phx_reply (101)", {
        status: "ok",
      }),
    ).toBe(false);

    expect(
      filter.shouldWrite("push", "runner:dev-host heartbeat (3, 102)", {}),
    ).toBe(false);
    expect(
      filter.shouldWrite("receive", "ok runner:dev-host phx_reply (102)", {
        status: "ok",
      }),
    ).toBe(false);
  });

  it("同じ topic の非 heartbeat phx_reply と通常 wire log は残す", () => {
    const filter = new PhoenixHeartbeatLogFilter(CHANNEL_TOPIC, false);

    // heartbeat reply でない ref は、同じ runner topic でも必ず残す。
    expect(
      filter.shouldWrite(
        "receive",
        "ok runner:dev-host phx_reply (instruction-ref)",
        { status: "ok" },
      ),
    ).toBe(true);
    expect(
      filter.shouldWrite("push", "runner:dev-host instruction (3, 103)", {}),
    ).toBe(true);
    expect(filter.shouldWrite("transport", "WebSocket connected", {})).toBe(
      true,
    );
  });

  it("他 topic の heartbeat は記録も抑止もしない", () => {
    const filter = new PhoenixHeartbeatLogFilter(CHANNEL_TOPIC, false);

    expect(
      filter.shouldWrite("push", "agents:lobby heartbeat (4, other-ref)", {}),
    ).toBe(true);
    expect(
      filter.shouldWrite("receive", "ok agents:lobby phx_reply (other-ref)", {
        status: "ok",
      }),
    ).toBe(true);
  });

  it("65 ref を超えると最古だけを忘れ、最新 heartbeat reply は抑止する", () => {
    const filter = new PhoenixHeartbeatLogFilter(CHANNEL_TOPIC, false);
    for (let ref = 1; ref <= 65; ref += 1) {
      expect(
        filter.shouldWrite(
          "push",
          `runner:dev-host heartbeat (3, ${ref})`,
          {},
        ),
      ).toBe(false);
    }

    // Bound を越えて eviction された ref=1 は、reply を消さない。
    expect(
      filter.shouldWrite("receive", "ok runner:dev-host phx_reply (1)", {
        status: "ok",
      }),
    ).toBe(true);
    // 65 個目はまだ追跡されているため、成功 reply だけ抑止される。
    expect(
      filter.shouldWrite("receive", "ok runner:dev-host phx_reply (65)", {
        status: "ok",
      }),
    ).toBe(false);
  });
});

describe("createPhoenixWireLogger", () => {
  it("デフォルト相当では heartbeat pair を書かず、通常 reply は書く", () => {
    const lines: string[] = [];
    const logger = createPhoenixWireLogger(CHANNEL_TOPIC, {
      includeHeartbeats: false,
      write: (line) => lines.push(line),
    });

    logger("push", "runner:dev-host heartbeat (3, heartbeat-ref)", {});
    logger("receive", "ok runner:dev-host phx_reply (heartbeat-ref)", {
      status: "ok",
    });
    logger("receive", "ok runner:dev-host phx_reply (instruction-ref)", {
      status: "ok",
    });

    expect(lines).toEqual([
      'runner: phoenix receive: ok runner:dev-host phx_reply (instruction-ref) {"status":"ok"}\n',
    ]);
  });

  it("heartbeat logging 有効時は push/reply を含む全量を出力する", () => {
    const lines: string[] = [];
    const logger = createPhoenixWireLogger(CHANNEL_TOPIC, {
      includeHeartbeats: true,
      write: (line) => lines.push(line),
    });

    logger("push", "phoenix heartbeat (undefined, 201)", {});
    logger("receive", "ok phoenix phx_reply (201)", { status: "ok" });

    expect(lines).toEqual([
      "runner: phoenix push: phoenix heartbeat (undefined, 201) {}\n",
      'runner: phoenix receive: ok phoenix phx_reply (201) {"status":"ok"}\n',
    ]);
  });

  it("heartbeat の error reply は異常兆候としてデフォルトでも出力する", () => {
    const lines: string[] = [];
    const logger = createPhoenixWireLogger(CHANNEL_TOPIC, {
      includeHeartbeats: false,
      write: (line) => lines.push(line),
    });

    logger("push", "runner:dev-host heartbeat (3, error-ref)", {});
    logger("receive", "error runner:dev-host phx_reply (error-ref)", {
      status: "error",
      response: { reason: "unmatched topic" },
    });

    expect(lines).toEqual([
      'runner: phoenix receive: error runner:dev-host phx_reply (error-ref) {"status":"error","response":{"reason":"unmatched topic"}}\n',
    ]);
  });

  it("抑止以外の token redaction を維持する", () => {
    const lines: string[] = [];
    const logger = createPhoenixWireLogger(CHANNEL_TOPIC, {
      includeHeartbeats: false,
      write: (line) => lines.push(line),
    });

    logger(
      "transport",
      "WebSocket connected to ws://host/runner/websocket?token=secret-value&vsn=2.0.0",
      {},
    );

    expect(lines).toEqual([
      "runner: phoenix transport: WebSocket connected to ws://host/runner/websocket?token=<REDACTED>&vsn=2.0.0 {}\n",
    ]);
  });

  describe("credential redaction in payloads (issue #420)", () => {
    const logOnce = (kind: string, message: string, data: unknown) => {
      const lines: string[] = [];
      const logger = createPhoenixWireLogger(CHANNEL_TOPIC, {
        includeHeartbeats: false,
        write: (line) => lines.push(line),
      });
      logger(kind, message, data);
      expect(lines).toHaveLength(1);
      return lines[0];
    };

    it("redacts the spawn token and keeps the rest of the payload", () => {
      const line = logOnce("receive", "runner:dev-host spawn", {
        version: "0",
        agent_id: "dev-host.abc",
        cwd: "/home/dev/repo",
        token: "opaque-agent-token-value",
      });

      expect(line).not.toContain("opaque-agent-token-value");
      expect(line).toBe(
        'runner: phoenix receive: runner:dev-host spawn {"version":"0","agent_id":"dev-host.abc","cwd":"/home/dev/repo","token":"<24 bytes>"}\n',
      );
    });

    it("normalises key case and separators in nested push payloads", () => {
      const line = logOnce("push", "runner:dev-host status (1, 2)", {
        headers: { Authorization: "Bearer hdr-secret" },
        config: { api_key: "key-secret", serverToken: "camel-secret" },
      });

      expect(line).not.toMatch(/hdr-secret|key-secret|camel-secret/);
      expect(line).toContain(
        '{"headers":"<1 fields>","config":"<2 fields>"}',
      );
    });

    it("redacts object and array values under a credential key", () => {
      const line = logOnce("receive", "runner:dev-host spawn", {
        wrapped: { token: { value: "wrapped-secret", type: "bearer" } },
        credential: ["array-secret"],
      });

      expect(line).not.toMatch(/wrapped-secret|array-secret/);
      expect(line).toContain(
        '{"wrapped":"<1 fields>","credential":"<1 items>"}',
      );
    });

    it("keeps numbers, booleans and null under a credential key", () => {
      const line = logOnce("receive", "runner:dev-host spawn", {
        token: null,
        require_password: false,
        max_token: 4096,
      });

      expect(line).toContain(
        '{"token":null,"require_password":false,"max_token":4096}',
      );
    });

    it("hides text also under a name that only contains such a word", () => {
      const line = logOnce("push", "runner:dev-host heartbeat_meta (1, 3)", {
        max_tokens: "456",
        tokens_str: "x",
        used_tokens: 123,
      });

      expect(line).toContain(
        '{"max_tokens":"<3 bytes>","tokens_str":"<1 bytes>","used_tokens":123}',
      );
    });

    it("redacts a Phoenix.Token signature under any key", () => {
      const line = logOnce("receive", "runner:dev-host spawn", {
        model: "join with SFMyNTY.g2gDbQ.sig-Part_9 then report",
      });

      expect(line).not.toContain("g2gDbQ");
      expect(line).toContain(
        '{"model":"join with <REDACTED> then report"}',
      );
    });

    const SAID = "what somebody wrote";
    const ids = { version: "0", host_id: "h", agent_id: "h.a", request_id: "r" };
    const settings = {
      model: "m", model_source: "launch", effort: "high", effort_source: "env",
      permission_mode: "plan", sandbox: "read-only", approval: "never",
    };
    const place = { cwd: "/w", engine: "codex" };
    const resume = { resume_session_id: "s", resume_snapshot: settings };
    const failed = { ok: false, reason: "error" };

    const anywhere = "cwd engine model mode reason instructions";

    // event, what stays, fields of text, lists
    it.each<[string, object, string?, string?]>([
      ["spawn", { ...ids, ...settings, ...place, ...resume },
        "initial_prompt display_name token server_url"],
      ["switch_session", { ...ids, ...resume }, "cwd engine reason"],
      ["reset_session", { ...ids, mode: "new", previous_session_id: "s",
        resume_snapshot: settings }, "cwd engine reason"],
      ["enumerate_sessions", { ...ids, ...place }, "model mode reason"],
      ["refresh_engine_catalog", { ...ids, engine: "codex" }, "cwd model reason"],
      ["register", { ...ids, build_revision: "a1", build_version: "v",
        build_channel: "dev", build_branch: "b", antigravity_cli_version: "1" },
        "", "engines cwd_allowlist capabilities"],
      ["sessions", { ...ids, ...place, truncated: true }, "", "sessions"],
      ["spawn_result", { ...ids, ...failed }],
      ["session_reset_result", { ...ids, ...failed, mode: "new",
        to_session_id: "s" }, "", "ceiling_conflict"],
      ["catalog_result", { ...ids, ...failed, engine: "codex", models_count: 3 }],
      ["phx_error", { reason: "channel_crash" }],
      ...["stop", "restart", "heartbeat", "stop_agent", "from_a_later_version"]
        .map((event): [string, object, string] => [event, ids, anywhere]),
    ])("logs no field of %s that is meant for text", (event, kept, text, lists) => {
      const fill = (names: string | undefined, value: unknown) => Object.fromEntries(
        (names || "").split(" ").filter(Boolean).map((name) => [name, value]));
      const line = logOnce("push", `runner:h ${event} (1, 2)`,
        { ...kept, ...fill(text, SAID), ...fill(lists, [SAID, { summary: SAID }]) });

      expect(line).toBe(`runner: phoenix push: runner:h ${event} (1, 2) ${JSON.stringify(
        { ...kept, ...fill(text, "<19 bytes>"), ...fill(lists, "<2 items>") })}\n`);
    });

    it("writes the size of other objects, odd names and long values", () => {
      const line = logOnce("receive", " runner:h spawn ", {
        persona: { id: "p", name: SAID }, in_flight_defaults: { codex: true },
        cwd: "/".repeat(257), model: "m".repeat(256), [SAID]: 1,
      });
      expect(line).toBe(`runner: phoenix receive: runner:h spawn  ${JSON.stringify({
        persona: { id: "p", name: "<19 bytes>" }, in_flight_defaults: "<1 fields>",
        cwd: "<257 bytes>", model: "m".repeat(256), "?": 1,
      })}\n`);
    });

    it("removes all of a status that is not of a reply", () => {
      const status = `first line\nand then ${SAID}`;
      expect(logOnce("receive", `${status} runner:h stop `, { ...ids, status }))
        .toBe(`runner: phoenix receive: runner:h stop  ${
          JSON.stringify({ ...ids, status: "<39 bytes>" })}\n`);
    });

    it("keeps the reason of a channel line, but not the message it drops", () => {
      const reason = { source: "transport", reason: "connection_closed" };
      expect(logOnce("channel", "error runner:h", reason)).toContain(JSON.stringify(reason));
      const line = logOnce("channel", "dropping outdated message", { topic: "runner:h",
        event: "spawn", payload: { ...ids, initial_prompt: SAID }, joinRef: "1" });
      expect(line).toContain('"payload":"<5 fields>"');
      expect(line).not.toContain(SAID);
    });
  });
});
