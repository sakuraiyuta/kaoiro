import type { KaoiroConnection, OperatorQuestion } from "./protocol";

type Send = KaoiroConnection["answerOperatorQuestion"];
type SendAsk = KaoiroConnection["askBackOperatorQuestion"];
type Notice = "sending" | "unknown" | "refused" | "conflict" | "tooLarge" |
  "unavailable";
type Request = { revision: number };
type AskNotice = "sending" | "unknown" | "askRefused" | "askConflict" |
  "askedAlready" | "askLimit" | "askUnsupported" | "askTooLarge" |
  "askUnavailable";
type Draft = {
  expanded: boolean; comment: string; option: number;
  // Option numbers in the order they were ticked.
  order: number[];
  askText: string; askOpen: boolean;
  // The send whose text the question-back field still holds, unedited.
  askSent: Request | undefined;
  // The revision that a send was refused for as stale.
  staleAt: number | undefined;
  rewritten: boolean;
  // The revision the draft was written on.
  revision: number;
};

export const ASK_BACK_LIMIT = 3;

const ASK_REFUSALS: Record<string, AskNotice> = {
  question_final: "askConflict",
  already_asked_back: "askedAlready",
  ask_back_limit: "askLimit",
  ask_back_unsupported: "askUnsupported",
  question_too_large: "askTooLarge",
  questions_unavailable: "askUnavailable",
  timeout: "unknown",
  question_change_unconfirmed: "unknown",
};

/** Asked back: open, and the last question back has no reply yet. */
export function askedBack(row: OperatorQuestion): boolean {
  const last = row.exchanges?.at(-1);
  return row.state === "open" && !!last && last.reply == null;
}

/** An order is all options or none; with none, a comment answers. */
export function answerable(
  row: OperatorQuestion, option: number, order: number[], comment: string,
): boolean {
  if (!row.content.order) return !!(option || comment.trim());
  return order.length
    ? order.length === row.content.options?.length : !!comment.trim();
}

const busy = (notice: Notice | AskNotice | null) =>
  notice === "sending" || notice === "unknown";

const byAskedAt = (a: { row: OperatorQuestion }, b: { row: OperatorQuestion }) =>
  Date.parse(a.row.asked_at) - Date.parse(b.row.asked_at);

// Only a newly accepted input leaves a row where it is.
const accepts = (before: OperatorQuestion, after: OperatorQuestion) =>
  after.delivery === "accepted" || !!after.exchanges?.some((x, i) =>
    x.delivery === "accepted" && before.exchanges?.[i]?.delivery !== "accepted");

// A reply may be older than a change that arrived before it.
const supersedes = (reply: OperatorQuestion, current: OperatorQuestion) =>
  current.state === "open" && (reply.state !== "open" ||
    (reply.revision === current.revision &&
      (reply.exchanges?.length ?? 0) > (current.exchanges?.length ?? 0)));

class Entry {
  row: OperatorQuestion;
  expanded = $state(false);
  comment = $state("");
  option = $state(0);
  order = $state.raw<number[]>([]);
  askText = $state("");
  askOpen = $state(false);
  askSent: Request | undefined;
  staleAt = $state<number | undefined>();
  rewritten = $state(false);
  notice = $state<Notice | null>(null);
  askNotice = $state<AskNotice | null>(null);

  constructor(row: OperatorQuestion, prior?: Entry | Draft) {
    this.row = row;
    if (!prior) return;
    const draft = prior instanceof Entry ? prior.draft() : prior;
    this.expanded = draft.expanded;
    this.comment = draft.comment;
    this.askText = draft.askText;
    this.askOpen = draft.askOpen;
    this.askSent = draft.askSent;
    this.staleAt = draft.staleAt;
    // A draft belongs to a revision. On another one the text stays, the
    // option and the order do not, and the operator confirms again.
    const rewritten = row.revision !== draft.revision;
    this.option = rewritten ? 0 : draft.option;
    this.order = rewritten ? [] : draft.order;
    this.rewritten = draft.rewritten || (rewritten &&
      (draft.option > 0 || draft.order.length > 0 || !!draft.comment.trim() ||
        !!draft.askText.trim()));
    if (prior instanceof Entry) {
      if (prior.notice === "conflict") this.notice = "conflict";
      if (prior.askNotice === "askConflict") this.askNotice = "askConflict";
    }
  }

  // Nothing may be sent for a replaced revision; only a row of another one
  // ends this, never a reply or an update of the same revision.
  get held(): boolean {
    return this.staleAt === this.row.revision;
  }

  draft(): Draft {
    const { expanded, comment, option, order, askText, askOpen, askSent,
      staleAt, rewritten, row } = this;
    return { expanded, comment, option, order, askText, askOpen, askSent,
      staleAt, rewritten, revision: row.revision };
  }
}

export class OperatorQuestions {
  entries = $state.raw<Entry[]>([]);
  unavailable = $state(false);
  // Whether the server of this join accepts a question back.
  canAskBack = $state(false);
  private ready = false;
  private drafts = new Map<string, Draft>();
  // A request is about the revision it was sent for.
  private pending = new Map<string, Request>();
  private asking = new Map<string, Request>();
  open = $derived(this.entries.filter(e => e.row.state === "open" && !askedBack(e.row))
    .sort(byAskedAt));
  waiting = $derived(this.entries.filter(e => askedBack(e.row)).sort(byAskedAt));
  history = $derived(this.entries.filter(e => e.row.state !== "open").reverse());

