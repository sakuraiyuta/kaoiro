// Fixture envelopes + stub connection for the viewport-regression harness
// (phase-31 31-10). Pure data — no network, no Phoenix socket: the specs
// pin CSS/layout behaviour, not transport.
import type {
  ConversationSummary,
  Envelope,
  KaoiroConnection,
  PersonaManifest,
  RunningTask,
  TaskPayload,
  UserSummary,
} from "../../src/lib/protocol";
import type { StatusLineHistoryEntry, StatusLineView } from "../../src/lib/statusLine";
import { StatusLines } from "../../src/lib/statusLines.svelte";

function agent(
  agentId: string,
  personaId: string,
  name: string,
  state: string,
  ext?: Record<string, unknown>,
): Envelope {
  const env: Envelope = {
    version: "0",
    agent_id: agentId,
    persona: { id: personaId, name, sprite_set: personaId },
    ts: "2026-08-09T10:00:00Z",
    type: "state_change",
    state,
  };
  if (ext !== undefined) env.ext = ext;
  return env;
}

/** Baseline ext so the status pane renders its usual rows. */
function claudeExt(extra?: Record<string, unknown>): Record<string, unknown> {
  return {
    model: "claude-sonnet-5",
    permission_mode: "auto",
    cwd: "/home/e2e/project",
    context: { used_percentage: 42, used_tokens: 84_000, max_tokens: 200_000 },
    rate_limits: {
      seven_day: { utilization: 0.17, resets_at: 4_102_444_800 },
    },
    session_capabilities: {
      supports_attachments: true,
      supports_user_input_dialog: true,
      // Claude Code wrappers stamp it; without it the ctx row is hidden.
      supports_context_usage: true,
    },
    ...extra,
  };
}

export interface DetailScenario {
  deliveryPolicy?: boolean;
  /** Current-agent pending decision rendered as an in-flow dock. */
  pending?: "permission" | "question";
  /** Add a second agent in waiting_permission so the blindspot /
   *  handle-badge affordance renders. */
  attention?: boolean;
  /** 頭上リング (issue #180 follow-up, 2026-08-10, ふじ S1): mirrors
   *  LobbyHarness's own `taskRing` prop so a real-browser Playwright pass
   *  can pin `.task-ring` visibility/animation for AgentDetail across the
   *  responsive breakpoints, the way LobbyHarness already does for
   *  AgentCard. issue #233: this is now the active dot COUNT rather than
   *  an on/off flag — `1` preserves every existing single-dot geometry
   *  case bit-for-bit. */
  taskRing?: number;
  /** 頭上リング back-button overlap regression (issue #180 follow-up
   *  round 2, 2026-08-10, workflow-review QUALITY finding): DetailHarness
   *  always mounted with manifest=null before this, so every T11 case
   *  exercised only TaskRing's smaller face-orbit radii — never the
   *  larger, more overlap-prone sprite-orbit radii the reported bug
   *  actually involved (あお's persona card in the master's screenshot
   *  resolves a sprite). Set true to supply a manifest with a resolved
   *  sprite for the "ao" persona so DetailHarness's spriteUrl is
   *  non-null. */
  sprite?: boolean;
  /** issue #237/#260: `detailLogs()` の index を指定すると、mount 後
   *  少し遅れて AgentDetail の `scrollToEntryKey` を該当 entry のキーへ
   *  切り替える(=ResponseTimeline クリックで同一 agent の別行へ飛ぶ、を
   *  実ブラウザで再現)。 */
  scrollTargetIndex?: number;
  /** scrollTargetIndex を反映する遅延(ms)。既定 0。 */
  scrollTargetDelayMs?: number;
  /** issue #260: AgentDetail itself is mounted after this delay. A target
   * already present at that time reproduces a ResponseTimeline click that
   * conditionally opens the detail pane. */
  mountDetailAfterMs?: number;
  /** Give the conditional mount a tile origin. `false`/omitted mirrors a
   * timeline route (origin=null); true keeps expandFrom active so the e2e
   * can prove scroll geometry is transform-independent. */
  expandFromOrigin?: boolean;
  /** issue #237 一次調査: 500ms 後に別 agent (host.b2, 30 件ログ) へ
   *  切り替えつつ、その agent の index 件目へ scrollToEntryKey を同時に
   *  セットする(App.svelte onSelectAgent の実運用経路の再現)。 */
  agentSwitchTargetIndex?: number;
  /** ログ件数(既定 30)。#184 の LOG_WINDOW_SIZE(200)を超える値を
   *  指定すると window 拡張(ensureIndexVisible)込みの経路になる。 */
  logCount?: number;
  /** Supply a connected wrapper build identity for the AgentDetail display. */
  wrapperBuildInfo?: boolean;
  /** issue 514: the agent's status line as the dashboard holds it. */
  statusLine?: StatusLineView;
  /** issue 1075: a disconnected agent, which offers restore and delete. */
  disconnected?: boolean;
  /** issue #805: how many tasks run; one of each kind, then long ones. */
  runningTasks?: number;
}

