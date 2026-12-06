import "../../../scripts/test/fixtures/test-isolation.mjs";
import { createServer } from "node:http";
import { connect } from "node:net";
import { expect, it } from "vitest";
import { readRequestBody } from "./fixtures/read_request_body.js";

async function* body(...parts: string[]) {
  for (const part of parts) yield Buffer.from(part);
}

async function* failing(error: unknown) {
  yield Buffer.from("partial");
  throw error;
}

it("returns the whole body", async () => {
  expect(await readRequestBody(body("ab", "cd"))).toBe("abcd");
});

it("returns undefined when a real client closes the socket mid-body",
  async () => {
    let read!: Promise<string | undefined>;
    let started!: () => void;
    const handled = new Promise<void>(resolve => { started = resolve; });
    const server = createServer(request => {
      read = readRequestBody(request);
      started();
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    const socket = connect(port, "127.0.0.1");
    socket.on("error", () => {});
    try {
      await new Promise<void>(resolve => socket.once("connect", resolve));
      socket.write("POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 1000\r\n\r\n" +
        "{\"partial\"");
      await handled;
      socket.destroy();
      await expect(read).resolves.toBeUndefined();
    } finally {
      socket.destroy();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

it("returns undefined for an ECONNRESET read error", async () => {
  const reset = Object.assign(new Error("aborted"), { code: "ECONNRESET" });
  expect(await readRequestBody(failing(reset))).toBeUndefined();
});

it("rethrows any other read error unchanged", async () => {
  const broken = Object.assign(new Error("broken"), { code: "EPIPE" });
  await expect(readRequestBody(failing(broken))).rejects.toBe(broken);
  await expect(readRequestBody(failing(new Error("no code"))))
    .rejects.toThrow("no code");
  await expect(readRequestBody(failing(null))).rejects.toBeNull();
});
