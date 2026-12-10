import { once } from "node:events";
import * as acp from "@agentclientprotocol/sdk";
import {
  clipText, makeLog, makeResult, makeStateChange, makeTask,
  type EngineAdapter, type Envelope, type KaoiroState,
  type PendingPermissionExt, type ToolDescriptor, type WrapperConfig,
} from "@kaoiro/agent-common";
import { AcpSession } from "@kaoiro/agent-common/dist/acp/session.js";
import {
  connectAcp, notification, openCodeChildUpdateMethod,
} from "@kaoiro/agent-common/dist/acp/connection.js";
import { ToolHost } from "@kaoiro/agent-common/dist/toolhost.js";
import { TurnWatchdog, type RecoveryReporter } from "@kaoiro/wrapper-core";
import { childCapability, OpenCodeChildTasks } from "./child_tasks.js";
import { OpenCodeProcess } from "./process.js";
import { verifyExecutable, type Settings } from "./settings.js";

interface Options {
  config: WrapperConfig;
  settings: Settings;
  recovery: RecoveryReporter;
  cwd: string;
  persona: string;
  tools: ToolDescriptor[];
  send: (envelope: Envelope) => void;
  ready: () => void;
  decide: (
    tool: string, input: Record<string, unknown>, signal: AbortSignal,
  ) => Promise<{ allow: boolean }>;
}

interface Turn {
  token: string;
  nativeId: string;
  controller: AbortController;
  text: string;
  toolFailed: boolean;
}

export class OpenCodeHost implements EngineAdapter {
  #state: KaoiroState = "idle";
  #process: OpenCodeProcess | undefined;
  #toolHost: ToolHost | undefined;
  #session: AcpSession | undefined;
  #pending: PendingPermissionExt | null = null;
  #failure: Error | undefined;
  #active: Turn | undefined;
  #preparing: AbortController | undefined;
  #prompted = false;
  readonly #nativeIds = new Set<string>();
  #chain: Promise<void> = Promise.resolve();
  #model: string | undefined;
  #revision = 0;
  #confirmed = false;
  #cancelTimer: NodeJS.Timeout | undefined;
  readonly #lifetime = new AbortController();
  readonly #children: OpenCodeChildTasks;
  readonly #watchdog = new TurnWatchdog({
    settings: { inactivityMs: 30 * 60_000, abortGraceMs: 3_000 },
    onWarning: () => {},
    requestInterrupt: (token) => {
      if (this.#active?.token !== token) return false;
      void this.interrupt();
      return true;
    },
    failStop: (token) => {
      if (this.#active?.token !== token) return false;
      this.fail("OpenCode timed out");
      return true;
    },
    failStopUnattributed: () => this.fail("OpenCode lost turn ownership"),
  });

