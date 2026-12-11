import type { Envelope } from "./types.js";

/** Match the server's 1,000 unresolved delivery metadata slots per recipient. */
const MAX_PENDING_ACK_COMPLETIONS = 1_000;

/** Client-side contiguous-prefix tracker for issue #237.  Server state is
 * authoritative; this object only prevents a later coalesced batch from
 * acknowledging an earlier one that has not reached a real SDK turn yet. */
export class DeliveryAcknowledger {
  #acked = 0;
  readonly #completed = new Set<number>();

  /** Rejoin status may arrive after an envelope callback.  Keep completed
   * numbers until the authoritative baseline is known, then advance only a
   * contiguous prefix. */
  bind(ackedSeq: number): number | null {
    if (!Number.isSafeInteger(ackedSeq) || ackedSeq < this.#acked) return null;
    this.#acked = ackedSeq;
    return this.#advance();
  }

  complete(seq: unknown): number | null {
    if (
      typeof seq !== "number" ||
      !Number.isSafeInteger(seq) ||
      seq <= this.#acked ||
      seq <= 0
    ) return null;
    if (
      seq !== this.#acked + 1 &&
      !this.#completed.has(seq) &&
      this.#completed.size >= MAX_PENDING_ACK_COMPLETIONS
    ) {
      // Match the server's unresolved-slot ceiling; overflowing must not
      // acknowledge past a gap, and retaining more could grow without bound.
      return null;
    }
    this.#completed.add(seq);
    return this.#advance();
  }

  #advance(): number | null {
    let advanced = false;
    while (this.#completed.delete(this.#acked + 1)) {
      this.#acked += 1;
      advanced = true;
    }
    return advanced ? this.#acked : null;
  }
}

/** The coordinator shape shared by both engine adapters.  Keeping this
 * structural avoids making agent-common depend on either adapter. */
export interface DeliveryTurnSource {
  deliverySequencesForTurn(turnToken: string): readonly number[];
  deliveryEnvelopesForTurn?(turnToken: string): readonly Envelope[];
}

interface DeliveryAcknowledgementIdentity {
  incarnation: string;
  generation: string;
}

function sameAcknowledgementIdentity(
  a: DeliveryAcknowledgementIdentity | null,
  b: DeliveryAcknowledgementIdentity | null,
): boolean {
  return a !== null && b !== null && a.incarnation === b.incarnation && a.generation === b.generation;
}

/** Delivery-acknowledgement semantics for issue #237. The runtime builder
 * below applies this object to each production component connection; focused
 * tests can exercise the watermark loop without duplicating it in a fixture. */
export class DeliveryAcknowledgement {
  #ledger = new DeliveryAcknowledger();
  readonly #send: (deliverySeq: number) => void;
  readonly #identity: (() => DeliveryAcknowledgementIdentity | null) | undefined;
  readonly #capturedIdentity = new WeakMap<Envelope, DeliveryAcknowledgementIdentity | null>();
  #activeIdentity: DeliveryAcknowledgementIdentity | null = null;
  #identityObserved = false;
  #pendingAck: number | null = null;
  #replayScheduled = false;

  constructor(
    send: (deliverySeq: number) => void,
    identity?: () => DeliveryAcknowledgementIdentity | null,
  ) {
    this.#send = send;
    this.#identity = identity;
  }

