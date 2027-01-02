// Per-peer batching and dispatch ownership for Codex inbound inter-agent
// turns. The CLI provides the host/transport edge, while this production
// object owns every queue transition so lifecycle tests cannot reimplement
// it separately (issue #216).

import { randomUUID } from "node:crypto";

import {
  canAddToCoalescedBatch,
  coalescedMessageCap,
  formatInboundMessage,
  formatInboundMessages,
  formatInboundTurnText,
  ordinaryPeerInput,
} from "@kaoiro/agent-common";
import type {
  Envelope,
  InboundReplyMode,
  InterAgentMessagePayload,
} from "@kaoiro/agent-common";

export interface CodexInterAgentBatchItem {
  envelope: Envelope;
  mode: InboundReplyMode;
}

/** One batch accepted by the coordinator and assigned to a Codex turn. */
export interface DispatchedCodexInterAgentBatch {
  /** Immutable ownership capability for this exact queued SDK turn. */
  turnToken: string;
  peer: string;
  items: readonly CodexInterAgentBatchItem[];
  conversationIds: readonly string[];
  text: string;
  fallbackId?: string;
}

interface PendingBatch {
  items: CodexInterAgentBatchItem[];
  bytes: number;
}

interface SteerReservation {
  id: string;
  envelope: Envelope;
  mode: InboundReplyMode;
  peer: string;
  arrival: number;
  slot: boolean;
  status: "steering" | "fallback";
}

const MAX_STEER_RECOVERY_RECORDS = 256;

export type CodexHeldNotClaimableReason = "already_handed_to_engine" | "held_by_other_handoff";

/** Held input taken for the running turn (issue #971). `sourceToken` is the
 * dispatched batch an item came from; null for a pending item. */
export interface CodexHeldInputClaim {
  items: readonly (CodexInterAgentBatchItem & { sourceToken: string | null })[];
  oversized: readonly Envelope[];
  notClaimable: Partial<Record<CodexHeldNotClaimableReason, number>>;
  terminalDropped: number;
  commit: () => void;
  rollback: () => void;
}

export interface CodexInterAgentTurnCoordinatorOptions {
  /** Runs synchronously once a free peer receives its oldest queued batch. */
  onDispatch: (batch: DispatchedCodexInterAgentBatch) => unknown;
  reclassifyQueued?: (item: CodexInterAgentBatchItem) => InboundReplyMode;
  onTerminalQueued?: (item: CodexInterAgentBatchItem) => void;
  canDispatchPeer?: (peer: string) => boolean;
  /** Injectable only for deterministic tests. Production uses UUIDs. */
  createTurnToken?: () => string;
  createPlaceholder?: (id: string, arrival: number) => boolean;
  removePlaceholder?: (id: string) => void;
  retireDiscarded?: (envelopes: readonly Envelope[]) => void;
  onFallbackDispatchFailure?: (batch: DispatchedCodexInterAgentBatch) => void;
}

/**
 * Owns same-peer batching and busy-turn dispatch. A peer may have exactly one
 * host turn in flight; arrivals while that turn runs append to its FIFO queue.
 * Host completion must call settle() before dispatchNextForPeer(), so a later
 * batch reusing a conversation ID cannot overwrite the prior pending record.
 */
export class CodexInterAgentTurnCoordinator {
  readonly #receiveOrder = new WeakMap<Envelope, number>();
  #nextReceiveOrder = 0;
  readonly #inputStarted = new Set<string>();
  readonly #recoveryLeases = new Set<readonly Envelope[]>();
  readonly #steeredRecovery = new Map<string, Envelope>();
  #steerRecoveryEvictions = 0;
  readonly #pendingBatches = new Map<string, PendingBatch[]>();
  readonly #steerReservations = new Map<string, SteerReservation>();
  readonly #frozenSteers = new Map<string, Envelope>();
  readonly #pendingFallbacks = new Map<string, SteerReservation[]>();
  readonly #batchByTurnToken = new Map<string, DispatchedCodexInterAgentBatch>();
  readonly #activeTokenByPeer = new Map<string, string>();
  readonly #onDispatch: (batch: DispatchedCodexInterAgentBatch) => unknown;
  readonly #reclassifyQueued: ((item: CodexInterAgentBatchItem) => InboundReplyMode) | undefined;
  readonly #onTerminalQueued: ((item: CodexInterAgentBatchItem) => void) | undefined;
  readonly #canDispatchPeer: ((peer: string) => boolean) | undefined;
  readonly #createTurnToken: () => string;
  readonly #createPlaceholder: ((id: string, arrival: number) => boolean) | undefined;
  readonly #removePlaceholder: ((id: string) => void) | undefined;
  readonly #onFallbackDispatchFailure: ((batch: DispatchedCodexInterAgentBatch) => void) | undefined;
  readonly #retired = new WeakSet<Envelope>();
  #closed = false;
  #retireDiscarded: ((envelopes: readonly Envelope[]) => void) | undefined;

