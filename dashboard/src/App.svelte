<script lang="ts">
  import { SessionEnumeration } from "./lib/sessionEnumeration";
  import { onDestroy, onMount, tick, untrack } from "svelte";
  import { disposeMarkdownWorker } from "./lib/markdownWorker";
  import AgentCard from "./lib/AgentCard.svelte";
  import ActionMarkerDrawer from "./lib/ActionMarkerDrawer.svelte";
  import { OperatorQuestions } from "./lib/operatorQuestionStore.svelte";
  import { StateSheets } from "./lib/stateSheetStore.svelte";
  import StateSheetDialog from "./lib/StateSheetDialog.svelte";
  import { ActionMarkerAlerts, type ActionRequest } from "./lib/actionMarkers";
  import type { ActionMarker } from "@kaoiro/protocol";
  import { DeliveryPolicyStore } from "./lib/deliveryPolicyStore.svelte";
  import AgentDetail from "./lib/AgentDetail.svelte";
  import AgentGridShell from "./lib/AgentGridShell.svelte";
  import { authErrorMessage, oauthProviderLabel } from "./lib/login";
  import { PushDevice } from "./lib/push.svelte";
  import LanguageSelect from "./lib/LanguageSelect.svelte";
  import LaunchDialog from "./lib/LaunchDialog.svelte";
  import PersonaDetailDialog from "./lib/PersonaDetailDialog.svelte";
  import PersonaFace from "./lib/PersonaFace.svelte";
  import SettingsDrawer from "./lib/SettingsDrawer.svelte";
  import StatusLineHistoryDialog from "./lib/StatusLineHistoryDialog.svelte";
  import SessionLifecycleDialog from "./lib/SessionLifecycleDialog.svelte";
  import type { StatusLineSettings } from "./lib/statusLine";
  import { StatusLines } from "./lib/statusLines.svelte";
  import { RoomsStore } from "./lib/roomsStore.svelte";
  import OpenConversationsRow from "./lib/OpenConversations.svelte";
  import { partnersByAgent, type OpenConversations } from "./lib/openConversations";
  import RoomDialog from "./lib/RoomDialog.svelte";
  import RoomSeparator from "./lib/RoomSeparator.svelte";
  import AgentStripRoom from "./lib/AgentStripRoom.svelte";
  import { roomLamp } from "./lib/agentStripRooms";
  import { loadRoomFold, saveRoomFold } from "./lib/roomFold";
  import Modal from "./lib/Modal.svelte";
  import { executeBulkCleanup } from "./lib/bulkCleanup";
  import { copyRoomView, roomCleanupTargets, sameRoomSnapshot, sameRoomTargets, type RoomCleanupTargets } from "./lib/roomCleanup";
  import { LOBBY_ID, roomName, type Room, type RoomRequest } from "./lib/rooms";
  import { adjacentAgentId } from "./lib/agentNavigation";
  import { keepComposer, takeComposer, type KeptComposer } from "./lib/keptComposer";
  import { flick } from "./lib/flick";
  import {
    conversationEntryKey,
    isTimelineArrival,
  } from "./lib/conversationTimeline";
  import {
    beginTimelineReplay,
    clearTimelineReplay,
    completeTimelineReplay,
    computeStaleTimelineKeys,
    isTimelineReplayEnvelope,
    retainTimelineReplaysOfGeneration,
    type ActiveTimelineReplays,
  } from "./lib/timelineArrival";
  import {
    expressionFor,
    isFatigued,
    spriteStateFor,
    spriteUrlFor,
  } from "./lib/expression";
  import {
    own,
    agentDisplayName as resolveAgentDisplayName,
    projectDirectoryName as projectDirectoryNameFromEntry,
  } from "./lib/personaName";
  import type {
    AuthMethods,
    ConnectionStatus,
    DirectoryEntry,
    Envelope,
    ErrorIndexState,
    InterAgentDeliveryStatus,
    HostInfo,
    KaoiroConnection,
    PermissionCeilingConflictAxis,
    PersonaManifest,
    RunnerSessions,
    ServerHealth,
    SpawnResult,
    TaskTable,
    TicketRefreshResult,
    TranscriptIdentityIndex,
    WrapperBuildInfo,
  } from "./lib/protocol";
  import {
    connectKaoiro,
    decideWakeAction,
    defaultSocketUrl,
    describeResetRequester,
    dispatchOnlineWake,
    dropLatestError,
    EMPTY_ERROR_INDEX,
    fetchAuthMethods,
    fetchPersonaManifest,
    fetchServerHealth,
    filterAfterHistoryCleared,
    filterInterAgentTargetsByWatermark,
    formatAgentLabel,
    interAgentMessageOf,
    isReplyEnvelope,
    mergeTranscriptEntries,
    noteIfNewestError,
    applyProjectionEpoch,
    recomputeLatestError,
    RESTART_UNCONFIRMED,
    applyTaskEnvelope,
    purgeTasksForAgent,
    computeActiveTaskCountByAgent,
    createTranscriptIdentityIndex,
    activeTaskCountForDetail,
    runningTasksForDetail,
    mergeLiveTranscriptEntry,
    isProcessHeld,
  } from "./lib/protocol";
  import {
    isWaitTransition,
    registerNotificationWorker,
    notifyWait,
    notifyEscalation,
    notifyActionMarker,
    requestNotificationPermission,
  } from "./lib/notify";
  import { NotificationPreviews } from "./lib/notificationPreview";
  import { RELATIVE_TIME_TICK_MS } from "./lib/relativeTime";
  import { sortAgents } from "./lib/gridSort";
  import { currentLocale, msg } from "./lib/i18n/index.svelte";
  import { settings, setAgentTurnEnds } from "./lib/settings.svelte";
  import {
    clientBuildIdentity,
    formatBuildIdentity,
  } from "./lib/buildIdentity";

  onDestroy(disposeMarkdownWorker);

  // The document language follows the UI language (docs/reference/ui/i18n.md).
  $effect(() => {
    document.documentElement.lang = currentLocale();
  });

  let agents = $state<Record<string, Envelope>>({});
  let snapshotIncomplete = $state(false);
  let deliverySnapshotIncomplete = $state(false);
  let buildInfoIncomplete = $state(false);
  let historyIncomplete = $state(false);
  let hostsIncomplete = $state(false);
  let directoryIncomplete = $state(false);
  // Active subagent/workflow tasks (ADR-0019/0047/0048, issue #170),
  // nested agent_id -> task_id -> latest task envelope (M1 fix-round
  // composite key, 2026-08-09). Operator-only, twin of `directory`'s
  // lifecycle: seeded by the join-time snapshot, upserted (kind=started/
  // updated) or removed (kind=completed) by the live `onEnvelope`
  // handler below, purged per-agent on that agent's own `disconnected`
  // state_change (M3/クロエ M1 fix-round — see the onEnvelope branch
  // below for the race analysis), and cleared wholesale on logout in
  // endSession(). Deliberately NOT folded into `agents` (ADR-0019 F2: a
  // task envelope must never overwrite the parent's own state_change
  // slot).
  let tasks = $state<TaskTable>({});
  let deliveries = $state<Record<string, InterAgentDeliveryStatus>>({});
  let wrapperBuildInfos = $state<Record<string, WrapperBuildInfo>>({});
  // Restart-surviving identity ledger (ADR-0030) — every agent_id we have
  // ever spawned, with its persona. Merged with `agents` (live) below to
  // surface offline entries in their own section with a restore button.
  let directory = $state<Record<string, DirectoryEntry>>({});
  // Sticky per-agent restore/spawn failure hints (ADR-0030 D8). Cleared
  // when the agent next reports a live envelope or a subsequent
  // spawn_result for the same agent_id succeeds.
  let spawnErrors = $state<Record<string, string>>({});
  // Sticky error badge (issue #287, ふじ2 round1 M1): the transcript
  // (`logs`) is the source of truth, NOT the live envelope stream alone.
  // AgentCard's needs-attention badge otherwise tracks only the LIVE state
  // (waiting_permission/waiting_question/error), which an error result
  // clears within the same second when the state machine moves on to
  // waiting_input (protocol.md: error/done are momentary) — the operator
  // never sees it, AND a dashboard that was disconnected when the error
  // happened would never see it either (the error only ever arrives via
  // `onHistory`/replay for that connection, never as a live `onEnvelope`).
  //
  // `ackedErrorKeys` is the only piece of state (agent_id -> the entry key
  // that was acked); `unackedErrorKey` below is derived from it plus
  // `errorIndex.keyByAgent`.
  // In-memory only (こはく裁定 2026-09-05: reload re-arming the badge is
  // the safe-side default over a per-browser localStorage ack that would
  // not reach a second operator/tab) — cleared wholesale on logout()
  // alongside `logs` itself, so a later login's re-derived unackedErrorKey
  // does not carry a stale operator's ack forward onto a fresh session.
  let ackedErrorKeys = $state<Record<string, string>>({});
  // issue #304 (candidate A): this used to be a `$derived.by` that
  // rescanned EVERY agent's WHOLE transcript on every single `logs`
  // replacement -- catastrophic at scale (5 agents x 5000-entry history x
  // 100ms receive tick: only 9 of 30 composer keystrokes completed before
  // a 120s action timeout, vs. 30/30 on the pre-regression baseline).
  // Replaced with an incrementally-maintained index
  // (noteIfNewestError/recomputeLatestError/dropLatestError, protocol.ts)
  // that every `logs`-mutating path below updates explicitly -- unlike the
  // old derived, this is NOT automatic, so each call site owns keeping it
  // in sync (live onEnvelope / onHistory / onHistoryCleared / onHistoryReset
  // / onAgentDeleted / onSessionResetCompleted "clear" / logout --
  // onHistoryReplayEnvelope updates `logs` too but deliberately not this
  // index, see its own call site comment for why). Funneled through those
  // 3 shared helpers only, so the "newest is_error entry per agent"
  // invariant has one place it can go wrong, not seven.
  let errorIndex = $state<ErrorIndexState>(EMPTY_ERROR_INDEX);
  /** agent_id -> entry key, present only when that agent's newest is_error
   *  result has not yet been acked (opening its detail). */
  const unackedErrorKey = $derived.by<Record<string, string>>(() => {
    const result: Record<string, string> = Object.create(null);
    for (const [agentId, key] of Object.entries(errorIndex.keyByAgent)) {
      if (ackedErrorKeys[agentId] !== key) result[agentId] = key;
    }
    return result;
  });
  // Per-agent session-reset progress (ADR-0036 F7, phase-17 17-9). The
  // value is the mode being reset ("new" | "clear"); presence in the
  // map means the reset is between started and completed/failed, which
  // the Composer uses to disable input and show a progress line.
  // `requester` is the "director X (work W) が要求" sentence of a
  // director-origin reset (issue #677), else null.
  let sessionResets = $state<
    Record<string, { mode: "new" | "clear"; requester: string | null }>
  >({});
  // Per-agent reply transcript (operator-only, ADR-0012): log/result
  // envelopes accumulate here instead of overwriting the latest state.
  let logs = $state<Record<string, Envelope[]>>({});
  let transcriptIdentityIndexes = new Map<string, TranscriptIdentityIndex>();

  function rebuildTranscriptIdentityIndexes(
    transcripts: Record<string, Envelope[]>,
  ): void {
    transcriptIdentityIndexes = new Map(
      Object.entries(transcripts).map(([agentId, transcript]) => [
        agentId,
        createTranscriptIdentityIndex(transcript),
      ]),
    );
  }

  function replaceTranscriptIdentityIndex(
    agentId: string,
    transcript: Envelope[],
  ): void {
    transcriptIdentityIndexes.set(
      agentId,
      createTranscriptIdentityIndex(transcript),
    );
  }
  // #120: read marker belongs to this session owner, rather than the
  // response-timeline mount. Opening a detail unmounts the grid/timeline;
  // keeping it here prevents an already-read row from becoming unread again.
  let readTimelineEntryKeys = $state<ReadonlySet<string>>(new Set());
  // #121: live socket envelope が実際に transcript へ追加されたときだけ
  // timeline に渡す one-shot CSS animation marker。history / snapshot は
  // この state を更新しないため、初回一括描画では点滅しない。
  let newTimelineEntryKeys = $state<ReadonlySet<string>>(new Set());
  // `history_reset` begins JSONL replay. The wrapper's explicit completion
  // boundary clears this map, so replayed assistant rows never look like a
  // live arrival while the first post-replay assistant still does. Each
  // marker carries the connection generation that opened it, so an epoch
  // discard can drop the dead ones without cancelling a running replay.
  let activeTimelineReplays = $state<ActiveTimelineReplays>({});
  // Per-agent IA visibility watermark (issue #106). It changes only after
  // operator clear_history; session transitions do not affect display.
  let clearWatermarks = $state<Record<string, string>>({});
  // ADR-0051 D4: the server projection lifetime `logs` was merged against.
  // A different value on the next `history` push means the projection we
  // merged into is gone (server restart / AgentStates crash) and the local
  // baseline is a ghost.
  let projectionEpoch: string | null = null;
  // Live reply envelopes received since THIS connection joined, kept apart
  // from the baseline so an epoch mismatch can drop the stale merge target
  // without losing rows that arrived before the history push (D4 step 1).
  // Not $state: nothing renders from it.
  //
  // ふじ 30-10 must-fix M1: the window is one CONNECTION's join → that
  // connection's `history` push, NOT "between two history pushes". The
  // earlier version only ever reset on a push, so rows from a previous,
  // now-dead projection sat in the buffer and an epoch mismatch promoted
  // them straight back into the baseline — resurrecting the exact ghosts
  // D4 exists to kill. `connectionGeneration` bumps on every channel join
  // and `awaitingHistory` is the open/closed flag for the window.
  let connectionGeneration = $state(0);
  let awaitingHistory = false;
  let awaitingSnapshot = $state(false);
  let liveSinceJoin: Record<string, Envelope[]> = Object.create(null);
  // Ticking clock owned by App for the response-timeline pane (#25).
  // Passed to ResponseTimeline so its "N 分前" labels refresh live
  // without each row calling Date.now on its own. Advanced on
  // RELATIVE_TIME_TICK_MS by a setInterval in onMount; the same clock
  // also lets svelte-check track the reactivity chain cleanly.
  let now = $state(Date.now());
  let nowTimer: ReturnType<typeof setInterval> | undefined;
  // agent_id of the agent shown full-screen, or null for the grid.
  let selected = $state<string | null>(null);

  // Restart requests of the open detail view (issue #176), by agent: those
  // awaiting a reply, and those whose reply never came. Kept here because a
  // rejoin empties `agents` and remounts AgentDetail. Closing the view ends
  // both, and `restartView` drops the results that arrive after that.
  let restartPending = $state<ReadonlySet<string>>(new Set());
  let restartUnconfirmed = $state<ReadonlySet<string>>(new Set());
  let restartView = 0;
  $effect(() => {
    if (selected !== null) return;
    restartView += 1;
    restartPending = new Set();
    restartUnconfirmed = new Set();
  });

  function withAgent(
    ids: ReadonlySet<string>,
    agentId: string,
    present: boolean,
  ): ReadonlySet<string> {
    const next = new Set(ids);
    if (present) next.add(agentId);
    else next.delete(agentId);
    return next;
  }

  /** Rejects on a refusal and when nothing was sent. A missing reply is not
   *  a failure, so it resolves and is recorded in restartUnconfirmed. */
  async function restartAgent(agentId: string): Promise<void> {
    if (connection === null) return;
    const view = restartView;
    restartPending = withAgent(restartPending, agentId, true);
    try {
      await connection.restart(agentId);
      if (view === restartView) {
        restartUnconfirmed = withAgent(restartUnconfirmed, agentId, false);
      }
    } catch (error) {
      if (!(error instanceof Error) || error.message !== RESTART_UNCONFIRMED) {
        throw error;
      }
      if (view === restartView) {
        restartUnconfirmed = withAgent(restartUnconfirmed, agentId, true);
      }
    } finally {
      if (view === restartView) {
        restartPending = withAgent(restartPending, agentId, false);
      }
    }
  }
  // issue #287: opening an agent's detail is the ack for its sticky error
  // badge (unackedErrorKey above) — every `selected` write path (there are
  // several; see the assignments below) funnels through this one effect
  // instead of each call site remembering to ack. Acking records the
  // CURRENT key into ackedErrorKeys (not a delete) so a later reconnect
  // that re-delivers the same newest error via onHistory does not
  // re-arm the badge — only a genuinely NEWER error (a different key)
  // does.
  $effect(() => {
    const id = selected;
    const key = id === null ? undefined : unackedErrorKey[id];
    if (key !== undefined) {
      ackedErrorKeys = { ...ackedErrorKeys, [id as string]: key };
    }
  });
  // Timeline click の発話位置。AgentDetail は stable entry identity を DOM
  // anchor に照合して、該当箇所まで smooth scroll する (#118)。primitive の
  // entryKey しか渡さないため、同じ行の再クリックでは reactive 変化として
  // 届かない (現状は開き直し = 別 selected → 別 target なので実運用では
  // 問題にならないが、同一 detail 内での repeat click は N/A)。
  let timelineScrollTarget = $state<{ entryKey: string } | null>(null);
  // Viewport centre of the tile that opened the detail, for the expand
  // animation (#36); null when no tile origin is known.
  let origin = $state<{ x: number; y: number } | null>(null);
  let status = $state<ConnectionStatus>("connecting");
  let manifest = $state<PersonaManifest | null>(null);
  let personaGeneration = 0;
  let personaRequest: AbortController | undefined;
  let personaRefreshQueued = false;
  let personaSessionActive = false;
  let personaMembership: string | null = null;

  function invalidatePersonas(): void {
    personaGeneration += 1;
    personaRequest?.abort();
    personaRequest = undefined;
    manifest = null;
  }

  function refreshPersonasForAgents(): void {
    if (!personaSessionActive || awaitingSnapshot || destroyed) return;
    const references = Object.values(agents)
      .filter(e => e.state !== "disconnected" &&
        ["state_change", "permission_request", "question_request", "session_boundary"].includes(e.type) &&
        typeof e.persona?.id === "string" && typeof e.persona?.sprite_set === "string" &&
        e.persona.id !== "default" && e.persona.sprite_set !== "default")
      .map(e => JSON.stringify([e.persona!.id, e.persona!.sprite_set]));
    const key = JSON.stringify([...new Set(references)].sort());
    if (key === personaMembership) return;
    personaMembership = key;
    invalidatePersonas();
    if (personaRefreshQueued) return;
    personaRefreshQueued = true;
    queueMicrotask(() => {
      personaRefreshQueued = false;
      if (!personaSessionActive || awaitingSnapshot || destroyed) return;
      const generation = personaGeneration;
      personaRequest = new AbortController();
      void fetchPersonaManifest("", personaRequest.signal).then(result => {
        if (destroyed || !personaSessionActive || generation !== personaGeneration) return;
        if (result.kind === "ok") manifest = result.manifest;
        else if (result.kind === "unauthorized") sessionEnded();
      });
    });
  }

  // issue #218: server's own build identity, shown in the header. null on a
  // pre-#218 server / fetch failure.
  let serverHealth = $state<ServerHealth | null>(null);
  // Monotonic generation guard (MF-4): refreshServerHealth is called from two
  // independent triggers (mount / channel join) whose fetches can resolve
  // out of order — without this a slow EARLIER request could resolve after a
  // faster LATER one and clobber it with stale data.
  let serverHealthFetchGeneration = 0;
  let connection = $state<KaoiroConnection | null>(null);

  // (Re)fetches the server's own build identity (issue #218 round 2 MF-4).
  // Called on mount and on every channel (re)join (`onJoined` below — this IS
  // "server reconnect": a fresh join can follow a server redeploy).
  function refreshServerHealth(): void {
    const gen = ++serverHealthFetchGeneration;
    fetchServerHealth().then((next) => {
      if (gen === serverHealthFetchGeneration) serverHealth = next;
    });
  }

  // Launch UI (#22, operator-only). `hosts` and operator-ness both come from
  // the `hosts` push, which only operators receive — so its arrival is what
  // reveals the launch affordance. `spawnNotice` is a transient toast for the
  // runner's spawn outcome.
  let hosts = $state<HostInfo[]>([]);
  let ingestWarnings = $state<string[] | null>(null);
  let isOperator = $state(false);
  let clientListSupported = $state(false);
  // The join's operator-only hint keeps the editor mounted until hosts
  // arrives. Transport loss clears live capabilities, not this UI hint.
  let composerOperator = $state(false);
  const pushDevice = new PushDevice();
  let pushUser = $state<string>();
  let showPushSettings = $state(false);
  $effect(() => {
    if (isOperator && pushUser !== undefined) pushDevice.open(pushUser);
  });
  $effect(() => pushDevice.sync());
  const notificationPreviews = new NotificationPreviews();
  $effect(() => { if (!isOperator) notificationPreviews.clearSpeech(); });
  const policyStore = new DeliveryPolicyStore(() => ({ connection, operator: isOperator, connected: status === "connected" }));
  let showLaunch = $state(false);
  // The drawer also works without the connected operator sections.
  let showSettings = $state(false);
  let bulkResetRunning = $state(false);
  // A released or stale drawer must not unlock a later run's owner token.
  let nextBulkResetLockToken = 0;
  let activeBulkResetLockToken: number | null = null;

  function tryBeginBulkReset(): number | null {
    if (activeBulkResetLockToken !== null) return null;
    const token = ++nextBulkResetLockToken;
    activeBulkResetLockToken = token;
    bulkResetRunning = true;
    return token;
  }

  function endBulkReset(token: number): void {
    if (activeBulkResetLockToken !== token) return;
    activeBulkResetLockToken = null;
    bulkResetRunning = false;
  }
  // Persona pack detail modal (issue #232): the persona id whose detail
  // is open, or null. issue #232 MF-1 (director decision): the server
  // endpoint (GET /api/personas/:id) is operator/admin only — a custom
  // pack's personality.md is a system prompt that may carry proprietary
  // operating instructions. The `onOpenPersonaDetail` wiring site below
  // (AgentDetail only; grid cards open the agent detail instead) gates on
  // `isOperator` so a viewer session never even shows the click
  // affordance; viewer disclosure is a separate future decision
  // (ADR-0021 F7).
  let personaDetailId = $state<string | null>(null);

  // Agent status lines (issue 482). Held by agent id, independent of the card
  // set: the server announces a line from inside the write that makes its
  // agent visible, which can precede the envelope that creates the card.
  const statusLines = new StatusLines();
  const markerAlerts = new ActionMarkerAlerts();
  const questions = new OperatorQuestions();
  const stateSheets = new StateSheets(() => connection);
  let actionMarkers = $state.raw(new Map<string, ActionMarker[]>());
  let actionRequests = $state.raw(new Map<string, ActionRequest[]>());
  let markerSnapshotReady = $state(false);
  let markerClearSupported = $state(false);
  let showMarkerDrawer = $state(false);
  let markerGeneration = $state(0);
  const actionNeededCount = $derived(
    [...actionMarkers.values(), ...actionRequests.values()]
      .reduce((count, rows) => count + rows.length, questions.open.length),
  );

  function resetMarkerConnection(): void {
    markerGeneration++;
    markerAlerts.resetConnection();
    actionMarkers = new Map();
    actionRequests = new Map();
    showMarkerDrawer = false;
    markerSnapshotReady = false;
  }

  function refreshActionMarkers(
    agentId: string, rows: ActionMarker[], raisedId: string | undefined,
    requests: ActionRequest[],
  ): void {
    if (!isOperator) return;
    const nextRequests = new Map(actionRequests);
    if (requests.length > 0) nextRequests.set(agentId, requests);
    else nextRequests.delete(agentId);
    actionRequests = nextRequests;
    const previous = actionMarkers.get(agentId) ?? [];
    const next = new Map(actionMarkers);
    if (rows.length > 0) next.set(agentId, rows);
    else next.delete(agentId);
    actionMarkers = next;
    if (raisedId && markerAlerts.attempt(
      agentId, raisedId, previous, performance.now(),
    )) {
      const generation = markerGeneration;
      const title = own(agents, agentId)?.display_name ??
        own(directory, agentId)?.display_name ?? msg().app.actionNeeded;
      notifyActionMarker(agentId, raisedId, title, msg().app.actionNeeded, () =>
        isOperator && generation === markerGeneration,
      );
    }
  }
  let statusLineSettings = $state<StatusLineSettings | null>(null);
  let statusHistoryAgentId = $state<string | null>(null);
  let sessionLifecycleAgentId = $state<string | null>(null);
  let sessionLifecycleRefreshSeq = $state(0);

  // Rooms (issue #537). The snapshot is pushed after the join and after each
  // change; until one arrives (an older server, or rooms the server could not
  // read) the grid stays flat and no room control is offered.
  const rooms = new RoomsStore(() => isOperator);
  let showStateSheet = $state(false);
  const sheetRooms = $derived(rooms.group<string>([], (id) => id, true)
    .flatMap((group) => group.room && group.room !== "unknown"
      ? [group.room] : []));
  // Null when the held sets cannot tell where the agent is.
  function sheetPresence(agentId: string, roomId: string): boolean | null {
    if (!Object.hasOwn(agents, agentId) && !Object.hasOwn(directory, agentId)) {
      return awaitingSnapshot || snapshotIncomplete || directoryIncomplete
        ? null : false;
    }
    const at = rooms.roomOf(agentId);
    return at?.kind === "room" ? at.id === roomId : null;
  }
  function representativeName(room: Room): string | null {
    const id = room.representative;
    return id && sheetPresence(id, room.id) ? agentDisplayName(id) : null;
  }
  let roomRequest = $state<RoomRequest | null>(null);
  // The grid's room controls follow this display setting (issue 1098); it is
  // kept out of canManageRooms so that switching it off never closes a room
  // dialog or a cleanup confirmation that is already open.
  const showRoomControls = $derived(settings.gridRoomControlsEnabled);
  const canManageRooms = $derived(
    isOperator && connection !== null && status === "connected" && rooms.view.kind === "loaded",
  );
  const roomList = $derived(rooms.view.kind === "loaded" ? rooms.view.rooms : []);

  // Issue #536. Null until this connection was sent one: nothing is said about
  // conversations then. Every role is sent the same shape.
  let openConversations = $state.raw<OpenConversations | null>(null);
  const partners = $derived(partnersByAgent(openConversations?.rows ?? []));

  let roomCleanup = $state<{
    room: Room; connection: KaoiroConnection; generation: number;
    token: number; targets: RoomCleanupTargets; trigger: HTMLElement | null;
  } | null>(null);
  let roomCleanupBusy = $state(false);

  function cleanupCurrent(api: KaoiroConnection, generation: number): boolean {
    return connection === api && connectionGeneration === generation && canManageRooms
      && !awaitingSnapshot && !snapshotIncomplete;
  }

  function cancelRoomCleanup(): void {
    if (roomCleanupBusy || roomCleanup === null) return;
    const trigger = roomCleanup.trigger;
    endBulkReset(roomCleanup.token);
    roomCleanup = null;
    void tick().then(() => { if (trigger?.isConnected) trigger.focus(); });
  }

  async function prepareRoomCleanup(room: Room): Promise<void> {
    if (!connection || !canManageRooms || awaitingSnapshot || snapshotIncomplete) return;
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const token = tryBeginBulkReset();
    if (token === null) return;
    const api = connection;
    const generation = connectionGeneration;
    const snapshot = copyRoomView(rooms.view);
    let keepLock = false;
    try {
      const conversations = await api.listConversations("room_cleanup");
      const targets = roomCleanupTargets(room.id, rooms.view, agents, conversations);
      if (conversations.incomplete || targets === null
          || !sameRoomSnapshot(snapshot, rooms.view)) {
        if (cleanupCurrent(api, generation)) showNotice(msg().rooms.cleanupStale);
        return;
      }
      roomCleanup = { room, connection: api, generation, token, targets, trigger };
      keepLock = true;
    } catch {
      if (cleanupCurrent(api, generation)) showNotice(msg().rooms.cleanupStale);
    } finally {
      if (!keepLock) {
        endBulkReset(token);
        void tick().then(() => { if (trigger?.isConnected) trigger.focus(); });
      }
    }
  }

  async function confirmRoomCleanup(): Promise<void> {
    const target = roomCleanup;
    if (target === null || roomCleanupBusy) return;
    roomCleanupBusy = true;
    const current = () => cleanupCurrent(target.connection, target.generation);
    try {
      if (!current()) return;
      const conversations = await target.connection.listConversations(
        "room_cleanup",
      );
      const latest = roomCleanupTargets(target.room.id, rooms.view, agents, conversations);
      if (conversations.incomplete || !sameRoomTargets(target.targets, latest)) {
        if (current()) showNotice(msg().rooms.cleanupStale);
        return;
      }
      const summary = await executeBulkCleanup(target.connection, target.targets.conversationIds,
        target.targets.agentIds, current, () => agents);
      if (summary !== null) showNotice(msg().settingsDrawer.bulkSummary(summary));
    } catch {
      if (current()) showNotice(msg().rooms.cleanupStale);
    } finally {
      roomCleanupBusy = false;
      roomCleanup = null;
      endBulkReset(target.token);
      void tick().then(() => { if (target.trigger?.isConnected) target.trigger.focus(); });
    }
  }

  $effect(() => {
    if (roomCleanup !== null && !roomCleanupBusy
        && !cleanupCurrent(roomCleanup.connection, roomCleanup.generation)) cancelRoomCleanup();
  });

  function openRoomMove(agentId: string): void {
    const ref = rooms.roomOf(agentId);
    roomRequest = {
      mode: "move",
      agentId,
      label: agentDisplayName(agentId),
      currentRoomId: ref?.kind === "room" ? ref.id : null,
    };
  }
  let spawnNotice = $state<string | null>(null);
  let spawnNoticeTimer: ReturnType<typeof setTimeout> | undefined;
  // spawn の immediate reply は新 agent が state_change を出す前に届くため、
  // 文字列を showNotice で固定すると label が永久に bare id のまま (#).
  // SpawnResult をそのまま保持して spawnResultText を $derived 化、 agents
  // の更新で label が自然に追従するようにする。
  let pendingSpawnResult = $state<SpawnResult | null>(null);
  let pendingSpawnTimer: ReturnType<typeof setTimeout> | undefined;
  // Latest resume candidates from enumerate_sessions (#22 phase-1); the
  // dialog matches them to its current host/cwd selection.
  const enumeration = new SessionEnumeration();
  let runnerSessions = $state<RunnerSessions | null>(null);
  let deletingAllOffline = $state(false);

  // Transient action notice (spawn outcome, or a stop/restore failure that
  // would otherwise fail silently, #22).
  function showNotice(message: string): void {
    spawnNotice = message;
    clearTimeout(spawnNoticeTimer);
    spawnNoticeTimer = setTimeout(() => (spawnNotice = null), 6000);
  }

  // issue #397: renders which axis to narrow, and to what, before a reset
  // blocked by an Antigravity permission-ceiling conflict can succeed.
  function formatCeilingConflictHint(
    axes: PermissionCeilingConflictAxis[],
  ): string {
    const sandbox = axes.find(
      (axis) =>
        axis.axis === "sandbox" && axis.current === "danger-full-access",
    );
    const network = axes.find((axis) => axis.axis === "network_access");
    if (sandbox !== undefined && network !== undefined) {
      const otherAxes = axes
        .filter(
          (axis) => axis.axis !== "sandbox" && axis.axis !== "network_access",
        )
        .map((axis) => ceilingNarrowText(axis));
      return [
        msg().app.ceilingSandboxFixed({ ceiling: String(sandbox.ceiling) }),
        msg().app.ceilingNetworkNarrow({ ceiling: String(network.ceiling) }),
        ...otherAxes,
      ].join("; ");
    }
    return axes.map((axis) => ceilingNarrowText(axis)).join("; ");
  }

  function ceilingNarrowText(axis: PermissionCeilingConflictAxis): string {
    return msg().app.ceilingNarrow({
      axis: axis.axis,
      ceiling: String(axis.ceiling),
      current: String(axis.current),
    });
  }

  function notifySpawn(result: SpawnResult): void {
    // 文字列ではなく結果オブジェクトを $state に持たせて、 表示文字列は
    // spawnNoticeText が $derived で agents 更新に追従する形にする (#)。
    pendingSpawnResult = result;
    clearTimeout(pendingSpawnTimer);
    pendingSpawnTimer = setTimeout(() => (pendingSpawnResult = null), 6000);
  }

  // 表示用の単一窓口 — spawn 結果と汎用 notice を統合し、 spawn 結果は
  // agents の更新で label が自然に解決される。 spawn 結果が優先 (操作員の
  // アクションへの直接応答なので)。
  const spawnNoticeText = $derived.by<string | null>(() => {
    if (pendingSpawnResult !== null) {
      const { agent_id: id, ok, reason } = pendingSpawnResult;
      const label = formatAgentLabel(agents, id);
      if (ok) return msg().app.spawnStarted({ label });
      // Only an agent already listed as offline: a launch the operator has
      // just started is in neither list, and keeps the ordinary wording.
      const offline = offlineEntries.find((tile) => tile.id === id);
      return offline && isProcessHeld(offline.envelope.state, reason)
        ? msg().app.restoreHeld({
            label: formatAgentLabel(agents, id, directory),
          })
        : msg().app.spawnFailed({ label, reason: reason ?? "error" });
    }
    return spawnNotice;
  });

  // Surface a control-command failure (stop / restore) that the grid buttons
  // would otherwise only console.warn (#22).
  function notifyActionError(action: "terminate" | "restore", err: unknown): void {
    const reason = err instanceof Error ? err.message : "error";
    showNotice(
      action === "terminate"
        ? msg().app.terminateFailed({ reason })
        : msg().app.restoreFailed({ reason }),
    );
  }

  // Ends the process a runner still holds for an offline agent (issue #1880).
  // Once the stop is relayed, the refusal that offered it is stale, so Restore
  // comes back. A relayed stop is not proof that the process has exited.
  async function terminateHeld(agentId: string): Promise<void> {
    if (connection === null) return;
    // The operator is acting on this agent's refusal; let what follows show.
    // Another agent's result stays.
    if (pendingSpawnResult?.agent_id === agentId) pendingSpawnResult = null;
    try {
      await connection.stop(agentId);
    } catch (error) {
      notifyActionError("terminate", error);
      return;
    }
    const { [agentId]: _drop, ...rest } = spawnErrors;
    spawnErrors = rest;
    showNotice(msg().app.heldTerminateRequested({
      label: formatAgentLabel(agents, agentId, directory),
    }));
  }

  // Login form (案A): shown when there is no live session — first load with
  // no usable cookie, after logout, or on a revoked-session 401. Submitting
  // exchanges the typed token for the httpOnly cookie (POST /session/new),
  // then opens the socket. The token is a shared viewer/operator secret
  // (ADR-0011), not a personal account; issue #65 tracks real auth.
  let needLogin = $state(false);
  let loginToken = $state("");
  let loginError = $state<string | null>(null);
  let loginBusy = $state(false);
  // Which login paths the server offers (issue #65 / ADR-0042), fetched at
  // startup. Defaults to token-only so a pre-#65 server (auth-methods
  // 404/unreachable) keeps today's behavior — see fetchAuthMethods.
  let authMethods = $state<AuthMethods>({ token: true, oauth: [] });

  // The first auth check (onMount) is async; until it resolves, render a
  // neutral loading state instead of flashing the dashboard before we know
  // whether a session exists.
  let authChecked = $state(false);

  // Connection lifecycle refs shared by mount / login / logout. The join
  // epoch is reactive so child controls can invalidate work on same-object
  // channel rejoin; timers and DOM handlers remain plain refs.
  let refreshTimer: ReturnType<typeof setInterval> | undefined;
  let destroyed = false;
  let webAvailable = $state(false);
  // Handlers for tab-visibility / network-online wake-ups (issue #119).
  // Retained across startSession / endSession so removeEventListener can pair
  // the exact function references addEventListener registered.
  let wakeHandler: (() => void) | undefined;
  let visibilityHandler: (() => void) | undefined;
  let logoutChannel: BroadcastChannel | undefined;
  // Counts the sign-ins this page started, from the token request on. Only the
  // newest may change the login form or open the connection.
  let connectAttempt = 0;
  // The user the server names in this page's first ticket (issue 1927). Null
  // when it names none, and for good after a logout or a ticket of another one.
  let pageUser: string | null | undefined;
  let kept: KeptComposer | null = null;
  let firstSnapshot = true;
  let detail = $state<ReturnType<typeof AgentDetail> | null>(null);

  function noteUser(user: string | null = null): void {
    if (pageUser === undefined) pageUser = user;
    if (pageUser === user) return;
    pageUser = null;
    kept = null;
  }

  // Asked once by each new detail view, so an open one never receives it.
  function takeKept(agentId: string): KeptComposer | null {
    const mine = kept?.agentId === agentId ? kept : null;
    if (mine) kept = null;
    return mine;
  }
  // Timestamp when the tab last went hidden (issue #119). shouldForceReconnectOnVisible
  // (protocol.ts) decides on visible-resume whether the gap crossed the
  // heartbeat-horizon threshold and a full socket rebuild is warranted.
  let hiddenAt: number | null = null;

  // Live grid: agents whose wrapper is currently connected (state !== disconnected).
  // Disconnected agents move to the offline section below so restore UX is
  // consistent whether the server restarted (directory-only) or only the
  // wrapper died (live disconnected — hot reload / crash / network hiccup).
  const sorted = $derived(
    sortAgents(
      Object.values(agents).filter(
        (envelope) => envelope.state !== "disconnected",
      ),
      settings.gridSort,
    ),
  );
  // Active-task tally per parent agent_id (ADR-0019 F4 concurrency:
  // +1 on started, -1 on completed — `tasks`'s nested shape (M1 fix-
  // round) makes this a plain per-agent key count, since `tasks` itself
  // is already the authoritative "currently active" set: kind=completed
  // removes the entry in the onEnvelope handler below, so every
  // remaining entry IS an active task). Drives AgentCard's 頭上リング
  // (issue #170; issue #233: the active dot COUNT, one per task, not an
  // on/off flag — no separate numeric text display though, こはく scoping).
  // M2 fix-round (2026-08-09, ふじ round 2): the computation itself moved
  // to protocol.ts's `activeTaskCountByAgent` so it is unit-testable
  // (including the Object.create(null) fix for agent_id="__proto__") —
  // see that function's doc comment for the full rationale.
  const activeTaskCountByAgent = $derived.by(() => computeActiveTaskCountByAgent(tasks));
  // Everything not in the live grid: directory entries with NO AgentStates
  // envelope (server restarted, ADR-0030) AND live entries whose state is
  // `disconnected` (wrapper died, server survived). Both are restore
  // candidates; unifying them here keeps the operator's UX identical across
  // failure modes.
  type OfflineTile = {
    id: string;
    envelope: Envelope;
    directoryOnly: boolean;
  };
  const offlineEntries = $derived<OfflineTile[]>(
    [
      ...Object.entries(directory)
        .filter(([id]) => !Object.hasOwn(agents, id))
        .map(([id, entry]): OfflineTile => ({
          id,
          envelope: directoryEnvelope(id, entry),
          directoryOnly: true,
        })),
      ...Object.values(agents)
        .filter((env) => env.state === "disconnected")
        .map((env): OfflineTile => ({
          id: env.agent_id,
          // AgentDirectory name projection (issue #187 段階3, ふじ
          // MF-3 レビュー指摘) — see projectDirectoryName's own doc.
          envelope: projectDirectoryName(env, own(directory, env.agent_id)),
          directoryOnly: false,
        })),
    ].sort((a, b) => a.id.localeCompare(b.id)),
  );
  // The live grid keeps an empty room (the operator manages it there); the
  // offline section lists only rooms that hold a tile.
  const liveGroups = $derived(rooms.group(sorted, (envelope) => envelope.agent_id, true));
  const offlineGroups = $derived(rooms.group(offlineEntries, (tile) => tile.id, false));

  let foldedGridRooms = $state(new Set(loadRoomFold()));
  $effect(() => {
    const view = rooms.view;
    if (view.kind !== "loaded") return;
    untrack(() => {
      const valid = new Set(view.rooms.map((room) => `room:${room.id}`));
      const next = new Set([...foldedGridRooms].filter(
        (key) => !key.startsWith("room:") || valid.has(key),
      ));
      if (next.size !== foldedGridRooms.size) {
        foldedGridRooms = next;
        saveRoomFold([...next]);
      }
    });
  });
  function toggleGridRoom(key: string): void {
    const next = new Set(foldedGridRooms);
    if (next.has(key)) next.delete(key); else next.add(key);
    foldedGridRooms = next;
    saveRoomFold([...next]);
  }

  const stripGroups = $derived(liveGroups.filter((group) => group.items.length > 0));
  const selectedStripKey = $derived.by(() => {
    if (selected === null) return null;
    const ref = rooms.roomOf(selected);
    return ref === null ? null : ref.kind === "unknown" ? "unknown" : `room:${ref.id}`;
  });
  const loneLobby = $derived(rooms.view.kind === "loaded" && rooms.view.rooms.length === 1
    && rooms.view.rooms[0]?.id === LOBBY_ID && !stripGroups.some((group) => group.key === "unknown"));
  let openStripRooms = $state(new Set<string>());
  let lastStripAgent: string | null = null;
  let lastStripKey: string | null = null;
  $effect(() => {
    const id = selected;
    const key = selectedStripKey;
    const view = rooms.view;
    untrack(() => {
      if (id === null) {
        openStripRooms = new Set();
        lastStripAgent = null;
        lastStripKey = null;
        return;
      }
      const next = new Set(openStripRooms);
      if (view.kind === "loaded") {
        for (const held of next) {
          if (held.startsWith("room:") && !view.rooms.some((room) => `room:${room.id}` === held)) next.delete(held);
        }
      }
      if (id !== lastStripAgent) { lastStripAgent = id; lastStripKey = null; }
      if (key !== null && key !== lastStripKey) {
        next.add(key);
        lastStripKey = key;
      }
      openStripRooms = next;
    });
  });
  function toggleStripRoom(key: string): void {
    const next = new Set(openStripRooms);
    if (next.has(key)) next.delete(key); else next.add(key);
    openStripRooms = next;
  }
  $effect.pre(() => {
    const groups = stripGroups;
    untrack(() => {
      const focused = document.activeElement;
      if (!(focused instanceof HTMLElement) || !focused.dataset.stripAgent) return;
      const agentId = focused.dataset.stripAgent;
      const destination = groups.find((group) => group.items.some((item) => item.agent_id === agentId));
      void tick().then(() => {
        if (document.activeElement === focused && focused.isConnected && !focused.closest('[aria-hidden="true"]')) return;
        if (document.activeElement !== document.body && document.activeElement !== focused) return;
        const group = [...document.querySelectorAll<HTMLElement>("[data-strip-key]")]
          .find((element) => element.dataset.stripKey === destination?.key);
        const chip = group && [...group.querySelectorAll<HTMLButtonElement>("[data-strip-agent]")]
          .find((element) => element.dataset.stripAgent === agentId);
        const target = chip && !chip.closest('[aria-hidden="true"]') ? chip : group?.querySelector<HTMLButtonElement>(".room-toggle");
        (target ?? document.querySelector<HTMLButtonElement>("button.back"))?.focus();
      });
    });
  });

  // AgentDirectory is the authoritative display_name SoT (issue #187
  // 段階3, ふじ MF-3 レビュー指摘, wire field revised issue #209 D19):
  // a CONNECTED agent's own wrapper re-emits state_change immediately
  // after applying a rename (display_name sync), so its AgentStates
  // envelope converges on its own. A DISCONNECTED agent has no wrapper
  // to do that — its stale AgentStates envelope would otherwise show
  // the pre-rename display_name forever, even after AgentDirectory (and
  // the operator's own rename click, via its reply + the live
  // `directory` broadcast) has already moved on. This projects the
  // current directory `display_name` onto a live envelope whenever the
  // two diverge; `persona` (canonical) is untouched — rename never
  // mutates it (issue #209 D19, ADR-0030 D2), so the live envelope's own
  // `persona` already has the correct, unchanging value.
  function projectDirectoryName(
    envelope: Envelope,
    dirEntry: DirectoryEntry | undefined,
  ): Envelope {
    return projectDirectoryNameFromEntry(envelope, dirEntry);
  }

  // Synthesizes a minimal Envelope from a directory-only entry so AgentCard
  // can render it with the existing disconnected styling. `state=disconnected`
  // is what unlocks the restore button; live-disconnected tiles pass their
  // real envelope through instead (they carry the last session_id / ext).
  // `persona` carries through only when BOTH `name`/`sprite_set` resolved
  // server-side (issue #209 D21 "typed unresolved") — a partial persona is
  // never synthesized; `spriteUrlFor` already treats an absent `persona` /
  // `sprite_set` as "no sprite, fall back to the CSS face".
  function directoryEnvelope(id: string, entry: DirectoryEntry): Envelope {
    return {
      version: "0",
      agent_id: id,
      ...(entry.persona.name !== undefined && entry.persona.sprite_set !== undefined
        ? {
            persona: {
              id: entry.persona.id,
              name: entry.persona.name,
              sprite_set: entry.persona.sprite_set,
            },
          }
        : {}),
      display_name: entry.display_name,
      ts: "",
      type: "state_change",
      state: "disconnected",
    };
  }

  function markTimelineEntryRead(key: string): void {
    if (readTimelineEntryKeys.has(key)) return;
    readTimelineEntryKeys = new Set(readTimelineEntryKeys).add(key);
  }

  function consumeTimelineArrival(key: string): void {
    if (!newTimelineEntryKeys.has(key)) return;
    const next = new Set(newTimelineEntryKeys);
    next.delete(key);
    newTimelineEntryKeys = next;
  }

  /** Removes ephemeral timeline state for a specific set of stale keys.
   * ふじ再レビュー must-fix (2026-07-25): the previous "prune all of the
   * agent's rows" version dropped read/pulse state for entries that
   * filterAfterHistoryCleared kept alive, so previously-read rows
   * reappeared as unread. Callers now compute the actual
   * before→after diff via computeStaleTimelineKeys and pass only the
   * discarded keys; full-drop cases (agent_deleted) still pass every key.
   */
  function pruneTimelineStateByKeys(stale: Set<string>): void {
    if (stale.size === 0) return;
    readTimelineEntryKeys = new Set(
      [...readTimelineEntryKeys].filter((key) => !stale.has(key)),
    );
    newTimelineEntryKeys = new Set(
      [...newTimelineEntryKeys].filter((key) => !stale.has(key)),
    );
  }

  /** Drops the ephemeral timeline state derived from a discarded history.
   * `retainReplaysOfGeneration` keeps the replay markers opened on that
   * connection: an epoch discard invalidates the BASELINE, not the replay
   * the current wrapper still has in flight, and cancelling its marker made
   * every remaining replayed row pulse as a live arrival. `null` (logout)
   * wipes everything. */
  function clearTimelineState(
    retainReplaysOfGeneration: number | null = null,
  ): void {
    readTimelineEntryKeys = new Set();
    newTimelineEntryKeys = new Set();
    activeTimelineReplays =
      retainReplaysOfGeneration === null
        ? {}
        : retainTimelineReplaysOfGeneration(
            activeTimelineReplays,
            retainReplaysOfGeneration,
          );
  }

  /** What a `/clear` leaves in the pane: THIS reset's own session_boundary
   * marker and nothing else (ADR-0036 F3 復元, 2026-07-24). Matched by
   * `request_id` rather than by type, because prior /new・/clear markers
   * still held locally would otherwise survive and the pane would show 2+
   * boundary lines instead of exactly one. Shared by the `logs` update and
   * the join-window buffer mirror so the two cannot drift.
   */
  function retainClearMarkerOnly(
    rows: Envelope[],
    requestId: unknown,
  ): Envelope[] {
    return rows.filter(
      (entry) =>
        entry.type === "session_boundary" &&
        (entry.payload as { request_id?: unknown } | undefined)?.request_id ===
          requestId,
    );
  }

  /** Applies to the join-window buffer the same transformation just applied
   * to `logs`. The buffer becomes the baseline when an epoch mismatch
   * discards the old one (D4 step 1), so a clear / reset / delete that the
   * buffer never saw would come back to life exactly then — the case ふじ
   * 30-10 M1 flagged alongside the window boundary itself. */
  function mirrorIntoLiveBuffer(
    agentId: string,
    transform: (rows: Envelope[]) => Envelope[],
  ): void {
    const rows = liveSinceJoin[agentId];
    if (rows === undefined) return;
    const next = transform(rows);
    if (next.length === 0) {
      delete liveSinceJoin[agentId];
      return;
    }
    liveSinceJoin[agentId] = next;
  }

  // A directory entry is enough to render a read-only offline detail. This
  // makes durable IA rows clickable even immediately after a server restart,
  // before their sender has reconnected and emitted a live state envelope.
  const selectedEnvelope = $derived.by<Envelope | null>(() => {
    if (selected === null) return null;
    const live = own(agents, selected);
    const entry = own(directory, selected);
    if (live === undefined) {
      return entry ? directoryEnvelope(selected, entry) : null;
    }
    // AgentDirectory name projection (issue #187 段階3, ふじ MF-3 レビ
    // ュー指摘) — see projectDirectoryName's own doc. Applies even to a
    // LIVE (non-disconnected) selection: this closes the same gap for
    // the brief window between a rename reply landing and this agent's
    // own wrapper re-emitting state_change.
    return projectDirectoryName(live, entry);
  });
  // State changes (including worktree moves) update the execution cwd only.
  let detailRestoreCwd = $state<string | null>(null);
  const selectedVisible = $derived(selectedEnvelope !== null);
  const restoreCwdKey = $derived(
    isOperator && status === "connected" && connection !== null &&
      selectedVisible && selected !== null
      ? `${connectionGeneration}:${selected}`
      : null,
  );
  $effect(() => {
    const key = restoreCwdKey;
    const id = selected;
    const api = connection;
    detailRestoreCwd = null;
    if (key === null || id === null || api === null) return;
    let current = true;
    void api.getRestoreCwd(id).then(
      (cwd) => {
        if (current && restoreCwdKey === key && connection === api) {
          detailRestoreCwd = cwd;
        }
      },
      () => { /* Omit the optional path if the read failed. */ },
    );
    return () => { current = false; };
  });
  $effect(() => {
    const envelope = selectedEnvelope;
    if (envelope) untrack(() => policyStore.seed(envelope));
  });
  $effect(() => {
    const id = selected;
    return () => { if (id) untrack(() => policyStore.clearNotice(id)); };
  });
  // Detail navigation follows the live grid's displayed order. Disconnected
  // cards live in a separate collapsed section and are intentionally absent
  // from the ring, matching the existing detail header's live-agent strip.
  const navigableAgentIds = $derived(
    liveGroups.flatMap((group) => group.items.map((envelope) => envelope.agent_id)),
  );
  const previousAgentId = $derived(
    selected === null
      ? null
      : adjacentAgentId(navigableAgentIds, selected, -1),
  );
  const nextAgentId = $derived(
    selected === null
      ? null
      : adjacentAgentId(navigableAgentIds, selected, 1),
  );

  function selectAdjacentAgent(agentId: string | null): void {
    if (agentId === null ||
        (!Object.hasOwn(agents, agentId) && !Object.hasOwn(directory, agentId))) return;
    // Side navigation originates from the detail itself, not a grid tile.
    // Avoid replaying the expand-from-card animation with a stale origin.
    origin = null;
    timelineScrollTarget = null;
    selected = agentId;
  }

  function agentDisplayName(agentId: string): string {
    return resolveAgentDisplayName(agentId, agents, directory);
  }

  // Opens the client socket with the given auth and starts the cookie-slide
  // timer after the HTTP session cookie has been established.
  function startSession(
    connectOpts: { token?: string; ticket?: string },
    slideNow: boolean,
  ): void {
    status = "connecting";
    personaSessionActive = true;
    // A WebSocket ticket lives for only 30 seconds. Keep its minting here,
    // next to the cookie-owned session lifecycle, while protocol.ts gates
    // every reconnect (including Phoenix's native retry) on this callback.
    // Only 401 is terminal; a transient failed request is retried by the
    // connection without ever reusing the expired ticket.
    const ticketRefreshOptions =
      connectOpts.ticket === undefined
        ? {}
        : {
            refreshTicket: async (
              signal: AbortSignal,
            ): Promise<TicketRefreshResult> => {
              const res = await fetch("/session/ticket", { signal });
              if (res.status === 401) return { kind: "unauthorized" };
              if (!res.ok) {
                throw new Error(`ticket refresh failed (${res.status})`);
              }
              const body = (await res.json()) as { ticket?: string; user?: string };
              if (typeof body.ticket !== "string" || body.ticket === "") {
                throw new Error("ticket refresh returned no ticket");
              }
              signal.throwIfAborted();
              if (pushUser !== (body.user ?? "")) questions.reset();
              noteUser(body.user);
              pushUser = body.user ?? "";
              return { kind: "ok", ticket: body.ticket };
            },
            onTicketRefreshUnauthorized: (): void => {
              if (!destroyed) sessionEnded();
            },
          };
    connection = connectKaoiro(
      defaultSocketUrl(location),
      {
        onStatus: (next) => { status = next; if (next !== "connected") policyStore.disconnect(); },
        onDeliveryPolicyControl: (available) => { policyStore.available = available; if (!available) policyStore.disconnect(); },
        onDeliveryPolicyChanged: (id, view) => policyStore.event(id, view),
        onClientListSupport: (value) => { clientListSupported = value; },
        // issue #1880: a launch refusal offers Terminate, and one kept past
        // its join may describe an agent that has since returned.
        onJoinEnded: () => {
          questions.suspend();
          stateSheets.reset();
          notificationPreviews.invalidate(); spawnErrors = {};
        },
        onJoined: () => {
          composerOperator = clientListSupported;
          notificationPreviews.invalidate();
          sessionLifecycleAgentId = null;
          sessionLifecycleRefreshSeq = 0;
          policyStore.reset();
          invalidatePersonas();
          personaMembership = null;
          // A fresh connection: everything the previous one buffered belongs
          // to a projection this connection has not been told about yet, and
          // its replay markers can never be completed (the wrapper restarts
          // its own handshake per connection). The three independently pushed
          // snapshot projections go with them, before the first new frame
          // arrives, so a partial rejoin is absent rather than mixed-generation.
          enumeration.reset();
          runnerSessions = null;
          connectionGeneration += 1;
          agents = {};
          tasks = {};
          deliveries = {};
          wrapperBuildInfos = {};
          snapshotIncomplete = false;
          deliverySnapshotIncomplete = false;
          awaitingSnapshot = true;
          buildInfoIncomplete = false;
          historyIncomplete = false;
          hostsIncomplete = false;
          directoryIncomplete = false;
          awaitingHistory = true;
          liveSinceJoin = Object.create(null);
          activeTimelineReplays = retainTimelineReplaysOfGeneration(
            activeTimelineReplays,
            connectionGeneration,
          );
          // issue #276 review follow-up (ふじ round3 must-fix): `hosts`
          // and the `isOperator` it implies were the ONE projection this
          // reset list omitted. onHosts (below) is the only place that
          // sets isOperator = true, so a role downgrade mid-session
          // (server-side role drift disconnects the socket; agents_channel.ex
          // only pushes "hosts" to an operator-capable role on join) means
          // the rejoin as a viewer never fires onHosts again — isOperator
          // stayed true from the PREVIOUS, since-revoked operator session.
          // The server still rejects any operator-only call, so this was
          // never a privilege escalation, but the client kept showing
          // operator-only UI (launch dialog, SettingsDrawer's conversation
          // list) and its state to a session that no longer qualifies.
          // Reset here so only a genuine operator-capable rejoin (which
          // DOES get a fresh "hosts" push) re-raises the flag.
          hosts = [];
          ingestWarnings = null;
          isOperator = false;
          // issue 482: a rejoin brings its own snapshot; nothing held belongs
          // to it, and a downgraded role must not keep the operator's setting.
          statusLines.reset();
          statusLineSettings = null;
          // issue #537: the snapshot, and any dialog opened on it, belong to
          // the connection that is gone.
          rooms.reset();
          openConversations = null;
          roomRequest = null;
          // issue #218 round 2 MF-4: every (re)join can follow a server
          // redeploy, so the health snapshot fetched at mount may already
          // be stale by the time this fires.
          refreshServerHealth();
        },
        onSnapshot: (next) => {
          policyStore.snapshot(next);
          agents = next;
          if (firstSnapshot && kept && Object.hasOwn(next, kept.agentId)) selected = kept.agentId;
          firstSnapshot = false;
          awaitingSnapshot = false;
          refreshPersonasForAgents();
        },
        onSnapshotIncomplete: (incomplete) => (snapshotIncomplete = incomplete),
        onTaskSnapshot: (next) => (tasks = next),
        onStatusLineSnapshot: (rows, incomplete) => statusLines.applySnapshot(rows, incomplete),
        onStatusLine: (agentId, row) => statusLines.applyLive(agentId, row),
        onActionMarkerUnavailable: resetMarkerConnection,
        onQuestionJoin: (supported, askBack) => {
          if (!supported) questions.reset();
          questions.canAskBack = !!askBack;
        },
        onQuestionSnapshot: rows => questions.snapshot(rows),
        onQuestionChange: (row, removed) => questions.change(row, removed),
        onSheetJoin: (supported) => stateSheets.join(supported),
        onSheetMatters: (matters) => stateSheets.applyMatters(matters),
        onSheetSnapshot: (snapshot) => stateSheets.applySnapshot(snapshot),
        onSheetChange: (change) => stateSheets.applyChange(change),
        onPanelChange: (change) => stateSheets.applyPanelChange(change),
        onSheetFailure: (failure) => stateSheets.applyFailure(failure),
        onSheetReset: () => stateSheets.applyReset(),
        onActionMarkerJoin: (supported, clear) => {
          markerClearSupported = supported && clear;
          if (!supported) markerAlerts.resetSession();
        },
        onActionMarkerSnapshot: (rows, requests) => {
          if (!isOperator) return;
          markerAlerts.seed(rows.values());
          actionMarkers = rows;
          actionRequests = requests;
          markerSnapshotReady = true;
        },
        onActionMarkerChange: refreshActionMarkers,
        onStatusLineSettings: (next) => (statusLineSettings = next),
        onRoomsSnapshot: (snapshot) => {
          rooms.apply(snapshot);
          stateSheets.setRooms(snapshot.rooms.map((room) => room.id));
        },
        onOpenConversations: (next) => (openConversations = next),
        onDeliverySnapshot: (next) => (deliveries = next),
        onDeliverySnapshotIncomplete: (incomplete) => (deliverySnapshotIncomplete = incomplete),
        onDeliveryStatus: (agentId, delivery) => {
          if (delivery === null) {
            const { [agentId]: _removed, ...remaining } = deliveries;
            deliveries = remaining;
          } else {
            deliveries = { ...deliveries, [agentId]: delivery };
          }
        },
        onWrapperBuildInfoSnapshot: (next, incomplete) => {
          wrapperBuildInfos = next;
          isOperator = true;
          if (incomplete) buildInfoIncomplete = true;
          else buildInfoIncomplete = false;
        },
        onWrapperBuildInfo: (agentId, info) => {
          if (info === null) {
            const { [agentId]: _removed, ...remaining } = wrapperBuildInfos;
            wrapperBuildInfos = remaining;
          } else {
            wrapperBuildInfos = { ...wrapperBuildInfos, [agentId]: info };
          }
        },
        onEnvelope: (envelope) => {
          const handoff = notificationPreviews.observe(envelope,
            isTimelineReplayEnvelope(activeTimelineReplays, envelope),
            isOperator);

          // Subagent/workflow task lifecycle (ADR-0019/0047, issue #170):
          // neither a transcript reply line nor a parent state_change, so
          // it gets its own accumulator BEFORE the isReplyEnvelope branch
          // below — falling into that branch's `else` would overwrite the
          // parent's own `agents[agent_id]` state_change slot with the
          // task envelope (ADR-0019 F2 forbids folding task into parent
          // state). applyTaskEnvelope (protocol.ts) owns the upsert/
          // remove/fail-visible-drop logic so it stays unit-testable
          // without mounting this component.
          if (envelope.type === "task") {
            tasks = applyTaskEnvelope(tasks, envelope);
            return;
          }
          if (!isReplyEnvelope(envelope)) policyStore.seed(envelope);
          // Reply lines feed the transcript; state envelopes update the
          // latest-state map that drives the grid faces.
          if (isReplyEnvelope(envelope)) {
            // inter_agent_message lands in BOTH the sender's and receiver's
            // transcript (protocol-inter-agent spec) so each agent's detail
            // view shows the full conversation. Operator-only — viewers
            // never receive these envelopes (sanitize_envelope_for drops
            // them at the channel boundary).
            let targets: Iterable<string> = new Set<string>([envelope.agent_id]);
            if (envelope.type === "inter_agent_message") {
              const to = (envelope.payload as { to?: unknown } | undefined)?.to;
              const acc = new Set<string>(targets);
              if (typeof to === "string" && to !== "") acc.add(to);
              // Server-synthesized escalates carry agent_id="server" with no
              // grid slot of their own; drop the synthetic sender so it does
              // not accumulate a phantom logs["server"] transcript.
              if (envelope.agent_id === "server") acc.delete("server");
              // ふじ R4 must-fix (2026-07-23): best-effort watermark
              // filter on the live path. A pane whose watermark >=
              // envelope.ts already has this IA hidden on reload
              // (server-authoritative ingress-order filter); drop it
              // here too so live and reload stay consistent within
              // clock-skew bounds.
              targets = filterInterAgentTargetsByWatermark(
                envelope,
                acc,
                clearWatermarks,
              );
            }
            let next = logs;
            const nextIndexes = new Map<string, TranscriptIdentityIndex>();
            let addedToTranscript = false;
            for (const id of targets) {
              const previous = own(next, id) ?? [];
              const liveMerge = mergeLiveTranscriptEntry(
                previous,
                transcriptIdentityIndexes.get(id),
                envelope,
              );
              const merged = liveMerge.transcript;
              const accepted = merged.length > previous.length;
              if (accepted) addedToTranscript = true;
              next = { ...next, [id]: merged };
              nextIndexes.set(id, liveMerge.index);
              // issue #304: O(1) incremental update, not a rescan -- see
              // the errorIndex declaration comment above. Gated on
              // `accepted`: mergeTranscriptEntries dedupes by full
              // identity (agent_id/session_id/ts/seq/type/...), so a
              // candidate it drops as a duplicate must never reach
              // noteIfNewestError (its own contract, see its doc comment)
              // -- passing it anyway would record an is_error result that
              // isn't actually in the transcript.
              if (accepted) {
                errorIndex = noteIfNewestError(errorIndex, id, [envelope]);
              }
              // ADR-0051 D4 step 1: remember it separately, so a history
              // push that invalidates the baseline can still keep it — but
              // ONLY inside this connection's join→history window. Outside
              // it the baseline is already authoritative and buffering
              // would just hoard rows for the next mismatch to resurrect.
              if (awaitingHistory) {
                liveSinceJoin[id] = mergeTranscriptEntries(
                  liveSinceJoin[id] ?? [],
                  [envelope],
                );
              }
            }
            logs = next;
            for (const [id, index] of nextIndexes) {
              // `$state` wraps assigned arrays. The sidecar must remember
              // that reactive identity, not the pre-assignment raw array.
              index.source = logs[id];
              transcriptIdentityIndexes.set(id, index);
            }
            // Replayed peer messages arrive via onHistoryReplayEnvelope.
            // An unrelated timeline replay can overlap this live request.
            if (addedToTranscript && isOperator &&
                envelope.agent_id !== "server" &&
                interAgentMessageOf(envelope)?.kind === "escalate-to-user") {
              const id = envelope.agent_id;
              const name = agentDisplayName(id);
              const session = connection;
              notifyEscalation(
                name === id ? envelope.display_name || id : name,
                () => connection === session && isOperator,
              );
            }
            // JSONL resume replay deliberately reuses ordinary `envelope`
            // events. Its explicit reset/complete boundary, rather than an
            // arrival-count heuristic, is what distinguishes it from a live
            // assistant reply.
            const isResumeReplay = isTimelineReplayEnvelope(
              activeTimelineReplays,
              envelope,
            );
            if (
              addedToTranscript &&
              isTimelineArrival(envelope) &&
              !isResumeReplay
            ) {
              newTimelineEntryKeys = new Set(newTimelineEntryKeys).add(
                conversationEntryKey(envelope),
              );
            }
          } else {
            const prevState = own(agents, envelope.agent_id)?.state;
            agents = { ...agents, [envelope.agent_id]: envelope };
            refreshPersonasForAgents();
            // M3/クロエ M1 fix-round (2026-08-09, issue #170): the parent's
            // own `disconnected` state_change is the client-side purge
            // trigger for its tasks — no new wire event was invented for
            // this (ADR-0019 F1: task lifecycle is bound to the parent
            // session, and this envelope already broadcasts live to every
            // connected client regardless of whether it happens to be
            // this specific state transition). This closes the gap where
            // the server's own TaskStates.discard_for_agent (on parent
            // disconnect) never reached an already-connected client's
            // local `tasks` state on its own — without this, a completed-
            // looking ring could stay lit forever after the agent it
            // belonged to went away (クロエ: reproduces most visibly after
            // a restore, since the offline section never threads
            // activeTaskCount through and so hides the symptom until the
            // agent reconnects and the stale ring reappears).
            //
            // M3 round2 correction (2026-08-09, ふじ round 2): the prior
            // comment here claimed a NEW client never needs this purge
            // at all, reasoning that its join-time snapshot is always
            // built AFTER TaskStates.discard_for_agent. That is true of
            // discard_for_agent relative to the BROADCAST (the M3 fix
            // this file's server-side twin makes), but AgentStates and
            // TaskStates are separate GenServers reached by two SEPARATE
            // calls from AgentsChannel's after_join — not one atomic
            // read. A new client's join can land in the real window
            // between AgentStates.disconnect (agent_id already shows
            // disconnected) and the LATER TaskStates.discard_for_agent
            // (tasks not yet purged): its snapshot then arrives with a
            // disconnected agent that still lists active tasks. This
            // does NOT stay stale, because that same client's PubSub
            // subscription is already live before after_join's push
            // (see the AgentsChannel comment on `send(self(), :after_join)`),
            // so it also receives the `disconnected` broadcast this
            // branch handles — and purges here exactly like an already-
            // connected client would. Convergence is via this live
            // broadcast, not via any guarantee that the initial snapshot
            // was already clean. This branch's purge is unconditional
            // either way: it does not depend on whether `tasks` already
            // held anything for this agent_id (purgeTasksForAgent is a
            // no-op, same reference returned, when it did not).
            if (envelope.state === "disconnected") {
              tasks = purgeTasksForAgent(tasks, envelope.agent_id);
            }
            // A live envelope from a previously-failed restore clears its
            // sticky error hint (ADR-0030 D8): the agent is speaking again.
            if (
              envelope.state !== "disconnected" &&
              Object.hasOwn(spawnErrors, envelope.agent_id)
            ) {
              const { [envelope.agent_id]: _drop, ...rest } = spawnErrors;
              spawnErrors = rest;
            }
            // Alert the operator the moment an agent needs them (#7).
            if (handoff && isWaitTransition(prevState, envelope.state)) {
              const session = connection;
              const generation = connectionGeneration;
              notifyWait(envelope, () => connection === session &&
                connectionGeneration === generation &&
                handoff?.current(own(agents, envelope.agent_id)) === true,
              () => isOperator ? handoff?.text : undefined,
              isOperator && pushDevice.enabled);
            }
          }
        },
        onHistory: (histories, watermarks, epoch, incomplete) => {
          // issue #106 M6/M7 (2026-07-23): server pre-fans-out and
          // pre-filters IA per pane using its ingress ordering domain,
          // so `histories` already reflects the authoritative view for
          // every agent and is merged as is. Watermarks are kept only as
          // a display hint for the live-clear UI.
          //
          // ADR-0051 D4: `projection_epoch` decides WHAT this push merges
          // into. Same epoch, or no epoch held yet, keeps the old
          // behaviour; once an epoch is held, a different one or none means
          // the projection the local baseline was built against cannot be
          // shown to exist, so the baseline is dropped and only this
          // connection's live rows survive alongside the authoritative
          // history.
          const applied = applyProjectionEpoch({
            previousEpoch: projectionEpoch,
            incomingEpoch: epoch,
            histories,
            incomingWatermarks: watermarks,
            previousWatermarks: clearWatermarks,
            baseline: logs,
            sinceJoin: liveSinceJoin,
          });
          if (applied.discarded) {
            notificationPreviews.invalidate();
            // Everything else derived from the discarded history goes with
            // it: the read / new timeline keys and the replay markers of
            // PREVIOUS connections now point at rows that no longer exist.
            // This connection's own markers stay — its replay is still
            // running and its rows must not start pulsing as live.
            clearTimelineState(connectionGeneration);
          }
          clearWatermarks = applied.clearWatermarks;
          logs = applied.logs;
          rebuildTranscriptIdentityIndexes(logs);
          // issue #304: a join/reconnect legitimately replaces every
          // agent's transcript at once, so there is no cheaper option
          // than a full per-agent rescan here -- but it runs once per
          // connection, not once per envelope, unlike the old $derived.by.
          {
            let nextIndex = EMPTY_ERROR_INDEX;
            for (const [id, transcript] of Object.entries(applied.logs)) {
              nextIndex = recomputeLatestError(nextIndex, id, transcript);
            }
            errorIndex = nextIndex;
          }
          projectionEpoch = applied.epoch;
          // The window this buffer covers — this connection's join until
          // its history push — has closed; live envelopes now land in
          // `logs` directly.
          awaitingHistory = false;
          liveSinceJoin = Object.create(null);
          if (incomplete) historyIncomplete = true;
          else historyIncomplete = false;
        },
        onHistoryCleared: (agentId, sessionId, watermark) => {
          notificationPreviews.invalidate(agentId);
          // An operator purged past-session lines (#48); keep only the
          // surviving session's transcript to match the server buffer.
          //
          // ふじ R4 must-fix (2026-07-23): also drop any pre-clear
          // inter_agent_message (same-session IA whose ts <= watermark).
          // The session_id filter alone leaves IA whose session_id
          // happens to match the current session visible on the live
          // path — a reload would hide them because the server-side
          // ingress-order filter dominates. Move the watermark FIRST so
          // the filter uses the freshest value even if the server
          // omitted `watermark` on the broadcast (legacy path).
          if (typeof watermark === "string") {
            const current = own(clearWatermarks, agentId);
            if (current === undefined || current < watermark) {
              clearWatermarks = { ...clearWatermarks, [agentId]: watermark };
            }
          }
          const prev = own(logs, agentId);
          if (prev) {
            const next = filterAfterHistoryCleared(
              prev,
              sessionId,
              own(clearWatermarks, agentId),
            );
            pruneTimelineStateByKeys(
              computeStaleTimelineKeys(prev, next, conversationEntryKey),
            );
            logs = { ...logs, [agentId]: next };
            replaceTranscriptIdentityIndex(agentId, logs[agentId]);
            // issue #304: a purge can REMOVE the entry the index currently
            // points at, so this needs a full rescan of this one agent
            // (recomputeLatestError), not the O(1) live-append path.
            errorIndex = recomputeLatestError(errorIndex, agentId, next);
          }
          mirrorIntoLiveBuffer(agentId, (rows) =>
            filterAfterHistoryCleared(rows, sessionId, own(clearWatermarks, agentId)),
          );
        },
        onHistoryReset: (agentId, replayId) => {
          notificationPreviews.invalidate(agentId);
          // history_reset is resume replay only; /new and /clear preserve
          // the existing display projection (#106). The pane is cleared
          // whole: the replay restores inter-agent rows through replay_ia.
          const prev = own(logs, agentId) ?? [];
          const next: Envelope[] = [];
          pruneTimelineStateByKeys(
            computeStaleTimelineKeys(prev, next, conversationEntryKey),
          );
          logs = { ...logs, [agentId]: next };
          replaceTranscriptIdentityIndex(agentId, logs[agentId]);
          // issue #304: the reset can drop the entry the index currently
          // points at -- full per-agent rescan, as above.
          errorIndex = recomputeLatestError(errorIndex, agentId, next);
          mirrorIntoLiveBuffer(agentId, () => []);
          activeTimelineReplays = beginTimelineReplay(
            activeTimelineReplays,
            agentId,
            replayId,
            connectionGeneration,
          );
        },
        onHistoryReplayEnvelope: (paneAgentId, envelope) => {
          // ADR-0051 D3-3 追補: the server already decided which pane this
          // restored row belongs to. Unlike `onEnvelope` above there is NO
          // fan-out to payload.to — that widening is precisely what put a
          // restored row into an offline peer's pane (ふじ 30-10 M2). No
          // arrival marker either: this is a replay, not a live reply.
          const previous = own(logs, paneAgentId) ?? [];
          const next = mergeTranscriptEntries(previous, [envelope]);
          logs = {
            ...logs,
            [paneAgentId]: next,
          };
          replaceTranscriptIdentityIndex(paneAgentId, logs[paneAgentId]);
          // issue #304: no errorIndex update here -- `envelope` is always
          // `inter_agent_message` (parseHistoryReplayEnvelope rejects
          // anything else), which can never be an is_error result, so
          // there is nothing for the index to record on this path.
          if (awaitingHistory) {
            liveSinceJoin[paneAgentId] = mergeTranscriptEntries(
              liveSinceJoin[paneAgentId] ?? [],
              [envelope],
            );
          }
        },
        onHistoryReplayComplete: (agentId, replayId) => {
          // Ignore stale completions from an older reconnect; only the
          // boundary paired to the currently active reset may enable pulse.
          activeTimelineReplays = completeTimelineReplay(
            activeTimelineReplays,
            agentId,
            replayId,
          );
        },
        onAgentDeleted: (agentId) => {
          notificationPreviews.invalidate(agentId);
          setAgentTurnEnds(agentId, undefined);
          policyStore.remove(agentId);
          statusLines.remove(agentId);
          rooms.removeAgent(agentId);
          // A disconnected agent was removed (#14, ADR-0030 D6): drop it
          // from the grid, its transcript, the directory ledger, AND any
          // sticky spawn error. Missing the directory drop leaves a
          // directory-only tile (the operator's typical delete target for
          // a restore-broken agent) visible in the offline section until a
          // page reload re-fetches the shrunk directory. The detail view
          // falls back to the grid on its own when the selected agent
          // vanishes (selectedEnvelope).
          // agent_deleted は transcript を丸ごと破棄するので、prev の全 key
          // が stale (= next=[] との差集合)。
          {
            const prev = own(logs, agentId) ?? [];
            pruneTimelineStateByKeys(
              computeStaleTimelineKeys(prev, [], conversationEntryKey),
            );
          }
          activeTimelineReplays = clearTimelineReplay(
            activeTimelineReplays,
            agentId,
          );
          agents = Object.fromEntries(
            Object.entries(agents).filter(([id]) => id !== agentId),
          );
          refreshPersonasForAgents();
          if (Object.hasOwn(directory, agentId)) {
            directory = Object.fromEntries(
              Object.entries(directory).filter(([id]) => id !== agentId),
            );
          }
          if (Object.hasOwn(deliveries, agentId)) {
            const { [agentId]: _drop, ...remaining } = deliveries;
            deliveries = remaining;
          }
          if (Object.hasOwn(wrapperBuildInfos, agentId)) {
            const { [agentId]: _drop, ...remaining } = wrapperBuildInfos;
            wrapperBuildInfos = remaining;
          }
          if (Object.hasOwn(logs, agentId)) {
            logs = Object.fromEntries(
              Object.entries(logs).filter(([id]) => id !== agentId),
            );
          }
          transcriptIdentityIndexes.delete(agentId);
          // issue #304: the deleted agent's cached error entry (if any)
          // must go with its transcript.
          errorIndex = dropLatestError(errorIndex, agentId);
          // The join-window buffer holds a second copy of the transcript and
          // becomes the baseline on an epoch mismatch, so a deleted agent
          // left in it would reappear with its whole history.
          mirrorIntoLiveBuffer(agentId, () => []);
          if (Object.hasOwn(spawnErrors, agentId)) {
            const { [agentId]: _drop, ...rest } = spawnErrors;
            spawnErrors = rest;
          }
        },
        onHosts: (next, incomplete, warnings) => {
          // Operators alone receive `hosts`, so this is also the operator
          // signal that reveals the launch UI (#22).
          hosts = next;
          ingestWarnings = warnings ?? null;
          isOperator = true;
          if (incomplete) hostsIncomplete = true;
          else hostsIncomplete = false;
        },
        onDirectory: (next, incomplete) => {
          directory = next;
          if (incomplete) directoryIncomplete = true;
          else directoryIncomplete = false;
        },
        onSpawnResult: (result) => {
          notifySpawn(result);
          // Track failed restore/spawn per agent so the tile can show a
          // sticky error icon (ADR-0030 D8). A subsequent success or a live
          // envelope clears it above.
          // issue #1880: already_running for an agent that is back is not
          // about a disconnection; kept, it would offer Terminate at the next.
          const late = result.reason === "already_running" &&
            (own(agents, result.agent_id)?.state ?? "disconnected") !== "disconnected";
          if (!result.ok && !late) {
            spawnErrors = {
              ...spawnErrors,
              [result.agent_id]: result.reason ?? "error",
            };
          } else if (Object.hasOwn(spawnErrors, result.agent_id)) {
            const { [result.agent_id]: _drop, ...rest } = spawnErrors;
            spawnErrors = rest;
          }
        },
        onSessions: (result) => {
          enumeration.receive(result);
          runnerSessions = result;
        },
        onAttachRejected: (payload) => {
          // wrapper-side upload rejection (file-upload spec / ADR-0025);
          // surface to operator via the shared transient notice channel.
          showNotice(
            msg().app.attachRejected({
              uploadId: payload.upload_id,
              reason: payload.reason,
              detail: payload.detail ?? null,
            }),
          );
        },
        onInstructionRejected: (payload) => {
          showNotice(
            msg().app.instructionRejected({
              reason: payload.reason,
              detail: payload.detail ?? null,
            }),
          );
        },
        // phase-17 17-9: session-reset lifecycle events. `started` /
        // `completed` update a per-agent progress flag consumed by
        // AgentDetail's Composer disable / progress indicator. `failed`
        // additionally surfaces a loud notice with the closed-vocab
        // reason so the operator sees why (agent_busy /
        // unsupported_session_reset / session_reset_pending /
        // runner_unavailable / spawn_failed / rollback_failed / timeout).
        onSessionResetStarted: (payload) => {
          notificationPreviews.invalidate(payload.agent_id);
          if (payload.agent_id === sessionLifecycleAgentId) sessionLifecycleRefreshSeq += 1;
          sessionResets = {
            ...sessionResets,
            [payload.agent_id]: {
              mode: payload.mode,
              requester: describeResetRequester(payload, agentDisplayName),
            },
          };
        },
        onSessionResetCompleted: (payload) => {
          notificationPreviews.invalidate(payload.agent_id);
          if (payload.agent_id === sessionLifecycleAgentId) sessionLifecycleRefreshSeq += 1;
          const { [payload.agent_id]: _drop, ...rest } = sessionResets;
          void _drop;
          sessionResets = rest;
          // ADR-0036 F3 復元 (2026-07-24): /clear は当該 agent の pane 表示を
          // marker 1 行だけに絞る。marker envelope は同じ session_reset で
          // 先に届いているので、非 marker を drop する形で pane を空にする。
          // clear_watermark は future の live IA を per-pane hide するために
          // ローカル map へ反映する — reload 時は server merged_histories が
          // authoritative に filter するのでこの map は live 用途のみ。
          if (payload.mode === "clear") {
            if (typeof payload.clear_watermark === "string") {
              const current = own(clearWatermarks, payload.agent_id);
              if (current === undefined || current < payload.clear_watermark) {
                clearWatermarks = {
                  ...clearWatermarks,
                  [payload.agent_id]: payload.clear_watermark,
                };
              }
            }
            const prev = own(logs, payload.agent_id);
            if (prev) {
              const next = retainClearMarkerOnly(prev, payload.request_id);
              logs = { ...logs, [payload.agent_id]: next };
              replaceTranscriptIdentityIndex(
                payload.agent_id,
                logs[payload.agent_id],
              );
              // issue #304: /clear can remove the entry the index
              // currently points at -- full per-agent rescan.
              errorIndex = recomputeLatestError(
                errorIndex,
                payload.agent_id,
                next,
              );
            }
            // ふじ 30-10 R1: `/clear` は他の 3 経路と同じく buffer にも
            // 効かせる。epoch 不一致で buffer が baseline に昇格したとき、
            // mirror していないと clear 前の行がそのまま蘇る。
            mirrorIntoLiveBuffer(payload.agent_id, (rows) =>
              retainClearMarkerOnly(rows, payload.request_id),
            );
          }
        },
        onSessionResetFailed: (payload) => {
          const { [payload.agent_id]: _drop, ...rest } = sessionResets;
          void _drop;
          sessionResets = rest;
          const hint =
            payload.ceiling_conflict !== undefined &&
            payload.ceiling_conflict.length > 0
              ? formatCeilingConflictHint(payload.ceiling_conflict)
              : null;
          showNotice(
            msg().app.sessionResetFailed({
              mode: payload.mode,
              reason: payload.reason,
              hint,
            }),
          );
        },
      },
      { ...connectOpts, ...ticketRefreshOptions },
    );

    // Slide the httpOnly cookie while this tab is open so future reloads can
    // still mint a ticket (ADR-0013). On 401 the session is gone
    // (revoked/expired) — tear down and fall back to the login form.
    const refresh = (): void => {
      void fetch("/session/refresh").then(
        (r) => {
          // Guard against an in-flight refresh resolving after teardown.
          if (r.status === 401 && !destroyed && !needLogin) sessionEnded();
        },
        () => {},
      );
    };
    if (slideNow) refresh();
    refreshTimer = setInterval(refresh, 12 * 60 * 60 * 1000);

    // issue #119: macOS スリープ復帰時などブラウザが WS を切っても close
    // event が届かず Phoenix 内蔵 reconnect が発火しないケースの救済。
    // タブ復帰 / ネット復帰時に status が disconnected なら明示的に socket を
    // 張り直す。connected の間は no-op なので誤検知で無限リトライしない。
    // wake / visibility lifecycle (issue #119 round 3). Decision logic
    // is factored into decideWakeAction (protocol.ts) so every branch is
    // unit-testable without mounting this component.
    wakeHandler = () => {
      if (connection === null) return;
      // dispatchOnlineWake (issue #152 advisory 2) picks exactly one of
      // notifyOnline() / reconnect(): a healthy socket (decision "noop")
      // still needs notifyOnline() so a ticket-mint retry waiting under
      // exponential backoff runs immediately when the network returns, but
      // a disconnected socket (decision "reconnect") only needs reconnect()
      // — it already performs everything notifyOnline() would, and calling
      // both back-to-back let reconnect()'s requireFreshTicket() abort a
      // mint notifyOnline() had just started (advisory 1's dominant
      // trigger; see the analysis on requireFreshTicket in protocol.ts).
      const decision = decideWakeAction(
        "online",
        status,
        hiddenAt,
        Date.now(),
      );
      dispatchOnlineWake(decision, connection);
    };
    visibilityHandler = () => {
      const reason =
        document.visibilityState === "hidden"
          ? "visibility-hidden"
          : "visibility-visible";
      const decision = decideWakeAction(reason, status, hiddenAt, Date.now());
      if (decision === "record-hidden") {
        hiddenAt = Date.now();
        return;
      }
      hiddenAt = null;
      if (decision === "reconnect" || decision === "force-reconnect") {
        connection?.reconnect();
      }
    };
    document.addEventListener("visibilitychange", visibilityHandler);
    window.addEventListener("online", wakeHandler);
  }

  // Tears down the live socket and its slide timer without touching the
  // cookie; the caller decides what to show next.
  function endSession(): void {
    notificationPreviews.invalidate();
    personaSessionActive = false;
    personaMembership = null;
    invalidatePersonas();
    if (refreshTimer !== undefined) {
      clearInterval(refreshTimer);
      refreshTimer = undefined;
    }
    if (visibilityHandler !== undefined) {
      document.removeEventListener("visibilitychange", visibilityHandler);
      visibilityHandler = undefined;
    }
    if (wakeHandler !== undefined) {
      window.removeEventListener("online", wakeHandler);
      wakeHandler = undefined;
    }
    hiddenAt = null;
    connection?.disconnect();
    connection = null;
    detailRestoreCwd = null;
    resetMarkerConnection();
    markerAlerts.resetSession();
    questions.reset();
    stateSheets.reset();
    showStateSheet = false;
    // Hide the launch UI until the next connection re-announces hosts; a
    // revoked/expired session must not keep the operator affordance.
    hosts = [];
    ingestWarnings = null;
    isOperator = false;
    composerOperator = false;
    policyStore.reset();
    showLaunch = false;
    enumeration.reset();
    runnerSessions = null;
    deliveries = {};
    // Clear the identity ledger overlay so a re-connect / login starts
    // clean; the next `directory` push repopulates for operators.
    directory = {};
    spawnErrors = {};
    // Operator-only, twin of `directory` above: the next join's
    // onTaskSnapshot repopulates for operators, and a viewer never had
    // any entries to begin with (ADR-0021).
    tasks = {};
    statusLines.reset();
    statusLineSettings = null;
    statusHistoryAgentId = null;
    sessionLifecycleAgentId = null;
    sessionLifecycleRefreshSeq = 0;
    rooms.reset();
    openConversations = null;
    roomRequest = null;
  }

  // Bulk restore of every offline entry (ADR-0030 D5). Confirms once, then
  // fires the same per-agent restore call the tile button uses — one at a
  // time in a for-loop, since spawn broadcasts are fire-and-forget and each
  // is guarded by the runner's in-flight lock (ADR-0030 D11).
  async function restoreAllOffline(): Promise<void> {
    if (!connection || offlineEntries.length === 0) return;
    const count = offlineEntries.length;
    if (!confirm(msg().app.restoreAllConfirm({ count }))) {
      return;
    }
    for (const tile of offlineEntries) {
      try {
        await connection.restore(tile.id);
      } catch (err) {
        // Record locally too — spawn_result will land later for successful
        // restores, but a per-restore RPC-level error (rare) still needs
        // surfacing so the tile picks up the icon.
        spawnErrors = {
          ...spawnErrors,
          [tile.id]: err instanceof Error ? err.message : "error",
        };
      }
    }
  }

  // Bulk purge uses the same guarded server operation as each tile's delete
  // button. Snapshot the ids before starting because every successful delete
  // broadcasts `agent_deleted`, which shrinks `offlineEntries` as we iterate.
  async function deleteAllOffline(): Promise<void> {
    if (!connection || offlineEntries.length === 0 || deletingAllOffline) return;
    const ids = offlineEntries.map((tile) => tile.id);
    if (!confirm(msg().app.deleteAllConfirm({ count: ids.length }))) {
      return;
    }

    deletingAllOffline = true;
    let failed = 0;
    try {
      for (const id of ids) {
        try {
          await connection.deleteAgent(id);
        } catch {
          failed += 1;
        }
      }
    } finally {
      deletingAllOffline = false;
    }

    if (failed > 0) {
      showNotice(msg().app.deleteAllFailed({ failed }));
    }
  }

  // Mints a short-lived WS ticket from the current httpOnly cookie and opens
  // the socket; no usable cookie/ticket falls back to the login form. Shared
  // by the reload path and post-login: both already hold a valid cookie and
  // must connect via the ticket so the reusable token never rides the WS
  // upgrade URL / access logs (ADR-0013).
  async function connectFromCookie(attempt = ++connectAttempt): Promise<void> {
    // A logout notice can land while the ticket is on its way. Connecting
    // then would leave a live socket behind the login form.
    const stale = () => destroyed || needLogin || attempt !== connectAttempt;
    try {
      const res = await fetch("/session/ticket");
      if (res.ok) {
        const body = (await res.json()) as { ticket?: string; user?: string };
        if (typeof body.ticket === "string") {
          if (stale()) return;
          noteUser(body.user);
          pushUser = body.user ?? "";
          kept = takeComposer(pageUser);
          startSession({ ticket: body.ticket }, true);
          return;
        }
      }
    } catch {
      // No cookie / network error: fall through to the login form.
    }
    if (!stale()) needLogin = true;
  }

  // Login form submit: exchange the typed token for the cookie, then connect.
  async function login(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    const token = loginToken.trim();
    if (token === "" || loginBusy) return;
    const attempt = ++connectAttempt;
    loginBusy = true;
    loginError = null;
    try {
      // Token in the POST body, not the URL, so it stays out of access logs.
      const res = await fetch("/session/new", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
      });
      if (!res.ok) {
        loginError = msg().app.loginTokenInvalid;
        return;
      }
    } catch {
      loginError = msg().app.loginServerUnreachable;
      return;
    } finally {
      loginBusy = false;
    }
    loginToken = "";
    pushDevice.stop(true);
    needLogin = false;
    // Connect via a ticket minted from the just-set cookie, not the raw
    // token, so the shared secret never rides the WS upgrade URL / access
    // logs — same as the reload path (ADR-0013).
    await connectFromCookie(attempt);
  }

  // Logout (#47): drop the server session + cookie, force-close the socket,
  // and return to the login form. Re-entry needs a token (no personal
  // accounts yet — issue #65), so confirm to avoid an accidental logout.
  async function logout(): Promise<void> {
    if (!confirm(msg().app.logoutConfirm)) return;
    pushDevice.stop();
    // A 401 can come before the answer, and must not keep the text then.
    noteUser(null);
    // The other tabs share the cookie, and it lasts until the answer below
    // arrives. The server drops their sockets before that, so on their own
    // they would reconnect with it (issue #1879).
    logoutChannel?.postMessage(null);
    try {
      const res = await fetch("/session", { method: "DELETE", keepalive: true });
      // Again for a tab that opened in between: the cookie is gone now.
      if (res.ok) logoutChannel?.postMessage(null);
    } catch {
      // Drop the local session even if the request fails, so the operator
      // is never stuck on a dead or forbidden socket.
    }
    leaveSession();
  }

  // The server refused the cookie of a running session: the login is thirty
  // days old (issue #941) or the credential was revoked. The answer does not
  // say which, so the text must fit both.
  function sessionEnded(): void {
    keepComposer(pageUser, detail?.composerState() ?? kept);
    pushDevice.reset();
    pushUser = undefined;
    endSession();
    loginError = msg().app.loginSessionEnded;
    needLogin = true;
  }

  function leaveSession(): void {
    pushDevice.reset();
    pushUser = undefined;
    endSession();
    // Don't keep the previous session's data behind the login form.
    agents = {};
    logs = {};
    transcriptIdentityIndexes = new Map();
    // issue #304: errorIndex is no longer auto-derived from `logs`, so
    // clearing `logs` alone would leave a stale cached error behind --
    // reset it explicitly, same as `logs` itself.
    errorIndex = EMPTY_ERROR_INDEX;
    // issue #287 (ふじ2 round1 M1): unackedErrorKey derives from
    // errorIndex.keyByAgent + ackedErrorKeys -- ackedErrorKeys itself must
    // be cleared too, or a stale ack (same agent_id reused by a later
    // login) would silently suppress that fresh session's first real
    // error.
    ackedErrorKeys = {};
    wrapperBuildInfos = {};
    liveSinceJoin = Object.create(null);
    awaitingSnapshot = false;
    awaitingHistory = false;
    projectionEpoch = null;
    clearTimelineState();
    timelineScrollTarget = null;
    selected = null;
    needLogin = true;
  }

  onMount(() => {
    void fetch("/web/index.html", { method: "HEAD", redirect: "manual" })
      .then((response) => {
        if (!destroyed) webAvailable = response.status === 200;
      })
      .catch(() => {});
    refreshServerHealth();

    registerNotificationWorker();

    // Ask once so wait-state hand-offs can raise a desktop notification (#7).
    requestNotificationPermission();

    // Before the first ticket request, so no connected tab misses a notice.
    if (typeof BroadcastChannel !== "undefined") {
      logoutChannel = new BroadcastChannel("kaoiro-logout");
      logoutChannel.onmessage = () => {
        noteUser(null);
        takeComposer(null);
        if (!needLogin) leaveSession();
      };
    }

    void (async () => {
      // Auth (ADR-0011/0013). A `?token=` in the URL is the first load (dev
      // Vite, or a direct link): establish the cookie before minting a ticket.
      // Remove the reusable token from the browser URL immediately.
      const params = new URLSearchParams(location.search);
      const urlToken = params.get("token");

      // A failed OAuth callback (ADR-0042 API contract) redirects here with
      // `?auth_error=`; show it on the login form and scrub the URL the same
      // way as `?token=` below.
      const authErrorCode = params.get("auth_error");
      if (authErrorCode !== null) {
        loginError = authErrorMessage(authErrorCode);
        const scrubbed = new URL(location.href);
        scrubbed.searchParams.delete("auth_error");
        history.replaceState(null, "", scrubbed);
      }

      // Fetched in parallel with the token/cookie flow below so authMethods
      // is already settled by the time authChecked reveals the login form
      // (no flash of the wrong form).
      const authMethodsPromise = fetchAuthMethods().then((next) => {
        if (next !== null) authMethods = next;
      });

      if (urlToken !== null) {
        const scrubbed = new URL(location.href);
        scrubbed.searchParams.delete("token");
        history.replaceState(null, "", scrubbed);
        const attempt = ++connectAttempt;
        // A logout notice shows the form, where a newer login can start.
        const current = () => !destroyed && attempt === connectAttempt;
        try {
          const result = await fetch("/session/new", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ token: urlToken }),
          });
          if (!result.ok) {
            if (current()) {
              needLogin = true;
              loginError = msg().app.loginTokenInvalid;
            }
          } else if (current()) {
            // As in login(): this token's session is newer than the notice.
            pushDevice.stop(true);
            needLogin = false;
            await connectFromCookie(attempt);
          }
        } catch {
          if (current()) {
            needLogin = true;
            loginError = msg().app.loginServerUnreachable;
          }
        }
      } else {
        // Reload path: the token lives only in the httpOnly cookie, which
        // cannot ride the WS upgrade (Vite proxy / cross-origin) — mint a
        // ticket from it. With no usable cookie, connectFromCookie shows the
        // login form rather than failing closed silently (案A). The token
        // itself never reaches JS on this path.
        await connectFromCookie();
      }
      await authMethodsPromise;
      // The auth check is done; reveal the form or dashboard instead of the
      // neutral loading state.
      if (!destroyed) authChecked = true;
    })();

    // #25: refresh the timeline clock on a fixed cadence. Kept short
    // enough (30 s) that "たった今" gives way to concrete minutes but
    // not so short that it fires every animation frame; the tick is
    // idempotent (just Date.now()) so a missed tick during background
    // throttling costs nothing.
    nowTimer = setInterval(() => {
      now = Date.now();
    }, RELATIVE_TIME_TICK_MS);

    return () => {
      if (nowTimer !== undefined) clearInterval(nowTimer);
      nowTimer = undefined;
      destroyed = true;
      logoutChannel?.close();
      endSession();
    };
  });
