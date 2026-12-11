import "../../../scripts/test/fixtures/test-isolation.mjs";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  type ToolDescriptor,
  type WrapperConfig,
} from "@kaoiro/agent-common";
import { runClaudeCli } from "../src/cli.js";
import { buildKaoiroMcpServer, kaoiroToolDescriptors } from "../src/inter_agent_sdk.js";
import { expectWhoamiDirectoryName, expectWhoamiDirectoryNameUnavailable } from "../../agent-common/test/whoami_contract.js";

const config: WrapperConfig = {
  agent_id: "self.agent",
  persona: { id: "p", name: "P", sprite_set: "p" },
  display_name: "P",
  server_url: "ws://localhost:4000/wrapper",
};

describe("Claude CLI whoami composition (issue #244)", () => {
  it("announces fresh idle before starting the optional account probe", async () => {
    const order: string[] = [];
    const link = { deliveryModes: () => undefined,
      close: () => {}, currentSessionId: () => null,
      send: (event: { type: string; ext?: Record<string, unknown> }) => {
        if (event.type === "state_change") {
          order.push("idle");
          expect(event.ext).not.toHaveProperty("rate_limits");
        }
      },
    };
    const host = { canPushLiveInput: () => false, canFoldLiveInput: () => false,
      state: "idle", statusExtSnapshot: () => ({}),
      statusSnapshot: () => ({ agent_id: config.agent_id, persona: config.persona, state: "idle" as const }),
      probeRateLimits: () => { order.push("probe"); return Promise.resolve(); },
      run: async () => {},
    };
    await runClaudeCli({
      parseCliArgs: () => ({ configPath: "test" }),
      loadConfig: () => ({ ...config }),
      createServerLink: (_url, _agentId, options) => {
        queueMicrotask(() => options.onPersonaPrompt?.("system prompt"));
        return link as never;
      },
      createHost: () => host as never,
    });
    expect(order).toEqual(["idle", "probe"]);
  });

  it("starts the isolated account probe during a resumed idle", async () => {
    const order: string[] = [];
    const host = { canPushLiveInput: () => false, canFoldLiveInput: () => false,
      state: "idle", statusExtSnapshot: () => ({}),
      statusSnapshot: () => ({ agent_id: config.agent_id, persona: config.persona, state: "idle" as const }),
      probeRateLimits: () => { order.push("probe"); return Promise.resolve(); },
      run: async () => {},
    };
    await runClaudeCli({
      parseCliArgs: () => ({ configPath: "test" }),
      loadConfig: () => ({ resume_session_id: "resume-session", ...config }),
      createServerLink: (_url, _agentId, options) => {
        queueMicrotask(() => options.onPersonaPrompt?.("system prompt"));
        return { deliveryModes: () => undefined, close: () => {}, currentSessionId: () => null,
          send: () => order.push("idle"),
          setSessionId: (id: string) => order.push(`bind:${id}`),
        } as never;
      },
      createHost: () => host as never,
    });
    expect(order).toEqual(["idle", "probe", "bind:resume-session"]);
  });

  it("actual entrypoint gives whoami the live host rate-limit snapshot", async () => {
    let whoamiHandler!: NonNullable<ToolDescriptor["handler"]>;
    const buildArtifact = JSON.parse(readFileSync(
      fileURLToPath(new URL("../dist/build-info.json", import.meta.url)), "utf8",
    )) as { revision: string; dirty: boolean; version: string; channel: "dev" | "release" };
    const link = { deliveryModes: () => undefined,
      close: () => {},
      currentSessionId: () => null,
      send: () => {},
    };
    const host = { canPushLiveInput: () => false, canFoldLiveInput: () => false,
      state: "idle",
      statusExtSnapshot: () => ({}),
      statusSnapshot: () => ({
        agent_id: config.agent_id,
        persona: config.persona,
        state: "idle" as const,
        rate_limits: {
          seven_day: { utilization: 0.25, resets_at: 1787371200 },
          // Issue #1090: a scoped window travels with the canonical ones.
          seven_day_fable: { utilization: 0.05, resets_at: 1787371200 },
        },
      }),
      run: async () => {},
    };

    await runClaudeCli({
      parseCliArgs: () => ({ configPath: "test" }),
      loadConfig: () => ({ ...config }),
      createServerLink: (_url, _agentId, options) => {
        queueMicrotask(() => options.onPersonaPrompt?.("system prompt"));
        return link as never;
      },
      createHost: () => host as never,
      buildMcpServer: (actualInterAgent, claudeOnly) => {
        whoamiHandler = kaoiroToolDescriptors(actualInterAgent)
          .find((descriptor) => descriptor.name === "whoami")!.handler!;
        return buildKaoiroMcpServer(actualInterAgent, claudeOnly);
      },
    });

    const result = await whoamiHandler({});
    expect(JSON.parse(result.content[0]!.text).rate_limits).toEqual({
      seven_day: { utilization: 0.25, resets_at: 1787371200 },
      seven_day_fable: { utilization: 0.05, resets_at: 1787371200 },
    });
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({
      build: {
        revision: buildArtifact.revision,
        dirty: buildArtifact.dirty,
        version: buildArtifact.version,
        channel: buildArtifact.channel,
      },
      rate_limits: {
        seven_day: { utilization: 0.25, resets_at: 1787371200 },
      },
    });
  });

  it("actual composition passes the loaded build identity to ServerLink", async () => {
    let linkOptions!: Record<string, unknown>;
    const link = { deliveryModes: () => undefined,
      close: () => {},
      currentSessionId: () => null,
      send: () => {},
    };
    const host = { canPushLiveInput: () => false, canFoldLiveInput: () => false,
      state: "idle",
      statusExtSnapshot: () => ({}),
      statusSnapshot: () => ({
        agent_id: config.agent_id,
        persona: config.persona,
        state: "idle" as const,
      }),
      run: async () => {},
    };
    const buildInfo = {
      revision: "0123456789012345678901234567890123456789",
      dirty: false,
      version: "2026.9.0",
      channel: "release" as const,
    };

    await runClaudeCli({
      parseCliArgs: () => ({ configPath: "test" }),
      loadConfig: () => ({ ...config }),
      loadWrapperBuildInfo: () => buildInfo,
      createServerLink: (_url, _agentId, options) => {
        linkOptions = options as unknown as Record<string, unknown>;
        queueMicrotask(() => options.onPersonaPrompt?.("system prompt"));
        return link as never;
      },
      createHost: () => host as never,
    });

    expect(linkOptions.buildInfo).toEqual(buildInfo);
  });
});

