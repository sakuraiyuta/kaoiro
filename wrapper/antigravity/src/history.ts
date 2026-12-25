import type { SessionNotification } from "@agentclientprotocol/sdk";
import {
  clipText, isFormattedInterAgentMessage, logEntryToPayload, makeLog,
  PEER_RESET_COMPLETED_PREFIX, PEER_RESET_FAILED_PREFIX, SESSION_RESET_NOTICE_PREFIX,
  type Envelope, type LogEntry, type LogPayload, type WrapperConfig,
} from "@kaoiro/agent-common";
import { activityProjection } from "./acp_events.js";

export const WORK_NOTICE_PREFIX = "Work notice:";
const LIMIT = 199;
const COMMAND = /^\/[A-Za-z][\w-]*$/;

export class AntigravityHistoryCollector {
  readonly #config: WrapperConfig;
  readonly #sessionId: string;
  readonly #names = new Map<string, string>();
  #logs: Envelope[] = [];
  #text = "";
  #truncated = false;
  #messageId: string | undefined;
  #user = "";
  #userTruncated = false;
  #userLastWhitespace = false;
  #userLastCommand = false;

  constructor(config: WrapperConfig, sessionId: string) {
    this.#config = config;
    this.#sessionId = sessionId;
  }

  update(notification: SessionNotification): void {
    if (notification.sessionId !== this.#sessionId) return;
    const u = notification.update;
    if (u.sessionUpdate === "user_message_chunk" && u.content.type === "text") {
      this.#flush();
      this.#userChunk(u.content.text);
      return;
    }
    this.#flushUser();
    if (u.sessionUpdate === "agent_message_chunk" && u.content.type === "text") {
      const id = (u as { messageId?: string }).messageId;
      if (this.#text && id !== this.#messageId) this.#flush();
      this.#messageId = id;
      const clipped = clipText(this.#text + u.content.text);
      this.#text = clipped.text;
      this.#truncated ||= clipped.truncated;
      return;
    }
    this.#flush();
    if (u.sessionUpdate === "tool_call") {
      const projection = activityProjection(notification);
      if (projection.log) this.#addEntry(projection.log);
      if (u.status === "completed" || u.status === "failed") {
        const terminal = { ...notification, update: { ...u, sessionUpdate: "tool_call_update" } } as SessionNotification;
        const result = activityProjection(terminal).log;
        if (result) this.#addEntry(result);
        this.#names.delete(u.toolCallId);
      }
      if (this.#names.size > LIMIT) this.#names.delete(this.#names.keys().next().value!);
    }
  }

  finish(): Envelope[] {
    this.#flush();
    this.#flushUser();
    while (this.#logs[0]?.payload.kind === "tool_result") this.#logs.shift();
    if (this.#logs.length === 0) return [];
    const markerTime = new Date(Date.parse(this.#logs[0]!.ts) - 1).toISOString();
    const marker = makeLog(this.#config, "idle", markerTime, {
      kind: "system", text: "Restored history; original times are unavailable.",
    });
    marker.session_id = this.#sessionId;
    return [marker, ...this.#logs];
  }

  #userChunk(text: string): void {
    const command = COMMAND.test(text);
    // A command-only instruction followed by a whitespace-prefixed one can merge.
    const joins = (this.#userLastWhitespace && command) ||
      (this.#userLastCommand && /^\s/.test(text));
    if (!joins) this.#flushUser();
    const clipped = clipText(this.#user + text);
    this.#user = clipped.text;
    this.#userTruncated ||= clipped.truncated;
    this.#userLastWhitespace = /\s$/.test(text);
    this.#userLastCommand = command;
  }

  #flushUser(): void {
    const text = this.#user;
    const truncated = this.#userTruncated;
    this.#user = "";
    this.#userTruncated = false;
    this.#userLastWhitespace = false;
    this.#userLastCommand = false;
    if (!text.trim() || isFormattedInterAgentMessage(text) ||
        [WORK_NOTICE_PREFIX, PEER_RESET_COMPLETED_PREFIX, PEER_RESET_FAILED_PREFIX, SESSION_RESET_NOTICE_PREFIX]
          .some(prefix => text.startsWith(prefix))) return;
    this.#add({ kind: "user", text, ...(truncated ? { truncated: true } : {}) });
  }

  #flush(): void {
    if (this.#text.trim()) {
      this.#add({ kind: "assistant", text: this.#text, ...(this.#truncated ? { truncated: true } : {}) });
    }
    this.#text = "";
    this.#truncated = false;
    this.#messageId = undefined;
  }

  #addEntry(entry: LogEntry): void {
    this.#add(logEntryToPayload(entry, this.#names));
  }

  #add(payload: LogPayload): void {
    const log = makeLog(this.#config, "idle", new Date().toISOString(), payload);
    log.session_id = this.#sessionId;
    this.#logs.push(log);
    if (this.#logs.length > LIMIT) this.#logs.shift();
  }
}
