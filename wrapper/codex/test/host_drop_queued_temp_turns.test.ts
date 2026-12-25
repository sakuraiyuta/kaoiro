import "../../../scripts/test/fixtures/test-isolation.mjs";
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AsyncHistoryReplay, makeLog, type AsyncHistorySnapshot, type WrapperConfig } from "@kaoiro/agent-common";
import { CodexHost } from "../src/host.js";
import { appServerHostFixture } from "./fixtures/host_app_server.js";

const cleanup = vi.hoisted(() => ({
  dirs: [] as string[],
  gate: null as Promise<void> | null,
}));

vi.mock("../src/upload.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/upload.js")>()),
  cleanupLocalImages: async (dir: string) => {
    cleanup.dirs.push(dir);
    await cleanup.gate;
  },
}));

const CONFIG: WrapperConfig = {
  agent_id: `drop-temp-turns-${randomUUID()}`,
  persona: { id: "test", name: "Test", sprite_set: "test" },
  display_name: "Test",
  server_url: "ws://unused",
};

const dirOf = (id: string): string => `/tmp/kaoiro-drop-temp-turns-${id}`;

// run() does real startup work before its first turn; leave headroom.
const RUN_PROGRESS = { timeout: 4000 };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

/** Makes every cleanupLocalImages call wait until the returned release(). */
function holdCleanup(): () => void {
  const gate = deferred();
  cleanup.gate = gate.promise;
  return gate.resolve;
}

function build(holds: ReadonlyArray<Promise<void>> = []) {
  const ran: string[] = [];
  const f = appServerHostFixture({
    appendSystemPrompt: "p",
    sweepImages: async () => {},
    materializeImages: async (_agentId, uploads, lifecycle) => {
      const dir = dirOf(uploads[0]!.meta.upload_id);
      lifecycle.onDirectoryCreated(dir);
      return { dir, paths: [`${dir}/image.png`] };
    },
  }, CONFIG, false, { autoRun: false, onTurnStart: (request, number) => {
    ran.push((request.params as { input: Array<{ text: string }> }).input[0]!.text);
    void Promise.resolve(holds[number - 1]).then(() => f.terminal());
  } });
  return { host: f.host, ran, sent: f.sent };
}

/** Sends a text + one-image turn whose temp dir is dirOf(id). */
async function sendImage(host: CodexHost, id: string, options = {}): Promise<void> {
  host.attachOpen({
    upload_id: id, filename: "i.png", mime: "image/png", size: 1, chunks: 1,
  });
  const chunk = Buffer.alloc(4 + id.length + 4 + 1);
  chunk.writeUInt32BE(id.length, 0);
  chunk.write(id, 4);
  chunk.writeUInt32BE(0, 4 + id.length);
  host.attachChunk(chunk);
  host.attachClose(id);
  await host.send(`img-${id}`, [id], undefined, undefined, options);
}

async function drain(
  host: CodexHost,
  ran: string[],
  expected: string[],
): Promise<void> {
  const running = host.run();
  try {
    await vi.waitFor(() => expect(ran).toEqual(expected), RUN_PROGRESS);
  } finally {
    host.close();
    await running;
  }
}

beforeEach(() => {
  cleanup.dirs.length = 0;
  cleanup.gate = null;
});

