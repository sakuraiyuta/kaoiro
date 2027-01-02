import { RecoveryReporter, shutdownForRecovery } from "@kaoiro/wrapper-core";
import { retirePermissionSyncInput } from "@kaoiro/agent-common";
import { fileURLToPath } from "node:url";
import {
  linkActionMarkers,
  AsyncHistoryReplay,
  linkWorkTools,
  askUserQuestionDescriptor,
  classifyInterAgentError,
  createDeliveryAcknowledgementRuntime,
  InterAgentTool,
  makeInstructionRejected,
  makeLog,
  makeStateChange,
  mergePendingDisplayNameSync,
  operatorApprovalGated,
  PermissionBroker,
  QuestionBroker,
  REQUEST_PEER_SESSION_RESET_TOOL_FQN,
  REQUEST_SESSION_RESET_TOOL_FQN,
  peerSessionResetRootInput,
  requestPeerSessionResetDescriptor,
  requestSessionResetDescriptor,
  SessionResetCoordinator,
  stateSheetTools,
  validateRequestPeerSessionResetInput,
  validateRequestSessionResetInput,
  type Envelope,
  type WhoamiSnapshot,
  type WrapperConfig,
} from "@kaoiro/agent-common";
import { boundErrorDetail, isStandaloneTrial, writeRedactedStderr } from "@kaoiro/agent-common";
import {
  formatConsumerSettingsLine,
  formatTurnWatchdogLine,
  loadConfig,
  loadWrapperBuildInfo,
  parseCliArgs,
  ServerLink,
  type ServerLinkOptions,
} from "@kaoiro/wrapper-core";
import type { PermissionSyncMessage } from "@kaoiro/protocol";
import { AntigravityHost } from "./host.js";
import { handleAntigravityInterAgentMessage } from "./inter_agent_message_handler.js";
import { AntigravityInterAgentTurnCoordinator } from "./inter_agent_turn_coordinator.js";
import { applyAntigravityEnvDefaultModel, applyAntigravitySources, resolveAntigravitySources } from "./source_resolution.js";
import { probeSshAgentIdentities } from "./ssh_agent_probe.js";
import { nonInteractiveToolEnv } from "./tool_child_env.js";
import { resolveTurnWatchdogSettings, TurnWatchdog } from "./turn_watchdog.js";
import { antigravityTranscriptPath } from "./transcript_path.js";
import type { TurnWatchdogWarning } from "./turn_watchdog.js";
import { WORK_NOTICE_PREFIX } from "./history.js";

const PERSONA_PROMPT_TIMEOUT_MS = 10_000;

type CreateServerLink = (
  ...args: ConstructorParameters<typeof ServerLink>
) => ServerLink;
type CreateAntigravityHost = (
  ...args: ConstructorParameters<typeof AntigravityHost>
) => AntigravityHost;

export interface AntigravityCliDependencies {
  parseCliArgs?: typeof parseCliArgs;
  loadConfig?: typeof loadConfig;
  loadWrapperBuildInfo?: typeof loadWrapperBuildInfo;
  createServerLink?: CreateServerLink;
  createHost?: CreateAntigravityHost;
  onHostCreated?: (host: AntigravityHost) => void;
  probeSshAgentIdentities?: typeof probeSshAgentIdentities;
}

// issue #396: human-readable cause for a session-reset reservation dropped
// by a non-authoritative turn end, mirroring codex/src/cli.ts's
// `abandonmentCause`. `watchdog_fail_stop` reaches this helper only through
// a queued, not-yet-started turn's synthetic `onTurnEnd` (host.ts's
// `#failStopForWatchdog`) -- the ACTIVE turn's own `onTurnEnd` never fires
// once `#watchdogFailStopped` is set. The cancelling call therefore belongs
// to an unrelated turn, not the reservation's owner, so the wording below
// names the host rather than "the turn that reserved it".
function cancellationCause(cancellation: {
  kind: "watchdog_fail_stop" | "interrupt";
}): string {
  switch (cancellation.kind) {
    case "interrupt":
      return "the turn that reserved it was interrupted";
    case "watchdog_fail_stop":
      return "the turn watchdog stopped the host while the reservation was pending";
  }
}

export function relayAntigravityInstruction(
  config: WrapperConfig,
  state: AntigravityHost["state"],
  send: (envelope: Envelope) => void,
  sendInstruction: (text: string) => Promise<void>,
  text: string,
  attachmentIds?: string[],
  now: () => string = () => new Date().toISOString(),
): void {
  send(makeLog(config, state, now(), { kind: "user", text }));
  if (attachmentIds?.length) {
    send(makeInstructionRejected(config, state, now(), {
      attachment_ids: attachmentIds,
      reason: "sdk_error",
      detail: "Antigravity does not support attachments.",
    }));
    return;
  }
  void sendInstruction(text);
}

/** `agy` shows kaoiro's MCP tools in a form persona prompts written for other
 *  engines do not use, and the form changed between versions (measured):
 *  1.5.25 lists `mcp_kaoiro_<name>`, 1.5.26 reaches them only through
 *  `call_mcp_tool`. `agy` updates itself, so the line names both forms. */
export const KAOIRO_TOOL_NAMES_LINE =
  "kaoiro's tools are served by the MCP server named `kaoiro`: call them with `call_mcp_tool` " +
  "(ServerName `kaoiro`, ToolName such as `send_to_agent`), or as `mcp_kaoiro_<name>` where that tool is absent.";

