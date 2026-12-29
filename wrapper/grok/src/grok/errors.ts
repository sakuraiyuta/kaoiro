import { RequestError } from "@agentclientprotocol/sdk";

/** Vendor errors may contain content; only static launch errors are shown. */
export class GrokLaunchError extends Error {}

// The two below read only what Grok 2.0.21 was seen to answer (issue #1871),
// and never repeat its text, which can hold the provider's and a key.

/** Grok opens no session without a sign-in or a key that its provider takes. */
export const NEEDS_SIGN_IN = "Grok could not start: it needs a sign-in or a valid API key.";
export const needsSignIn = (error: unknown): boolean => error instanceof RequestError &&
  error.code === -32000 && error.message === "Authentication required";

/** Why the provider refused a prompt. -32003 is its status 429, without a field
 *  for it. Any other failure, also another -32603, has no reason here. */
export function providerRefusal(error: unknown): string | undefined {
  if (!(error instanceof RequestError)) return undefined;
  const { http_status: found } = (error.data ?? {}) as { http_status?: unknown };
  const status = error.code === -32003 ? 429 : [401, 402, 403].find(known => known === found);
  return status === undefined ? undefined
    : `Grok's provider refused the request (HTTP ${status}). ` +
      "Check the sign-in or the API key, and the balance.";
}
