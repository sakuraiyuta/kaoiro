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
}

export interface GrokInterAgentBatch {
  token: string;
  peer: string;
  items: readonly GrokInterAgentBatchItem[];
  conversationIds: readonly string[];
  text: string;
}

export interface PreparedGrokInterAgentInput {
  /** `null` when no item is left; the prompt is skipped. */
  batch: GrokInterAgentBatch | null;
  /** Conversations of the batch left with no surviving item. */
  removedConversationIds: readonly string[];
}

export interface GrokInterAgentTurnCoordinatorOptions {
  reclassifyQueued?: (item: GrokInterAgentBatchItem) => InboundReplyMode;
  onTerminalQueued?: (item: GrokInterAgentBatchItem) => void;
  createToken?: () => string;
}

function conversationIdsOf(items: readonly GrokInterAgentBatchItem[]): string[] {
  const ids: string[] = [];
  for (const item of items) {
    const cid = (item.envelope.payload as { conversation_id?: unknown }).conversation_id;
    if (typeof cid === "string" && !ids.includes(cid)) ids.push(cid);
  }
  return ids;
}

/** Splits one sender's consecutive inbound messages into batches within the
 *  shared caps, and rechecks a batch when Grok takes it for its prompt. Which
 *  messages are consecutive is decided by the caller's ordering. */
export class GrokInterAgentTurnCoordinator {
  readonly #reclassify: (item: GrokInterAgentBatchItem) => InboundReplyMode;
  readonly #onTerminal: (item: GrokInterAgentBatchItem) => void;
  readonly #createToken: () => string;
  readonly #batches = new Map<string, GrokInterAgentBatch>();

  constructor(options: GrokInterAgentTurnCoordinatorOptions = {}) {
    this.#reclassify = options.reclassifyQueued ?? ((item) => item.mode);
    this.#onTerminal = options.onTerminalQueued ?? (() => {});
    this.#createToken = options.createToken ?? randomUUID;
  }

  /** Batches `items` (one sender, arrival order) with that sender's caps. A
   *  first item is accepted whatever its size. */
  formBatches(
    peer: string,
    items: readonly GrokInterAgentBatchItem[],
  ): GrokInterAgentBatch[] {
    const cap = coalescedMessageCap(peer);
    const groups: GrokInterAgentBatchItem[][] = [];
    let current: GrokInterAgentBatchItem[] = [];
    let bytes = 0;
    for (const item of items) {
      const size = Buffer.byteLength(
        formatInboundMessage(item.envelope, { mode: item.mode }),
        "utf8",
      );
      if (!canAddToCoalescedBatch(current.length, bytes, size, cap)) {
        groups.push(current);
        current = [];
        bytes = 0;
      }
      current.push(item);
      bytes += size;
    }
    if (current.length > 0) groups.push(current);
    return groups.map((group) => {
      const batch: GrokInterAgentBatch = {
        token: this.#createToken(),
        peer,
        items: group,
        conversationIds: conversationIdsOf(group),
        text: formatInboundMessages(group),
      };
      this.#batches.set(batch.token, batch);
      return batch;
    });
  }

  /** Forgets a batch whose turn has ended, failed or been skipped. */
  settle(token: string): void {
    this.#batches.delete(token);
  }

  /** Runs synchronously when the host takes the batch for its prompt. */
  prepareInput(token: string): PreparedGrokInterAgentInput | undefined {
    const batch = this.#batches.get(token);
    if (batch === undefined) return undefined;
    const items: GrokInterAgentBatchItem[] = [];
    for (const item of batch.items) {
      const mode = this.#reclassify(item);
      if (mode === "terminal") this.#onTerminal(item);
      else items.push(mode === item.mode ? item : { ...item, mode });
    }
    const survivors = new Set(conversationIdsOf(items));
    const removedConversationIds = batch.conversationIds.filter(
      (cid) => !survivors.has(cid),
    );
    if (items.length === 0) return { batch: null, removedConversationIds };
    const prepared: GrokInterAgentBatch = {
      ...batch,
      items,
      conversationIds: conversationIdsOf(items),
      text: formatInboundMessages(items),
    };
    this.#batches.set(token, prepared);
    return { batch: prepared, removedConversationIds };
  }
}
