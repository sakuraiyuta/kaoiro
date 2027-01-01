// Runner link — the host's resident runner connects to the kaoiro server over
// Phoenix Channels (ADR-0009, wire vsn=2.0.0) on the control topic
// `runner:<host_id>` (ADR-0023), a separate system from the wrapper data path.
// The phoenix client owns reconnect/heartbeat at the transport level; this
// class drives the application-level protocol: it (re-)registers the host on
// every (re)connect and sends a periodic `heartbeat` so the server's
// HostRegistry keeps the host live.

import type { Channel, Socket } from "phoenix";
import { clipUtf16Head, createPhoenixSocket } from "@kaoiro/wrapper-core";
import type {
  EngineCatalogResult,
  RunnerRegister,
  RunnerSessions,
  SessionMeta,
  SessionResetResult,
  SpawnResult,
} from "@kaoiro/protocol";
import { buildHeartbeat } from "./config.js";

export interface RunnerLinkOptions {
  /** Per-host runner auth token (ADR-0023), sent as a connect param. Omitted
   *  when the server runs with runner auth disabled (dev). */
  token?: string;
  /** The `register` message, re-sent on every (re)connect since the server
   *  keeps host state in memory only (a server restart empties it). */
  register: RunnerRegister;
  /** Liveness ping interval in ms. */
  heartbeatMs: number;
  /** Whether to keep Phoenix's periodic heartbeat lines, asked on every log
   *  line (`log_phoenix_heartbeats` in runner.config.json). */
  logHeartbeats: () => boolean;
  /** Operator lifecycle control relayed by the server (ADR-0023). Payloads are
   *  opaque here — the supervisor validates them. */
  onSpawn?: (payload: unknown) => void;
  onStop?: (payload: unknown) => void;
  onRestart?: (payload: unknown) => void;
  onEnumerateSessions?: (payload: unknown) => void;
  onSwitchSession?: (payload: unknown) => void;
  /** phase-17 17-5: server → runner session_reset command. Payload is
   *  opaque here (the supervisor validates); it carries agent_id / mode /
   *  request_id / previous_session_id. */
  onResetSession?: (payload: unknown) => void;
  /** phase-20 (ADR-0039): server → runner request for a live engine-catalog
   *  probe (LaunchDialog manual button + cache-miss auto-refresh). Payload
   *  is opaque here; the orchestrator validates and dedups. */
  onRefreshEngineCatalog?: (payload: unknown) => void;
}

// exactOptionalPropertyTypes: true 下では、`Pick<RunnerLinkOptions, ...>` の
// optional な key に `undefined` を代入できない。ここは "常に該当 key を持ち、
// 値は関数 or undefined" が意図なので、明示的に `| undefined` を含める。
type ChannelCallback = (payload: unknown) => void;
interface ChannelCallbacks {
  onSpawn: ChannelCallback | undefined;
  onStop: ChannelCallback | undefined;
  onRestart: ChannelCallback | undefined;
  onEnumerateSessions: ChannelCallback | undefined;
  onSwitchSession: ChannelCallback | undefined;
  onResetSession: ChannelCallback | undefined;
  onRefreshEngineCatalog: ChannelCallback | undefined;
}

/** Server → runner control events, keyed by the callback that handles them.
 *  `Record<keyof ChannelCallbacks, string>` requires EVERY key, so adding a
 *  command to `ChannelCallbacks` without listing its event here is a compile
 *  error — which is how the version check below stays impossible to forget
 *  (issue #171: "各ハンドラに散らすと漏れる"). */
export const CONTROL_EVENT_BY_CALLBACK: Record<keyof ChannelCallbacks, string> =
  {
    onSpawn: "spawn",
    onStop: "stop",
    onRestart: "restart",
    onEnumerateSessions: "enumerate_sessions",
    onSwitchSession: "switch_session",
    onResetSession: "reset_session",
    onRefreshEngineCatalog: "refresh_engine_catalog",
  };

/** The protocol version this runner speaks (ADR-0015). Mirrors the "0" the
 *  send side stamps in config.ts / supervisor.ts / engine_catalog_refresh.ts. */
