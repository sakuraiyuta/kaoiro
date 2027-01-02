import { rm } from "node:fs/promises";
import { dirname } from "node:path";
import type { ToolDescriptor, WrapperConfig, ReplyOrigin } from "@kaoiro/agent-common";
import { AGENT_MARKER_ENV } from "@kaoiro/agent-common";
import { selfCommand } from "@kaoiro/wrapper-core";
import { BRIDGE_MCP_POLICY, BRIDGE_THREAD_OPEN_TIMEOUT_MS, QUESTION_MCP_POLICY, QUESTION_SERVER, QUESTION_TOOL } from "./bridge_policy.js";
import { ToolHost } from "./toolhost.js";
import {
  AppServerTransport, type AppServerApprovalOptions, type AppServerForeignTurn, type AppServerSteerAttempt, type AppServerSteerRequest,
  type AppServerThreadOptions, type AppServerTurn, type AppServerTurnInput,
} from "./app_server_transport.js";
import type { AppServerRpcOptions, RpcObject } from "./app_server_rpc.js";
import { projectAppServerTurn, type AppServerProjectedTurn } from "./app_server_projection.js";
import type { AppServerHistory } from "./app_server_history.js";
import type { AppServerContextEvent } from "./app_server_context.js";
import type { AppServerRateLimits } from "./app_server_telemetry.js";

import type { ChildTask } from "./app_server_child_tasks.js";

export interface AppServerSessionOptions {
  thread?: Omit<AppServerThreadOptions, "config">;
  toolHome?: string;
  internalSubagents?: boolean;
  onChildTask?: (task: ChildTask) => void;
  tools?: ToolDescriptor[];
  turnSignal: () => AbortSignal | null;
  bridgeStderrPath?: string;
  onDisconnect?: (error: Error) => void;
  onContext?: (event: AppServerContextEvent) => void;
  onRateLimits?: (snapshot: AppServerRateLimits) => void;
  onForeignTurn?: (turn: AppServerForeignTurn) => void;
  /** Stop steering and new turns once a foreign turn is seen. */
  enforceForeignTurn?: boolean;
  /** Operator approval of app-server requests; absent = disabled (ADR-0064). */
  approvals?: AppServerApprovalOptions;
  transport?: Omit<AppServerRpcOptions, "onNotification" | "onFailure" | "onServerRequest">;
}

async function removeToolHostDirectory(host: ToolHost | null): Promise<void> {
  if (!host) return;
  // ToolHost.listen creates and owns this private directory; no caller path
  // or attachment path participates in this cleanup.
  await rm(dirname(host.socketPath), { recursive: true, force: true });
}

export class AppServerSession {
  readonly #transport: AppServerTransport;
  readonly #toolHost: ToolHost | null;
  readonly #threadOptions: AppServerThreadOptions;
  #threadId: string | undefined;
  #opening = false;
  #closing: Promise<void> | undefined;
  readonly #turnSignal: () => AbortSignal | null;
  #originPending: { thread: string; token: string; signal?: AbortSignal; ready: Promise<string | undefined>; resolve: (id?: string) => void; waiting: number } | undefined;