it("actual Claude CLI forwards the live join generation to the acceptance sink", async () => {
  let interAgent!: import("@kaoiro/agent-common").InterAgentTool;
  let generation = 7;
  const seen: Array<number | undefined> = [];
  await runClaudeCli({
    parseCliArgs: () => ({ configPath: "test" }),
    loadConfig: () => ({ ...config }),
    createServerLink: (_url, _id, options) => {
      queueMicrotask(() => { options.onReplyBasisMode?.("v1"); options.onPersonaPrompt?.("system prompt"); });
      return { deliveryModes: () => undefined, send() {}, close() {}, currentSessionId: () => null,
        replyBasisGeneration: () => generation,
        sendInterAgent: async (_envelope: unknown, bound?: number) => {
          seen.push(bound); return { kind: "accepted", stamp: null };
        },
      } as never;
    },
    createHost: () => ({ canPushLiveInput: () => false, canFoldLiveInput: () => false, state: "idle", statusExtSnapshot: () => ({}), run: async () => {} }) as never,
    buildMcpServer: (actual, extras) => { interAgent = actual; return buildKaoiroMcpServer(actual, extras); },
  });
  interAgent.beginReplyInput("T");
  const send = () => interAgent.invoke({ to: "peer", conversation_id: "cid", kind: "response", body: "reply" }, { origin: { token: "T" } });
  expect((await send()).isError).toBeUndefined();
  generation = 11;
  expect((await send()).isError).toBeUndefined();
  expect(seen).toEqual([7, 11]);
  interAgent.endReplyInput("T");
});

it("whoami uses current directory names and never stale config across rename or unavailability", async () => {
  let handler!: NonNullable<ToolDescriptor["handler"]>;
  let name: string | undefined = "Original";
  const local = { ...config, display_name: "Stale config" };
  const link = { deliveryModes: () => undefined, close() {}, send() {}, currentSessionId: () => null,
    reportDisconnectIntent: async () => true,
    requestSelfIdentity: async () => name === undefined ? null : { agent_id: config.agent_id, display_name: name },
  };
  const host = { canPushLiveInput: () => false, canFoldLiveInput: () => false, state: "idle", statusExtSnapshot: () => ({}),
    statusSnapshot: () => ({ agent_id: config.agent_id, persona: config.persona, state: "idle" as const }),
    run: async () => {
      const read = async () => JSON.parse((await handler({})).content[0]!.text);
      expectWhoamiDirectoryName(await read(), "Original", config.persona, "claude-code/initial");
      name = "Renamed";
      expectWhoamiDirectoryName(await read(), "Renamed", config.persona, "claude-code/renamed");
      name = undefined;
      expectWhoamiDirectoryNameUnavailable(await read(), "claude-code/unavailable");
      expect(local.display_name).toBe("Stale config");
    },
  };
  await runClaudeCli({
    parseCliArgs: () => ({ configPath: "fixture" }), loadConfig: () => local,
    createServerLink: (_url, _id, options) => { queueMicrotask(() => options.onPersonaPrompt?.("Fixture")); return link as never; },
    createHost: () => host as never,
    buildMcpServer: (actual, extras) => { handler = kaoiroToolDescriptors(actual).find(x => x.name === "whoami")!.handler!; return buildKaoiroMcpServer(actual, extras); },
  });
});