</script>

{#if needLogin}
  <main class="login">
    <form class="login-card" onsubmit={login}>
      <h1>kaoiro</h1>
      <LanguageSelect />
      {#if authMethods.standalone}
        <p class="login-note">{msg().app.loginRelaunch}</p>
      {:else if authMethods.token}
        <p class="login-note">{msg().app.loginEnterToken}</p>
      {:else if authMethods.oauth.length > 0}
        <p class="login-note">{msg().app.loginChooseMethod}</p>
      {:else}
        <p class="login-note">
          {msg().app.loginNoMethod}
        </p>
      {/if}
      {#if loginError}
        <p class="login-error" role="alert">{loginError}</p>
      {/if}
      {#if authMethods.token}
        <input
          type="password"
          bind:value={loginToken}
          placeholder={msg().app.tokenPlaceholder}
          autocomplete="off"
          aria-label={msg().app.tokenAria}
        />
        <button
          type="submit"
          disabled={loginBusy || loginToken.trim() === ""}
        >
          {loginBusy ? msg().app.loginChecking : msg().app.loginSubmit}
        </button>
      {/if}
      {#if authMethods.token && authMethods.oauth.length > 0}
        <p class="login-divider">{msg().app.loginOr}</p>
      {/if}
      {#if authMethods.oauth.length > 0}
        <div class="login-oauth">
          {#each authMethods.oauth as provider (provider)}
            <a class="login-oauth-button" href={`/auth/${provider}`}>
              {msg().app.loginWithProvider({ provider: oauthProviderLabel(provider) })}
            </a>
          {/each}
        </div>
      {/if}
    </form>
  </main>
{:else if authChecked}
<header>
  <div class="brand">
    <div class="brand-title">
      <img class="brand-icon" src="/icons/icon-32.png" alt="" width="24" height="24" />
      <h1>kaoiro</h1>
    </div>
    <div class="build-identities" aria-label={msg().app.buildInfoAria}>
      <span data-component="server">
        {formatBuildIdentity(
          "server",
          serverHealth === null
            ? { version: "unknown", channel: "dev", revision: "unknown" }
            : {
                version: serverHealth.build_version,
                channel: serverHealth.build_channel,
                revision: serverHealth.build_revision,
                branch: serverHealth.build_branch ?? "unknown",
              },
        )}
      </span>
      <span data-component="client">
        {formatBuildIdentity("client", clientBuildIdentity)}
      </span>
    </div>
  </div>
  {#if selectedEnvelope && sorted.length > 1}
    {#snippet stripChip(envelope: Envelope)}
        {@const expr = expressionFor(envelope.state)}
        {@const chipFatigued = isFatigued(envelope)}
        {@const sprite = spriteUrlFor(
          manifest,
          envelope.persona?.sprite_set,
          spriteStateFor(envelope.state, chipFatigued),
        )}
        <button
          type="button"
          class="chip"
          data-strip-agent={envelope.agent_id}
          class:current={envelope.agent_id === selected}
          data-state={expr.variant}
          aria-current={envelope.agent_id === selected ? "true" : undefined}
          title="{agentDisplayName(envelope.agent_id)} — {expr.label}"
          onclick={() => {
            origin = null;
            timelineScrollTarget = null;
            selected = envelope.agent_id;
          }}
        >
          <PersonaFace
            {sprite}
            variant={expr.variant}
            label={expr.label}
            size="chip"
            fatigued={chipFatigued}
            imgAltLabelled={false}
            faceLabelled={false}
          />
          <span class="lamp"></span>
        </button>
    {/snippet}
    <nav class="agent-strip" aria-label={msg().app.agentListAria}>
      {#each stripGroups as group (group.key)}
        {#if group.room === null}
          {#each group.items as envelope (envelope.agent_id)}
            {@render stripChip(envelope)}
          {/each}
        {:else}
          {@const label = group.room === "unknown" ? msg().rooms.unknownGroup : roomName(group.room)}
          <AgentStripRoom groupKey={group.key} {label} open={loneLobby || openStripRooms.has(group.key)}
            control={!loneLobby} count={group.items.length} lamp={roomLamp(group.items)}
            ontoggle={() => toggleStripRoom(group.key)}>
            {#each group.items as envelope (envelope.agent_id)}
              {@render stripChip(envelope)}
            {/each}
          </AgentStripRoom>
        {/if}
      {/each}
    </nav>
  {/if}
  <div class="session">
    {#if isOperator && (markerSnapshotReady || questions.entries.length || questions.unavailable)}
      <button
        type="button"
        class="marker-toggle"
        class:has-markers={actionNeededCount > 0}
        onclick={() => (showMarkerDrawer = true)}
      >
        {msg().app.actionMarkerCount({ count: actionNeededCount })}
      </button>
    {/if}
    {#if isOperator && stateSheets.supported}
      <button
        type="button"
        class="sheet-toggle"
        onclick={() => (showStateSheet = true)}
      >
        {msg().stateSheet.title}
      </button>
    {/if}
    <button
      type="button"
      class="settings-toggle"
      onclick={() => (showSettings = true)}
      aria-label={msg().app.settings}
      title={msg().app.settings}
    >
      ⚙
    </button>
    {#if isOperator && connection}
      <button
        type="button"
        class="launch"
        onclick={() => (showLaunch = true)}
      >
        {msg().app.launch}
      </button>
    {/if}
    <p class="conn" data-status={status}>
      <span class="conn-dot"></span><span class="conn-label">{status}</span>
    </p>
    <button type="button" class="logout" onclick={logout}>{msg().app.logout}</button>
  </div>
</header>

{#if spawnNoticeText}
  <p class="spawn-notice" role="status">{spawnNoticeText}</p>
{/if}
{#if isOperator && pushDevice.warning}
  <p class="spawn-notice" role="status">
    {msg().settingsDrawer.pushStopped}
    <button type="button" onclick={() => {
      pushDevice.warning = false;
      showPushSettings = showSettings = true;
    }}>{msg().settingsDrawer.tabNotifications}</button>
  </p>
{/if}

{#if
  snapshotIncomplete ||
    deliverySnapshotIncomplete ||
    buildInfoIncomplete ||
    historyIncomplete ||
    hostsIncomplete ||
    directoryIncomplete
}
  <p class="snapshot-notice" role="status">
    {#if snapshotIncomplete}
      {msg().app.snapshotAgentsCapped}
    {/if}
    {#if deliverySnapshotIncomplete}
      {msg().app.snapshotDeliveryCapped}
    {/if}
    {#if buildInfoIncomplete}
      {msg().app.snapshotBuildInfoPartial}
    {/if}
    {#if historyIncomplete}
      {msg().app.snapshotHistoryPartial}
    {/if}
    {#if hostsIncomplete}
      {msg().app.snapshotHostsPartial}
    {/if}
    {#if directoryIncomplete}
      {msg().app.snapshotDirectoryPartial}
    {/if}
  </p>
{/if}

{#if showLaunch && isOperator && status === "connected" && connection}
  <LaunchDialog
    deliveryPolicyAvailable={policyStore.available}
    canOperate={() => isOperator && status === "connected"}
    {hosts}
    {connection}
    {ingestWarnings}
    {enumeration}
    sessions={runnerSessions}
    rooms={roomList}
    onClose={() => (showLaunch = false)}
  />
{/if}

{#if showMarkerDrawer && isOperator && connection}
  <ActionMarkerDrawer
    {questions}
    send={connection.answerOperatorQuestion}
    askBack={connection.askBackOperatorQuestion}
    rows={actionMarkers}
    requests={actionRequests}
    agentName={agentDisplayName}
    canSelect={(id) => Object.hasOwn(agents, id) || Object.hasOwn(directory, id)}
    isOffline={(id) => (own(agents, id)?.state ?? "disconnected") === "disconnected"}
    onSelect={(id) => {
      showMarkerDrawer = false;
      selectAdjacentAgent(id);
    }}
    onClear={markerClearSupported ? connection?.clearActionMarker : undefined}
    onClose={() => (showMarkerDrawer = false)}
  />
{/if}

{#if showStateSheet && isOperator && stateSheets.supported}
  <StateSheetDialog
    sheets={stateSheets}
    rooms={sheetRooms}
    statusLineOf={(id) => statusLines.view(id)}
    isHere={sheetPresence}
    agentName={agentDisplayName}
    onClose={() => (showStateSheet = false)}
  />
{/if}

{#if showSettings}
  <SettingsDrawer
    {webAvailable}
    onClose={() => (showPushSettings = showSettings = false)}
    initialNotifications={showPushSettings}
    pushDevice={isOperator && pushUser !== undefined ? pushDevice : undefined}
    onOpenSessionLifecycle={isOperator && status === "connected" && connection
      ? (id) => { showPushSettings = showSettings = false; sessionLifecycleAgentId = id; }
      : undefined}
    onLogout={logout}
    connection={
      isOperator && status === "connected"
        ? (connection ?? undefined)
        : undefined
    }
    appConnectionGeneration={connectionGeneration}
    {clientListSupported}
    agentSnapshotComplete={!awaitingSnapshot && !snapshotIncomplete}
    {bulkResetRunning}
    {tryBeginBulkReset}
    {endBulkReset}
    onBulkResetSummary={showNotice}
    {agents}
    {directory}
    {statusLineSettings}
  />
{/if}

{#if sessionLifecycleAgentId !== null && isOperator && connection !== null}
  {#key sessionLifecycleAgentId}
    <SessionLifecycleDialog
      agentId={sessionLifecycleAgentId}
      label={agentDisplayName(sessionLifecycleAgentId)}
      fetchEvents={connection.listSessionEvents}
      refreshKey={sessionLifecycleRefreshSeq}
      {agents}
      {directory}
      onClose={() => (sessionLifecycleAgentId = null)}
    />
  {/key}
{/if}

{#if roomRequest !== null && canManageRooms && connection !== null}
  <RoomDialog
    request={roomRequest}
    rooms={roomList}
    candidates={roomRequest.mode === "representative"
      ? [...new Set([...Object.keys(agents), ...Object.keys(directory)])]
        .filter((id) => roomRequest?.mode === "representative" &&
          sheetPresence(id, roomRequest.room.id))
        .map((id) => ({ id, name: agentDisplayName(id) }))
      : []}
    api={connection}
    onClose={() => (roomRequest = null)}
    onDone={(notice) => {
      roomRequest = null;
      if (notice !== null) showNotice(notice);
    }}
    onReload={() => connection?.reconnect()}
  />
{/if}

{#if statusHistoryAgentId !== null && connection !== null}
  <StatusLineHistoryDialog
    agentId={statusHistoryAgentId}
    label={agentDisplayName(statusHistoryAgentId)}
    fetchHistory={connection.fetchStatusLineHistory}
    refreshKey={statusLines.stampOf(statusHistoryAgentId)}
    onClear={isOperator && status === "connected" ? connection.clearStatusLine : undefined}
    onClose={() => (statusHistoryAgentId = null)}
  />
{/if}

{#if personaDetailId !== null}
  <PersonaDetailDialog
    personaId={personaDetailId}
    onClose={() => (personaDetailId = null)}
  />
{/if}

{#if roomCleanup !== null}
  <Modal ariaLabel={msg().rooms.cleanupTitle({ name: roomName(roomCleanup.room) })} onClose={cancelRoomCleanup}>
    <h2>{msg().rooms.cleanupTitle({ name: roomName(roomCleanup.room) })}</h2>
    <p>{msg().rooms.cleanupCounts({ conversations: roomCleanup.targets.conversationIds.length, agents: roomCleanup.targets.agentIds.length })}</p>
    <p>{msg().rooms.cleanupLimit}</p>
    <!-- svelte-ignore a11y_autofocus -- The non-destructive action receives initial focus. -->
    <button type="button" disabled={roomCleanupBusy} onclick={cancelRoomCleanup} autofocus>{msg().common.cancel}</button>
    <button type="button" class="danger" disabled={roomCleanupBusy} onclick={confirmRoomCleanup}>
      {roomCleanupBusy ? msg().settingsDrawer.processing : msg().settingsDrawer.execute}
    </button>
  </Modal>
{/if}

<main>
  {#if selectedEnvelope}
    <div
      class="detail-navigation"
      class:with-switchers={previousAgentId !== null && nextAgentId !== null}
    >
      {#if previousAgentId}
        <button
          type="button"
          class="agent-switch previous"
          aria-label={msg().app.previousAgentAria({ name: agentDisplayName(previousAgentId) })}
          title={msg().app.previousAgentTitle({ name: agentDisplayName(previousAgentId) })}
          onclick={() => selectAdjacentAgent(previousAgentId)}
        >◀</button>
      {/if}
      <div
        class="detail-stage"
        use:flick={{
          agentId: selected,
          onFlick: (direction) =>
            selectAdjacentAgent(direction === 1 ? nextAgentId : previousAgentId),
        }}
      >
        <AgentDetail
          bind:this={detail}
          {takeKept}
          {policyStore}
          policyConnected={status === "connected"}
          onDeliveryPolicyChange={isOperator && status === "connected" ? (id, policy) => {
            if (isOperator && status === "connected") {
              void policyStore.set(id, policy, own(agents, id)?.state !== "disconnected");
            }
          } : undefined}
          onDeliveryPolicyRefresh={isOperator && status === "connected" ? (id) => {
            if (isOperator && status === "connected") void policyStore.refresh(id);
          } : undefined}
          envelope={selectedEnvelope}
          operator={isOperator}
          {composerOperator}
          restoreCwd={detailRestoreCwd}
          logs={own(logs, selectedEnvelope.agent_id) ?? []}
          {agents}
          {directory}
          {connection}
          {manifest}
          {hosts}
          {enumeration}
          detailActive={!showLaunch}
          canOperate={() => isOperator && status === "connected"}
          sessions={runnerSessions}
          resetMode={sessionResets[selectedEnvelope.agent_id]?.mode ?? null}
          resetRequester={sessionResets[selectedEnvelope.agent_id]?.requester ?? null}
          {origin}
          scrollToEntryKey={timelineScrollTarget?.entryKey ?? null}
          activeTaskCount={activeTaskCountForDetail(
            selectedEnvelope,
            activeTaskCountByAgent,
          )}
          runningTasks={runningTasksForDetail(selectedEnvelope, tasks)}
          deliveryStatus={own(deliveries, selectedEnvelope.agent_id) ?? null}
          wrapperBuildInfo={own(wrapperBuildInfos, selectedEnvelope.agent_id) ?? null}
          statusLine={statusLines.view(selectedEnvelope.agent_id)}
          actionMarkers={isOperator
            ? actionMarkers.get(selectedEnvelope.agent_id) ?? [] : []}
          questionListed={isOperator && (actionRequests
            .get(selectedEnvelope.agent_id)
            ?.some((row) => row.kind === "question") ?? false)}
          permissionRecovery={isOperator
            ? actionRequests.get(selectedEnvelope.agent_id)
              ?.find((row) => row.kind === "permission_recovery") ?? null
            : null}
          onOpenStatusLineHistory={(id) => (statusHistoryAgentId = id)}
          onClose={() => {
            timelineScrollTarget = null;
            selected = null;
          }}
          onSelectAgent={(id) => {
            // Inter-agent bubble の peer ボタンから呼ばれる。 origin はタイルの
            // 中心ではなく detail 内クリック由来なので null に倒し、 既存の
            // expand-from-origin アニメは省略 (相手が既知 agent ならグリッドで
            // 再選択した時と同じ素直な切替えが得られる)。
            if (Object.hasOwn(agents, id)) {
              origin = null;
              timelineScrollTarget = null;
              selected = id;
            }
          }}
          onRename={isOperator && connection ? connection.renameAgent : undefined}
          onRestart={isOperator && status === "connected" ? restartAgent : undefined}
          spawnError={own(spawnErrors, selectedEnvelope.agent_id) ?? null}
          onTerminateHeld={isOperator && status === "connected" ? terminateHeld : undefined}
          restartPending={restartPending.has(selectedEnvelope.agent_id)}
          restartUnconfirmed={restartUnconfirmed.has(selectedEnvelope.agent_id)}
          onOpenSessionLifecycle={isOperator && connection ? (id) => (sessionLifecycleAgentId = id) : undefined}
          onOpenPersonaDetail={isOperator ? (id) => (personaDetailId = id) : undefined}
          onSetPermission={isOperator && connection
            ? connection.setPermission
            : undefined}
        />
      </div>
      {#if nextAgentId}
        <button
          type="button"
          class="agent-switch next"
          aria-label={msg().app.nextAgentAria({ name: agentDisplayName(nextAgentId) })}
          title={msg().app.nextAgentTitle({ name: agentDisplayName(nextAgentId) })}
          onclick={() => selectAdjacentAgent(nextAgentId)}
        >▶</button>
      {/if}
    </div>
  {:else if sorted.length === 0 && offlineEntries.length === 0 && !canManageRooms}
    {#if awaitingSnapshot}
      <p class="empty">Connecting…</p>
    {:else}
      <p class="empty">
        no agents yet — start a wrapper with <code>server_url</code> set.
      </p>
    {/if}
  {:else}
    <!-- When offline entries exist, this vertical shell assigns all remaining
         viewport height to the live grid/timeline. This keeps the offline
         summary visible at the bottom instead of letting the timeline's
         independent scroll area push it below the page fold. -->
    <div
      class="dashboard"
      class:with-offline={isOperator && offlineEntries.length > 0}
    >
      <div class="live-dashboard">
        <!-- Grid + response-timeline side-by-side (operator only).
             Layout gate + shell lives in AgentGridShell: one production
             component wraps the `.grid-with-timeline` + `.agents` +
             optional ResponseTimeline, so the integration test can
             mount the same component instead of a hand-built div
             stand-in. Viewport-width threshold removed 2026-07-24 —
             the pane now shows at all widths. -->
        <AgentGridShell
          operator={isOperator}
          fitViewport={isOperator && offlineEntries.length > 0}
          {agents}
          {directory}
          {logs}
          {manifest}
          {now}
          {readTimelineEntryKeys}
          {newTimelineEntryKeys}
          onMarkRead={markTimelineEntryRead}
          onArrivalAnimationComplete={consumeTimelineArrival}
          onSelectAgent={(entry) => {
            // 詳細を開く。timeline クリックには「元タイル座標」がないので
            // origin=null に倒し、既存の expand-from-origin アニメは省略。
            // 同じ行を再度クリックしても scroll request を発火できるよう、
            // target object は request ごとに新しい参照へする。 server
            // synthetic IA は `detailAgentId` (= recipient) へ、directory
            // only IA は directory fallback の read-only pane へ進める。
            if (
              !Object.hasOwn(agents, entry.detailAgentId) &&
              !Object.hasOwn(directory, entry.detailAgentId)
            ) return;
            origin = null;
            timelineScrollTarget = {
              entryKey: conversationEntryKey(entry.envelope),
            };
            selected = entry.detailAgentId;
          }}
        >
          {#if openConversations !== null}
            <!-- All participants are in one room: the server closes a
                 conversation that a move splits. -->
            <OpenConversationsRow
              groups={rooms.group(openConversations.rows, (row) => row.participants[0]!, false)}
              incomplete={openConversations.incomplete}
              nameOf={agentDisplayName}
            />
          {/if}
          {#if canManageRooms && showRoomControls}
            <li class="rooms-toolbar">
              <button type="button" onclick={() => (roomRequest = { mode: "create" })}>
                {msg().rooms.createButton}
              </button>
            </li>
          {/if}
          {#each liveGroups as group (group.key)}
            {@const room = group.room}
            {#if room !== null}
              <RoomSeparator
                {room}
                count={group.items.length}
                open={!foldedGridRooms.has(group.key)}
                lamp={roomLamp(group.items)}
                onToggle={() => toggleGridRoom(group.key)}
                reorder={showRoomControls && room !== "unknown" && rooms.view.kind === "loaded"
                  ? {
                      up: rooms.canMoveRoom(room.id, -1) ? () => rooms.moveRoom(room.id, -1) : null,
                      down: rooms.canMoveRoom(room.id, 1) ? () => rooms.moveRoom(room.id, 1) : null,
                    }
                  : undefined}
                representativeName={isOperator && room !== "unknown"
                  ? representativeName(room) : undefined}
                onChoose={canManageRooms && showRoomControls &&
                  room !== "unknown" && room.representative !== undefined
                  ? () => (roomRequest = { mode: "representative", room })
                  : undefined}
                onRename={canManageRooms && showRoomControls && room !== "unknown"
                  ? () => (roomRequest = { mode: "rename", room })
                  : undefined}
                onDelete={canManageRooms && showRoomControls && room !== "unknown" && room.id !== LOBBY_ID
                  ? () => (roomRequest = { mode: "delete", room })
                  : undefined}
                onCleanup={canManageRooms && showRoomControls && room !== "unknown"
                  ? () => void prepareRoomCleanup(room)
                  : undefined}
                cleanupDisabled={bulkResetRunning}
              />
            {/if}
            {#each group.items as envelope, index (envelope.agent_id)}
              <li style:--stagger="{index * 60}ms"
                hidden={group.room !== null && foldedGridRooms.has(group.key)}
                inert={group.room !== null && foldedGridRooms.has(group.key)}>
                <AgentCard
                  {envelope}
                  {manifest}
                  activeTaskCount={activeTaskCountByAgent[envelope.agent_id] ?? 0}
                  spawnError={own(spawnErrors, envelope.agent_id) ?? null}
                  hasUnackedError={unackedErrorKey[envelope.agent_id] !== undefined}
                  onSelect={(o) => {
                    origin = o ?? null;
                    timelineScrollTarget = null;
                    selected = envelope.agent_id;
                  }}
                  onInterrupt={connection && isOperator
                    ? () => connection!.sendInterrupt(envelope.agent_id)
                    : undefined}
                  onStop={connection && isOperator
                    ? () =>
                        connection!
                          .stop(envelope.agent_id)
                          .catch((e) => notifyActionError("terminate", e))
                    : undefined}
                  onRestore={connection
                    ? () =>
                        connection!
                          .restore(envelope.agent_id)
                          .catch((e) => notifyActionError("restore", e))
                    : undefined}
                  onDelete={connection
                    ? () => connection!.deleteAgent(envelope.agent_id)
                    : undefined}
                  onMove={canManageRooms && showRoomControls ? () => openRoomMove(envelope.agent_id) : undefined}
                  partners={(partners.get(envelope.agent_id) ?? []).map(agentDisplayName)}
                  statusLine={statusLines.view(envelope.agent_id)}
                  actionMarkers={isOperator ? actionMarkers.get(envelope.agent_id) ?? [] : []}
                  onOpenStatusLineHistory={(id) => (statusHistoryAgentId = id)}
                />
              </li>
            {/each}
          {/each}
        </AgentGridShell>
      </div>
      {#if selectedEnvelope === null && isOperator && offlineEntries.length > 0}
        <!-- Offline agents (ADR-0030): directory-only (server restarted) OR live
             disconnected (wrapper died but server survived — hot reload etc.).
             Collapsed by default so the live section stays uncluttered; expand +
             "前回の状態を復元" surfaces the restore affordance. Live-disconnected
             tiles keep click-to-detail so the operator can still browse the
             transcript history; directory-only tiles have no live envelope to
             detail against, so they stay non-interactive (offline label + no click). -->
        <details class="offline">
          <summary>
            {msg().app.offlineSummary({ count: offlineEntries.length })}
            {#if connection}
              <button
                type="button"
                class="restore-all"
                onclick={(e) => {
                  e.preventDefault();
                  void restoreAllOffline();
                }}
                title={msg().app.restoreAllTitle}
              >
                {msg().app.restoreAll}
              </button>
              <button
                type="button"
                class="delete-all"
                disabled={deletingAllOffline}
                onclick={(e) => {
                  e.preventDefault();
                  void deleteAllOffline();
                }}
                title={msg().app.deleteAllTitle}
              >
                {deletingAllOffline ? msg().app.deletingAll : msg().app.deleteAll}
              </button>
            {/if}
          </summary>
          <ul class="agents">
            {#each offlineGroups as group (group.key)}
              {#if group.room !== null}
                <RoomSeparator room={group.room} count={group.items.length} />
              {/if}
              {#each group.items as tile, index (tile.id)}
                <li style:--stagger="{index * 60}ms">
                  <AgentCard
                    envelope={tile.envelope}
                    {manifest}
                    directoryOnly={tile.directoryOnly}
                    spawnError={own(spawnErrors, tile.id) ?? null}
                    onSelect={tile.directoryOnly
                      ? undefined
                      : (o) => {
                          origin = o ?? null;
                          timelineScrollTarget = null;
                          selected = tile.id;
                        }}
                    onRestore={connection
                      ? () =>
                          connection!
                            .restore(tile.id)
                            .catch((e) => notifyActionError("restore", e))
                      : undefined}
                    onDelete={connection
                      ? () => connection!.deleteAgent(tile.id)
                      : undefined}
                    onStop={connection && status === "connected"
                      ? () => terminateHeld(tile.id)
                      : undefined}
                    onMove={canManageRooms && showRoomControls ? () => openRoomMove(tile.id) : undefined}
                    statusLine={statusLines.view(tile.id)}
                    actionMarkers={isOperator ? actionMarkers.get(tile.id) ?? [] : []}
                    onOpenStatusLineHistory={(id) => (statusHistoryAgentId = id)}
                  />
                </li>
              {/each}
            {/each}
          </ul>
        </details>
      {/if}
    </div>
  {/if}
</main>
{:else}
  <main class="login">
    <p class="login-note">{msg().app.connecting}</p>
  </main>
{/if}

<style>
  header {
    flex: 0 0 auto;
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    /* Safe-area insets are a FLOOR on the existing edge padding, never an
       addition (responsive-layout.md セーフエリア). */
    padding: max(1.6rem, env(safe-area-inset-top))
      max(2rem, env(safe-area-inset-right)) 0.4rem
      max(2rem, env(safe-area-inset-left));
    border-bottom: 1px solid var(--line);
  }

  .brand {
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
  }

  .brand-title {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
  }

  .brand-icon {
    width: 1.5rem;
    height: 1.5rem;
    display: block;
    flex-shrink: 0;
  }

  /* short (max-height 500px): 縦圧縮 override — header の縦 padding のみ。
     横方向のレイアウトは幅トークンが決めるので触らない (ADR-0052 F8). */
  @media (max-height: 500px) {
    header {
      padding-top: max(0.5rem, env(safe-area-inset-top));
      padding-bottom: 0.25rem;
    }
  }

  h1 {
    margin: 0;
    font-size: var(--fs-h1);
    letter-spacing: 0.35em;
    text-transform: lowercase;
    color: var(--fg);
  }

  h1::after {
    content: "— 顔色";
    margin-left: 0.6em;
    letter-spacing: 0;
    color: var(--fg-dim);
    font-size: 0.8em; /* em-relative to parent h1; do not tokenize */
  }

  .build-identities {
    display: flex;
    flex-wrap: wrap;
    gap: 0.25rem 0.8rem;
    color: var(--fg-dim);
    font-size: var(--fs-micro);
    letter-spacing: 0;
    line-height: 1.2;
  }

  .conn {
    margin: 0;
    font-size: var(--fs-body-sm);
    color: var(--fg-dim);
  }

  .conn-dot {
    display: inline-block;
    width: 0.55em;
    height: 0.55em;
    margin-right: 0.5em;
    border-radius: 50%;
    background: var(--fg-dim);
  }

  .conn[data-status="connected"] .conn-dot {
    background: var(--c-waiting_input);
    box-shadow: 0 0 6px var(--c-waiting_input);
  }

  .conn[data-status="disconnected"] .conn-dot {
    background: var(--c-error);
  }

  /* Detail view only: a compact strip of every agent's state lamp, sitting
     between the title and the connection badge, for quick switching (#16).
     space-between in the header drops it to centre when present. */
  .agent-strip {
    align-self: center;
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    align-items: center;
    gap: 0.45rem;
    min-width: 0;
  }

  /* Smartphone header (docs/reference/ui/responsive-reachability.md app chrome): the title
     drops its "— 顔色" suffix, the connection badge shrinks to its dot,
     logout moves into SettingsDrawer, and the agent strip scrolls
     horizontally on a row of its own (below 1100 px the header wraps
     its items; see the issue 1908 block below).
     Positioned AFTER the base `header`/`h1::after`/`.agent-strip` rules
     (pre-#230 bug, found while implementing #230, not caused by it): this
     block used to sit BEFORE those base rules, so the properties they both
     set at equal specificity (`.agent-strip`'s flex-wrap/justify-content,
     `h1::after`'s content) lost to the later base rule regardless of the
     media condition — the smartphone nowrap/scroll and title-suffix
     removal never actually took effect. Matches the base-then-override
     ordering `.detail-navigation.with-switchers` already uses below. */
  @media (max-width: 939px) {
    header {
      align-items: center;
      gap: 0.6rem;
      padding-inline: max(0.8rem, env(safe-area-inset-left));
      padding-inline-end: max(0.8rem, env(safe-area-inset-right));
    }

    h1::after {
      content: none;
    }

    .conn .conn-label {
      display: none;
    }

    .conn .conn-dot {
      margin-right: 0;
    }

    header .logout {
      display: none;
    }

    .agent-strip {
      flex-wrap: nowrap;
      justify-content: flex-start;
      overflow-x: auto;
      min-width: 0;
    }

  }

  /* Each agent now reads as a miniature grid tile: the persona sprite shrunk
     into a small cell with its state lamp overlaid on the top-right corner.
     Sized via clamp(dvh) rather than a fixed rem (issue #230): header has no
     fixed height to take a literal percentage of (it's `flex: 0 0 auto`, and
     this chip is itself one of the things that decides that height), so dvh
     stands in as a non-circular proxy for "available header room".
     flex-shrink: 0 (ふじ must-fix, 2026-08-14): without it, a wide
     agent-strip shrinks .chip's WIDTH under space pressure while height
     stays at the clamp value, squashing the square instead of the strip
     actually overflowing (measured pre-fix: 57.59px -> 39.61px at a 180px
     strip / 4 agents).
     The floor is 3rem, not the pre-#230 2.4rem (ふじ must-fix): 8dvh falls
     under any floor at `short` (max-height: 500px) and below, so the floor
     alone decides the short/landscape-smartphone size, and the issue's
     acceptance criteria does not exempt that case — it must read as
     clearly bigger than before too (verified worst case 844x390 -> 48px,
     +25% over the pre-#230 38.4px). Floor-to-curve crossover is 600px
     (3rem / 0.08); curve-to-cap is 720px; a representative portrait phone
     (iPhone SE class, ~667px, inside the curve) grows ~39%. */
  .chip {
    --tone: var(--c-idle);
    position: relative;
    display: inline-flex;
    flex-shrink: 0;
    width: clamp(3rem, 8vh, 3.6rem);
    height: clamp(3rem, 8vh, 3.6rem);
    width: clamp(3rem, 8dvh, 3.6rem);
    height: clamp(3rem, 8dvh, 3.6rem);
    padding: 0.15rem;
    border: 1px solid transparent;
    border-radius: 0.4rem;
    background: var(--bg-card);
    line-height: 0;
    cursor: pointer;
    transition: border-color 0.2s;
  }

  .chip:hover {
    border-color: var(--line);
  }

  .chip.current {
    border-color: var(--tone);
  }

  /* Sprite/CSS-face fallback rendering itself lives in PersonaFace.svelte
     (issue #235, size="chip") — this file only sizes the chip wrapper. */

  .chip .lamp {
    position: absolute;
    top: 0.1rem;
    right: 0.1rem;
    width: 0.55rem;
    height: 0.55rem;
    border-radius: 50%;
    background: var(--tone);
    box-shadow: 0 0 6px var(--tone);
  }

  .chip[data-state="sending"] { --tone: var(--c-sending); }
  .chip[data-state="thinking"] { --tone: var(--c-thinking); }
  .chip[data-state="tool_running"] { --tone: var(--c-tool_running); }
  .chip[data-state="waiting_permission"] {
    --tone: var(--c-waiting_permission);
  }
  .chip[data-state="waiting_input"] { --tone: var(--c-waiting_input); }
  .chip[data-state="done"] { --tone: var(--c-done); }
  .chip[data-state="error"] { --tone: var(--c-error); }
  .chip[data-state="disconnected"] { --tone: var(--c-disconnected); }

  /* Fills the viewport below the header; the active view (grid or detail)
     scrolls inside here so the detail composer can pin to the bottom (#33). */
  main {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    /* Inline padding = the 64px 本体 padding the breakpoint derivation in
       responsive-layout.md assumes; env() is a floor, not an addition. The
       bottom band doubles as clearance for the fixed sheet handle: the
       handle sits at max(0.25rem, safe-area-inset-bottom) from the screen
       edge and is about 2rem tall, so the band is that offset plus the
       handle height plus a small gap. A fixed 3rem left the composer under
       the handle on devices with a home indicator (about 2.1rem inset). */
    padding: 1.6rem max(2rem, env(safe-area-inset-right))
      calc(2.7rem + max(0.25rem, env(safe-area-inset-bottom)))
      max(2rem, env(safe-area-inset-left));
  }

  /* short: main の縦 padding 縮退 (phase-31 31-8 の第一調整候補)。bottom は
     sheet handle (高さ約 2rem + safe-area) の逃げ幅を残す。 */
  @media (max-height: 500px) {
    main {
      padding-top: 0.5rem;
      padding-bottom: calc(2.35rem + max(0.25rem, env(safe-area-inset-bottom)));
    }
  }

  /* Full-height previous / next controls for detail browsing (#80). The
     middle stage preserves AgentDetail's own max-width and scroll layout;
     the side columns consume only a slim strip at the main viewport edges. */
  .detail-navigation {
    height: 100%;
    min-height: 0;
  }

  .detail-navigation.with-switchers {
    display: grid;
    grid-template-columns:
      clamp(2.25rem, 4vw, 3.5rem)
      minmax(0, 1fr)
      clamp(2.25rem, 4vw, 3.5rem);
    gap: clamp(0.4rem, 1vw, 1rem);
  }

  .detail-stage {
    min-width: 0;
    min-height: 0;
    height: 100%;
  }

  .agent-switch {
    align-self: stretch;
    min-height: 6rem;
    padding: 0;
    border: 1px solid var(--line);
    border-radius: 0.5rem;
    color: var(--fg-dim);
    background: color-mix(in srgb, var(--bg-card) 72%, transparent);
    font: inherit;
    font-size: 1rem;
    cursor: pointer;
    transition:
      color 0.15s,
      border-color 0.15s,
      background 0.15s;
  }

  .agent-switch:hover,
  .agent-switch:focus-visible {
    color: var(--fg);
    border-color: var(--c-thinking);
    background: color-mix(in srgb, var(--c-thinking) 10%, var(--bg-card));
    outline: none;
  }

  /* Smartphone band (was an ad-hoc 640px query; aligned to the ADR-0052
     breakpoint tokens). */
  @media (max-width: 939px) {
    .detail-navigation.with-switchers {
      display: block;
    }

    .agent-switch {
      position: fixed;
      bottom: max(0.25rem, env(safe-area-inset-bottom));
      width: 3.5rem;
      height: 2.5rem;
      min-height: 0;
      font-size: var(--fs-body-sm);
    }

    .agent-switch.previous {
      left: max(0.5rem, env(safe-area-inset-left));
    }

    .agent-switch.next {
      right: max(0.5rem, env(safe-area-inset-right));
    }
  }

  @media (max-width: 939px) and (max-height: 500px) {
    .agent-switch {
      height: 2.25rem;
    }
  }

  .empty {
    margin-top: 3rem;
    text-align: center;
    color: var(--fg-dim);
    font-size: var(--fs-body);
  }

  /* #25 grid + timeline layout: moved to AgentGridShell.svelte
     (ふじ A1 must-fix 2026-07-23, 3rd review). Only styles that
     apply outside the shell (offline section, etc.) remain here. */

  /* In the offline state, this is the viewport-bounded dashboard body.
     `live-dashboard` may shrink, while the offline section keeps its summary
     at the bottom edge. The individual live panes opt into their own scroll
     in AgentGridShell. */
  .dashboard.with-offline {
    block-size: 100%;
    min-block-size: 0;
    display: flex;
    flex-direction: column;
  }

  .dashboard.with-offline .live-dashboard {
    flex: 1 1 0;
    min-block-size: 0;
    overflow: hidden;
  }

  /* issue #537: the create-room button is the first full-width row of the grid. */
  .rooms-toolbar {
    grid-column: 1 / -1;
  }

  .rooms-toolbar button {
    font-size: var(--fs-body-sm);
    background: transparent;
    border: 1px solid var(--line);
    border-radius: 0.4rem;
    padding: 0.25rem 0.8rem;
    cursor: pointer;
    color: var(--fg-dim);
  }

  .rooms-toolbar button:hover {
    color: var(--fg);
    border-color: var(--fg-dim);
  }

  /* Offline section (ADR-0030): collapsed by default; the restore button
     sits in the summary so it never crowds the header. */
  .offline {
    margin-top: 2rem;
    border-top: 1px solid var(--line);
    padding-top: 1rem;
  }

  /* A large expanded offline list stays useful without displacing the live
     dashboard: it takes at most half the available height and scrolls its
     own card grid. The collapsed summary remains at the viewport bottom. */
  .dashboard.with-offline .offline {
    flex: 0 0 auto;
    max-block-size: 50%;
  }

  .dashboard.with-offline .offline[open] {
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }

  /* Where ::details-content exists (Chrome 131, Safari 18.4, Firefox 143) the
     contents of a <details> sit in that box, not directly in the flex column
     above, so the list's flex and overflow rules below have nothing to act on
     and the clipped list could not be scrolled. The box is itself the flex
     column that shrinks. Kept as its own rule: an engine without the
     pseudo-element drops the whole rule that mentions it. */
  .dashboard.with-offline .offline[open]::details-content {
    display: flex;
    flex-direction: column;
    flex: 1 1 auto;
    min-block-size: 0;
  }

  .offline > summary {
    display: flex;
    align-items: center;
    gap: 0.8rem;
    font-size: var(--fs-body-sm);
    color: var(--fg-dim);
    cursor: pointer;
    padding: 0.2rem 0;
    user-select: none;
  }

  .offline > summary::-webkit-details-marker {
    color: var(--fg-dim);
  }

  /* A1 refactor (2026-07-23) moved the live-grid `.agents { display:
     grid; ... }` rule to AgentGridShell.svelte's component-scoped
     styles. The offline section still uses its own `<ul class="agents">`
     under this file's scope and needs the same grid layout, otherwise
     each `<li>` collapses to a full-width block (実機検収 1,
     2026-07-23 マスター指示). Keep the auto-fill grid identical to
     AgentGridShell so the offline card size matches the live grid. */
  .offline .agents {
    margin-top: 1rem;
    list-style: none;
    padding: 0;
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(15rem, 1fr));
    gap: 1.2rem;
    /* Kept identical to AgentGridShell's `.agents` (see its comment,
       issue #183): directory-only tiles never show the stats block, but
       stay consistent so the two grids never silently drift apart. */
    align-items: start;
  }

  .dashboard.with-offline .offline[open] .agents {
    flex: 1 1 auto;
    min-block-size: 0;
    overflow-y: auto;
  }

  .offline .agents > li {
    animation: rise 0.45s ease-out backwards;
    animation-delay: var(--stagger, 0ms);
  }

  .restore-all {
    font-size: var(--fs-body-sm);
    color: var(--fg);
    background: var(--bg-card);
    border: 1px solid var(--line);
    border-radius: 0.4rem;
    padding: 0.2rem 0.6rem;
    cursor: pointer;
    transition:
      color 0.2s,
      border-color 0.2s;
  }

  .restore-all:hover {
    border-color: var(--fg-dim);
  }

  .delete-all {
    font-size: var(--fs-body-sm);
    color: var(--c-error);
    background: var(--bg-card);
    border: 1px solid color-mix(in srgb, var(--c-error) 55%, var(--line));
    border-radius: 0.4rem;
    padding: 0.2rem 0.6rem;
    cursor: pointer;
    transition:
      color 0.2s,
      border-color 0.2s;
  }

  .delete-all:hover:not(:disabled) {
    border-color: var(--c-error);
  }

  .delete-all:disabled {
    opacity: 0.55;
    cursor: default;
  }

  @keyframes rise {
    from {
      opacity: 0;
      transform: translateY(0.6rem);
    }
  }

  /* Connection badge + logout grouped at the header's right edge so
     space-between keeps the title left and this cluster right. */
  /* flex-shrink 0: when the strip is too wide, the strip gives up the room,
     not the controls (issue 1908). */
  .session {
    display: flex;
    align-items: center;
    gap: 0.8rem;
    flex-shrink: 0;
  }

  /* issue 1908: below 1100 px the header wraps its items onto more rows
     instead of running past the viewport. The brand's flex basis is zero
     (its minimum width still counts), so it shares a row with the session
     from about 375 px, and the session's gaps tighten there. Keep this after
     the base rules above. */
  @media (max-width: 1099px) {
    header {
      flex-wrap: wrap;
      row-gap: 0.6rem;
    }

    .brand {
      flex: 1 1 0;
    }

    /* The strip is wide, so it goes last: brand and session then share the
       first row and the strip gets a row of its own. */
    .agent-strip {
      order: 1;
    }

    .session {
      gap: 0.4rem;
    }
  }

  .marker-toggle, .sheet-toggle { flex: none; min-height: 44px; }
  .marker-toggle.has-markers {
    border-color: var(--c-waiting_permission);
    color: var(--c-waiting_permission);
    font-weight: 700;
  }

  .logout {
    font-size: var(--fs-body-sm);
    color: var(--fg-dim);
    background: transparent;
    border: 1px solid var(--line);
    border-radius: 0.4rem;
    padding: 0.25rem 0.6rem;
    cursor: pointer;
    transition:
      color 0.2s,
      border-color 0.2s;
  }

  .logout:hover {
    color: var(--fg);
    border-color: var(--fg-dim);
  }

  .launch {
    font-size: var(--fs-body-sm);
    color: var(--fg);
    background: var(--bg-card);
    border: 1px solid var(--line);
    border-radius: 0.4rem;
    padding: 0.25rem 0.7rem;
    cursor: pointer;
    transition:
      color 0.2s,
      border-color 0.2s;
  }

  .launch:hover {
    border-color: var(--fg-dim);
  }

  .settings-toggle {
    font-size: var(--fs-body);
    line-height: 1;
    color: var(--fg-dim);
    background: transparent;
    border: 1px solid var(--line);
    border-radius: 0.4rem;
    padding: 0.25rem 0.55rem;
    cursor: pointer;
    transition:
      color 0.2s,
      border-color 0.2s;
  }

  .settings-toggle:hover {
    color: var(--fg);
    border-color: var(--fg-dim);
  }

  .spawn-notice {
    flex: 0 0 auto;
    margin: 0;
    padding: 0.4rem max(2rem, env(safe-area-inset-right)) 0.4rem
      max(2rem, env(safe-area-inset-left));
    font-size: var(--fs-body-sm);
    color: var(--fg-dim);
    background: var(--bg-card);
    border-bottom: 1px solid var(--line);
  }

  .snapshot-notice {
    flex: 0 0 auto;
    margin: 0;
    padding: 0.4rem max(2rem, env(safe-area-inset-right)) 0.4rem
      max(2rem, env(safe-area-inset-left));
    font-size: var(--fs-body-sm);
    color: var(--c-error);
    background: var(--bg-card);
    border-bottom: 1px solid var(--line);
  }

  /* Token-entry login (案A): a centred card filling the main area when there
     is no live session. */
  .login {
    display: flex;
    align-items: flex-start;
    justify-content: center;
  }

  .login-card {
    display: flex;
    flex-direction: column;
    gap: 1rem;
    width: min(22rem, 90vw);
    margin-top: 8vh;
    padding: 2rem;
    border: 1px solid var(--line);
    border-radius: 0.6rem;
    background: var(--bg-card);
  }

  .login-card h1 {
    margin: 0;
    font-size: var(--fs-h1);
    letter-spacing: 0.35em;
    text-transform: lowercase;
    text-align: center;
    color: var(--fg);
  }

  .login-note {
    margin: 0;
    font-size: var(--fs-body-sm);
    text-align: center;
    color: var(--fg-dim);
  }

  .login-card input {
    padding: 0.6rem 0.7rem;
    font-size: var(--fs-input);
    color: var(--fg);
    background: var(--bg);
    border: 1px solid var(--line);
    border-radius: 0.4rem;
  }

  .login-error {
    margin: 0;
    font-size: var(--fs-body-sm);
    color: var(--c-error);
  }

  .login-card button {
    padding: 0.55rem;
    font-size: var(--fs-body);
    color: var(--fg);
    background: var(--bg-card);
    border: 1px solid var(--line);
    border-radius: 0.4rem;
    cursor: pointer;
  }

  .login-card button:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .login-divider {
    margin: 0;
    font-size: var(--fs-body-sm);
    text-align: center;
    color: var(--fg-dim);
  }

  .login-oauth {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }

  .login-oauth-button {
    padding: 0.55rem;
    font-size: var(--fs-body);
    text-align: center;
    text-decoration: none;
    color: var(--fg);
    background: var(--bg-card);
    border: 1px solid var(--line);
    border-radius: 0.4rem;
    cursor: pointer;
  }
</style>