describe("CodexHost.interrupt while a queued image turn's cleanup is pending", () => {
  it("keeps a text turn enqueued during the cleanup", async () => {
    const { host, ran } = build();
    await sendImage(host, "a");
    const release = holdCleanup();
    const interrupting = host.interrupt();
    try {
      await vi.waitFor(() => expect(cleanup.dirs).toEqual([dirOf("a")]));
      await host.send("late");
    } finally {
      release();
    }
    await interrupting;
    await drain(host, ran, ["late"]);
  });

  it("keeps an image turn enqueued after the interrupt", async () => {
    const { host, ran } = build();
    await sendImage(host, "a");
    const release = holdCleanup();
    const interrupting = host.interrupt();
    try {
      await vi.waitFor(() => expect(cleanup.dirs).toEqual([dirOf("a")]));
      await sendImage(host, "b");
    } finally {
      release();
    }
    await interrupting;
    expect(cleanup.dirs).toEqual([dirOf("a")]);
    await drain(host, ran, ["img-b"]);
  });

  it("neither runs the dropped image turn nor loses the one behind it", async () => {
    const hold = deferred();
    const { host, ran } = build([hold.promise]);
    const running = host.run("first");
    let release = () => {};
    try {
      await vi.waitFor(() => expect(ran).toEqual(["first"]), RUN_PROGRESS);
      await sendImage(host, "a");
      await host.send("text-b");
      release = holdCleanup();
      const interrupting = host.interrupt();
      await vi.waitFor(() => expect(cleanup.dirs).toEqual([dirOf("a")]));
      hold.resolve();
      await vi.waitFor(
        () => expect(ran.length).toBeGreaterThan(1),
        RUN_PROGRESS,
      );
      release();
      await interrupting;
      await host.send("end");
      await vi.waitFor(() => expect(ran).toContain("end"), RUN_PROGRESS);
      expect(ran).toEqual(["first", "text-b", "end"]);
    } finally {
      release();
      hold.resolve();
      host.close();
      await running;
    }
  });

  it("does not abort a turn the run loop started during the cleanup", async () => {
    const first = deferred();
    const second = deferred();
    const { host, ran, sent } = build([first.promise, second.promise]);
    const running = host.run("first");
    let release = () => {};
    try {
      await vi.waitFor(() => expect(ran).toEqual(["first"]), RUN_PROGRESS);
      await sendImage(host, "a");
      await host.send("text-b");
      release = holdCleanup();
      const interrupting = host.interrupt();
      await vi.waitFor(() => expect(cleanup.dirs).toEqual([dirOf("a")]));
      first.resolve();
      await vi.waitFor(
        () => expect(ran.length).toBeGreaterThan(1),
        RUN_PROGRESS,
      );
      release();
      await interrupting;
      expect(sent.filter(r => r.method === "turn/interrupt").map(r => (r.params as { turnId: string }).turnId)).not.toContain("turn-2");
    } finally {
      release();
      first.resolve();
      second.resolve();
      host.close();
      await running;
    }
  });

  it("does not resolve run() while close()'s cleanup is pending", async () => {
    const hold = deferred();
    const { host, ran } = build([hold.promise]);
    const running = host.run("first");
    let settled = false;
    void running.then(() => { settled = true; });
    let release = () => {};
    try {
      await vi.waitFor(() => expect(ran).toEqual(["first"]), RUN_PROGRESS);
      await sendImage(host, "a");
      release = holdCleanup();
      host.close();
      hold.resolve();
      // A negative: let run() reach the end of its loop, then check it waits.
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(cleanup.dirs).toEqual([dirOf("a")]);
      expect(settled).toBe(false);
    } finally {
      release();
      hold.resolve();
      await running;
    }
  });

  it("does not resurrect a placeholder removed during the cleanup", async () => {
    const { host, ran } = build();
    await sendImage(host, "a");
    expect(host.createInterAgentPlaceholder("batch", 0)).toBe(true);
    const release = holdCleanup();
    const interrupting = host.interrupt();
    try {
      await vi.waitFor(() => expect(cleanup.dirs).toEqual([dirOf("a")]));
      host.removeInterAgentPlaceholder("batch");
    } finally {
      release();
    }
    await interrupting;
    const running = host.run();
    try {
      await host.send("follow-up");
      await vi.waitFor(
        () => expect(ran).toEqual(["follow-up"]),
        RUN_PROGRESS,
      );
    } finally {
      host.close();
      await running;
    }
  });
});

it.each([["nothing", ["preparing", "later image", "text"]], ["interrupt", ["text"]],
  ["failure", ["later image", "text"]]])("a replay before the image cleanup ends repeats only what can still run, after %s", async (cause, expected) => {
  const [swept, entered, release, completed] = [deferred(), deferred(), deferred(), deferred()], shown: unknown[] = [];
  const pendingRows = ["preparing", "later image", "text"].map(text => ({ images: text !== "text", waiting: true,
    row: makeLog(CONFIG, "idle", new Date().toISOString(), { kind: "user", text }) }));
  const { host } = appServerHostFixture({ appendSystemPrompt: "p", pendingRows, sweepImages: async () => { swept.resolve(); },
    materializeImages: async (_agentId, _uploads, lifecycle) => {
      entered.resolve();if (cause === "failure") lifecycle.onFailed?.();
      await release.promise;throw new Error("no image");
    } }, CONFIG, false, { autoRun: false });
  const replay = new AsyncHistoryReplay<AsyncHistorySnapshot>({ limit: 200, warningPrefix: "t", onError: error => { throw error; },
    schedule: job => host.scheduleHistoryReplay(job as never), captureFence: () => () => true, seedState: () => {}, sessionId: () => null,
    readSidecar: () => [], pendingUsers: () => pendingRows.filter(({ waiting }) => waiting).map(({ row }) => row), sendHistoryReset: () => {},
    sendEnvelope: e => shown.push((e.payload as { text: string }).text), sendReplayIa: () => {}, sendHistoryReplayComplete: () => completed.resolve() });
  const running = host.run();await swept.promise;
  const sending = sendImage(host, "a", { pendingRow: pendingRows[0] });await entered.promise;
  if (cause === "interrupt") await host.interrupt();
  replay.markReady();replay.onVerdict({ replay_required: true, replay_id: "r" });await completed.promise;
  expect(shown).toEqual(expected);
  release.resolve();await sending;host.close();await running;
});
