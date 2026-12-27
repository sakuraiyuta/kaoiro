import type { KaoiroConnection, OperatorQuestion } from "./protocol";

type Send = KaoiroConnection["answerOperatorQuestion"];
type Notice = "sending" | "unknown" | "refused" | "conflict" | "tooLarge";

class Entry {
  row: OperatorQuestion;
  expanded = $state(false);
  comment = $state("");
  option = $state(0);
  notice = $state<Notice | null>(null);
  request?: object;

  constructor(row: OperatorQuestion, prior?: Entry) {
    this.row = row;
    if (prior) {
      this.expanded = prior.expanded;
      this.comment = prior.comment;
      this.option = prior.option;
      if (prior.notice === "conflict") this.notice = "conflict";
    }
  }
}

export class OperatorQuestions {
  entries = $state.raw<Entry[]>([]);
  unavailable = $state(false);
  private ready = false;
  open = $derived(this.entries.filter(e => e.row.state === "open")
    .sort((a, b) => Date.parse(a.row.asked_at) - Date.parse(b.row.asked_at)));
  history = $derived(this.entries.filter(e => e.row.state !== "open").reverse());

  reset() {
    this.entries = [];
    this.ready = this.unavailable = false;
  }

  snapshot(rows: OperatorQuestion[] | null) {
    this.ready = rows !== null;
    this.unavailable = rows === null;
    this.entries = (rows ?? []).map(q =>
      new Entry(q, this.entries.find(e => e.row.id === q.id)));
  }

  change(row: OperatorQuestion, removed: string[]) {
    if (!this.ready) return;
    const prior = this.entries.find(e => e.row.id === row.id);
    const next = new Entry(row, prior);
    if (prior?.request) next.request = prior.request;
    this.entries = [...this.entries.filter(e => e !== prior), next]
      .filter(e => !removed.includes(e.row.id));
  }

  async answer(entry: Entry, send: Send) {
    const { row, option, comment, notice } = entry;
    if (!this.entries.includes(entry) || row.state !== "open" ||
        notice === "sending" || notice === "unknown" || !(option || comment.trim())) return;
    entry.notice = "sending";
    const request = {};
    entry.request = request;
    const { question, reason } = await send(row, option, comment)
      .catch(() => ({ reason: "timeout", question: undefined }));
    // A push, removal or new baseline replaces the entry. Its row wins.
    const current = this.entries.find(e => e.request === request);
    if (!current) return;
    if (reason === "question_final") current.notice = "conflict";
    if (current !== entry) return;
    if (question) {
      this.change(question, []);
    } else if (reason === "questions_unavailable") {
      this.snapshot(null);
    } else {
      entry.notice = reason === "timeout" || reason === "question_change_unconfirmed"
        ? "unknown" : reason === "question_too_large" ? "tooLarge" : "refused";
    }
  }
}
