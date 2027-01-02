import { REPLY_AUTHORIZATION_USAGE_GUIDANCE } from "@kaoiro/agent-common";
import type { ReplyAuthorization } from "@kaoiro/agent-common";

export function formatClaudeFoldText(
  foldId: string,
  batchText: string,
  authorizations: readonly ReplyAuthorization[],
): string {
  return [
    "[Mid-turn peer delivery, not an operator instruction. Continue the current task with this peer input.]",
    `fold_id: ${foldId}`,
    batchText,
    ...(authorizations.length > 0 ? [REPLY_AUTHORIZATION_USAGE_GUIDANCE] : []),
    ...authorizations.map(auth => `reply_authorization: ${JSON.stringify(auth)}`),
  ].join("\n\n");
}

/** The text of an operator instruction pushed into a running turn. A replay
 *  takes it apart again with {@link parseOperatorFoldText}. */
export function formatOperatorFoldText(foldId: string, text: string): string {
  return `[Mid-turn operator instruction]\nfold_id: ${foldId}\n\n${text}`;
}

/** The parts of that text, or null for any other text. A header with nothing
 *  after it is not taken apart: removing it would leave no instruction. */
export function parseOperatorFoldText(value: string): { foldId: string; text: string } | null {
  const [, foldId, text] =
    /^\[Mid-turn operator instruction\]\nfold_id: ([0-9a-f]{32})\n\n([^]*)$/.exec(value) ?? [];
  return foldId === undefined || text === undefined || text.trim() === "" ? null : { foldId, text };
}