  constructor(options: CodexInterAgentTurnCoordinatorOptions) {
    this.#onDispatch = options.onDispatch;
    this.#reclassifyQueued = options.reclassifyQueued;
    this.#onTerminalQueued = options.onTerminalQueued;
    this.#canDispatchPeer = options.canDispatchPeer;
    this.#createTurnToken = options.createTurnToken ?? randomUUID;
    this.#createPlaceholder = options.createPlaceholder;
    this.#removePlaceholder = options.removePlaceholder;
    this.#retireDiscarded = options.retireDiscarded;
    this.#onFallbackDispatchFailure = options.onFallbackDispatchFailure;
  }

  get pendingSteerReservationCount(): number { return this.#steerReservations.size; }
  get pendingFrozenSteerCount(): number { return this.#frozenSteers.size; }

  reserveSteer(id: string, envelope: Envelope, mode: InboundReplyMode, arrival: number): boolean {
    if (this.#closed || this.#steerReservations.has(id)) return false;
    this.#steerReservations.set(id, { id, envelope, mode, peer: envelope.agent_id, arrival, slot: false, status: "steering" });
    return true;
  }

  attachSteerPlaceholder(id: string): boolean {
    const reservation = this.#steerReservations.get(id);
    if (reservation === undefined || reservation.status !== "steering" || reservation.slot || this.#closed ||
        this.#createPlaceholder?.(id, reservation.arrival) !== true) return false;
    reservation.slot = true;
    return true;
  }

  discardSteerReservation(id: string): void {
    this.#frozenSteers.delete(id);
    this.#releaseSteerReservation(id);
  }

  #releaseSteerReservation(id: string): void {
    const reservation = this.#steerReservations.get(id);
    if (reservation === undefined) return;
    this.#steerReservations.delete(id);
    this.#removePendingFallback(reservation);
    if (reservation.slot) this.#removePlaceholder?.(id);
  }

  settleSteerReservation(id: string, fallback: boolean): void {
    const reservation = this.#steerReservations.get(id);
    if (reservation === undefined) {
      const frozen = this.#frozenSteers.get(id);
      this.#frozenSteers.delete(id);
      if (frozen !== undefined && fallback) this.retireEnvelopes([frozen]);
      return;
    }
    if (reservation.status !== "steering") return;
    if (!fallback) { this.discardSteerReservation(id); return; }
    if (!reservation.slot && !this.attachSteerPlaceholder(id)) {
      this.discardSteerReservation(id);
      this.retireEnvelopes([reservation.envelope]);
      return;
    }
    const item = { envelope: reservation.envelope, mode: reservation.mode };
    if ((this.#reclassifyQueued?.(item) ?? item.mode) === "terminal") {
      this.#onTerminalQueued?.(item);
      this.discardSteerReservation(id);
      return;
    }
    if (this.#closed) {
      this.discardSteerReservation(id);
      this.retireEnvelopes([reservation.envelope]);
      return;
    }
    reservation.status = "fallback";
    const queue = this.#pendingFallbacks.get(reservation.peer) ?? [];
    queue.push(reservation);
    queue.sort((a, b) => a.arrival - b.arrival);
    this.#pendingFallbacks.set(reservation.peer, queue);
    this.#dispatchNext(reservation.peer);
  }

  retireEnvelopes(envelopes: readonly Envelope[]): void {
    const fresh = envelopes.filter(envelope => {
      if (this.#retired.has(envelope)) return false;
      this.#retired.add(envelope);
      return true;
    });
    if (fresh.length > 0) this.#retireDiscarded?.(fresh);
  }

  #removePendingFallback(reservation: SteerReservation): void {
    const queue = this.#pendingFallbacks.get(reservation.peer);
    if (queue === undefined) return;
    const index = queue.indexOf(reservation);
    if (index !== -1) queue.splice(index, 1);
    if (queue.length === 0) this.#pendingFallbacks.delete(reservation.peer);
  }

  /** Stops future dispatch after a watchdog fail-stop while retaining the
   * exact SDK-active generation. Unstarted generations are deliberately
   * discarded; the active generation remains unresolved for supervisor
   * recovery and must not be acknowledged by a late callback. */
  freezeForWatchdogFailStop(activeTurnToken?: string, retire?: (envelopes: readonly Envelope[]) => void): {
    droppedDispatched: number;
    droppedPending: number;
  } {
    if (this.#closed) return { droppedDispatched: 0, droppedPending: 0 };
    this.#closed = true;
    if (retire !== undefined) this.#retireDiscarded = retire;
    let droppedDispatched = 0;
    let droppedPending = 0;
    for (const [turnToken, batch] of this.#batchByTurnToken) {
      if (activeTurnToken !== undefined && turnToken === activeTurnToken) continue;
      this.#batchByTurnToken.delete(turnToken);
      if (this.#activeTokenByPeer.get(batch.peer) === turnToken) {
        this.#activeTokenByPeer.delete(batch.peer);
      }
      this.retireEnvelopes(batch.items.map((item) => item.envelope));
      droppedDispatched += 1;
    }
    for (const reservation of [...this.#steerReservations.values()]) {
      if (reservation.status === "steering") this.#frozenSteers.set(reservation.id, reservation.envelope);
      this.#releaseSteerReservation(reservation.id);
      if (reservation.status === "fallback") this.retireEnvelopes([reservation.envelope]);
      droppedPending += 1;
    }
    for (const batches of this.#pendingBatches.values()) {
      this.retireEnvelopes(batches.flatMap((batch) => batch.items.map((item) => item.envelope)));
      droppedPending += batches.length;
    }
    this.#pendingBatches.clear();
    return { droppedDispatched, droppedPending };
  }

  /** Queue an accepted inbound and dispatch immediately if its peer is free. */
  unreadCount(activeToken: string | null): number {
    return [...this.#batchByTurnToken.values()].filter(batch => batch.turnToken !== activeToken && batch.fallbackId === undefined).reduce((n, batch) => n + batch.items.length, 0)
      + [...this.#pendingBatches.values()].flat().reduce((n, batch) => n + batch.items.length, 0)
      + [...this.#recoveryLeases].reduce((n, items) => n + items.length, 0);
  }

  claimRecovery(cid: string, peer: string, activeToken: string | null, fit: (envelopes: readonly Envelope[]) => boolean, expectedTurn?: number): { envelopes: readonly Envelope[]; sourceTokens?: ReadonlyMap<Envelope, string>; oversizedPending?: boolean; foldedEarlier?: true; recoverySource?: "handoff_queue" | "retained_fold"; commit: () => void; rollback: () => void } | undefined {
    if (expectedTurn !== undefined) {
      const retained = this.#steeredRecovery.get(JSON.stringify([cid, peer, expectedTurn]));
      if (retained !== undefined) {
        if (!fit([retained])) return { envelopes: [], oversizedPending: true, foldedEarlier: true, recoverySource: "retained_fold", commit: () => {}, rollback: () => {} };
        return { envelopes: [retained], foldedEarlier: true, recoverySource: "retained_fold", commit: () => {}, rollback: () => {} };
      }
    }
    const matches = (item: CodexInterAgentBatchItem): boolean =>
      item.envelope.payload.conversation_id === cid && item.envelope.agent_id === peer && item.envelope.payload.notice_type === undefined;
    const selected = this.#available(activeToken).filter(matches);
    if (!selected.length) return undefined;
    // One pending-reply record exists per conversation, so a conversation is
    // taken whole or not at all: a tail left queued would dispatch under a
    // record the claiming turn already owns (issue #971).
    const blocked = this.#unavailable(activeToken).some(matches);
    if (blocked || !fit(selected.map(item => item.envelope))) return { envelopes: [], oversizedPending: true, recoverySource: "handoff_queue", commit: () => {}, rollback: () => {} };
    const envelopes = selected.map(item => item.envelope);
    return { envelopes, sourceTokens: this.#sourceTokens(), ...this.#lease(selected, envelopes) };
  }

  /** Takes held input for the running turn (issue #971). Each peer gives the
   * longest FIFO prefix that holds every queued item of each conversation it
   * touches and fits; a peer whose oldest item does not fit gives nothing and
   * is reported as oversized. Steer reservations and their fallbacks are
   * never taken and block their conversations, as started batches do. */
  claimHeld(activeToken: string | null, fit: (envelopes: readonly Envelope[]) => boolean): CodexHeldInputClaim {
    const notClaimable: Partial<Record<CodexHeldNotClaimableReason, number>> = {};
    const count = (reason: CodexHeldNotClaimableReason, n: number) => { if (n > 0) notClaimable[reason] = (notClaimable[reason] ?? 0) + n; };
    for (const batch of this.#batchByTurnToken.values()) {
      if (batch.turnToken !== activeToken && batch.fallbackId === undefined && this.#inputStarted.has(batch.turnToken)) count("already_handed_to_engine", batch.items.length);
    }
    count("held_by_other_handoff", [...this.#recoveryLeases].reduce((n, items) => n + items.length, 0));
    const keyOf = (item: CodexInterAgentBatchItem) => JSON.stringify([item.envelope.agent_id, item.envelope.payload.conversation_id ?? null]);
    const blocked = new Set(this.#unavailable(activeToken).map(keyOf));
    const order = (item: CodexInterAgentBatchItem) => this.#receiveOrder.get(item.envelope) ?? Number.MAX_SAFE_INTEGER;
    const sourceOf = this.#sourceTokens();
    const byPeer = new Map<string, CodexInterAgentBatchItem[]>();
    for (const item of this.#available(activeToken)) {
      const list = byPeer.get(item.envelope.agent_id) ?? [];
      list.push(item); byPeer.set(item.envelope.agent_id, list);
    }
    const lists = [...byPeer.values()].map(list => list.sort((a, b) => order(a) - order(b))).sort((a, b) => order(a[0]!) - order(b[0]!));
    const delivered: CodexInterAgentBatchItem[] = [];
    const taken: CodexInterAgentBatchItem[] = [];
    const terminal: CodexInterAgentBatchItem[] = [];
    const oversized: Envelope[] = [];
    for (const list of lists) {
      const remaining = new Map<string, number>();
      for (const item of list) remaining.set(keyOf(item), (remaining.get(keyOf(item)) ?? 0) + 1);
      const prefix: CodexInterAgentBatchItem[] = [];
      let best = 0;
      let bestDelivered: CodexInterAgentBatchItem[] = [];
      for (const item of list) {
        const key = keyOf(item);
        if (blocked.has(key)) break;
        const mode = this.#reclassifyQueued?.(item) ?? item.mode;
        prefix.push(mode === item.mode ? item : { ...item, mode });
        const candidate = prefix.filter(entry => entry.mode !== "terminal");
        if (!fit([...delivered, ...candidate].map(entry => entry.envelope))) break;
        remaining.set(key, remaining.get(key)! - 1);
        if ([...new Set(prefix.map(keyOf))].every(k => remaining.get(k) === 0)) { best = prefix.length; bestDelivered = candidate; }
      }
      if (best === 0) {
        if (list[0] !== undefined && !blocked.has(keyOf(list[0]))) oversized.push(list[0].envelope);
        continue;
      }
      delivered.push(...bestDelivered);
      for (const [index, item] of prefix.slice(0, best).entries()) {
        taken.push(list[index]!);
        if (item.mode === "terminal") terminal.push(list[index]!);
      }
    }
    const envelopes = delivered.map(item => item.envelope);
    const lease = taken.length ? this.#lease(taken, envelopes) : { commit: () => {}, rollback: () => {} };
    return {
      items: delivered.map(item => ({ ...item, sourceToken: sourceOf.get(item.envelope) ?? null })),
      oversized, notClaimable, terminalDropped: terminal.length,
      commit: () => { lease.commit(); for (const item of terminal) this.#onTerminalQueued?.(item); },
      rollback: lease.rollback,
    };
  }

  /** The dispatched batch each queued envelope belongs to. */
  #sourceTokens(): Map<Envelope, string> {
    const sources = new Map<Envelope, string>();
    for (const batch of this.#batchByTurnToken.values()) for (const item of batch.items) sources.set(item.envelope, batch.turnToken);
    return sources;
  }

  /** Items a claim may take: unstarted host-queued batches of other tokens,
   * excluding steer fallbacks, and every pending batch. */
  #available(activeToken: string | null): CodexInterAgentBatchItem[] {
    return [
      ...[...this.#batchByTurnToken.values()].filter(batch => batch.turnToken !== activeToken && !this.#inputStarted.has(batch.turnToken) && batch.fallbackId === undefined).flatMap(batch => batch.items),
      ...[...this.#pendingBatches.values()].flat().flatMap(batch => batch.items),
    ];
  }

  /** Items held elsewhere that a claim must not take, so their conversations
   * stay whole: started batches, steer fallbacks and steer reservations. */
  #unavailable(activeToken: string | null): CodexInterAgentBatchItem[] {
    return [
      ...[...this.#batchByTurnToken.values()].filter(batch => batch.turnToken !== activeToken && (this.#inputStarted.has(batch.turnToken) || batch.fallbackId !== undefined)).flatMap(batch => batch.items),
      ...[...this.#steerReservations.values()].map(reservation => ({ envelope: reservation.envelope, mode: reservation.mode })),
    ];
  }

  #lease(selected: readonly CodexInterAgentBatchItem[], envelopes: readonly Envelope[]): { commit: () => void; rollback: () => void } {
    const peers = new Set(selected.map(item => item.envelope.agent_id));
    const priorDispatched = new Map(this.#batchByTurnToken);
    const priorPending = [...peers].flatMap(peer => (this.#pendingBatches.get(peer) ?? []).map(batch => ({ peer, batch, items: [...batch.items] })));
    const taken = new Set(selected);
    for (const [token, batch] of this.#batchByTurnToken) {
      const items = batch.items.filter(item => !taken.has(item));
      if (items.length !== batch.items.length) this.#batchByTurnToken.set(token, { ...batch, items });
    }
    for (const { batch } of priorPending) {
      batch.items = batch.items.filter(item => !taken.has(item));
      batch.bytes = Buffer.byteLength(formatInboundMessages(batch.items), "utf8");
    }
    this.#recoveryLeases.add(envelopes);
    let settled = false;
    return {
      commit: () => { settled = true; this.#recoveryLeases.delete(envelopes); },
      rollback: () => {
        if (settled) return; settled = true; this.#recoveryLeases.delete(envelopes);
        if (this.#closed) { this.retireEnvelopes(selected.map(item => item.envelope)); return; }
        const remaining = new Set(selected);
        const restore = (before: readonly CodexInterAgentBatchItem[], current: readonly CodexInterAgentBatchItem[]): CodexInterAgentBatchItem[] => {
          const restored = before.filter(item => remaining.delete(item));
          return [...current, ...restored].sort((a, b) => this.#receiveOrder.get(a.envelope)! - this.#receiveOrder.get(b.envelope)!);
        };
        for (const [token, before] of priorDispatched) {
          const current = this.#batchByTurnToken.get(token);
          if (current && !this.#inputStarted.has(token)) this.#batchByTurnToken.set(token, { ...current, items: restore(before.items, current.items) });
        }
        for (const { peer, batch, items } of priorPending) if (this.#pendingBatches.get(peer)?.includes(batch)) {
          batch.items = restore(items, batch.items); batch.bytes = Buffer.byteLength(formatInboundMessages(batch.items), "utf8");
        }
        for (const peer of peers) {
          const returned = [...remaining].filter(item => item.envelope.agent_id === peer);
          if (!returned.length) continue;
          const queue = this.#pendingBatches.get(peer) ?? [];
          queue.unshift({ items: returned, bytes: Buffer.byteLength(formatInboundMessages(returned), "utf8") });
          this.#pendingBatches.set(peer, queue);
          this.#dispatchNext(peer);
        }
      },
    };
  }

  retainSteeredBody(envelopes: readonly Envelope[]): void {
    for (const envelope of envelopes) {
      if (!ordinaryPeerInput(envelope)) continue;
      const payload = envelope.payload as unknown as InterAgentMessagePayload;
      const key = JSON.stringify([payload.conversation_id, envelope.agent_id, payload.turn_number]);
      if (this.#steeredRecovery.has(key)) continue;
      if (this.#steeredRecovery.size >= MAX_STEER_RECOVERY_RECORDS) {
        const oldest = this.#steeredRecovery.keys().next().value;
        if (oldest !== undefined) this.#steeredRecovery.delete(oldest);
        this.#steerRecoveryEvictions++;
      }
      this.#steeredRecovery.set(key, envelope);
    }
  }

  creditSteeredBody(envelopes: readonly Envelope[]): void {
    for (const envelope of envelopes) {
      if (!ordinaryPeerInput(envelope)) continue;
      const payload = envelope.payload as unknown as InterAgentMessagePayload;
      this.#steeredRecovery.delete(JSON.stringify([payload.conversation_id, envelope.agent_id, payload.turn_number]));
    }
  }

  retireSteeredBeforeConfirmed(envelopes: readonly Envelope[]): void {
    for (const envelope of envelopes) {
      if (!ordinaryPeerInput(envelope)) continue;
      const payload = envelope.payload as unknown as InterAgentMessagePayload;
      for (const [key, prior] of this.#steeredRecovery) {
        const priorPayload = prior.payload as unknown as InterAgentMessagePayload;
        if (prior.agent_id === envelope.agent_id && priorPayload.conversation_id === payload.conversation_id && priorPayload.turn_number < payload.turn_number) {
          this.#steeredRecovery.delete(key);
        }
      }
    }
  }

  resetSteeredRecovery(): void { this.#steeredRecovery.clear(); }
  get steerRecoveryEvictions(): number { return this.#steerRecoveryEvictions; }

  receive(envelope: Envelope, mode: InboundReplyMode): void {
    if (this.#closed) { this.retireEnvelopes([envelope]); return; }
    if (!this.#receiveOrder.has(envelope)) this.#receiveOrder.set(envelope, this.#nextReceiveOrder++);
    const peer = envelope.agent_id;
    const item: CodexInterAgentBatchItem = { envelope, mode };
    const itemBytes = Buffer.byteLength(
      formatInboundMessage(envelope, { mode }),
      "utf8",
    );
    let queue = this.#pendingBatches.get(peer);
    if (queue === undefined) {
      queue = [];
      this.#pendingBatches.set(peer, queue);
    }
    let open = queue[queue.length - 1];
    if (
      open === undefined ||
      !canAddToCoalescedBatch(open.items.length, open.bytes, itemBytes, coalescedMessageCap(peer))
    ) {
      open = { items: [], bytes: 0 };
      queue.push(open);
    }
    open.items.push(item);
    open.bytes += itemBytes;
    this.#dispatchNext(peer);
  }

  /**
   * Release the in-flight batch identified by the host's immutable turn
   * token. Conversation IDs deliberately do not identify ownership: a later
   * same-CID batch is valid protocol traffic and must not be settled by a
   * stale callback from the earlier turn.
   */
  settle(turnToken: string): DispatchedCodexInterAgentBatch | undefined {
    const batch = this.#batchByTurnToken.get(turnToken);
    if (batch === undefined) return undefined;
    this.#batchByTurnToken.delete(turnToken);
    this.#inputStarted.delete(turnToken);
    if (this.#activeTokenByPeer.get(batch.peer) === turnToken) {
      this.#activeTokenByPeer.delete(batch.peer);
    }
    return batch;
  }

  /** Delivery sequences owned by the exact SDK turn.  Queueing is not an
   * acknowledgement: callers invoke this only from the host's turn-start
   * hook, after the SDK turn has actually begun (#237). */
  deliverySequencesForTurn(turnToken: string): readonly number[] {
    const batch = this.#batchByTurnToken.get(turnToken);
    if (batch === undefined) return [];
    return batch.items
      .map((item) => (item.envelope as { delivery_seq?: unknown }).delivery_seq)
      .filter(
        (seq): seq is number =>
          typeof seq === "number" && Number.isSafeInteger(seq) && seq > 0,
      );
  }

  deliveryEnvelopesForTurn(turnToken: string): readonly Envelope[] {
    return this.#batchByTurnToken.get(turnToken)?.items.map(item => item.envelope) ?? [];
  }

  /** Returns the min/max delivery sequence represented by one active batch. */
  deliverySequenceRangeForTurn(
    turnToken: string,
  ): { first: number; last: number } | undefined {
    const sequences = this.deliverySequencesForTurn(turnToken);
    if (sequences.length === 0) return undefined;
    return {
      first: Math.min(...sequences),
      last: Math.max(...sequences),
    };
  }

  /** Finds the active turn which owns an inbound delivery sequence. */
  turnTokenForDeliverySequence(deliverySeq: number): string | undefined {
    for (const [turnToken, batch] of this.#batchByTurnToken) {
      if (
        batch.items.some(
          (item) =>
            (item.envelope as { delivery_seq?: unknown }).delivery_seq ===
            deliverySeq,
        )
      ) {
        return turnToken;
      }
    }
    return undefined;
  }

  /** Dispatch the oldest batch that was waiting behind a settled peer turn. */
  dispatchNextForPeer(peer: string): void {
    this.#dispatchNext(peer);
  }

  hasQueuedForPeer(peer: string): boolean {
    return this.#activeTokenByPeer.has(peer) || (this.#pendingBatches.get(peer)?.length ?? 0) > 0 ||
      (this.#pendingFallbacks.get(peer)?.length ?? 0) > 0;
  }

  blocksEarlyFromPeer(peer: string, activeToken: string | null): string | null {
    const dispatched = this.#activeTokenByPeer.get(peer);
    if (dispatched !== undefined && dispatched !== activeToken) return "behind_queued_root_same_sender";
    if ((this.#pendingFallbacks.get(peer)?.length ?? 0) > 0) return "behind_earlier_early_same_sender";
    return null;
  }

  conversationBlocksEarly(conversationId: string, activeToken: string | null): string | null {
    if ([...this.#batchByTurnToken.values()].some(batch => batch.turnToken !== activeToken &&
        batch.items.some(item => item.envelope.payload.conversation_id === conversationId))) {
      return "behind_queued_root_same_sender";
    }
    if ([...this.#pendingFallbacks.values()].some(reservations => reservations.some(reservation =>
        reservation.envelope.payload.conversation_id === conversationId))) return "behind_earlier_early_same_sender";
    return null;
  }

  hasRootConversation(conversationId: string): boolean {
    const has = (items: readonly CodexInterAgentBatchItem[]) => items.some(item =>
      (item.envelope.payload as Partial<InterAgentMessagePayload>).conversation_id === conversationId);
    return [...this.#batchByTurnToken.values()].some(batch => has(batch.items)) ||
      [...this.#pendingBatches.values()].some(batches => batches.some(batch => has(batch.items))) ||
      [...this.#pendingFallbacks.values()].some(reservations => reservations.some(reservation =>
        reservation.envelope.payload.conversation_id === conversationId));
  }

  /** Rechecks a host-queued batch synchronously at the SDK input boundary. */
  prepareInput(turnToken: string): { batch: DispatchedCodexInterAgentBatch | null; removedConversationIds: readonly string[] } | undefined {
    const batch = this.#batchByTurnToken.get(turnToken);
    if (batch === undefined) return undefined;
    this.#inputStarted.add(turnToken);
    const items: CodexInterAgentBatchItem[] = [];
    const removed: CodexInterAgentBatchItem[] = [];
    for (const item of batch.items) {
      const mode = this.#reclassifyQueued?.(item) ?? item.mode;
      if (mode === "terminal") removed.push(item);
      else items.push(mode === item.mode ? item : { ...item, mode });
    }
    const conversationIds = items.map((item) => (item.envelope.payload as Partial<InterAgentMessagePayload>).conversation_id)
      .filter((cid): cid is string => typeof cid === "string");
    const survivingIds = new Set(conversationIds);
    const removedConversationIds = batch.conversationIds.filter(cid => !survivingIds.has(cid));
    for (const item of removed) this.#onTerminalQueued?.(item);
    if (items.length === 0) return { batch: null, removedConversationIds };
    const prepared = { ...batch, items, conversationIds, text: formatInboundTurnText(items) };
    this.#batchByTurnToken.set(turnToken, prepared);
    return { batch: prepared, removedConversationIds };
  }

  #dispatchNext(peer: string): void {
    if (this.#closed) return;
    if (this.#activeTokenByPeer.has(peer)) return;
    if (this.#canDispatchPeer?.(peer) === false) return;
    if ([...this.#steerReservations.values()].some(reservation =>
      reservation.peer === peer && reservation.status === "steering")) return;
    while (true) {
      const fallback = this.#pendingFallbacks.get(peer)?.[0];
      if (fallback === undefined) break;
      this.#removePendingFallback(fallback);
      const item = { envelope: fallback.envelope, mode: fallback.mode };
      const mode = this.#reclassifyQueued?.(item) ?? item.mode;
      if (mode === "terminal") {
        this.#onTerminalQueued?.(item);
        this.discardSteerReservation(fallback.id);
        continue;
      }
      const selected = mode === item.mode ? item : { ...item, mode };
      const conversationId = (selected.envelope.payload as Partial<InterAgentMessagePayload>).conversation_id;
      const batch: DispatchedCodexInterAgentBatch = {
        turnToken: this.#createTurnToken(), peer, items: [selected],
        conversationIds: typeof conversationId === "string" ? [conversationId] : [],
        text: formatInboundMessage(selected.envelope, { mode: selected.mode }),
        fallbackId: fallback.id,
      };
      this.#batchByTurnToken.set(batch.turnToken, batch);
      this.#activeTokenByPeer.set(peer, batch.turnToken);
      let replaced = false;
      try { replaced = this.#onDispatch(batch) === true; } catch { replaced = false; }
      if (replaced) {
        fallback.slot = false;
        this.discardSteerReservation(fallback.id);
        return;
      }
      this.#batchByTurnToken.delete(batch.turnToken);
      this.#activeTokenByPeer.delete(peer);
      try { this.#onFallbackDispatchFailure?.(batch); } catch { /* Diagnostic output cannot strand the slot. */ }
      this.discardSteerReservation(fallback.id);
      this.retireEnvelopes([fallback.envelope]);
    }
    let items: CodexInterAgentBatchItem[];
    while (true) {
      const queue = this.#pendingBatches.get(peer);
      const pending = queue?.shift();
      if (pending === undefined) return;
      if (queue!.length === 0) this.#pendingBatches.delete(peer);
      items = [];
      for (const item of pending.items) {
        const mode = this.#reclassifyQueued?.(item) ?? item.mode;
        if (mode === "terminal") {
          this.#onTerminalQueued?.(item);
        } else {
          items.push(mode === item.mode ? item : { ...item, mode });
        }
      }
      if (items.length > 0) break;
    }

    const conversationIds = items
      .map(
        (item) =>
          (item.envelope.payload as Partial<InterAgentMessagePayload>)
            .conversation_id,
      )
      .filter((cid): cid is string => typeof cid === "string");
    const batch: DispatchedCodexInterAgentBatch = {
      turnToken: this.#createTurnToken(),
      peer,
      items,
      conversationIds,
      text: formatInboundTurnText(items),
    };
    this.#batchByTurnToken.set(batch.turnToken, batch);
    this.#activeTokenByPeer.set(peer, batch.turnToken);
    this.#onDispatch(batch);
  }
}
