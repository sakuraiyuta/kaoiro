import { RecoveryReporter, shutdownForRecovery } from "@kaoiro/wrapper-core";
import { PermissionSyncTimeoutError } from "@kaoiro/wrapper-core";
import { retirePermissionSyncInput } from "@kaoiro/agent-common";
import type { PermissionSelection, PermissionSyncMessage, WrapperPermissionLifecycleMessage } from "@kaoiro/protocol";
import { fileURLToPath } from "node:url";
import {
  askUserQuestionDescriptor,
  classifyInterAgentError,
  createDeliveryAcknowledgementRuntime,
  HistoryReplayer,
  InterAgentTool,
  makeLog,
  makeStateChange,
  mergePendingDisplayNameSync,
  operatorApprovalGated,
  PermissionBroker,
  QuestionBroker,
  REQUEST_SESSION_RESET_TOOL_FQN,
  requestSessionResetDescriptor,
  SessionResetCoordinator,
  validateRequestSessionResetInput,
  writeRedactedStderr,
  type Envelope,
  type InboundReplyMode,
  type ToolDescriptor,
  type WhoamiSnapshot,
} from "@kaoiro/agent-common";
import {
  loadConfig,
  loadWrapperBuildInfo,
  parseCliArgs,
  ServerLink,
  type ServerLinkOptions,
} from "@kaoiro/wrapper-core";
import { GrokHost, type GrokHostOptions } from "./host.js";
import {
  GrokInterAgentTurnCoordinator,
  type GrokInterAgentBatchItem,
} from "./inter_agent_turn_coordinator.js";
import type { GrokWireMetadata } from "./grok/wire.js";
import { readGrokHistory } from "./history.js";
import { UploadIntake, type StagedRecord } from "./upload.js";

/** Upper bound on the operator's answer to a `request_session_reset` call.
 *  Grok waited a blocked kaoiro MCP call for the full 600 s in one measured
 *  run (issue #658, M6); its own timeout is unmeasured, so this limits the
 *  wait without promising an answer before Grok gives up. A call that ended
 *  before the answer reserves nothing (the gate checks its signal). */
export const GROK_RESET_APPROVAL_TIMEOUT_MS = 300_000;

export interface GrokCliDependencies {
  parseCliArgs?: typeof parseCliArgs;
  loadConfig?: typeof loadConfig;
  loadWrapperBuildInfo?: typeof loadWrapperBuildInfo;
  createServerLink?: (
    ...args: ConstructorParameters<typeof ServerLink>
  ) => ServerLink;
  createHost?: (options: GrokHostOptions) => GrokHost;
  onHostCreated?: (host: GrokHost) => void;
  onMetadata?: (metadata: GrokWireMetadata) => void;
  additionalTools?: ToolDescriptor[];
  /** Overrides GROK_RESET_APPROVAL_TIMEOUT_MS (tests). */
  resetApprovalTimeoutMs?: number;
  cwd?: string;
  platform?: NodeJS.Platform;
}