/** Manifest with a resolved sprite for the "ao" persona, covering every
 *  state DetailScenario can put the agent in (idle default, plus the two
 *  `pending` states) — see `sprite` field doc above. */
export function detailManifest(scenario: DetailScenario): PersonaManifest | null {
  if (!scenario.sprite) return null;
  const sprite = { url: "/sprites/ao/idle.png", hash: "sha256:e2e-fixture" };
  return {
    version: "1",
    personas: {
      ao: {
        states: {
          idle: sprite,
          waiting_permission: sprite,
          waiting_question: sprite,
        },
      },
    },
  };
}

/** Opt-in (`?sprites=1`) manifest for README screenshots. Points at the
 *  REAL sprites Phoenix serves at `/personas/:sprite_set/:file` — that
 *  route carries no auth pipeline, so a Vite dev server proxying
 *  `/personas` renders characters with no token and no launched agent.
 *  Every existing caller keeps passing `null`, so the specs are
 *  unaffected. */
export function personaSpriteManifest(): PersonaManifest {
  const states = [
    "done",
    "error",
    "fatigued",
    "idle",
    "thinking",
    "tool_running",
    "waiting_input",
    "waiting_permission",
  ];
  const personas = Object.fromEntries(
    ["ao", "momo", "kuroe", "fuji"].map((id) => [
      id,
      {
        states: Object.fromEntries(
          states.map((state) => [
            state,
            {
              url: `/personas/${id}/${state}.png`,
              hash: `sha256:harness-${id}-${state}`,
            },
          ]),
        ),
      },
    ]),
  );
  return { version: "harness", personas };
}

export function lobbyAgents(pending = false): Record<string, Envelope> {
  const ids = ["ao", "momo", "kuroe", "fuji"];
  return Object.fromEntries(
    ids.map((id, index) => [
      `host.${id}`,
      agent(
        `host.${id}`,
        id,
        id,
        pending && index === 1
          ? "waiting_permission"
          : index === 0
            ? "thinking"
            : "idle",
      ),
    ]),
  );
}

/** A couple of assistant rows so the timeline pane has content. */
export function lobbyLogs(): Record<string, Envelope[]> {
  return {
    "host.ao": [
      {
        version: "0",
        agent_id: "host.ao",
        ts: "2026-08-09T09:59:00Z",
        seq: 1,
        type: "log",
        state: "thinking",
        payload: { kind: "assistant", text: "e2e fixture reply" },
      },
    ],
  };
}

/** Opt-in (`?demo=1`) card labels for the README screenshot. A production
 *  agent always carries a `display_name` (ADR-0050 D1); without one the
 *  card falls back to `agent_id` and renders the same id twice, which
 *  reads as a defect in a public screenshot. Names come from the bundled
 *  persona packs' own `manifest.json`, so the label matches the sprite.
 *  Ids, states and ordering stay exactly as `lobbyAgents` built them. */
export function demoLobbyAgents(pending: boolean): Record<string, Envelope> {
  const names: Record<string, string> = {
    ao: "あお", momo: "もも", kuroe: "クロエ", fuji: "ふじ",
  };
  return Object.fromEntries(
    Object.entries(lobbyAgents(pending)).map(([id, env]) => {
      const persona = env.persona ?? { id, name: id, sprite_set: id };
      const name = names[persona.id] ?? persona.name;
      return [
        id,
        { ...env, display_name: name, persona: { ...persona, name } },
      ];
    }),
  );
}

