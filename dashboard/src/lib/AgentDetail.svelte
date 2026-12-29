<script lang="ts">
  import ShownRequest from "./ShownRequest.svelte";
  import type { SessionEnumeration } from "./sessionEnumeration";
  import { tick, untrack } from "svelte";
  import GrokPermissionPolicy from "./GrokPermissionPolicy.svelte";
  import DeliveryPolicyControl from "./DeliveryPolicyControl.svelte";
  import type { DeliveryPolicyStore } from "./deliveryPolicyStore.svelte";
  import type { DeliveryPolicy } from "./deliveryPolicy";
  import BottomSheet from "./BottomSheet.svelte";
  import type { KeptComposer } from "./keptComposer";
  import { conversationEntryKey } from "./conversationTimeline";
  import {
    contextUsageSupportFrom,
    expressionFor,
    isFatigued,
    spriteStateFor,
    spriteUrlFor,
  } from "./expression";
  import { StatusQueue } from "./statusDisplay.svelte";
  import { afterLogUpdate } from "./logLayout";
  import AsyncMarkdown from "./AsyncMarkdown.svelte";
  import DeliveryBadge from "./DeliveryBadge.svelte";
  import PersonaFace from "./PersonaFace.svelte";
  import { own, personaForAgent } from "./personaName";
  import TaskRing from "./TaskRing.svelte";
  import RunningTasks from "./RunningTasks.svelte";
  import AgentPinnedStatus from "./AgentPinnedStatus.svelte";
  import type { StatusLineView } from "./statusLine";
  import type { ActionMarker } from "@kaoiro/protocol";
  import { settings, updateSettings, type DetailTab } from "./settings.svelte";
  import { msg } from "./i18n/index.svelte";
  import { randomUUID } from "./uuid";
  import { formatBuildIdentity } from "./buildIdentity";
  import { deliveryPolicyNotice } from "./deliveryPolicyLabel";
  import { filterModels, MODEL_FILTER_MIN } from "./modelFilter";
  import {
    bundledEngine, externalCatalog,
    engineFrom,
    disconnectFrom,
    disconnectLabel,
    errorSubtypeLabel,
    findRetryContext,
    formatAgentLabel,
    hostIdFromAgentId,
    INSTRUCTION_NOT_CONNECTED,
    INSTRUCTION_UNCONFIRMED,
    RESTART_NOT_CONNECTED,
    interAgentMessageOf,
    messageDelivery,
    logOf,
    lookupTable,
    modelsFrom,
    modelSourceFrom,
    modelSwitchStateFrom,
    pendingPermissionFrom,
    pendingQuestionFrom,
    isListedQuestion,
    permissionControlFrom,
    permissionFrom,
    permissionGateFrom,
    permissionRecoverySource,
    PERMISSION_MODE_VALUES,
    isPermissionMode,
    resultOf,
    resumeDriftFrom,
    RUNNING_STATES,
    scopedWeeklyWindows,
    reservedSessionResetMode,
    SELECTABLE_APPROVAL_VALUES,
    SELECTABLE_SANDBOX_VALUES,
    sessionCapabilitiesFrom,
    shouldInterceptAsSessionReset,
    STOP_SAFE_STATES,
    userInputDialogAvailability,
    isProcessHeld,
  } from "./protocol";
  import type {
    DirectoryEntry, HostInfo,
    Envelope,
    KaoiroConnection,
    PersonaManifest,
    PermissionConfiguration,
    PermissionControlStatus,
    PermissionGate,
    RunnerSessions,
    RunningTask,
    SessionResetMode,
    SetPermissionAck,
    SetPermissionPatch,
    SwitchError,
    InterAgentDeliveryStatus,
    WrapperBuildInfo,
  } from "./protocol";

  let {
    envelope,
    operator = false,
    composerOperator = false,
    restoreCwd = null,
    policyStore,
    onDeliveryPolicyChange,
    onDeliveryPolicyRefresh,
    policyConnected = false,
    logs = [],
    agents = {},
    directory = {},
    connection = null,
    manifest = null,
    sessions = null,
    hosts = [], enumeration, detailActive = true, canOperate = () => true,
    resetMode = null,
    resetRequester = null,
    origin = null,
    scrollToEntryKey = null,
    activeTaskCount = 0,
    runningTasks = [],
    deliveryStatus = null,
    wrapperBuildInfo = null,
    statusLine = { kind: "none" },
    actionMarkers = [],
    questionListed = false,
    permissionRecovery = null,
    onOpenStatusLineHistory,
    onOpenSessionLifecycle,
    onClose,
    onSelectAgent,
    onRename,
    onRestart,
    restartPending = false,
    restartUnconfirmed = false,
    onOpenPersonaDetail,
    takeKept,
    onSetPermission,
    spawnError = null,
    onTerminateHeld,
  }: {
    envelope: Envelope;
    operator?: boolean;
    composerOperator?: boolean;
    restoreCwd?: string | null;
    policyStore?: DeliveryPolicyStore;
    policyConnected?: boolean;
    onDeliveryPolicyChange?: ((id: string, policy: DeliveryPolicy) => void) | undefined;
    onDeliveryPolicyRefresh?: ((id: string) => void) | undefined;
    logs?: Envelope[];
    agents?: Record<string, Envelope>;
    directory?: Record<string, DirectoryEntry>;
    connection?: KaoiroConnection | null;
    manifest?: PersonaManifest | null;
    /** Latest resume-candidate enumeration reply (App.svelte holds the
     *  singleton). The picker filters to entries whose host_id + cwd match
     *  this agent, so a stale enumerate for another selection cannot leak in
     *  (same guard shape as LaunchDialog). */
    sessions?: RunnerSessions | null;
    hosts?: HostInfo[];
    enumeration?: SessionEnumeration;
    detailActive?: boolean;
    canOperate?: () => boolean;
    /** phase-17 17-9: the mode being reset when a session_reset is in
     *  flight for this agent ("new" | "clear"), else null. Sourced from
     *  App.svelte's sessionResets state, cleared on completed / failed. */
    resetMode?: SessionResetMode | null;
    /** issue #677: who asked, when a director started the reset in flight
     *  ("director X (work W) が要求"); null for every other origin. */
    resetRequester?: string | null;
    /** Viewport centre of the originating tile, for the expand anim (#36). */
    origin?: { x: number; y: number } | null;
    /** Stable identity of the timeline row that opened this detail. It is
     * deliberately a key rather than an envelope so server-synthetic IA can
     * target the recipient pane even though its producer is `server`. */
    scrollToEntryKey?: string | null;
    /** Count of subagent/workflow tasks currently active under this agent
     *  (ADR-0019/0047/0048, issue #170 follow-up 2026-08-10; issue #233:
     *  the active dot COUNT, not an on/off flag). Drives the 頭上リング
     *  (overhead ring) the same way AgentCard's does. The caller
     *  (App.svelte) is responsible for zeroing this for a
     *  disconnected/directory-only envelope (a disconnected agent cannot
     *  have an active subagent, and a stale `tasks` entry must not leak
     *  through — クロエ 2026-08-10); this component does not re-derive
     *  that guard itself. */
    activeTaskCount?: number;
    /** What the agent runs now (issue #805), from `runningTasksForDetail`,
     *  which applies the same disconnected guard. */
    runningTasks?: RunningTask[];
    deliveryStatus?: InterAgentDeliveryStatus | null;
    wrapperBuildInfo?: WrapperBuildInfo | null;
    /** What the agent wrote about itself (issue 514), as App's `StatusLines`
     *  holds it. `none` draws nothing. */
    statusLine?: StatusLineView;
    actionMarkers?: ActionMarker[];
    /** The current connection's list of open requests names a question for
     *  this agent. */
    questionListed?: boolean;
    /** The same list's row for an agent that needs its permission settings
     *  applied again. Read only through `permissionRecoverySource`. */
    permissionRecovery?: Record<string, unknown> | null;
    /** Opens the agent's status line change log. Undefined hides the buttons. */
    onOpenStatusLineHistory?: ((agentId: string) => void) | undefined;
    onClose: () => void;
    /** Switch the detail view to another agent (clicked peer link in an
     *  inter-agent message bubble). Omitted = peer name renders as static
     *  text, no navigation. */
    onSelectAgent?: (agentId: string) => void;
    /** Renames this agent's persona display name while it is running
     *  (issue #187 段階3 unit B). Undefined hides the rename affordance
     *  entirely — a viewer session never gets this prop (App.svelte gates
     *  it on `isOperator`, mirroring onInterrupt/onStop/onRestore/onDelete;
     *  `name` cannot ride the same `connection`-only implicit gate the
     *  model/effort/permission switchers use, since unlike ext.* it is a
     *  top-level envelope field the server sends to viewers too). Rejects
     *  like connection.renameAgent.
     *  Takes `agentId` as its own argument (issue #187 段階3, ふじ MF-2
     *  レビュー指摘) rather than App.svelte closing over
     *  `selectedEnvelope.agent_id` — this component reads
     *  `envelope.agent_id` itself and passes it through, so
     *  `connection.renameAgent` (same `(agentId, name)` shape) can be
     *  handed straight through by App.svelte with no closure at all.
     *  That structurally removes the stale-closure class of bug a test
     *  could only catch after the fact. */
    onRename?: ((agentId: string, name: string) => Promise<void>) | undefined;
    /** Restarts this agent's wrapper (issue #176). Undefined hides the
     *  button: App.svelte passes it to a connected operator only. Rejects on
     *  a refusal and when nothing was sent; a missing reply arrives as
     *  `restartUnconfirmed` instead. */
    onRestart?: ((agentId: string) => Promise<void>) | undefined;
    /** A restart request for this agent awaits its reply. */
    restartPending?: boolean;
    /** An earlier restart request got no reply and may have run. */
    restartUnconfirmed?: boolean;
    /** This agent's last launch refusal (spawn_result reason), if any. */
    spawnError?: string | null;
    /** Ends the process a runner still holds for this offline agent
     *  (issue #1880); App passes it to a connected operator only and reports
     *  the outcome. */
    onTerminateHeld?: ((agentId: string) => Promise<void>) | undefined;
    onOpenSessionLifecycle?: ((agentId: string) => void) | undefined;
    /** Opens the persona pack detail modal (issue #232) for this agent's
     *  persona; pass undefined to disable the portrait's click affordance
     *  (e.g. no resolved persona id). */
    onOpenPersonaDetail?: ((personaId: string) => void) | undefined;
    /** Hands over, once, what this agent's composer held before a 401. */
    takeKept?: (agentId: string) => KeptComposer | null;
    /** Requests a sandbox / network_access change for this agent's next
     *  execution (issue #305). Undefined hides the picker entirely — a
     *  viewer session never gets this prop (App.svelte gates it on
     *  `isOperator`, mirroring onRename). The switchers above ride the
     *  implicit `connection` gate instead, which works only because their
     *  ext.* inputs are stripped for viewers; this control is gated
     *  explicitly so it does not depend on that stripping staying in
     *  place. */
    onSetPermission?:
      | ((
          agentId: string,
          patch: SetPermissionPatch,
        ) => Promise<SetPermissionAck | null>)
      | undefined;
  } = $props();

  // Expand the detail from the tile that opened it (#36): scale up from the
  // tile's viewport centre. Timeline rows have no originating tile geometry;
  // App.svelte deliberately passes origin=null for that route, so it must
  // enter at its final layout instead of briefly applying a scale transform.
  // That keeps a pending timeline jump out of the transition coordinate space.
  // Honours prefers-reduced-motion by skipping motion as well.
  function expandFrom(
    node: HTMLElement,
    params: { origin: { x: number; y: number } | null },
  ) {
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!params.origin || reduce) return { duration: 0 };
    const rect = node.getBoundingClientRect();
    node.style.transformOrigin = `${params.origin.x - rect.left}px ${
      params.origin.y - rect.top
    }px`;
    return {
      duration: 240,
      css: (t: number) => `opacity: ${t}; transform: scale(${0.6 + 0.4 * t});`,
    };
  }

  // Displayed state lags the live state for min readability + crossfade (#43).
  const display = new StatusQueue(untrack(() => envelope.state));
  // The detail is reused (not re-keyed) when the operator switches agents, so
  // the display queue would otherwise crossfade the previous agent's state onto
  // the next one. On an agent switch, snap straight to the new agent's state
  // (reset) instead of pushing it through the lag queue; only feed same-agent
  // updates through push().
  let displayAgent = untrack(() => envelope.agent_id);
  $effect(() => {
    const state = envelope.state;
    const agentId = envelope.agent_id;
    if (displayAgent !== agentId) {
      displayAgent = agentId;
      display.reset(state);
    } else {
      display.push(state);
    }
  });
  $effect(() => () => display.dispose());

  const expression = $derived(expressionFor(display.shown));
  const disconnectText = $derived.by(() => {
    const value = disconnectFrom(envelope);
    return envelope.state === "disconnected" && value !== null
      ? disconnectLabel(value)
      : null;
  });
  const name = $derived(envelope.display_name ?? envelope.agent_id);
  // issue #232: the persona image's click opens the persona pack detail
  // modal (manifest.json + personality.md for this envelope's persona).
  const personaId = $derived(envelope.persona?.id);
  const fatigued = $derived(isFatigued(envelope));
  const spriteUrl = $derived(
    spriteUrlFor(
      manifest,
      envelope.persona?.sprite_set,
      spriteStateFor(display.shown, fatigued),
    ),
  );
  // Read from state_change.ext.pending_permission, the ADR-0022
  // authoritative source. Survives any other state_change arriving while
  // waiting_permission (issue #59 root cause was deriving this from the
  // permission_request envelope alone, which got overwritten).
  const permission = $derived(pendingPermissionFrom(envelope));
  // AskUserQuestion (ADR-0027): structured dialog from ext.pending_question,
  // the authoritative source (same pattern as pending_permission).
  const question = $derived(pendingQuestionFrom(envelope));
  // While a permission or question dialog is open, pin the status display so a
  // follow-up `tool_running` etc. can't overwrite the lamp/label (#82).
  $effect(() => {
    if (permission) display.hold("waiting_permission");
    else if (question) display.hold("waiting_question");
    else display.unhold();
  });

  // Per-question working state, reset when a new question (request_id) arrives.
  let qId = $state<string | null>(null);
  let qPicks = $state<string[][]>([]); // chosen option labels, per question
  let qOther = $state<string[]>([]); // free-text "Other", per question
  $effect(() => {
    const q = question;
    if (!q) return;
    if (untrack(() => qId) !== q.request_id) {
      qId = q.request_id;
      qPicks = q.questions.map(() => []);
      qOther = q.questions.map(() => "");
    }
  });

  // The answer for one question, keyed by question text at submit time. Free
  // text ("Other") overrides the radio choice for single-select; multiSelect
  // joins the chosen labels (plus any free text) with ", " (ADR-0027).
  function questionAnswer(i: number): string {
    const other = qOther[i]?.trim() ?? "";
    const picks = qPicks[i] ?? [];
    if (question?.questions[i]?.multiSelect) {
      return [...picks, ...(other ? [other] : [])].join(", ");
    }
    return other || picks[0] || "";
  }

  const questionReady = $derived(
    !!question && question.questions.every((_q, i) => questionAnswer(i) !== ""),
  );

  function pickSingle(i: number, label: string): void {
    qPicks[i] = [label];
    qOther[i] = ""; // radio and free text are mutually exclusive
  }
  function toggleMulti(i: number, label: string, checked: boolean): void {
    const set = new Set(qPicks[i] ?? []);
    if (checked) set.add(label);
    else set.delete(label);
    qPicks[i] = [...set];
  }

  function answerQuestion(): void {
    if (!connection || !question || !questionReady) return;
    const rid = question.request_id;
    const answers: Record<string, string> = {};
    question.questions.forEach((q, i) => {
      answers[q.question] = questionAnswer(i);
    });
    void run(() =>
      connection.sendQuestionResponse(envelope.agent_id, rid, answers),
    );
  }
  function cancelQuestion(): void {
    if (!connection || !question) return;
    void run(() =>
      connection.sendQuestionResponse(
        envelope.agent_id,
        question.request_id,
        {},
        true,
      ),
    );
  }

  // Cumulative session cost (USD) carried in ext.cost (#8), or null when the
  // wrapper did not attach it.
  function costUsd(env: Envelope): number | null {
    const cost = env.ext?.cost;
    return typeof cost === "number" ? cost : null;
  }

  // --- Claude Code status meta (#16): model / context / rate limits -------
  // All carried in ext.* and rendered defensively, since the SDK's exact
  // scales (0-1 vs 0-100) and timestamp units are not guaranteed.

  /** Normalise a rate-limit utilization (a 0-1 fraction) to an integer
   *  0..100. Values >1 are assumed already-percent and passed through; the
   *  only ambiguous input is exactly 1, read as 100% (a maxed limit — the
   *  safe reading for a rate-limit meter). */
  function pctNorm(value: unknown): number | null {
    if (typeof value !== "number" || !Number.isFinite(value)) return null;
    const pct = value <= 1 ? value * 100 : value;
    return Math.max(0, Math.min(100, Math.round(pct)));
  }

  /** Clamp an already-percentage value (0-100) to an integer 0..100. Used for
   *  context usage, whose SDK `percentage` is a 0-100 scale — a value of 1
   *  means 1%, not 100%, so it must NOT go through pctNorm's fraction path. */
  function pctClamp(value: unknown): number | null {
    if (typeof value !== "number" || !Number.isFinite(value)) return null;
    return Math.max(0, Math.min(100, Math.round(value)));
  }

  /** A non-negative percentage that may exceed 100. The soft work-budget
   * denominator is intentionally below the raw context window, so clamping
   * its use rate would hide the very threshold this display must expose
   * (issue #254). */
  function pctUnbounded(value: unknown): number | null {
    return typeof value === "number" && Number.isFinite(value) && value >= 0
      ? Math.round(value)
      : null;
  }

  /** A finite, non-negative number, or null — for raw token counts (#55). */
  function numOrNull(value: unknown): number | null {
    return typeof value === "number" && Number.isFinite(value) && value >= 0
      ? value
      : null;
  }

  /** Render a resume-drift field value for display (phase-15 D8). Fields
   *  carry strings / booleans / enums, and `undefined` means the field
   *  was not set on that side of the compare — render it as a distinct
   *  marker so "empty → workspace-write" reads differently from
   *  "read-only → workspace-write". */
  function fmtDriftValue(v: unknown): string {
    if (v === undefined || v === null) return msg().agentDetail.driftUnset;
    if (typeof v === "boolean") return v ? "true" : "false";
    return String(v);
  }

  /** Compact token count: 1234 -> "1.2k", 1_200_000 -> "1.2M" (#55). */
  function fmtTokens(n: number): string {
    if (n < 1000) return String(n);
    if (n < 1_000_000) return (n / 1000).toFixed(1).replace(/\.0$/, "") + "k";
    return (n / 1_000_000).toFixed(1).replace(/\.0$/, "") + "M";
  }

  /** Format an epoch reset time (seconds or milliseconds) as MM/DD HH:MM. */
  function fmtReset(value: unknown): string | null {
    if (typeof value !== "number" || !Number.isFinite(value)) return null;
    const at = new Date(value < 1e12 ? value * 1000 : value);
    if (Number.isNaN(at.getTime())) return null;
    return at.toLocaleString([], {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  // null: the label is a translated string, read in rateLabel().
  const RATE_LABELS: Record<string, string | null> = {
    five_hour: "5h",
    seven_day: "7day",
    seven_day_opus: "7day Opus",
    seven_day_sonnet: "7day Sonnet",
    overage: null,
  };
  function rateLabel(key: string): string {
    return RATE_LABELS[key] ?? msg().agentDetail.rateOverage;
  }
  // Browser/Node timers clamp a delay above signed int32 to 1ms. Keep a long
  // reset as finite slices instead; every wake re-evaluates the raw deadline.
  const MAX_TIMER_DELAY_MS = 2_147_483_647;

  interface RateRow {
    key: string;
    label: string;
    pct: number | null;
    reset: string | null;
    status: string | undefined;
    resetComplete: boolean;
  }

  function resetAtMs(value: unknown): number | null {
    if (typeof value !== "number" || !Number.isFinite(value)) return null;
    return value < 1e12 ? value * 1000 : value;
  }

  function nextRateReset(raw: unknown, now: number): number | null {
    if (typeof raw !== "object" || raw === null) return null;
    let next: number | null = null;
    for (const value of Object.values(raw as Record<string, unknown>)) {
      if (typeof value !== "object" || value === null) continue;
      const at = resetAtMs((value as Record<string, unknown>).resets_at);
      if (at !== null && at >= now && (next === null || at < next)) next = at;
    }
    return next;
  }

  /** Build display rows from ext.rate_limits, in a stable window order. The
   *  weekly `seven_day` window is always emitted (with a null pct = "awaiting
   *  data" placeholder) so its absence reads as pending, not a missing
   *  feature; other windows appear only once the SDK surfaces them. The
   *  usage-scoped weekly windows (issue 1090) follow `seven_day`. */
  function buildRateRows(raw: unknown, now: number): RateRow[] {
    const limits =
      typeof raw === "object" && raw !== null
        ? (raw as Record<string, Record<string, unknown> | undefined>)
        : {};
    const scoped = new Map(
      scopedWeeklyWindows(limits).map(({ key, label }) => [key, label]),
    );
    const fixed = Object.keys(RATE_LABELS);
    const afterWeekly = fixed.indexOf("seven_day") + 1;
    const keys = [
      ...fixed.slice(0, afterWeekly),
      ...scoped.keys(),
      ...fixed.slice(afterWeekly),
    ];
    const rows: RateRow[] = [];
    for (const key of keys) {
      const win = limits[key];
      if (typeof win !== "object" || win === null) {
        if (key === "seven_day") {
          rows.push({
            key,
            label: rateLabel(key),
            pct: null,
            reset: null,
            status: undefined,
            resetComplete: false,
          });
        }
        continue;
      }
      const resetsAt = resetAtMs(win.resets_at);
      // rate_limits is a last-turn snapshot. Once its reset has passed, its
      // utilization / status describe the old window and must not be rendered
      // as live usage. Equality deliberately remains live: the contract is
      // strictly "past", which also makes the clock boundary deterministic.
      const resetComplete = resetsAt !== null && resetsAt < now;
      rows.push({
        key,
        label: scoped.get(key) ?? rateLabel(key),
        pct: resetComplete ? 0 : pctNorm(win.utilization),
        reset: resetComplete ? null : fmtReset(win.resets_at),
        status: resetComplete
          ? "allowed"
          : typeof win.status === "string"
            ? win.status
            : undefined,
        resetComplete,
      });
    }
    return rows;
  }

  /** #154 supplements utilization from /usage, so pct is now populated even
   *  for status="allowed" — pct and reset must render together, not as an
   *  either/or fallback, or the reset time a heavy user needs disappears
   *  whenever pct is available. */
  function rateValueLabel(row: RateRow): string {
    if (row.resetComplete) return msg().agentDetail.rateResetDone;
    const parts: string[] = [];
    if (row.pct !== null) parts.push(`${row.pct}%`);
    if (row.reset !== null) parts.push(msg().agentDetail.rateReset({ at: row.reset }));
    return parts.length > 0 ? parts.join(" ・ ") : "?";
  }

  const ccModel = $derived(
    typeof envelope.ext?.model === "string" ? envelope.ext.model : null,
  );
  const ccCwd = $derived(
    operator && typeof envelope.ext?.cwd === "string" ? envelope.ext.cwd : null,
  );
  const shownRestoreCwd = $derived(operator ? restoreCwd : null);
  // Claude Code permission mode + fast mode (#57). Show the raw enum values
  // (default / plan / bypassPermissions / etc.; off / cooldown / on) — the
  // panel is operator-only (ext is stripped for viewers), so a terse label
  // matches the cwd line above.
  const ccPermissionMode = $derived(
    typeof envelope.ext?.permission_mode === "string"
      ? envelope.ext.permission_mode
      : null,
  );
  const ccFastMode = $derived(
    typeof envelope.ext?.fast_mode === "string"
      ? envelope.ext.fast_mode
      : null,
  );
  // Engine + two-axis permission posture (ADR-0032 F4a / ADR-0033 F1). The
  // badge renders engine-neutrally from ext.permission; the six-value
  // permission_mode SWITCHER stays Claude-only. Codex and Antigravity use the
  // engine-neutral set_permission controls below instead — Codex with
  // approval host-fixed to never (ADR-0033 F3), Antigravity with sandbox /
  // network / approval mutable under a launch ceiling (ADR-0057 F4c B0).
  const agentEngine = $derived(engineFrom(envelope));
  // Already-running wrappers can still report the legacy Claude engine name.
  const external = $derived(agentEngine !== null && !bundledEngine(agentEngine) && agentEngine !== "claude");
  const originHostId = $derived(hostIdFromAgentId(envelope.agent_id));
  const ops = $derived(agentEngine ? externalCatalog(
    hosts.find(h => h.host_id === originHostId), agentEngine,
  )?.operations : undefined);
  const canResume = $derived(!external || (ops?.spawn === true && ops.resume === true));
  const permAxes = $derived(permissionFrom(envelope));
  const isCodexAgent = $derived(agentEngine === "codex");
  // ADR-0034 F1/F3: session-level capability advertise. Consumers here are
  // fail-closed — a null / absent capability envelope disables the feature
  // rather than defaulting to "permitted". Both adapters currently advertise
  // unconditional true; the judge for user_input_dialog is future-proofing
  // for D5 (Free plan / user_input_modes) without another UI rewrite.
  const sessionCaps = $derived(sessionCapabilitiesFrom(envelope));
  const contextUsageSupport = $derived(contextUsageSupportFrom(envelope));
  const permControl = $derived(permissionControlFrom(envelope));
  // issue #612: ext.permission_gate, published by an engine whose dispatch is
  // blocked by a permission gate (grok, issue #591). Absent for other engines.
  const permissionSource = $derived(
    permissionRecoverySource(envelope, permissionRecovery),
  );
  const permissionGate = $derived(permissionGateFrom(permissionSource));
  const permissionSwitchSupported = $derived(
    !external && sessionCaps?.supports_permission_switch === true,
  );
  // The limits behind the recovery docks and the permission choices only.
  const permissionCaps = $derived(sessionCapabilitiesFrom(permissionSource));
  const permissionChoiceSupported = $derived(
    !external && permissionCaps?.supports_permission_switch === true,
  );
  // Whether the wrapper reports a runtime-switchable Claude-style
  // permission_mode axis (enforcement stamped "mode", ADR-0033 F4 追補)
  // rather than a sandbox×approval combo (enforcement "os" / "advisory",
  // ADR-0033 F3, ADR-0057 F4c). Value-driven, NOT an engine-name allowlist
  // (round 2 MF-R2-6: ext.engine is declared display-only, ADR-0034 F3).
  //
  // issue #305: absent permission data no longer defaults to true. That
  // fail-open default showed the six-mode picker on a Codex agent whose
  // sandbox was not yet observed, where set_permission_mode is rejected —
  // a control that cannot do anything. The capability decides instead;
  // only an ABSENT capability (rolling upgrade) may fall back to
  // affirmative legacy metadata, and a contrary enforcement mechanism
  // hides the picker in every case, including the control constraints
  // that outlive an unobserved sandbox.
  const permissionModeSwitchable = $derived.by(() => {
    if (external) return false;
    if (permAxes?.enforcement !== undefined && permAxes.enforcement !== "mode")
      return false;
    if (permControl !== null && permControl.constraints.enforcement !== "mode")
      return false;
    const capability = sessionCaps?.supports_permission_mode_switch;
    if (capability !== undefined) return capability;
    return (
      permAxes?.enforcement === "mode" ||
      (ccPermissionMode !== null &&
        isPermissionMode(ccPermissionMode))
    );
  });
  // The Codex / Antigravity sandbox's network axis (ADR-0033 F3, ADR-0057
  // F4c, issue #114). This used to be written as the negation of
  // permissionModeSwitchable; issue #305 made that one capability-driven,
  // so the original "does this session have a sandbox axis" condition is
  // spelled out here instead — an older wrapper that stamps no
  // enforcement still counts as having the axis, as before.
  const sandboxAxisPresent = $derived(
    permAxes !== null && permAxes.enforcement !== "mode",
  );
  const effectiveNetworkAccess = $derived.by(() => {
    if (!sandboxAxisPresent && !permissionSwitchSupported) return null;
    const raw = envelope.ext?.effective;
    if (typeof raw !== "object" || raw === null) return null;
    const value = (raw as Record<string, unknown>).network_access;
    return typeof value === "boolean" ? value : null;
  });
  // A missing value is handled two ways. On a switch-capable session the
  // contract keeps the row and marks the value unknown. On a launch-fixed
  // session the older fail-closed behaviour stands: an absent or
  // non-boolean value hides the row entirely (issue #114's pin).
  const networkRowVisible = $derived(
    effectiveNetworkAccess !== null || permissionSwitchSupported,
  );
  // ADR-0014 F1 addendum (phase-15 D8): the resume-launch drift entries the
  // wrapper stamped when this launch's effective values differ from the
  // resumed session's snapshot. null on a fresh spawn (nothing to compare),
  // empty array on a clean resume, non-empty when at least one field drifted.
  const resumeDrift = $derived(resumeDriftFrom(envelope));
  // ADR-0032 F4bc addendum (phase-15 D1): "account default" labelling is
  // driven by ext.model_source === "default", NOT by engine name. Any engine
  // whose wrapper reports the SDK's own default hits this branch — including
  // Claude when no explicit pick was made — so the label survives future
  // engines the dashboard hasn't been taught about.
  const modelSource = $derived(modelSourceFrom(envelope));
  const isAccountDefault = $derived(modelSource === "default");
  // issue #363: the engine switched the running model on its own (Claude
  // safeguard fallback). Display-only — the wrapper keeps the operator's
  // pick in ext.effective, so a relaunch comes back on it.
  const isFallbackModel = $derived(modelSource === "fallback");
  const ccContext = $derived(
    envelope.ext?.context as Record<string, unknown> | undefined,
  );
  const ctxPct = $derived(pctClamp(ccContext?.used_percentage));
  // Real token counts behind the ctx meter (#55): the percentage alone hides
  // how much room is left. Both come from the same SDK usage object.
  const ctxUsed = $derived(numOrNull(ccContext?.used_tokens));
  const ctxMax = $derived(numOrNull(ccContext?.max_tokens));
  // A new wrapper stamps the soft budget separately so the old 3-field
  // ext.context shape remains untouched. Do not derive a default here: an
  // older wrapper's configured denominator is unknown to the dashboard.
  const ccContextBudget = $derived(
    envelope.ext?.context_budget as Record<string, unknown> | undefined,
  );
  const ctxBudgetTokens = $derived(
    (() => {
      const value = numOrNull(ccContextBudget?.work_budget_tokens);
      return value !== null && value > 0 ? value : null;
    })(),
  );
  const ctxBudgetPct = $derived(
    pctUnbounded(ccContextBudget?.work_budget_percentage),
  );
  // Capability gating for the ctx row (ADR-0040 phase-21). Tri-state, in
  // strict fail-closed order — a null/malformed caps envelope, or a wrapper
  // that predates supports_context_usage, MUST NOT render "未対応" (that
  // would misinform operators during rolling upgrade). engine 名分岐禁止 —
  // capability だけを見る (ADR-0034 F3):
  //   undefined  → capability を知らない旧 wrapper: ctx 行を非表示
  //   false      → adapter が非対応を宣言: 「未対応」表示
  //   true       → adapter は stamp する意思がある: value 到着で meter、
  //                未到着なら「取得中」placeholder

  let rateClock = $state(Date.now());
  $effect(() => {
    const rawRateLimits = envelope.ext?.rate_limits;
    // Depend on the timer tick so a crossed deadline re-arms this effect for
    // the next window. Date.now() is sampled anew for every envelope too, so
    // a new snapshot received after a long idle never uses an old clock.
    rateClock;
    const now = Date.now();
    const next = nextRateReset(rawRateLimits, now);
    if (next === null) return;
    // The contract is strictly "past", so wake one millisecond after an exact
    // reset boundary. Updating rateClock re-arms this effect for the next
    // window without needing a perpetual ticker.
    const timer = window.setTimeout(() => {
      rateClock = Date.now();
    }, Math.min(Math.max(0, next - now) + 1, MAX_TIMER_DELAY_MS));
    return () => window.clearTimeout(timer);
  });
  const ccRateRows = $derived.by(() => {
    rateClock;
    return buildRateRows(envelope.ext?.rate_limits, Date.now());
  });
  // Selectable models + per-model effort levels for the switch dialogs (#54).
  // Operator-only: ext is stripped for viewers (#46), so these stay empty and
  // the switch controls never render for non-operators.
  const models = $derived(modelsFrom(envelope, external));
  /** Resolves a status key against the catalog. A value-exact hit always
   *  wins alone; canonical fallback returns every non-empty resolved_model
   *  match so callers can fail closed over their shared effort domain. */
  function findCatalogEntries(key: string | null | undefined) {
    if (key === null || key === undefined) return [];
    const exact = models.find((m) => m.value === key);
    if (exact !== undefined) return [exact];
    return models.filter(
      (m) =>
        typeof m.resolved_model === "string" &&
        m.resolved_model.length > 0 &&
        m.resolved_model === key,
    );
  }
  /** A one-row exact match keeps that row's order. Canonical multi-match
   *  exposes only the intersection, and a missing effort_levels fails closed. */
  function effortLevelsForCatalogEntries(
    entries: readonly { effort_levels?: string[] }[],
  ): string[] {
    const first = entries[0];
    if (first === undefined || first.effort_levels === undefined) return [];
    if (entries.length === 1) return [...first.effort_levels];
    if (entries.some((entry) => entry.effort_levels === undefined)) return [];
    return first.effort_levels.filter((level) =>
      entries.slice(1).every((entry) => entry.effort_levels?.includes(level)),
    );
  }
  function effortCatalogEntries() {
    const key = pendingModel?.value ?? ccModel;
    if (agentEngine === "claude-code") {
      // F5's placeholder levels do not identify the account's active model.
      if (models.length === 1 && models[0]?.value === "default") return [];
      return findCatalogEntries(key ?? "default");
    }
    if (key !== null && key !== undefined) {
      const active = findCatalogEntries(key);
      if (active.length > 0) return active;
    }
    if (external) return key == null ? models : [];
    const realDefault = models.find((model) => model.value === "default");
    if (realDefault !== undefined) return [realDefault];
    return key === null || key === undefined ? models : [];
  }
  const effortCatalogUnavailable = $derived(
    agentEngine === "claude-code" && effortCatalogEntries().length === 0,
  );
  const EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
  const effortLevels = $derived.by(() => {
    const levels = new Set(
      effortLevelsForCatalogEntries(effortCatalogEntries()),
    );
    if (external) return [...levels];
    return EFFORT_ORDER.filter((level) => levels.has(level));
  });

  // The always-present seven_day placeholder (pct null) must not, by itself,
  // open the panel for a non-Claude-Code agent — require real meta or a rate
  // window that actually has data. Also open it when switch choices exist, so
  // the model / effort switch rows render even if ext.models lands before
  // ext.model (the list is a separate one-shot fetch, host #statusExt).
  const hasCcStatus = $derived(
    ccModel !== null ||
      ccCwd !== null ||
      shownRestoreCwd !== null ||
      ccPermissionMode !== null ||
      ccFastMode !== null ||
      ctxPct !== null ||
      effectiveNetworkAccess !== null ||
      ccRateRows.some((r) => r.pct !== null) ||
      models.length > 0 ||
      wrapperBuildInfo !== null ||
      // Operator can always pick a permission mode (#58), even before init
      // lands ext.permission_mode — keep the panel open so the dropdown is
      // reachable without waiting for the first turn.
      connection !== null,
  );
  // Nothing pinned to draw: no slot at all, so no empty bordered box.
  const pinnedVisible = $derived(hasCcStatus || statusLine.kind !== "none");

  // Detail tabs (issue 1075). With a connection each panel always has an
  // item (engine: model, resume and terminate / restore; kaoiro: clear
  // history), so the bar is shown exactly then. Which tab is shown is one
  // global setting, changed only from the bar.
  const DETAIL_TABS: readonly DetailTab[] = ["engine", "kaoiro"];
  const detailTabsShown = $derived(connection !== null);
  const shownDetailTab = $derived(settings.detailTab);

  function selectDetailTab(tab: DetailTab): void {
    updateSettings({ detailTab: tab });
  }

  function onDetailTabKeydown(event: KeyboardEvent): void {
    const index = DETAIL_TABS.indexOf(shownDetailTab);
    let next: number;
    if (event.key === "ArrowRight") next = (index + 1) % DETAIL_TABS.length;
    else if (event.key === "ArrowLeft")
      next = (index - 1 + DETAIL_TABS.length) % DETAIL_TABS.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = DETAIL_TABS.length - 1;
    else return;
    event.preventDefault();
    const tab = DETAIL_TABS[next];
    selectDetailTab(tab);
    document.getElementById(`agent-detail-tab-${tab}`)?.focus();
  }

  const transcriptTimeFormatter = new Intl.DateTimeFormat([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });

  // Wall-clock time of a log line from its envelope ts (#38). Invalid or
  // missing timestamps render as empty rather than "Invalid Date".
  function formatTime(ts: string): string {
    const at = new Date(ts);
    if (Number.isNaN(at.getTime())) return "";
    return transcriptTimeFormatter.format(at);
  }

  // Local-day key for grouping consecutive log lines under a date divider
  // (#38). Null for an invalid/missing ts so it never forces a spurious
  // divider.
  function dayKey(ts: string): string | null {
    const at = new Date(ts);
    if (Number.isNaN(at.getTime())) return null;
    return `${at.getFullYear()}-${at.getMonth()}-${at.getDate()}`;
  }

  // Date label for a day divider, e.g. "2026/06/23(月)" in ja locale (#38).
  function formatDate(ts: string): string {
    const at = new Date(ts);
    if (Number.isNaN(at.getTime())) return "";
    return at.toLocaleDateString([], {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "short",
    });
  }

  // issue #228: whether a log entry is hidden by the "非メッセージエントリ
  // 非表示" setting. Only tool_use/tool_result are ever hidden — system,
  // turn boundaries (`res`), session boundaries, and assistant/user text
  // pass through regardless (this component's rendering below never
  // consults the setting for those kinds; this is the single place that
  // decides visibility for the ones that DO consult it).
  function shouldHideLogEntry(env: Envelope, hide: boolean): boolean {
    if (!hide) return false;
    const kind = logOf(env)?.kind;
    return kind === "tool_use" || kind === "tool_result";
  }

  type DisplayableLog = { env: Envelope; absoluteIndex: number };
  const displayableLogCache = new WeakMap<Envelope, DisplayableLog>();

  function displayableLog(env: Envelope, absoluteIndex: number): DisplayableLog {
    const cached = displayableLogCache.get(env);
    if (cached?.absoluteIndex === absoluteIndex) return cached;
    const row = { env, absoluteIndex };
    displayableLogCache.set(env, row);
    return row;
  }

  // issue #228 round-1 must-fix (ふじ M1): hiding must happen BEFORE the
  // window slice below, not by leaving a hidden row's outer
  // `.transcript-entry` in the DOM and skipping only its inner content —
  // that left (1) an empty flex-gap box per hidden row, (2) a tool-only
  // day's date divider still rendered, and, critically, (3) a hidden row
  // still consuming one of the LOG_WINDOW_SIZE slots the window below
  // hands out: with the setting on, 201 consecutive tool entries could
  // evict every readable assistant/user row from the render window even
  // though none of them changed. Filtering the raw `logs[]` down to
  // displayable rows first, then windowing THAT, keeps the window's
  // capacity meaningful in message terms. Each entry keeps its original
  // `logs[]` index (`absoluteIndex`) alongside it — `findRetryContext`
  // and `ensureIndexVisible`'s callers (`scrollToTimelineEntry`/
  // `jumpToTool`) key off positions in the ORIGINAL `logs[]`, not the
  // filtered view, so that index must survive filtering intact.
  const displayableLogs = $derived(
    logs
      .map((env, absoluteIndex) => displayableLog(env, absoluteIndex))
      .filter(
        ({ env }) => !shouldHideLogEntry(env, settings.hideNonMessageLogEntries),
      ),
  );

  // Date-divider label per DISPLAYABLE-log index (#38, issue #228): a line
  // gets a label when its calendar day differs from the previous VISIBLE
  // line (and for the first visible line) — keyed against
  // `displayableLogs`, not raw `logs[]`, so a tool-only day hidden by the
  // setting above does not leave an orphaned divider with nothing under it.
  const dayDividers = $derived.by(() => {
    const labels = new Map<number, string>();
    let prev: string | null = null;
    displayableLogs.forEach(({ env }, i) => {
      const dk = dayKey(env.ts);
      if (dk !== null && dk !== prev) labels.set(i, formatDate(env.ts));
      prev = dk;
    });
    return labels;
  });

  // #174: render only the most recent LOG_WINDOW_SIZE entries by default.
  // `logs` (full history, App.svelte's memory) is unchanged; only the DOM
  // render is windowed here. Unbounded per-entry DOM (markdown HTML +
  // mermaid SVG) made the composer's in-flow layout (e.g. the slash-menu
  // insertion) scale with total history length, degrading input latency.
  // 200 is a round number comfortably above a screenful while keeping DOM
  // growth bounded.
  //
  // ふじ round-1 must-fix M1: the window MUST be a stable absolute start
  // index, not a "keep last N" count — a count re-derives its start from
  // `logs.length` on every render, so an expanded/jumped-to state silently
  // un-expands the moment a new envelope appends.
  //
  // ふじ round-2 must-fix M1: a frozen window needs to know WHY it froze.
  // A reading-freeze (operator scrolled away mid-read, or jumped to a
  // target) is incidental — once they return to the bottom it should
  // resume tracking the tail, or a long-lived session mid-read once slowly
  // regrows to the full unbounded render the fix was meant to remove. An
  // explicit "show all" click is a deliberate request and must NOT
  // silently collapse back. `frozenWindow`: null = track the tail
  // dynamically (last LOG_WINDOW_SIZE); non-null = a fixed absolute start
  // appends cannot move, tagged with which of the two reasons froze it.
  // `anchorLength` (ふじ round-3 S1) is the most recently CONFIRMED
  // `logs.length` for a reading-freeze — a reading-freeze is stale not only
  // once its `start` falls out of bounds but on any shrink relative to this
  // anchor (history clear/reset can reorganize a transcript without
  // necessarily pushing `start` past the new length). While this agent is
  // actively being viewed, the scroll $effect refreshes `anchorLength` on
  // every legitimate append (ふじ round-4 S1), so a live "freeze at 1000 ->
  // append to 1050 -> shrink to 1020" sequence is still caught even though
  // 1020 is above the ORIGINAL freeze point. Known gap: a background agent
  // whose logs shrink-then-regrow (or get replaced at the same length)
  // while it is NOT the active view cannot be detected this way — only a
  // stable entry-key check at the frozen boundary would catch that, which
  // is a larger change than a length count; see the shrink-invalidation
  // check in the scroll $effect for both paths.
  const LOG_WINDOW_SIZE = 200;
  let frozenWindow = $state<
    | {
        // issue #228 R2 must-fix (ふじ round-2): a RAW `logs[]` absolute
        // index, NOT a position in `displayableLogs`. It was a
        // displayableLogs position through round 1, but that population
        // can change SIZE when the hide setting toggles while frozen —
        // ふじ's probe: freeze at displayableLogs position 800 (800
        // tool_use entries hidden ahead of 200 assistant ones), then
        // toggle hide on; displayableLogs shrinks to the 200 assistant
        // entries alone, and the stale "800" — now read as a position in
        // the NEW 200-entry population — clamped past its end and wiped
        // the entire render. A raw `logs[]` index is stable across a
        // toggle (the toggle does not change `logs` itself), so
        // `effectiveWindowStart` below re-maps it into whatever
        // `displayableLogs` currently is on every read instead of reusing
        // a stale position. `anchorLength` stays a raw `logs.length` for
        // the same reason it always has (shrink/history-reset detection
        // tracks the real transcript, independent of the hide setting).
        start: number;
        mode: "reading-frozen" | "explicit-expanded";
        anchorLength: number;
      }
    | null
  >(null);
  // Re-derived on every read (issue #228 R2): maps a raw `logs[]` boundary
  // to its position in the CURRENT `displayableLogs`, rather than trusting
  // a position captured under a possibly-different (pre-toggle)
  // population. Falls forward to the nearest LATER displayable entry when
  // the exact boundary index itself is hidden by the current setting
  // (never collapses to "show nothing" — the failure mode this fixes).
  //
  // issue #228 R3 must-fix: no displayable entry AT OR PAST the boundary
  // (findIndex returns -1) used to fall back to `displayableLogs.length` —
  // a position past every entry, so the slice below is always empty. This
  // is reachable with no hide toggle at all (a same-agent history
  // reorganize can leave a preserved `frozenWindow.start` pointing past
  // every entry now displayable, since the shrink guard only fires when
  // `logs.length` goes down) as well as via a toggle whose boundary run is
  // followed by nothing displayable. Falling back to the same tail window
  // used when nothing is frozen keeps every input class (empty
  // `displayableLogs`, a hidden boundary, or an outright invalid one)
  // safe-side: show the most recent displayable entries instead of
  // nothing.
  function mapAbsoluteBoundaryToDisplayIndex(absoluteBoundary: number): number {
    const index = displayableLogs.findIndex(
      (d) => d.absoluteIndex >= absoluteBoundary,
    );
    return index === -1
      ? Math.max(0, displayableLogs.length - LOG_WINDOW_SIZE)
      : index;
  }
  const effectiveWindowStart = $derived(
    frozenWindow !== null
      ? mapAbsoluteBoundaryToDisplayIndex(frozenWindow.start)
      : Math.max(0, displayableLogs.length - LOG_WINDOW_SIZE),
  );
  const visibleLogs = $derived(displayableLogs.slice(effectiveWindowStart));
  const hiddenLogCount = $derived(effectiveWindowStart);

  // Expand the window to include `absoluteIndex` (a `logs[]` index) if it is
  // currently hidden, else no-op. Shared by the timeline jump (#118) and the
  // tool_use/tool_result partner jump (#40, ふじ round-1 S1) so both use the
  // same "expand -> tick -> query DOM" sequence instead of duplicating it.
  // A jump target is a reading-freeze (see frozenWindow above) — it reverts
  // once the operator scrolls back to the bottom.
  //
  // ふじ round-4 should-fix S2: `effectiveWindowStart` reads `frozenWindow`,
  // so calling this from inside the main scroll $effect (the #118 path)
  // registered `frozenWindow` as one of THAT effect's tracked dependencies
  // whenever a timeline target was pending — an unrelated later write to
  // `frozenWindow` (e.g. handleLogScroll) could then re-trigger the whole
  // effect and double-run its renderMermaidIn/scroll continuation before
  // `handledTimelineScrollTarget` had a chance to settle. untrack here for
  // the same reason the effect's own shrink-guard read is untracked.
  //
  // issue #227: expanding this window PREPENDS rows above the operator's
  // current scroll position (they were previously pinned to the tail, per
  // the doc comment above). The browser's default CSS scroll anchoring
  // then relocates `scrollTop` to the bottom of the now much taller
  // content so the previously-visible rows stay put — which fires a
  // `scroll` event reporting "still at the bottom" BEFORE the caller's own
  // smooth-scroll to the jump target has moved anywhere. handleLogScroll
  // reads that as "the operator scrolled back to the bottom" and collapses
  // this very freeze it is trying to set up. `suppressBottomRevert` masks
  // that ONE spurious reading until a GENUINE post-anchoring departure
  // from the bottom is observed (handleLogScroll), with a bounded failsafe
  // in case no such departure is ever observed (e.g. the target sits just
  // outside the default window, so the scroll barely moves).
  //
  // ふじ review round 1 must-fix 1+2: two callers share `ensureIndexVisible`
  // (this jump, #118, and the tool_use/tool_result partner jump, #40), and
  // a jump can be re-armed (a second click) or superseded (an agent
  // switch) before the first one settles. A single boolean + a single
  // unconditional `setTimeout` cannot express "this particular arming
  // still owns the suppression" — an older arm's failsafe firing after a
  // newer arm started would clear the NEW arm's protection, and starting
  // the countdown at expansion time races the caller's own unbounded
  // pre-scroll async work (`tick()` + `renderMermaidIn`, which has no
  // upper bound), so the failsafe could fire before the scroll is even
  // issued. The fix: a generation token per arming, an explicit cancel of
  // any previous failsafe on re-arm, and the failsafe itself does not
  // start counting until the CALLER has finished that async work and is
  // about to (or just did) issue its own scroll — see `armSuppressFailsafe`
  // call sites in `scrollToTimelineEntry` and `jumpToTool`, not here.
  let suppressBottomRevert = false;
  let suppressGeneration = 0;
  let suppressFailsafeTimer: ReturnType<typeof setTimeout> | null = null;

  function cancelSuppressFailsafe(): void {
    if (suppressFailsafeTimer !== null) {
      clearTimeout(suppressFailsafeTimer);
      suppressFailsafeTimer = null;
    }
  }

  /** Arms suppression for a new jump attempt. Returns the generation token
   *  the caller must thread through to `armSuppressFailsafe` so a LATER,
   *  unrelated arm cannot be cleared by THIS one's failsafe (must-fix 1).
   *  Cancels any previously scheduled failsafe — it belonged to a now-
   *  superseded arm. */
  function armSuppressBottomRevert(): number {
    cancelSuppressFailsafe();
    suppressGeneration += 1;
    suppressBottomRevert = true;
    return suppressGeneration;
  }

  /** Starts the failsafe countdown for `generation`. Call this ONLY after
   *  the jump's own pre-scroll async work has resolved and the scroll is
   *  about to (or just did) fire — never at arm time (must-fix 2). A
   *  stale/superseded generation is a no-op — including the CALL itself,
   *  not just its eventual setTimeout callback (ふじ review round 2
   *  must-fix): two overlapping jumps' async continuations (unbounded
   *  renderMermaidIn waits, so completion order is not dispatch order)
   *  can each reach this function; without checking staleness up front, an
   *  OLDER jump finishing AFTER a NEWER one would cancel the newer jump's
   *  already-armed, CURRENT timer and replace it with one keyed to a
   *  generation that can never match again — leaving nothing to ever fire
   *  the failsafe for the surviving (current) arm. */
  function armSuppressFailsafe(generation: number): void {
    if (generation !== suppressGeneration) return;
    cancelSuppressFailsafe();
    suppressFailsafeTimer = setTimeout(() => {
      suppressFailsafeTimer = null;
      if (generation === suppressGeneration) {
        suppressBottomRevert = false;
      }
    }, 1000);
  }

  /** Clears suppression for a genuine reason (a real post-jump departure
   *  from the bottom, or an agent switch making the outgoing agent's
   *  arming irrelevant) rather than a timer. Bumps the generation too, so
   *  an already-scheduled failsafe for the current arm becomes moot even
   *  if it raced `cancelSuppressFailsafe`. */
  function clearSuppressBottomRevert(): void {
    cancelSuppressFailsafe();
    suppressGeneration += 1;
    suppressBottomRevert = false;
  }

  // Belt-and-braces: an unmount should not leave a failsafe timer pending
  // (ふじ review: "component destroy の cleanup も同じ helper へ").
  // Harmless either way (the timer only touches plain closure state, not
  // the DOM), but matches the disposal pattern this file already uses
  // elsewhere (e.g. `display.dispose()` above).
  $effect(() => () => cancelSuppressFailsafe());

  // `absoluteIndex` is a raw `logs[]` index (both callers — the timeline
  // jump and the tool_use/tool_result partner jump — find it via
  // `logs.findIndex`). issue #228: the window now counts displayable rows,
  // so whether it is CURRENTLY hidden is checked via its position in
  // `displayableLogs` — a target the hide setting has filtered out (e.g. a
  // jump computed just before the operator flipped the toggle) has no such
  // position, so this no-ops rather than mis-expanding the window to an
  // unrelated row. issue #228 R2: `frozenWindow.start` itself stores the
  // raw `absoluteIndex`, not the displayIndex — see its own doc comment
  // for why a displayIndex position does not survive a later hide toggle.
  function ensureIndexVisible(absoluteIndex: number): number | null {
    const start = untrack(() => effectiveWindowStart);
    const displayIndex = untrack(() =>
      displayableLogs.findIndex((d) => d.absoluteIndex === absoluteIndex),
    );
    if (displayIndex === -1) return null;
    if (displayIndex >= 0 && displayIndex < start) {
      frozenWindow = {
        start: absoluteIndex,
        mode: "reading-frozen",
        anchorLength: logs.length,
      };
      return armSuppressBottomRevert();
    }
    return null;
  }

  // Reveal the remaining (earlier) history at once (fixed start=0, stable
  // under further appends — M1). Captures scroll height before the DOM
  // grows, then restores the visual offset after the update so the prepend
  // does not jump the viewport (#174); the anchor intent keeps that row in
  // place while the bodies format and render their own diagrams. Kept
  // independent of the pin/restore $effect below (different trigger, no
  // shared state write).
  //
  // ふじ round-2 must-fix M3: capture the agent this click was for and
  // re-check it after every await. AgentDetail is a single reused instance
  // (props change, it does not remount) — if the operator switches agents
  // mid-flight, `logEl`/`envelope.agent_id` now belong to a DIFFERENT
  // agent, and applying this scroll delta / writing scrollMemory under the
  // CURRENT agent_id would corrupt that other agent's state.
  async function showEarlierLogs(): Promise<void> {
    const el = logEl;
    const agentId = envelope.agent_id;
    if (!el) return;
    const anchor = readingAnchor();
    const generation = ++scrollEffectGeneration;
    holdLayout(anchor ? { kind: "anchor", anchor } : null);
    const prevScrollHeight = el.scrollHeight;
    const prevScrollTop = el.scrollTop;
    frozenWindow = { start: 0, mode: "explicit-expanded", anchorLength: logs.length };
    await afterLogUpdate();
    if (logEl !== el || envelope.agent_id !== agentId ||
      generation !== scrollEffectGeneration) return;
    el.scrollTop = prevScrollTop + (el.scrollHeight - prevScrollHeight);
    layoutReadyGeneration = generation;
    correctLayout();
    // ふじ round-1 must-fix M2: unlike a scroll-driven freeze (handled inside
    // handleLogScroll), this expansion has no scroll event of its own to
    // persist it — without this, switching agents right after clicking
    // "show all" (before any manual scroll) would restore `frozenWindow:
    // null` and silently re-collapse to the tail.
    scrollMemory.set(agentId, {
      top: el.scrollTop,
      anchor,
      stick: stickToBottom,
      frozenWindow,
    });
  }

  // Blind-spot: other agents needing attention while this detail hides the
  // grid (ADR-0012 F8). Colour follows the most urgent: error first.
  const attention = $derived(
    Object.values(agents).filter(
      (e) =>
        e.agent_id !== envelope.agent_id &&
        (e.state === "error" ||
          e.state === "waiting_permission" ||
          e.state === "waiting_question" ||
          pendingPermissionFrom(e) !== null ||
          pendingQuestionFrom(e) !== null),
    ),
  );
  const attentionTone = $derived(
    attention.some((e) => e.state === "error")
      ? "error"
      : attention.some((e) => e.state === "waiting_permission" || pendingPermissionFrom(e) !== null)
        ? "waiting_permission"
        : "waiting_question",
  );

  const kept = untrack(() => takeKept?.(envelope.agent_id));
  let instruction = $state(kept?.text ?? "");
  // The files of the kept composer are gone; said until the next submit or pick.
  let attachmentsLost = $state(kept?.attachments ?? false);
  let actionError = $state("");
  // Staged files for the next send (file-upload spec / ADR-0025 F12: lazy
  // upload — picker only holds the File references; bytes traverse the wire
  // when the operator hits 送信). Each picker open appends to the existing
  // tray (not replace), so the operator can build up the batch across
  // multiple opens. ✕ on a chip removes that one entry without touching
  // the wire. F6 caps the count at MAX_ATTACHMENTS_PER_INSTRUCTION; the
  // wrapper enforces the same cap server-side and rejects with count_over.
  // progress (0..1) is updated by uploadFile's onProgress so the chip can
  // show a mini bar for the in-flight upload; 0 means not yet started.
  type StagedEntry = { id: string; file: File; progress: number };
  let stagedFiles = $state<StagedEntry[]>([]);
  let stagedFileInput = $state<HTMLInputElement | null>(null);
  // True while one of the uploadFile() calls is in flight (between the
  // first attach_open and the instruction push); locks the send button
  // against double-submits.
  let uploading = $state(false);
  // Agents with a composer send in flight, from the first upload to the
  // reply. Keyed by agent because this component is reused when the
  // operator switches agents, and one agent's pending send must not lock
  // another's composer.
  let sendingAgents = $state<ReadonlySet<string>>(new Set());
  // Agents whose last pushed instruction got no reply in time, so its
  // delivery is unknown. The notice survives state changes (unlike
  // actionError) until the next composer submit to that agent.
  let unconfirmedAgents = $state<ReadonlySet<string>>(new Set(kept?.unconfirmed));
  // Agents whose instruction is pushed and not answered yet. Unlike
  // sendingAgents, an attachment upload is not in it: nothing was sent then.
  const pushedAgents = new Set<string>();

  export function composerState(): KeptComposer {
    return {
      agentId: envelope.agent_id,
      text: instruction,
      attachments: attachmentsLost || stagedFiles.length > 0,
      unconfirmed: [...unconfirmedAgents, ...pushedAgents],
    };
  }
  // Per-instruction attachment cap (file-upload spec / ADR-0025 F6). Kept
  // in sync with the wrapper's MAX_ATTACHMENTS_PER_INSTRUCTION; reading
  // it from a shared constant would mean importing from @kaoiro/protocol
  // which is wrapper-side, so the spec value is mirrored here.
  const MAX_STAGED = 10;
  // Mid-flight ESC (#51): set on click, cleared when the server replies
  // (ok/error/timeout). The agent's own state change is what stops the
  // turn — this flag only locks the button against double-clicks.
  let interrupting = $state(false);

  // RUNNING_STATES is shared with AgentCard via protocol.ts so both
  // surfaces gate the interrupt button on the same set.
  const canInterrupt = $derived(RUNNING_STATES.has(envelope.state));

  // Delete is offered only for a disconnected agent (#14), next to restore
  // in the engine tab (issue 1075).
  const canDelete = $derived(envelope.state === "disconnected");
  let deleting = $state(false);

  // Terminate ends the wrapper process (#22), distinct from interrupt (which
  // only stops the current turn). Offered for any connected agent; hidden once
  // disconnected, unless the runner still holds the old process (issue #1880).
  const processHeld = $derived(
    onTerminateHeld !== undefined && isProcessHeld(envelope.state, spawnError),
  );
  const canStop = $derived(envelope.state !== "disconnected" || processHeld);
  let stopping = $state(false);

  // Retry button (#124 round 2 must-fix 3): in-flight guard for the per-turn
  // retry button. Keyed by conversationEntryKey(env) so multiple errored
  // turns can each show their own button in independent states. Matches the
  // uploading/interrupting/stopping pattern elsewhere in this file.
  let retryingKeys = $state<ReadonlySet<string>>(new Set());
  async function retryPrompt(
    entryKey: string,
    agentId: string,
    text: string,
  ): Promise<void> {
    if (retryingKeys.has(entryKey) || !connection) return;
    retryingKeys = new Set([...retryingKeys, entryKey]);
    try {
      await connection.sendInstruction(agentId, text);
    } catch (err) {
      // 送信失敗 (forbidden / unknown_agent / timeout): 現状 AgentDetail に
      // toast 機構がないので console.warn。sendInstruction reject は
      // instruction_rejected server push とは別経路 (server ack 失敗のみ)。
      console.warn("retry failed:", err);
    } finally {
      const next = new Set(retryingKeys);
      next.delete(entryKey);
      retryingKeys = next;
    }
  }

  // Restore is offered for any disconnected agent (#22, ADR-0014); it sits
  // in the terminate button's slot (the two never show at once — terminate
  // is hidden once disconnected). The server fills the resume session_id
  // from its SessionPointer, so we no longer gate on client-side session_id;
  // a missing pointer is surfaced via spawnError (ADR-0030 D8).
  const canRestore = $derived(canOperate() && canResume && envelope.state === "disconnected");
  let restoring = $state(false);

  // Resume-swap picker (ADR-0014): offered for both live and disconnected
  // agents. cwd is resolved server-side from the SessionPointer (seeded at
  // spawn), so the button no longer waits on envelope.ext.cwd — a live agent
  // whose wrapper has not yet emitted ext still enumerates. The existing
  // "復帰" button (one-shot, latest session) is kept for disconnected agents
  // as the quick path; this picker is the "pick a specific session" path.
  const canResumeSession = $derived(connection !== null && canOperate() &&
    (!external || (detailActive && ops?.enumerate_sessions === true)));
  let history = $state<RunnerSessions | null>(null);
  let resumePickerOpen = $state(false);
  let resuming = $state(false);
  // Error message from the last enumerate attempt (e.g. no_session for an
  // agent whose SessionPointer never recorded a cwd — a wrapper that joined
  // without being spawned through this server). Cleared on a new attempt.
  let resumeError = $state<string | null>(null);
  // The agent_id whose candidates the current `sessions` singleton refers
  // to. host_id alone is not enough: two agents on the same host share it,
  // so a stale reply from a previous picker open on agent A could otherwise
  // appear in agent B's list — the operator would then click a session that
  // belongs to A's cwd, not B's. This tightens the filter so a reply is
  // shown ONLY if it was requested for the currently-viewed agent.
  let resumeReplyAgentId = $state<string | null>(null);
  const resumeCandidates = $derived.by(() => {
    if (external) return canResumeSession && resumeReplyAgentId === envelope.agent_id &&
      history?.engine === agentEngine && history?.host_id === originHostId ? history.sessions : [];
    if (!sessions) return [];
    if (resumeReplyAgentId !== envelope.agent_id) return [];
    if (sessions.host_id !== hostIdFromAgentId(envelope.agent_id)) return [];
    return sessions.sessions;
  });
  // Re-fetch candidates whenever the picker opens; the reply lands on
  // App.svelte via onSessions and flows back through the `sessions` prop.
  // Track which agent the reply belongs to and surface rejection reasons
  // (no_session for an agent with no SessionPointer cwd, etc.).
  $effect(() => {
    history = null;
    resumeReplyAgentId = null;
    resumeError = null;
    if (!canResumeSession) { resumePickerOpen = false; return; }
    if (!resumePickerOpen || !connection) return;
    const id = envelope.agent_id;
    const api = connection;
    const send = () => api.enumerateAgentSessions(id);
    const hint = msg().launchDialog.retryEnumeration;
    const request = external && agentEngine
      ? enumeration?.read(originHostId, agentEngine, undefined, send, hint)
      : send();
    if (external) resumeError = hint;
    let current = true;
    void request?.then(list => {
      if (!current || envelope.agent_id !== id) return;
      history = list ?? null;
      resumeReplyAgentId = id;
      resumeError = null;
    }, err => {
      if (current) resumeError = err instanceof Error ? err.message :
        msg().agentDetail.resumeCandidatesFailed;
    });
    return () => { current = false; };
  });
  // Close the picker + drop stale reply attribution on agent switch (the
  // component is reused, not re-keyed).
  let resumePickerAgentId = untrack(() => envelope.agent_id);
  $effect(() => {
    if (envelope.agent_id !== resumePickerAgentId) {
      resumePickerAgentId = envelope.agent_id;
      resumePickerOpen = false;
      resumeReplyAgentId = null;
      resumeError = null;
    }
  });

  // Pinned area (issue 1074): user-toggled only, never set from the viewport
  // (ADR-0052 amendment 2026-11-10). Both placements share these, so crossing
  // the 1198/1199 boundary keeps them. Another agent's line starts clamped,
  // but an opened smartphone bar stays open across agents: the operator who
  // opened it is reading headroom while switching peers.
  let pinnedExpanded = $state(false);
  let pinnedOpen = $state(false);
  let pinnedAgentId = untrack(() => envelope.agent_id);
  $effect(() => {
    if (envelope.agent_id !== pinnedAgentId) {
      pinnedAgentId = envelope.agent_id;
      pinnedExpanded = false;
    }
  });

  const rememberDescription = $props.id();
  // Everything the operator judges the request by.
  const shownRequest = $derived(JSON.stringify([
    envelope.agent_id, permission?.request_id, permission?.tool_name,
    permission?.input, permission?.truncated, permission?.remember,
  ]));

  // Collapsed state of the permission / question docks (#46, #78). Both sit
  // in-flow and push the log up rather than overlaying it; collapsing swaps the
  // full panel for a one-line bar so the operator can reclaim log height when a
  // small screen or large text zoom makes the pushed-up log too short to read.
  // A fresh request (new request_id) always re-expands, so a pending decision
  // is never hidden by a stale collapsed state from an earlier one.
  let permMinimized = $state(false);
  let questionMinimized = $state(false);
  $effect(() => {
    void shownRequest;
    permMinimized = false;
  });
  $effect(() => {
    void question?.request_id;
    questionMinimized = false;
  });

  // --- model / effort switch (#54) ------------------------------------------
  // Popover state for the two switch buttons. selectedEffort is the operator's
  // last pick this session: the SDK does not report the active effort, so it
  // cannot be read off ext like the model (ext.model). It is client-side and
  // shows "既定" until the operator first chooses one.
  let modelMenuOpen = $state(false);
  // Model menu filter query (issue 1853); cleared on open and on agent switch.
  let modelFilter = $state("");
  let modelFilterInput = $state<HTMLInputElement | undefined>();
  // Shown only above MODEL_FILTER_MIN entries; a shrink removes the field.
  const modelFilterActive = $derived(models.length > MODEL_FILTER_MIN);
  const filteredModels = $derived(
    modelFilterActive ? filterModels(models, modelFilter) : models,
  );
  let effortMenuOpen = $state(false);
  let permMenuOpen = $state(false);
  // issue #305: sibling popover / request state for the sandbox-network
  // control. Declared here so the agent-switch reset effect below can clear
  // it — the component is reused across agents, not re-keyed.
  let sandboxMenuOpen = $state(false);
  // issue #359: sibling popover for the antigravity approval axis. Same reset
  // lifecycle as sandboxMenuOpen — cleared on agent switch and outside click.
  let approvalMenuOpen = $state(false);
  let permActionError = $state<string | null>(null);
  // The server's ack, shown as a REQUESTED state until its own or a newer
  // control state arrives. It never promotes an effective value: the ack
  // confirms the saved request only.
  let permAck = $state<SetPermissionAck | null>(null);
  let selectedEffort = $state<string | null>(null);
  // --- rename (issue #187 段階3 unit B) --------------------------------
  // Same popover shape as the model/effort/permission switchers above
  // (`.cc-switchbox` class, shared outside-click close). renameDraft is
  // seeded from the current `name` on open so the operator edits rather
  // than retypes; renaming guards against a double-submit while the
  // server round trip is in flight.
  let renameMenuOpen = $state(false);
  let renameDraft = $state("");
  let renaming = $state(false);
  // Optimistic perm label shown the instant the operator picks; it bridges the
  // gap until ext.permission_mode reports the applied mode. Cleared once ext
  // changes, when the pick is refused, on agent switch, or on dispose.
  let pendingPerm = $state<string | null>(null);
  let lastCcPerm = untrack(() => ccPermissionMode);
  $effect(() => {
    if (ccPermissionMode !== lastCcPerm) {
      lastCcPerm = ccPermissionMode;
      pendingPerm = null;
      // A refusal names the mode that was in place then.
      if (untrack(() => switchNotice)?.about === "permission_mode") switchNotice = null;
    }
  });
  const permLabel = $derived(pendingPerm ?? ccPermissionMode);
  // A LOOKUP KEY only, never rendered: "default" is the SDK's own fallback
  // when no mode has been reported yet (ext.permission_mode absent), and
  // userInputDialogAvailability needs some key for that first frame.
  // issue #305 took it off the button, which must not read "default"
  // before a mode has been reported — that is an invented observation the
  // operator cannot tell apart from a wrapper really in `default`.
  const displayPermLabel = $derived(permLabel ?? "default");
  const modeAxis = $derived(
    permissionModeSwitchable || permAxes?.enforcement === "mode",
  );
  const switchState = $derived(modelSwitchStateFrom(envelope));
  const modelSwitchSupported = $derived(
    canOperate() && sessionCaps?.supports_model_switch === true,
  );
  const effortSwitchSupported = $derived(
    canOperate() && sessionCaps?.supports_effort_switch === true,
  );
  const attachmentTypes = $derived(sessionCaps?.attachment_types);
  const attachmentsSupported = $derived(
    sessionCaps?.supports_attachments === true &&
      (attachmentTypes === undefined || attachmentTypes.length > 0),
  );
  const allowsImageAttachments = $derived(attachmentTypes?.includes("image"));
  const allowsTextAttachments = $derived(attachmentTypes?.includes("text"));
  const imagesOnlyAttachments = $derived(
    allowsImageAttachments && !allowsTextAttachments,
  );
  const textAttachmentTypes = [
    "text/*", "application/json", "application/xml", "application/yaml",
    "application/x-yaml", "application/javascript", "application/typescript",
    "application/sql",
  ];
  const legacyAttachmentTypes = [
    "image/png", "image/jpeg", "image/webp", "image/gif",
    ...textAttachmentTypes, "application/pdf",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ];
  const attachmentAccept = $derived(
    (attachmentTypes === undefined ? legacyAttachmentTypes : [
      ...(allowsImageAttachments ? ["image/*"] : []),
      ...(allowsTextAttachments ? textAttachmentTypes : []),
    ]).join(","),
  );
  const attachmentTitle = $derived.by(() => {
    const labels = msg().agentDetail;
    if (!attachmentsSupported) return labels.attachUnsupportedTitle;
    if (attachmentTypes === undefined) return labels.attachFilesTitle;
    if (imagesOnlyAttachments) return labels.attachImagesTitle;
    return allowsImageAttachments
      ? labels.attachImagesAndTextTitle : labels.attachTextTitle;
  });
  const dialogAvailability = $derived(
    isListedQuestion(envelope, questionListed)
      ? "on"
      : userInputDialogAvailability(sessionCaps, displayPermLabel),
  );
  // Optimistic model selection shown the instant the operator switches:
  // ext.model (which may be the authoritative resolved id) only catches up
  // a turn later, so without this the model row stays on the old value until
  // the next reply (#54). Cleared once ext.model actually changes, or on
  // agent switch.
  let pendingModel = $state<{ value: string; label: string } | null>(null);
  let lastCcModel = untrack(() => ccModel);
  $effect(() => {
    if (ccModel !== lastCcModel) {
      lastCcModel = ccModel;
      pendingModel = null;
    }
  });
  const modelCatalogKey = $derived(pendingModel?.value ?? ccModel);
  const activeModels = $derived.by(() => findCatalogEntries(modelCatalogKey));
  // A unique canonical match can name its alias. Multiple aliases resolving
  // to one canonical ID are intentionally ambiguous, so render raw key and
  // leave every menu row unselected.
  const activeModel = $derived(
    activeModels.length === 1 ? activeModels[0] : undefined,
  );
  const resolvedModel = $derived(
    typeof activeModel?.resolved_model === "string" &&
      activeModel.resolved_model.length > 0
      ? activeModel.resolved_model
      : null,
  );
  // New catalog metadata exposes the selectable alias as primary and its
  // canonical ID as supporting context. Without that metadata retain the
  // established friendly pending label (notably Codex's `pending: Sol`).
  const modelPrimary = $derived(
    resolvedModel !== null
      ? activeModel?.value ?? modelCatalogKey
      : pendingModel?.label ?? activeModel?.value ?? modelCatalogKey,
  );
  const effectiveEffort = $derived.by(() => {
    const raw = envelope.ext?.effective;
    if (typeof raw !== "object" || raw === null) return null;
    const value = (raw as Record<string, unknown>).effort;
    return typeof value === "string" ? value : null;
  });
  // issue #649: a wrapper that cannot apply the requested effort (Grok's
  // restore hold) keeps it in ext.effective and stamps what runs as the
  // top-level ext.effort. The row keeps showing the setting, so selection
  // and switching are untouched; only a hint names the running value. A
  // missing, blank or non-string side is not a difference.
  const heldEffortRunning = $derived.by(() => {
    const nonBlank = (value: unknown) =>
      typeof value === "string" && value.trim() !== "" ? value.trim() : null;
    const running = nonBlank(envelope.ext?.effort);
    const raw = envelope.ext?.effective;
    if (typeof raw !== "object" || raw === null) return null;
    const setting = nonBlank((raw as Record<string, unknown>).effort);
    return running !== null && setting !== null && running !== setting
      ? running
      : null;
  });
  let pendingEffort = $state<string | null>(null);
  let switchNotice = $state<{
    tone: "info" | "error";
    text: string;
    about?: "permission_mode";
  } | null>(null);
  let lastEffectiveEffort = untrack(() => effectiveEffort);
  $effect(() => {
    if (effectiveEffort !== lastEffectiveEffort) {
      lastEffectiveEffort = effectiveEffort;
      pendingEffort = null;
      selectedEffort = effectiveEffort;
    }
  });
  let sawEffortReset = false;
  $effect(() => {
    const reset = switchState.effort_reset;
    if (reset && !sawEffortReset) {
      selectedEffort = null;
      pendingEffort = null;
      switchNotice = {
        tone: "info",
        text: msg().agentDetail.effortResetNotice,
      };
    }
    sawEffortReset = reset;
  });
  // Catalog fetch cap indicator (ADR-0037 F6, phase-18-6/18-10). Persistent
  // state — the live Query retry cap remains exhausted until a refresh
  // succeeds — so read it once and route it to two surfaces with different
  // lifetimes: (a) a persistent class on the ↻ button so the operator sees
  // "still broken" even after switchNotice is cleared by an unrelated click,
  // and (b) a rising-edge transient toast via switchNotice for the "just
  // now hit the cap" alert. Losing (a) is what an rising-edge-only design
  // would do: click ↻ → notice cleared → retry fails → tracker=true still,
  // no re-fire → operator sees nothing on the moment they most need it.
  // Defensive engine gate: host derive is Claude-only, but a bug (or a
  // future adapter) accidentally stamping models_error on a codex envelope
  // must NOT surface a Claude-specific message on the codex UI.
  const modelsError = $derived(
    envelope.ext?.models_error === true && agentEngine === "claude-code",
  );
  let sawModelsError = false;
  $effect(() => {
    if (modelsError && !sawModelsError) {
      switchNotice = {
        tone: "error",
        text: msg().agentDetail.modelsRefreshFailingNotice,
      };
    }
    sawModelsError = modelsError;
  });
  // Reset the popovers + the optimistic picks when the detail switches to a
  // different agent (the component is reused, not re-keyed, in App.svelte).
  let switchAgentId = untrack(() => envelope.agent_id);
  $effect(() => {
    if (envelope.agent_id !== switchAgentId) {
      switchAgentId = envelope.agent_id;
      selectedEffort = null;
      pendingEffort = null;
      switchNotice = null;
      pendingModel = null;
      pendingPerm = null;
      modelMenuOpen = false;
      modelFilter = "";
      effortMenuOpen = false;
      permMenuOpen = false;
      renameMenuOpen = false;
      sandboxMenuOpen = false;
      approvalMenuOpen = false;
      permActionError = null;
      permAck = null;
      permSeenRevision = -1;
      permSeenRank = -1;
    }
  });
  // Close all popovers on a click outside any switch box.
  $effect(() => {
    if (
      !modelMenuOpen &&
      !effortMenuOpen &&
      !permMenuOpen &&
      !renameMenuOpen &&
      !sandboxMenuOpen &&
      !approvalMenuOpen
    )
      return;
    function onDocClick(event: MouseEvent): void {
      const target = event.target as HTMLElement | null;
      if (!target?.closest(".cc-switchbox")) {
        modelMenuOpen = false;
        effortMenuOpen = false;
        permMenuOpen = false;
        renameMenuOpen = false;
        sandboxMenuOpen = false;
        approvalMenuOpen = false;
      }
    }
    document.addEventListener("click", onDocClick);
    return () => document.removeEventListener("click", onDocClick);
  });

  function toggleModelMenu(): void {
    effortMenuOpen = false;
    permMenuOpen = false;
    renameMenuOpen = false;
    modelMenuOpen = !modelMenuOpen;
    if (!modelMenuOpen) return;
    modelFilter = "";
    // Focus only on open, never when the list grows; bind:this guards unmount.
    void tick().then(() => modelFilterInput?.focus());
  }
  function toggleEffortMenu(): void {
    modelMenuOpen = false;
    permMenuOpen = false;
    renameMenuOpen = false;
    effortMenuOpen = !effortMenuOpen;
  }
  function togglePermMenu(): void {
    modelMenuOpen = false;
    effortMenuOpen = false;
    renameMenuOpen = false;
    permMenuOpen = !permMenuOpen;
  }
  function toggleRenameMenu(): void {
    modelMenuOpen = false;
    effortMenuOpen = false;
    permMenuOpen = false;
    // Seed the draft from the CURRENT name every time the popover opens
    // (not just on first open) so a stale edit left over from an aborted
    // previous attempt does not resurface.
    if (!renameMenuOpen) renameDraft = name;
    renameMenuOpen = !renameMenuOpen;
  }
  async function submitRename(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (!onRename || renaming) return;
    const trimmed = renameDraft.trim();
    // Unchanged: close quietly rather than round-tripping a no-op to the
    // server (mirrors chooseModel/chooseEffort's early-return on an
    // unchanged pick). A BLANK draft is deliberately NOT given the same
    // treatment (issue #187 段階3, ふじ MF-4 レビュー指摘): the
    // director's decision is server-authority-only validation (D5) — this
    // client does no name checking beyond `trim()`, so a blank name is
    // sent through like any other and the server's own `invalid_name`
    // rejection surfaces via the normal actionError path below. Silently
    // closing on blank would have been undocumented client-side
    // validation in disguise.
    if (trimmed === name) {
      renameMenuOpen = false;
      return;
    }
    renaming = true;
    // Reuses the shared `run()` error path (actionError) — the director's
    // decision (issue #187 段階3 unit B) is to surface rename failures
    // through the SAME raw-reason display every other action error uses,
    // not a bespoke translated message, so unknown_agent / invalid_name /
    // forbidden / revision_exhausted all render identically to how
    // terminate/restore/delete already do.
    await run(() => onRename(envelope.agent_id, trimmed));
    renaming = false;
    // Leave the popover open on failure so the operator can see
    // actionError and retry without reopening; close only on success.
    if (actionError === "") renameMenuOpen = false;
  }
  let refreshingModels = $state(false);
  function refreshModels(): void {
    if (!connection || !canOperate() || agentEngine !== "claude-code") return;
    if (refreshingModels) return;
    // ADR-0039 F9 v2 = 藤 review D2a: the returned promise now resolves
    // ONLY when the wrapper's paired refresh_models_result envelope
    // arrives, not on the mere server ack. That means:
    //  - the button loading stays up until the actual refresh completes,
    //    matching what the user just observed happen (or fail);
    //  - a failure surfaces `result.reason` verbatim rather than an ack
    //    error, letting the operator see WHY the wrapper's probe failed.
    // The wrapper also emits a state_change with fresh ext.models BEFORE
    // this promise settles, so the same AgentDetail's model/effort switch
    // repopulates without waiting for a natural state transition — which
    // is exactly what fresh-idle wrappers otherwise never trigger.
    refreshingModels = true;
    switchNotice = null;
    void run(async () => {
      try {
        const result = await connection.refreshModels(envelope.agent_id);
        if (!result.ok) {
          switchNotice = {
            tone: "error",
            text: msg().agentDetail.modelsRefreshFailed({
              reason: result.reason ?? "unknown",
            }),
          };
        }
      } catch (error) {
        // Reject path covers server ack failure / transport disconnect /
        // client-side timeout — surfaced the same as an ok=false result.
        switchNotice = {
          tone: "error",
          text: msg().agentDetail.modelsRefreshFailed({
            reason: error instanceof Error ? error.message : String(error),
          }),
        };
      } finally {
        refreshingModels = false;
      }
    });
  }
  function chooseModel(value: string): void {
    modelMenuOpen = false;
    if (!connection) return;
    if (!canOperate() || !modelSwitchSupported || !models.some(m => m.value === value)) return;
    const unconfirmedDefault = agentEngine === "antigravity" &&
      value === "" && !isAccountDefault && pendingModel === null;
    if (value === activeModel?.value && !unconfirmedDefault) return;
    // Reflect the alias immediately while the authoritative ext.model catches
    // up; the value sent to the wrapper remains this catalog alias.
    const choice = findCatalogEntries(value)[0];
    pendingModel = { value, label: choice?.display_name ?? value };
    switchNotice = null;
    void run(async () => {
      try {
        await connection.setModel(envelope.agent_id, value);
      } catch (error) {
        pendingModel = null;
        throw error;
      }
    });
  }
  function chooseEffort(level: string): void {
    effortMenuOpen = false;
    if (!connection) return;
    if (!canOperate() || !effortSwitchSupported || !effortLevels.includes(level)) return;
    if (level === effectiveEffort) return;
    pendingEffort = level;
    switchNotice = null;
    void run(async () => {
      try {
        await connection.setEffort(envelope.agent_id, level);
      } catch (error) {
        pendingEffort = null;
        throw error;
      }
    });
  }
  // Host-advertised pending/error metadata is authoritative. Local optimistic
  // state only bridges the channel round trip after the operator clicks.
  let lastHostPending: { agentId: string; value: string } | null = null;
  $effect(() => {
    const value = switchState.pending_model;
    if (value !== null) {
      const choice = findCatalogEntries(value)[0];
      pendingModel = { value, label: choice?.display_name ?? value };
    } else if (
      agentEngine === "antigravity" &&
      lastHostPending?.agentId === envelope.agent_id &&
      lastHostPending.value === untrack(() => pendingModel?.value)
    ) {
      pendingModel = null;
    }
    lastHostPending = value === null
      ? null
      : { agentId: envelope.agent_id, value };
    if (switchState.pending_effort !== null) {
      pendingEffort = switchState.pending_effort;
    }
    const failure = switchState.switch_error;
    if (failure !== null && failure.kind !== "permission_mode") {
      pendingModel = null;
      pendingEffort = null;
      // ADR-0037 F8 (phase-18-7 / 18-10): the persist-alias fallback is not
      // an operator-initiated switch failure — the wrapper silently swapped
      // a stale persisted alias for the SDK default at startup. Frame it as
      // an info-level notice so operators do not read "action required"
      // into an automatic safe recovery. tone:"error" stays for genuine
      // switch failures (turn_failed etc.).
      if (
        failure.kind === "effort" &&
        failure.reason === "effort_catalog_unavailable"
      ) {
        switchNotice = {
          tone: "info",
          text: msg().agentDetail.effortCatalogUnavailableNotice,
        };
      } else if (
        failure.kind === "effort" &&
        failure.reason === "effort_level_unsupported"
      ) {
        switchNotice = {
          tone: "info",
          text: msg().agentDetail.effortLevelUnsupportedNotice({
            requested: failure.requested,
          }),
        };
      } else if (failure.reason === "persist_alias_unknown") {
        switchNotice = {
          tone: "info",
          text: msg().agentDetail.persistAliasUnknownNotice({
            requested: failure.requested,
          }),
        };
      } else if (failure.reason === "sdk_fallback") {
        // issue #363: not an operator-initiated switch — the engine's
        // safeguard retried the turn on another model. The pick is kept
        // for relaunch; the operator decides whether to switch back now.
        switchNotice = {
          tone: "info",
          text: msg().agentDetail.sdkFallbackNotice({
            requested: failure.requested,
            rolledBackTo: failure.rolled_back_to,
          }),
        };
      } else {
        const rollbackTarget =
          failure.rolled_back_to ??
          (failure.kind === "model" ? ccModel : effectiveEffort);
        switchNotice = {
          tone: "error",
          text: msg().agentDetail.switchFailedNotice({
            kind: failure.kind,
            requested: failure.requested,
            reason: failure.reason,
            rollbackTarget,
          }),
        };
      }
    }
  });
  // A refused mode never changes ext.permission_mode, so drop the pick here,
  // once per report: the report stays the latest envelope of an idle agent.
  let seenModeFailure: SwitchError | null = null;
  $effect(() => {
    const failure = switchState.switch_error;
    if (failure === seenModeFailure) return;
    seenModeFailure = failure;
    if (failure?.kind !== "permission_mode") return;
    if (untrack(() => pendingPerm) === failure.requested) pendingPerm = null;
    switchNotice = {
      tone: "error",
      about: "permission_mode",
      text: msg().agentDetail.permissionModeRefusedNotice({
        requested: failure.requested,
        current: failure.rolled_back_to ?? null,
      }),
    };
  });
  function choosePermissionMode(value: string): void {
    permMenuOpen = false;
    if (!connection || !canOperate() || !permissionModeSwitchable) return;
    // bypassPermissions is a 2-step pick (#58 issue body): confirm before
    // sending so a misclick never silently turns off every tool guard. The
    // SDK additionally requires the wrapper to have been started with
    // allowDangerouslySkipPermissions:true; a wrapper started without it
    // rejects mid-session bypass, which arrives as ext.switch_error.
    if (value === "bypassPermissions") {
      const ok = window.confirm(msg().agentDetail.bypassConfirm);
      if (!ok) return;
    }
    pendingPerm = value;
    switchNotice = null;
    void run(() => connection.setPermissionMode(envelope.agent_id, value));
  }

  // issue #305: sandbox / network_access take effect from the NEXT
  // execution, so a request while a turn runs is accepted rather than
  // blocked, and nothing here promotes an effective badge — the observed
  // values keep arriving through ext.permission / ext.effective.
  // The closed SetPermissionErrorReason vocabulary. A reason outside it is
  // rendered raw rather than swallowed: an unmapped value means the server
  // grew a rejection this client has not been taught, and hiding it would
  // leave the operator with a control that silently does nothing.
  function permissionErrorText(reason: string): string {
    return lookupTable<string>(msg().agentDetail.permissionError)[reason] ?? reason;
  }
  // How far a revision has progressed. The contract lets a state update
  // move a revision forward but never back: "Client ack/state updates
  // cannot reduce the latest known revision or restore pending after that
  // revision settled" (protocol.md, "Requested, submitted, and effective
  // state").
  const PERMISSION_STATUS_RANK: Record<PermissionControlStatus, number> = {
    pending: 0,
    applying: 1,
    applied: 2,
    failed: 2,
    unknown: 2,
  };
  type PermRequestView = {
    revision: number;
    requested: PermissionConfiguration;
    status: PermissionControlStatus;
    reason: string | undefined;
    rolledBackTo: PermissionConfiguration | undefined;
  };
  const permControlView = $derived.by<PermRequestView | null>(() =>
    permControl === null
      ? null
      : {
          revision: permControl.revision,
          requested: permControl.requested,
          status: permControl.status,
          reason: permControl.reason,
          rolledBackTo: permControl.rolled_back_to,
        },
  );
  const permAckView = $derived.by<PermRequestView | null>(() =>
    permAck === null
      ? null
      : {
          revision: permAck.revision,
          requested: permAck.requested,
          status: "pending" as PermissionControlStatus,
          reason: undefined,
          rolledBackTo: undefined,
        },
  );
  // High-water mark over everything this component has been told about
  // THIS agent, from either source. Neither source can hold the line
  // alone — the ack lives in local state while the control rides every
  // envelope — so a late ack, a replayed frame, and an ack overtaken by
  // its own control each walked the display backwards in a different
  // way. One monotonic mark covers all three. Reset on agent switch with
  // the rest of the permission state: revisions are per-agent.
  //
  // -1 is below every real revision now that the parser rejects negative
  // ones.
  let permSeenRevision = $state(-1);
  let permSeenRank = $state(-1);
  $effect(() => {
    for (const view of [permControlView, permAckView]) {
      if (view === null) continue;
      const rank = PERMISSION_STATUS_RANK[view.status];
      const seenRevision = untrack(() => permSeenRevision);
      const seenRank = untrack(() => permSeenRank);
      if (
        view.revision > seenRevision ||
        (view.revision === seenRevision && rank > seenRank)
      ) {
        permSeenRevision = view.revision;
        permSeenRank = rank;
      }
    }
  });
  // Rendered request line: the best LIVE source that has not fallen
  // behind the mark. When neither source qualifies the line is empty —
  // not because showing an earlier request would be forbidden, but
  // because this frame carries nothing eligible to build one from. The
  // observed sandbox / network badge is a separate surface and keeps its
  // own unknown handling; the mark never revives a past observation as
  // the current one. Ties go to the control: the mark exists to stop the
  // display moving backwards, not to move push authority to the ack.
  const permRequestView = $derived.by(() => {
    let best: PermRequestView | null = null;
    let bestRank = -1;
    for (const view of [permControlView, permAckView]) {
      if (view === null) continue;
      const rank = PERMISSION_STATUS_RANK[view.status];
      if (view.revision < permSeenRevision) continue;
      if (view.revision === permSeenRevision && rank < permSeenRank) continue;
      if (
        best === null ||
        view.revision > best.revision ||
        (view.revision === best.revision && rank > bestRank)
      ) {
        best = view;
        bestRank = rank;
      }
    }
    return best;
  });
  const permissionPickerVisible = $derived(
    permissionChoiceSupported && onSetPermission !== undefined,
  );
  const permissionAxesAdvertised = $derived(
    permissionCaps?.permission_switch_axes !== undefined,
  );
  const sandboxCeiling = $derived(
    permissionCaps?.permission_switch_axes?.sandbox?.max ?? null,
  );
  const sandboxPickerVisible = $derived(
    permissionPickerVisible &&
      (!permissionAxesAdvertised || sandboxCeiling !== null),
  );
  const networkCeiling = $derived(
    permissionCaps?.permission_switch_axes?.network_access?.max ?? null,
  );
  const networkPickerVisible = $derived(
    permissionPickerVisible &&
      (!permissionAxesAdvertised || networkCeiling !== null),
  );
  // issue #359: the approval picker (antigravity's mutable approval axis).
  // Its launch ceiling is `permission_switch_axes.approval.max`; the axis is
  // switchable only when that ceiling is advertised. Mirrors the server's two
  // gates (supports_permission_switch AND a well-formed approval axis) so the
  // UI never offers a control the server would reject. Value-driven, NOT an
  // engine-name allowlist (round 2 MF-R2-6: ext.engine is display-only).
  const approvalCeiling = $derived(
    permissionCaps?.permission_switch_axes?.approval?.max ?? null,
  );
  const approvalPickerVisible = $derived(
    permissionPickerVisible && approvalCeiling !== null,
  );

  // Notices of the detail tabs (issue 1075): one value per notice, read by
  // both its row and the closed tab's mark, so the two cannot disagree.
  const shownSwitchNotice = $derived(hasCcStatus ? switchNotice : null);
  const shownResumeDrift = $derived.by(() => {
    const entries = hasCcStatus && resumeDrift
      ? resumeDrift.filter((d) => !modeAxis || d.field !== "sandbox") : [];
    return entries.length > 0 ? entries : null;
  });
  const shownPermError = $derived(
    hasCcStatus && permissionPickerVisible ? permActionError : null,
  );
  const shownDelivery = $derived(hasCcStatus ? deliveryStatus : null);
  const shownPolicyNotice = $derived(
    policyStore
      ? deliveryPolicyNotice(
          own(policyStore.saving, envelope.agent_id),
          own(policyStore.notices, envelope.agent_id),
        )
      : null,
  );
  const engineAttention = $derived(
    shownSwitchNotice !== null || shownResumeDrift !== null || shownPermError !== null,
  );
  const kaoiroAttention = $derived(
    (shownDelivery?.lost_count ?? 0) > 0 ||
      (shownDelivery?.uncertain_count ?? 0) > 0 ||
      shownPolicyNotice !== null,
  );
  // ADR-0064: an advertised `values` closes the offered set (Codex offers
  // untrusted / on-request / never); absent keeps every value.
  const approvalChoices = $derived(
    permissionCaps?.permission_switch_axes?.approval?.values ??
      SELECTABLE_APPROVAL_VALUES,
  );
  // Codex approval is host-fixed unless its app-server axis is advertised.
  const codexApprovalHostFixed = $derived(
    isCodexAgent && approvalCeiling === null,
  );
  // An option is offered only up to the ceiling (permissive order matches the
  // server's @approval_values). A value at or below the ceiling's rank is
  // selectable; anything above is disabled and labelled, so the operator sees
  // WHY the wider values are unavailable rather than them silently vanishing.
  function orderedValueOverCeiling(
    values: readonly string[],
    value: string,
    ceiling: string,
  ): boolean {
    const rank = values.indexOf(value);
    const ceilingRank = values.indexOf(ceiling);
    return rank < 0 || ceilingRank < 0 || rank > ceilingRank;
  }
  function approvalOverCeiling(value: string): boolean {
    if (approvalCeiling === null) return true;
    return orderedValueOverCeiling(
      SELECTABLE_APPROVAL_VALUES,
      value,
      approvalCeiling,
    );
  }
  function sandboxOverCeiling(value: string): boolean {
    if (sandboxCeiling === null) return false;
    return orderedValueOverCeiling(
      SELECTABLE_SANDBOX_VALUES,
      value,
      sandboxCeiling,
    );
  }
  const networkToggleOverCeiling = $derived(
    networkCeiling === false &&
      permRequestView?.requested.network_access === false,
  );
  const PERMISSION_GATE_RECOVERY_REASONS = new Set([
    "observation_unavailable",
    "policy_mismatch",
    "approval_policy_mismatch",
  ]);
  function needsPermissionGateRecovery(view: PermRequestView): boolean {
    return (
      view.status === "unknown" ||
      (view.status === "failed" &&
        view.rolledBackTo === undefined &&
        view.reason !== undefined &&
        PERMISSION_GATE_RECOVERY_REASONS.has(view.reason))
    );
  }
  const codexPermissionGateRecovery = $derived.by(() =>
    permission !== null ||
    engineFrom(permissionSource) !== "codex" ||
    !permissionChoiceSupported ||
    onSetPermission === undefined ||
    permRequestView === null ||
    !needsPermissionGateRecovery(permRequestView)
      ? null
      : permRequestView,
  );

  // issue #612: engine-independent recovery for a published permission gate.
  // Not gated on isCodexAgent and not dependent on rolled_back_to being absent.
  // The Codex path above is left unchanged; Codex does not emit the gate.
  // The stop is explained whenever a gate is present. Only the reselect
  // action and the sentence that promises a resume depend on the switch
  // capability and the operator callback (issue #612 review S2).
  const permissionGateRecovery = $derived.by(() =>
    permission !== null || permissionGate === null ? null : permissionGate,
  );
  const permissionGateCanReselect = $derived(
    permissionChoiceSupported && onSetPermission !== undefined,
  );
  // The guidance text per reason and step. `next_over_ceiling` is a separate
  // text: the same pair cannot be selected again there (issue #612 design).
  function permissionGateGuidance(
    gate: PermissionGate,
    canReselect: boolean,
  ): string {
    if (gate.reason === "observation_unavailable") {
      return msg().agentDetail.gateObservationUnavailable({
        revision: gate.revision,
        canReselect,
      });
    }
    if (gate.step === "next_over_ceiling") {
      return msg().agentDetail.gateNextOverCeiling({
        revision: gate.revision,
        canReselect,
      });
    }
    const step = gate.step === undefined ? "" : ` (${gate.step})`;
    return msg().agentDetail.gateBlocked({
      revision: gate.revision,
      step,
      canReselect,
    });
  }
  // While a gate is present, a rolled_back_to is the server's fallback, not an
  // applied rollback, and the requested permission is unknown.
  function rolledBackText(to: PermissionConfiguration): string {
    return permissionGate === null
      ? msg().agentDetail.rolledBackApplied(axesOf(to))
      : msg().agentDetail.rolledBackFallback(axesOf(to));
  }
  function axesOf(config: PermissionConfiguration) {
    return {
      sandbox: config.sandbox,
      network: config.network_access,
      approval: config.approval,
    };
  }

  // Handle lamp for the status sheet (phase-31 31-6): while the sheet is
  // open the in-flow permission/question docks sit behind it, so the
  // current agent's pending decision must stay noticeable on the handle
  // (responsive-layout.md MUST). Mirrors the dock render gates.
  const sheetPendingTone = $derived(
    permission || codexPermissionGateRecovery || permissionGate !== null
      ? "waiting_permission"
      : question && dialogAvailability !== "unsupported"
        ? "waiting_question"
        : null,
  );

  function sendPermission(patch: SetPermissionPatch): void {
    sandboxMenuOpen = false;
    approvalMenuOpen = false;
    if (!canOperate() || external || onSetPermission === undefined) return;
    permActionError = null;
    // The detail view is reused across agents rather than re-keyed, so
    // this continuation owns nothing after its await: clearing the state
    // on switch is not enough when a reply is still in flight. Both
    // resumption points therefore re-check the displayed agent. A leaked
    // ack would not merely mislabel a request — revisions are per-agent,
    // so a foreign one also outranks the new agent's own ack and control
    // and would suppress its real state.
    const forAgent = envelope.agent_id;
    void (async () => {
      try {
        const ack = await onSetPermission(forAgent, patch);
        if (envelope.agent_id !== forAgent) return;
        // Two clicks can be in flight at once (the control stays usable
        // while busy), so a slower reply must not overwrite a newer one.
        // A null reply — an absent or malformed ack body — leaves the
        // previous request line alone rather than blanking it.
        if (ack !== null && (permAck === null || ack.revision >= permAck.revision)) {
          permAck = ack;
        }
      } catch (error) {
        if (envelope.agent_id !== forAgent) return;
        const reason = error instanceof Error ? error.message : String(error);
        permActionError = permissionErrorText(reason);
      }
    })();
  }
  function retryPermissionGate(): void {
    const view = codexPermissionGateRecovery;
    if (view === null) return;
    const { sandbox, network_access, approval } = view.requested;
    // An agent that advertises approval alone has every other axis fixed, and
    // the server refuses a patch that names one (ADR-0064 D6).
    if (
      approvalCeiling === null ||
      sandboxCeiling !== null ||
      networkCeiling !== null
    ) {
      sendPermission({ sandbox, network_access });
    } else if (approval !== undefined) {
      sendPermission({ approval });
    }
  }
  // tool_use_id under the pointer, so its tool_use and tool_result both
  // highlight while hovered (#40).
  let hoveredTool = $state<string | null>(null);
  let logEl = $state<HTMLDivElement | null>(null);
  const TIMELINE_SCROLL_TOP_GAP_PX = 24;
  // A target near the end needs temporary scrollable room below it; otherwise
  // the browser clamps at the transcript's bottom and cannot place it 24px
  // below the top edge. This is reset for ordinary detail navigation.
  let timelineScrollTailPx = $state(0);
  let handledTimelineScrollTarget: string | null = null;
  // ふじ review round 3 must-fix 1: the main scroll $effect's continuation
  // waits (afterLogUpdate, then two animation frames), and a NEWER effect
  // run (a second rapid jump, or an agent switch) can land first; the
  // older continuation's stale scrollTo / stick-restore would then
  // overwrite the correct position. Bumped once per effect run (plain,
  // non-reactive — like `scrollAgent` — so reading/writing it never adds a
  // tracked dependency); each continuation captures its own value and
  // compares against the live one before any DOM mutation, at each of its
  // async resume points.
  let scrollEffectGeneration = 0;

  type ReadingAnchor = { key: string; offset: number };
  // While an intent holds, only its corrections and the operator move the
  // log (browser scroll anchoring is off). `at` is where the intent last
  // left the log; `flight` is our own smooth scroll on its way to `to`.
  type LayoutIntent = (
    | { kind: "pin" }
    | { kind: "anchor"; anchor: ReadingAnchor }
    | { kind: "timeline"; key: string }
    | { kind: "tool"; key: string; toolKind: string }
  ) & {
    at?: number | undefined;
    flight?: { to: number } | undefined;
  };
  const LAYOUT_TOLERANCE_PX = 2;
  // `at` is read back after each write, so only sub-pixel noise is ours. The
  // end is compared with whole-pixel scrollHeight and clientHeight, which can
  // leave a zoomed page short of the end by up to a pixel.
  const OWN_WRITE_TOLERANCE_PX = 0.5;
  const END_TOLERANCE_PX = 1;
  let layoutIntent: LayoutIntent | null = null;
  let ownsLayout = $state(false);
  let layoutFrame: number | null = null;
  let layoutReadyGeneration = -1;

  function readingAnchor(): ReadingAnchor | undefined {
    if (!logEl) return;
    const rows = logEl.querySelectorAll<HTMLElement>("[data-envelope-key]");
    for (const row of rows) {
      if (row.offsetTop + row.offsetHeight > logEl.scrollTop) {
        return { key: row.dataset.envelopeKey!,
          offset: row.offsetTop - logEl.scrollTop };
      }
    }
  }

  function holdLayout(intent: LayoutIntent | null): void {
    if (intent) intent.at = logEl?.scrollTop;
    layoutIntent = intent;
    ownsLayout = intent !== null;
  }

  // Anything but our own write, or the browser clamping at the end, is the
  // operator's scroll.
  function operatorMoved(intent: LayoutIntent): boolean {
    if (intent.flight || !logEl || intent.at === undefined) return false;
    const top = logEl.scrollTop;
    const clamped = top < intent.at &&
      top >= logEl.scrollHeight - logEl.clientHeight - END_TOLERANCE_PX;
    return !clamped && Math.abs(top - intent.at) > OWN_WRITE_TOLERANCE_PX;
  }

  // The operator moved, possibly in the frame of a layout change the intent
  // has not corrected yet: keep the operator's movement from the corrected
  // position (one write, none when nothing was owed), then end the intent.
  function releaseToOperator(intent: LayoutIntent): void {
    if (logEl && intent.at !== undefined &&
      (intent.kind === "pin" || layoutReady())) {
      const moved = logEl.scrollTop - intent.at;
      const top = intendedTop(intent);
      if (top !== undefined) {
        const wanted = top + moved;
        if (Math.abs(logEl.scrollTop - wanted) > OWN_WRITE_TOLERANCE_PX) {
          logEl.scrollTop = wanted;
        }
      }
    }
    leaveLayoutIntent();
  }

  function layoutReady(): boolean {
    return layoutReadyGeneration === scrollEffectGeneration;
  }

  function rowFor(key: string): HTMLElement | undefined {
    return [...(logEl?.querySelectorAll<HTMLElement>("[data-envelope-key]") ?? [])]
      .find((row) => row.dataset.envelopeKey === key);
  }

  // Where the intent puts the log now. Only reads: releasing to the operator
  // computes it after their scroll, which a layout change here would move.
  function intendedTop(intent: LayoutIntent): number | undefined {
    if (!logEl) return;
    if (intent.kind === "pin") return logEl.scrollHeight - logEl.clientHeight;
    if (intent.kind === "anchor") {
      const row = rowFor(intent.anchor.key);
      return row ? row.offsetTop - intent.anchor.offset : undefined;
    }
    if (intent.kind === "timeline") {
      const row = rowFor(intent.key);
      const target = row?.querySelector<HTMLElement>(".msg") ?? row;
      return target
        ? Math.max(0, target.offsetTop - TIMELINE_SCROLL_TOP_GAP_PX)
        : undefined;
    }
    const target = logEl.querySelector<HTMLElement>(
      `[data-tuid="${CSS.escape(intent.key)}"][data-kind="${intent.toolKind}"]`,
    );
    return target
      ? target.offsetTop + target.offsetHeight / 2 - logEl.clientHeight / 2
      : undefined;
  }

  // Sizes the tail padding so the timeline target's position can be reached.
  function fitTimelineTail(top: number): void {
    if (!logEl) return;
    resetTimelineScrollTail();
    timelineScrollTailPx = Math.max(0,
      top - Math.max(0, logEl.scrollHeight - logEl.clientHeight));
    logEl.style.setProperty("--timeline-scroll-tail", `${timelineScrollTailPx}px`);
  }

  function correctLayout(): void {
    if (!logEl || !layoutIntent) return;
    const top = intendedTop(layoutIntent);
    if (layoutIntent.kind === "timeline") {
      if (top === undefined) return;
      fitTimelineTail(top);
    }
    // The pin writes past the end so the browser clamps to the exact end.
    if (layoutIntent.kind === "pin") logEl.scrollTop = logEl.scrollHeight;
    else if (top !== undefined) logEl.scrollTop = top;
    layoutIntent.flight = undefined;
    layoutIntent.at = logEl.scrollTop;
  }

  function scheduleLayoutCorrection(): void {
    if (!layoutReady() || layoutFrame !== null) return;
    const el = logEl, agent = envelope.agent_id;
    const generation = scrollEffectGeneration;
    layoutFrame = requestAnimationFrame(() => {
      layoutFrame = null;
      if (logEl !== el || envelope.agent_id !== agent ||
        scrollEffectGeneration !== generation) return;
      correctLayout();
    });
  }

  function leaveLayoutIntent(): void {
    holdLayout(null);
    ++scrollEffectGeneration;
    if (layoutFrame !== null) cancelAnimationFrame(layoutFrame);
    layoutFrame = null;
  }

  // Browsers without scrollend (Safari before 26.2) take a log that has not
  // scrolled for this long as stopped.
  const SCROLL_STILL_MS = 150;
  let stillTimer: ReturnType<typeof setTimeout> | undefined;

  function awaitScrollEnd(): void {
    if (!logEl || "onscrollend" in logEl) return;
    clearTimeout(stillTimer);
    stillTimer = setTimeout(settleScroll, SCROLL_STILL_MS);
  }

  // Our own smooth scroll to `top`. A log already there raises no scroll and
  // no scrollend that would end a flight, so it takes none.
  function flyTo(top: number): void {
    if (!logEl || !layoutIntent) return;
    const to = Math.min(top, logEl.scrollHeight - logEl.clientHeight);
    if (Math.abs(logEl.scrollTop - to) <= LAYOUT_TOLERANCE_PX) return;
    layoutIntent.flight = { to };
    logEl.scrollTo({ top, behavior: "smooth" });
  }

  // A smooth jump that stopped short of its destination was stopped by the
  // operator.
  function settleScroll(): void {
    const intent = layoutIntent, flight = intent?.flight;
    if (intent && flight && logEl) {
      // An earlier scroll can still end after the jump has started.
      if (Math.abs(logEl.scrollTop - (intent.at ?? 0)) <= LAYOUT_TOLERANCE_PX) return;
      intent.flight = undefined;
      if (Math.abs(logEl.scrollTop - flight.to) > LAYOUT_TOLERANCE_PX) {
        leaveLayoutIntent();
        handleLogScroll();
      }
    }
    scheduleLayoutCorrection();
  }

  $effect(() => {
    const el = logEl;
    void visibleLogs;
    if (!el) return;
    const observer = typeof ResizeObserver === "undefined" ? null
      // Corrects within the frame that changed the layout, before paint. The
      // tail restores no geometry, so it need not wait for its navigation.
      : new ResizeObserver(() => {
        if (layoutIntent?.kind === "pin" || layoutReady()) correctLayout();
      });
    observer?.observe(el);
    el.querySelectorAll("[data-envelope-key]").forEach((row) => observer?.observe(row));
    el.addEventListener("scrollend", settleScroll);
    return () => {
      observer?.disconnect();
      el.removeEventListener("scrollend", settleScroll);
      if (layoutFrame !== null) cancelAnimationFrame(layoutFrame);
      layoutFrame = null;
    };
  });

  function resetTimelineScrollTail(): void {
    timelineScrollTailPx = 0;
    logEl?.style.setProperty("--timeline-scroll-tail", "0px");
  }

  // Every exit path routes through `finish()` so the failsafe is armed
  // exactly once, at the point this function is actually done with its
  // (already fully synchronous, by this point) pre-scroll work — see the
  // `armSuppressFailsafe` doc comment for why this must not happen any
  // earlier (issue #227 must-fix 2). `finish()` reads the LIVE suppression
  // state rather than a token captured at this call's own start (ふじ
  // review round 3 must-fix 1, ownership-transfer half): the caller
  // (the main scroll $effect) now guarantees only the CURRENT, non-stale
  // continuation ever reaches this function at all — but that continuation
  // may not be the one whose OWN `ensureIndexVisible` call armed the
  // active suppression (e.g. a rapid second jump whose target already sits
  // in the window the FIRST jump expanded, so ITS `ensureIndexVisible` was
  // a no-op). Arming whatever is live keeps that suppression's failsafe
  // running under whichever jump actually lands, instead of leaving it
  // orphaned because the jump that originally armed it got superseded
  // before reaching this point.
  async function scrollToTimelineEntry(targetKey: string): Promise<boolean> {
    const finish = (ok: boolean): boolean => {
      if (suppressBottomRevert) {
        armSuppressFailsafe(suppressGeneration);
      }
      return ok;
    };
    if (!logEl) return finish(false);
    const findEntry = (): HTMLElement | undefined => {
      const envelope = [...logEl!.querySelectorAll<HTMLElement>("[data-envelope-key]")].find(
        (candidate) => candidate.dataset.envelopeKey === targetKey,
      );
      // An envelope wrapper can start with a date divider when #174 expands
      // the render window. Land on the visible message body, not that wrapper:
      // the operator's timeline selection denotes the message itself.
      return envelope?.querySelector<HTMLElement>(".msg") ?? envelope;
    };
    const entry = findEntry();
    if (!entry) {
      // clear/reset can remove a previously selected target. Do not leave
      // its temporary scroll room behind on the next ordinary transcript.
      resetTimelineScrollTail();
      return finish(false);
    }

    // Start from natural content height. A previous near-tail target may have
    // left temporary padding in place; including it would under/over-estimate
    // the next target's needed tail.
    resetTimelineScrollTail();
    // `.log` is the offset parent (see its `position: relative` rule). Unlike
    // a bounding rect delta, offsetTop is in the scroll container's unscaled
    // layout coordinate space, so expandFrom's temporary scale cannot distort
    // the requested scroll position.
    const entryTop = entry.offsetTop;
    const desiredTop = Math.max(0, entryTop - TIMELINE_SCROLL_TOP_GAP_PX);
    const naturalMaxTop = Math.max(0, logEl.scrollHeight - logEl.clientHeight);
    // Existing content below the row already supplies some scroll range;
    // append only the shortfall rather than a whole viewport for every row.
    const tailPx = Math.max(0, desiredTop - naturalMaxTop);
    timelineScrollTailPx = tailPx;
    // Svelte の次の DOM flush を待たず、padding を即時反映して末尾行でも
    // scroll range を確保する。state も同時に更新するので以後の re-render
    // では同じ値が維持される。
    logEl.style.setProperty("--timeline-scroll-tail", `${tailPx}px`);
    const settledEntry = findEntry();
    if (!settledEntry) return finish(false);
    const top = Math.max(
      0,
      settledEntry.offsetTop - TIMELINE_SCROLL_TOP_GAP_PX,
    );
    holdLayout({ kind: "timeline", key: targetKey });
    layoutReadyGeneration = scrollEffectGeneration;
    flyTo(top);
    stickToBottom = false;
    scrollMemory.set(envelope.agent_id, {
      top, stick: false, frozenWindow,
      anchor: { key: targetKey, offset: rowFor(targetKey)!.offsetTop - top },
    });
    return finish(true);
  }

  // Pin-to-bottom intent: true while the operator is reading the tail of
  // the log, false once they scroll up to inspect earlier output. The
  // auto-scroll effect honours this so a reply landing mid-read no longer
  // yanks the viewport away. Initial true so an empty log starts pinned.
  let stickToBottom = $state(true);
  const STICK_THRESHOLD_PX = 8;

  // Per-agent scroll memory: the detail is reused across agents, so without
  // this the log's scroll position (and pin intent) would carry over to the
  // next agent. Keyed by agent_id, updated on every scroll and restored on
  // switch. Plain Map (not $state) — it is read/written imperatively, never
  // rendered. `scrollAgent` tracks which agent the log currently reflects so
  // the auto-scroll effect can tell a switch from a same-agent log update.
  // `frozenWindow` travels with top/stick (ふじ round-1 must-fix M2):
  // without it, switching back to an agent with >200 entries restores a raw
  // pixel `top` against a freshly-collapsed 200-entry window, which the
  // browser silently clamps to a smaller max scrollTop — landing near the
  // bottom instead of the remembered position.
  const scrollMemory = new Map<
    string,
    {
      top: number;
      anchor?: ReadingAnchor | undefined;
      stick: boolean;
      frozenWindow:
        | {
            start: number;
            mode: "reading-frozen" | "explicit-expanded";
            anchorLength: number;
          }
        | null;
    }
  >();
  let scrollAgent = untrack(() => envelope.agent_id);

  function handleLogScroll(): void {
    if (!logEl) return;
    if (layoutIntent?.flight) awaitScrollEnd();
    if (layoutIntent && operatorMoved(layoutIntent)) releaseToOperator(layoutIntent);
    // Our own writes are read like any other scroll: a jump the correction
    // lands at the end of the log follows later output.
    const distance = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight;
    stickToBottom = distance <= STICK_THRESHOLD_PX;
    if (stickToBottom) {
      // ふじ round-2 must-fix M1: only a reading-freeze (incidental — the
      // operator scrolled away to read, or jumped to a target) reverts to
      // the tail once they return to the bottom. An explicit "show all" is
      // a deliberate request and must not silently collapse back.
      //
      // issue #227: `suppressBottomRevert` masks the ONE spurious
      // "at the bottom" reading that CSS scroll anchoring produces right
      // after ensureIndexVisible expands the window for a pending jump
      // (see its doc comment) — without this, that reading collapses the
      // freeze before the jump's own smooth-scroll ever moves away from
      // the tail, evicting the target row mid-flight.
      if (frozenWindow?.mode === "reading-frozen" && !suppressBottomRevert) {
        frozenWindow = null;
      }
    } else {
      // A genuine (post-anchoring) departure from the bottom — the jump's
      // own scroll-anchoring race window, if any, has passed.
      clearSuppressBottomRevert();
      if (frozenWindow === null) {
        // ふじ round-1 must-fix M2 (2nd half): once the operator scrolls away
        // from the tail to read older entries, freeze the window at its
        // current boundary. Left dynamic, a streaming append would keep
        // advancing `effectiveWindowStart` and silently evict the very rows
        // they are reading, with no scroll compensation (unlike the explicit
        // showEarlierLogs expand, which does compensate).
        //
        // issue #228 R2: `frozenWindow.start` stores the raw `logs[]`
        // index, not the displayableLogs position `effectiveWindowStart`
        // itself is — translate via the entry actually sitting at that
        // position. `displayableLogs.length` (nothing displayable is at
        // or past the boundary) falls back to `logs.length`, an absolute
        // boundary past every entry — consistent with `hiddenLogCount`
        // reading 0 in that state (nothing is currently hidden by the
        // window boundary either).
        frozenWindow = {
          start: displayableLogs[effectiveWindowStart]?.absoluteIndex ?? logs.length,
          mode: "reading-frozen",
          anchorLength: logs.length,
        };
      }
    }
    // The pin resumes only at the end; resuming within the 8-px stick
    // distance would correct each small step back to the end.
    if (!layoutIntent && distance <= END_TOLERANCE_PX) {
      holdLayout({ kind: "pin" });
      layoutReadyGeneration = scrollEffectGeneration;
    }
    scrollMemory.set(envelope.agent_id, {
      top: logEl.scrollTop,
      anchor: readingAnchor(),
      stick: stickToBottom,
      frozenWindow,
    });
  }

  // Position the transcript after the log update. On a same-agent log update,
  // keep it pinned to the latest line IF the operator was already at the
  // bottom (stickToBottom). On an agent switch, restore that agent's
  // remembered scroll position instead (#…), defaulting an unseen agent to
  // the bottom. Bodies format and render their diagrams (#42) later; the
  // layout intent corrects the position as their heights change.
  $effect(() => {
    void logs.length;
    const agentId = envelope.agent_id;
    const switching = scrollAgent !== agentId;
    // ふじ round-1 must-fix M2: restore the incoming agent's remembered
    // window state BEFORE the timeline-target check below, so that check
    // (and scrollTop restoration further down) sees the right starting
    // point rather than a window still reflecting the outgoing agent. An
    // unseen agent (no memory) starts fresh (null = tail).
    const mem = switching ? scrollMemory.get(agentId) : undefined;
    // ふじ round-2 must-fix M2 / round-3 M1+S1: history clear/reset
    // (App.svelte onHistoryCleared / onHistoryReset) can SHRINK `logs` — or
    // replace it with a shorter transcript — either for the agent being
    // viewed live, or for an agent whose remembered `mem` we are about to
    // restore. A reading-freeze anchored to a `logs.length` that has since
    // DECREASED is stale even when its `start` still happens to be a valid
    // index (a shrink can reorganize content, not just truncate the tail),
    // so compare against `anchorLength` rather than only bounds-checking
    // `start`. `frozenWindow` is read via untrack: this effect must fire on
    // logs.length / agent_id changes only — reading it tracked made
    // showEarlierLogs's own state write re-trigger this effect too, firing
    // renderMermaidIn a second time for the same click (round-3 M2). An
    // explicit "show all" (start=0) is exempt: it stays valid at any
    // length, including 0.
    const candidateFrozenWindow = switching
      ? (mem?.frozenWindow ?? null)
      : untrack(() => frozenWindow);
    const shrinkInvalidated =
      candidateFrozenWindow !== null &&
      candidateFrozenWindow.mode === "reading-frozen" &&
      logs.length < candidateFrozenWindow.anchorLength;
    if (switching) {
      // A shrink-invalidated mem entry must not resurrect its stale
      // `stick`/`top` either (handled below via `effectiveMem`) — drop it
      // here so a LATER switch back cannot reuse the same stale data.
      if (shrinkInvalidated) scrollMemory.delete(agentId);
      frozenWindow = shrinkInvalidated ? null : candidateFrozenWindow;
      // issue #227 review: `suppressBottomRevert` is armed per-jump (see
      // ensureIndexVisible), not per-agent, and is never persisted into
      // scrollMemory — unlike every other transient flag this component
      // resets/restores on a switch (frozenWindow/stickToBottom above,
      // resumePickerAgentId, lastCcPerm). Left set across a switch, a
      // jump on the outgoing agent (and its now-irrelevant failsafe timer)
      // could mask a genuine reading-freeze revert on the incoming one.
      // `clearSuppressBottomRevert` also bumps the generation and cancels
      // the timer, so the outgoing arm's failsafe cannot fire later and
      // clobber whatever the incoming agent goes on to arm for itself.
      clearSuppressBottomRevert();
    } else if (shrinkInvalidated) {
      // ふじ round-4 must-fix M1: a shrink invalidates the WINDOW, but a
      // reading-freeze also carries a logical "not at the bottom" pin
      // (`stickToBottom`) that a length-only reset does not touch — left
      // false, no future append for this agent auto-follows, even though
      // the window looks like a fresh tail. Treat this exactly like the
      // switching path's `effectiveMem = undefined`: a shrink starts the
      // agent over, defaulting to pinned.
      frozenWindow = null;
      scrollMemory.delete(agentId);
      stickToBottom = true;
    } else if (
      candidateFrozenWindow !== null &&
      candidateFrozenWindow.mode === "reading-frozen" &&
      logs.length > candidateFrozenWindow.anchorLength
    ) {
      // ふじ round-4 should-fix S1: `anchorLength` is fixed at freeze time,
      // so a live "freeze at 1000 -> append to 1050 -> shrink to 1020"
      // sequence went undetected (1020 is still >= the ORIGINAL anchor
      // 1000, even though it IS a shrink from the 1050 this agent actually
      // reached). Refreshing the anchor on every legitimate append means
      // the next shrink check compares against the most recently confirmed
      // length, not the stale original one. This still cannot catch a
      // same-length (or grown) CONTENT replacement while this agent is not
      // being viewed — that would need a stable entry-key check at the
      // frozen boundary, not just a length count; accepted as a known gap
      // for the switching-restore path (see the `mem` comment above).
      frozenWindow = { ...candidateFrozenWindow, anchorLength: logs.length };
    }
    const timelineTarget = scrollToEntryKey;
    if (timelineTarget === null) {
      resetTimelineScrollTail();
      handledTimelineScrollTarget = null;
    }
    const timelineTargetPresent =
      timelineTarget !== null &&
      logs.some((entry) => conversationEntryKey(entry) === timelineTarget);
    if (timelineTarget !== null && !timelineTargetPresent) {
      // history clear/reset can replace a handled row with a same-length
      // transcript. Check membership, not only `logs.length`, so its old
      // tail padding cannot survive that replacement.
      resetTimelineScrollTail();
      handledTimelineScrollTarget = null;
    }
    const shouldScrollTimelineTarget =
      timelineTarget !== null &&
      timelineTargetPresent &&
      timelineTarget !== handledTimelineScrollTarget;
    if (shouldScrollTimelineTarget) {
      // #174: the target row must be in the rendered window before
      // scrollToTimelineEntry can find it via data-envelope-key. Expand
      // synchronously so Svelte flushes the wider window before the tick()
      // below queries the DOM. The return value (a suppression generation,
      // or null for a no-op) no longer needs threading through — `finish()`
      // inside scrollToTimelineEntry now arms whatever is live (see its own
      // doc comment).
      const targetIndex = logs.findIndex(
        (entry) => conversationEntryKey(entry) === timelineTarget,
      );
      ensureIndexVisible(targetIndex);
    }
    // Snapshot synchronously BEFORE the new logs commit: once Svelte renders
    // the new envelopes, scrollHeight grows and a fresh "at the bottom"
    // measurement no longer reflects the operator's prior intent. untrack
    // also prevents this effect from re-firing on every user scroll.
    let shouldStick = untrack(() => stickToBottom);
    let restoreTop: number | null = null;
    if (switching || shrinkInvalidated) holdLayout(null);
    if (switching) {
      scrollAgent = agentId;
      // Adopt the incoming agent's pin intent (unseen agent => bottom), and
      // restore its exact offset when it was parked away from the bottom.
      // Its window was already restored above, so a non-stick `mem.top`
      // lands inside a DOM sized to match (not silently clamped by a
      // freshly-collapsed 200-entry window — M2). ふじ round-3 M1: a
      // shrink-invalidated `mem` is treated as fully absent here too — its
      // `stick: false` predates the shrink and would otherwise stick around
      // forever, silently blocking auto-follow on every future arrival for
      // this agent even though the window itself was correctly reset.
      const effectiveMem = shrinkInvalidated ? undefined : mem;
      shouldStick = effectiveMem ? effectiveMem.stick : true;
      stickToBottom = shouldStick;
      restoreTop = effectiveMem && !effectiveMem.stick ? effectiveMem.top : null;
      if (effectiveMem?.anchor && !shouldStick) {
        holdLayout({ kind: "anchor", anchor: effectiveMem.anchor });
      }
    }
    // ふじ review round 3 must-fix 1: this specific effect run's identity.
    // Captured synchronously (before the async continuation below), so a
    // LATER effect run (a second rapid jump, or an agent switch) can bump
    // `scrollEffectGeneration` and make this continuation detect it is no
    // longer the latest — at both of its async resume points, before any
    // DOM mutation.
    if (shouldStick && !shouldScrollTimelineTarget) {
      holdLayout({ kind: "pin" });
    }
    const myScrollEffectGeneration = ++scrollEffectGeneration;
    void afterLogUpdate().then(async () => {
      if (!logEl) return;
      // A newer effect run has since superseded this one — its own
      // continuation (or none, if nothing is pending) owns whatever
      // scroll/window state is now current. Touching anything here would
      // silently overwrite a possibly-already-correct, newer landing with
      // stale data (ふじ probes 1+2). The animation frames below re-check.
      if (myScrollEffectGeneration !== scrollEffectGeneration) return;
      // #118: timeline click has an explicit reading target. Do this before
      // the ordinary pin/restore path so its smooth scroll cannot be
      // overwritten by the default "latest message" position. If history has
      // not arrived yet, leave the target pending; the next logs update tries
      // again with the same envelope identity.
      if (
        shouldScrollTimelineTarget &&
        timelineTarget !== null &&
        (await scrollToTimelineEntry(timelineTarget))
      ) {
        handledTimelineScrollTarget = timelineTarget;
        return;
      }
      if (restoreTop === null && !shouldStick) {
        layoutReadyGeneration = myScrollEffectGeneration;
        correctLayout();
        return;
      }
      // The composer reflows one frame late (e.g. stagedFiles clearing on
      // send), and an in-flow permission/question dock appearing or clearing
      // also resizes .log via flex. Double rAF lets layout settle before the
      // final scroll — otherwise scrollTop=scrollHeight lands a few pixels
      // short of the true bottom (the failure that prompted scrollIntoView
      // previously).
      await new Promise((r) => requestAnimationFrame(r));
      if (myScrollEffectGeneration !== scrollEffectGeneration) return;
      await new Promise((r) => requestAnimationFrame(r));
      if (!logEl) return;
      // Re-check: another effect run (and its own restore) could have
      // started during these two frames.
      if (myScrollEffectGeneration !== scrollEffectGeneration) return;
      logEl.scrollTop = restoreTop !== null ? restoreTop : logEl.scrollHeight;
      layoutReadyGeneration = myScrollEffectGeneration;
      correctLayout();
    });
  });

  // Clear a stale action error once the agent moves on.
  $effect(() => {
    void envelope.state;
    actionError = "";
  });

  async function run(action: () => Promise<void>): Promise<void> {
    actionError = "";
    try {
      await action();
    } catch (error) {
      actionError = error instanceof Error ? error.message : String(error);
    }
  }

  // Everything shown under the composer is decided here, so at most one
  // notice is ever rendered: a transient result first, else the unconfirmed
  // send of the agent on screen.
  type ComposerNotice = { kind: "error" | "unconfirmed"; text: string };
  const composerNotice = $derived.by<ComposerNotice | null>(() => {
    if (actionError !== "") return { kind: "error", text: actionError };
    if (unconfirmedAgents.has(envelope.agent_id)) {
      return { kind: "unconfirmed", text: msg().agentDetail.sendUnconfirmed };
    }
    return null;
  });

  // The only writers of unconfirmedAgents. Every composer submit (send,
  // /new, /clear, and the synchronous refusals) passes beginComposerSubmit.
  function beginComposerSubmit(agentId: string): void {
    if (unconfirmedAgents.has(agentId)) {
      const next = new Set(unconfirmedAgents);
      next.delete(agentId);
      unconfirmedAgents = next;
    }
    attachmentsLost = false;
    actionError = "";
  }

  function recordUnconfirmed(agentId: string): void {
    unconfirmedAgents = new Set([...unconfirmedAgents, agentId]);
  }

  function sendInstruction(event: SubmitEvent): void {
    event.preventDefault();
    const text = instruction.trim();
    // Either text or at least one staged file is required; both empty is
    // a no-op.
    if (!connection || (text === "" && stagedFiles.length === 0)) return;
    // Captured once: the component outlives an agent switch, and every
    // later step of this submit belongs to the agent it started on.
    const agentId = envelope.agent_id;
    const entries = stagedFiles;
    // Ctrl+Enter calls requestSubmit(), which ignores the disabled button,
    // so a pending send is refused here as well.
    if (uploading || sendingAgents.has(agentId)) return;
    beginComposerSubmit(agentId);
    // phase-17 17-8 (ADR-0036 F1): a first token of `/new`・`/clear`・`/reset`
    // (arguments are dropped) + no attachments + capability=on for the
    // requested mode → route to session_reset control event, not
    // send_instruction. Anything else falls through as normal.
    // A reserved token with staged attachments is refused: the CLI reads the
    // last text block as a slash command whatever precedes it, so sending it
    // would still reset the session, and intercepting it would silently drop
    // the attachments. Attachment presence is decided here (stagedFiles is
    // the caller's truth) and the helper is only asked about text +
    // capability.
    const reservedMode: SessionResetMode | null = reservedSessionResetMode(text);
    if (reservedMode !== null && stagedFiles.length > 0) {
      actionError = msg().agentDetail.resetWithAttachments;
      return;
    }
    const resetTarget =
      reservedMode === null
        ? null
        : shouldInterceptAsSessionReset(text, undefined, sessionCaps);
    if (resetTarget !== null) {
      void run(async () => {
        await connection!.sendSessionReset(agentId, resetTarget);
        instruction = "";
      });
      return;
    }
    // issue #381: capability unstamped/false/conditional-off for the
    // requested mode. Do not fall through to send_instruction — the server
    // rejects such a first token with the raw `reserved_session_command`
    // reason (agents_channel.ex), which would otherwise surface verbatim.
    if (reservedMode !== null) {
      actionError = msg().agentDetail.resetUnavailable({ command: text });
      return;
    }
    sendingAgents = new Set([...sendingAgents, agentId]);
    void run(async () => {
      // Force pin-to-bottom for the user's own send: even if they were
      // scrolled up reading earlier output, hitting send signals intent
      // to see their own line (and the agent's reply) land. The auto-
      // scroll $effect picks this up when the WS echo arrives.
      stickToBottom = true;
      const attachmentIds: string[] = [];
      if (entries.length > 0) {
        // Uploads run sequentially: parallel push would interleave many
        // attach_chunk frames in flight at once, which can exceed the
        // server's transport in-flight cap (file-upload spec). The
        // wall-clock cost is small for the 5 MB / 10-file phase ceiling.
        uploading = true;
        try {
          for (const entry of entries) {
            const uploadId = await connection.uploadFile(
              agentId,
              entry.file,
              (uploaded, total) => {
                entry.progress = uploaded / total;
              },
            );
            attachmentIds.push(uploadId);
          }
        } finally {
          uploading = false;
        }
      }
      try {
        const files = attachmentIds.length > 0 ? attachmentIds : undefined;
        pushedAgents.add(agentId);
        await connection.sendInstruction(agentId, text, files);
      } catch (error) {
        const reason = error instanceof Error ? error.message : undefined;
        // Not a failure: the server may have relayed it, so the text
        // stays and the notice asks the operator to check first.
        if (reason === INSTRUCTION_UNCONFIRMED) {
          recordUnconfirmed(agentId);
          return;
        }
        if (reason === INSTRUCTION_NOT_CONNECTED) {
          throw new Error(msg().agentDetail.sendNotConnected);
        }
        throw error;
      } finally {
        pushedAgents.delete(agentId);
      }
      instruction = "";
      stagedFiles = [];
      if (stagedFileInput !== null) stagedFileInput.value = "";
      // Scroll-to-bottom is handled by the logs-change $effect above:
      // when the server echoes the user envelope back, the effect sees
      // stickToBottom=true (forced at the start of this send) and runs
      // a layout-settled scrollTop assignment.
    }).finally(() => {
      // run() never rejects, so this always releases the lock.
      const next = new Set(sendingAgents);
      next.delete(agentId);
      sendingAgents = next;
    });
  }

  // Shared append path for the file picker AND the drop zone. A fresh
  // interaction clears any stale overflow error from a prior round so the
  // operator does not see a misleading message that no longer applies.
  // Append rather than replace, so successive picker opens / drops build
  // up one tray. The cap is the spec value; any overflow is dropped with
  // a hint so the operator knows not all were staged. The wrapper enforces
  // the same cap server-side and rejects with count_over.
  function addStagedFiles(picked: File[]): void {
    actionError = "";
    // Fail-closed on unsupported sessions (ADR-0034 F1/F3, task 15-15):
    // paste / drop can reach this without going through the disabled attach
    // button, so guard here at the single choke point instead of at each
    // entry. Silent drop when picked is empty (a no-op D&D) — only surface
    // the message when the operator actually tried to stage something.
    if (!attachmentsSupported) {
      if (picked.length > 0) {
        actionError = msg().agentDetail.attachmentsUnsupported;
      }
      return;
    }
    const allowed = attachmentTypes;
    const accepted = allowed === undefined
      ? picked
      : picked.filter((file) =>
        (allowsImageAttachments && file.type.startsWith("image/")) ||
        (allowsTextAttachments && (file.type.startsWith("text/") ||
          textAttachmentTypes.includes(file.type))),
      );
    const rejectedByType = picked.length - accepted.length;
    if (rejectedByType > 0) {
      actionError = imagesOnlyAttachments
        ? msg().agentDetail.attachmentsImagesOnly
        : msg().agentDetail.attachmentTypeUnsupported;
    }
    const next: StagedEntry[] = [...stagedFiles];
    let dropped = 0;
    for (const f of accepted) {
      if (next.length >= MAX_STAGED) {
        dropped++;
        continue;
      }
      next.push({ id: randomUUID(), file: f, progress: 0 });
    }
    stagedFiles = next;
    if (next.length > 0) attachmentsLost = false;
    if (dropped > 0) {
      actionError = msg().agentDetail.attachmentLimit({
        max: MAX_STAGED,
        dropped,
      });
    }
  }

  function onFilePicked(event: Event): void {
    const input = event.target as HTMLInputElement;
    addStagedFiles(Array.from(input.files ?? []));
    // The native input's FileList is consumed on read; clearing the
    // value here lets the operator re-pick the same file later if they
    // remove it with ✕ first.
    if (stagedFileInput !== null) stagedFileInput.value = "";
  }

  function removeStagedFile(index: number): void {
    stagedFiles = stagedFiles.filter((_, i) => i !== index);
  }

  // --- D&D drop zone (file-upload spec / ADR-0025 Stage C "i") --------------
  // Scoped to the composer area so a drop on one agent's transcript cannot
  // bleed across to another agent (the spec calls out "複数 agent 間で
  // 曖昧にならない"). The spec also says client は規範を持たない — so we do
  // Type restrictions are capability-derived in addStagedFiles(), so picker,
  // drop, and paste all share the same capability guard.
  let dropActive = $state(false);
  // dragenter / dragleave fire for every child crossing too, so a single
  // boolean would flicker. Counter pattern keeps the highlight stable
  // until the cursor truly leaves the composer.
  let dragDepth = 0;

  // dataTransfer.types is the standardised way to peek at the drag payload
  // BEFORE drop completes (browsers gate the files[] list until then for
  // security). "Files" indicates a file drag from the OS / another tab;
  // selecting text on the page also fires drag events, so we filter.
  function isFileDrag(event: DragEvent): boolean {
    const types = event.dataTransfer?.types;
    if (!types) return false;
    for (const t of types) if (t === "Files") return true;
    return false;
  }

  function onDragEnter(event: DragEvent): void {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    dragDepth++;
    dropActive = true;
  }

  function onDragLeave(event: DragEvent): void {
    if (dragDepth === 0) return;
    dragDepth--;
    if (dragDepth === 0) dropActive = false;
  }

  function onDragOver(event: DragEvent): void {
    if (!isFileDrag(event)) return;
    // preventDefault on dragover is what tells the browser this element
    // is a valid drop target — without it the drop never fires.
    event.preventDefault();
  }

  function onDrop(event: DragEvent): void {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    dragDepth = 0;
    dropActive = false;
    const picked = Array.from(event.dataTransfer?.files ?? []);
    if (picked.length === 0) return;
    addStagedFiles(picked);
  }

  // Paste handler for the instruction textarea (#86): screenshot / file
  // clipboard contents stage as attachments instead of pasting their text.
  // Discrimination rule (issue confirmed 2026-06-27): if clipboardData
  // carries any File (either clipboardData.files or items where
  // kind==='file'), intercept; otherwise let the browser's default paste
  // happen so normal text / rich-text paste keeps working.
  //
  // files-first / items-fallback (NOT union): Chrome on Windows publishes
  // the same image via BOTH files[] and items[] — often as multiple OS
  // clipboard formats (CF_BITMAP / CF_DIB / image/png) surfaced as separate
  // items entries. A union double-counts because getAsFile() returns a
  // fresh File instance per call, so identity-based dedup cannot collapse
  // them. Firefox image paste does the opposite (items only, files empty).
  // Prefer files when present; fall back to items only when files is empty.
  function onInstructionPaste(event: ClipboardEvent): void {
    const data = event.clipboardData;
    if (!data) return;
    const fromFiles = Array.from(data.files ?? []);
    const files: File[] = fromFiles.length > 0
      ? fromFiles
      : Array.from(data.items ?? [])
          .filter((item) => item.kind === "file")
          .map((item) => item.getAsFile())
          .filter((f): f is File => f !== null);
    if (files.length === 0) return;
    event.preventDefault();
    addStagedFiles(files);
  }

  // --- Slash command completion (#34) ---------------------------------------
  // Commands the SDK reported at session init, surfaced via ext. Viewers never
  // see the menu: #46 strips ext for non-operators, so slashCommands is empty.
  let slashTextarea = $state<HTMLTextAreaElement | null>(null);
  let slashIndex = $state(0);
  const slashCommands = $derived.by(() => {
    const raw = envelope.ext?.slash_commands;
    const engineCommands = Array.isArray(raw)
      ? raw.filter((c): c is string => typeof c === "string")
      : [];
    // phase-17 17-8 (ADR-0036 F5): merge kaoiro-local `/new`・`/clear`
    // into the completion pool only when the session advertises support
    // for that mode. Fail-closed on absent / false / conditional-off
    // sessions — the same rule as the send-time intercept, so what
    // appears in the menu matches what the intercept will actually take.
    const localCommands: string[] = [];
    for (const mode of ["new", "clear"] as const) {
      if (shouldInterceptAsSessionReset(`/${mode}`, undefined, sessionCaps) === mode) {
        localCommands.push(mode);
      }
    }
    // De-dupe against engine-reported commands (Claude reports "clear"
    // in its own slash pool; we let the kaoiro-local intercept take
    // precedence per ADR-0036 F5 by keeping our copy first).
    for (const cmd of engineCommands) {
      if (!localCommands.includes(cmd)) localCommands.push(cmd);
    }
    return localCommands;
  });
  // The command token being typed: "/" + non-space with no space yet. null
  // once a space is typed or the input does not start with "/".
  const slashQuery = $derived.by(() => {
    const m = /^\/(\S*)$/.exec(instruction);
    return m ? m[1] : null;
  });
  const slashMatches = $derived.by(() => {
    if (slashQuery === null || slashCommands.length === 0) return [];
    const q = slashQuery.toLowerCase();
    return slashCommands.filter((c) => c.toLowerCase().startsWith(q)).slice(0, 8);
  });
  // Escape dismisses the menu for the current query; retyping reopens it.
  let slashDismissed = $state<string | null>(null);
  const showSlash = $derived(
    slashMatches.length > 0 && slashDismissed !== slashQuery,
  );
  // Keep the highlight in range as the match set changes.
  $effect(() => {
    void slashMatches.length;
    slashIndex = 0;
  });

  function applySlash(command: string): void {
    instruction = `/${command} `;
    slashDismissed = null;
    slashTextarea?.focus();
  }

  // Multi-line input (#33): Enter inserts a newline; Ctrl/Cmd+Enter submits.
  // While the slash menu is open (#34), arrows/Tab/Enter/Escape drive it.
  function onInstructionKeydown(event: KeyboardEvent): void {
    if (showSlash) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        slashIndex = (slashIndex + 1) % slashMatches.length;
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        slashIndex =
          (slashIndex - 1 + slashMatches.length) % slashMatches.length;
        return;
      }
      if (
        event.key === "Tab" ||
        (event.key === "Enter" && !event.ctrlKey && !event.metaKey)
      ) {
        event.preventDefault();
        applySlash(slashMatches[slashIndex]);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        slashDismissed = slashQuery;
        return;
      }
    }
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      (event.currentTarget as HTMLTextAreaElement).form?.requestSubmit();
    }
  }

  // Scroll to and flash the partner of a tool block (#40): from a tool_use to
  // its tool_result and vice versa, matched by tool_use_id. ふじ round-1
  // must-fix S1: the partner can be outside the current render window
  // (#174) — expand to its absolute index (the same helper #118 uses)
  // before querying the DOM, or a partner beyond the window silently no-ops.
  async function jumpToTool(
    event: MouseEvent,
    id: string,
    fromKind: string,
  ): Promise<void> {
    event.preventDefault();
    event.stopPropagation(); // don't toggle the <details> we live inside
    if (!logEl) return;
    const el = logEl, agent = envelope.agent_id;
    const generation = ++scrollEffectGeneration;
    const toKind = fromKind === "tool_use" ? "tool_result" : "tool_use";
    const targetIndex = logs.findIndex((entry) => {
      const log = logOf(entry);
      return log?.tool_use_id === id && log?.kind === toKind;
    });
    const suppressGenerationForThisJump = ensureIndexVisible(targetIndex);
    await tick();
    if (logEl !== el || envelope.agent_id !== agent ||
      generation !== scrollEffectGeneration) return;
    // issue #227 must-fix 2: arm the failsafe only now, after the
    // (bounded, here — just one tick) pre-scroll async wait, not at
    // ensureIndexVisible's expansion time. Once, regardless of whether the
    // partner is actually found below — either way this jump attempt is
    // done with its own async work.
    if (suppressGenerationForThisJump !== null) {
      armSuppressFailsafe(suppressGenerationForThisJump);
    }
    if (!logEl) return;
    const target = logEl.querySelector<HTMLElement>(
      `[data-tuid="${CSS.escape(id)}"][data-kind="${toKind}"]`,
    );
    if (!target) return;
    const row = target.closest<HTMLElement>("[data-envelope-key]");
    const top = Math.max(0, Math.min(logEl.scrollHeight - logEl.clientHeight,
      target.offsetTop + target.offsetHeight / 2 - logEl.clientHeight / 2));
    holdLayout({ kind: "tool", key: id, toolKind: toKind });
    layoutReadyGeneration = generation;
    stickToBottom = false;
    flyTo(top);
    scrollMemory.set(agent, { top, stick: false, frozenWindow,
      anchor: row ? { key: row.dataset.envelopeKey!, offset: row.offsetTop - top }
        : undefined });
    target.classList.add("flash");
    setTimeout(() => target.classList.remove("flash"), 1000);
  }

  function decide(allow: boolean, remember = false, unseen = false): void {
    if (!connection || !permission || (allow && permission.truncated && !unseen)) return;
    void run(() =>
      connection.sendPermissionDecision(
        envelope.agent_id,
        permission.request_id,
        allow,
        ...(allow && remember && permission.remember
          ? [permission.remember.id] : []),
      ),
    );
  }

  // ESC-equivalent stop (#51): fire-and-forget to the wrapper. The button
  // is hidden when the agent is not running, so a stale click cannot happen
  // here; the wrapper still no-ops a stale interrupt on its end.
  function interrupt(): void {
    if (!connection || interrupting) return;
    void run(async () => {
      interrupting = true;
      try {
        await connection.sendInterrupt(envelope.agent_id);
      } finally {
        interrupting = false;
      }
    });
  }

  // Remove a disconnected agent (#14): destructive, so confirm first. On
  // success the server broadcasts agent_deleted; App drops it and this
  // detail falls back to the grid as its selected agent vanishes.
  function deleteAgent(): void {
    if (!connection || deleting) return;
    const ok = window.confirm(msg().agentDetail.deleteConfirm({ name }));
    if (!ok) return;
    void run(async () => {
      deleting = true;
      try {
        await connection.deleteAgent(envelope.agent_id);
      } finally {
        deleting = false;
      }
    });
  }

  // Terminate the wrapper (#22): the owning runner kills the process and the
  // agent goes disconnected. Warn first when it is mid-work; idle / your turn
  // / done are safe and skip the confirm.
  function stopAgent(): void {
    if (!connection || stopping) return;
    const endHeld = processHeld ? onTerminateHeld : undefined;
    const agentId = envelope.agent_id;
    if (!STOP_SAFE_STATES.has(envelope.state)) {
      // Use the LIVE state for the label so it matches the gate above; the
      // detail's `expression` is display-lagged (StatusQueue) and could name a
      // stale state in the warning.
      const liveLabel = expressionFor(envelope.state).label;
      const ok = window.confirm(
        endHeld !== undefined
          ? msg().app.terminateHeldConfirm({ name })
          : msg().agentDetail.terminateConfirm({ name, state: liveLabel }),
      );
      if (!ok) return;
    }
    void run(async () => {
      stopping = true;
      try {
        await (endHeld !== undefined
          ? endHeld(agentId)
          : connection.stop(agentId));
      } finally {
        stopping = false;
      }
    });
  }

  // Restart the wrapper (issue #176). Always confirmed, also when idle: it
  // ends the process and queued instructions are not replayed.
  function restartAgent(): void {
    const restart = onRestart;
    if (!restart) return;
    const agentId = envelope.agent_id;
    const target = name;
    const question = msg().agentDetail.restartConfirm({
      name: target,
      state: expressionFor(envelope.state).label,
    });
    const ok = window.confirm(
      restartUnconfirmed
        ? `${msg().agentDetail.restartRepeatWarning}\n\n${question}`
        : question,
    );
    if (!ok) return;
    void run(async () => {
      try {
        await restart(agentId);
      } catch (error) {
        const reason = error instanceof Error ? error.message : "error";
        // Named after the agent: the operator may have switched meanwhile.
        throw new Error(
          reason === RESTART_NOT_CONNECTED
            ? msg().agentDetail.restartNotConnected({ name: target })
            : msg().agentDetail.restartRefused({ name: target, reason }),
        );
      }
    });
  }

  // Restore a disconnected agent (#22, ADR-0014「復帰」): re-spawn the same
  // agent_id with resume from the server's session pointer. Non-destructive,
  // so no confirm.
  function restoreAgent(): void {
    if (!connection || restoring || !canRestore) return;
    void run(async () => {
      restoring = true;
      try {
        await connection.restore(envelope.agent_id);
      } finally {
        restoring = false;
      }
    });
  }

  // Swap the agent to a different session (ADR-0014, resume-swap). For a
  // live agent this cycles the wrapper — mid-work state is lost — so warn
  // first unless it's already idle/done/waiting_input (mirrors stopAgent's
  // gate). Disconnected has no work to lose; skip the confirm.
  function chooseResumeSession(sessionId: string): void {
    const agentId = envelope.agent_id;
    const valid = () => canResumeSession && canResume && resumePickerOpen &&
      envelope.agent_id === agentId && resumeCandidates.some(s => s.session_id === sessionId);
    if (!connection || resuming || !sessionId || !valid()) return;
    if (
      envelope.state !== "disconnected" &&
      !STOP_SAFE_STATES.has(envelope.state)
    ) {
      const liveLabel = expressionFor(envelope.state).label;
      const ok = window.confirm(
        msg().agentDetail.resumeConfirm({ name, state: liveLabel }),
      );
      if (!ok) return;
    }
    if (!valid()) return;
    resumePickerOpen = false;
    void run(async () => {
      resuming = true;
      try {
        await connection.resumeSession(envelope.agent_id, sessionId);
      } finally {
        resuming = false;
      }
    });
  }

  // Purge past-session reply lines (#48): destructive and irreversible, so
  // confirm first. No-op without a known current session_id (the button is
  // disabled then); the server keeps only that session's lines.
  function clearHistory(): void {
    if (!connection || !envelope.session_id) return;
    const ok = window.confirm(msg().agentDetail.clearHistoryConfirm);
    if (!ok) return;
    void run(() => connection.clearHistory(envelope.agent_id));
  }