export function withKaoiroToolNames(personaPrompt: string): string {
  return personaPrompt === "" ? KAOIRO_TOOL_NAMES_LINE : `${personaPrompt}\n\n${KAOIRO_TOOL_NAMES_LINE}`;
}

/** The model is otherwise never told a configured per-tool deadline and starts waits
 *  that reach it (issue #1595). Guidance only: the turn watchdog enforces it.
 *  It is sent with `session/new` only, so a resumed session keeps the value
 *  it was created with. */
export function toolDeadlineLine(toolTimeoutMs: number): string {
  return (
    `kaoiro limits each tool call to ${toolTimeoutMs} ms, counted from the call's start until it completes. ` +
    "Output does not extend the limit, and a command moved to the background can keep its call open while it runs. " +
    "When a call reaches the limit, kaoiro cancels the turn with the error `tool_timeout`. " +
    "Do not start a command or a wait that can run that long, such as watching a CI run, waiting for a free slot, " +
    "or a polling loop. Check the state once; if the work is not finished, report its identifier and who should " +
    "resume it, then end your turn."
  );
}

/** The line sent instead when no per-tool deadline is configured: only the
 *  inactivity timeout then ends a wait, and `agy` need not report a running
 *  command's output (issue #1706). */
export function inactivityLine(inactivityMs: number): string {
  return (
    `kaoiro cancels a turn when no activity reaches it for ${inactivityMs} ms. ` +
    "Do not count on a running command's output to reset that time: it may not reach kaoiro, and a command moved " +
    "to the background can keep the turn open while it runs. " +
    "Do not start a command or a wait that can stay silent that long, such as watching a CI run, waiting for a free " +
    "slot, or a polling loop. Check the state once; if the work is not finished, report its identifier and who " +
    "should resume it, then end your turn."
  );
}