/** Opt-in (`?demo=1`) timeline content for the README screenshot. The pane
 *  otherwise renders `e2e fixture reply`, which says nothing about what
 *  kaoiro does; this is a short synthetic hand-off (operator prompt →
 *  delegation → review → approval request) using placeholder ids only.
 *  Timestamps are relative to mount so the rows read as a live session.
 *  No spec passes `demo=1`, so `lobbyLogs()` stays byte-identical. */
export function demoLobbyLogs(): Record<string, Envelope[]> {
  const base = Date.now();
  const logs: Record<string, Envelope[]> = {
    "host.ao": [], "host.momo": [], "host.kuroe": [], "host.fuji": [],
  };
  let seq = 0;
  const row = (
    from: string, minutesAgo: number, type: string,
    payload: Record<string, unknown>,
  ): void => {
    logs[from].push({
      version: "0",
      agent_id: from,
      ts: new Date(base - minutesAgo * 60_000).toISOString(),
      seq: ++seq,
      type,
      state: "thinking",
      payload,
    });
  };
  const say = (from: string, ago: number, kind: string, text: string) =>
    row(from, ago, "log", { kind, text });
  const relay = (from: string, ago: number, to: string, body: string) =>
    row(from, ago, "inter_agent_message", { to, body });

  say("host.ao", 14, "user",
    "ログイン後 30 分でセッションが切れる不具合を直してほしい");
  say("host.ao", 12, "assistant",
    "再現しました。トークンの再発行が抜けています。修正方針をまとめます");
  relay("host.ao", 11, "host.momo",
    "リフレッシュ処理の回帰テストを頼む。期限切れの直前と直後の 2 ケースだ");
  relay("host.ao", 9, "host.kuroe",
    "ステージングへ先に入れたい。デプロイ手順の確認をお願いします");
  relay("host.ao", 7, "host.fuji",
    "修正差分のレビューを頼む。3 ファイル、90 行ほどだ");
  relay("host.fuji", 5, "host.ao",
    "1 件だけ指摘。期限判定の境界が 1 秒ずれる。ほかは問題ない");
  say("host.ao", 3, "assistant",
    "指摘を反映しました。テストの結果を待っています");
  say("host.momo", 1, "assistant",
    "テストを 2 件追加しました。実行の許可をお願いします");
  return logs;
}

export function detailEnvelope(scenario: DetailScenario): Envelope {
  const extra: Record<string, unknown> = {};
  let state = "idle";
  if (scenario.pending === "permission") {
    state = "waiting_permission";
    extra.pending_permission = {
      request_id: "perm-e2e-1",
      tool_name: "Bash",
      input: { command: "echo e2e" },
    };
  } else if (scenario.pending === "question") {
    state = "waiting_question";
    extra.pending_question = {
      request_id: "q-e2e-1",
      questions: [
        {
          header: "Approach",
          question: "Which approach should we take?",
          multiSelect: false,
          options: [
            { label: "Option A", description: "the first way" },
            { label: "Option B", description: "the second way" },
          ],
        },
      ],
    };
  }
  if (scenario.disconnected) state = "disconnected";
  return agent("host.ao", "ao", "ao", state, claudeExt(extra));
}

export function detailRunningTasks({ runningTasks = 0 }: DetailScenario): RunningTask[] {
  const kinds: [number, string, Partial<TaskPayload>][] = [
    [720, "local_bash", { description: "CI の終わりを待つ" }],
    [180, "local_agent", { description: "変更の review", subagent_type: "general-purpose", last_tool_name: "Bash" }],
    [120, "monitor_ws", {}],
    [60, "local_workflow", { description: "two agents", workflow_name: "demo-flow" }],
    [30, "local_bash", {}],
  ];
  return Array.from({ length: runningTasks }, (_, i) => {
    const [ago, task_type, rest] = kinds[i] ?? [20, "local_agent", {
      description: `${i}: 長い説明 ${"path/without/a/space/".repeat(8)}`,
      subagent_type: "a-plugin:with-a-long-agent-name", last_tool_name: "mcp__a_long_server_name__and_a_long_tool_name",
    }];
    const task: TaskPayload = { kind: "started", agent_id: "host.ao", task_id: `t${i}`, task_type, status: "running", ...rest };
    const ts = new Date(Date.now() - ago * 1000).toISOString();
    return { task, envelope: { ...agent("host.ao", "ao", "ao", "idle"), type: "task", ts } };
  });
}