export async function runGrokCli(
  dependencies: GrokCliDependencies = {},
  argv: string[] = process.argv.slice(2),
) {
  const { configPath } = (dependencies.parseCliArgs ?? parseCliArgs)(argv);
  const config = (dependencies.loadConfig ?? loadConfig)(configPath);
  const resumeSessionId = config.resume_session_id;
  const buildInfo = (dependencies.loadWrapperBuildInfo ?? loadWrapperBuildInfo)(
    fileURLToPath(new URL("../dist/build-info.json", import.meta.url)),
  );
  let host: GrokHost | undefined;
  let link: ServerLink | undefined;
  const recovery = new RecoveryReporter(config, resumeSessionId, failure => {
    void shutdownForRecovery(failure, () => host?.close(),
      () => link?.reportDisconnectIntent?.("crash"), () => { link?.close(); }).catch(() => {});
  });
  if (recovery.failure) throw recovery.failure;

  const platform = dependencies.platform ?? process.platform;
  let permissionSyncSupported = false;
  const pendingPermissions: ({ kind: "sync"; value: PermissionSyncMessage } |
    { kind: "relay"; value: PermissionSelection })[] = [];
  let pendingName: { displayName: string; revision: number } | undefined;
  let chain: Promise<void> = Promise.resolve();
  // Inter-agent classification is ordered apart from `chain`, which waits
  // for each turn, so it does not wait for the running turn.
  let intakeChain: Promise<void> = Promise.resolve();
  let ready!: () => void;
  const hostReady = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const deliveries = new Map<string, Envelope[]>();
  const send = (envelope: Envelope) => link?.send(envelope);
  const cwd = dependencies.cwd ?? process.cwd();
  // attach_* can arrive before the host exists.
  const intake = new UploadIntake({ config, send, state: () => host?.state ?? "idle" });
  // ADR-0051 D2. Built before the link: the join reply, and with it the
  // hydration verdict, can land before the host exists, so the replayer holds
  // the verdict until markReady().
  const replayer = new HistoryReplayer({
    seedState: () =>
      link?.send(
        makeStateChange(config, host?.state ?? "idle", new Date().toISOString(), {},
          host?.statusExtSnapshot() ?? {}),
      ),
    sessionId: () => link?.currentSessionId() ?? null,
    readTranscript: (sessionId) => readGrokHistory(cwd, sessionId, config),
    // Grok records no inter-agent sidecar.
    readSidecar: () => [],
    sendHistoryReset: (replayId) => link?.sendHistoryReset(replayId),
    sendEnvelope: (envelope) => link?.send(envelope),
    sendReplayIa: (replayId, items) => link?.sendReplayIa(replayId, items),
    sendHistoryReplayComplete: (replayId) => link?.sendHistoryReplayComplete(replayId),
    ...(resumeSessionId ? { legacyResumeSessionId: resumeSessionId } : {}),
  });
  const permission = new PermissionBroker({
    config,
    send,
    onPendingChange: (pending) => host?.setPendingPermission(pending),
  });
  const question = new QuestionBroker({
    config,
    send,
    onPendingChange: (pending) => host?.setPendingQuestion(pending),
  });
  // ADR-0043 D3: an approved reset waits for the reserving turn's settled
  // boundary. Its notices ride the instruction chain, behind queued input.
  const sessionReset = new SessionResetCoordinator({
    request: (mode, reason) =>
      link
        ? link.requestSessionReset(mode, reason)
        : Promise.reject(new Error("server link unavailable")),
    notify: (text) => {
      const queued = chain.then(async () => {
        await hostReady;
        await host!.send(text);
      });
      chain = queued.catch(() => {});
      return queued;
    },
    log: (text) => writeRedactedStderr(`${text}\n`),
  });
  // A per-call deadline replaces the broker's own, so the shorter of the two
  // is taken here; Grok's other permission requests keep the broker's.
  const resetApprovalCapMs =
    dependencies.resetApprovalTimeoutMs ?? GROK_RESET_APPROVAL_TIMEOUT_MS;
  const resetApprovalDeadlineMs = Math.min(
    resetApprovalCapMs,
    config.permission_timeout_ms ?? resetApprovalCapMs,
  );
  const turns = {
    deliverySequencesForTurn: (token: string) =>
      (deliveries.get(token) ?? []).flatMap((envelope) => {
        const seq = (envelope as Envelope & { delivery_seq?: number })
          .delivery_seq;
        return seq === undefined ? [] : [seq];
      }),
    deliveryEnvelopesForTurn: (token: string) => deliveries.get(token) ?? [],
  };
  const acknowledgements = createDeliveryAcknowledgementRuntime(
    (seq) => link?.acknowledgeInterAgentDelivery(seq),
    turns,
    () => {
      const incarnation = link?.deliveryIncarnation();
      const generation = link?.deliveryGeneration();
      return incarnation && generation ? { incarnation, generation } : null;
    },
  );
  const workTools = {
    workControlSupported: () =>
      typeof link?.workControlSupported === "function" &&
      link.workControlSupported(),
    deliveryModesSupported: () =>
      typeof link?.deliveryModes === "function" && link.deliveryModes() !== null,
    deliveryModes: () => typeof link?.deliveryModesState === "function"
      ? link.deliveryModesState() : "pending" as const,
    workStatus: ({ work_id }: { work_id?: string | undefined }) => link
      ? link.requestWorkStatus(work_id === undefined ? {} : { work_id })
      : Promise.reject(new Error("work_control_unavailable")),
    workOpResult: (input: { operation_id: string }) => link
      ? link.requestWorkOpResult(input)
      : Promise.reject(new Error("work_control_unavailable")),
    deliveryStatus: (input: {
      conversation_id?: string | undefined;
      turn_number?: number | undefined;
    }) => link
      ? link.requestDeliveryStatus(
        input.conversation_id === undefined || input.turn_number === undefined
          ? {}
          : { conversation_id: input.conversation_id,
            turn_number: input.turn_number },
      )
      : Promise.reject(new Error("work_control_unavailable")),
  };
  const interAgent = new InterAgentTool({
    workTools,
    config,
    send,
    getState: () => host?.state ?? "idle",
    getActiveInterAgentTurnToken: () =>
      host?.activeInterAgentTurnToken() ?? null,
    noticeAttributionMode: () => link?.noticeAttributionMode() ?? "pending",
    sendInterAgent: (envelope) =>
      link?.sendInterAgent(envelope) ??
      Promise.resolve({ kind: "unknown", reason: "not_connected" }),
    requestDirectory: () =>
      link?.requestDirectory() ?? Promise.resolve({ agents: [], users: [] }),
    raiseActionNeeded: (reason) =>
      link?.raiseActionNeeded(reason) ??
      Promise.resolve({ kind: "error", reason: "not_connected" }),
    withdrawActionNeeded: (id) =>
      link?.withdrawActionNeeded(id) ??
      Promise.resolve({ kind: "error", reason: "not_connected" }),
    setStatusLine: (text) =>
      link?.setStatusLine(text) ??
      Promise.resolve({ kind: "error", reason: "not_connected" }),
    conversationTools: {
      link: () => link,
      approve: (name, input, signal) => permission.decide(name, input, signal),
    },
    readStatusLine: (id) =>
      link?.readStatusLine(id) ??
      Promise.resolve({ kind: "error", reason: "not_connected" }),
    requestInterAgentDeliveryStatus: () =>
      link?.requestInterAgentDeliveryStatus() ?? Promise.resolve(null),
    requestSelfIdentity: () => link?.requestSelfIdentity() ?? Promise.resolve(null),
    getWhoami: () =>
      ({
        agent_id: config.agent_id,
        persona: config.persona,
        state: host?.state ?? "idle",
        ...(host?.statusSnapshot() ?? { engine: "grok" }),
        build: buildInfo,
      }) as WhoamiSnapshot,
  });
  let resolvePersona!: (text: string) => void;
  const persona = new Promise<string>((resolve) => {
    resolvePersona = resolve;
  });
  const controlFailure = (operation: string, detail = "is unsupported in work unit 1") => {
    send(
      makeLog(config, host?.state ?? "idle", new Date().toISOString(), {
        kind: "system",
        text: `grok ${operation} ${detail}`,
      }),
    );
  };
  const turnFailure = () => send(makeLog(
    config, host?.state ?? "idle", new Date().toISOString(),
    { kind: "system", text: "grok turn failed" },
  ));
  const interAgentTurns = new GrokInterAgentTurnCoordinator({
    reclassifyQueued: (item) =>
      interAgent.queuedInboundMode(item.envelope, item.mode),
    onTerminalQueued: (item) => {
      const payload = item.envelope.payload;
      writeRedactedStderr(
        "[kaoiro] queued inter-agent turn skipped: " +
        `conversation_id=${String(payload.conversation_id)} ` +
        `turn_number=${String(payload.turn_number)} ` +
        `mode=${item.mode}->terminal\n`,
      );
      acknowledgements.acknowledgeDelivery(item.envelope);
    },
  });
  // A message takes its place on `chain` when it arrives, as one step per
  // message did before batching, so instructions, notices and other senders
  // keep their order around it. Consecutive messages of one sender share a
  // step while nothing else has been queued after it. Classification runs
  // on `intakeChain` meanwhile, so it does not wait for the running turn.
  // After close the step still runs: the closed host rejects each batch and
  // the failure path below reports it; nothing waits for that.
  interface Slot {
    peer: string;
    entries: { envelope: Envelope; mode: Promise<InboundReplyMode | null> }[];
    after: Promise<void>;
    started: boolean;
  }
  let openSlot: Slot | undefined;
  const runSlot = async (slot: Slot) => {
    slot.started = true;
    await hostReady;
    const items: GrokInterAgentBatchItem[] = [];
    for (const entry of slot.entries) {
      const mode = await entry.mode;
      if (mode !== null) items.push({ envelope: entry.envelope, mode });
    }
    for (const batch of interAgentTurns.formBatches(slot.peer, items)) {
      for (const item of batch.items)
        interAgent.notePendingInjection(item.envelope, batch.token);
      deliveries.set(batch.token, batch.items.map((item) => item.envelope));
      try {
        await host!.send(
          batch.text, undefined, [...batch.conversationIds], batch.token);
      } catch (error) {
        if (!(error instanceof PermissionSyncTimeoutError))
          for (const notice of interAgent.resolveTurnEnd(
            batch.token,
            batch.conversationIds,
            classifyInterAgentError({ detail: "grok turn failed" }),
          ))
            send(notice);
      } finally {
        deliveries.delete(batch.token);
        interAgentTurns.settle(batch.token);
      }
    }
  };
  const placeInterAgentMessage = (
    envelope: Envelope,
    mode: Promise<InboundReplyMode | null>,
  ) => {
    const slot = openSlot;
    if (slot && !slot.started && slot.peer === envelope.agent_id && chain === slot.after) {
      slot.entries.push({ envelope, mode });
      return;
    }
    const next: Slot = {
      peer: envelope.agent_id, entries: [{ envelope, mode }],
      after: chain, started: false,
    };
    chain = chain.then(() => runSlot(next)).catch(() => turnFailure());
    next.after = chain;
    openSlot = next;
  };
  const prepareInterAgentInput = (token: string) => {
    const prepared = interAgentTurns.prepareInput(token);
    if (prepared === undefined) return undefined;
    for (const notice of interAgent.resolveTurnEnd(
      token,
      prepared.removedConversationIds,
    ))
      send(notice);
    if (prepared.batch === null) return null;
    deliveries.set(token, prepared.batch.items.map((item) => item.envelope));
    return {
      text: prepared.batch.text,
      conversationIds: prepared.batch.conversationIds,
    };
  };
  const options = acknowledgements.withServerLinkOptions<Omit<ServerLinkOptions, "onInterAgentDeliveryStatus">>({
    personaId: config.persona.id,
    ...(config.server_token ? { token: config.server_token } : {}),
    ...(config.transition_id ? { transitionId: config.transition_id } : {}),
    buildInfo,
    noticeAttribution: "v1" as const,
    workControl: "v1" as const,
    onWorkNotice: (notice) => {
      chain = chain
        .then(async () => {
          await hostReady;
          await host!.send(`Work notice: ${JSON.stringify(notice)}`);
        })
        .catch((error: unknown) => {
          if (error instanceof PermissionSyncTimeoutError) return;
          turnFailure();
        });
    },
    interAgentDeliveryModes: {
      version: "v1" as const,
      early: "none" as const,
      yield: "none" as const,
      stage_reports: false,
    },
    ...(platform === "linux" ? { permissionSync: {
      engine: "grok" as const,
      onNegotiated: (supported: boolean) => {
        permissionSyncSupported = supported;
        host?.setPermissionSyncSupported(supported);
      },
      onSync: (value: PermissionSyncMessage) => {
        if (host) host.applyPermissionSync(value);
        else pendingPermissions.push({ kind: "sync", value });
      },
    } } : {}),
    onPersonaPrompt: resolvePersona,
    onHydration: (verdict: Parameters<HistoryReplayer["onVerdict"]>[0]) => replayer.onVerdict(verdict),
    onInstruction: (text: string, attachments?: string[]) => {
      // Staged at arrival, so an interrupt drops the instruction wherever it
      // waits; a refused one is not chained.
      let record: StagedRecord | undefined;
      if (attachments?.length) {
        record = intake.stage(attachments);
        if (!record) return;
      }
      chain = chain
        .then(async () => {
          await hostReady;
          await host!.send(text, record);
        })
        .catch((error: unknown) => {
          if (error instanceof PermissionSyncTimeoutError) return;
          turnFailure();
        });
    },
    onAttachOpen: (meta) => intake.attachOpen(meta),
    onAttachChunk: (payload) => intake.attachChunk(payload),
    onAttachClose: (uploadId) => intake.attachClose(uploadId),
    onPermissionDecision: (
      decision: Parameters<PermissionBroker["resolve"]>[0],
    ) => permission.resolve(decision),
    onSessionResetFailed: (
      { requestId, reason }: { requestId: string; reason: string },
    ) => sessionReset.onResetFailed(requestId, reason),
    onQuestionResponse: (answer: Parameters<QuestionBroker["resolve"]>[0]) =>
      question.resolve(answer),
    onInterrupt: () => {
      if (host) void host.interrupt().catch(() => host?.close());
      else intake.interrupt();
    },
    onSetModel: (value: string) => {
      if (host) void host.setModel(value).catch(() => controlFailure("model switching", "failed"));
      else controlFailure("model switching", "is not ready");
    },
    onSetEffort: (level: string) => {
      if (host) void host.setEffort(level).catch(() => controlFailure("effort switching", "failed"));
      else controlFailure("effort switching", "is not ready");
    },
    onSetPermission: (value: PermissionSelection) => {
      if (host) void host.setPermission(value).catch(() => controlFailure("permission switching", "failed"));
      else pendingPermissions.push({ kind: "relay", value });
    },
    onSetPermissionMode: () => controlFailure("permission mode switching"),
    onRenameDisplayName: (name: string, revision: number) => {
      if (host) host.renameDisplayName(name, revision);
      else
        pendingName = mergePendingDisplayNameSync(pendingName, name, revision);
    },
    onInterAgentMessage: (envelope: Envelope) => {
      acknowledgements.captureDelivery(envelope);
      const classified = intakeChain.then(async () => {
        await hostReady;
        const disposition = await interAgent.receiveInbound(envelope);
        if (disposition.consumed || !disposition.inject) {
          if (!(disposition.consumed && disposition.deferAck)) {
            acknowledgements.acknowledgeDelivery(envelope);
          }
          if (disposition.notice) send(disposition.notice);
          return null;
        }
        return disposition.mode;
      });
      intakeChain = classified.then(() => {}, () => turnFailure());
      placeInterAgentMessage(envelope, classified.catch(() => null));
    },
  });
  const createLink =
    dependencies.createServerLink ??
    ((...values: ConstructorParameters<typeof ServerLink>) =>
      new ServerLink(...values));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => host?.close();
  let disconnectReason: "stop" | "crash" = "stop";
  try {
    link = createLink(config.server_url, config.agent_id, options);
    const rules = await Promise.race([
      persona,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("grok persona prompt timed out")),
          10_000,
        );
      }),
    ]);
    clearTimeout(timer);
    if (platform === "linux" && typeof link.waitForPermissionSyncNegotiation === "function")
      permissionSyncSupported = await link.waitForPermissionSyncNegotiation();
    host = (dependencies.createHost ?? ((opts) => new GrokHost(opts)))(
      acknowledgements.withHostOptions({
        config,
        recovery,
        platform,
        permissionSyncSupported,
        waitForPermissionSync: () => link?.waitForPermissionSync?.() ?? Promise.resolve(),
        onPermissionLifecycle: (event: WrapperPermissionLifecycleMessage) => link?.reportPermissionLifecycle(event),
        cwd,
        intake,
        personaPrompt: rules,
        ...(resumeSessionId ? { resumeSessionId } : {}),
        ...(config.resume_snapshot ? { resumeSnapshot: config.resume_snapshot } : {}),
        send,
        toolDescriptors: [
          ...interAgent.descriptors(),
          askUserQuestionDescriptor((questions) => question.decide(questions)),
          // Grok does not ask before a kaoiro tool call (issue #658, M4), so
          // this gate is the only approval: every call asks the operator.
          operatorApprovalGated(
            requestSessionResetDescriptor({
              reserve: (mode, reason) =>
                sessionReset.reserve(mode, reason,
                  host?.activeInterAgentTurnToken() ?? undefined),
              offerCompact: false,
            }),
            {
              decide: (name, input, signal) =>
                permission.decide(name, input, signal,
                  { deadlineMs: resetApprovalDeadlineMs }),
              toolName: REQUEST_SESSION_RESET_TOOL_FQN,
              validate: validateRequestSessionResetInput,
            },
          ),
          ...(dependencies.additionalTools ?? []),
        ],
        decidePermission: (
          name: string,
          input: Record<string, unknown>,
          signal?: AbortSignal,
        ) => permission.decide(name, input, signal),
        onSessionId: (id: string) => {
          link?.setSessionId(id);
          // The session id is known, so a verdict can now be served.
          replayer.markReady();
        },
        onMetadata: (metadata: GrokWireMetadata) => {
          writeRedactedStderr(
            `[kaoiro] grok ACP ${JSON.stringify(metadata)}\n`,
          );
          dependencies.onMetadata?.(metadata);
        },
        prepareInput: prepareInterAgentInput,
        onTurnEnd: ({
          turnToken,
          conversationIds,
          error,
          settled,
        }: {
          turnToken: string;
          conversationIds: string[];
          error?: { detail: string; reason?: string };
          settled?: { authoritative: boolean; why?: string };
        }) => {
          // The ready state_change was published with the turn's result, so
          // a reset request sent from here follows it on the link.
          if (settled)
            sessionReset.onTurnEnd({
              turnToken,
              authoritative: settled.authoritative,
              ...(settled.why !== undefined ? { why: settled.why } : {}),
            });
          question.close();
          if (error?.reason === "permission_sync_timeout") {
            retirePermissionSyncInput({
              envelopes: deliveries.get(turnToken) ?? [],
              retire: envelopes => link?.retireInterAgentDeliveries(envelopes),
              clearInjection: () => { interAgent.resolveTurnEnd(turnToken, conversationIds); },
            });
            return;
          }
          for (const notice of interAgent.resolveTurnEnd(
            turnToken,
            conversationIds,
            error ? classifyInterAgentError(error) : undefined,
          ))
            send(notice);
        },
      }),
    );
    for (const pending of pendingPermissions) {
      if (pending.kind === "sync") host.applyPermissionSync(pending.value);
      else await host.setPermission(pending.value).catch(() => controlFailure("permission switching", "failed"));
    }
    if (pendingName)
      host.renameDisplayName(pendingName.displayName, pendingName.revision);
    ready();
    dependencies.onHostCreated?.(host);
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
    await host.run(config.initial_prompt);
  } catch (error) {
    disconnectReason = "crash";
    throw error;
  } finally {
    clearTimeout(timer);
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
    question.close();
    permission.close();
    interAgent.close();
    // Also when the host never started; idempotent after host.close().
    intake.close();
    host?.close();
    await host?.closed;
    try {
      if (!recovery.failure) await link?.reportDisconnectIntent(disconnectReason);
    } finally {
      link?.close();
      if (recovery.failure) throw recovery.failure;
    }
  }
}
