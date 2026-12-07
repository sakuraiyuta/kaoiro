import { randomUUID } from "node:crypto";

import {
  canAddToCoalescedBatch,
  coalescedMessageCap,
  formatInboundMessage,
  formatInboundMessages,
} from "@kaoiro/agent-common";
import type { Envelope, InboundReplyMode } from "@kaoiro/agent-common";

export interface GrokInterAgentBatchItem {
  envelope: Envelope;
  mode: InboundReplyMode;
  /** Wrapper-local receipt order across every sender. */
  arrival: number;
}

export interface DispatchedGrokInterAgentBatch {
  token: string;
  peer: string;
  items: readonly GrokInterAgentBatchItem[];
  conversationIds: readonly string[];
  text: string;
}

export interface PreparedGrokInterAgentInput {
  /** `null` when no item is left; the prompt is skipped. */
  batch: DispatchedGrokInterAgentBatch | null;
  /** Conversations of the dispatched batch left with no surviving item. */
  removedConversationIds: readonly string[];
  /** Queued items merged into the batch at the input boundary. */
  appended: readonly GrokInterAgentBatchItem[];
}

export interface GrokInterAgentTurnCoordinatorOptions {
  onDispatch: (batch: DispatchedGrokInterAgentBatch) => void;
  reclassifyQueued?: (item: GrokInterAgentBatchItem) => InboundReplyMode;
  onTerminalQueued?: (item: GrokInterAgentBatchItem) => void;
  createToken?: () => string;
}

interface OwnedBatch extends DispatchedGrokInterAgentBatch {
  /** The newest arrival the batch held when it was dispatched. */
  newest: number;
  started: boolean;
}

function conversationId(envelope: Envelope): string | undefined {
  const cid = (envelope.payload as { conversation_id?: unknown }).conversation_id;
  return typeof cid === "string" ? cid : undefined;
}

function conversationIdsOf(items: readonly GrokInterAgentBatchItem[]): string[] {
  const ids: string[] = [];
  for (const item of items) {
    const cid = conversationId(item.envelope);
    if (cid !== undefined && !ids.includes(cid)) ids.push(cid);
  }
  return ids;
}

function itemBytes(item: GrokInterAgentBatchItem): number {
  return Buffer.byteLength(
    formatInboundMessage(item.envelope, { mode: item.mode }),
    "utf8",
  );
}

/** Batches Grok's inbound peer messages per sender: one dispatched batch per
 *  sender, formed within the shared caps, and extended at the input boundary
 *  with the sender's later arrivals unless another sender's earlier
 *  unstarted input would be overtaken. */
export class GrokInterAgentTurnCoordinator {
  readonly #onDispatch: (batch: DispatchedGrokInterAgentBatch) => void;
  readonly #reclassify: (item: GrokInterAgentBatchItem) => InboundReplyMode;
  readonly #onTerminal: (item: GrokInterAgentBatchItem) => void;
  readonly #createToken: () => string;
  readonly #queues = new Map<string, GrokInterAgentBatchItem[]>();
  readonly #batches = new Map<string, OwnedBatch>();
  readonly #activeByPeer = new Map<string, string>();
  #nextArrival = 0;

  constructor(options: GrokInterAgentTurnCoordinatorOptions) {
    this.#onDispatch = options.onDispatch;
    this.#reclassify = options.reclassifyQueued ?? ((item) => item.mode);
    this.#onTerminal = options.onTerminalQueued ?? (() => {});
    this.#createToken = options.createToken ?? randomUUID;
  }