export async function runAntigravityCli(
  dependencies: AntigravityCliDependencies = {},
  argv: string[] = process.argv.slice(2),
): Promise<void> {
  const parseArgs = dependencies.parseCliArgs ?? parseCliArgs;
  const loadCliConfig = dependencies.loadConfig ?? loadConfig;
  const loadBuildInfo = dependencies.loadWrapperBuildInfo ?? loadWrapperBuildInfo;
  const createServerLink =
    dependencies.createServerLink ?? ((...args) => new ServerLink(...args));
  const createHost =
    dependencies.createHost ?? ((...args) => new AntigravityHost(...args));
  const { configPath } = parseArgs(argv);
  const config = loadCliConfig(configPath);
  const prompt = config.initial_prompt;
  const resumeSessionId = config.resume_session_id;
  const resolvedWatchdog = resolveTurnWatchdogSettings(
    (message) => writeRedactedStderr(message),
    config,
  );
  const turnWatchdogSettings = resolvedWatchdog.settings;
  writeRedactedStderr(
    formatTurnWatchdogLine(
      "antigravity",
      process.pid,
      resolvedWatchdog,
      config.permission_timeout_ms,
      [
        [
          "tool_timeout_ms",
          {
            value: turnWatchdogSettings.toolTimeoutMs,
            source: resolvedWatchdog.sources.toolTimeoutMs,
          },
        ],
      ],
    ),
  );
  if (nonInteractiveToolEnv(process.env).preservedGitSshCommand) {
    writeRedactedStderr("[kaoiro] antigravity respects the operator's GIT_SSH_COMMAND; ssh BatchMode is not injected\n");
  }
  const probeSshAgent = dependencies.probeSshAgentIdentities ?? probeSshAgentIdentities;
  void probeSshAgent({ env: process.env }).then((identities) => {
    if (identities === "no_identities") {
      writeRedactedStderr("[kaoiro] antigravity SSH_AUTH_SOCK has no identities; SSH Git operations will fail in BatchMode\n");
    }
  });
  const { modelSource, effortSource } = resolveAntigravitySources(
    config,
    process.env.KAOIRO_ANTIGRAVITY_DEFAULT_MODEL,
  );
  applyAntigravityEnvDefaultModel(config, process.env.KAOIRO_ANTIGRAVITY_DEFAULT_MODEL);
  applyAntigravitySources(config, { modelSource, effortSource });

  let host: AntigravityHost | undefined;
  let pendingDisplayNameSync: { displayName: string; revision: number } | undefined;
  const pendingWorkNotices: string[] = [];
  let link: ServerLink | undefined;
  let replyBasisMode: "v1" | "legacy" | "pending" = "pending";
  let replySessionId = resumeSessionId;
  const recovery = new RecoveryReporter(config, resumeSessionId, failure => {
    void shutdownForRecovery(failure, () => host?.close(),
      () => link?.reportDisconnectIntent?.("crash"), () => { link?.close(); }).catch(() => {});
  });
  if (recovery.failure) throw recovery.failure;

  // issue #359 M1: permission_sync negotiation state. onSync can fire before the
  // host is created (during the join / persona-prompt await), so hold the
  // message and apply it once the host exists (Codex parity).
  let permissionSyncSupported = false;
  let pendingPermissionSync: PermissionSyncMessage | undefined;
  let instructionChain: Promise<void> = Promise.resolve();
  let watchdogFailStopped = false;
  let resolvePersona!: (value: string) => void;
  let rejectPersona!: (reason: Error) => void;
  const personaPrompt = new Promise<string>((resolvePrompt, rejectPrompt) => {
    resolvePersona = resolvePrompt;
    rejectPersona = rejectPrompt;
  });
  const dispatch = (envelope: Envelope): void => {
    const control = envelope.ext.permission_control;
    if (control?.revision === 0 && control.status === "applied") {
      const { permission_control, ...ext } = envelope.ext;
      link?.send({ ...envelope, ext: { ...ext, antigravity_launch_control: permission_control } });
    } else {
      link?.send(envelope);
    }
  };
  const replayer = new AsyncHistoryReplay({
    limit: 200, warningPrefix: "antigravity", holdFromVerdict: true,
    completeWithoutReset: true,
    onError: (_error, warn) => warn("load_failed"),
    schedule: job => host?.scheduleHistoryReplay(job),
    captureFence: () => link?.captureHistoryReplayFence?.() ?? (() => false),
    seedState: () => {
      if (host) dispatch(makeStateChange(config, host.state, new Date().toISOString(), {}, host.statusExtSnapshot()));
    },
    sessionId: () => replySessionId ?? null,
    readSidecar: () => [],
    sendHistoryReset: id => link?.sendHistoryReset(id),
    sendEnvelope: dispatch,
    sendReplayIa: (id, items) => link?.sendReplayIa(id, items),
    sendHistoryReplayComplete: id => link?.sendHistoryReplayComplete(id),
    ...(resumeSessionId ? { legacyResumeSessionId: resumeSessionId } : {}),
  });
  const send = (envelope: Envelope): void => replayer.sendLiveLog(envelope);
  const permissionBroker = new PermissionBroker({
    config,
    send,
    onPendingChange: (pending) => host?.setPendingPermission(pending),
  });
  const questionBroker = new QuestionBroker({
    config,
    send,
    onPendingChange: (pending) => host?.setPendingQuestion(pending),
  });
  // issue #396: holds an operator-approved reset until the wrapper's own
  // turn boundary, then asks the server (ADR-0043 D3). Reservations are
  // bound to the turn that made them: any other end (interrupt, watchdog,
  // host close, or a skipped turn that never even started) drops the
  // reservation and tells the agent (Codex parity, issue #347 M1).
  const sessionReset = new SessionResetCoordinator({
    request: (mode, reason) => {
      if (!link) return Promise.reject(new Error("server link unavailable"));
      return link.requestSessionReset(mode, reason);
    },
    notify: (text) => {
      const queued = instructionChain.then(() => host!.send(text));
      instructionChain = queued.catch(() => {});
      return queued;
    },
    log: (text) => writeRedactedStderr(`${text}\n`),
  });
  const interAgent: InterAgentTool = new InterAgentTool({
    workTools: linkWorkTools(() => link),
    requireLiveToolSignal: true,
    replyBasisMode: () => replyBasisMode,
    replyBasisGeneration: () => link?.replyBasisGeneration?.(),
    waitReplyBasisMode: signal => link?.waitForReplyBasisMode?.(signal) ?? Promise.resolve(replyBasisMode),
    unreadCount: () => interAgentTurns.unreadCount(host?.activeInterAgentTurnToken() ?? null),
    claimRecovery: (cid, peer, fit) => interAgentTurns.claimRecovery(cid, peer, host?.activeInterAgentTurnToken() ?? null, fit),
    returnInput: (envelope, mode) => interAgentTurns.receive(envelope, mode),
    onInputHandoff: envelopes => {
      for (const envelope of envelopes) deliveryAcknowledgementRuntime.acknowledgeDelivery(envelope);
    },
    noticeAttributionMode: () => link?.noticeAttributionMode?.() ?? "pending",
    config,
    getState: () => host?.state ?? "idle",
    getActiveInterAgentTurnToken: () =>
      host?.activeInterAgentTurnToken() ?? null,
    send,
    sendInterAgent: (envelope, generation, signal) => link?.sendInterAgent(envelope, generation, signal) ?? Promise.resolve({ kind: "unknown", reason: "not_connected" }),
    requestDirectory: () => link?.requestDirectory() ?? Promise.resolve({ agents: [], users: [] }),
    // Issue 482. No link means nothing was stored or read; the tools report
    // that rather than queueing for later.
    ...linkActionMarkers(() => link),
    setStatusLine: (text) =>
      link?.setStatusLine(text) ??
      Promise.resolve({ kind: "error" as const, reason: "not_connected" }),
    conversationTools: {
      link: () => link,
      approve: (name, input, signal) => decideToolPermission(name, input, signal),
    },
    readStatusLine: (agentId) =>
      link?.readStatusLine(agentId) ??
      Promise.resolve({ kind: "error" as const, reason: "not_connected" }),
    requestInterAgentDeliveryStatus: () => link?.requestInterAgentDeliveryStatus() ?? Promise.resolve(null),
    requestSelfIdentity: () => link?.requestSelfIdentity() ?? Promise.resolve(null),
    getWhoami: () => ({
      agent_id: config.agent_id,
      persona: config.persona,
      state: host?.state ?? "idle",
      ...(host?.statusSnapshot() ?? { engine: "antigravity" }),
      build: {
        revision: buildInfo.revision,
        dirty: buildInfo.dirty,
        version: buildInfo.version,
        channel: buildInfo.channel,
        ...(buildInfo.branch === undefined ? {} : { branch: buildInfo.branch }),
      },
    }) as WhoamiSnapshot,
  });
  const interAgentTurns: AntigravityInterAgentTurnCoordinator = new AntigravityInterAgentTurnCoordinator({
    reclassifyQueued: (item) => interAgent.queuedInboundMode(item.envelope, item.mode),
    onTerminalQueued: (item) => {
      const payload = item.envelope.payload;
      writeRedactedStderr(
        `[kaoiro] queued inter-agent turn skipped: conversation_id=${String(payload.conversation_id)} ` +
        `turn_number=${String(payload.turn_number)} mode=${item.mode}->terminal\n`,
      );
      deliveryAcknowledgementRuntime.acknowledgeDelivery(item.envelope);
    },
    onDispatch: (batch) => {
      for (const item of batch.items) {
        interAgent.notePendingInjection(item.envelope, batch.turnToken);
      }
      instructionChain = instructionChain.then(() =>
        host!.send(
          batch.text,
          undefined,
          batch.conversationIds,
          batch.turnToken,
        ).catch((error: unknown) => {
          // issue #371 S1: log before classifying so an unattributed
          // rejection (root cause otherwise invisible from the journal) is
          // still diagnosable next time.
          writeAntigravityLifecycle({
            event: "send_not_started",
            turnToken: batch.turnToken,
            details: { shape: "throw", reason: boundErrorDetail(String(error)) },
          });
          const classified = classifyInterAgentError({ detail: String(error) });
          for (const notice of interAgent.resolveTurnEnd(
            batch.turnToken,
            batch.conversationIds,
            classified,
          )) {
            interAgent.sendInternalNotice(notice);
          }
          const settled = interAgentTurns.settle(batch.turnToken);
          if (settled !== undefined && !watchdogFailStopped) {
            interAgentTurns.dispatchNextForPeer(settled.peer);
          }
        }),
      );
    },
  });
  const lifecycleRange = (turnToken: string | undefined): {
    seqFirst: number;
    seqLast: number;
  } | undefined => {
    if (turnToken === undefined) return undefined;
    const range = interAgentTurns.deliverySequenceRangeForTurn(turnToken);
    return range === undefined
      ? undefined
      : { seqFirst: range.first, seqLast: range.last };
  };
  const writeAntigravityLifecycle = (event: {
    event: string;
    turnToken?: string;
    seq?: number;
    seqFirst?: number;
    seqLast?: number;
    details?: Record<string, number | string | boolean>;
  }): void => {
    try {
      const range = lifecycleRange(event.turnToken);
      const record: Record<string, unknown> = {
        at: new Date().toISOString(),
        event: event.event,
        ...(event.turnToken === undefined ? {} : { turn_token: event.turnToken }),
        ...(event.seq === undefined ? {} : { seq: event.seq }),
        ...event.details,
      };
      const first = event.seqFirst ?? range?.seqFirst;
      const last = event.seqLast ?? range?.seqLast;
      if (first !== undefined) record.seq_first = first;
      if (last !== undefined) record.seq_last = last;
      writeRedactedStderr(`[kaoiro][antigravity-lifecycle] ${JSON.stringify(record)}\n`);
    } catch {
      // Lifecycle output must not affect turn control.
    }
  };
  const describeTurnWatchdogWarning = (warning: TurnWatchdogWarning): string => {
    switch (warning.kind) {
      case "inactivity_timeout":
        return `[kaoiro] antigravity turn watchdog inactivity timeout: token=${warning.turnToken} idle=${warning.idleMs}ms threshold=${warning.inactivityMs}ms; requesting child interrupt`;
      case "tool_timeout":
        return `[kaoiro] antigravity turn watchdog tool timeout: token=${warning.turnToken} step=${warning.stepIndex} tool=${warning.toolName} elapsed=${warning.elapsedMs}ms threshold=${warning.toolTimeoutMs}ms; requesting child interrupt`;
      case "abort_grace_expired":
        return `[kaoiro] antigravity turn watchdog interrupt grace expired: token=${warning.turnToken} grace=${warning.abortGraceMs}ms; stopping host admission pending operator recovery`;
      case "interrupt_unavailable":
        return `[kaoiro] antigravity turn watchdog interrupt unavailable: token=${warning.turnToken}; closing host admission through unattributed fail-stop`;
      case "fail_stop_unavailable":
        return `[kaoiro] antigravity turn watchdog exact fail-stop unavailable: token=${warning.turnToken}; closing host admission through unattributed fail-stop`;
      case "start_conflict":
        return `[kaoiro] antigravity turn watchdog start attribution conflict: watched=${warning.watchedTurnToken} started=${warning.startedTurnToken}; closing host admission through unattributed fail-stop`;
    }
  };
  const turnWatchdog = new TurnWatchdog({
    settings: turnWatchdogSettings,
    onWarning: (warning) => {
      writeRedactedStderr(`${describeTurnWatchdogWarning(warning)}\n`);
      if (warning.kind === "tool_timeout") {
        writeAntigravityLifecycle({
          event: "tool_timeout",
          turnToken: warning.turnToken,
          details: {
            step_index: warning.stepIndex,
            tool_name: warning.toolName,
            elapsed_ms: warning.elapsedMs,
            threshold_ms: warning.toolTimeoutMs,
          },
        });
      }
    },
    requestInterrupt: (turnToken, cause) => host?.requestInterruptForTurn(turnToken, cause) ?? false,
    failStop: (turnToken) => host?.failStopTurnForWatchdog(turnToken) ?? false,
    failStopUnattributed: () => { host?.failStopForWatchdogAttributionUnknown(); },
  });
  const deliveryIdentity = () => {
    if (link === undefined || typeof link.deliveryIncarnation !== "function" || typeof link.deliveryGeneration !== "function") return null;
    const incarnation = link.deliveryIncarnation();
    return incarnation === null ? null : { incarnation, generation: link.deliveryGeneration() };
  };
  const deliveryAcknowledgementRuntime = createDeliveryAcknowledgementRuntime(
    (deliverySeq) => {
      const turnToken = interAgentTurns.turnTokenForDeliverySequence(deliverySeq);
      writeAntigravityLifecycle({
        event: "delivery_ack",
        ...(turnToken === undefined ? {} : { turnToken }),
        seq: deliverySeq,
      });
      link?.acknowledgeInterAgentDelivery(deliverySeq);
    },
    interAgentTurns,
    deliveryIdentity,
  );
  /** Settles the batch of an input that ended before its prompt write began
   *  and returns `taken`, `empty` or `unavailable`. Which input takes which
   *  branch, and what the sender gets, is the table in docs/reference/engines/
   *  antigravity-events.md ("Undispatched inputs"). */
  const retireUndispatched = (turnToken: string, refusal: boolean): "taken" | "empty" | "unavailable" => {
    const envelopes = interAgentTurns.deliveryEnvelopesForTurn(turnToken);
    if (envelopes.length === 0) return "empty";
    if (refusal) return link?.retireInterAgentDeliveries?.(envelopes) === true ? "taken" : "unavailable";
    const admitted = envelopes.filter(envelope => deliveryAcknowledgementRuntime.admitsRetirement(envelope));
    if (admitted.length === 0 || link?.deliveryRetirementReady?.() !== true) return "unavailable";
    return link.retireInterAgentDeliveries?.(admitted) === true ? "taken" : "unavailable";
  };
  const buildInfo = loadBuildInfo(fileURLToPath(new URL("../dist/build-info.json", import.meta.url)));
  link = createServerLink(config.server_url, config.agent_id, deliveryAcknowledgementRuntime.withServerLinkOptions<Omit<ServerLinkOptions, "onInterAgentDeliveryStatus">>({
    onHydration: verdict => replayer.onVerdict(verdict),
    interAgentReplyBasis: "v1",
    onReplyBasisMode: mode => { replyBasisMode = mode; },
    noticeAttribution: "v1",
    personaId: config.persona.id,
    ...(config.server_token === undefined ? {} : { token: config.server_token }),
    ...(config.transition_id === undefined ? {} : { transitionId: config.transition_id }),
    buildInfo,
    workControl: "v1",
    stateSheet: "v1",
    panels: "v1",
    panelCatalog: "v2",
    sheetMatter: "v1",
    onWorkNotice: notice => {
      const text = `${WORK_NOTICE_PREFIX} ${JSON.stringify(notice)}`;
      if (typeof host === "undefined") pendingWorkNotices.push(text);
      else instructionChain = instructionChain.then(() => host!.send(text)).catch(() => {});
    },
    // issue #677: a director's peer reset result no tool call was waiting
    // for (wait=false, or one that outlived the 70 s wait).
    onPeerSessionResetResult: notice => {
      const text = peerSessionResetRootInput(notice);
      if (typeof host === "undefined") pendingWorkNotices.push(text);
      else instructionChain = instructionChain.then(() => host!.send(text)).catch(() => {});
    },
    // issue #359 M1: negotiate permission_sync so the server seeds this
    // session's permission ledger and relays a durable control/next on
    // reconnect. Gates the supports_permission_switch advertisement.
    permissionSync: {
      engine: "antigravity",
      onNegotiated: (supported) => {
        permissionSyncSupported = supported;
        host?.setPermissionSyncSupported(supported);
      },
      onSync: (message) => {
        if (host === undefined) {
          pendingPermissionSync = message;
          return;
        }
        host.applyPermissionSync(message);
      },
    },
    onPersonaPrompt: resolvePersona,
    onInstruction: (text, attachmentIds) => {
      if (!host && !attachmentIds?.length) return;
      relayAntigravityInstruction(
        config, host?.state ?? "idle", send,
        input => host!.send(input, undefined, undefined, undefined, true),
        text, attachmentIds,
      );
    },
    onPermissionDecision: (decision) => permissionBroker.resolve(decision),
    onQuestionResponse: (response) => questionBroker.resolve(response),
    onSessionResetFailed: ({ requestId, reason }) =>
      sessionReset.onResetFailed(requestId, reason),
    onInterrupt: () => { void host?.interrupt(); },
    onSetModel: (model) => { void host?.setModel(model); },
    onSetEffort: (effort) => {
      void host?.setEffort(effort).catch((error: unknown) => {
        writeRedactedStderr(`antigravity: ${String(error)}\n`);
      });
    },
    onSetPermission: (selection) => {
      void host?.setPermission(selection).catch((error: unknown) => {
        writeRedactedStderr(`antigravity: ${String(error)}\n`);
      });
    },
    onSetPermissionMode: () => writeRedactedStderr("antigravity: permission-mode switching is unsupported; use set_permission (ADR-0057 F4c)\n"),
    onRenameDisplayName: (displayName, revision) => {
      if (host === undefined) {
        pendingDisplayNameSync = mergePendingDisplayNameSync(pendingDisplayNameSync, displayName, revision);
      } else {
        host.renameDisplayName(displayName, revision);
      }
    },
    onInterAgentMessage: (envelope) => {
      // The handler awaits before it classifies the envelope; the join
      // identity must be captured before that await can span a rejoin.
      deliveryAcknowledgementRuntime.captureDelivery(envelope);
      return handleAntigravityInterAgentMessage(
        deliveryAcknowledgementRuntime.withInboundContext({
          interAgent,
          send: (notice) => interAgent.sendInternalNotice(notice),
          inject: (inbound, mode) => interAgentTurns.receive(inbound, mode),
          log: (line) => process.stdout.write(line),
        }),
        envelope,
      );
    },
  }));
  const timer = setTimeout(() => rejectPersona(new Error("timed out waiting for persona_prompt")), PERSONA_PROMPT_TIMEOUT_MS);
  let appendSystemPrompt: string;
  try {
    const { toolTimeoutMs, inactivityMs } = turnWatchdogSettings;
    const waitLine = toolTimeoutMs === null ? inactivityLine(inactivityMs) : toolDeadlineLine(toolTimeoutMs);
    appendSystemPrompt = `${withKaoiroToolNames(await personaPrompt)}\n\n${waitLine}`;
  } finally {
    clearTimeout(timer);
  }
  // issue #359 M1: settle permission_sync negotiation before the host is built
  // so the constructor knows whether to advertise the selector and seed the
  // baseline (Codex parity). A test double without the method leaves the
  // negotiated flag false (fail-closed).
  if (
    link !== undefined &&
    "waitForPermissionSyncNegotiation" in link &&
    typeof link.waitForPermissionSyncNegotiation === "function"
  ) {
    permissionSyncSupported = await link.waitForPermissionSyncNegotiation();
  }
  // A kaoiro tool call blocks while the operator answers, so the turn
  // watchdog must treat the wait as a lease rather than inactivity.
  const decideToolPermission = async (
    toolName: string,
    input: Record<string, unknown>,
    signal?: AbortSignal,
  ) => {
    const permissionHost = host;
    const turnToken = permissionHost?.activeInterAgentTurnToken();
    const lease = permissionHost === undefined || turnToken === null || turnToken === undefined
      ? null
      : permissionHost.beginPermissionWaitLease(turnToken, "mcp");
    try {
      return await permissionBroker.decide(toolName, input, signal);
    } finally {
      if (lease !== null) permissionHost?.endPermissionWaitLease(lease);
    }
  };
  host = createHost(config, deliveryAcknowledgementRuntime.withHostOptions({
    recovery,
    standalone: isStandaloneTrial(),
    cwd: process.cwd(),
    appendSystemPrompt,
    permissionBroker,
    questionBroker,
    onState: send,
    onLog: send,
    onHistoryStopped: () => replayer.close(),
    prepareInput: (turnToken) => {
      const prepared = interAgentTurns.prepareInput(turnToken);
      if (prepared === undefined) {
        interAgent.prepareReplyInput(turnToken, []);
        return undefined;
      }
      for (const notice of interAgent.resolveTurnEnd(turnToken, prepared.removedConversationIds)) {
        interAgent.sendInternalNotice(notice);
      }
      if (prepared.batch !== null) {
        interAgent.prepareReplyInput(turnToken, prepared.batch.items.map(item => item.envelope));
        return {
          text: prepared.batch.text,
          conversationIds: prepared.batch.conversationIds,
        };
      }
      const settled = interAgentTurns.settle(turnToken);
      if (settled !== undefined && !watchdogFailStopped) interAgentTurns.dispatchNextForPeer(settled.peer);
      return null;
    },
    onSessionId: (sessionId) => {
      if (replySessionId !== undefined && replySessionId !== sessionId) {
        interAgent.resetReplyInput();
      }
      replySessionId = sessionId;
      link?.setSessionId(sessionId);
      // issue #352: the runner inherits this process's stdout into its own
      // (systemd) journal, so one line here is the operator's only way to
      // find this agent's engine-side transcript after the fact. Reported
      // as an expected path (no existence check): the CLI may not have
      // written the transcript file yet at this point.
      process.stdout.write(
        `[kaoiro] transcript: agent=${config.agent_id} engine=antigravity ` +
          `session=${sessionId} path=${antigravityTranscriptPath(sessionId)}\n`,
      );
    },
    onPermissionLifecycle: (event) => link?.reportPermissionLifecycle(event),
    onTurnBoundary: ({ turnToken }) => {
      interAgent.endReplyInput(turnToken);
      turnWatchdog.end(turnToken);
    },
    onTurnProgress: ({ turnToken }) => {
      turnWatchdog.progress(turnToken);
    },
    onToolStart: ({ turnToken, stepIndex, toolName }) => {
      turnWatchdog.toolStart(turnToken, stepIndex, toolName);
    },
    onToolEnd: ({ turnToken, stepIndex }) => {
      turnWatchdog.toolEnd(turnToken, stepIndex);
    },
    onTurnEnd: ({ turnToken, conversationIds, error, cancellation, terminal, undispatched, preDispatchRefusal }) => {
      interAgent.endReplyInput(turnToken);
      // issue #396 (ADR-0043 D3): the state_change this turn's own outcome
      // produced (#publishTerminalResult/#terminalError, called earlier in
      // the SAME host.ts finally block, before onTurnBoundary/onTurnEnd)
      // has already reached the link SYNCHRONOUSLY by the time this handler
      // runs -- so a reservation dispatched here can never race ahead of
      // it onto the wire (the #395 bug, on the opposite side).
      sessionReset.onTurnEnd({
        turnToken,
        authoritative: terminal && cancellation === undefined,
        ...(cancellation !== undefined
          ? { why: cancellationCause(cancellation) }
          : {}),
      });
      // Never acknowledged, so dropping the batch would leave a hole in the
      // contiguous ACK. Which input is retired, and who tells the sender, is
      // the table in docs/reference/engines/antigravity-events.md
      // ("Undispatched inputs"); `unavailable` falls through to the ordinary
      // branch below with its injection intact.
      let retired = false;
      if (error?.reason === "permission_sync_timeout") {
        retirePermissionSyncInput({
          envelopes: interAgentTurns.deliveryEnvelopesForTurn(turnToken),
          retire: envelopes => link?.retireInterAgentDeliveries(envelopes),
          clearInjection: () => { interAgent.resolveTurnEnd(turnToken, conversationIds); },
        });
        retired = true;
      } else if (undispatched === true && retireUndispatched(turnToken, preDispatchRefusal === true) !== "unavailable") {
        // Without an error this only clears the injection; it builds no notice.
        interAgent.resolveTurnEnd(turnToken, conversationIds);
        retired = true;
      }
      if (retired) {
        const settled = interAgentTurns.settle(turnToken);
        if (settled !== undefined && !watchdogFailStopped) interAgentTurns.dispatchNextForPeer(settled.peer);
        return;
      }
      if (cancellation?.kind === "watchdog_fail_stop") {
        for (const notice of interAgent.resolveTurnEnd(
          turnToken,
          conversationIds,
          error === undefined ? undefined : classifyInterAgentError(error),
        )) {
          interAgent.sendInternalNotice(notice);
        }
        interAgentTurns.settle(turnToken);
        return;
      }
      for (const notice of interAgent.resolveTurnEnd(
        turnToken,
        conversationIds,
        error === undefined ? undefined : classifyInterAgentError(error),
      )) {
        interAgent.sendInternalNotice(notice);
      }
      const settled = interAgentTurns.settle(turnToken);
      if (settled !== undefined && !watchdogFailStopped) {
        interAgentTurns.dispatchNextForPeer(settled.peer);
      }
    },
    onNativePermission: ({ callId, name, answer, relayed }) => {
      writeAntigravityLifecycle({ event: "native_permission", details: {
        call_id: callId, ...(name === undefined ? {} : { tool: name }), answer, relayed,
      } });
    },
    onWatchdogFailStop: ({ turnToken, attribution }) => {
      recovery.block("watchdog");
      watchdogFailStopped = true;
      const frozen = interAgentTurns.freezeForWatchdogFailStop(turnToken, (envelopes) => link?.retireInterAgentDeliveries?.(envelopes));
      writeRedactedStderr(
        `[kaoiro] antigravity turn watchdog fail-stop: token=${turnToken ?? "<unknown>"} ` +
          `attribution=${attribution}; discarded unstarted dispatched=${frozen.droppedDispatched}, ` +
          `pending=${frozen.droppedPending}; operator recovery is required\n`,
      );
    },
    // issue #371 item 2: lifecycle events for an operator interrupt, next
    // to `turn_start` in the same stream.
    onInterruptRequested: ({ turnToken, pendingPermission, pendingQuestion, childPid }) => {
      writeAntigravityLifecycle({
        event: "interrupt_requested",
        turnToken,
        details: {
          pending_permission: pendingPermission,
          pending_question: pendingQuestion,
          ...(childPid === null ? {} : { child_pid: childPid }),
        },
      });
    },
    onInterruptSettled: ({ turnToken, exitCode, signal, elapsedMs }) => {
      writeAntigravityLifecycle({
        event: "interrupt_settled",
        turnToken,
        details: {
          ...(exitCode === null ? {} : { exit_code: exitCode }),
          ...(signal === null ? {} : { signal }),
          elapsed_ms: elapsedMs,
        },
      });
    },
    // issue #371 S1: `send()` resolved without starting a turn (closed /
    // fail-stopped) — the caller's own promise never rejects for this, so
    // `instructionChain`'s `.catch()` below cannot see it.
    onSendRejected: ({ turnToken, reason }) => {
      writeAntigravityLifecycle({
        event: "send_not_started",
        ...(turnToken === undefined ? {} : { turnToken }),
        details: { shape: "no_op", reason },
      });
    },
    toolDescriptors: [
      ...interAgent.descriptors(),
      ...stateSheetTools(link),
      askUserQuestionDescriptor((questions, signal) => questionBroker.decide(questions, signal)),
      // issue #396 (ADR-0043 Neutral amendment): Antigravity has no
      // canUseTool-style hook, so the wrapper asks the operator on the
      // tool's own behalf via the same PermissionBroker the dashboard's
      // other approval dialogs use (Codex parity, issue #347).
      // `offerCompact: false` -- this engine has no compaction path, so the
      // description must not point at a tool it cannot see. Blocks the
      // kaoiro tool call the same way `ask_user_question` does above, and
      // `agy` cuts a held call after 180 s, which closes the approval.
      operatorApprovalGated(
        requestSessionResetDescriptor({
          reserve: (mode, reason) =>
            sessionReset.reserve(
              mode,
              reason,
              host?.activeInterAgentTurnToken() ?? undefined,
            ),
          offerCompact: false,
        }),
        {
          decide: decideToolPermission,
          // Matches Codex: the approval dialog shows the SDK-side FQN
          // (`mcp__kaoiro__request_session_reset`), which differs from the
          // tool host's own tool name (`request_session_reset`,
          // descriptor.name) -- intentional, so the operator sees the same
          // dialog shape regardless of engine.
          toolName: REQUEST_SESSION_RESET_TOOL_FQN,
          validate: validateRequestSessionResetInput,
        },
      ),
      // issue #677: same approval class as request_session_reset (every call
      // goes through the broker on this engine).
      operatorApprovalGated(
        requestPeerSessionResetDescriptor({
          request: (request, options) => link
            ? link.requestPeerSessionReset(request, options)
            : Promise.reject(new Error("server link unavailable")),
        }),
        {
          decide: decideToolPermission,
          toolName: REQUEST_PEER_SESSION_RESET_TOOL_FQN,
          validate: validateRequestPeerSessionResetInput,
        },
      ),
    ],
    ...(resumeSessionId === undefined ? {} : { resumeSessionId }),
    // issue #359 M1: relay the negotiated permission_sync state and the barrier
    // so the host advertises/seeds correctly and each turn's gate waits for a
    // durable control/next relayed on reconnect.
    permissionSyncSupported,
    waitForPermissionSync: () => {
      if (
        link !== undefined &&
        "waitForPermissionSync" in link &&
        typeof link.waitForPermissionSync === "function"
      ) {
        return link.waitForPermissionSync();
      }
      return Promise.resolve();
    },
    // The host uses the watchdog's grace period for operator interrupts
    // and arms its own deadline when it sends the cancel.
    abortGraceMs: turnWatchdogSettings.abortGraceMs,
    // An unconfirmed delivery is bounded like an idle turn (design L7).
    preAckBoundMs: turnWatchdogSettings.inactivityMs,
    onGenerationEnded: ({ serial, reason, code, signal }) => {
      writeAntigravityLifecycle({
        event: "generation_ended",
        details: {
          serial,
          reason,
          ...(code === null ? {} : { code }),
          ...(signal === null ? {} : { signal }),
        },
      });
    },
    onOutOfTurnEvent: ({ eventKind, callId }) => {
      writeAntigravityLifecycle({
        event: "out_of_turn_event",
        details: { event_kind: eventKind, ...(callId === undefined ? {} : { call_id: callId }) },
      });
    },
  }, (turnToken) => {
    interAgent.beginReplyInput(turnToken);
    writeAntigravityLifecycle({ event: "turn_start", turnToken });
    turnWatchdog.start(turnToken);
  }));
  writeRedactedStderr(
    formatConsumerSettingsLine("antigravity", process.pid, [
      ["turn_watchdog_inactivity_ms", turnWatchdog.settings.inactivityMs],
      ["turn_watchdog_abort_grace_ms", turnWatchdog.settings.abortGraceMs],
      ["tool_timeout_ms", turnWatchdog.settings.toolTimeoutMs],
      ["host_abort_grace_ms", host.abortGraceMs],
      ["permission_broker_timeout_ms", permissionBroker.timeoutMs],
    ]),
  );
  for (const notice of pendingWorkNotices.splice(0)) {
    instructionChain = instructionChain.then(() => host!.send(notice)).catch(() => {});
  }
  if (pendingDisplayNameSync !== undefined) {
    host.renameDisplayName(pendingDisplayNameSync.displayName, pendingDisplayNameSync.revision);
  }
  dependencies.onHostCreated?.(host);
  replayer.markReady();
  // issue #359 M1: apply a permission_sync that arrived before the host existed.
  if (pendingPermissionSync !== undefined) {
    host.applyPermissionSync(pendingPermissionSync);
  }
  send(
    makeStateChange(
      config,
      host.state,
      new Date().toISOString(),
      {},
      host.statusExtSnapshot(),
    ),
  );
  process.on("SIGINT", () => {
    void host?.interrupt().finally(() => host?.close());
  });
  // issue #379 M1: without a handler, Node's default SIGTERM behavior kills
  // this process immediately -- no `close()`, no group signal, no
  // escalation -- and the runner's stop / delete / restart / reset paths
  // (`entry.child.kill()`, a bare SIGTERM) all rely on exactly that signal.
  // `close()` (not `interrupt()`) directly: SIGTERM is an external "stop
  // now", not an operator action, so it should not manufacture an
  // `interrupt_requested` / `interrupted` settlement record for what the
  // operator never asked to interrupt. Registering this handler also
  // suppresses Node's default immediate-exit behavior, so the process
  // naturally stays alive (child stdio + the pending escalation timer keep
  // the event loop open) until `close()`'s SIGKILL escalation actually
  // finishes the agy subtree -- no explicit `process.exit()` here.
  const onSigterm = (): void => {
    host?.close();
  };
  process.on("SIGTERM", onSigterm);
  let disconnectReason: "stop" | "crash" = "stop";
  try {
    await host.run(prompt);
  } catch (error) {
    disconnectReason = "crash";
    throw error;
  } finally {
    replayer.close();
    // Remove this invocation's own listener once `run()` settles -- this
    // process only ever runs one `runAntigravityCli()` in production, but
    // leaving the listener registered would accumulate a stale one per
    // invocation for any caller (tests included) that runs it more than
    // once in the same process, each closing over an already-finished
    // `host`.
    process.off("SIGTERM", onSigterm);
    interAgentTurns.freezeForWatchdogFailStop(undefined, (envelopes) => link?.retireInterAgentDeliveries?.(envelopes));
    try {
      await link?.flushInterAgentRetirements?.();
    } finally {
      turnWatchdog.dispose();
      questionBroker.close();
      permissionBroker.close();
      interAgent.close();
      try {
        if (!recovery.failure) await link.reportDisconnectIntent?.(disconnectReason);
      } finally {
        link.close();
        if (recovery.failure) throw recovery.failure;
      }
    }
  }
}
