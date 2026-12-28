import type { ServerLink } from "@kaoiro/wrapper-core";
import { operatorInput } from "./operator_questions.js";

/** The ID is the question ID, with "#<revision>" for a counter-question. */
export interface OperatorAnswer { id: string; text: string }

/** Notices carry no body. Only a free input slot may claim one. */
export class OperatorAnswers {
  #marked = false;
  #running = false;
  #closed = false;
  #retry: NodeJS.Timeout | undefined;
  #release: (() => void) | undefined;
  readonly #unconfirmed = new Set<string>();

  constructor(
    private readonly link: Pick<ServerLink,
      "requestOperatorQuestion" | "operatorQuestionsAvailable">,
    private readonly wake: () => void,
    private readonly blocked: () => boolean,
  ) {}

  notice(): void {
    if (this.#closed) return;
    this.#marked = true;
    this.wake();
  }

  rejoined(): void {
    if (this.#closed) return;
    for (const id of this.#unconfirmed) this.accepted(id);
    if (this.#retry) {
      clearTimeout(this.#retry);
      this.#retry = undefined;
      this.notice();
    }
  }

  accepted(id: string): void {
    if (this.#closed) return;
    this.#unconfirmed.add(id);
    const [question_id, revision] = id.split("#");
    void this.link.requestOperatorQuestion("accepted", {
      question_id, ...(revision === undefined ? {} : { revision: Number(revision) }),
    })
      .then(reply => {
        if (reply.ok) this.#unconfirmed.delete(id);
      }, () => { /* Retry by ID on rejoin. */ });
  }

  #later(): void {
    this.#retry ??= setTimeout(() => {
      this.#retry = undefined;
      this.notice();
    }, 30_000);
  }

  wanted(occupied = false): boolean {
    if (this.#closed || this.#running || !this.#marked) return false;
    if (!occupied && !this.blocked() && this.link.operatorQuestionsAvailable()) return true;
    this.#later();
    return false;
  }

  async claim(late: (a: OperatorAnswer) => void): Promise<OperatorAnswer | null> {
    // Consume the old mark before sending. A newer notice survives a null.
    this.#marked = false;
    this.#running = true;
    clearTimeout(this.#retry);
    this.#retry = undefined;
    let body: OperatorAnswer | null = null;
    const take = () => { const a = body; body = null; return a; };
    const wait = new Promise<void>(resolve => { this.#release = resolve; });
    const timer = setTimeout(this.#release!, 10_000);
    const finish = () => {
      this.#running = false;
      if (this.#closed) return;
      if (this.#release) this.#release();
      else {
        const answer = take();
        if (answer) late(answer);
        if (this.#marked) this.wake();
      }
    };
    void this.link.requestOperatorQuestion("claim").then(reply => {
      if (this.#closed) return;
      const row = reply.ok ? reply.value.question : undefined;
      if (row === null) return;
      const input = operatorInput(row);
      if (input === null) this.#later();
      else {
        body = input;
        this.#marked = true;
      }
    }, () => { if (!this.#closed) this.#later(); }).then(finish);
    await wait;
    clearTimeout(timer);
    this.#release = undefined;
    return this.#closed ? null : take();
  }

  close(): void {
    this.#closed = true;
    clearTimeout(this.#retry);
    this.#release?.();
  }
}
