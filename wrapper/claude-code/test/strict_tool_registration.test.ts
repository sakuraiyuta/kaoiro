import "../../../scripts/test/fixtures/test-isolation.mjs";
import { expect, it, vi } from "vitest";
import { sheetLink } from "../../agent-common/test/state_sheet_contract.js";
import { runClaudeCli } from "../src/cli.js";

const instance = vi.hoisted(() => ({ value: undefined as object | undefined }));
vi.mock("@anthropic-ai/claude-agent-sdk", async original => ({
  ...await original<object>(),
  createSdkMcpServer: () => ({ type: "sdk", name: "kaoiro", instance: instance.value }),
}));

// Strict tools need the server instance behind the SDK configuration. An SDK
// that no longer has it must stop the start, not lose the tools.
it.each([["missing", undefined], ["without registerTool", {}]])(
  "fails to start when the SDK server instance is %s", async (_name, value) => {
    instance.value = value;
    const createHost = vi.fn();
    const start = (sheets: boolean) => runClaudeCli({
      parseCliArgs: () => ({ configPath: "test" }),
      loadConfig: () => ({
        agent_id: "self.agent", display_name: "P", server_url: "ws://localhost:4000/wrapper",
        persona: { id: "p", name: "P", sprite_set: "p" },
      }),
      createServerLink: (_url, _agentId, options) => {
        queueMicrotask(() => options.onPersonaPrompt?.("system prompt"));
        return { ...sheetLink(sheets), close: () => {}, send: () => {},
          currentSessionId: () => null } as never;
      },
      createHost,
    });
    await expect(start(true)).rejects.toThrow(/registerTool/);
    expect(createHost).not.toHaveBeenCalled();
  },
);