export function detailAgents(scenario: DetailScenario): Record<string, Envelope> {
  const agents: Record<string, Envelope> = {
    "host.ao": detailEnvelope(scenario),
  };
  if (scenario.attention) {
    agents["host.momo"] = agent("host.momo", "momo", "momo", "waiting_permission");
  }
  return agents;
}

export function detailLogs(): Envelope[] {
  return Array.from({ length: 30 }, (_, i) => ({
    version: "0",
    agent_id: "host.ao",
    ts: "2026-08-09T09:30:00Z",
    seq: i + 1,
    type: "log",
    state: "thinking",
    payload: { kind: "assistant", text: `fixture reply ${i + 1}` },
  }));
}

/** Every method resolves to an empty object: the harness only needs the
 *  affordances to render, never a real round-trip. */
export function stubConnection(): KaoiroConnection {
  return new Proxy(
    {},
    {
      get: () => async () => ({}),
    },
  ) as KaoiroConnection;
}

// issue #277 a11y spec: SettingsDrawer's confirm-close dialog is a Modal
// nested INSIDE SettingsDrawer's own (now also Modal-based) chrome --
// stubConnection()'s Proxy resolves every call to `{}`, which is not an
// array and would break the {#each conversations} block, so this needs a
// dedicated stub with one open conversation to actually render the
// "閉じる" button that opens the nested confirm dialog.
export function settingsDrawerConnection(): KaoiroConnection {
  const conversations: ConversationSummary[] = [
    {
      conversationId: "e2e-conv-1",
      participants: ["ao", "momo"],
      turns: 3,
      tokens: 50,
      status: "open",
      startedAt: "2026-08-29T00:00:00Z",
    },
  ];
  // issue #207: same reasoning as `conversations` above -- without an
  // explicit override this would fall through to the catch-all `{}`,
  // which is not array-like and would break the users section's
  // `{#each users}` the moment SettingsDrawer's mount effect resolves.
  const users: UserSummary[] = [
    {
      id: "e2e-user-1",
      kind: "user",
      displayName: "ao",
      role: "operator",
    },
  ];
  return new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (prop === "listConversations") {
          return async () => conversations;
        }
        if (prop === "closeConversation") {
          return async () => undefined;
        }
        if (prop === "listUsers") {
          return async () => users;
        }
        if (prop === "renameUser") {
          return async () => undefined;
        }
        return async () => ({});
      },
    },
  ) as KaoiroConnection;
}

export function launchHosts() {
  return [
    {
      host_id: "e2e-host",
      personas: [
        { id: "ao", name: "ao", sprite_set: "ao" },
        { id: "momo", name: "momo", sprite_set: "momo" },
      ],
      cwd_allowlist: ["/home/e2e/project", "/home/e2e/other"],
      build_version: "2026.9.0",
      build_channel: "dev",
      build_revision: "0123456789abcdef0123456789abcdef01234567",
    },
  ];
}

// A change log whose newest entry tries every way the untrusted markdown
// policy could be broken: raw HTML that would run or load, an image, links
// with a script or data scheme, and one safe link. The older entry is nested
// past the renderer's limit. Nothing here is a stand-in for the renderer: the
// harness mounts the production dialog and the real renderer reads this text.
const HOSTILE_STATUS_LINE = [
  "# Reviewing issue 482",
  "",
  '<script>window.__pwned = "script"</script>',
  '<img src="https://evil.test/raw.png" onerror="window.__pwned = \'onerror\'">',
  "",
  "![tracking pixel](https://evil.test/pixel.png)",
  "[run me](javascript:window.__pwned='link')",
  "[inline data](data:text/plain;base64,eA==)",
  "[safe link](https://example.test/ok)",
  '<a href="javascript:window.__pwned=\'raw-anchor\'">raw anchor</a>',
].join("\n");