  /** Reconcile the server's authoritative baseline after a join/rejoin. */
  observe(status: { acked_seq: number; skipped_ranges?: [number, number][] } | null): void {
    if (this.#identity !== undefined) {
      const current = this.#snapshotIdentity(this.#identity());
      const unavailableObservation = current === null && this.#identityObserved && this.#activeIdentity !== null;
      if (
        !this.#identityObserved ||
        unavailableObservation ||
        (current !== null && !this.#sameNullableIdentity(current, this.#activeIdentity))
      ) {
        this.#ledger = new DeliveryAcknowledger();
        this.#activeIdentity = current;
        this.#identityObserved = true;
        this.#pendingAck = null;
        this.#replayScheduled = false;
      }
    }
    if (status === null) return;
    this.#sendIfAdvanced(this.#ledger.bind(status.acked_seq));
    for (const [first, last] of status.skipped_ranges ?? []) {
      for (let seq = first; seq <= last; seq++) {
        this.#sendIfAdvanced(this.#ledger.complete(seq));
      }
    }
    this.#reconcilePendingAck(status.acked_seq);
  }

  /** Capture the join identity before a handler can await. The server ACK wire
   * carries only a sequence, so stale captures must be dropped locally. */
  readonly captureEnvelope = (envelope: Envelope): void => {
    if (this.#identity === undefined || this.#capturedIdentity.has(envelope)) return;
    this.#capturedIdentity.set(envelope, this.#snapshotIdentity(this.#identity()));
  };

  /** Intentional non-injection has completed locally and cannot reach SDK. */
  readonly acknowledgeEnvelope = (envelope: Envelope): void => {
    const seq = (envelope as Envelope & { delivery_seq?: unknown }).delivery_seq;
    const disconnected = this.#identityAllows(envelope);
    if (!disconnected.allowed) return;
    const advanced = this.#ledger.complete(seq);
    if (advanced === null) return;
    if (disconnected.disconnected) {
      this.#pendingAck = Math.max(this.#pendingAck ?? 0, advanced);
      return;
    }
    this.#send(advanced);
  };

  /** Whether `envelope` was admitted under the identity the ledger serves
   * now, with the link joined. A retirement matches a bare sequence number, so
   * it must not reach an envelope from another sequence space. False fails
   * closed: a null captured or last-joined identity (continuity cannot be
   * proved), another or replaced identity, an uncaptured envelope, no join
   * status observed yet, and a link that is down. */
  readonly admitsRetirement = (envelope: Envelope): boolean => {
    if (this.#identity === undefined) return true;
    const verdict = this.#identityAllows(envelope);
    return verdict.allowed && !verdict.disconnected && (this.#capturedIdentity.get(envelope) ?? null) !== null;
  };

  /** Actual SDK turn start is the confirmation point for injected batches. */
  readonly acknowledgeTurnStart = (turnToken: string, turns: DeliveryTurnSource): void => {
    if (turns.deliveryEnvelopesForTurn !== undefined) {
      for (const envelope of turns.deliveryEnvelopesForTurn(turnToken)) {
        this.acknowledgeEnvelope(envelope);
      }
      return;
    }
    if (this.#identity !== undefined) return;
    for (const seq of turns.deliverySequencesForTurn(turnToken)) {
      this.#sendIfAdvanced(this.#ledger.complete(seq));
    }
  };

  #identityAllows(envelope: Envelope): { allowed: boolean; disconnected: boolean } {
    if (this.#identity === undefined) return { allowed: true, disconnected: false };
    if (!this.#capturedIdentity.has(envelope)) return { allowed: false, disconnected: false };
    const captured = this.#capturedIdentity.get(envelope) ?? null;
    const live = this.#snapshotIdentity(this.#identity());
    if (!this.#identityObserved) {
      return { allowed: false, disconnected: false };
    }
    if (this.#activeIdentity === null) {
      return {
        allowed: captured === null && live === null,
        disconnected: false,
      };
    }
    if (!sameAcknowledgementIdentity(captured, this.#activeIdentity)) {
      return { allowed: false, disconnected: false };
    }
    if (live === null) return { allowed: true, disconnected: true };
    return {
      allowed: sameAcknowledgementIdentity(live, this.#activeIdentity),
      disconnected: false,
    };
  }

  #snapshotIdentity(identity: DeliveryAcknowledgementIdentity | null): DeliveryAcknowledgementIdentity | null {
    return identity === null ? null : { incarnation: identity.incarnation, generation: identity.generation };
  }

  #sameNullableIdentity(
    a: DeliveryAcknowledgementIdentity | null,
    b: DeliveryAcknowledgementIdentity | null,
  ): boolean {
    return a === null || b === null ? a === b : sameAcknowledgementIdentity(a, b);
  }

  #sendIfAdvanced(ack: number | null): void {
    if (ack !== null) this.#send(ack);
  }

  #reconcilePendingAck(joinAckedSeq: number): void {
    if (!Number.isSafeInteger(joinAckedSeq) || joinAckedSeq < 0 || this.#pendingAck === null) return;
    if (this.#pendingAck <= joinAckedSeq) {
      this.#pendingAck = null;
      this.#replayScheduled = false;
      return;
    }
    if (this.#identity === undefined || this.#replayScheduled) return;
    const replayIdentity = this.#activeIdentity === null ? null : { ...this.#activeIdentity };
    if (replayIdentity === null) return;
    this.#replayScheduled = true;
    // ServerLink invokes this status callback before DeliveryRecovery.join().
    // Replay after the complete synchronous join callback so the real recovery
    // ledger has rebound before acknowledgeInterAgentDelivery confirms a seq.
    queueMicrotask(() => {
      this.#replayScheduled = false;
      if (
        this.#pendingAck === null ||
        this.#pendingAck <= joinAckedSeq ||
        !sameAcknowledgementIdentity(this.#snapshotIdentity(this.#identity?.() ?? null), replayIdentity) ||
        !sameAcknowledgementIdentity(this.#activeIdentity, replayIdentity)
      ) return;
      this.#send(this.#pendingAck);
    });
  }
}

/** The three acknowledgement callbacks used by focused semantic tests. The
 * runtime builder below, not an adapter fixture, owns their production
 * connection to ServerLink, the inbound handler, and the host. */
export interface DeliveryAcknowledgementWiring {
  onInterAgentDeliveryStatus(status: { acked_seq: number } | null): void;
  acknowledgeDelivery(envelope: Envelope): void;
  onTurnStart(turnToken: string): void;
}

/** Builds focused delivery-ack callbacks for tests and internal callers. */
export function createDeliveryAcknowledgementWiring(
  send: (deliverySeq: number) => void,
  turns: DeliveryTurnSource,
): DeliveryAcknowledgementWiring {
  const acknowledgement = new DeliveryAcknowledgement(send);

  return {
    onInterAgentDeliveryStatus: (status) => acknowledgement.observe(status),
    acknowledgeDelivery: acknowledgement.acknowledgeEnvelope,
    onTurnStart: (turnToken) =>
      acknowledgement.acknowledgeTurnStart(turnToken, turns),
  };
}

/** The production composition boundary for delivery acknowledgements.  A
 * CLI gives this builder the options/context for its concrete ServerLink,
 * inbound handler, and host; the builder adds the three acknowledgement
 * connections as one unit.  This deliberately owns the connections rather
 * than returning callbacks for an adapter fixture to wire independently. */
export interface DeliveryAcknowledgementRuntime {
  acknowledgeDelivery(envelope: Envelope): void;
  captureDelivery(envelope: Envelope): void;
  admitsRetirement(envelope: Envelope): boolean;
  withServerLinkOptions<TOptions extends object>(
    options: TOptions,
  ): TOptions & {
    onInterAgentDeliveryStatus(status: { acked_seq: number } | null): void;
  };
  withInboundContext<TContext extends object>(context: TContext): TContext & {
    acknowledgeDelivery(envelope: Envelope): void;
  };
  withHostOptions<TOptions extends object>(
    options: TOptions,
    afterTurnStart?: (turnToken: string, kind?: "wrapper_input" | "sdk_notification") => void,
  ): TOptions & {
    onTurnStart(info: { turnToken: string; kind?: "wrapper_input" | "sdk_notification" }): void;
  };
}

/** Builds the actual three-way runtime connection for issue #237.  The
 * generic option/context wrappers keep agent-common independent of either
 * adapter's ServerLink and Host classes while ensuring their connection is
 * owned by production code in one place. */
export function createDeliveryAcknowledgementRuntime(
  send: (deliverySeq: number) => void,
  turns: DeliveryTurnSource,
  identity?: () => DeliveryAcknowledgementIdentity | null,
): DeliveryAcknowledgementRuntime {
  const acknowledgement = new DeliveryAcknowledgement(send, identity);

  return {
    acknowledgeDelivery: acknowledgement.acknowledgeEnvelope,
    captureDelivery: acknowledgement.captureEnvelope,
    admitsRetirement: acknowledgement.admitsRetirement,
    withServerLinkOptions: (options) => ({
      ...options,
      onInterAgentDeliveryStatus: (status: { acked_seq: number } | null) =>
        acknowledgement.observe(status),
    }),
    withInboundContext: (context) => ({
      ...context,
      acknowledgeDelivery: acknowledgement.acknowledgeEnvelope,
    }),
    withHostOptions: (options, afterTurnStart) => ({
      ...options,
      onTurnStart: ({ turnToken, kind }: { turnToken: string; kind?: "wrapper_input" | "sdk_notification" }) => {
        if (kind !== "sdk_notification") acknowledgement.acknowledgeTurnStart(turnToken, turns);
        afterTurnStart?.(turnToken, kind);
      },
    }),
  };
}
