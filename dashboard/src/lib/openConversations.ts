// The open conversations between agents (issue #536): who takes part, two
// counts and the start time. The server sends no text and no conversation id,
// so a row has no key of its own. Contract: docs/reference/protocol/channels.md.

export interface OpenConversation {
  participants: string[];
  turns: number;
  tokens: number;
  startedAt: string;
}

export interface OpenConversations {
  /** Newest first, as the server ordered them. */
  rows: OpenConversation[];
  /** Rows are missing: the server cut the list or could not read it, or a row
   *  here was unreadable. */
  incomplete: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseRow(raw: unknown): OpenConversation | null {
  if (!isRecord(raw)) return null;
  const { participants, turns, tokens, started_at: startedAt } = raw;
  if (!Array.isArray(participants) || participants.length < 2) return null;
  if (!participants.every((id) => typeof id === "string" && id !== "")) return null;
  if (typeof turns !== "number" || typeof tokens !== "number" || typeof startedAt !== "string") return null;
  return { participants, turns, tokens, startedAt };
}

/** Null when the payload is not a snapshot: the caller keeps what it held. */
export function parseOpenConversations(raw: unknown): OpenConversations | null {
  if (!isRecord(raw) || !Array.isArray(raw.conversations)) return null;
  const rows = raw.conversations.map(parseRow).filter((row) => row !== null);
  const dropped = rows.length < raw.conversations.length;
  return { rows, incomplete: dropped || raw.snapshot_incomplete === true };
}

/** Whom each agent has an open conversation with, newest first; a partner in
 *  two conversations counts once. */
export function partnersByAgent(rows: OpenConversation[]): Map<string, string[]> {
  const partners = new Map<string, Set<string>>();
  for (const { participants } of rows) {
    for (const id of participants) {
      const held = partners.get(id) ?? new Set();
      for (const other of participants) if (other !== id) held.add(other);
      partners.set(id, held);
    }
  }
  return new Map([...partners].map(([id, held]) => [id, [...held]]));
}