const TOO_DEEP_STATUS_LINE = `${">".repeat(40)} nested past the limit`;

// issue 514: an old entry whose first line a collapsed row summarises.
const COLLAPSED_STATUS_LINE = [
  "**bold** [safe](https://example.test/ok) <img src=\"https://evil.test/raw.png\" onerror=\"window.__pwned = 'collapsed'\">",
  "second line [x](javascript:alert(1))",
].join("\n");

function statusLineEntry(
  seq: number,
  text: string | null,
): StatusLineHistoryEntry {
  return {
    seq,
    text,
    bytes: text === null ? null : new TextEncoder().encode(text).length,
    updatedAt: `2026-10-04T01:00:0${seq}.000000Z`,
  };
}

export function hostileStatusLineHistory(): StatusLineHistoryEntry[] {
  return [
    statusLineEntry(3, HOSTILE_STATUS_LINE),
    statusLineEntry(2, TOO_DEEP_STATUS_LINE),
    statusLineEntry(1, null),
    statusLineEntry(0, COLLAPSED_STATUS_LINE),
  ];
}

// issue 514: a status line head (at most 512 bytes, as the server cuts it) that
// tries every way the card and detail profiles could be broken. The first three
// lines are the ones a card draws; the rest only exists in the DOM. Nothing here
// stands in for a renderer: the harness mounts the production card and detail
// view and the real markdown renderer reads this text.
const HOSTILE_HEAD = [
  "**bold** [safe link](https://example.test/ok) `code`",
  "[run me](javascript:window.__pwned='link') ![tracking pixel](https://evil.test/pixel.png)",
  '<img src="https://evil.test/raw.png" onerror="window.__pwned = \'onerror\'">',
  '<script>window.__pwned = "script"</script>',
  "# heading",
  "- [x] done",
  "- [ ] todo",
  "",
  "| a | b |",
  "|---|---|",
  "| 1 | 2 |",
].join("\n");

// The view the dashboard builds from a row the server sent, so the trim of a
// cut head runs as it does in production.
function viewOfRow(head: string, truncated: boolean, bytes: number): StatusLineView {
  const lines = new StatusLines();
  lines.applySnapshot(
    { a: { cleared: false, seq: 1, head, truncated, bytes, updatedAt: "2026-10-04T01:00:00.000000Z" } },
    false,
  );
  return lines.view("a");
}

/** A head cut inside a link destination, behind a complete bold. */
export function cutLinkStatusLineView(): StatusLineView {
  const head = "**状況**: 設計レビュー待ち。参照 [issue 514 の設計メモ](https://example.test/docs/issue-5";
  return viewOfRow(head, true, 4096);
}

/** A head that is one long address: nothing is left to draw once it is trimmed. */
export function omittedStatusLineView(): StatusLineView {
  return viewOfRow(`https://example.test/${"a".repeat(480)}`, true, 4096);
}

/** issue 1074: a head that opens with a heading and a list, as agents write. */
export function headingStatusLineView(): StatusLineView {
  return viewOfRow("## Target\n- first item\n- second item\n- third item\n- fourth item", false, 60);
}

export function clearedStatusLineView(): StatusLineView {
  return { kind: "unset", cleared: true };
}

/** The scenario named by the `statusLine` query parameter. */
export function statusLineViewNamed(name: string | null): StatusLineView | undefined {
  switch (name) {
    case "hostile":
      return hostileStatusLineView();
    case "cutlink":
      return cutLinkStatusLineView();
    case "omitted":
      return omittedStatusLineView();
    case "cleared":
      return clearedStatusLineView();
    case "unset":
      return { kind: "unset", cleared: false };
    case "heading":
      return headingStatusLineView();
    default:
      return undefined;
  }
}

export function hostileStatusLineView(): StatusLineView {
  return {
    kind: "set",
    head: HOSTILE_HEAD,
    truncated: true,
    bytes: 4096,
    updatedAt: "2026-10-04T01:00:00.000000Z",
  };
}