  constructor(private readonly options: Options) {
    this.#children = new OpenCodeChildTasks(
      task => makeTask(options.config, this.state, new Date().toISOString(), task),
      envelope => options.send(envelope),
    );
  }

  get selection() {
    const { config } = this.options;
    const model = this.#model;
    const model_source = config.model_source ?? (config.model ? "launch" : "config");
    return model ? { model, model_source } as const : undefined;
  }

  get state(): KaoiroState { return this.#state; }
  get activeTurn(): string | null { return this.#active?.token ?? null; }
  get closed(): boolean { return this.#lifetime.signal.aborted; }

  publish(state = this.state): void {
    this.#state = state;
    const { config, cwd } = this.options;
    const selection = this.selection;
    this.options.send(makeStateChange(config, state, new Date().toISOString(),
      {}, {
        engine: "opencode",
        cwd,
        ...(selection ? { ...selection, effective: selection } : {}),
        ...(this.#pending ? { pending_permission: this.#pending } : {}),
        session_capabilities: {
          supports_attachments: false,
          supports_user_input_dialog: false,
          supports_session_reset: false,
          supports_model_switch: false,
          supports_effort_switch: false,
          supports_permission_switch: false,
          supports_permission_mode_switch: false,
          supports_context_usage: false,
          attachment_types: [],
          session_reset_modes: [],
        },
      }));
  }

  async run(prompt?: string): Promise<void> {
    const startupTimer = setTimeout(
      () => this.fail("OpenCode startup timed out"), 30_000,
    );
    try {
      await this.#start();
      clearTimeout(startupTimer);
      if (this.closed) return;
      this.publish("waiting_input");
      if (prompt) void this.send(prompt).catch(() => {});
      this.options.ready();
      if (!this.closed) await once(this.#lifetime.signal, "abort");
    } catch (error) {
      if (!this.closed) throw error;
    } finally {
      clearTimeout(startupTimer);
      this.close();
      await this.#process?.close();
      await this.#chain;
      if (this.#failure) throw this.#failure;
    }
  }

  async #start(): Promise<void> {
    if (this.closed) return;
    const { tools, cwd, settings, persona, config } = this.options;
    await verifyExecutable(settings.executable, this.#lifetime.signal);
    if (this.closed) return;
    const toolHost = await ToolHost.listen(tools, {
      turnSignal: (name, meta) => {
        const turn = this.#active;
        if (!turn || (name === "send_to_agent" &&
            meta?.["ai.opencode/sessionID"] !== turn.nativeId)) return null;
        return turn.controller.signal;
      },
    });
    if (this.closed) {
      toolHost.close();
      return;
    }
    this.#toolHost = toolHost;
    const child = new OpenCodeProcess(settings, cwd, persona);
    this.#process = child;
    void child.exited.then(
      () => this.fail("OpenCode child exited"),
      () => this.fail("OpenCode spawn failed"),
    );
    const connection = connectAcp(child.child, {
      update: (message) => this.#update(message),
      permission: (request, signal) => this.#permission(request, signal),
      metadata: () => {},
    }, {
      notifications: [notification(
        openCodeChildUpdateMethod, params => params,
        params => this.#children.observe(params),
      )],
      onWrite: () => {},
      onWriteStart: ({ method, id }) => {
        const turn = this.#active;
        if (method === "session/prompt" && turn && !this.closed) {
          this.#children.promptWritten(id, turn.nativeId);
        }
      },
      projectInbound: message => this.#children.project(message),
    });
    void connection.closed.then(
      () => this.fail("OpenCode ACP connection closed"),
      () => this.fail("OpenCode ACP connection failed"),
    );
    const session = new AcpSession(connection);
    this.#session = session;
    const capabilities = await session.initialize({ _meta: { [childCapability]: true } });
    if (this.closed) return;
    const agent = capabilities.agentCapabilities;
    if (capabilities.protocolVersion !== 1 ||
        agent?.mcpCapabilities?.http !== true ||
        !agent.sessionCapabilities?.fork || !agent.sessionCapabilities.delete) {
      throw new Error("OpenCode requires ACP v1, HTTP MCP, fork and delete");
    }
    if (agent._meta?.[childCapability] !== true) {
      throw new Error("OpenCode requires ACP child session updates");
    }
    await session.newSession(cwd, [toolHost.mcpServer()]);
    if (this.closed) return;
    if (!session.sessionId?.trim()) {
      throw new Error("OpenCode omitted its session ID");
    }
    this.#nativeIds.add(session.sessionId);
    const selected = config.model ?? settings.defaultModel;
    await this.#checkModel(session, selected, config.model !== undefined);
    if (this.closed) return;
    await toolHost.listed(30_000);
    if (this.closed) return;
    this.#model = selected;
    this.#children.bind(session.sessionId);
  }

  async #checkModel(session: AcpSession, selected: string, set: boolean) {
    const readModel = () => session.configOptions?.find(
      (option) => option.id === "model" && option.type === "select",
    )?.currentValue;
    if (set && readModel() !== selected) {
      await session.setConfigOption("model", selected);
    }
    if (this.closed) return;
    if (readModel() !== selected) throw new Error("OpenCode model mismatch");
  }

  async #fork(session: AcpSession, predecessor: string): Promise<string> {
    this.#children.bind();
    const timer = setTimeout(
      () => this.fail("OpenCode session handoff timed out"), 30_000,
    );
    try {
      const { cwd, recovery } = this.options;
      const toolHost = this.#toolHost;
      const selected = this.#model;
      if (!toolHost || !selected) throw new Error("OpenCode is not ready");
      const fork = await session.connection.agent.request(
        acp.methods.agent.session.fork,
        { sessionId: predecessor, cwd, mcpServers: [toolHost.mcpServer()] },
      );
      this.#lifetime.signal.throwIfAborted();
      const id = fork.sessionId;
      if (!id.trim() || this.#nativeIds.has(id)) {
        throw new Error("OpenCode fork returned an invalid session ID");
      }
      session.sessionId = id;
      session.configOptions = fork.configOptions ?? undefined;
      await this.#checkModel(session, selected, true);
      this.#lifetime.signal.throwIfAborted();
      if (!recovery.observe(id) || !recovery.confirm(id)) {
        throw recovery.failure ?? new Error("OpenCode checkpoint refused");
      }
      await session.connection.agent.request(
        acp.methods.agent.session.delete, { sessionId: predecessor },
      );
      this.#lifetime.signal.throwIfAborted();
      this.#nativeIds.add(id);
      this.#children.bind(id);
      this.#confirmed = true;
      return id;
    } catch {
      this.fail("OpenCode session handoff failed");
      throw this.options.recovery.failure ?? this.#failure ??
        new Error("OpenCode session handoff stopped");
    } finally {
      clearTimeout(timer);
    }
  }

  send(text: string, attachments?: string[]): Promise<void> {
    if (attachments?.length) {
      return Promise.reject(new Error("OpenCode accepts text only"));
    }
    return this.enqueue(text, globalThis.crypto.randomUUID(), true);
  }

  enqueue(
    text: string, token: string, operator: boolean, onStart?: () => void,
  ): Promise<void> {
    const turn = this.#chain.then(() => this.#prompt(text, token, operator, onStart));
    this.#chain = turn.catch(() => {});
    return turn;
  }

  async #prompt(
    text: string, token: string, operator: boolean, onStart?: () => void,
  ): Promise<void> {
    const session = this.#session;
    const id = session?.sessionId;
    if (this.closed || !session || !id) throw new Error("OpenCode unavailable");
    const turn: Turn = {
      token, nativeId: id, controller: new AbortController(),
      text: "", toolFailed: false,
    };
    this.#preparing = turn.controller;
    this.publish("thinking");
    if (operator) this.#log("user", text);

    let failure: string | undefined;
    let cancelled = false;
    try {
      if (this.#prompted) turn.nativeId = await this.#fork(session, id);
      this.#lifetime.signal.throwIfAborted();
      this.#preparing = undefined;
      if (turn.controller.signal.aborted) {
        cancelled = true;
      } else {
        this.#active = turn;
        this.#watchdog.start(token);
        failure = await this.#runPrompt(session, turn, text, onStart);
        cancelled = !this.closed && turn.controller.signal.aborted;
      }
    } catch {
      cancelled = this.#preparing?.signal.aborted ?? false;
      failure = "opencode_prompt_failed";
      if (this.options.recovery.failure) this.close();
    } finally {
      turn.controller.abort();
      this.#preparing = undefined;
      this.#active = undefined;
      this.#watchdog.end(token);
      clearTimeout(this.#cancelTimer);
      this.#cancelTimer = undefined;
      if (turn.text) this.#log("assistant", turn.text);
      this.options.send(makeResult(this.options.config, new Date().toISOString(),
        {
          text: turn.text,
          is_error: failure !== undefined,
          ...(failure ? { error_code: failure } : {}),
        }, cancelled ? { interrupted: true, stop_reason: "cancelled" } : {}));
      if (!this.closed) this.publish("waiting_input");
    }
    if (failure || cancelled) throw new Error(failure ?? "opencode_cancelled");
  }

  async #runPrompt(
    session: AcpSession, turn: Turn, text: string, onStart?: () => void,
  ): Promise<string | undefined> {
    const { recovery } = this.options;
    if (!this.#confirmed && !recovery.observe(turn.nativeId)) {
      throw recovery.failure ?? new Error("OpenCode checkpoint refused");
    }
    this.#prompted = true;
    const prompt = session.prompt(text);
    onStart?.();
    const { stopReason } = await prompt;
    if (this.closed) return "opencode_disconnected";
    if (stopReason === "cancelled") turn.controller.abort();
    if (turn.controller.signal.aborted) return;
    if (turn.toolFailed) return "opencode_tool_failed";
    if (stopReason !== "end_turn") return "opencode_incomplete";
    if (!this.#confirmed && !recovery.confirm(turn.nativeId)) {
      throw recovery.failure ?? new Error("OpenCode checkpoint refused");
    }
    this.#confirmed = true;
  }

  #log(kind: "user" | "assistant" | "system", text: string): void {
    this.options.send(makeLog(this.options.config, this.state,
      new Date().toISOString(), { kind, text: clipText(text).text }));
  }

  #update(message: acp.SessionNotification): void {
    const turn = this.#active;
    if (!turn || turn.controller.signal.aborted ||
        message.sessionId !== turn.nativeId) return;
    const update = message.update;
    this.#watchdog.progress(turn.token);
    if (update.sessionUpdate === "agent_message_chunk" &&
        update.content.type === "text") {
      turn.text = clipText(turn.text + update.content.text).text;
    } else if (update.sessionUpdate === "tool_call") {
      if (!this.#pending) this.publish("tool_running");
    } else if (update.sessionUpdate === "tool_call_update") {
      if (update.status === "failed") turn.toolFailed = true;
      if (["completed", "failed"].includes(update.status ?? "") &&
          !this.#pending) this.publish("thinking");
    }
  }

  async #permission(
    request: acp.RequestPermissionRequest, signal: AbortSignal,
  ): Promise<acp.RequestPermissionResponse> {
    const cancelled = { outcome: { outcome: "cancelled" as const } };
    const turn = this.#active;
    if (!turn || request.sessionId !== turn.nativeId) return cancelled;
    const alive = AbortSignal.any([signal, turn.controller.signal]);
    if (alive.aborted) return cancelled;
    const allow = request.options.find(option => option.kind === "allow_once");
    const deny = request.options.find(option => option.kind === "reject_once");
    if (!allow || !deny) {
      turn.toolFailed = true;
      return cancelled;
    }
    const input = request.toolCall.rawInput;
    const details = typeof input === "object" && input !== null &&
      !Array.isArray(input) ? Object.fromEntries(Object.entries(input)) : {};
    const decision = await this.options.decide(
      request.toolCall.title ?? "OpenCode tool", details, alive,
    );
    if (alive.aborted) return cancelled;
    if (!decision.allow) turn.toolFailed = true;
    return {
      outcome: { outcome: "selected", optionId: (decision.allow ? allow : deny).optionId },
    };
  }

  async interrupt(): Promise<void> {
    if (this.#preparing) {
      this.#preparing.abort();
      return;
    }
    const turn = this.#active;
    if (!turn || turn.controller.signal.aborted) return;
    turn.controller.abort();
    this.#cancelTimer = setTimeout(() => {
      if (this.#active === turn) this.fail("OpenCode ignored cancel");
    }, 3_000);
    try {
      await this.#session?.cancel();
    } catch {
      if (this.#active === turn) this.fail("OpenCode cancel failed");
    }
  }

  fail(reason: string): void {
    if (this.closed) return;
    this.#failure = new Error(reason);
    this.close();
  }

  close(): void {
    if (this.closed) return;
    this.#children.close();
    this.#lifetime.abort();
    this.#active?.controller.abort();
    this.#watchdog.end(this.#active?.token);
    clearTimeout(this.#cancelTimer);
    this.#toolHost?.close();
    void Promise.resolve(this.#session?.connection.close()).catch(() => {});
  }

  async setModel(): Promise<void> { throw new Error("model switch unsupported"); }
  async setEffort(): Promise<void> { throw new Error("effort unsupported"); }
  async setPermission(): Promise<void> { throw new Error("permission switch unsupported"); }
  async setPermissionMode(): Promise<void> { throw new Error("mode switch unsupported"); }

  setPendingPermission(pending: PendingPermissionExt | null): void {
    this.#pending = pending;
    const turn = this.#active;
    if (turn && !this.closed && !turn.controller.signal.aborted) {
      if (pending) this.#watchdog.end(turn.token);
      else {
        this.#watchdog.start(turn.token);
        this.#watchdog.progress(turn.token);
      }
      this.publish(pending ? "waiting_permission" : "thinking");
    }
  }

  setPendingQuestion(): void {}

  renameDisplayName(displayName: string, revision: number): void {
    if (revision <= this.#revision) return;
    this.#revision = revision;
    this.options.config.display_name = displayName;
    if (!this.closed) this.publish();
  }
}