  receive(envelope: Envelope, mode: InboundReplyMode): void {
    const peer = envelope.agent_id;
    const queue = this.#queues.get(peer) ?? [];
    queue.push({ envelope, mode, arrival: this.#nextArrival++ });
    this.#queues.set(peer, queue);
    this.#dispatchNext(peer);
  }

  /** Releases the sender of a finished, failed or skipped batch and
   *  dispatches its next batch. */
  settle(token: string): DispatchedGrokInterAgentBatch | undefined {
    const batch = this.#batches.get(token);
    if (batch === undefined) return undefined;
    this.#batches.delete(token);
    if (this.#activeByPeer.get(batch.peer) === token) {
      this.#activeByPeer.delete(batch.peer);
    }
    this.#dispatchNext(batch.peer);
    return batch;
  }

  /** Runs synchronously when the host takes the batch for its prompt. */
  prepareInput(token: string): PreparedGrokInterAgentInput | undefined {
    const batch = this.#batches.get(token);
    if (batch === undefined) return undefined;
    batch.started = true;
    const items: GrokInterAgentBatchItem[] = [];
    for (const item of batch.items) {
      const kept = this.#keep(item);
      if (kept !== undefined) items.push(kept);
    }
    const survivors = new Set(conversationIdsOf(items));
    const removedConversationIds = batch.conversationIds.filter(
      (cid) => !survivors.has(cid),
    );
    const appended = this.#merge(batch, items);
    if (items.length === 0) {
      return { batch: null, removedConversationIds, appended };
    }
    const prepared: OwnedBatch = {
      ...batch,
      items,
      conversationIds: conversationIdsOf(items),
      text: formatInboundMessages(items),
    };
    this.#batches.set(token, prepared);
    return { batch: prepared, removedConversationIds, appended };
  }

  #keep(item: GrokInterAgentBatchItem): GrokInterAgentBatchItem | undefined {
    const mode = this.#reclassify(item);
    if (mode === "terminal") {
      this.#onTerminal(item);
      return undefined;
    }
    return mode === item.mode ? item : { ...item, mode };
  }

  /** Appends the sender's queued items in arrival order. Stops at the caps,
   *  and before any item that arrived after another sender's unstarted
   *  input that itself arrived after the batch's newest item. */
  #merge(
    batch: OwnedBatch,
    items: GrokInterAgentBatchItem[],
  ): GrokInterAgentBatchItem[] {
    const queue = this.#queues.get(batch.peer);
    if (queue === undefined || queue.length === 0) return [];
    const barrier = this.#barrier(batch);
    const cap = coalescedMessageCap(batch.peer);
    let bytes = items.reduce((sum, item) => sum + itemBytes(item), 0);
    const appended: GrokInterAgentBatchItem[] = [];
    while (queue.length > 0) {
      const next = queue[0]!;
      if (next.arrival > barrier) break;
      const kept = this.#keep(next);
      if (kept === undefined) {
        queue.shift();
        continue;
      }
      const size = itemBytes(kept);
      if (!canAddToCoalescedBatch(items.length, bytes, size, cap)) break;
      queue.shift();
      items.push(kept);
      appended.push(kept);
      bytes += size;
    }
    if (queue.length === 0) this.#queues.delete(batch.peer);
    return appended;
  }

  #barrier(batch: OwnedBatch): number {
    let barrier = Number.POSITIVE_INFINITY;
    for (const [peer, queue] of this.#queues) {
      if (peer === batch.peer) continue;
      for (const item of queue) {
        if (item.arrival > batch.newest) barrier = Math.min(barrier, item.arrival);
      }
    }
    for (const other of this.#batches.values()) {
      if (other.peer === batch.peer || other.started) continue;
      for (const item of other.items) {
        if (item.arrival > batch.newest) barrier = Math.min(barrier, item.arrival);
      }
    }
    return barrier;
  }

  #dispatchNext(peer: string): void {
    if (this.#activeByPeer.has(peer)) return;
    const queue = this.#queues.get(peer);
    if (queue === undefined || queue.length === 0) return;
    const cap = coalescedMessageCap(peer);
    const items: GrokInterAgentBatchItem[] = [];
    let bytes = 0;
    while (queue.length > 0) {
      const size = itemBytes(queue[0]!);
      if (!canAddToCoalescedBatch(items.length, bytes, size, cap)) break;
      items.push(queue.shift()!);
      bytes += size;
    }
    if (queue.length === 0) this.#queues.delete(peer);
    const batch: OwnedBatch = {
      token: this.#createToken(),
      peer,
      items,
      conversationIds: conversationIdsOf(items),
      text: formatInboundMessages(items),
      newest: Math.max(...items.map((item) => item.arrival)),
      started: false,
    };
    this.#batches.set(batch.token, batch);
    this.#activeByPeer.set(peer, batch.token);
    this.#onDispatch(batch);
  }
}