  // A channel loss and the next join can both suspend the same view.
  // Never retain a question body or a request across joins.
  suspend() {
    this.pending.clear();
    this.asking.clear();
    this.canAskBack = false;
    this.hide();
    // The list after a reconnect is authoritative, also on an older revision.
    for (const draft of this.drafts.values()) draft.staleAt = undefined;
  }

  private hide() {
    for (const entry of this.entries) this.drafts.set(entry.row.id, entry.draft());
    this.entries = [];
    this.ready = this.unavailable = false;
  }

  reset() {
    this.suspend();
    this.drafts.clear();
  }

  snapshot(rows: OperatorQuestion[] | null) {
    if (!rows) {
      this.hide();
      this.unavailable = true;
      return;
    }
    this.ready = true;
    this.unavailable = false;
    this.entries = rows.map(q => {
      const prior = this.entries.find(e => e.row.id === q.id);
      const next = new Entry(q, prior ?? this.drafts.get(q.id));
      // The owner can restart or recover while the same join awaits a reply.
      this.restore(next);
      return next;
    });
    for (const requests of [this.pending, this.asking])
      for (const id of requests.keys())
        if (!this.entries.some(e => e.row.id === id)) requests.delete(id);
    this.drafts.clear();
  }

  change(row: OperatorQuestion, removed: string[]) {
    if (!this.ready) return;
    const prior = this.entries.find(e => e.row.id === row.id);
    const next = new Entry(row, prior);
    for (const id of removed) {
      this.pending.delete(id);
      this.asking.delete(id);
    }
    this.restore(next);
    const rows = prior && accepts(prior.row, row)
      ? this.entries.map(e => e === prior ? next : e)
      : [...this.entries.filter(e => e !== prior), next];
    this.entries = rows.filter(e => !removed.includes(e.row.id));
  }

  // A request still on its way keeps its button off, but not on another
  // revision, which it cannot change any more.
  private restore(entry: Entry) {
    const { id, state, revision } = entry.row;
    if (state !== "open") return;
    if (this.pending.get(id)?.revision === revision) entry.notice = "sending";
    if (this.asking.get(id)?.revision === revision) entry.askNotice = "sending";
  }

  canAsk(row: OperatorQuestion): boolean {
    return this.canAskBack && row.state === "open" && !askedBack(row) &&
      (row.exchanges?.length ?? 0) < ASK_BACK_LIMIT;
  }

  async answer(entry: Entry, send: Send) {
    const { row, option, order, comment, notice } = entry;
    if (!this.entries.includes(entry) || row.state !== "open" ||
        entry.held || busy(notice) ||
        !answerable(row, option, order, comment)) return;
    entry.notice = "sending";
    entry.rewritten = false;
    const request = { revision: row.revision };
    this.pending.set(row.id, request);
    const { question, reason } = await send(row, option, comment, order)
      .catch(() => ({ reason: "timeout", question: undefined }));
    if (this.pending.get(row.id) !== request) return;
    this.pending.delete(row.id);
    // A final push wins. Only an open row still awaiting this request can
    // take the result after an owner snapshot.
    const current = this.entries.find(e => e.row.id === row.id);
    // While the list is away, the draft waits in `drafts`.
    const kept = current ?? this.drafts.get(row.id);
    if (kept && reason === "stale_revision") kept.staleAt = row.revision;
    // A result about a revision the row has left marks nothing on it.
    if (!current || current.row.revision !== row.revision) return;
    const sending = current.notice === "sending";
    if (reason === "question_final") current.notice = "conflict";
    if (!sending) return;
    if (question) {
      this.change(question, []);
    } else if (reason === "questions_unavailable") {
      current.notice = "unavailable";
    } else {
      current.notice = reason === "timeout" || reason === "question_change_unconfirmed"
        ? "unknown" : reason === "question_too_large" ? "tooLarge"
        : reason === "stale_revision" ? null : "refused";
    }
  }

  async askBack(entry: Entry, send: SendAsk) {
    const { row, askText: text } = entry;
    if (!this.entries.includes(entry) || !this.canAsk(row) || !text.trim() ||
        entry.held || busy(entry.askNotice) || busy(entry.notice)) return;
    entry.askNotice = "sending";
    entry.rewritten = false;
    const request = { revision: row.revision };
    this.asking.set(row.id, request);
    entry.askSent = request;
    const { question, reason } = await send(row, text)
      .catch(() => ({ reason: "timeout", question: undefined }));
    if (this.asking.get(row.id) !== request) return;
    this.asking.delete(row.id);
    const current = this.entries.find(e => e.row.id === row.id);
    const kept = current ?? this.drafts.get(row.id);
    if (!kept) return;
    if (reason === "stale_revision") kept.staleAt = row.revision;
    // As for an answer. A success still clears the draft that it sent.
    if (current && current.row.revision === row.revision) {
      current.askNotice = !reason || reason === "stale_revision"
        ? null : ASK_REFUSALS[reason] ?? "askRefused";
      // A change that arrived first wins over this reply.
      if (question && supersedes(question, current.row)) this.change(question, []);
    }
    // Not by text: an equal one may be another operator's or typed again.
    const latest = this.entries.find(e => e.row.id === row.id) ?? kept;
    if (!reason && latest.askSent === request) {
      latest.askText = "";
      latest.askOpen = false;
    }
  }
}