export const RUNNER_PROTOCOL_VERSION = "0";

/** `version` is unvalidated wire input, so it is rendered bounded — the same
 *  reason the server bounds its own inspect of the field. */
const MAX_LOGGED_VERSION_CHARS = 64;

function readVersion(payload: unknown): unknown {
  if (typeof payload !== "object" || payload === null) return undefined;
  return (payload as { version?: unknown }).version;
}

function describeVersion(value: unknown): string {
  if (value === undefined) return "(absent)";

  let text: string;
  try {
    text = JSON.stringify(value) ?? "(unserializable)";
  } catch {
    text = "(unserializable)";
  }

  return text.length > MAX_LOGGED_VERSION_CHARS
    ? `${clipUtf16Head(text, MAX_LOGGED_VERSION_CHARS)}…(truncated)`
    : text;
}

/** ADR-0015's receiver rule: only an exact match is normal, a mismatch is
 *  warned about, and the message is processed EITHER WAY (best-effort accept
 *  — rejecting would halt operations over a field nothing varies on yet).
 *
 *  An ABSENT version warns too. The server stamps "0" on every runner-bound
 *  message — the four it relays and the three it builds itself — so a missing
 *  field means that invariant broke, not that some sender has yet to catch
 *  up. The server's relay-side check treats absent the same way since #172
 *  gave the dashboard its own stamp, so both hops now agree (#171 / #172). */
export function warnOnVersionMismatch(
  event: string,
  payload: unknown,
  write: (line: string) => void = (line) => process.stderr.write(line),
): void {
  const version = readVersion(payload);
  if (version === RUNNER_PROTOCOL_VERSION) return;

  write(
    `runner: ${event}: server declared protocol version ` +
      `${describeVersion(version)}; accepting as ` +
      `${JSON.stringify(RUNNER_PROTOCOL_VERSION)} (ADR-0015 best-effort accept)\n`,
  );
}

/** The slice of a phoenix `Channel` this binding needs. Declared here so a
 *  test can drive `bindControlEvents` without standing up a live Socket. */
export interface ControlEventChannel {
  on(event: string, callback: (payload: unknown) => void): unknown;
}

/** Binds every server → runner control event, with the ADR-0015 version check
 *  in front of the handler. One loop rather than seven `channel.on` calls: the
 *  check is then structurally impossible to bind without.
 *
 *  `callbacks` is a getter, not a value, so the handler resolves the callback
 *  at DELIVERY time — the behaviour the previous per-event bindings had. */
export function bindControlEvents(
  channel: ControlEventChannel,
  callbacks: () => ChannelCallbacks,
  write?: (line: string) => void,
): void {
  for (const [key, event] of Object.entries(CONTROL_EVENT_BY_CALLBACK) as [
    keyof ChannelCallbacks,
    string,
  ][]) {
    channel.on(event, (payload: unknown) => {
      warnOnVersionMismatch(event, payload, write);
      callbacks()[key]?.(payload);
    });
  }
}

const MAX_TRACKED_HEARTBEAT_REFS = 64;

/** Phoenix's logger receives only a formatted message plus payload, so the
 * reply's ref has to be recovered from the formatted message. These patterns
 * deliberately match Phoenix 1.8's `Socket.push` / `onConnMessage` format:
 *
 *   push:    "runner:host heartbeat (join_ref, ref)"
 *   receive: "ok runner:host phx_reply (ref)"
 */
function parsePushLog(message: string):
  | { topic: string; event: string; ref: string }
  | undefined {
  const match = message.match(/^([^\s]+)\s+([^\s]+)\s+\([^,]*,\s*([^)]+)\)$/);
  if (match === null) return undefined;
  const [, topic, event, ref] = match;
  if (topic === undefined || event === undefined || ref === undefined) {
    return undefined;
  }
  return { topic, event, ref };
}

function parseReplyLog(message: string):
  | { topic: string; ref: string }
  | undefined {
  // `payload.status` is optional, hence match from the stable tail rather
  // than assuming an initial "ok" / "error" word.
  const match = message.match(/\s([^\s]+)\s+phx_reply\s+\(([^)]+)\)$/);
  if (match === null) return undefined;
  const [, topic, ref] = match;
  if (topic === undefined || ref === undefined) return undefined;
  return { topic, ref };
}

