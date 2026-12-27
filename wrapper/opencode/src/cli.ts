import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  classifyInterAgentError, createDeliveryAcknowledgementRuntime,
  formatInboundMessage, HistoryReplayer, InterAgentTool, makeLog,
  makeInstructionRejected, mergePendingDisplayNameSync, PermissionBroker,
  type Envelope, type InboundReplyMode, type ToolDescriptor,
} from "@kaoiro/agent-common";
import {
  CliUsageError, loadConfig, loadWrapperBuildInfo, parseCliArgs,
  RecoveryReporter, ServerLink, type ServerLinkOptions,
} from "@kaoiro/wrapper-core";
import { OpenCodeHost } from "./host.js";
import { describe, readSettings, type Settings } from "./settings.js";

const TOOLS = new Set(["send_to_agent", "list_agents", "whoami"]);

export function openCodeTools(runtime: InterAgentTool): ToolDescriptor[] {
  return runtime.descriptors().filter(tool => TOOLS.has(tool.name));
}

async function run(settings: Settings, path: string): Promise<void> {
  if (process.platform !== "linux") {
    throw new Error("OpenCode wrapper requires Linux");
  }
  const config = loadConfig(path);
  if (!config.server_token || !config.transition_id ||
      !config.recovery_checkpoint_path ||
      config.resume_session_id !== undefined ||
      config.permission_mode !== undefined || config.effort !== undefined ||
      (config.sandbox !== undefined || config.approval !== undefined ||
        config.network_access !== undefined) || config.effort_source !== undefined ||
      (config.model !== undefined &&
        !settings.models.some(item => item.value === config.model))) {
    throw new Error("invalid OpenCode launch config");
  }
  let host: OpenCodeHost | undefined;
  const recovery = new RecoveryReporter(config, undefined, () => host?.close());
  if (recovery.failure) throw recovery.failure;
  const build = loadWrapperBuildInfo(
    fileURLToPath(new URL("./build-info.json", import.meta.url)),
  );
  const cwd = process.cwd();
  let name: { displayName: string; revision: number } | undefined;
  let disconnected = false;
  let stopping = false;
  let ready!: () => void;
  const readyToPrompt = new Promise<void>(resolve => { ready = resolve; });
  let receivePersona!: (persona?: string) => void;
  const persona = new Promise<string | undefined>(resolve => {
    receivePersona = resolve;
  });
  const shutdown = () => {
    stopping = true;
    receivePersona();
    ready();
    host?.close();
  };

  const send = (envelope: Envelope) => link.send(envelope);
  const replay = new HistoryReplayer({
    seedState: () => host?.publish(),
    sessionId: () => null,
    readTranscript: () => [],
    readSidecar: () => [],
    sendHistoryReset: id => link.sendHistoryReset(id),
    sendEnvelope: send,
    sendReplayIa: (id, items) => link.sendReplayIa(id, items),
    sendHistoryReplayComplete: id => link.sendHistoryReplayComplete(id),
  });
  const permission = new PermissionBroker({
    config, send, timeoutMs: 60_000,
    onPendingChange: pending => host?.setPendingPermission(pending),
  });
  const deliveries = new Map<string, Envelope>();
  const acknowledgement = createDeliveryAcknowledgementRuntime(
    sequence => link.acknowledgeInterAgentDelivery(sequence),
    {
      deliverySequencesForTurn: (token) => {
        const envelope = deliveries.get(token) as
          (Envelope & { delivery_seq?: number }) | undefined;
        const sequence = envelope?.delivery_seq;
        return typeof sequence === "number" ? [sequence] : [];
      },
      deliveryEnvelopesForTurn: (token) => {
        const envelope = deliveries.get(token);
        return envelope ? [envelope] : [];
      },
    },
    () => {
      const incarnation = link.deliveryIncarnation();
      const generation = link.deliveryGeneration();
      return incarnation && generation ? { incarnation, generation } : null;
    },
  );
  const { onTurnStart } = acknowledgement.withHostOptions({});
  const interAgent = new InterAgentTool({
    config,
    send,
    requireLiveToolSignal: true,
    getState: () => host?.state ?? "idle",
    getActiveInterAgentTurnToken: () => host?.activeTurn ?? null,
    noticeAttributionMode: () => link.noticeAttributionMode(),
    returnInput: (envelope, mode) => {
      if (mode === "terminal") acknowledgement.acknowledgeDelivery(envelope);
      else inject(envelope, mode);
    },
    onInputHandoff: (envelopes) => {
      for (const envelope of envelopes) acknowledgement.acknowledgeDelivery(envelope);
    },
    sendInterAgent: (envelope, generation, signal) =>
      link.sendInterAgent(envelope, generation, signal),
    requestDirectory: () => link.requestDirectory(),
    requestSelfIdentity: () => link.requestSelfIdentity(),
    getWhoami: () => ({
      agent_id: config.agent_id,
      persona: config.persona,
      state: host?.state ?? "idle",
      engine: "opencode",
      cwd,
      ...(host?.selection ?? {}),
      build,
    }),
  });

  let inbound = Promise.resolve();
  let turnSettled = Promise.resolve();
  const onIncoming = async (envelope: Envelope) => {
    await readyToPrompt;
    if (!host || host.closed) return;
    const disposition = await interAgent.receiveInbound(envelope);
    if (!host || host.closed) return;
    if (disposition.consumed || !disposition.inject) {
      if (!(disposition.consumed && disposition.deferAck)) {
        acknowledgement.acknowledgeDelivery(envelope);
      }
      if (disposition.notice) send(disposition.notice);
      return;
    }
    inject(envelope, disposition.mode);
  };
  const inject = (envelope: Envelope, mode: InboundReplyMode) => {
    if (!host || host.closed) return;
    const token = randomUUID();
    const id = String(envelope.payload.conversation_id);
    deliveries.set(token, envelope);
    let started = false;
    const settle = (failed: boolean) => {
      deliveries.delete(token);
      if (failed && !started) interAgent.notePendingInjection(envelope, token);
      const error = failed ? classifyInterAgentError({
        detail: "OpenCode did not complete the peer turn",
      }) : undefined;
      for (const notice of interAgent.resolveTurnEnd(token, [id], error)) {
        send(notice);
      }
    };
    // The host queues prompts in order. Keep reply intake independent of
    // that queue, since a running prompt can be waiting for a peer reply.
    turnSettled = host.enqueue(formatInboundMessage(envelope, {
      mode,
    }), token, false, () => {
      started = true;
      interAgent.notePendingInjection(envelope, token);
      onTurnStart({ turnToken: token });
    }).then(() => settle(false), () => settle(true)).catch(() => {});
  };

  const link = new ServerLink(config.server_url, config.agent_id,
    acknowledgement.withServerLinkOptions<ServerLinkOptions>({
      personaId: config.persona.id,
      token: config.server_token,
      transitionId: config.transition_id,
      buildInfo: build,
      noticeAttribution: "v1" as const,
      interAgentDeliveryModes: {
        version: "v1" as const, early: "none" as const, yield: "none" as const,
        stage_reports: false,
      },
      onPersonaPrompt: receivePersona,
      onHydration: verdict => replay.onVerdict(verdict),
      onPermissionDecision: decision => permission.resolve(decision),
      onConnectionLost: () => {
        if (stopping || disconnected) return;
        disconnected = true;
        host?.fail("OpenCode server connection lost");
        receivePersona();
        ready();
      },
      onInstruction: (text, attachments) => {
        if (attachments?.length) {
          send(makeInstructionRejected(config, host?.state ?? "idle",
            new Date().toISOString(), {
              attachment_ids: attachments, reason: "sdk_error",
              detail: "OpenCode does not support attachments.",
            }));
          return;
        }
        void readyToPrompt.then(() => {
          if (!host || host.closed) return;
          return host.send(text, attachments);
        }).catch(() => {});
      },
      onInterrupt: () => { void host?.interrupt(); },
      onRenameDisplayName: (displayName, revision) => {
        name = mergePendingDisplayNameSync(name, displayName, revision);
        host?.renameDisplayName(displayName, revision);
      },
      onInterAgentMessage: envelope => {
        acknowledgement.captureDelivery(envelope);
        inbound = inbound.then(() => onIncoming(envelope)).catch(() => {});
      },
    }));

  const timer = setTimeout(receivePersona, 10_000);
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  let reason: "stop" | "crash" = "stop";
  try {
    const prompt = await persona;
    clearTimeout(timer);
    if (stopping) return;
    if (prompt === undefined || disconnected) {
      throw new Error("OpenCode wrapper did not receive the joined persona");
    }
    host = new OpenCodeHost({
      config, settings, recovery, cwd, persona: prompt,
      tools: openCodeTools(interAgent),
      send,
      ready: () => { replay.markReady(); ready(); },
      decide: (tool, input, signal) => permission.decide(tool, input, signal),
    });
    if (name) host.renameDisplayName(name.displayName, name.revision);
    await host.run(config.initial_prompt);
    if (recovery.failure) throw recovery.failure;
  } catch (error) {
    reason = "crash";
    if (!disconnected) send(makeLog(config, "error", new Date().toISOString(),
      { kind: "system", text: "OpenCode wrapper stopped with an error" }));
    throw recovery.failure ?? error;
  } finally {
    clearTimeout(timer);
    process.off("SIGTERM", shutdown);
    process.off("SIGINT", shutdown);
    shutdown();
    permission.close();
    interAgent.close();
    await inbound;
    await turnSettled;
    try {
      if (!disconnected) {
        let deadline: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            link.reportDisconnectIntent(reason),
            new Promise<void>(resolve => { deadline = setTimeout(resolve, 500); }),
          ]);
        } finally {
          clearTimeout(deadline);
        }
      }
    } finally {
      link.close();
    }
  }
}

export async function runOpenCodeCli(argv: string[]): Promise<void> {
  const [flag, path, ...command] = argv;
  if (flag !== "--settings" || !path) {
    throw new CliUsageError("usage: opencode wrapper --settings <path> describe|run");
  }
  if (command.length === 1 && command[0] === "describe") {
    process.stdout.write(describe(readSettings(path)));
    return;
  }
  const { configPath } = parseCliArgs(command);
  await run(readSettings(path), configPath);
}
