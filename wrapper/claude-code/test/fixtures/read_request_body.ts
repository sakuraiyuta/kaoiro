// Test-owned HTTP servers read bodies inside async handlers that nothing
// awaits. A client that closes mid-body rejects the read with ECONNRESET,
// which would otherwise surface as an unhandled rejection.
export async function readRequestBody(
  request: AsyncIterable<unknown>,
): Promise<string | undefined> {
  let raw = "";
  try {
    for await (const chunk of request) raw += chunk;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ECONNRESET") {
      return undefined;
    }
    throw error;
  }
  return raw;
}