</script>

{#snippet pinnedArea(placement: "head" | "main")}
  <AgentPinnedStatus
    {placement}
    gauges={hasCcStatus ? pinnedGauges : undefined}
    {statusLine}
    onOpenHistory={onOpenStatusLineHistory
      ? () => onOpenStatusLineHistory(envelope.agent_id)
      : undefined}
    expanded={pinnedExpanded}
    onToggleExpanded={() => (pinnedExpanded = !pinnedExpanded)}
  />
{/snippet}

{#snippet pinnedGauges()}
  <dl class="pinned-gauges">
    {#if contextUsageSupport === true}
      <!-- capability=true: adapter が stamp する意思あり。値到着で
           meter、未到着で「取得中」placeholder (ADR-0040 phase-21) -->
      <div class="cc-row">
        <dt>ctx</dt>
        <dd>
          {#if ctxPct === null}
            <span class="cc-pending">{msg().agentDetail.ctxLoading}</span>
          {:else}
            <div class="meter">
              <div class="meter-fill" style:width="{ctxPct}%"></div>
            </div>
            <span class="meter-val">
              <span class="ctx-meter-line">
                {msg().agentDetail.ctxWindow({ pct: ctxPct })}
                {#if ctxUsed !== null && ctxMax !== null}
                  <span class="meter-abs"
                    >({fmtTokens(ctxUsed)}/{fmtTokens(ctxMax)})</span>
                {/if}
              </span>
              {#if ctxUsed !== null && ctxBudgetPct !== null && ctxBudgetTokens !== null}
                <span class="ctx-meter-line">
                  {msg().agentDetail.ctxBudget({ pct: ctxBudgetPct })}
                  <span class="meter-abs"
                    >({fmtTokens(ctxUsed)}/{fmtTokens(ctxBudgetTokens)})</span>
                </span>
              {/if}
            </span>
          {/if}
        </dd>
      </div>
    {:else if contextUsageSupport === false}
      <!-- capability=false: adapter が非対応を宣言 (現状 Codex)。
           UI は engine 名を見ずこの capability だけで判定
           (ADR-0034 F3、ADR-0040) -->
      <div class="cc-row">
        <dt>ctx</dt>
        <dd>
          <span class="cc-pending">{msg().agentDetail.ctxUnsupported}</span>
        </dd>
      </div>
    {/if}
    <!-- undefined (absent field/caps): 旧 wrapper の rolling upgrade。
         ctx 行そのものを非表示にする — absent を「未対応」扱いにすると
         capability を知らない旧 wrapper で誤誘導になる (M-B) -->
    {#each ccRateRows as r (r.key)}
      <div class="cc-row">
        <dt>{r.label}</dt>
        <dd>
          {#if r.key === "seven_day" && r.pct === null && r.reset === null}
            <span class="cc-pending">{msg().agentDetail.rateNoData}</span>
          {:else}
            <div
              class="meter"
              data-status={r.status}
              title={r.reset ? msg().agentDetail.rateReset({ at: r.reset }) : undefined}
            >
              <div class="meter-fill" style:width="{r.pct ?? 0}%"></div>
            </div>
            <!-- Claude API は status="allowed" (安全圏) では utilization を
                 送らず reset 時刻と status のみを push することがある。
                 ヘビーユーザは reset 時刻を見て次の枠再開を計画するので、
                 hover tooltip ではなく inline に表示する。#154 で /usage
                 から utilization を補完するようになり pct が常時入るように
                 なったため、pct と reset は排他ではなく併記する(pct も
                 reset も無い真の未受信状態のみ "?" にフォールバック)。 -->
            <span class="meter-val">{rateValueLabel(r)}</span>
          {/if}
        </dd>
      </div>
    {/each}
  </dl>
{/snippet}

{#snippet who()}
  <span class="who-text">
    <span class="who-name">{name}</span>
    <!-- issue #2141: the bar says it while the status sheet is closed. This
         copy is for the eye; .who-ai-notice speaks it. -->
    <span class="who-ai" aria-hidden="true"
      title={msg().agentDetail.aiAgentNotice}>{msg().agentDetail.aiAgentLabel}</span>
  </span>
  <span class="who-face">
    <PersonaFace sprite={spriteUrl} variant={expression.variant}
      label={expression.label} size="chip"
      imgAltLabelled={!pinnedVisible} faceLabelled={!pinnedVisible} />
  </span>
{/snippet}

<section class="detail" data-state={expression.variant} in:expandFrom={{ origin }}>
  <div class="bar">
    <button class="back" onclick={onClose}>{msg().agentDetail.backToGrid}</button>
    {#if attention.length > 0}
      <button
        class="blindspot"
        data-tone={attentionTone}
        onclick={onClose}
        title={msg().agentDetail.attentionTitle}
      >
        {msg().agentDetail.attentionOthers({ count: attention.length })}
      </button>
    {/if}
    {#if pinnedVisible}
      <button
        type="button"
        class="who"
        aria-expanded={pinnedOpen}
        aria-controls="pinned-status-region-main"
        aria-label={msg().agentDetail.pinnedToggleAria({ name })}
        onclick={() => (pinnedOpen = !pinnedOpen)}
      >
        {@render who()}
        <span class="who-mark" aria-hidden="true">{pinnedOpen ? "▴" : "▾"}</span>
      </button>
    {:else}
      <div class="who">{@render who()}</div>
    {/if}
    <!-- At 939px and below, the one spoken copy: the sheet's copy is left
         out there, so opening the sheet does not say it twice. -->
    <span class="sr-only who-ai-notice">{msg().agentDetail.aiAgentNotice}</span>
  </div>

  <div class="body">
    <!-- tablet 幅以下では status がボトムシートへ退避する (ADR-0052 F2)。
         desktop では BottomSheet が display:contents になり、aside は従来
         どおり .body の左カラムとして並ぶ (DOM は全サイズ共通 — F6)。
         handle のバッジは blindspot と同じ「一覧へ戻す」を実行する (F3)。
         aside 以下の中身は既存インデントのまま (構造ラップの diff を
         最小に保つ — .status-scroll 導入時と同じ扱い)。 -->
    <BottomSheet
      mode="tablet"
      label={msg().agentDetail.statusSheetLabel}
      attentionCount={attention.length}
      {attentionTone}
      onAttention={onClose}
      pendingTone={sheetPendingTone}
    >
    <aside class="status">
      <header class="head">
        <div class="portrait">
          <!-- issue #232: wraps only the image, not `.lamp` beside it,
               mirroring AgentCard's separate persona-detail affordance.
               Unlike AgentCard, `.portrait` sits in plain flow (not
               inside another <button>), so this can be its own <button>
               directly instead of needing AgentCard's click-target
               dispatch workaround. -->
          <button
            type="button"
            class="portrait-open"
            onclick={personaId && onOpenPersonaDetail
              ? () => onOpenPersonaDetail(personaId)
              : undefined}
            disabled={!personaId || !onOpenPersonaDetail}
            aria-label={msg().agentDetail.personaDetailAria({ name })}
          >
            {#key display.shown}
              <PersonaFace
                sprite={spriteUrl}
                variant={expression.variant}
                label={expression.label}
                fatigued={fatigued}
                size="detail"
                imgAltLabelled={true}
                faceLabelled={true}
              />
            {/key}
          </button>
          {#if activeTaskCount > 0}
            <!-- 頭上リング (issue #170 follow-up, 2026-08-10 — マスター
                 指摘: AgentCard にはあるが AgentDetail には無かった。
                 実装は TaskRing.svelte(AgentCard と共有)。{#key} の外に
                 置き、state 遷移の影響を受けず単独で回り続ける。
                 .portrait は幅が可変(デスクトップは .status の flex 比率、
                 tablet 以下は max-width: 8rem)なので、軌道半径は rem
                 固定ではなく cqw で .portrait 自身の幅に追随させる(クロエ
                 2026-08-10、.portrait に container-type: inline-size を
                 付与)。cqw の比率換算は sprite 25cqw/9cqw(AgentCard の
                 2rem/8rem, 0.72rem/8rem をそのまま換算)、face
                 17.5cqw/6.3cqw(AgentCard の face は sprite とは別サイズ
                 の 5.4rem 要素なので、face 自身の寸法比 rx=1.35rem/5.4rem
                 =25%・ry=0.49rem/5.4rem≈9.074% を .portrait 幅の 70%
                 (AgentDetail の face 比率)に掛けて導出、ふじ round1
                 N1)。`cqw` は query container の CONTENT box 基準
                 (W3C css-contain-3 仕様 + 実 Chromium で実測検証済み、
                 2026-08-10)なので、PersonaFace.svelte の
                 `.portrait-sprite[data-size="detail"]`(width: 100%、
                 同じく content box 基準。issue #235 でこのファイルから
                 移設)と同じ基準で揃っており、上記比率換算
                 に border-box(padding 込み)とのズレは無い(クロエ
                 round2 で懸念提起 → 検証の結果、対応不要と判明)。

                 min(…, Xrem) キャップ (マスター実機確認 2026-08-10):
                 デスクトップは `.status` が幅可変(flex: 0 0 20%)なので
                 .portrait の実測幅が 8rem を大きく超えることがあり、cqw
                 だけだと軌道が AgentCard の想定サイズより肥大して
                 「グリッドへ戻る」ボタンにまで到達してしまうことを実機
                 確認で発見。AgentCard の絶対値(sprite: 2rem/0.72rem、
                 face: 1.35rem/0.49rem — 既に視認確認済みの既知良好サイズ)
                 を上限にキャップする: 8rem 以下の狭い .portrait では cqw
                 値の方が小さいので従来どおり比例縮小、8rem を超える
                 デスクトップでは rem 値で頭打ちになり AgentCard と同じ
                 絶対サイズに収まる。

                 それでもキャップ後の実測でわずかにはみ出しが残ったため
                 (.portrait の padding が AgentCard の .card ほど広くない
                 ため — 実測で .bar まで 2px しか余裕が無かった)、
                 topOffset="6%" で頭上退避のアンカーを AgentCard 既定の
                 -2% より下げ、リング全体を少し下(顔寄り)へシフトした
                 (顔に多少かかるのは許容、マスター了承済み)。1600px 幅の
                 実測(e2e T11)で .bar から box-shadow の 6px ブラー込みで
                 余裕を確認済み。

                 issue #231: 頂点がグリッド/カード上端に接して見えるため
                 1920x1080 で頂点を約 8px 下げる。TaskRing.svelte 側と
                 同じ理由で `%` 単独では .portrait の可変高さに応じて
                 px 換算が変わるため、`calc(6% + 8px)` の px 加算項で
                 6% の位置から一律 8px 下方向へシフトする。 -->
            <TaskRing
              faceOrbit={!spriteUrl}
              orbitRx={spriteUrl ? "min(25cqw, 2rem)" : "min(17.5cqw, 1.35rem)"}
              orbitRy={spriteUrl ? "min(9cqw, 0.72rem)" : "min(6.3cqw, 0.49rem)"}
              topOffset="calc(6% + 8px)"
              count={activeTaskCount}
            />
          {/if}
          <span class="lamp" title={expression.label}></span>
        </div>
        <div class="meta">
          <div class="name-row">
            <h2>{name}</h2>
            <!-- issue #2141: say next to the name that the agent is an AI. A
                 restored agent never passes through the launch dialog. -->
            <span class="ai-label">
              <span aria-hidden="true"
                title={msg().agentDetail.aiAgentNotice}>{msg().agentDetail.aiAgentLabel}</span>
              <span class="sr-only">{msg().agentDetail.aiAgentNotice}</span>
            </span>
            {#if onRename}
              <!-- issue #187 段階3 unit B: operator-only rename affordance.
                   `.cc-switchbox` reuses the model/effort/permission
                   switcher's popover shell + outside-click close (the
                   $effect above tracks renameMenuOpen alongside those
                   three). Undefined onRename (viewer session, or no
                   connection) drops this whole block — no DOM at all,
                   not just a disabled button (director's D16-mirroring
                   decision: viewer must not even see the affordance). -->
              <div class="cc-switchbox rename-switchbox">
                <button
                  type="button"
                  class="cc-switch rename-switch"
                  aria-haspopup="true"
                  aria-expanded={renameMenuOpen}
                  title={msg().agentDetail.renameTitle}
                  aria-label={msg().agentDetail.renameAria({ name })}
                  onclick={toggleRenameMenu}
                >✎</button>
                {#if renameMenuOpen}
                  <form class="rename-form" onsubmit={submitRename}>
                    <input
                      type="text"
                      bind:value={renameDraft}
                      aria-label={msg().agentDetail.renameInputAria({ name })}
                      disabled={renaming}
                    />
                    <button type="submit" disabled={renaming}>
                      {renaming ? msg().agentDetail.renaming : msg().agentDetail.rename}
                    </button>
                  </form>
                {/if}
              </div>
            {/if}
          </div>
          {#key display.shown}
            <p class="state">{expression.label}
              {#if envelope.ext?.compacting === true &&
                envelope.state !== "disconnected"}
                <span class="compacting">{msg().common.compacting}</span>
              {/if}
            </p>
          {/key}
          {#if disconnectText}<p class="disconnect-reason">{disconnectText}</p>{/if}
          <!-- name は h2 で既出なので、 id ペインは bare id のままにする
               (name(id) の二重表示は冗長)。一方 inter-agent bubble の peer
               は name(id) 表記でクリック可能、 spawn トーストも name(id)。 -->
          <p class="id">{envelope.agent_id}</p>
        </div>
        {#if pinnedVisible}
          <div class="pinned-slot pinned-slot-head">
            {@render pinnedArea("head")}
          </div>
        {/if}
      </header>

      <!-- Everything below the identity header scrolls inside .status-scroll so
           a too-tall left column scrolls in place instead of growing .detail
           and pushing the whole page (and the log/composer) up. The header
           above stays pinned. (Inner content is intentionally left at its
           original indentation to keep this a 2-line structural wrap.) -->
      <div class="status-scroll">
      <RunningTasks tasks={runningTasks} />
      {#if detailTabsShown}
        <div class="detail-tabs" role="tablist" aria-label={msg().agentDetail.detailTabsLabel}>
          {#each DETAIL_TABS as tab (tab)}
            <button
              type="button"
              role="tab"
              class="detail-tab"
              id={`agent-detail-tab-${tab}`}
              aria-selected={shownDetailTab === tab}
              aria-controls={`agent-detail-panel-${tab}`}
              tabindex={shownDetailTab === tab ? 0 : -1}
              onclick={() => selectDetailTab(tab)}
              onkeydown={onDetailTabKeydown}
            >
              {tab === "engine" ? msg().agentDetail.detailTabEngine : msg().agentDetail.detailTabKaoiro}
              {#if shownDetailTab !== tab && (tab === "engine" ? engineAttention : kaoiroAttention)}
                <span class="detail-tab-mark" aria-hidden="true">●</span>
                <span class="sr-only">{msg().agentDetail.detailTabNotice}</span>
              {/if}
            </button>
          {/each}
        </div>
      {/if}
      <!-- Both panels stay mounted and the inactive one is hidden, so open
           pickers and popovers keep their state across a tab switch. Without
           a connection there is no tab bar and both are shown. (Moved markup
           keeps its original indentation.) -->
      <div
        class="detail-panel"
        id="agent-detail-panel-engine"
        role={detailTabsShown ? "tabpanel" : undefined}
        aria-labelledby={detailTabsShown ? "agent-detail-tab-engine" : undefined}
        hidden={detailTabsShown && shownDetailTab !== "engine"}
      >
      {#if hasCcStatus}
        <!-- Claude Code status meta (#16): mirrors the local statusline's
             model / ctx / 5h / 7d segments for this agent. -->
        <dl class="cc">
          {#if connection || modelPrimary || isAccountDefault}
            <div class="cc-row">
              <dt>model</dt>
              <dd>
                <div class="cc-switchbox">
                  <span class="cc-model">
                    {#if pendingModel}pending:{" "}{/if}{#if modelPrimary}{modelPrimary}{#if resolvedModel && resolvedModel !== modelPrimary}<span class="cc-model-resolved">{resolvedModel}</span>{/if}{:else if isAccountDefault}{msg().agentDetail.accountDefault}{:else}<span class="cc-pending">{msg().agentDetail.modelPending}</span>{/if}
                  </span>
                  {#if connection && modelSwitchSupported && models.length > 0}
                    <button
                      type="button"
                      class="cc-switch"
                      aria-haspopup="listbox"
                      aria-expanded={modelMenuOpen}
                      title={msg().agentDetail.modelSwitchTitle}
                      onclick={toggleModelMenu}
                    >{msg().agentDetail.switchButton}</button>
                  {/if}
                  {#if connection && canOperate() && agentEngine === "claude-code"}
                    <button
                      type="button"
                      class="cc-refresh"
                      class:cc-refresh-error={modelsError}
                      aria-label={msg().agentDetail.modelsRefreshAria}
                      title={modelsError
                        ? msg().agentDetail.modelsRefreshFailingTitle
                        : msg().agentDetail.modelsRefreshTitle}
                      disabled={refreshingModels}
                      onclick={refreshModels}
                    >↻</button>
                  {/if}
                  {#if modelMenuOpen && canOperate() && modelSwitchSupported}
                    <div
                      class="switch-popover"
                      class:switch-popover-filter={modelFilterActive}
                    >
                      {#if modelFilterActive}
                        <input
                          type="search"
                          class="switch-filter"
                          bind:value={modelFilter}
                          bind:this={modelFilterInput}
                          aria-label={msg().agentDetail.modelFilter}
                          placeholder={msg().agentDetail.modelFilter}
                          onkeydown={(event) => {
                            // Escape stops here: the sheet must not see it.
                            if (event.key !== "Escape") return;
                            // During IME composition the key cancels the composition: keep
                            // the query and the menu, and keep it away from the sheet.
                            if (event.isComposing) {
                              event.stopPropagation();
                              return;
                            }
                            event.preventDefault();
                            if (modelFilter !== "") modelFilter = "";
                            else modelMenuOpen = false;
                          }}
                        />
                      {/if}
                      {#if modelFilterActive && filteredModels.length === 0}
                        <p class="switch-empty" role="status">
                          {msg().agentDetail.modelFilterEmpty}
                        </p>
                      {:else}
                        <ul
                          class="switch-menu"
                          role="listbox"
                          aria-label={msg().agentDetail.modelMenuAria}
                        >
                          {#each filteredModels as m (m.value)}
                            <li>
                              <button
                                type="button"
                                role="option"
                                aria-selected={activeModel?.value === m.value}
                                title={m.description}
                                onclick={() => chooseModel(m.value)}
                              >{m.display_name}{#if m.resolved_model}{" "}({m.value} → {m.resolved_model}){:else if m.value === "default" && m.display_name.toLowerCase() !== "default"}{" "}(default){/if}</button>
                            </li>
                          {/each}
                        </ul>
                      {/if}
                    </div>
                  {/if}
                </div>
                {#if isFallbackModel}
                  <span class="axes-hint">{msg().agentDetail.fallbackModelHint}</span>
                {/if}
              </dd>
            </div>
          {/if}
          {#if connection || effectiveEffort !== null || selectedEffort !== null || pendingEffort !== null}
            <!-- #109: display and switch capability are separated so a
                 non-switchable engine still shows its effective effort
                 read-only. Row renders when there is either an operator
                 (connection) or a value to show; the switch button is
                 gated by capability only. -->
            <div class="cc-row">
              <dt>effort</dt>
              <dd>
                <div class="cc-switchbox">
                  <span class="cc-model">
                    {pendingEffort ? `pending: ${pendingEffort}` : selectedEffort ?? effectiveEffort ?? msg().agentDetail.effortDefault}
                  </span>
                  {#if connection && effortSwitchSupported && effortLevels.length > 0}
                    <button
                      type="button"
                      class="cc-switch"
                      aria-haspopup="listbox"
                      aria-expanded={effortMenuOpen}
                      title={msg().agentDetail.effortSwitchTitle}
                      onclick={toggleEffortMenu}
                    >{msg().agentDetail.switchButton}</button>
                  {/if}
                  {#if effortMenuOpen && canOperate() && effortSwitchSupported}
                    <ul
                      class="switch-menu"
                      role="listbox"
                      aria-label={msg().agentDetail.effortMenuAria}
                    >
                      {#each effortLevels as level (level)}
                        <li>
                          <button
                            type="button"
                            role="option"
                            aria-selected={selectedEffort === level}
                            onclick={() => chooseEffort(level)}
                          >{level}</button>
                        </li>
                      {/each}
                    </ul>
                  {/if}
                </div>
                {#if connection && effortCatalogUnavailable}
                  <span class="axes-hint">{msg().agentDetail.effortCatalogHint}</span>
                {/if}
                {#if heldEffortRunning !== null}
                  <span class="axes-hint">{msg().agentDetail.heldEffortHint({ running: heldEffortRunning })}</span>
                {/if}
              </dd>
            </div>
          {/if}
          {#if shownSwitchNotice}
            <div class="cc-row switch-notice" class:error={shownSwitchNotice.tone === "error"}>
              <dt>switch</dt>
              <dd>{shownSwitchNotice.text}</dd>
            </div>
          {/if}
          {#if ccCwd}
            <div class="cc-row">
              <dt>{msg().agentDetail.executionCwd}</dt>
              <dd class="cc-cwd" title={ccCwd}>{ccCwd}</dd>
            </div>
          {/if}
          {#if shownRestoreCwd}
            <div class="cc-row">
              <dt>{msg().agentDetail.restoreCwd}</dt>
              <dd class="cc-cwd" title={shownRestoreCwd}>{shownRestoreCwd}</dd>
            </div>
          {/if}
          {#if agentEngine}
            <div class="cc-row">
              <dt>engine</dt>
              <dd>{agentEngine}</dd>
            </div>
          {/if}
          {#if envelope.ext?.permission_policy}
            <div class="cc-row"><dt>grok policy</dt><dd>
              <GrokPermissionPolicy policy={envelope.ext?.permission_policy} />
            </dd></div>
          {/if}
          {#if shownResumeDrift}
            <!-- ADR-0014 F1 addendum (phase-15 D8): resume drift warning.
                 Fires only on the resume path (fresh spawn omits the field
                 entirely; empty array means clean resume). One entry per
                 differing field, showing (prev → now). -->
            <div class="cc-row">
              <dt>resume</dt>
              <dd>
                <span
                  class="drift-badge"
                  title={msg().agentDetail.resumeDriftTitle}
                >
                  {#each shownResumeDrift as d (d.field)}
                    <span class="drift-entry">
                      {d.field}: {fmtDriftValue(d.prev)} → {fmtDriftValue(d.now)}
                    </span>
                  {/each}
                </span>
              </dd>
            </div>
          {/if}
          {#if permissionModeSwitchable && (ccPermissionMode || connection)}
            <!-- 作業意図 (mode, ADR-0033 F4 追補): the operator's intent
                 expressed as the Claude permission_mode enum. Codex /
                 Antigravity are launch-fixed (ADR-0033 F3, ADR-0057 F4c) so
                 no picker here; permissionModeSwitchable is value-driven off
                 permAxes.enforcement (ADR-0034 F3: never infer feature
                 availability from the engine name), so an engine the
                 dashboard has not been taught about still hides correctly
                 when it is launch-fixed. -->
            <div class="cc-row">
              <dt>{msg().agentDetail.workIntent}</dt>
              <dd>
                {#if connection}
                  <div class="cc-switchbox cc-perm-switchbox">
                    <button
                      type="button"
                      class="cc-switch cc-perm-switch"
                      aria-haspopup="listbox"
                      aria-expanded={permMenuOpen}
                      onclick={togglePermMenu}
                    >
                      {permLabel ?? msg().agentDetail.unconfirmed}
                      {#if permLabel !== null && isPermissionMode(permLabel)}
                        <span class="axes-hint">
                          {#if permLabel === "bypassPermissions"}
                            {msg().common.permissionModes[permLabel].slice(
                              0, -msg().common.permissionDanger.length,
                            )}<span class="mode-danger">{msg().common.permissionDanger}</span>
                          {:else}
                            {msg().common.permissionModes[permLabel]}
                          {/if}
                        </span>
                      {/if}
                    </button>
                    {#if permMenuOpen}
                      <ul
                        class="switch-menu mode-menu"
                        role="listbox"
                        aria-label={msg().agentDetail.permModeMenuAria}
                      >
                        {#each PERMISSION_MODE_VALUES as mode (mode)}
                          <li>
                            <button
                              type="button"
                              role="option"
                              aria-selected={permLabel === mode}
                              onclick={() => choosePermissionMode(mode)}
                            >
                              {mode}
                              <span class="axes-hint">
                                {#if mode === "bypassPermissions"}
                                  {msg().common.permissionModes[mode].slice(
                                    0, -msg().common.permissionDanger.length,
                                  )}<span class="mode-danger">{msg().common.permissionDanger}</span>
                                {:else}
                                  {msg().common.permissionModes[mode]}
                                {/if}
                              </span>
                            </button>
                          </li>
                        {/each}
                      </ul>
                    {/if}
                  </div>
                {:else}
                  {ccPermissionMode}
                  {#if ccPermissionMode !== null && isPermissionMode(ccPermissionMode)}
                    <span class="axes-hint">
                      {#if ccPermissionMode === "bypassPermissions"}
                            {msg().common.permissionModes[ccPermissionMode].slice(
                              0, -msg().common.permissionDanger.length,
                            )}<span class="mode-danger">{msg().common.permissionDanger}</span>
                          {:else}
                            {msg().common.permissionModes[ccPermissionMode]}
                          {/if}
                    </span>
                  {/if}
                {/if}
                <span class="axes-hint">{msg().common.permissionModeNote}</span>
              </dd>
            </div>
          {/if}
          {#if permAxes && !modeAxis}
            <!-- 実効書込範囲 (sandbox × approval, ADR-0033 F1/F4, ADR-0057
                 F4): engine-neutral two-axis posture. Codex approval is
                 host-fixed to "never" (ADR-0033 F3, tracked in
                 codex-exec-approval-upstream) so we badge it as such for
                 phase-15 D2 / task 15-11. Antigravity's sandbox axis is
                 advisory — wrapper argument inspection, not the OS — so a
                 permanent badge sits next to sandbox instead (ADR-0057 F4,
                 phase-34 A12). -->
            <div class="cc-row">
              <dt>{msg().agentDetail.effectiveWriteScope}</dt>
              <dd>
                <span class="axes-badge">
                  {msg().agentDetail.axisWrite({ sandbox: permAxes.sandbox })}{#if permAxes.enforcement === "advisory"}<span
                    class="axes-hostfixed"
                    title={msg().agentDetail.advisoryTitle}
                  > (advisory, wrapper enforced)</span>{/if} /
                  {msg().agentDetail.axisApproval({ approval: permAxes.approval })}{#if codexApprovalHostFixed}<span
                    class="axes-hostfixed"
                    title={msg().agentDetail.hostFixedTitle}
                  > (host-fixed)</span>{/if}
                </span>
              </dd>
            </div>
          {:else if permControl && !modeAxis}
            <!-- issue #305: ext.permission is absent while the sandbox is
                 unobserved, so that no unobserved value is presented as a
                 settled one. approval and enforcement are fixed contract
                 values that need no observation, so they keep coming from
                 the control constraints — an unknown sandbox is no reason
                 to also drop the certain fact that approval is host-fixed
                 to never (ADR-0033 F4). -->
            <div class="cc-row">
              <dt>{msg().agentDetail.effectiveWriteScope}</dt>
              <dd>
                <span class="axes-badge">
                  {msg().agentDetail.axisWrite({ sandbox: msg().agentDetail.unconfirmed })} / {msg().agentDetail.axisApproval({
                    approval: codexApprovalHostFixed
                      ? permControl.constraints.approval
                      : (permRequestView?.requested.approval ??
                        permControl.constraints.approval),
                  })}{#if codexApprovalHostFixed}<span
                    class="axes-hostfixed"
                    title={msg().agentDetail.hostFixedTitle}
                  > (host-fixed)</span>{/if}
                </span>
              </dd>
            </div>
            {#if permControl.status === "unknown" && permControl.last_effective}
              <div class="cc-row">
                <dt>{msg().agentDetail.pastObservation}</dt>
                <dd>
                  {msg().agentDetail.pastObservationNote({ revision: permControl.last_effective.revision })}
                  {msg().agentDetail.axisWrite({ sandbox: permControl.last_effective.permission.sandbox })} /
                  {msg().agentDetail.axisApproval({ approval: permControl.last_effective.permission.approval })} /
                  network_access: {permControl.last_effective.network_access}
                </dd>
              </div>
            {/if}
          {/if}
          {#if networkRowVisible}
            <!-- The Codex / Antigravity network axis (ADR-0033 F3,
                 ADR-0057 F4c, issue #114): network permission inside a
                 workspace-write sandbox, rendered as the raw boolean of
                 ext.effective.network_access. issue #305 keeps the row in
                 place before any observation and marks the value unknown
                 rather than dropping the row. -->
            <div class="cc-row">
              <dt>network_access</dt>
              <dd>{effectiveNetworkAccess ?? msg().agentDetail.unconfirmed}</dd>
            </div>
          {/if}
          {#if permissionPickerVisible}
            <!-- issue #305: the operator changes sandbox / network for the
                 NEXT execution. A running turn keeps the configuration it
                 captured, so the control stays usable while busy, and an
                 ack means "request saved" only — the effective badge above
                 is never moved from here. -->
            {#if sandboxPickerVisible}
              <div class="cc-row">
                <dt>{msg().agentDetail.sandboxChange}</dt>
                <dd>
                  <div class="cc-switchbox cc-perm-switchbox">
                    <button
                      type="button"
                      class="cc-switch cc-perm-switch"
                      aria-haspopup="listbox"
                      aria-expanded={sandboxMenuOpen}
                      onclick={() => (sandboxMenuOpen = !sandboxMenuOpen)}
                    >
                      {permRequestView?.requested.sandbox ?? msg().agentDetail.unconfirmed}
                      <span class="axes-hint"
                        >{sandboxCeiling !== null
                          ? msg().agentDetail.ceilingNextTurn({ ceiling: sandboxCeiling })
                          : msg().agentDetail.nextTurn}</span
                      >
                    </button>
                    {#if sandboxMenuOpen}
                      <ul
                        class="switch-menu"
                        role="listbox"
                        aria-label={msg().agentDetail.sandboxMenuAria}
                      >
                        {#each SELECTABLE_SANDBOX_VALUES as value (value)}
                          <li>
                            <button
                              type="button"
                              role="option"
                              aria-selected={permRequestView?.requested
                                .sandbox === value}
                              aria-disabled={sandboxOverCeiling(value)}
                              disabled={sandboxOverCeiling(value)}
                              onclick={() => sendPermission({ sandbox: value })}
                            >
                              {value}{#if sandboxOverCeiling(value)}<span
                                  class="axes-hint">{msg().agentDetail.overCeiling}</span
                                >{/if}
                            </button>
                          </li>
                        {/each}
                      </ul>
                    {/if}
                  </div>
                </dd>
              </div>
            {/if}
            {#if networkPickerVisible && permRequestView?.requested.sandbox === "workspace-write"}
              <!-- The raw network toggle only reaches the SDK for
                   workspace-write (ADR-0033 F3 addendum), so no control is
                   offered for the other sandboxes. -->
              <div class="cc-row">
                <dt>{msg().agentDetail.networkChange}</dt>
                <dd>
                  <button
                    type="button"
                    class="cc-switch"
                    aria-disabled={networkToggleOverCeiling}
                    disabled={networkToggleOverCeiling}
                    onclick={() =>
                      sendPermission({
                        network_access:
                          !permRequestView.requested.network_access,
                      })}
                  >
                    {permRequestView.requested.network_access
                      ? msg().agentDetail.networkDisable
                      : msg().agentDetail.networkEnable}{#if networkToggleOverCeiling}<span
                        class="axes-hint">{msg().agentDetail.overCeiling}</span
                      >{/if}
                  </button>
                  {#if networkCeiling !== null}<span class="axes-hint"
                      >{msg().agentDetail.networkCeiling({ enabled: networkCeiling })}</span
                    >{/if}
                </dd>
              </div>
            {/if}
            {#if approvalPickerVisible}
              <!-- issue #359: the antigravity approval axis. Options above the
                   launch ceiling are disabled and labelled, not hidden, so the
                   operator sees WHY the wider values are unavailable. The order
                   is SELECTABLE_APPROVAL_VALUES, kept in sync with the server's
                   @approval_values so the UI clamp and the server clamp agree. -->
              <div class="cc-row">
                <dt>{msg().agentDetail.approvalChange}</dt>
                <dd>
                  <div class="cc-switchbox cc-perm-switchbox">
                    <button
                      type="button"
                      class="cc-switch cc-perm-switch"
                      aria-haspopup="listbox"
                      aria-expanded={approvalMenuOpen}
                      onclick={() => (approvalMenuOpen = !approvalMenuOpen)}
                    >
                      {permRequestView?.requested.approval ?? msg().agentDetail.unconfirmed}
                      <span class="axes-hint"
                        >{msg().agentDetail.ceilingNextTurn({ ceiling: approvalCeiling ?? "" })}</span
                      >
                    </button>
                    {#if approvalMenuOpen}
                      <ul
                        class="switch-menu"
                        role="listbox"
                        aria-label={msg().agentDetail.approvalMenuAria}
                      >
                        {#each approvalChoices as value (value)}
                          <li>
                            <button
                              type="button"
                              role="option"
                              aria-selected={permRequestView?.requested
                                .approval === value}
                              aria-disabled={approvalOverCeiling(value)}
                              disabled={approvalOverCeiling(value)}
                              onclick={() => sendPermission({ approval: value })}
                            >
                              {value}{#if approvalOverCeiling(value)}<span
                                  class="axes-hint">{msg().agentDetail.overCeiling}</span
                                >{/if}
                            </button>
                          </li>
                        {/each}
                      </ul>
                    {/if}
                  </div>
                </dd>
              </div>
            {/if}
            {#if permRequestView !== null}
              <div class="cc-row">
                <dt>{msg().agentDetail.permissionRequest}</dt>
                <dd>
                  rev {permRequestView.revision} — {msg().agentDetail.permissionStatus[
                    permRequestView.status
                  ]}
                  <span class="axes-hint">
                    {#if permissionGate === null}
                      {msg().agentDetail.permissionRequested(axesOf(permRequestView.requested))}
                    {:else}
                      {msg().agentDetail.permissionRequestedUnknown}
                    {/if}
                  </span>
                  {#if permRequestView.reason}
                    <span class="axes-hint">{msg().agentDetail.permissionReason({ reason: permRequestView.reason })}</span>
                    {#if permRequestView.reason === "approval_policy_mismatch"}
                      <span class="axes-hint">{msg().agentDetail.codexApprovalConfigRecovery}</span>
                    {:else if permRequestView.status === "unknown" || permRequestView.reason === "policy_mismatch"}
                      <span class="axes-hint">{msg().agentDetail.reapplyHint}</span>
                    {/if}
                  {/if}
                  {#if permRequestView.rolledBackTo}
                    <span class="axes-hint">
                      {rolledBackText(permRequestView.rolledBackTo)}
                    </span>
                  {/if}
                </dd>
              </div>
            {/if}
            {#if shownPermError !== null}
              <div class="cc-row">
                <dt>{msg().agentDetail.permissionRequestError}</dt>
                <dd>{shownPermError}</dd>
              </div>
            {/if}
          {/if}
          {#if ccFastMode}
            <div class="cc-row">
              <dt>fast</dt>
              <dd>{ccFastMode}</dd>
            </div>
          {/if}
        </dl>
      {/if}

      {#if connection && canResumeSession}
        <!-- Swap to another session under the same cwd (ADR-0014,
             resume-swap): a live agent's cwd rides ext.cwd, so the picker
             only opens here. Inline candidate list (no modal) — same shape
             as the switch popovers above; disabled while a swap is in
             flight so a double-click cannot double-cycle the wrapper. -->
        <div class="resume-switch">
          <button
            type="button"
            class="resume-swap"
            disabled={resuming}
            aria-haspopup="listbox"
            aria-expanded={resumePickerOpen}
            title={msg().agentDetail.resumeSwapTitle}
            onclick={() => (resumePickerOpen = !resumePickerOpen)}
          >
            {resuming ? msg().agentDetail.resumeSwapping : msg().agentDetail.resumeSwap}
          </button>
          {#if resumePickerOpen}
            {#if external && history}<p class="note">{history.cwd}</p>{/if}
            <ul class="resume-menu" role="listbox" aria-label={msg().agentDetail.resumeMenuAria}>
              {#if resumeError}
                <li class="empty" role="alert">
                  {msg().agentDetail.resumeCandidatesFailedWith({ reason: resumeError })}
                </li>
              {:else if resumeCandidates.length === 0}
                <li class="empty">{msg().agentDetail.resumeNoCandidates}</li>
              {:else}
                {#each resumeCandidates as s (s.session_id)}
                  <li>
                    {#if canResume}
                    <button
                      type="button"
                      role="option"
                      aria-selected={envelope.session_id === s.session_id}
                      title={s.mtime ?? undefined}
                      onclick={() => chooseResumeSession(s.session_id)}
                    >
                      {s.summary ?? s.session_id}{s.mtime
                        ? ` — ${s.mtime}`
                        : ""}
                    </button>
                    {:else}
                      {s.summary ?? s.session_id}
                    {/if}
                  </li>
                {/each}
              {/if}
            </ul>
          {/if}
        </div>
      {/if}

      {#if onRestart && envelope.state !== "disconnected"}
        <button
          type="button"
          class="restart"
          disabled={restartPending}
          title={msg().agentDetail.restartTitle}
          onclick={restartAgent}
        >
          {restartPending ? msg().agentDetail.restarting : msg().agentDetail.restart}
        </button>
      {/if}
      {#if restartUnconfirmed}
        <!-- Not in the composer notice: that line is cleared by the state
             change a restart causes. Shown without the button as well. -->
        <p class="restart-unconfirmed" role="status">{msg().agentDetail.restartUnconfirmed}</p>
      {/if}
      {#if connection && operator && canStop}
        <!-- Terminate the wrapper (#22): left-pane bottom. Warns first when
             the agent is mid-work (stopAgent). -->
        <button
          type="button"
          class="terminate"
          disabled={stopping}
          title={msg().agentDetail.terminateTitle}
          onclick={stopAgent}
        >
          {stopping ? msg().agentDetail.terminating : msg().agentDetail.terminate}
        </button>
      {:else if connection && canRestore}
        <!-- Restore a disconnected agent (#22, ADR-0014): same slot as the
             terminate button (hidden once disconnected). Re-spawns the same
             agent_id with resume; the server fills cwd from its pointer. -->
        <button
          type="button"
          class="restore"
          disabled={restoring}
          title={msg().agentDetail.restoreTitle}
          onclick={restoreAgent}
        >
          {restoring ? msg().agentDetail.restoring : msg().agentDetail.restore}
        </button>
      {/if}
      {#if connection && operator && canDelete}
        <!-- Delete a disconnected agent (#14): next to restore, the other
             action on a disconnected agent (issue 1075). -->
        <button
          type="button"
          class="remove"
          onclick={deleteAgent}
          disabled={deleting}
          title={msg().agentDetail.deleteTitle}
        >
          <span class="remove-icon" aria-hidden="true">✕</span>
          {deleting ? msg().agentDetail.deleting : msg().agentDetail.delete}
        </button>
      {/if}
      </div>
      <div
        class="detail-panel"
        id="agent-detail-panel-kaoiro"
        role={detailTabsShown ? "tabpanel" : undefined}
        aria-labelledby={detailTabsShown ? "agent-detail-tab-kaoiro" : undefined}
        hidden={detailTabsShown && shownDetailTab !== "kaoiro"}
      >
      {#if onOpenSessionLifecycle}
        <button type="button" class="session-lifecycle-open" onclick={() => onOpenSessionLifecycle?.(envelope.agent_id)}>{msg().agentDetail.sessionHistory}</button>
      {/if}
      {#if policyStore}
        <DeliveryPolicyControl agentId={envelope.agent_id} view={own(policyStore.views, envelope.agent_id)}
          connected={policyConnected && envelope.state !== "disconnected"}
          available={policyStore.available} saving={own(policyStore.saving, envelope.agent_id)}
          reading={own(policyStore.reading, envelope.agent_id)}
          notice={own(policyStore.notices, envelope.agent_id)}
          generation={policyStore.generation}
          onChange={onDeliveryPolicyChange ? (policy) => onDeliveryPolicyChange?.(envelope.agent_id, policy) : undefined}
          onRefresh={onDeliveryPolicyRefresh ? () => onDeliveryPolicyRefresh?.(envelope.agent_id) : undefined} />
      {/if}
      {#if hasCcStatus}
        <dl class="cc">
          {#if wrapperBuildInfo}
            <div class="cc-row" data-testid="wrapper-build-info">
              <dt>wrapper</dt>
              <dd>
                {formatBuildIdentity("wrapper", {
                  version: wrapperBuildInfo.build_version,
                  channel: wrapperBuildInfo.build_channel,
                  revision: wrapperBuildInfo.build_revision,
                  branch: wrapperBuildInfo.build_branch ?? "unknown",
                })}
              </dd>
            </div>
          {/if}
          {#if shownDelivery}
            <div class="cc-row" data-testid="inter-agent-delivery-status">
              <dt>{msg().agentDetail.iaDelivery}</dt>
              <dd>
                {shownDelivery.acked_seq}/{shownDelivery.issued_seq}
                {#if shownDelivery.issued_seq > shownDelivery.acked_seq}
                  <span class="cc-pending" title={shownDelivery.pending_since}>
                    {msg().agentDetail.notDispatched}
                  </span>
                {/if}
                {#if shownDelivery.lost_count !== undefined}
                  <span>{msg().agentDetail.deliveryLost({ count: shownDelivery.lost_count })}</span>
                {/if}
                {#if shownDelivery.uncertain_count !== undefined}
                  <span title={shownDelivery.last_uncertain ? `seq ${shownDelivery.last_uncertain.delivery_seq}: ${shownDelivery.last_uncertain.reason}` : undefined}>
                    {msg().agentDetail.deliveryUncertain({ count: shownDelivery.uncertain_count })}
                  </span>
                {/if}
              </dd>
            </div>
          {/if}
        </dl>
      {/if}

      {#if connection && operator}
        <!-- Destructive (#48): purge the server-side reply log of past
             sessions, keeping only the current one. Disabled until the
             current session_id is known (nothing to scope the purge to). -->
        <button
          type="button"
          class="clear-history"
          disabled={!envelope.session_id}
          title={envelope.session_id
            ? msg().agentDetail.clearHistoryTitle
            : msg().agentDetail.clearHistoryDisabledTitle}
          onclick={clearHistory}
        >
          {msg().agentDetail.clearHistory}
        </button>
      {/if}
      </div>
      </div>
    </aside>
    </BottomSheet>

    <div class="main">
      {#if pinnedVisible}
        <div class="pinned-slot pinned-slot-main" class:closed={!pinnedOpen}>
          {@render pinnedArea("main")}
        </div>
      {/if}
      <div
        class="log"
        bind:this={logEl}
        onscroll={handleLogScroll}
        style={`--timeline-scroll-tail: ${timelineScrollTailPx}px;` +
          (ownsLayout ? " overflow-anchor: none" : "")}
      >
        {#if logs.length === 0}
          <p class="empty">{msg().agentDetail.logEmpty}</p>
        {/if}
        {#if hiddenLogCount > 0}
          <!-- #174: render window — only the tail is DOM'd by default. -->
          <button type="button" class="load-earlier" onclick={showEarlierLogs}>
            {msg().agentDetail.showEarlier({ count: hiddenLogCount })}
          </button>
        {/if}
        {#each visibleLogs as { env, absoluteIndex }, i (env.ts + ":" + (env.seq ?? absoluteIndex))}
          <!-- issue #228: `absoluteIndex` (raw `logs[]` position, used by
               findRetryContext below) now comes from displayableLogs
               itself. `displayIndex` (this row's position within
               displayableLogs) is the separate key dayDividers is built
               against — see displayableLogs/dayDividers' own comments. -->
          {@const displayIndex = effectiveWindowStart + i}
          {@const log = logOf(env)}
          {@const res = resultOf(env)}
          {@const iam = interAgentMessageOf(env)}
          {@const time = formatTime(env.ts)}
          {@const dateLabel = i === 0 ? formatDate(env.ts) : dayDividers.get(displayIndex)}
          <div
            class="transcript-entry"
            data-envelope-key={conversationEntryKey(env)}
          >
            {#if dateLabel}
              <div class="day-divider"><span>{dateLabel}</span></div>
            {/if}
            {#if env.type === "session_boundary"}
            <!-- phase-17 17-7 (ADR-0036 F3): session boundary marker. The
                 operator payload carries mode / request_id /
                 previous_session_id / to_session_id; the viewer sees only
                 mode (server sanitize in AgentsChannel.handle_out). Render
                 as a lightweight divider that makes the between-sessions
                 gap visible in the transcript. -->
            {@const bpayload = (env.payload ?? {}) as {
              mode?: string;
              previous_session_id?: string;
              to_session_id?: string | null;
              request_id?: string;
            }}
            <div class="session-boundary">
              <span class="label"
                >── {bpayload.mode === "clear"
                  ? msg().agentDetail.sessionBoundaryClear
                  : msg().agentDetail.sessionBoundaryNew} ──</span>
              {#if bpayload.request_id}
                <span
                  class="marker-ids"
                  title={`request_id: ${bpayload.request_id}\nfrom: ${
                    bpayload.previous_session_id ?? "(none)"
                  }\nto: ${bpayload.to_session_id ?? "(pending)"}`}
                >
                  {bpayload.request_id.slice(0, 8)}
                </span>
              {/if}
              <time class="ts" datetime={env.ts}>{time}</time>
            </div>
          {:else if iam}
            <!-- inter_agent_message (docs/architecture/inter-agent-messaging.md): the same
                 envelope rides on both sender and receiver transcripts; the
                 direction is decided here against the viewer's selected agent.
                 Body is untrusted text — render through DOMPurify (#30) via
                 renderMarkdown so a malicious agent cannot inject HTML.
                 outgoing=true → 自分が送った side (ピンク tone);
                 outgoing=false → ピアから受け取った side (紫 tone). -->
            {@const outgoing = env.agent_id === envelope.agent_id}
            {@const peer = outgoing ? iam.to : env.agent_id}
            {@const peerLabel = formatAgentLabel(agents, peer, directory)}
            {@const peerState = own(agents, peer)?.state ?? "disconnected"}
            {@const peerPersona = peer === "server" ? undefined : personaForAgent(peer, agents, directory)}
            {@const peerExpression = expressionFor(peerState)}
            {@const peerSprite = peer === "server"
              ? null
              : spriteUrlFor(manifest, peerPersona?.sprite_set, peerState)}
            <div
              class="msg inter-agent"
              class:outgoing
              class:incoming={!outgoing}
              data-kind={iam.kind}
              data-cid={iam.conversation_id}
            >
              <p class="inter-agent-head">
                {#if outgoing}
                  <span class="arrow" aria-hidden="true">→</span>
                  to
                {:else}
                  <span class="arrow" aria-hidden="true">←</span>
                  from
                {/if}
                {#if onSelectAgent && peer !== "server"}
                  <button
                    type="button"
                    class="peer-link"
                    title={msg().agentDetail.openPeerDetailTitle({ peer })}
                    onclick={() => onSelectAgent?.(peer)}
                  >
                    <span
                      class="peer-portrait"
                      data-state={peerExpression.variant}
                      aria-hidden="true"
                    >
                      <PersonaFace
                        sprite={peerSprite}
                        variant={peerExpression.variant}
                        label={peerExpression.label}
                        size="timeline"
                        imgAltLabelled={false}
                        faceLabelled={true}
                      />
                    </span>
                    {peerLabel}
                  </button>
                {:else if peer !== "server"}
                  <code class="peer-static">
                    <span
                      class="peer-portrait"
                      data-state={peerExpression.variant}
                      aria-hidden="true"
                    >
                      <PersonaFace
                        sprite={peerSprite}
                        variant={peerExpression.variant}
                        label={peerExpression.label}
                        size="timeline"
                        imgAltLabelled={false}
                        faceLabelled={true}
                      />
                    </span>
                    {peerLabel}
                  </code>
                {:else}
                  <code>{peerLabel}</code>
                {/if}
                <span class="kind">{iam.kind}</span>
                <span class="cid" title="conversation_id">cid:{iam.conversation_id.slice(0, 8)}</span>
                <span class="turn">t{iam.turn_number}</span>
                {#if operator}
                  <DeliveryBadge delivery={messageDelivery(env)} />
                {/if}
              </p>
              <AsyncMarkdown text={iam.body} scope={envelope.agent_id}
                onlayout={scheduleLayoutCorrection} />
              <time class="ts" datetime={env.ts}>{time}</time>
            </div>
          {:else if log?.kind === "user"}
            <!-- Untrusted: AsyncMarkdown sanitizes via DOMPurify (#30). -->
            <div class="msg user">
              <AsyncMarkdown text={log.text ?? ""} scope={envelope.agent_id}
                onlayout={scheduleLayoutCorrection} />
              <time class="ts" datetime={env.ts}>{time}</time>
            </div>
          {:else if log?.kind === "assistant"}
            <!-- Untrusted: AsyncMarkdown sanitizes via DOMPurify (#30). -->
            <div class="msg assistant">
              <AsyncMarkdown text={log.text ?? ""} scope={envelope.agent_id}
                onlayout={scheduleLayoutCorrection} />
              <time class="ts" datetime={env.ts}>{time}</time>
            </div>
          {:else if log?.kind === "system"}
            <!-- Session-level event observed by the wrapper (phase-28 A1 /
                 #158): context compaction, conversation reset. Wrapper-
                 authored text, so plain-text rendering — no markdown. -->
            <p class="sysline">
              {log.text ?? ""}
              <time class="ts" datetime={env.ts}>{time}</time>
            </p>
          {:else if log?.kind === "tool_use"}
            {@const tuid = log.tool_use_id}
            <details
              class="tool"
              class:linked={hoveredTool !== null && hoveredTool === tuid}
              data-tuid={tuid ?? ""}
              data-kind="tool_use"
              onmouseenter={() => (hoveredTool = tuid ?? null)}
              onmouseleave={() => (hoveredTool = null)}
            >
              <summary
                >{msg().agentDetail.toolCall({ name: log.tool_name ?? "" })}
                {#if tuid}
                  <button
                    type="button"
                    class="tlink"
                    title={msg().agentDetail.toolResultLinkTitle}
                    onclick={(e) => jumpToTool(e, tuid, "tool_use")}
                    >🔗{tuid.slice(-4)}</button>
                {/if}
                <time class="ts" datetime={env.ts}>{time}</time></summary>
              <pre>{JSON.stringify(log.input ?? {}, null, 2)}{log.truncated
                  ? msg().agentDetail.toolInputTruncated
                  : ""}</pre>
            </details>
          {:else if log?.kind === "tool_result"}
            {@const tuid = log.tool_use_id}
            <details
              class="tool"
              class:linked={hoveredTool !== null && hoveredTool === tuid}
              data-tuid={tuid ?? ""}
              data-kind="tool_result"
              onmouseenter={() => (hoveredTool = tuid ?? null)}
              onmouseleave={() => (hoveredTool = null)}
            >
              <summary
                >{msg().agentDetail.toolResult({ name: log.tool_name ?? "tool" })}
                {#if tuid}
                  <button
                    type="button"
                    class="tlink"
                    title={msg().agentDetail.toolCallLinkTitle}
                    onclick={(e) => jumpToTool(e, tuid, "tool_result")}
                    >🔗{tuid.slice(-4)}</button>
                {/if}
                <time class="ts" datetime={env.ts}>{time}</time></summary>
              <pre>{log.output ?? ""}{log.truncated ? msg().agentDetail.toolOutputTruncated : ""}</pre>
            </details>
          {:else if res}
            {@const cost = costUsd(env)}
            {@const errLabel = res.is_error
              ? errorSubtypeLabel(res.error_subtype)
              : null}
            {@const retry = res.is_error
              ? findRetryContext(logs, absoluteIndex)
              : null}
            {@const retryText = retry?.prompt ?? null}
            {@const canRetry =
              retryText !== null && !retryText.startsWith("/") && !!connection}
            {@const sentInTurn = canRetry ? (retry?.sent ?? 0) : 0}
            <!-- The reply text already shows as the final assistant log; the
                 result only marks the turn boundary, not a duplicate (#29).
                 On error, issue #123: subtype label (max_turns 等) と SDK 由来
                 detail (errors[] / stop_reason) を併記して原因特定を可能に。
                 issue #287: error_summary (wrapper 定型文、認証切れ等) が
                 あれば errLabel より優先して表示 — こはく裁定。
                 issue #124: 直前の user プロンプトを findRetryContext で
                 拾って再送ボタンを表示 (slash command と null は button 非表示)。 -->
            <p class="turn-end" class:error={res.is_error}>
              {res.is_error
                ? res.error_summary
                  ? msg().agentDetail.turnEndError({ detail: res.error_summary })
                  : errLabel
                    ? msg().agentDetail.turnEndError({ detail: errLabel })
                    : msg().agentDetail.turnEndErrorPlain
                : res.is_error === false &&
                    env.ext?.grok_permission_rejected === true
                  ? msg().agentDetail.turnEndPermissionRejected
                  : msg().agentDetail.turnEndDone}
              {#if cost !== null}
                <span
                  class="cost"
                  title={msg().agentDetail.costTitle}
                  >{msg().agentDetail.costTotal({ amount: cost.toFixed(4) })}</span>
              {/if}
              {#if operator && canRetry && retryText !== null && sentInTurn === 0}
                {@const entryKey = conversationEntryKey(env)}
                {@const isRetrying = retryingKeys.has(entryKey)}
                <button
                  type="button"
                  class="retry"
                  disabled={isRetrying}
                  title={msg().agentDetail.retryTitle}
                  onclick={() => {
                    void retryPrompt(entryKey, env.agent_id, retryText);
                  }}>{isRetrying ? msg().agentDetail.retrying : msg().agentDetail.retry}</button>
              {/if}
              <time class="ts" datetime={env.ts}>{time}</time>
            </p>
            {#if sentInTurn > 0}
              <!-- issue #1394: resending the prompt would send these
                   messages again, so this line replaces the retry button. -->
              <p class="turn-end-hint">{msg().agentDetail.turnEndSent({ count: sentInTurn })}</p>
            {/if}
            {#if res.is_error && res.recovery_hint}
              <!-- issue #287: recovery action for error_code (closed
                   wrapper-owned text, e.g. "re-authenticate on the host"). -->
              <p class="turn-end-hint">{res.recovery_hint}</p>
            {/if}
            {#if res.is_error && res.error_detail}
              <!-- issue #287: raw SDK detail is now the expandable
                   secondary view — error_summary above (when present) is
                   the primary line, per protocol.md's display-priority
                   note. -->
              <details class="turn-end-detail">
                <summary>{msg().agentDetail.errorDetail}</summary>
                <p>{res.error_detail}</p>
              </details>
            {/if}
            {/if}
          </div>
        {/each}
      </div>

      {#if connection}
        {#if operator && canInterrupt}
          <!-- ESC equivalent (#51, ADR-0020). One-click, fire-and-forget;
               the agent's own state change is the visible confirmation. -->
          <button
            type="button"
            class="interrupt"
            onclick={interrupt}
            disabled={interrupting}
            title={msg().agentDetail.interruptTitle}
          >
            <span class="interrupt-icon" aria-hidden="true">■</span>
            {interrupting ? msg().agentDetail.interrupting : msg().agentDetail.interrupt}
          </button>
        {/if}

        {#if permission}
          <!-- Permission dock (#46): sits in-flow between the transcript and
               the composer, pushing the log up rather than overlaying it, so
               the context stays visible while the operator decides. Collapses
               to a one-line bar to reclaim log height when needed. -->
          {@const offer = permission.remember}
          {@const copy = msg().agentDetail.remember}
          {#if permMinimized}
            <button
              type="button"
              class="dock-bar dock-bar-perm"
              title={msg().agentDetail.permissionExpandTitle}
              onclick={() => (permMinimized = false)}
            >
              <span class="dock-bar-lamp"></span>
              {msg().agentDetail.permissionWaiting}
            </button>
          {:else}
            <div class="permission-dock">
              <!-- .dock-min lives OUTSIDE .permission-scroll (same shell +
                   scroll-child shape as the question dock) so the short
                   height cap (31-8) can scroll the content without carrying
                   the minimize button out of view. -->
              <button
                class="dock-min"
                type="button"
                title={msg().agentDetail.minimizeTitle}
                aria-label={msg().agentDetail.permissionMinimizeAria}
                onclick={() => (permMinimized = true)}></button>
              <div class="permission-scroll">
                <p class="permission-tool">
                  {msg().agentDetail.permissionAskBefore}<code>{permission.tool_name}</code>{msg().agentDetail.permissionAskAfter}
                </p>
                {#key shownRequest}
                  <ShownRequest>
                    {#snippet children(shown)}
                      {#if permission.tool_name.startsWith("codex:")}
                        <p class="permission-note">
                          {msg().agentDetail.codexDenyNote({
                            minutes:
                              typeof permission.input?.inactivity_limit_ms === "number"
                                ? Math.round(permission.input.inactivity_limit_ms / 60_000)
                                : null,
                          })}
                        </p>
                      {/if}
                      {#if permission.input}
                        <!-- Open by default: the input carries the actual command
                             or path being approved, so it must be readable before
                             the operator presses 許可. -->
                        <details open>
                          <summary>input</summary>
                          <pre>{JSON.stringify(permission.input, null, 2)}</pre>
                        </details>
                      {/if}
                      {#if permission.truncated}
                        <p class="permission-blocked">{msg().agentDetail.permissionInputTruncated}</p>
                        <label class="permission-unseen">
                          <input type="checkbox" bind:checked={shown.unseen} />
                          {msg().agentDetail.permissionAllowUnseen}
                        </label>
                      {/if}
                      {#if offer}
                        <div class="remember">
                          <label>
                            <input type="checkbox" bind:checked={shown.remember}
                              aria-describedby={rememberDescription} />
                            {copy.label}
                          </label>
                          <div id={rememberDescription}>
                            <p>{copy.agents}</p>
                            <p>{copy.items}</p>
                            {#if offer.allows.some(item => item.tool === "Bash")}
                              <p>{copy.monitor}</p>
                              <p>{copy.input}</p>
                            {/if}
                            <ul>
                              {#each offer.allows as item}
                                {#if item.match === "any"}
                                  <li>{copy.any}</li>
                                {:else}
                                  {@const parts = copy[item.match]}
                                  <li>{parts[0]}<code>{item.value}</code>{parts[1]}</li>
                                {/if}
                              {/each}
                            </ul>
                          </div>
                        </div>
                      {/if}
                      <div class="permission-actions">
                        <button class="allow" disabled={permission.truncated && !shown.unseen}
                          aria-disabled={(permission.truncated && !shown.unseen) || !shown.ready}
                          onclick={() => shown.allow(() => decide(true, shown.remember, shown.unseen))}
                          >{offer && shown.remember
                            ? copy.allow : msg().agentDetail.allow}</button>
                        <button class="deny" onclick={() => decide(false)}>{msg().agentDetail.deny}</button>
                      </div>
                    {/snippet}
                  </ShownRequest>
                {/key}
              </div>
            </div>
          {/if}
        {:else if codexPermissionGateRecovery}
          {#if permMinimized}
            <button
              type="button"
              class="dock-bar dock-bar-perm"
              title={msg().agentDetail.codexRecoveryExpandTitle}
              onclick={() => (permMinimized = false)}
            >
              <span class="dock-bar-lamp"></span>
              {msg().agentDetail.codexRecoveryWaiting}
            </button>
          {:else}
            <div class="permission-dock">
              <button
                class="dock-min"
                type="button"
                title={msg().agentDetail.minimizeTitle}
                aria-label={msg().agentDetail.codexRecoveryMinimizeAria}
                onclick={() => (permMinimized = true)}></button>
              <div class="permission-scroll">
                <p class="permission-tool">
                  {msg().agentDetail.codexGateStopped}
                </p>
                <p class="permission-note">
                  rev {codexPermissionGateRecovery.revision}: {codexPermissionGateRecovery.reason ?? "permission_gate_blocked"}
                </p>
                <p class="permission-note">
                  {#if codexPermissionGateRecovery.reason === "approval_policy_mismatch"}
                    {msg().agentDetail.codexApprovalConfigRecovery}
                  {:else}
                    {msg().agentDetail.codexGateReapplyHint}
                  {/if}
                </p>
                <div class="permission-actions">
                  <button class="allow" onclick={retryPermissionGate}>
                    {msg().agentDetail.reapplySame}
                  </button>
                </div>
              </div>
            </div>
          {/if}
        {:else if permissionGateRecovery}
          <div class="permission-dock permission-gate-dock">
            <p class="permission-tool">{msg().agentDetail.gateStopped}</p>
            <p class="permission-note">
              rev {permissionGateRecovery.revision}: {permissionGateRecovery.reason}{permissionGateRecovery.step === undefined ? "" : ` (${permissionGateRecovery.step})`}
            </p>
            <p class="permission-note">
              {permissionGateGuidance(permissionGateRecovery, permissionGateCanReselect)}
            </p>
          </div>
        {/if}

        {#if question && dialogAvailability !== "unsupported"}
          <!-- Question dock (#78, ADR-0027): AskUserQuestion's structured
               choices — radios for single-select, checkboxes for multiSelect,
               plus a free-text "Other" per question. In-flow like the
               permission dock, so it pushes the log up instead of overlaying
               it; scrolls internally when the choices are tall, and collapses
               to a one-line bar to reclaim log height when needed.
               Guarded by session_capabilities.supports_user_input_dialog,
               or by the server's list while that key is absent
               (ADR-0034 F1/F3, phase-15 15-16): defensive — the adapter
               should not have stamped a pending_question if dialog is
               unsupported, but we drop the dock rather than render an
               unusable UI if it did. -->
          {#if questionMinimized}
            <button
              type="button"
              class="dock-bar dock-bar-question"
              title={msg().agentDetail.questionExpandTitle}
              onclick={() => (questionMinimized = false)}
            >
              <span class="dock-bar-lamp"></span>
              {msg().agentDetail.questionWaiting}
            </button>
          {:else}
            <div class="question-dock">
              <!-- .dock-min lives OUTSIDE .question-scroll so the scrollable
                   choices do not carry the minimize button out of view when a
                   tall AskUserQuestion overflows the cap. -->
              <button
                class="dock-min"
                type="button"
                title={msg().agentDetail.minimizeTitle}
                aria-label={msg().agentDetail.questionMinimizeAria}
                onclick={() => (questionMinimized = true)}></button>
              <div class="question-scroll">
                <p class="question-title">{msg().agentDetail.questionTitle}</p>
                {#each question.questions as q, i (i)}
                  <fieldset class="question-item">
                    <legend>{q.header}</legend>
                    <p class="question-q">{q.question}</p>
                    {#each q.options as opt (opt.label)}
                      <label class="question-option">
                        {#if q.multiSelect}
                          <input
                            type="checkbox"
                            checked={qPicks[i]?.includes(opt.label) ?? false}
                            onchange={(e) =>
                              toggleMulti(i, opt.label, e.currentTarget.checked)}
                          />
                        {:else}
                          <input
                            type="radio"
                            name={`q-${i}`}
                            checked={qPicks[i]?.[0] === opt.label}
                            onchange={() => pickSingle(i, opt.label)}
                          />
                        {/if}
                        <span class="question-label">{opt.label}</span>
                        <span class="question-desc">{opt.description}</span>
                        {#if opt.preview}
                          <pre class="question-preview">{opt.preview}</pre>
                        {/if}
                      </label>
                    {/each}
                    <label class="question-other">
                      <span>Other</span>
                      <input
                        type="text"
                        placeholder={msg().agentDetail.questionOtherPlaceholder}
                        value={qOther[i] ?? ""}
                        oninput={(e) => (qOther[i] = e.currentTarget.value)}
                      />
                    </label>
                  </fieldset>
                {/each}
                <div class="question-actions">
                  <button class="answer" disabled={!questionReady} onclick={answerQuestion}>
                    {msg().agentDetail.answer}
                  </button>
                  <button class="cancel" onclick={cancelQuestion}>{msg().agentDetail.cancel}</button>
                </div>
              </div>
            </div>
          {/if}
        {/if}

        {#if dialogAvailability === "conditional-off"}
          <!-- ADR-0034 F3 (phase-15 15-16): proactive hint when the adapter
               advertises supports_user_input_dialog with a user_input_modes
               list that excludes the current mode. Both adapters currently
               advertise unconditional true so this stays inert; wired for
               D5 (Free/Go plan) future without another UI rewrite. -->
          <p class="caps-hint">
            {msg().agentDetail.dialogModeHint}
          </p>
        {/if}
        {#if resetMode}
          <p class="reset-progress" role="status" aria-live="polite">
            {msg().agentDetail.resetProgress({ mode: resetMode, requester: resetRequester })}
          </p>
        {/if}
      {/if}

      {#if connection && (operator || composerOperator)}
        <div
          class="composer"
          role="region"
          aria-label={msg().agentDetail.composerAria}
          class:drop-active={dropActive}
          ondragenter={onDragEnter}
          ondragleave={onDragLeave}
          ondragover={onDragOver}
          ondrop={onDrop}>
          {#if showSlash}
            <!-- Slash command completion (#34): pick with click or
                 arrows + Tab/Enter; Escape dismisses. -->
            <ul class="slash-menu" role="listbox" aria-label={msg().agentDetail.slashMenuAria}>
              {#each slashMatches as cmd, i (cmd)}
                <li>
                  <button
                    type="button"
                    role="option"
                    aria-selected={i === slashIndex}
                    class:active={i === slashIndex}
                    onmousedown={(e) => {
                      e.preventDefault();
                      applySlash(cmd);
                    }}>/{cmd}</button>
                </li>
              {/each}
            </ul>
          {/if}
          {#if canOperate() && actionMarkers.length > 0}
            <div class="composer-markers">
              <strong>{msg().app.actionNeeded}</strong>
              <ul>
                {#each actionMarkers as mark (mark.id)}
                  <li>
                    {msg().app.actionMarkerAuthor} {mark.reason}
                  </li>
                {/each}
              </ul>
            </div>
          {/if}
          <form class="instruct" onsubmit={sendInstruction}>
            <textarea
              class:sending={display.shown === "sending"}
              placeholder={resetMode
                ? msg().agentDetail.composerResetPlaceholder
                : msg().agentDetail.composerPlaceholder}
              bind:value={instruction}
              bind:this={slashTextarea}
              onkeydown={onInstructionKeydown}
              onpaste={onInstructionPaste}
              rows="2"
              aria-label="instruction for {name}"
              disabled={resetMode !== null}
            ></textarea>
            <!-- ADR-0034 F1/F3 (phase-15 15-15): attach button gated on the
                 wrapper's advertised supports_attachments. Fail-closed: a
                 session that has not stamped session_capabilities is treated
                 the same as one that stamped false. -->
            <label
              class="attach"
              class:attach-disabled={!attachmentsSupported}
              title={attachmentTitle}
            >
              <input
                type="file"
                accept={attachmentAccept}
                multiple
                onchange={onFilePicked}
                bind:this={stagedFileInput}
                disabled={!attachmentsSupported}
              />
              <span>📎</span>
            </label>
            <button
              type="submit"
              disabled={uploading ||
                sendingAgents.has(envelope.agent_id) ||
                resetMode !== null ||
                (instruction.trim() === "" && stagedFiles.length === 0)}
              >{uploading || sendingAgents.has(envelope.agent_id)
                ? msg().agentDetail.sending
                : msg().agentDetail.send}</button
            >
          </form>

          {#if attachmentsLost}
            <p class="composer-notice" role="status">{msg().agentDetail.attachmentsLost}</p>
          {/if}

          {#if stagedFiles.length > 0}
            <div class="tray">
              <span class="tray-count">{msg().agentDetail.trayCount({ count: stagedFiles.length, max: MAX_STAGED })}</span>
              <ul class="tray-list">
                {#each stagedFiles as entry, i (entry.id)}
                  <li class="staged">
                    <span class="staged-name"
                      title="{entry.file.name} ({(entry.file.size / 1024).toFixed(1)} KB)"
                      >{entry.file.type.startsWith("image/") ? "🖼" : "📄"} {entry.file.name} ({(
                        entry.file.size / 1024
                      ).toFixed(1)} KB)</span>
                    <button
                      type="button"
                      onclick={() => removeStagedFile(i)}
                      aria-label={msg().agentDetail.removeAttachmentAria}>✕</button>
                    {#if entry.progress > 0}
                      <div
                        class="staged-bar"
                        role="progressbar"
                        aria-label={msg().agentDetail.uploadProgressAria}
                        aria-valuenow={Math.round(entry.progress * 100)}
                        aria-valuemin="0"
                        aria-valuemax="100">
                        <div
                          class="staged-bar-fill"
                          style:width="{entry.progress * 100}%"></div>
                      </div>
                    {/if}
                  </li>
                {/each}
              </ul>
            </div>
          {/if}

          {#if display.shown === "sending"}
            <p class="sending-note">{agentEngine === "antigravity"
              ? msg().agentDetail.sendingNoteAntigravity
              : msg().agentDetail.sendingNote}</p>
          {/if}

          {#if composerNotice}
            <p
              class="composer-notice"
              class:action-error={composerNotice.kind === "error"}
              class:send-unconfirmed={composerNotice.kind === "unconfirmed"}
              role={composerNotice.kind === "unconfirmed" ? "status" : undefined}
            >{composerNotice.text}</p>
          {/if}
        </div>
      {/if}
    </div>
  </div>
</section>

<style>
  .session-lifecycle-open {
    margin: 0.75rem 0;
    padding: 0.35rem 0.6rem;
    color: var(--fg-dim);
    background: var(--bg-card);
    border: 1px solid var(--line);
    border-radius: 0.4rem;
    font-size: var(--fs-body-sm);
    cursor: pointer;
  }
  .session-lifecycle-open:hover { color: var(--fg); border-color: var(--tone); }

  .detail {
    --tone: var(--c-idle);
    display: flex;
    flex-direction: column;
    gap: 1rem;
    max-width: 72rem;
    margin: 0 auto;
    /* Fill the viewport-height main column (App shell) so the log scrolls and
       the composer stays pinned at the bottom of the screen (#33). */
    height: 100%;
  }

  /* Two-column body (#37): status pinned left, conversation log right.
     min-height:0 lets the log scroll instead of stretching the page. */
  .body {
    display: flex;
    gap: 1.5rem;
    flex: 1;
    min-height: 0;
  }

  .status {
    flex: 0 0 20%;
    min-width: 9rem;
    /* Column layout with min-height:0 lets .status-scroll shrink and scroll
       instead of the aside growing .detail past the viewport (#37 follow-up).
       Without min-height:0 the default min-height:auto keeps the aside at its
       content height, which is what pushed the whole page. */
    display: flex;
    flex-direction: column;
    min-height: 0;
  }

  /* Identity header stays pinned; only .status-scroll below it scrolls. */
  .status-scroll {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    /* Stop the inner scroll from chaining to the page once it bottoms out. */
    overscroll-behavior: contain;
  }

  /* Detail tabs (issue 1075): not sticky; they scroll with the panels. */
  .detail-tabs {
    display: flex;
    gap: 0.25rem;
    border-bottom: 1px solid var(--line);
  }

  .detail-tab {
    flex: 1 1 0;
    padding: 0.4rem 0.5rem;
    border: none;
    border-bottom: 2px solid transparent;
    background: none;
    color: var(--fg);
    font: inherit;
    font-size: var(--fs-body-sm);
    opacity: 0.7;
    cursor: pointer;
  }

  .detail-tab[aria-selected="true"] {
    border-bottom-color: var(--fg);
    font-weight: 600;
    opacity: 1;
  }

  .detail-tab:hover,
  .detail-tab:focus-visible {
    opacity: 1;
  }

  .detail-tab-mark {
    margin-left: 0.3em;
    color: var(--c-tool_running);
    font-size: 0.7em; /* em-relative to the tab label; do not tokenize */
  }

  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
    white-space: nowrap;
    border: 0;
  }

  .clear-history {
    margin-top: 0.75rem;
    width: 100%;
    padding: 0.4rem 0.5rem;
    border: 1px solid var(--c-error);
    border-radius: 0.35rem;
    background: var(--bg-card);
    color: var(--c-error);
    font: inherit;
    font-size: var(--fs-body-sm);
    cursor: pointer;
  }

  .clear-history:hover:not(:disabled) {
    background: color-mix(in srgb, var(--c-error) 12%, var(--bg-card));
  }

  .clear-history:disabled {
    border-color: var(--line);
    color: var(--fg-dim);
    cursor: not-allowed;
    opacity: 0.7;
  }

  /* Restart the wrapper (issue #176): above terminate, in the warning tone —
     it loses work in progress but the agent comes back. */
  .restart {
    margin-top: 0.5rem;
    width: 100%;
    padding: 0.45rem 0.5rem;
    border: 1px solid var(--c-waiting_permission);
    border-radius: 0.35rem;
    background: color-mix(in srgb, var(--c-waiting_permission) 14%, var(--bg-card));
    color: var(--c-waiting_permission);
    font: inherit;
    font-size: var(--fs-body-sm);
    font-weight: 600;
    cursor: pointer;
  }

  .restart:hover:not(:disabled) {
    background: color-mix(in srgb, var(--c-waiting_permission) 24%, var(--bg-card));
  }

  .restart:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }

  .restart-unconfirmed {
    margin: 0.35rem 0 0;
    color: var(--c-waiting_permission);
    font-size: var(--fs-body-sm);
  }

  /* Terminate the wrapper (#22): full-width danger button at the pane bottom,
     filled to read as the most destructive action in the pane. */
  .terminate {
    margin-top: 0.5rem;
    width: 100%;
    padding: 0.45rem 0.5rem;
    border: 1px solid var(--c-error);
    border-radius: 0.35rem;
    background: color-mix(in srgb, var(--c-error) 14%, var(--bg-card));
    color: var(--c-error);
    font: inherit;
    font-size: var(--fs-body-sm);
    font-weight: 600;
    cursor: pointer;
  }

  .terminate:hover:not(:disabled) {
    background: color-mix(in srgb, var(--c-error) 24%, var(--bg-card));
  }

  .terminate:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }

  /* Restore button (#22): same pane-bottom slot as terminate, constructive
     (waiting_input) tone rather than danger — it brings the agent back. */
  .restore {
    margin-top: 0.5rem;
    width: 100%;
    padding: 0.45rem 0.5rem;
    border: 1px solid var(--c-waiting_input);
    border-radius: 0.35rem;
    background: color-mix(in srgb, var(--c-waiting_input) 14%, var(--bg-card));
    color: var(--c-waiting_input);
    font: inherit;
    font-size: var(--fs-body-sm);
    font-weight: 600;
    cursor: pointer;
  }

  .restore:hover:not(:disabled) {
    background: color-mix(in srgb, var(--c-waiting_input) 24%, var(--bg-card));
  }

  .restore:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }

  /* Resume-swap picker (ADR-0014): a full-width trigger + an inline
     candidate list below it, matching the pane-bottom action buttons above.
     position: relative anchors the popover to the button so the pane
     scroll doesn't detach them. */
  .resume-switch {
    position: relative;
    margin-top: 0.5rem;
  }

  .resume-swap {
    width: 100%;
    padding: 0.45rem 0.5rem;
    border: 1px solid var(--line);
    border-radius: 0.35rem;
    background: var(--bg-card);
    color: var(--fg);
    font: inherit;
    font-size: var(--fs-body-sm);
    cursor: pointer;
  }

  .resume-swap:hover:not(:disabled) {
    border-color: var(--fg-dim);
  }

  .resume-swap:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }

  .resume-menu {
    list-style: none;
    margin: 0.3rem 0 0;
    padding: 0.2rem;
    max-height: 12rem;
    overflow-y: auto;
    border: 1px solid var(--line);
    border-radius: 0.35rem;
    background: var(--bg-card);
  }

  .resume-menu li.empty {
    padding: 0.4rem 0.5rem;
    font-size: var(--fs-body-sm);
    color: var(--fg-dim);
  }

  .resume-menu button {
    width: 100%;
    padding: 0.35rem 0.5rem;
    border: none;
    background: transparent;
    color: var(--fg);
    font: inherit;
    font-size: var(--fs-body-sm);
    text-align: left;
    cursor: pointer;
    border-radius: 0.25rem;
  }

  .resume-menu button:hover {
    background: color-mix(in srgb, var(--fg-dim) 12%, transparent);
  }

  .resume-menu button[aria-selected="true"] {
    color: var(--c-waiting_input);
  }

  .main {
    position: relative;
    flex: 1;
    min-width: 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
    gap: 1rem;
  }

  /* position: relative anchors the slash-command menu (#34) above the
     textarea. */
  .composer {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: 1rem;
    border-radius: 0.5rem;
    /* file-upload spec / ADR-0025 Stage C "i": the composer doubles as the
       D&D drop zone for one agent; the highlight stays scoped to this
       AgentDetail so a drop cannot bleed across agents. */
    transition: outline-color 0.12s ease-out, background 0.12s ease-out;
    outline: 2px dashed transparent;
    outline-offset: 4px;
  }

  .composer-markers {
    border-inline-start: 0.2rem solid var(--c-waiting_permission);
    padding-inline-start: 0.6rem;
    overflow-wrap: anywhere;
    max-height: 25dvh;
    overflow: auto;
  }
  .composer-markers ul { margin-block: 0.25rem; padding-inline-start: 1.4rem; }

  .composer.drop-active {
    outline-color: var(--c-thinking);
    background: color-mix(in srgb, var(--c-thinking) 8%, transparent);
  }

  /* Slash command menu (#34): floats just above the composer; the highlighted
     row tracks keyboard navigation, hover mirrors it. */
  .slash-menu {
    position: absolute;
    bottom: 100%;
    left: 0;
    width: min(20rem, 100%);
    max-height: 12rem;
    margin: 0 0 0.4rem;
    padding: 0.25rem;
    list-style: none;
    overflow-y: auto;
    background: var(--bg-card);
    border: 1px solid var(--line);
    border-radius: 0.4rem;
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.3);
    z-index: 5;
  }

  .slash-menu li {
    margin: 0;
  }

  .slash-menu button {
    display: block;
    width: 100%;
    padding: 0.3rem 0.5rem;
    border: none;
    border-radius: 0.25rem;
    background: none;
    color: var(--fg);
    font: inherit;
    font-size: var(--fs-body-sm);
    text-align: left;
    cursor: pointer;
  }

  .slash-menu button.active,
  .slash-menu button:hover {
    background: color-mix(in srgb, var(--tone) 20%, var(--bg-card));
  }

  /* tablet 幅以下 (ADR-0052 F2): .status はボトムシートの panel (flex
     column, 最大高 60dvh) を埋める。旧 640px query の縦積み (外側スクロール
     と二重化して会話ログへ到達できない問題) はこの退避で置き換えた。
     .detail の height:100% と composer の bottom 固定は全サイズ共通のまま。 */
  @media (max-width: 1198px) {
    /* Inside the sheet, .status ITSELF becomes the single scroll owner and
       the identity header scrolls WITH the content — the desktop split
       (pinned .head + scrolling .status-scroll) leaves .status-scroll an
       effective height of 0 on landscape phones (844x390 → panel 234px vs
       .head 181px; クロエ外部レビュー M1 実測), making every status
       control unreachable. Flipping the owner is the reachability doc's
       sanctioned alternative (「…か、その逆にする」) and works at any
       panel height. */
    .status {
      flex: 1 1 auto;
      min-height: 0;
      min-width: 0;
      overflow-y: auto;
      overscroll-behavior: contain;
    }

    .status-scroll {
      flex: none;
      min-height: auto;
      overflow-y: visible;
      overscroll-behavior: auto;
    }

    /* The sheet panel is viewport-wide; uncapped, the width-100% portrait
       (sized for the 20% desktop sidebar) would dominate the panel. */
    .portrait {
      max-width: 8rem;
      margin-inline: auto;
    }

    .head {
      padding-bottom: 0.6rem;
    }
  }

  .detail[data-state="sending"] { --tone: var(--c-sending); }
  .detail[data-state="thinking"] { --tone: var(--c-thinking); }
  .detail[data-state="tool_running"] { --tone: var(--c-tool_running); }
  .detail[data-state="waiting_permission"] {
    --tone: var(--c-waiting_permission);
  }
  .detail[data-state="waiting_input"] { --tone: var(--c-waiting_input); }
  .detail[data-state="done"] { --tone: var(--c-done); }
  .detail[data-state="error"] { --tone: var(--c-error); }
  .detail[data-state="disconnected"] { --tone: var(--c-disconnected); }

  .bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
  }

  .back {
    padding: 0.4rem 0.8rem;
    border: 1px solid var(--line);
    border-radius: 0.35rem;
    background: var(--bg-card);
    color: var(--fg);
    font: inherit;
    font-size: var(--fs-body-sm);
    cursor: pointer;
  }

  .blindspot {
    padding: 0.4rem 0.8rem;
    border: 1px solid var(--c-waiting_permission);
    border-radius: 0.35rem;
    background: var(--bg-card);
    color: var(--c-waiting_permission);
    font: inherit;
    font-size: var(--fs-body-sm);
    cursor: pointer;
    animation: blink 1.2s ease-in-out infinite;
  }

  .blindspot[data-tone="error"] {
    border-color: var(--c-error);
    color: var(--c-error);
  }

  .blindspot[data-tone="waiting_question"] {
    border-color: var(--c-waiting_question);
    color: var(--c-waiting_question);
  }

  @keyframes blink {
    50% { opacity: 0.45; }
  }

  /* Pinned area (issue 1074), mounted twice; CSS shows at most one copy:
     under the agent ID from 1199px wide and 700px high, above the log
     otherwise. */
  .pinned-slot {
    min-width: 0;
  }

  /* Cap of an expanded status line, measured at 1199-1920px wide:
     40rem = about 7rem above .status (header, bar) + 26rem of the head other
     than the status-line body + 7rem left for .status-scroll. */
  .pinned-slot-head {
    align-self: stretch;
    text-align: left;
    --status-line-expanded-max: max(calc(1.4em * 3), calc(100dvh - 40rem));
  }

  .pinned-slot-main {
    display: none;
  }

  /* A short desktop window gets the bar above the log too: under the agent
     ID the taller head would leave .status-scroll no height (Q42). */
  @media (max-width: 1198px), (max-height: 699px) {
    .pinned-slot-head {
      display: none;
    }

    /* A flex item does not shrink below its content (min-height: auto), so
       the log alone gives up height. */
    /* 30rem = about 7rem above .main + 14rem of .main other than the
       status-line body (gauges, panel, composer, gaps) + 9rem left for the
       log, measured at 940-1198px wide. */
    .pinned-slot-main {
      display: block;
      --status-line-expanded-max: max(calc(1.4em * 3), calc(100dvh - 30rem));
      padding-bottom: 0.6rem;
      border-bottom: 1px solid var(--line);
    }
  }

  /* Name and face of the agent in view; opens the pinned area (issue 1077). */
  .who,
  .who-ai-notice {
    display: none;
  }

  @media (max-width: 939px) {
    .msg :global(.table-scroll) {
      overflow-x: auto;
    }

    .pinned-slot-main.closed {
      display: none;
    }

    .bar {
      gap: 0.5rem;
    }

    .who {
      display: flex;
      align-items: center;
      gap: 0.25rem;
      /* The name gives way before the buttons; the face never does. */
      flex: 0 1000 auto;
      min-width: 4rem;
      margin-left: auto;
      padding: 0;
      border: 0;
      background: none;
      color: var(--fg);
      font: inherit;
    }

    /* Two short lines beside the face, which stays the taller of the two, so
       the bar keeps its height. */
    .who-text {
      display: flex;
      flex-direction: column;
      align-items: flex-end;
      min-width: 0;
    }

    .who-name {
      max-width: 100%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    /* One line where there is room; at 320px in Japanese it breaks at the
       space instead of being cut. */
    .who-ai {
      max-width: 100%;
      font-size: var(--fs-metadata);
      color: var(--fg-dim);
      text-align: right;
      word-break: keep-all;
    }

    .blindspot ~ .who .who-text {
      display: none;
    }

    .who-ai-notice {
      display: block;
    }

    .name-row .ai-label .sr-only {
      display: none;
    }

    .who-face {
      flex: none;
      width: 3.125rem;
      height: 3.125rem;
    }
  }

  .head {
    /* Pinned: does not shrink, so only .status-scroll below it scrolls. */
    flex: 0 0 auto;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.6rem;
    text-align: center;
    padding-bottom: 1rem;
    border-bottom: 1px solid var(--line);
  }

  /* Persona portrait (#16): fills the pane width with a subtle top light,
     like the grid cards; a state-coloured lamp sits in the corner.
     `container-type: inline-size` (issue #170 follow-up, 2026-08-10):
     lets the 頭上リング (TaskRing, absolutely positioned inside this
     element) size its orbit in `cqw` — relative to THIS element's own
     resolved width, which varies (`.status`'s flex share on desktop,
     `max-width: 8rem` on tablet-and-below, see the media query above) —
     rather than a fixed rem that would only look right at one width.
     `.portrait`'s own box size is set entirely by its parent/media rules
     above (`width: 100%` / `max-width`), never by its children's
     intrinsic size, so establishing size containment here does not
     change how `.portrait` itself is laid out. */
  .portrait {
    position: relative;
    width: 100%;
    display: flex;
    justify-content: center;
    padding: 0.8rem;
    border-radius: 0.5rem;
    container-type: inline-size;
    background:
      radial-gradient(
        circle at 50% 0%,
        color-mix(in srgb, var(--tone) 14%, transparent),
        transparent 70%
      ),
      var(--bg-card);
  }

  /* issue #232: plain reset so the click target for the persona detail
     modal does not visibly alter `.portrait`'s existing layout — the
     button wraps the image only.

     It carries `.portrait`'s flex centering and full width instead of
     shrinking to fit, because PersonaFace's `detail` preset sizes itself
     in PERCENT (`.face` 70%, `.portrait-sprite` 100%) and so needs a
     containing block with a definite width. A shrink-to-fit button has
     none: the percentage resolves against zero during intrinsic sizing,
     and the fallback face — no sprite, therefore nothing with an
     intrinsic size underneath — collapses to its 2px borders. These two
     declarations reproduce the containing block PersonaFace had when it
     was a flex item of `.portrait` directly. The `card` preset is
     unaffected because it sizes in rem. */
  .portrait-open {
    border-radius: 0;
    display: flex;
    justify-content: center;
    width: 100%;
    margin: 0;
    padding: 0;
    border: none;
    background: none;
    font: inherit;
    cursor: pointer;
  }

  .portrait-open:disabled {
    cursor: default;
  }

  /* Sprite/CSS-face fallback rendering itself lives in PersonaFace.svelte
     (issue #235, size="detail") — this file only sizes the portrait
     wrapper. `dissolve` stays here: `.state` below still uses it
     independently of the sprite/face. */

  /* Dissolve-in on state change (#43): the previous state label fades up
     from transparent. prefers-reduced-motion shortens this to ~instant
     via the global rule in app.css. */
  @keyframes dissolve {
    from { opacity: 0; }
  }

  /* State lamp on the portrait (#16): same shape/size as the connection
     dot, coloured by the agent's state via --tone. */
  .lamp {
    position: absolute;
    top: 0.5rem;
    right: 0.5rem;
    width: 0.7rem;
    height: 0.7rem;
    border-radius: 50%;
    background: var(--tone);
    box-shadow: 0 0 6px var(--tone);
  }

  .meta h2 {
    margin: 0;
    font-size: var(--fs-h1);
    color: var(--fg);
  }

  /* Rename affordance row (issue #187 段階3 unit B): the name plus its
     operator-only ✎ toggle sit side by side, sharing .cc-switchbox's
     popover positioning so the form drops directly under the button.
     The name takes the middle column and the ✎ the right one, so the name
     is centred on the panel whether or not the ✎ is there. (As a plain flex
     row the name started at the left edge of `.meta`, whose width follows
     the longest line, usually the agent id, and the ✎ pushed it further
     off centre.) Each side column keeps at least 2.2rem for the ✎, and the
     middle `auto` column takes what is left, so a name only wraps once it
     no longer fits between them. Do not cap the middle column with a
     percentage such as `fit-content(calc(100% - …))`: `.meta` is sized by
     its content, the percentage cannot resolve there, and every name wraps
     after a few characters. */
  .name-row {
    display: grid;
    grid-template-columns: minmax(2.2rem, 1fr) auto minmax(2.2rem, 1fr);
    align-items: center;
    column-gap: 0.4rem;
  }

  .name-row h2 {
    grid-column: 2;
    grid-row: 1;
  }

  /* A second row across all three columns, so the label never widens the
     name's column or moves the ✎. */
  .name-row .ai-label {
    grid-column: 1 / -1;
    grid-row: 2;
    justify-self: center;
    font-size: var(--fs-metadata);
    color: var(--fg-dim);
  }

  .name-row .rename-switchbox {
    grid-column: 3;
    grid-row: 1;
    justify-self: start;
  }

  .rename-switch {
    font-size: var(--fs-body);
    line-height: 1;
  }

  .rename-form {
    position: absolute;
    top: 100%;
    left: 0;
    display: flex;
    gap: 0.3rem;
    margin: 0.3rem 0 0;
    padding: 0.4rem;
    background: var(--bg-card);
    border: 1px solid var(--line);
    border-radius: 0.4rem;
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.3);
    z-index: 5;
  }

  .rename-form input {
    min-width: 12rem;
    padding: 0.25rem 0.4rem;
    border: 1px solid var(--line);
    border-radius: 0.3rem;
    background: var(--bg);
    color: var(--fg);
    font: inherit;
    font-size: var(--fs-body-sm);
  }

  .rename-form button {
    padding: 0.25rem 0.6rem;
    border: 1px solid var(--line);
    border-radius: 0.3rem;
    background: var(--bg-card);
    color: var(--fg);
    font: inherit;
    font-size: var(--fs-body-sm);
    cursor: pointer;
  }

  .rename-form button:disabled {
    opacity: 0.5;
    cursor: progress;
  }

  .state {
    margin: 0.2rem 0 0;
    font-size: var(--fs-body);
    font-weight: 600;
    color: var(--tone);
    animation: dissolve 0.35s ease-out;
  }

  .disconnect-reason {
    margin: 0.2rem 0 0;
    color: var(--fg-dim);
    font-size: var(--fs-body-sm);
  }

  .id {
    margin: 0.3rem 0 0;
    font-size: var(--fs-metadata);
    color: var(--fg-dim);
    overflow-wrap: anywhere;
  }

  /* Claude Code status meta panel (#16): model / ctx / rate-limit meters. */
  .cc {
    margin: 0;
    padding-top: 0.9rem;
    display: flex;
    flex-direction: column;
    gap: 0.55rem;
    font-size: var(--fs-metadata);
  }

  /* The ctx and rate rows moved to the pinned area (issue 1074); a panel
     opened only by their conditions would be an empty shell. */
  .cc:not(:has(.cc-row)) {
    display: none;
  }

  /* Pinned area gauges (issue 1074): the same rows as .cc, without the
     panel's top spacing. */
  .pinned-gauges {
    margin: 0;
    display: flex;
    flex-direction: column;
    gap: 0.55rem;
    font-size: var(--fs-metadata);
  }

  .cc-row {
    display: flex;
    flex-direction: column;
    gap: 0.2rem;
  }

  /* Full width above the log: the gauges sit side by side. After the base
     rules above so it wins. */
  @media (max-width: 1198px), (max-height: 699px) {
    .pinned-gauges {
      flex-direction: row;
      flex-wrap: wrap;
      gap: 0.4rem 1.2rem;
    }

    .pinned-gauges .cc-row {
      flex: 1 1 10rem;
      min-width: 0;
    }
  }

  .cc dt,
  .pinned-gauges dt {
    color: var(--fg-dim);
    letter-spacing: 0.05em;
  }

  .cc dd,
  .pinned-gauges dd {
    margin: 0;
    display: flex;
    flex-direction: column;
    gap: 0.2rem;
  }

  .cc-model {
    color: var(--fg);
    overflow-wrap: anywhere;
  }

  .cc-model-resolved {
    display: block;
    color: var(--fg-dim);
    font-size: 0.82em;
  }

  .switch-notice dd {
    color: var(--fg-dim);
    line-height: 1.45;
  }

  .switch-notice.error dd {
    color: var(--c-error);
  }

  /* model / effort switch (#54): a small inline button after the value, with
     a popover listing the choices. */
  .cc-switchbox {
    position: relative;
    display: flex;
    align-items: center;
    gap: 0.4rem;
  }

  .cc-switchbox .cc-model {
    flex: 1;
    min-width: 0;
  }

  .cc-perm-switchbox {
    min-width: 0;
  }

  .cc-switch.cc-perm-switch {
    flex: 1 1 auto;
    min-width: 0;
    max-width: 100%;
    white-space: normal;
    text-align: left;
    overflow-wrap: anywhere;
  }

  .cc-switch {
    flex: none;
    padding: 0.1rem 0.4rem;
    border: 1px solid var(--line);
    border-radius: 0.3rem;
    background: var(--bg-card);
    color: var(--fg-dim);
    font: inherit;
    font-size: var(--fs-caption);
    cursor: pointer;
  }

  .cc-switch:hover {
    color: var(--fg);
    border-color: var(--tone);
  }

  /* Sibling of .cc-switch (phase-18-9): match the visual weight so the row
   * reads as one control group. Icon-only 常時提供 button (ADR-0037 F6). */
  .cc-refresh {
    flex: none;
    padding: 0.1rem 0.4rem;
    border: 1px solid var(--line);
    border-radius: 0.3rem;
    background: var(--bg-card);
    color: var(--fg-dim);
    font: inherit;
    font-size: var(--fs-caption);
    cursor: pointer;
  }

  .cc-refresh:hover:not(:disabled) {
    color: var(--fg);
    border-color: var(--tone);
  }

  .cc-refresh:disabled {
    cursor: progress;
    opacity: 0.5;
  }

  /* Persistent indicator for the catalog-fetch cap (ADR-0037 F6, phase-18-10).
   * switchNotice only shows once on the rising edge and gets cleared by
   * unrelated clicks; this class stays as long as ext.models_error is true,
   * so the operator can still see "catalog is broken" after retrying and
   * failing. The tone matches the file's other error surfaces (switchNotice
   * error tone / permission_denied badges). */
  .cc-refresh-error {
    color: var(--c-error);
    border-color: var(--c-error);
  }

  .cc-refresh-error:hover:not(:disabled) {
    color: var(--c-error);
    border-color: var(--c-error);
  }

  .switch-menu {
    position: absolute;
    top: 100%;
    left: 0;
    width: max-content;
    min-width: 8rem;
    max-width: 16rem;
    max-height: 12rem;
    margin: 0.3rem 0 0;
    padding: 0.25rem;
    list-style: none;
    overflow-y: auto;
    background: var(--bg-card);
    border: 1px solid var(--line);
    border-radius: 0.4rem;
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.3);
    z-index: 5;
  }

  /* Model menu with the filter field (issue 1853). The popover takes the
     box that .switch-menu has; the list inside keeps the scroll and the
     listbox role, so the field stays outside the ul. */
  .switch-popover {
    position: absolute;
    top: 100%;
    left: 0;
    box-sizing: border-box;
    display: flex;
    flex-direction: column;
    width: max-content;
    min-width: 8rem;
    max-width: 16rem;
    max-height: 12rem;
    margin: 0.3rem 0 0;
    padding: 0.25rem;
    background: var(--bg-card);
    border: 1px solid var(--line);
    border-radius: 0.4rem;
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.3);
    z-index: 5;
  }

  /* A fixed width while the field is shown, so the popover does not change
     between the full list and zero matches. */
  /* 16rem, but never wider than the switch box (the sheet and the status
     column are narrower than 16rem on desktop). The box width is fixed per
     layout, so the full list and zero matches keep the same width. */
  .switch-popover-filter {
    width: min(16rem, 100%);
    min-width: 0;
    max-width: none;
  }

  .switch-popover .switch-menu {
    position: static;
    top: auto;
    left: auto;
    width: auto;
    min-width: 0;
    max-width: none;
    max-height: none;
    margin: 0;
    padding: 0;
    background: none;
    border: none;
    border-radius: 0;
    box-shadow: none;
    z-index: auto;
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
  }

  .switch-filter {
    flex: 0 0 auto;
    box-sizing: border-box;
    width: 100%;
    margin: 0 0 0.25rem;
  }

  .switch-empty {
    flex: 0 0 auto;
    margin: 0;
    padding: 0.25rem 0.5rem;
  }

  .cc-perm-switchbox:has(.mode-menu) {
    flex-wrap: wrap;
  }

  .mode-menu {
    position: static;
    flex: 0 0 100%;
    width: 100%;
    min-width: 0;
    max-width: 100%;
    box-sizing: border-box;
  }

  .mode-menu button {
    box-sizing: border-box;
    white-space: normal;
    overflow-wrap: anywhere;
  }

  .mode-danger {
    white-space: nowrap;
  }

  .switch-menu li {
    margin: 0;
  }

  .switch-menu button {
    display: block;
    width: 100%;
    padding: 0.3rem 0.5rem;
    border: none;
    border-radius: 0.25rem;
    background: none;
    color: var(--fg);
    font: inherit;
    font-size: var(--fs-body-sm);
    text-align: left;
    cursor: pointer;
  }

  .axes-badge {
    font-size: var(--fs-body-sm);
    color: var(--fg-dim);
  }

  .axes-hint {
    display: block;
    font-size: 0.72rem;
    color: var(--fg-dim);
    overflow-wrap: anywhere;
  }

  /* Codex "承認: never" annotation (phase-15 D2 / task 15-11): dimmer than
     the axis value itself so the badge reads primarily as "never" with
     the reason surfaced inline. */
  .axes-hostfixed {
    color: var(--fg-dim);
    font-size: 0.85em;
  }

  /* Resume drift badge (ADR-0014 F1 addendum, phase-15 D8 / task 15-9):
     amber tone (shared with tool_running) so the operator notices resolved
     settings changed on resume without treating it as an error. */
  .drift-badge {
    display: block;
    font-size: var(--fs-body-sm);
    color: var(--c-tool_running);
  }

  .drift-entry {
    display: block;
    font-variant-numeric: tabular-nums;
  }

  .switch-menu button[aria-selected="true"] {
    color: var(--tone);
  }

  .switch-menu button:hover {
    background: color-mix(in srgb, var(--tone) 20%, var(--bg-card));
  }

  /* Placeholder for a rate window the SDK has not surfaced yet (#16). */
  .cc-pending {
    font-size: var(--fs-metadata);
    color: var(--fg-dim);
  }

  /* cwd can be a long absolute path; clip to one line keeping the tail (the
     project dir) visible, full value on hover. rtl+left-align truncates the
     start (`…/git/kaoiro`) rather than the more useful tail. */
  .cc-cwd {
    color: var(--fg);
    direction: rtl;
    text-align: left;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .meter {
    width: 100%;
    height: 0.45rem;
    border-radius: 0.25rem;
    background: var(--bg);
    border: 1px solid var(--line);
    overflow: hidden;
  }

  .meter-fill {
    height: 100%;
    background: var(--c-waiting_input);
  }

  .meter[data-status="allowed_warning"] .meter-fill {
    background: var(--c-tool_running);
  }

  .meter[data-status="rejected"] .meter-fill {
    background: var(--c-error);
  }

  .meter-val {
    color: var(--fg-dim);
    font-variant-numeric: tabular-nums;
    overflow-wrap: anywhere;
  }

  /* Raw token counts beside the ctx percentage (#55): dimmer and smaller so
     the percentage stays the primary read. */
  .meter-abs {
    margin-left: 0.3em;
    font-size: 0.85em; /* em-relative to parent meter; do not tokenize */
    opacity: 0.8;
  }

  .ctx-meter-line {
    display: block;
  }

  .log {
    /* Timeline navigation reads child offsetTop. Establish this stable,
       untransformed offset parent instead of mixing viewport rects with
       scroll coordinates. */
    position: relative;
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    gap: 0.6rem;
    overflow-y: auto;
    box-sizing: border-box;
    padding: 0 0.4rem var(--timeline-scroll-tail, 0) 0;
    scroll-padding-top: 24px;
  }

  /* #118: Each envelope exposes a stable DOM anchor for timeline navigation.
     Keep the former direct-child rhythm by putting the date divider and its
     envelope body in the same small flex group. */
  .transcript-entry {
    display: flex;
    flex: 0 0 auto;
    flex-direction: column;
    gap: 0.6rem;
    scroll-margin-top: 24px;
  }

  .empty {
    color: var(--fg-dim);
    font-size: var(--fs-body);
  }

  .load-earlier {
    align-self: center;
    margin: 0.2rem 0 0.6rem;
    padding: 0.3rem 0.8rem;
    border: 1px solid var(--line);
    border-radius: 999px;
    background: var(--bg-card);
    color: var(--fg-dim);
    font-size: var(--fs-caption);
    cursor: pointer;
  }

  .load-earlier:hover {
    color: var(--fg);
    border-color: var(--tone);
  }

  .load-earlier:focus-visible {
    color: var(--fg);
    border-color: var(--tone);
    background: color-mix(in srgb, var(--tone) 10%, var(--bg-card));
    outline: none;
  }

  .msg {
    margin: 0;
    padding: 0.6rem 0.8rem;
    border-radius: 0.5rem;
    font-size: var(--fs-body);
    line-height: 1.5;
    overflow-wrap: anywhere;
  }

  /* Rendered-markdown children (#30): tighten margins and style code so a
     reply reads cleanly inside the bubble. :global because {@html} content
     is not scoped by Svelte. */
  .msg :global(:first-child) { margin-top: 0; }
  .msg :global(:last-child) { margin-bottom: 0; }
  .msg :global(p) { margin: 0.4rem 0; }
  .msg :global(ul),
  .msg :global(ol) { margin: 0.4rem 0; padding-left: 1.2rem; }
  .msg :global(a) { color: var(--c-thinking); }

  .msg :global(code) {
    font-family: inherit;
    color: var(--c-thinking);
  }

  .msg :global(pre) {
    margin: 0.4rem 0;
    padding: 0.5rem 0.6rem;
    background: var(--bg);
    border-radius: 0.3rem;
    overflow-x: auto;
  }

  .msg :global(pre code) { color: var(--fg); }

  /* Markdown table (#81): draw cell borders so columns read cleanly, and
     lift the header row with a darker fill + centred text. --bg is the
     same tone `pre` uses inside .msg, so tables sit at the same visual
     depth as code blocks against the bubble's --bg-card ground. */
  .msg :global(table) {
    margin: 0.4rem 0;
    border-collapse: collapse;
  }

  /* The table is the only child of its box, so the box carries the margin;
     :where leaves the first / last child rules above in charge. */
  .msg :global(:where(.table-scroll)) {
    margin: 0.4rem 0;
  }

  .msg :global(th),
  .msg :global(td) {
    padding: 0.3rem 0.6rem;
    border: 1px solid var(--line);
  }

  .msg :global(th) {
    text-align: center;
    background: var(--bg);
    font-weight: 600;
  }

  /* Rendered mermaid diagram (#42): centre it and keep the SVG responsive. */
  .msg :global(.mermaid-rendered) {
    margin: 0.5rem 0;
    text-align: center;
  }

  .msg :global(.mermaid-rendered svg) {
    max-width: 100%;
    height: auto;
  }

  .msg.assistant {
    background: var(--bg-card);
    border: 1px solid var(--line);
    color: var(--fg);
  }

  /* Session-level wrapper notice (phase-28 A1 / #158): deliberately not a
     .msg bubble — it is neither party speaking, so it reads as a dim
     centred rule-like line between the surrounding turns. */
  .sysline {
    margin: 0;
    align-self: center;
    color: var(--fg-dim);
    font-size: var(--fs-body-sm);
  }

  /* Operator's own instruction echoed into the transcript (#31): a
     right-aligned bubble to read it as the "sent" side of the chat. */
  .msg.user {
    align-self: flex-end;
    max-width: 85%;
    background: color-mix(in srgb, var(--c-waiting_input) 14%, var(--bg-card));
    border: 1px solid var(--c-waiting_input);
    color: var(--fg);
  }

  /* Inter-agent message bubble (docs/architecture/inter-agent-messaging.md): a tinted
     border + small header line carrying direction (→ to / ← from), kind,
     short conversation_id, and turn number so the operator can follow a
     multi-turn discussion across both transcripts. `--iam-tone` swaps by
     direction so 送信 (→ to, ピンク) and 受信 (← from, 紫) stay visually
     distinct in the transcript. */
  .msg.inter-agent {
    --iam-tone: var(--c-tool_running);
    background: color-mix(in srgb, var(--iam-tone) 12%, var(--bg-card));
    border: 1px solid var(--iam-tone);
    color: var(--fg);
  }

  .msg.inter-agent.outgoing {
    --iam-tone: var(--c-error); /* ピンク系 (#f08498) を流用 — to */
  }

  .msg.inter-agent.incoming {
    --iam-tone: var(--c-waiting_permission); /* 紫系 (#c9a2f5) を流用 — from */
  }

  .inter-agent-head {
    margin: 0 0 0.3rem;
    font-size: var(--fs-metadata);
    color: var(--fg-dim);
    letter-spacing: 0.02em;
  }

  .inter-agent-head .arrow {
    font-weight: 600;
    margin-right: 0.2em;
    color: var(--iam-tone);
  }

  /* Peer name in the inter-agent bubble header (name(id) + clickable).
     Styled like an inline link so the operator can tell it's interactive
     without a heavy button look. */
  .inter-agent-head .peer-link {
    background: none;
    border: none;
    padding: 0;
    font: inherit;
    color: var(--iam-tone);
    text-decoration: underline;
    text-decoration-style: dotted;
    cursor: pointer;
  }

  .inter-agent-head .peer-link,
  .inter-agent-head .peer-static {
    display: inline-flex;
    align-items: center;
    gap: 0.35em;
    vertical-align: middle;
  }

  .inter-agent-head .peer-portrait {
    flex: 0 0 auto;
    width: 2.25rem;
    height: 2.25rem;
    border-radius: 50%;
    overflow: hidden;
    background: color-mix(in srgb, var(--bg-card) 60%, transparent);
    display: inline-grid;
    place-items: center;
    --tone: var(--c-idle);
  }

  /* Match ResponseTimeline's portrait tones so the CSS face reflects the peer. */
  .inter-agent-head .peer-portrait[data-state="sending"] { --tone: var(--c-sending); }
  .inter-agent-head .peer-portrait[data-state="thinking"] { --tone: var(--c-thinking); }
  .inter-agent-head .peer-portrait[data-state="tool_running"] { --tone: var(--c-tool_running); }
  .inter-agent-head .peer-portrait[data-state="waiting_permission"] {
    --tone: var(--c-waiting_permission);
  }
  .inter-agent-head .peer-portrait[data-state="waiting_question"] {
    --tone: var(--c-waiting_question);
  }
  .inter-agent-head .peer-portrait[data-state="waiting_input"] { --tone: var(--c-waiting_input); }
  .inter-agent-head .peer-portrait[data-state="done"] { --tone: var(--c-done); }
  .inter-agent-head .peer-portrait[data-state="error"] { --tone: var(--c-error); }
  .inter-agent-head .peer-portrait[data-state="disconnected"] { --tone: var(--c-disconnected); }

  .inter-agent-head .peer-link:hover,
  .inter-agent-head .peer-link:focus-visible {
    text-decoration-style: solid;
    outline: none;
  }

  .inter-agent-head .kind {
    margin-left: 0.6em;
    padding: 0 0.4em;
    border: 1px solid var(--line);
    border-radius: 0.3em;
    text-transform: uppercase;
    font-size: var(--fs-caption);
  }

  .inter-agent-head .cid,
  .inter-agent-head .turn {
    margin-left: 0.5em;
    font-variant-numeric: tabular-nums;
    font-size: var(--fs-caption);
  }

  .turn-end {
    margin: 0.2rem 0;
    text-align: center;
    font-size: var(--fs-metadata);
    letter-spacing: 0.1em;
    color: var(--c-done);
  }

  .turn-end.error {
    color: var(--c-error);
  }

  /* Error detail (issue #123): SDK errors[] / stop_reason under the
     turn-end when an error terminated the turn. Same tone as turn-end but
     wraps normally instead of being centred. issue #287: promoted to
     <details> so the raw SDK text is an opt-in expansion, not always-on —
     error_summary above (when present) is the primary line now. */
  .turn-end-detail {
    margin: 0 1rem 0.4rem;
    text-align: center;
    font-size: var(--fs-metadata);
    color: var(--c-error);
    opacity: 0.85;
  }

  .turn-end-detail summary {
    cursor: pointer;
  }

  .turn-end-detail p {
    margin: 0.2rem 0 0;
    word-break: break-word;
  }

  /* Recovery hint (issue #287): the wrapper's fixed-table recovery action
     for error_code, e.g. "re-authenticate on the host". Same placement as
     turn-end-detail but not error-toned — it is guidance, not the failure
     itself. */
  .turn-end-hint {
    margin: 0 1rem 0.4rem;
    text-align: center;
    font-size: var(--fs-metadata);
    opacity: 0.85;
    word-break: break-word;
  }

  /* Retry button (issue #124): inline on the error turn-end line, subtle
     to avoid overshadowing the primary composer. */
  .turn-end .retry {
    margin-left: 0.5em;
    padding: 0 0.5em;
    font-size: var(--fs-metadata);
    color: var(--c-error);
    background: transparent;
    border: 1px solid currentColor;
    border-radius: 3px;
    cursor: pointer;
    line-height: 1.4;
  }

  .turn-end .retry:hover {
    background: rgba(128, 128, 128, 0.1);
  }

  /* Per-line wall-clock time (#38): small, dim, monospaced digits. */
  .ts {
    font-size: var(--fs-caption);
    color: var(--fg-dim);
    font-variant-numeric: tabular-nums;
  }

  .msg .ts {
    display: block;
    margin-top: 0.3rem;
    text-align: right;
    opacity: 0.8;
  }

  .turn-end .ts {
    margin-left: 0.5em;
  }

  /* Date divider between log lines whose calendar day differs (#38): a
     centred date label flanked by hairlines. */
  .day-divider {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    margin: 0.6rem 0 0.2rem;
    color: var(--fg-dim);
    font-size: var(--fs-caption);
    letter-spacing: 0.1em;
    font-variant-numeric: tabular-nums;
  }

  .day-divider::before,
  .day-divider::after {
    content: "";
    flex: 1;
    height: 1px;
    background: var(--line);
  }

  /* phase-17 17-9: session boundary marker in the transcript. Same
     visual language as day-divider but with a distinct label + optional
     request_id hint (operator tooltip only; viewer sees mode alone). */
  .session-boundary {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.4rem;
    margin: 0.8rem 0;
    padding: 0.25rem 0;
    color: var(--fg-dim);
    font-size: var(--fs-caption);
    letter-spacing: 0.05em;
    font-variant-numeric: tabular-nums;
  }
  .session-boundary .marker-ids {
    color: var(--fg-dim);
    font-family: monospace;
    font-size: var(--fs-metadata);
    opacity: 0.7;
  }

  /* phase-17 17-9: reset-in-flight banner above the composer. Non-modal,
     unobtrusive; the textarea disable + placeholder swap carries the
     interaction gate, this just tells the operator why. */
  .reset-progress {
    margin: 0.4rem 0 0;
    padding: 0.35rem 0.6rem;
    background: rgba(0, 0, 0, 0.05);
    color: var(--fg-dim);
    font-size: var(--fs-caption);
    border-radius: 4px;
    text-align: center;
  }

  /* Session cost on the turn boundary (#8). */
  .cost {
    margin-left: 0.5em;
    font-size: var(--fs-metadata);
    color: var(--fg-dim);
    font-variant-numeric: tabular-nums;
  }

  .tool {
    font-size: var(--fs-body-sm);
    color: var(--fg-dim);
    border: 1px dashed var(--line);
    border-radius: 0.45rem;
    padding: 0.35rem 0.6rem;
  }

  .tool summary {
    cursor: pointer;
    color: var(--c-tool_running);
  }

  /* tool_use <-> tool_result pairing (#40): hovering one highlights both, and
     the link badge jumps to (and flashes) the partner. */
  .tool.linked {
    border-color: var(--c-tool_running);
    background: color-mix(in srgb, var(--c-tool_running) 8%, transparent);
  }

  .tlink {
    margin-left: 0.4rem;
    padding: 0 0.3rem;
    border: 1px solid var(--line);
    border-radius: 0.3rem;
    background: var(--bg);
    color: var(--c-tool_running);
    font: inherit;
    font-size: var(--fs-caption);
    cursor: pointer;
  }

  /* .flash is toggled from JS (jumpToTool), so mark it global to keep
     svelte-check from flagging it as an unused selector. */
  .tool:global(.flash) {
    animation: flash 1s ease-out;
  }

  @keyframes flash {
    from { background: color-mix(in srgb, var(--c-tool_running) 35%, transparent); }
  }

  .tool pre {
    margin: 0.4rem 0 0;
    max-height: 16rem;
    overflow: auto;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    color: var(--fg-dim);
  }

  /* Permission dock (#46): an in-flow panel between the transcript and the
     composer. It pushes the log up (which stays scrollable, just shorter)
     rather than overlaying it, so the operator keeps the context in view
     while deciding — the reason the earlier floating dock needed a minimize
     button at all. Bordered in the waiting_permission hue. */
  .permission-dock {
    position: relative;
    display: flex;
    flex-direction: column;
    border: 1px solid var(--c-waiting_permission);
    border-radius: 0.45rem;
    background: var(--bg-card);
    font-size: var(--fs-body-sm);
  }

  /* Scrolling flex child (same shape as .question-scroll): carries the
     shell's former padding so the short-height cap (31-8) scrolls the
     content while .dock-min stays pinned to the shell. */
  .permission-scroll {
    min-height: 0;
    overflow: auto;
    padding: 0.7rem 0.8rem;
  }

  /* padding-right leaves room for the absolute .dock-min button. */
  .permission-tool { margin: 0; padding-right: 1.6rem; color: var(--fg); }
  .permission-note { margin: 0.3rem 0 0; color: var(--fg-dim); }
  .permission-dock details { margin-top: 0.35rem; color: var(--fg-dim); }

  .permission-dock pre {
    margin: 0.3rem 0 0;
    max-height: 20rem;
    overflow: auto;
    font-size: var(--fs-body);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }

  /* Collapse affordance shared by both docks (#46, #78). .dock-min sits in the
     expanded panel's top-right corner; clicking it swaps the panel for the
     in-flow .dock-bar, which reclaims log height and expands again on click. */
  .dock-min {
    position: absolute;
    top: 0.4rem;
    right: 0.4rem;
    width: 1.4rem;
    height: 1.4rem;
    display: flex;
    align-items: center;
    justify-content: center;
    border: 1px solid var(--line);
    border-radius: 0.3rem;
    background: var(--bg);
    color: var(--fg-dim);
    font: inherit;
    line-height: 1;
    cursor: pointer;
  }

  /* Minimize glyph drawn as a bar (no ambiguous-width dash character). */
  .dock-min::before {
    content: "";
    width: 0.7rem;
    height: 2px;
    background: currentColor;
    border-radius: 1px;
  }

  .dock-bar {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    width: 100%;
    padding: 0.5rem 0.7rem;
    border: 1px solid var(--dock-accent);
    border-radius: 0.45rem;
    background: var(--bg-card);
    color: var(--dock-accent);
    font: inherit;
    font-size: var(--fs-body-sm);
    text-align: left;
    cursor: pointer;
  }

  .dock-bar-perm { --dock-accent: var(--c-waiting_permission); }
  .dock-bar-question { --dock-accent: var(--c-waiting_question); }

  .dock-bar-lamp {
    width: 0.55rem;
    height: 0.55rem;
    border-radius: 50%;
    background: var(--dock-accent);
    box-shadow: 0 0 6px var(--dock-accent);
    animation: blink 1.2s ease-in-out infinite;
  }

  /* Keep long offers inside the existing scroller, above the sheet handle. */
  @media (min-height: 501px) {
    .permission-dock:has(.remember) { max-block-size: 70%; }
  }
  .permission-scroll:has(.remember) { padding-right: 2.2rem; }
  .remember + .permission-actions .allow { flex: 2; }
  .remember {
    margin-top: 0.6rem;
    overflow-wrap: anywhere;
  }
  .remember label { font-weight: 600; cursor: pointer; }
  .remember p, .remember ul { margin: 0.3rem 0 0; }
  .remember ul { padding-left: 1.3rem; }
  .remember code { white-space: pre-wrap; }

  .permission-actions {
    display: flex;
    gap: 0.5rem;
    margin-top: 0.6rem;
  }

  .permission-actions button {
    flex: 1;
    padding: 0.35rem 0;
    border: 1px solid var(--line);
    border-radius: 0.35rem;
    background: var(--bg-card);
    color: var(--fg);
    font: inherit;
    font-size: var(--fs-body-sm);
    cursor: pointer;
  }

  .permission-actions .allow {
    border-color: var(--c-done);
    color: var(--c-done);
  }

  .permission-actions .allow:is(:disabled, [aria-disabled="true"]) {
    opacity: 0.4;
    cursor: default;
  }
  .permission-unseen { display: block; margin-top: 0.4rem; cursor: pointer; }
  .permission-blocked { margin: 0.4rem 0 0; color: var(--fg); font-weight: 600; }

  .permission-actions .deny {
    border-color: var(--c-error);
    color: var(--c-error);
  }

  /* Question dock (#78, ADR-0027): in-flow like the permission dock, pushing
     the log up rather than overlaying it. Caps at 60% of the conversation
     column and scrolls internally so a tall AskUserQuestion never crowds the
     log out entirely. Bordered in the waiting_question hue. */
  /* The dock is a non-scrolling flex shell capped at 60% of the conversation
     column; .question-scroll is the flex child that actually scrolls. Keeping
     the cap + scroll off the dock itself lets the absolute .dock-min stay
     pinned to the dock (not the scrolled content) so it never scrolls away. */
  .question-dock {
    position: relative;
    display: flex;
    flex-direction: column;
    max-height: 60%;
    border: 1px solid var(--c-waiting_question);
    border-radius: 0.45rem;
    background: var(--bg-card);
    font-size: var(--fs-body-sm);
  }

  .question-scroll {
    min-height: 0;
    overflow: auto;
    padding: 0.7rem 0.8rem;
  }

  /* padding-right leaves room for the absolute .dock-min button. */
  .question-title {
    margin: 0 0 0.5rem;
    padding-right: 1.6rem;
    color: var(--c-waiting_question);
  }

  .question-item {
    margin: 0 0 0.6rem;
    padding: 0.4rem 0.6rem;
    border: 1px solid var(--line);
    border-radius: 0.35rem;
  }

  .question-item legend {
    padding: 0 0.3rem;
    color: var(--fg-dim);
    font-size: var(--fs-metadata);
  }

  .question-q {
    margin: 0 0 0.4rem;
    color: var(--fg);
  }

  .question-option {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: 0 0.5rem;
    margin: 0.35rem 0;
    cursor: pointer;
  }

  .question-option > input {
    grid-column: 1;
    grid-row: 1;
    align-self: start;
    margin-top: 0.15rem;
  }

  .question-label {
    grid-column: 2;
    grid-row: 1;
    color: var(--fg);
    font-weight: 600;
  }

  .question-desc {
    grid-column: 2;
    grid-row: 2;
    color: var(--fg-dim);
    font-size: var(--fs-metadata);
  }

  .question-preview {
    grid-column: 2;
    grid-row: 3;
    margin: 0.2rem 0 0;
    max-height: 8rem;
    overflow: auto;
    font-size: var(--fs-micro);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    color: var(--fg-dim);
  }

  .question-other {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    margin-top: 0.4rem;
    color: var(--fg-dim);
    font-size: var(--fs-metadata);
  }

  .question-other input {
    flex: 1;
    padding: 0.25rem 0.4rem;
    border: 1px solid var(--line);
    border-radius: 0.3rem;
    background: var(--bg);
    color: var(--fg);
    font: inherit;
    font-size: var(--fs-body-sm);
  }

  .question-actions {
    display: flex;
    gap: 0.5rem;
    margin-top: 0.6rem;
  }

  .question-actions button {
    flex: 1;
    padding: 0.35rem 0;
    border: 1px solid var(--line);
    border-radius: 0.35rem;
    background: var(--bg-card);
    color: var(--fg);
    font: inherit;
    font-size: var(--fs-body-sm);
    cursor: pointer;
  }

  .question-actions .answer {
    border-color: var(--c-done);
    color: var(--c-done);
  }

  .question-actions .answer:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .question-actions .cancel {
    border-color: var(--c-error);
    color: var(--c-error);
  }

  /* ESC-equivalent (#51): sits above the composer when the agent is
     executing, styled like a warning action — visible but not alarming. */
  .interrupt {
    align-self: flex-end;
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.4rem 0.8rem;
    border: 1px solid var(--c-tool_running);
    border-radius: 0.4rem;
    background: var(--bg-card);
    color: var(--c-tool_running);
    font: inherit;
    font-size: var(--fs-body-sm);
    cursor: pointer;
  }

  .interrupt:hover:not(:disabled) {
    background: color-mix(in srgb, var(--c-tool_running) 14%, var(--bg-card));
  }

  .interrupt:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .interrupt-icon {
    font-size: 0.7em; /* em-relative to parent button; do not tokenize */
    line-height: 1;
  }

  /* Delete a disconnected agent (#14): below restore in the engine tab
     (issue 1075), full width like it, styled as a muted destructive action. */
  .remove {
    margin-top: 0.5rem;
    width: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.4rem;
    padding: 0.4rem 0.8rem;
    border: 1px solid var(--c-error);
    border-radius: 0.4rem;
    background: var(--bg-card);
    color: var(--c-error);
    font: inherit;
    font-size: var(--fs-body-sm);
    cursor: pointer;
  }

  .remove:hover:not(:disabled) {
    background: color-mix(in srgb, var(--c-error) 14%, var(--bg-card));
  }

  .remove:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .remove-icon {
    font-size: 0.7em; /* em-relative to parent button; do not tokenize */
    line-height: 1;
  }

  .instruct {
    display: flex;
    align-items: flex-end;
    gap: 0.5rem;
  }

  .instruct textarea {
    flex: 1;
    min-width: 0;
    padding: 0.5rem 0.7rem;
    border: 1px solid var(--line);
    border-radius: 0.4rem;
    background: var(--bg-card);
    color: var(--fg);
    font: inherit;
    font-size: var(--fs-input);
    line-height: 1.4;
    resize: vertical;
  }

  /* Awaiting-response cue (#32): dark-yellow field while the agent is in the
     wrapper-issued `sending` state, until its first real turn state lands. */
  .instruct textarea.sending {
    background: color-mix(in srgb, var(--c-tool_running) 22%, var(--bg-card));
    border-color: var(--c-tool_running);
  }

  .sending-note {
    margin: 0;
    font-size: var(--fs-body-sm);
    color: var(--c-tool_running);
  }

  .instruct button {
    padding: 0.5rem 1rem;
    border: 1px solid var(--line);
    border-radius: 0.4rem;
    background: var(--bg-card);
    color: var(--fg);
    font: inherit;
    font-size: var(--fs-body);
    cursor: pointer;
  }

  .instruct button:disabled {
    opacity: 0.4;
    cursor: default;
  }

  .composer-notice {
    margin: 0;
    font-size: var(--fs-body-sm);
    overflow-wrap: anywhere;
  }

  .action-error {
    color: var(--c-error);
  }

  .send-unconfirmed {
    color: var(--c-waiting_permission);
  }

  /* File picker (ADR-0025): the input itself is hidden, the label acts as
     the visible 📎 button so the composer row stays compact. */
  .attach {
    display: inline-flex;
    align-items: center;
    padding: 0.5rem 0.7rem;
    border: 1px solid var(--line);
    border-radius: 0.4rem;
    background: var(--bg-card);
    cursor: pointer;
  }

  .attach input[type="file"] {
    display: none;
  }

  /* Disabled attach button (phase-15 15-15): the session_capabilities
     advertise supports_attachments=false (or is absent, fail-closed).
     Muted look and default cursor so it reads as unavailable; the tooltip
     ("このセッションでは未対応") carries the reason. */
  .attach-disabled {
    opacity: 0.4;
    cursor: default;
  }

  /* Composer capability hint (phase-15 15-16): fires only when the
     wrapper advertises supports_user_input_dialog=true with a
     user_input_modes list that excludes the current mode. Dim by default
     — informational, not an error. */
  .caps-hint {
    margin: 0 0 0.4rem;
    font-size: var(--fs-body-sm);
    color: var(--fg-dim);
  }

  /* Staged-attachment tray (file-upload spec / ADR-0025 F12 "to-send tray"):
     chips wrap onto multiple rows so 10 staged files (the spec cap) stay
     visible without pushing the composer off-screen. The count header
     mirrors MAX_STAGED so the operator sees how close they are to the cap. */
  .tray {
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
    margin-top: 0.4rem;
  }

  .tray-count {
    font-size: var(--fs-metadata);
    color: var(--fg-dim);
  }

  .tray-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-wrap: wrap;
    gap: 0.4rem;
  }

  .staged {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.3rem 0.6rem;
    border: 1px solid var(--line);
    border-radius: 0.3rem;
    background: var(--bg-card);
    font-size: var(--fs-body-sm);
    max-width: 100%;
    overflow: hidden;
  }

  .staged-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 18rem;
  }

  .staged button {
    border: none;
    background: transparent;
    color: var(--fg);
    cursor: pointer;
    font-size: var(--fs-body);
  }

  /* Per-upload progress bar (file-upload spec / ADR-0025 Stage C "g"): thin
     strip at the bottom edge of the chip, fed by uploadFile's onProgress
     callback. Only rendered while a transfer is in flight (progress > 0). */
  .staged-bar {
    position: absolute;
    bottom: 0;
    left: 0;
    right: 0;
    height: 2px;
    background: color-mix(in srgb, var(--c-thinking) 18%, transparent);
  }

  .staged-bar-fill {
    height: 100%;
    background: var(--c-thinking);
    transition: width 0.15s ease-out;
  }

  /* short (max-height 500px, ADR-0052 F8): 縦方向の圧縮のみ。composer は
     初期 1 行高でフォーカス時に拡張、dock 類は高さ上限 + 内部スクロール。
     dock の展開状態は変えない — 新しい request_id ごとに折りたたみを解除
     する契約 (pending を古い折りたたみで隠さない) を viewport 依存の初期
     状態で壊さないため。横レイアウトとシート最大高も不変。 */
  @media (max-height: 500px) {
    /* :placeholder-shown scopes the 1-line compression to an EMPTY
       composer — typed multi-line text must not get hidden the moment
       focus moves to the send button (クロエ外部レビュー N6). */
    .instruct textarea:placeholder-shown:not(:focus) {
      height: 2.8em;
      min-height: 0;
    }

    .permission-dock,
    .question-dock {
      max-block-size: 45%;
    }
  }
</style>
