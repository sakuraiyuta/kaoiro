import type { ActionMarker } from "@kaoiro/protocol";

const MARKER_LIMIT = 3;
const AGENT_LIMIT = 1_000;
const ALERT_INTERVAL_MS = 10_000;

/** A pending request the server lists next to the markers, in display order. */
const REQUEST_KINDS = ["permission", "question"] as const;
export type ActionRequestKind = (typeof REQUEST_KINDS)[number];

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function markerRows(value: unknown): ActionMarker[] | null {
  if (!Array.isArray(value) || value.length > MARKER_LIMIT) return null;
  const rows: ActionMarker[] = [];
  for (const row of value) {
    if (!record(row) ||
        typeof row.id !== "string" || !/^[A-Za-z0-9_-]{22}$/.test(row.id) ||
        typeof row.reason !== "string" || typeof row.updated_at !== "string") {
      return null;
    }
    rows.push({ id: row.id, reason: row.reason, updated_at: row.updated_at });
  }
  return rows;
}

/** Keeps the kinds this build knows, once each. A row of any other kind comes
 *  from a newer server and must not cost the operator the rest of the frame. */
function requestKinds(value: unknown): ActionRequestKind[] {
  if (!Array.isArray(value)) return [];
  return REQUEST_KINDS.filter((kind) =>
    value.some((row) => record(row) && row.kind === kind));
}

export function parseActionMarkerSnapshot(value: unknown): {
  markers: Map<string, ActionMarker[]>;
  requests: Map<string, ActionRequestKind[]>;
} | null {
  if (!record(value) || !record(value.agents)) return null;
  const entries = Object.entries(value.agents);
  if (entries.length > AGENT_LIMIT) return null;
  const rows = new Map<string, ActionMarker[]>();
  for (const [id, raw] of entries) {
    const markers = markerRows(raw);
    if (markers === null) return null;
    if (markers.length > 0) rows.set(id, markers);
  }
  const requests = new Map<string, ActionRequestKind[]>();
  // Absent on a server that lists markers only.
  for (const [id, raw] of record(value.requests) ? Object.entries(value.requests) : []) {
    const kinds = requestKinds(raw);
    if (kinds.length > 0) requests.set(id, kinds);
  }
  if (requests.size > AGENT_LIMIT) return null;
  return { markers: rows, requests };
}

export function parseActionMarkerChange(value: unknown): {
  agentId: string;
  markers: ActionMarker[];
  raisedId: string | undefined;
  requests: ActionRequestKind[];
} | null {
  if (!record(value) || typeof value.agent_id !== "string") return null;
  const markers = markerRows(value.markers);
  if (markers === null) return null;
  const raisedId = typeof value.raised_id === "string" &&
      markers.some((row) => row.id === value.raised_id)
    ? value.raised_id : undefined;
  return {
    agentId: value.agent_id, markers, raisedId,
    requests: requestKinds(value.requests),
  };
}

export class ActionMarkerAlerts {
  #seen = new Set<string>();
  #lastAttempt = new Map<string, number>();

  resetConnection(): void {
    this.#seen.clear();
  }

  resetSession(): void {
    this.resetConnection();
    this.#lastAttempt.clear();
  }

  seed(rows: Iterable<ActionMarker[]>): void {
    for (const markers of rows) {
      for (const row of markers) this.#remember(row.id);
    }
  }

  attempt(
    agentId: string,
    raisedId: string,
    displayed: readonly ActionMarker[],
    now: number,
  ): boolean {
    const seen = this.#seen.has(raisedId) ||
      displayed.some((row) => row.id === raisedId);
    this.#remember(raisedId);
    if (seen) return false;

    for (const [id, last] of this.#lastAttempt) {
      if (now - last >= ALERT_INTERVAL_MS) this.#lastAttempt.delete(id);
    }
    if (this.#lastAttempt.has(agentId)) return false;
    this.#lastAttempt.set(agentId, now);
    return true;
  }

  #remember(id: string): void {
    if (!this.#seen.has(id) && this.#seen.size >= AGENT_LIMIT * MARKER_LIMIT) {
      const oldest = this.#seen.values().next().value;
      if (oldest !== undefined) this.#seen.delete(oldest);
    }
    this.#seen.add(id);
  }
}
