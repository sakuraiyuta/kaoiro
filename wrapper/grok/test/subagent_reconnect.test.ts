import "../../../scripts/test/fixtures/test-isolation.mjs";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import type { Envelope } from "@kaoiro/protocol";
import { makeTask } from "@kaoiro/agent-common";
import { ServerLink } from "../../core/src/transport.js";
import { SubagentObserver } from "../src/grok/subagent_observer.js";

const mock = {
  connected: true,
  channelState: "joined",
  onOpen: undefined as (() => void) | undefined,
  pushes: [] as { event: string; payload: unknown }[],
};

const createSocket = () => {
  class Channel {
    get state() { return mock.channelState; }
    joinRef() { return "join"; }
    on() {}
    join() {
      const chain = { receive: () => chain };
      return chain;
    }
    push(event: string, payload: unknown) {
      mock.pushes.push({ event, payload });
      const chain = { receive: () => chain };
      return chain;
    }
    leave() {}
  }
  class Socket {
    isConnected() { return mock.connected; }
    connect() {}
    channel() { return new Channel(); }
    onOpen(callback: () => void) { mock.onOpen = callback; }
    onClose() {}
    onError() {}
    disconnect() {}
  }
  return new Socket();
};

it("replays only the surviving observed Grok child after disconnection", () => {
  const observed = JSON.parse(readFileSync(new URL(
    "./fixtures/subagent-observed.json", import.meta.url), "utf8")) as {
      parallel: { sessionId: string; update: Record<string, string> }[];
    };
  const link = new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao" },
    createSocket as unknown as NonNullable<ConstructorParameters<typeof ServerLink>[3]>);
  const observer = new SubagentObserver();
  const config = { agent_id: "a.agent", display_name: "Ao",
    persona: { id: "ao", name: "Ao", sprite_set: "ao" }, server_url: "ws://x" };
  const notes = observed.parallel;
  const parent = notes[0]!.sessionId;
  const send = (payload: Parameters<typeof makeTask>[3]) =>
    link.send(makeTask(config, "waiting_input", "2026-12-10T00:00:00.000Z", payload));
  observer.observe(notes[0]!, parent, send);
  observer.observe(notes[1]!, parent, send);
  mock.connected = false;
  mock.channelState = "joining";
  observer.observe(notes[2]!, parent, send);
  mock.pushes = [];
  mock.connected = true;
  mock.channelState = "joined";
  mock.onOpen?.();
  const replayed = mock.pushes.filter(p => p.event === "envelope")
    .map(p => p.payload as Envelope).filter(e => e.type === "task");
  expect(replayed.map(e => e.payload.task_id)).toEqual([notes[1]!.update.subagent_id]);
  observer.observe(notes[3]!, parent, send);
  mock.pushes = [];
  mock.onOpen?.();
  expect(mock.pushes.filter(p => (p.payload as Envelope).type === "task")).toHaveLength(0);
  link.close();
});