/** Suppresses only the runner channel's periodic heartbeat and its matching
 * successful reply. `phx_reply` alone is intentionally never suppressed: a
 * ref recorded from an actual heartbeat push is required, so command
 * acknowledgements on the same runner topic remain visible. Error replies are
 * operationally significant (for example, an unmatched topic) and stay in
 * runner.log. */
export class PhoenixHeartbeatLogFilter {
  readonly #channelTopic: string;
  readonly #includeHeartbeats: boolean | (() => boolean);
  readonly #heartbeatRefs = new Set<string>();

  constructor(
    channelTopic: string,
    includeHeartbeats: boolean | (() => boolean),
  ) {
    this.#channelTopic = channelTopic;
    this.#includeHeartbeats = includeHeartbeats;
  }

  shouldWrite(kind: string, message: string, data: unknown): boolean {
    const include = this.#includeHeartbeats;
    if (typeof include === "function" ? include() : include) return true;

    if (kind === "push") {
      const push = parsePushLog(message);
      if (
        push !== undefined &&
        push.event === "heartbeat" &&
        (push.topic === "phoenix" || push.topic === this.#channelTopic)
      ) {
        // Both Socket and Channel heartbeat pushes have a ref. Be defensive
        // about malformed logger input: without a usable ref the push itself
        // is still noise, but no later reply is suppressed blindly.
        if (push.ref !== "null" && push.ref !== "undefined") {
          if (this.#heartbeatRefs.size >= MAX_TRACKED_HEARTBEAT_REFS) {
            const oldest = this.#heartbeatRefs.values().next().value;
            if (oldest !== undefined) this.#heartbeatRefs.delete(oldest);
          }
          this.#heartbeatRefs.add(push.ref);
        }
        return false;
      }
      return true;
    }

    if (kind === "receive") {
      const reply = parseReplyLog(message);
      const status =
        typeof data === "object" && data !== null
          ? (data as { status?: unknown }).status
          : undefined;
      if (
        reply !== undefined &&
        (reply.topic === "phoenix" || reply.topic === this.#channelTopic)
      ) {
        // Always retire the observed ref; only a successful heartbeat reply
        // is noise. An error reply is the most useful sign that the channel
        // disappeared while the client still believed it joined.
        const isHeartbeatReply = this.#heartbeatRefs.delete(reply.ref);
        if (isHeartbeatReply && status === "ok") return false;
      }
    }
    return true;
  }
}

export interface PhoenixWireLoggerOptions {
  /** Retain heartbeat push/reply lines. Default false for an operationally
   *  useful runner.log; `log_phoenix_heartbeats` in runner.config.json
   *  enables it. */
  includeHeartbeats: boolean | (() => boolean);
  /** Injectable sink for focused unit tests; production writes stderr. */
  write?: (line: string) => void;
}

const IDS = ["version", "host_id", "agent_id", "request_id"];
const SETTINGS = [
  "resume_snapshot", "model", "model_source", "effort", "effort_source",
  "permission_mode", "sandbox", "approval",
];
/** The fields whose text is logged besides `IDS`, by Phoenix event. Never add
 * one that is meant for what a person or an agent writes. */
const LOGGED_TEXT: ReadonlyMap<string, readonly string[]> = new Map([
  ["spawn", [...SETTINGS, "persona", "id", "cwd", "engine",
    "resume_session_id"]],
  ["switch_session", [...SETTINGS, "resume_session_id"]],
  ["reset_session", [...SETTINGS, "mode", "previous_session_id"]],
  ["enumerate_sessions", ["cwd", "engine"]],
  ["refresh_engine_catalog", ["engine"]],
  ["register", ["build_revision", "build_version", "build_channel",
    "build_branch", "antigravity_cli_version"]],
  ["sessions", ["cwd", "engine"]],
  ["spawn_result", ["reason"]],
  ["session_reset_result", ["reason", "mode", "to_session_id"]],
  ["catalog_result", ["reason", "engine"]],
  ["phx_reply", ["status", "response", "reason"]],
  ["phx_error", ["reason"]],
  ["channel error", ["source", "reason"]],
]);
const MAX_LOGGED_TEXT_CHARS = 256;

function describePayload(event: string, data: unknown): string | undefined {
  const logged = [...IDS, ...(LOGGED_TEXT.get(event) ?? [])];
  return JSON.stringify(data, (key, value: unknown) => {
    if (typeof value === "string") {
      return logged.includes(key) && value.length <= MAX_LOGGED_TEXT_CHARS
        ? value : `<${Buffer.byteLength(value)} bytes>`;
    }
    if (typeof value !== "object" || value === null) return value;
    if (Array.isArray(value)) return `<${value.length} items>`;
    const fields = Object.entries(value);
    // Only the payload itself has an empty key.
    if (key !== "" && !logged.includes(key)) return `<${fields.length} fields>`;
    return Object.fromEntries(fields.map(([name, field]) =>
      [/^[A-Za-z_]{1,40}$/.test(name) ? name : "?", field]));
  });
}

/** Builds the Phoenix Socket logger. The filter owns ref correlation for
 * this one Socket instance.
 *
 * Text in a payload is written only for the names in `IDS` and
 * `LOGGED_TEXT`, at any depth, up to 256 characters each. Other text, lists
 * and objects are written as their size; numbers, booleans and null stay. So
 * instructions, session summaries, display names and tokens are not written,
 * and neither is the text of an unknown event or field. Field names of 1 to 40
 * ASCII letters or underscores are kept; other names are written as `?`. Each
 * object keeps only the last such field under `?`, independently of other
 * objects on the same line. `token=` (connect URL) and Phoenix.Token signatures
 * (`SFMyNTY.…`) are replaced in the whole line.
 * Not covered: text that a client puts into one of the listed fields, or under
 * a listed name in an object there, as in `request_id: { request_id: "…" }`. */
export function createPhoenixWireLogger(
  channelTopic: string,
  options: PhoenixWireLoggerOptions,
): (kind: string, message: string, data: unknown) => void {
  const filter = new PhoenixHeartbeatLogFilter(
    channelTopic,
    options.includeHeartbeats,
  );
  const write = options.write ?? ((line: string) => process.stderr.write(line));
  return (kind, message, data) => {
    // A failed log line must not stop the message that it describes.
    try {
      if (!filter.shouldWrite(kind, message, data)) return;
      // Phoenix puts `payload.status` and a space before the topic. Outside a
      // reply, a status is a field which a client added.
      const { status } = (data ?? {}) as { status?: unknown };
      const prefix = kind === "receive" ? `${status || ""} ` : "";
      const rest = message.startsWith(prefix)
        ? message.slice(prefix.length) : message;
      const words = rest.split(" ", 2);
      const event = kind === "channel" ? `channel ${words[0]}` : words[1] ?? "";
      const text = event === "phx_reply" ? message : rest;
      write(
        `runner: phoenix ${kind}: ${text} ${describePayload(event, data)}\n`
          .replace(/(token=)[^&\s"]+/gi, "$1<REDACTED>")
          .replace(/SFMyNTY\.[A-Za-z0-9._-]+/g, "<REDACTED>"),
      );
    } catch {}
  };
}

// RunnerChannel checks :erlang.external_size before stamping host_id.
// Count the decoded fields, including keys, rather than the JSON text.
const SESSION_REPORT_LIMIT = 65_536;
const binarySize = (text: string) => 5 + Buffer.byteLength(text);
function mapSize(
  fields: Omit<RunnerSessions, "sessions"> | SessionMeta,
): number {
  let size = 5;
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    // The only non-string field here is the atom true (OTP 29).
    size += binarySize(key) + (value === true ? 6 : binarySize(value));
  }
  return size;
}

function fitSessions(report: RunnerSessions): RunnerSessions | null {
  const { sessions, ...fields } = report;
  // One version byte and an empty list tail. A nonempty list adds 5.
  const overhead = 1 + binarySize("sessions") + 1;
  const room = SESSION_REPORT_LIMIT - overhead - mapSize(fields);
  let total = sessions.length ? 5 : 0;
  for (const row of sessions) {
    total += mapSize(row);
    if (total > room) break;
  }
  if (total <= room) return report;

  const marked = { ...fields, truncated: true as const };
  let left = SESSION_REPORT_LIMIT - overhead - mapSize(marked);
  if (left < 0) return null;
  left -= 5;
  const newest = sessions.map((row) => {
    const time = Date.parse(row.mtime ?? "");
    return { row, time: Number.isFinite(time) ? time : -Infinity };
  });
  newest.sort((a, b) => a.time === b.time ? 0 : b.time - a.time);
  const kept: SessionMeta[] = [];
  for (const { row } of newest) {
    const bytes = mapSize(row);
    if (bytes <= left) {
      kept.push(row);
      left -= bytes;
      continue;
    }
    // Preserve the newest ID even if its optional metadata is too big.
    if (!kept.length) {
      const { summary, ...dated } = row;
      const id = { session_id: row.session_id };
      if (mapSize(dated) <= left) kept.push(dated);
      else if (mapSize(id) <= left) kept.push(id);
    }
    break;
  }
  return { ...marked, sessions: kept };
}

export class RunnerLink {
  readonly #socket: Socket;
  readonly #channel: Channel;
  readonly #hostId: string;
  #register: RunnerRegister;
  readonly #token: string | undefined;
  readonly #logHeartbeats: () => boolean;
  readonly #callbacks: ChannelCallbacks;
  readonly #heartbeat: ReturnType<typeof setInterval>;

  /**
   * @param serverUrl Runner socket endpoint, e.g. "ws://localhost:4000/runner"
   *   (the client appends "/websocket").
   * @param hostId Stable host id; the channel topic is `runner:<hostId>`.
   */
  constructor(serverUrl: string, hostId: string, options: RunnerLinkOptions) {
    this.#hostId = hostId;
    this.#register = options.register;
    this.#token = options.token;
    this.#logHeartbeats = options.logHeartbeats;
    this.#callbacks = {
      onSpawn: options.onSpawn,
      onStop: options.onStop,
      onRestart: options.onRestart,
      onEnumerateSessions: options.onEnumerateSessions,
      onSwitchSession: options.onSwitchSession,
      onResetSession: options.onResetSession,
      onRefreshEngineCatalog: options.onRefreshEngineCatalog,
    };
    const wired = this.#wire(serverUrl, hostId);
    this.#socket = wired.socket;
    this.#channel = wired.channel;

    // Liveness only while connected: pushing on a dead socket would just
    // pile up in the buffer to flush as a burst on reconnect.
    this.#heartbeat = setInterval(() => {
      if (this.#socket.isConnected()) {
        this.#channel.push("heartbeat", buildHeartbeat(this.#hostId));
      }
    }, options.heartbeatMs);
  }

