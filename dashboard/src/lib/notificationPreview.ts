import { redactCredentials } from "./credential_redaction";
import { logOf, pendingPermissionFrom, pendingQuestionFrom } from "./protocol";
import type { Envelope } from "./protocol";

/** Refuse clipped sources before masking: a cut can change a match. */
export function notificationPreview(text: unknown, truncated = false) {
  if (typeof text !== "string" || truncated ||
      new TextEncoder().encode(text).length >= 16381) return undefined;
  const safe = redactCredentials(text);
  if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
    .test(safe) || typeof Intl.Segmenter !== "function") return undefined;
  const lines = safe.split(/\r\n|[\r\n\u2028\u2029]/);
  const first = lines.findIndex(line => line.trim() !== "");
  if (first < 0) return undefined;
  const line = lines[first]!;
  const more = lines.slice(first + 1).some(line => line.trim() !== "");
  const limit = more || line.length > 120 ? 119 : 120;
  let body = "";
  for (const { segment } of new Intl.Segmenter().segment(line)) {
    if (body.length + segment.length > limit) break;
    body += segment;
  }
  return body ? body + (more || body !== line ? "…" : "") : undefined;
}

const busy = new Set(["sending", "thinking", "tool_running"]);
const waits = new Set([
  "waiting_input", "waiting_permission", "waiting_question",
]);
export interface PreviewHandoff {
  text: string | undefined;
  current: (latest: Envelope | undefined) => boolean;
}
const requestOf = (e: Envelope) =>
  e.type === "permission_request" || e.type === "question_request" ? e.payload :
    e.state === "waiting_permission" ? pendingPermissionFrom(e) :
      e.state === "waiting_question" ? pendingQuestionFrom(e) : undefined;
type Activity = {
  open: boolean;
  text?: string | undefined;
  wait?: { state: string; id: string | undefined; handoff: PreviewHandoff };
};

/** Ephemeral live activity only; never reconstruct it from stored history. */
export class NotificationPreviews {
  private agents = new Map<string, Activity>();
  invalidate(id?: string): void {
    if (id === undefined) this.agents.clear();
    else this.agents.delete(id);
  }
  clearSpeech(): void {
    for (const a of this.agents.values()) {
      a.text = undefined;
      if (a.wait) a.wait.handoff.text = undefined;
    }
  }
  observe(e: Envelope, replay = false, operator = true) {
    if (e.type === "session_boundary") this.invalidate(e.agent_id);
    if (replay && !waits.has(e.state)) return;
    const a = this.agents.get(e.agent_id) ?? { open: false };
    if (e.type === "log") {
      const log = logOf(e);
      if (!replay && a.open && operator && log?.kind === "assistant") {
        a.text = notificationPreview(log.text, log.truncated);
      }
      return;
    }
    if (!["state_change", "state", "permission_request", "question_request"]
      .includes(e.type)) return;
    this.agents.set(e.agent_id, a);
    if (busy.has(e.state) && e.type === "state_change") {
      if (!a.open) { a.open = true; a.text = undefined; delete a.wait; }
    } else if (waits.has(e.state)) {
      const request = requestOf(e);
      const id = typeof request?.request_id === "string"
        ? request.request_id : undefined;
      if (!a.wait || a.wait.state !== e.state || a.wait.id !== id) {
        const text = e.state === "waiting_input" ? a.text : id === undefined
          ? undefined : notificationPreview(e.state === "waiting_permission"
            ? (request as { tool_name?: unknown }).tool_name
            : (request as { questions?: { question?: unknown }[] })
              .questions?.[0]?.question,
          e.state === "waiting_question" &&
            request != null && "truncated" in request &&
            request.truncated === true);
        const handoff: PreviewHandoff = {
          text: operator ? text : undefined,
          current: latest =>
            this.agents.get(e.agent_id)?.wait?.handoff === handoff &&
            latest?.state === e.state &&
            (id === undefined || requestOf(latest)?.request_id === id),
        };
        a.wait = { state: e.state, id, handoff };
      }
      a.open = false;
      a.text = undefined;
      return a.wait.handoff;
    } else if (["done", "error"].includes(e.state)) {
      delete a.wait;
    } else {
      this.invalidate(e.agent_id);
    }
  }
}
