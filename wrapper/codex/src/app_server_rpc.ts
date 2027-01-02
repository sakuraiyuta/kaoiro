import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { arch, platform } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { withAgentMarker } from "@kaoiro/agent-common";
import { clipUtf16Tail } from "@kaoiro/wrapper-core";

export type RpcObject = Record<string, unknown>;
export interface AppServerNotification { method: string; params: RpcObject }
/** State of one request's stdin write. Final only once the child has closed. */
export type RpcWriteState = "unwritten" | "writing" | "written" | "failed";
export interface RpcTicket { id: number; result: Promise<unknown>; writeState: () => RpcWriteState }

export class AppServerRpcError extends Error {
  /** `error.data` when it is an object; the caller reads named fields only. */
  readonly data: RpcObject | undefined;
  constructor(readonly code: number, message: string, data?: unknown, readonly method?: string) {
    super(message);
    this.name = "AppServerRpcError";
    this.data = rpcObject(data) ? data : undefined;
  }
}

/** Why a connection-level failure happened, when a caller must tell causes apart. */
export type ConnectionFailureKind = "timeout" | "invalid_response" | "protocol";

export class AppServerConnectionError extends Error {
  constructor(message: string, readonly kind?: ConnectionFailureKind) {
    super(message);
    this.name = "AppServerConnectionError";
  }
}

export function rpcObject(value: unknown): value is RpcObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function resolveAppServerBinary(explicitPath?: string): string {
  if (explicitPath !== undefined) return explicitPath;
  const packagePath = realpathSync(fileURLToPath(import.meta.resolve("@openai/codex/package.json")));
  const targetPlatform = platform() === "android" ? "linux" : platform();
  const targetArch = arch();
  const triples: Record<string, string> = {
    "linux:x64": "x86_64-unknown-linux-musl",
    "linux:arm64": "aarch64-unknown-linux-musl",
    "darwin:x64": "x86_64-apple-darwin",
    "darwin:arm64": "aarch64-apple-darwin",
    "win32:x64": "x86_64-pc-windows-msvc",
    "win32:arm64": "aarch64-pc-windows-msvc",
  };
  const triple = triples[`${targetPlatform}:${targetArch}`];
  if (!triple) throw new Error(`Unsupported Codex platform: ${targetPlatform}/${targetArch}`);
  let packageRoot = dirname(packagePath);
  // Search from the real package location so pnpm's optional-dependency aliases
  // and npm's nested installs resolve without granting a dynamic module loader.
  for (let directory = packageRoot; ; directory = dirname(directory)) {
    const candidate = join(directory, "node_modules", "@openai", `codex-${targetPlatform}-${targetArch}`);
    if (existsSync(join(candidate, "package.json"))) {
      packageRoot = candidate;
      break;
    }
    if (dirname(directory) === directory) break;
  }
  const binary = join(packageRoot, "vendor", triple, "bin", targetPlatform === "win32" ? "codex.exe" : "codex");
  if (!existsSync(binary)) throw new Error("The installed Codex package has no native app-server binary");
  return binary;
}

/** A server-to-client JSON-RPC request. `key` types the id (`n:1` vs `s:1`) so
 * an integer and a string never collide. */
export interface AppServerServerRequest { id: string | number; key: string; method: string; params: unknown }

/** Server-request ids kept per connection for duplicate detection. Nothing is
 * evicted: the request that would exceed the bound fails the connection. */
export const MAX_SERVER_REQUEST_IDS = 65_536;

export const SERVER_REQUEST_DISABLED = { code: -32601, message: "Client approval and server-request handling are disabled" } as const;

export function serverRequestKey(id: string | number): string {
  return typeof id === "number" ? `n:${id}` : `s:${id}`;
}