  /** Builds a socket + channel + join for the given (serverUrl, hostId).
   *  Callbacks come from `this.#callbacks` and the register payload from
   *  `this.#register`, so a reconnect uses the values current AT the moment
   *  the reconnect fires — not the ones captured in the constructor. */
  #wire(serverUrl: string, hostId: string): { socket: Socket; channel: Channel } {
    const channelTopic = `runner:${hostId}`;
    const socket = createPhoenixSocket(serverUrl, {
      params: this.#token === undefined ? {} : { token: this.#token },
      // Surface Phoenix transport / channel state to runner.log so silent
      // reconnect failures (auth reject, vsn mismatch, sleep/wake) stop
      // being invisible. The periodic heartbeat push/reply pair is omitted
      // by default; `log_phoenix_heartbeats` restores it.
      // Phoenix's "transport" kind embeds endPointURL() which appends the
      // `params` object as a query string, so a raw pass-through would leak
      // KAOIRO_RUNNER_TOKEN into runner.log on every connect/reconnect —
      // redact any `token=<value>` before writing (security.md).
      logger: createPhoenixWireLogger(channelTopic, {
        includeHeartbeats: this.#logHeartbeats,
      }),
    });
    socket.connect();
    const channel = socket.channel(channelTopic);

    // Silent-disconnect guard (ADR-0023 observability gap): the phoenix
    // client auto-reconnects, but persistent failures (invalid token,
    // server-side forbid, macOS sleep/wake) go unnoticed without these
    // hooks — the heartbeat push simply short-circuits on
    // isConnected()==false and the server marks the host dead.
    socket.onError((error) => {
      process.stderr.write(
        `runner: socket error host=${hostId}: ${String(error)}\n`,
      );
    });
    socket.onClose((event) => {
      process.stderr.write(
        `runner: socket closed host=${hostId} code=${event.code} reason=${JSON.stringify(event.reason)}\n`,
      );
    });

