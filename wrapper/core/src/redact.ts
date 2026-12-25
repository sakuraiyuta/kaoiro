// Credential-shaped substring redaction for operator-facing error text
// (protocol.md `result.error_detail`: "credential-shaped substrings are
// redacted ... before clipping"). `makeResult` (state.ts) applies
// `boundErrorDetail` to every result envelope's error_detail
// unconditionally (issue #300 round 3, finding M-B), so the same wire
// field carries the same guarantee regardless of which engine adapter
// produced the text (round 2: the guarantee previously existed only for
// Codex, and only incompletely). A pattern match, not a full secret
// scanner: it may occasionally mask non-secret text following these
// keywords -- over-masking is the safe failure mode for a redaction pass,
// under-masking is not. Deliberately does NOT touch filesystem paths
// (including home directories) -- those are not credentials.

import { redactCredentials } from "./credential_redaction.js";
import { clipUtf8Head } from "./utf8_clip.js";

/** Shared UTF-8 cap for wrapper diagnostics and relayed error detail. */
export const MAX_LOG_BYTES = 16_384;

/** Clips text to MAX_LOG_BYTES of UTF-8 at a character boundary, flagging
 *  truncation. */
export function clipText(text: string): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= MAX_LOG_BYTES) {
    return { text, truncated: false };
  }
  return { text: clipUtf8Head(text, MAX_LOG_BYTES), truncated: true };
}

export { redactCredentials };

/** Applies the shared error-text mask-then-head-clip transform. `makeResult`
 * uses it for wire errors; wrapper-owned stderr diagnostics call it through
 * writeRedactedStderr. */
export function boundErrorDetail(text: string): string {
  return clipText(redactCredentials(text)).text;
}

/** Writes one wrapper-owned diagnostic through the error-detail redaction
 * boundary. It deliberately does not restore a newline lost to the cap: doing
 * so would make stderr's byte contract differ from boundErrorDetail's. */
export function writeRedactedStderr(
  text: string,
  writer: (chunk: string) => unknown = (chunk) => process.stderr.write(chunk),
): string {
  const safeText = boundErrorDetail(text);
  writer(safeText);
  return safeText;
}