export interface AppServerRpcOptions {
  engineExecutable?: string;
  /** More `--config` values of the process. */
  config?: readonly string[];
  spawnChild?: () => ChildProcessWithoutNullStreams;
  requestTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  onNotification?: (notification: AppServerNotification) => void;
  /** Receives every server request with a fresh id, synchronously in wire
   * order. Without it every request is answered with -32601. */
  onServerRequest?: (request: AppServerServerRequest) => void;
  maxServerRequestIds?: number;
  onFailure?: (error: Error) => void;
  onDiagnostic?: (message: string) => void;
}

interface Waiter {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class AppServerRpc {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #options: AppServerRpcOptions;
  readonly #pending = new Map<number, Waiter>();
  readonly #seen = new Set<string>();
  readonly #closed: Promise<void>;
  #nextId = 1;
  #failure: Error | undefined;
  #closing = false;
  #killTimer: ReturnType<typeof setTimeout> | undefined;
  #stderrTail = "";

  constructor(options: AppServerRpcOptions = {}) {
    this.#options = options;
    this.#child = options.spawnChild?.() ?? spawn(resolveAppServerBinary(options.engineExecutable), [
      "--config", 'approvals_reviewer="user"', "--config", 'approval_policy="never"',
      ...(options.config ?? []).flatMap(value => ["--config", value]),
      "app-server", "--listen", "stdio://",
    ], { stdio: ["pipe", "pipe", "pipe"], env: withAgentMarker(process.env) });
    this.#closed = new Promise((resolve) => {
      this.#child.once("close", () => {
        if (this.#killTimer) clearTimeout(this.#killTimer);
        resolve();
      });
    });
    this.#child.once("error", () => this.#fail(new AppServerConnectionError("App-server child failed")));
    this.#child.stdin.on("error", () => this.#fail(new AppServerConnectionError("App-server stdin failed")));
    this.#child.stderr.setEncoding("utf8");
    this.#child.stderr.on("data", (data: string) => {
      this.#stderrTail = clipUtf16Tail(this.#stderrTail + data, 16_384);
    });
    this.#child.stderr.on("error", () => this.#fail(new AppServerConnectionError("App-server stderr failed")));
    // Child exit can precede delivery of the last stdout chunks. Only the reader ends routing.
    void this.#read();
  }

  get stderrTail(): string { return this.#stderrTail; }
  /** True once the connection has failed or is closing: nothing more is written. */
  get failed(): boolean { return this.#failure !== undefined || this.#closing; }

  /** Answers a server request. Returns false, writing nothing, once failed. */
  respond(id: string | number, result: RpcObject): boolean {
    if (this.failed) return false;
    this.#write({ id, result });
    return true;
  }

  /** Fails the connection for a protocol violation the caller detected. */
  failProtocol(message: string): void {
    this.#fail(new AppServerConnectionError(message, "protocol"));
  }

  respondError(id: string | number, error: { code: number; message: string }): boolean {
    if (this.failed) return false;
    this.#write({ id, error: { ...error } });
    return true;
  }

  request(method: string, params: RpcObject, defaultTimeoutMs = 25_000): RpcTicket {
    const id = this.#nextId++;
    const write: { state: RpcWriteState } = { state: "unwritten" };
    const result = new Promise<unknown>((resolve, reject) => {
      if (this.#failure || this.#closing) {
        reject(this.#failure ?? new AppServerConnectionError("App-server is closing"));
        return;
      }
      const timer = setTimeout(() => {
        // Once submitted, a timeout cannot establish that the operation was rejected.
        this.#fail(new AppServerConnectionError(`App-server response timeout: ${method}`, "timeout"));
      }, this.#options.requestTimeoutMs ?? defaultTimeoutMs);
      this.#pending.set(id, { method, resolve, reject, timer });
      this.#write({ id, method, params }, write);
    });
    return { id, result, writeState: () => write.state };
  }

  notify(method: string): void {
    if (this.#failure || this.#closing) throw this.#failure ?? new AppServerConnectionError("App-server is closing");
    this.#write({ method, params: null });
  }

  async close(): Promise<void> {
    if (!this.#closing) {
      this.#closing = true;
      this.#fail(new AppServerConnectionError("App-server closed by client"));
    }
    await this.#closed;
  }

  #write(message: RpcObject, write?: { state: RpcWriteState }): void {
    try {
      if (write) write.state = "writing";
      this.#child.stdin.write(JSON.stringify(message) + "\n", (error) => {
        if (write) write.state = error ? "failed" : "written";
        if (error) this.#fail(new AppServerConnectionError("App-server write failed"));
      });
    } catch {
      if (write) write.state = "failed";
      this.#fail(new AppServerConnectionError("App-server write failed"));
    }
  }

  async #read(): Promise<void> {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let buffered = "";
    const consume = (text: string) => {
      buffered += text;
      let newline: number;
      while ((newline = buffered.indexOf("\n")) !== -1) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        if (line.trim()) this.#route(JSON.parse(line));
      }
    };
    try {
      for await (const chunk of this.#child.stdout) consume(decoder.decode(chunk as Uint8Array, { stream: true }));
      consume(decoder.decode());
      if (buffered.trim()) this.#route(JSON.parse(buffered));
      this.#fail(new AppServerConnectionError("App-server stdout ended"));
    } catch {
      this.#fail(new AppServerConnectionError("Invalid or interrupted app-server stream"));
    }
  }

  #route(message: unknown): void {
    if (!rpcObject(message)) throw new Error("Invalid RPC message");
    if (typeof message.method === "string") {
      if (message.id !== undefined) {
        if (typeof message.id !== "string" && typeof message.id !== "number") throw new Error("Invalid request id");
        const key = serverRequestKey(message.id);
        // A reused id makes any answer ambiguous, so nothing is answered.
        if (this.#seen.has(key)) {
          this.#fail(new AppServerConnectionError("App-server reused a server-request id", "protocol"));
          return;
        }
        if (this.#seen.size >= (this.#options.maxServerRequestIds ?? MAX_SERVER_REQUEST_IDS)) {
          this.#fail(new AppServerConnectionError("App-server exceeded the server-request id bound", "protocol"));
          return;
        }
        this.#seen.add(key);
        if (this.#options.onServerRequest) {
          this.#options.onServerRequest({ id: message.id, key, method: message.method, params: message.params });
          return;
        }
        this.respondError(message.id, SERVER_REQUEST_DISABLED);
        this.#options.onDiagnostic?.("Unexpected app-server request rejected");
      } else {
        if (!rpcObject(message.params)) throw new Error("Invalid notification params");
        this.#options.onNotification?.({ method: message.method, params: message.params });
      }
      return;
    }
    if (typeof message.id !== "number") throw new Error("Invalid response id");
    const waiter = this.#pending.get(message.id);
    if (!waiter) {
      this.#options.onDiagnostic?.("Unmatched app-server response ignored");
      return;
    }
    if (("result" in message) === ("error" in message)) throw new Error("Invalid response shape");
    if ("error" in message) {
      if (!rpcObject(message.error) || typeof message.error.code !== "number" || typeof message.error.message !== "string") {
        throw new Error("Invalid RPC error");
      }
      waiter.reject(new AppServerRpcError(message.error.code, message.error.message, message.error.data, waiter.method));
    } else {
      waiter.resolve(message.result);
    }
    clearTimeout(waiter.timer);
    this.#pending.delete(message.id);
  }

  #fail(error: Error): void {
    if (this.#failure) return;
    this.#failure = error;
    for (const waiter of this.#pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.#pending.clear();
    this.#child.stdin.end();
    if (this.#child.exitCode === null && this.#child.signalCode === null) {
      this.#killTimer = setTimeout(() => this.#child.kill("SIGKILL"), this.#options.shutdownTimeoutMs ?? 5_000);
      this.#killTimer.unref();
    }
    this.#options.onFailure?.(error);
  }
}
