import type { KaoiroConnection, OperatorQuestion } from "./protocol";

type Send = KaoiroConnection["answerOperatorQuestion"];
type Notice = "sending" | "unknown" | "refused" | "conflict" | "tooLarge" | "unavailable";
type Draft = Pick<Entry, "expanded" | "comment" | "option">;

class Entry {
  row: OperatorQuestion;
  expanded = $state(false);
  comment = $state("");
  option = $state(0);
  notice = $state<Notice | null>(null);

  constructor(row: OperatorQuestion, prior?: Draft) {
    this.row = row;
    if (prior) {
      this.expanded = prior.expanded;
      this.comment = prior.comment;
      this.option = prior.option;
      if (prior instanceof Entry && prior.notice === "conflict") this.notice = "conflict";
    }
  }
}

export class OperatorQuestions {
  entries = $state.raw<Entry[]>([]);
  unavailable = $state(false);
  private ready = false;
  private drafts = new Map<string, Draft>();
  private pending = new Map<string, object>();
  open = $derived(this.entries.filter(e => e.row.state === "open")
    .sort((a, b) => Date.parse(a.row.asked_at) - Date.parse(b.row.asked_at)));
  history = $derived(this.entries.filter(e => e.row.state !== "open").reverse());

  // A channel loss and the next join can both suspend the same view.
  // Never retain a question body or a request across joins.
  suspend() {
    this.pending.clear();
    this.hide();
  }

  private hide() {
    for (const { row, expanded, comment, option } of this.entries)
      this.drafts.set(row.id, { expanded, comment, option });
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
      if (this.pending.has(q.id) && q.state === "open") next.notice = "sending";
      return next;
    });
    for (const id of this.pending.keys())
      if (!this.entries.some(e => e.row.id === id)) this.pending.delete(id);
    this.drafts.clear();
  }

  change(row: OperatorQuestion, removed: string[]) {
    if (!this.ready) return;
    const prior = this.entries.find(e => e.row.id === row.id);
    const next = new Entry(row, prior);
    for (const id of removed) this.pending.delete(id);
    const rows = prior && row.delivery === "accepted"
      ? this.entries.map(e => e === prior ? next : e)
      : [...this.entries.filter(e => e !== prior), next];
    this.entries = rows.filter(e => !removed.includes(e.row.id));
  }

  async answer(entry: Entry, send: Send) {
    const { row, option, comment, notice } = entry;
    if (!this.entries.includes(entry) || row.state !== "open" ||
        notice === "sending" || notice === "unknown" || !(option || comment.trim())) return;
    entry.notice = "sending";
    const request = {};
    this.pending.set(row.id, request);
    const { question, reason } = await send(row, option, comment)
      .catch(() => ({ reason: "timeout", question: undefined }));
    if (this.pending.get(row.id) !== request) return;
    this.pending.delete(row.id);
    // A final push wins. Only an open row still awaiting this request can
    // take the result after an owner snapshot.
    const current = this.entries.find(e => e.row.id === row.id);
    if (!current) return;
    const sending = current.notice === "sending";
    if (reason === "question_final") current.notice = "conflict";
    if (!sending) return;
    if (question) {
      this.change(question, []);
    } else if (reason === "questions_unavailable") {
      current.notice = "unavailable";
    } else {
      current.notice = reason === "timeout" || reason === "question_change_unconfirmed"
        ? "unknown" : reason === "question_too_large" ? "tooLarge" : "refused";
    }
  }
}