    // Operator lifecycle control, relayed by the server onto this topic
    // (ADR-0023). Payloads are forwarded opaquely to the supervisor, which
    // validates them — but the ADR-0015 version check runs for all of them
    // here, before the payload leaves this layer (issue #171).
    bindControlEvents(channel, () => this.#callbacks);

    channel
      .join()
      .receive("ok", () => {
        // On every join, not on socket open: a channel can rejoin alone.
        channel
          .push("register", this.#register)
          .receive("ok", () => {
            process.stderr.write(`runner: registered host=${this.#hostId}\n`);
          })
          .receive("error", (reason: unknown) => {
            process.stderr.write(
              `runner: register rejected: ${JSON.stringify(reason)}\n`,
            );
          });
      })
      .receive("error", (reason: unknown) => {
        process.stderr.write(
          `RunnerLink join error: ${JSON.stringify(reason)}\n`,
        );
      })
      .receive("timeout", () => {
        process.stderr.write("RunnerLink join timeout\n");
      });

    return { socket, channel };
  }

  /** Reports a spawn outcome back to the operators (via the server). */
  sendSpawnResult(result: SpawnResult): void {
    this.#channel.push("spawn_result", result);
  }

  /** Replies to enumerate_sessions with the resume candidates. */
  sendSessions(sessions: RunnerSessions): void {
    const report = fitSessions(sessions);
    if (!report) {
      process.stderr.write("runner: sessions envelope too large\n");
      return;
    }
    this.#channel.push("sessions", report).receive("error", () => {
      process.stderr.write("runner: sessions rejected by server\n");
    });
  }

  /** Reports a session-reset outcome (phase-17 17-5). ADR-0036 F7: ok=true
   *  is the runner's "fresh spawn succeeded" report — the server keeps the
   *  reset in `:awaiting_connect` until the fresh wrapper's channel join
   *  confirms completion. ok=false is loud + closed-vocab. */
  sendResetResult(result: SessionResetResult): void {
    this.#channel.push("session_reset_result", result);
  }

  /** Announces a deliberate child stop before the signal is delivered. */
  sendStopAgent(agentId: string): void {
    this.#channel.push("stop_agent", {
      version: "0",
      agent_id: agentId,
    });
  }

  /** Reports an engine-catalog probe outcome (phase-20, ADR-0039). Server
   *  forwards this to operators on agents:lobby so LaunchDialog can toast
   *  success/failure. The refreshed catalog itself reaches the client via
   *  the `hosts` broadcast triggered by the paired updateRegister call. */
  sendCatalogResult(result: EngineCatalogResult): void {
    this.#channel.push("catalog_result", result);
  }

  /** Publish a refreshed Claude or Grok catalog. A reconnect uses the
   *  latest register even if the socket was down at refresh time. */
  updateRegister(register: RunnerRegister): void {
    this.#register = register;
    if (this.#socket.isConnected() && this.#channel.state === "joined") {
      this.#channel
        .push("register", register)
        .receive("ok", () => {
          process.stderr.write(
            `runner: re-registered host=${this.#hostId}\n`,
          );
        })
        .receive("error", (reason: unknown) => {
          process.stderr.write(
            `runner: re-register rejected: ${JSON.stringify(reason)}\n`,
          );
        });
    }
  }

  /** Stops heartbeating, leaves the channel and closes the socket. */
  close(): void {
    clearInterval(this.#heartbeat);
    this.#channel.leave();
    this.#socket.disconnect();
  }
}