  async resolveToolOrigin(metadata: unknown): Promise<ReplyOrigin | undefined> {
    const native = (metadata as { "x-codex-turn-metadata"?: { thread_id?: unknown; turn_id?: unknown } } | undefined)?.["x-codex-turn-metadata"];
    const pending = this.#originPending;
    if (!pending || !native || native.thread_id !== pending.thread || typeof native.turn_id !== "string" || pending.waiting >= 64) return undefined;
    pending.waiting++;
    try {
      const id = await pending.ready;
      if (id !== native.turn_id || this.#originPending !== pending || !pending.signal || pending.signal.aborted) return undefined;
      return { token: pending.token, signal: pending.signal };
    } finally { pending.waiting--; }
  }


  static async create(options: AppServerSessionOptions): Promise<AppServerSession> {
    let session: AppServerSession | undefined;
    const host = options.tools?.length
      ? await ToolHost.listen(options.tools, { turnSignal: options.turnSignal, resolveOrigin: metadata => session?.resolveToolOrigin(metadata) })
      : null;
    try {
      session = new AppServerSession(options, host);
      return session;
    } catch (error) {
      host?.close();
      await removeToolHostDirectory(host);
      throw error;
    }
  }

  private constructor(options: AppServerSessionOptions, host: ToolHost | null) {
    this.#toolHost = host;
    this.#turnSignal = options.turnSignal;
    const [command, ...args] = host === null ? [] : [
      ...selfCommand(),
      "wrapper",
      "codex",
      "bridge",
    ];
    const internalSubagents = options.internalSubagents;
    const asks = options.tools?.some(tool => tool.name === QUESTION_TOOL) ?? false;
    const bridge = (policy: object, role: "0" | "1") => ({
      command,
      args,
      env: {
        KAOIRO_BRIDGE_SOCKET: host?.socketPath,
        // Said to both, because Codex adds the env of a user's entry.
        KAOIRO_BRIDGE_ASKS: role,
        ...(options.bridgeStderrPath === undefined ? {} : {
          KAOIRO_BRIDGE_STDERR_PATH: options.bridgeStderrPath,
        }),
      },
      ...policy,
    });
    this.#threadOptions = {
      ...options.thread,
      config: {
        // Codex continues an active goal with turns this wrapper did not start,
        // which it can neither show nor stop.
        // When sub-agents are off, multi_agent is not enough: the model catalog
        // and the Codex config can still pick a sub-agent version.
        features: {
          goals: false,
          ...(internalSubagents === undefined ? {} : {
            multi_agent: internalSubagents,
          }),
          ...(internalSubagents === false ? { multi_agent_v2: false } : {}),
        },
        ...(internalSubagents === false ? { agents: { enabled: false } } : {}),
        shell_environment_policy: { set: {
          ...AGENT_MARKER_ENV,
          ...(options.toolHome === undefined ? {} : { CODEX_HOME: options.toolHome }),
        } },
        ...(host === null || command === undefined ? {} : {
          mcp_servers: {
            kaoiro: bridge(BRIDGE_MCP_POLICY, "0"),
            ...(asks ? { [QUESTION_SERVER]: bridge(QUESTION_MCP_POLICY, "1") } : {}),
          },
        }),
      },
    };
    this.#transport = new AppServerTransport({
      ...options.transport,
      // A user's entry that only filters tools has no command. Codex completes it
      // from the thread, but `config/read` sees the process and would refuse it.
      ...(asks ? { config: ["kaoiro", QUESTION_SERVER].map(name => `mcp_servers.${name}.command=${JSON.stringify(command)}`) } : {}),
      ...(options.internalSubagents !== false && options.onChildTask
        ? { onChildTask: task => { if (!this.#closing) options.onChildTask?.(task); } } : {}),
      ...(options.onDisconnect === undefined ? {} : { onDisconnect: options.onDisconnect }),
      ...(options.onForeignTurn === undefined ? {} : { onForeignTurn: options.onForeignTurn }),
      ...(options.enforceForeignTurn === undefined ? {} : { enforceForeignTurn: options.enforceForeignTurn }),
      ...(options.approvals === undefined ? {} : { approvals: options.approvals }),
      onContext: event => options.onContext?.(event),
      onRateLimits: snapshot => options.onRateLimits?.(snapshot),
      ...(host === null ? {} : { threadOpenTimeoutMs: BRIDGE_THREAD_OPEN_TIMEOUT_MS }),
    });
  }

  get initialSettings() { return this.#transport.initialSettings; }
  get version(): string | undefined { return this.#transport.version; }
  get stderrTail(): string { return this.#transport.stderrTail; }
  get rateLimits(): AppServerRateLimits { return this.#transport.rateLimits; }
  get foreignTurn(): AppServerForeignTurn | undefined { return this.#transport.foreignTurn; }

  async startThread(): Promise<string> { return this.#openThread(); }
  async resumeThread(threadId: string): Promise<string> { return this.#openThread(threadId); }

  async #openThread(threadId?: string): Promise<string> {
    if (this.#closing) throw new Error("App-server session is closed");
    if (this.#opening || this.#threadId !== undefined) throw new Error("App-server session already opening or bound");
    this.#opening = true;
    try {
      const thread = await this.#withQuestionChoice(this.#threadOptions);
      this.#threadId = threadId === undefined
        ? await this.#transport.startThread(thread)
        : await this.#transport.resumeThread(threadId, thread);
      await this.#transport.readRateLimits();
      return this.#threadId;
    } catch (error) {
      await this.close();
      throw error;
    } finally {
      this.#opening = false;
    }
  }

  async #withQuestionChoice(thread: AppServerThreadOptions): Promise<AppServerThreadOptions> {
    const servers = thread.config?.mcp_servers as Record<string, RpcObject> | undefined;
    if (servers?.[QUESTION_SERVER] === undefined) return thread;
    const choice = await this.#transport.questionServerChoice(thread.cwd);
    return { ...thread, config: { ...thread.config, mcp_servers: {
      ...servers, [QUESTION_SERVER]: { ...servers[QUESTION_SERVER], ...choice },
    } } };
  }

  async readHistory(config: WrapperConfig, now: () => string): Promise<AppServerHistory> {
    if (this.#closing) throw new Error("App-server session is closed");
    if (this.#opening || this.#threadId === undefined) throw new Error("App-server session thread is not ready");
    return this.#transport.readHistory(this.#threadId, config, now);
  }

  async startTurn(input: AppServerTurnInput): Promise<AppServerTurn> {
    if (this.#closing) throw new Error("App-server session is closed");
    if (this.#opening || this.#threadId === undefined || input.threadId !== this.#threadId) {
      throw new Error("App-server session thread is not ready or does not match");
    }
    let resolve!: (id?: string) => void;
    const pending: { thread: string; token: string; signal?: AbortSignal; ready: Promise<string | undefined>; resolve: (id?: string) => void; waiting: number } = {
      thread: input.threadId, token: input.hostTurnToken,
      ready: new Promise<string | undefined>(r => { resolve = r; }),
      resolve: id => resolve(id), waiting: 0,
    };
    this.#originPending?.resolve();
    this.#originPending = pending;
    try {
      const turn = await this.#transport.startTurn({ ...input,
        onDispatch: (identity, settings, approvalPolicy) => {
          const result = input.onDispatch?.(identity, settings, approvalPolicy);
          pending.signal = this.#turnSignal() ?? AbortSignal.abort();
          pending.signal.addEventListener("abort", () => pending.resolve(), { once: true });
          return result;
        },
        settings: { ...(this.#threadOptions.cwd === undefined ? {} : { cwd: this.#threadOptions.cwd }), ...input.settings },
      });
      pending.resolve(turn.identity.turnId);
      return turn;
    } catch (error) { pending.resolve(); throw error; }

  }

  steer(request: AppServerSteerRequest): AppServerSteerAttempt {
    if (this.#closing) return { kind: "refused", reason: "closed" };
    return this.#transport.steer(request);
  }

  abortApprovals(hostTurnToken: string): void {
    this.#transport.abortApprovals(hostTurnToken);
  }

  interrupt(hostTurnToken: string): Promise<boolean> {
    if (this.#closing) return Promise.resolve(false);
    return this.#transport.interrupt(hostTurnToken);
  }

  async startProjectedTurn(input: AppServerTurnInput): Promise<AppServerProjectedTurn> {
    return projectAppServerTurn(await this.startTurn(input));
  }

  close(): Promise<void> {
    if (!this.#closing) {
      this.#originPending?.resolve(); this.#originPending = undefined;
      // Mark closing before abort listeners run; stop tool access synchronously,
      // without waiting for the child's bounded graceful shutdown.
      this.#closing = Promise.resolve().then(async () => {
        try { await this.#transport.close(); }
        finally { await removeToolHostDirectory(this.#toolHost); }
      });
      this.#toolHost?.close();
    }
    return this.#closing;
  }
}
