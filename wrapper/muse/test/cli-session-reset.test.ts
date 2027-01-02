import "../../../scripts/test/fixtures/test-isolation.mjs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import type { ServerLink, ServerLinkOptions } from "@kaoiro/wrapper-core";
import type { Envelope, ToolDescriptor } from "@kaoiro/agent-common";
import { runMuseCli } from "../src/cli.js";
import { MuseHost } from "../src/host.js";
import { expectLinkToolsReachLink, linkToolStubs } from "../../agent-common/test/link_tool_contract.js";
import {
  expectHttpAssignments, expectSheetTools, SHEET_TOOLS, sheetLink,
} from "../../agent-common/test/state_sheet_contract.js";

it.each([
  ["new", "allow", "end", 1],
  ["clear", "allow", "end", 1],
  ["new", "deny", "end", 0],
  ["new", "allow", "cancel", 0],
  ["new", "allow", "fail", 0],
  ["new", "none", "end", 0],
])("reset %s with %s and %s dispatches %i times", async (
  mode, answer, end, count,
) => {
  const root = mkdtempSync(join(tmpdir(), "muse-reset-cli-"));
  const envelopes: Envelope[] = [];
  const resets: string[] = [];
  const timeline: string[] = [];
  let host!: MuseHost;
  let tools: ToolDescriptor[] = [];
  const linkTools = linkToolStubs();
  const sheets = sheetLink(mode === "clear", mode === "clear", mode === "clear");
  const work = runMuseCli({
    parseCliArgs: () => ({ configPath: "unused" }),
    loadConfig: () => ({ agent_id: "muse-test", server_url: "ws://localhost",
      persona: { id: "p", name: "P", sprite_set: "p" }, display_name: "P",
      ...(answer === "none" ? { permission_timeout_ms: 100 } : {}) }),
    loadWrapperBuildInfo: () => ({ revision: "unknown", dirty: false,
      built_at: "unknown", version: "unknown", channel: "dev" }),
    createServerLink: (_url, _id, options: ServerLinkOptions) => {
      expect(options.stateSheet).toBe("v1");
      expect(options.panels).toBe("v1");
      expect(options.panelCatalog).toBe("v2");
      expect(options.sheetMatter).toBe("v1");
      queueMicrotask(() => options.onPersonaPrompt?.("persona"));
      return {
        ...linkTools,
        ...sheets,
        send: (e: Envelope) => {
          envelopes.push(e);
          timeline.push(e.type);
          if (e.type === "permission_request" && answer !== "none") {
            queueMicrotask(() => options.onPermissionDecision?.({
              request_id: String(e.payload.request_id),
              allow: answer === "allow",
            }));
          }
        },
        requestSessionReset: async (value: string) => {
          timeline.push("reset");
          resets.push(value);
          return { requestId: "reset-1" };
        },
        conversationToolsUnavailable: () => undefined,
        requestConversationClose: async () => {
          throw new Error("denied tool sent a close");
        },
        close() {}, setSessionId() {}, reportDisconnectIntent: async () => {},
      } as unknown as ServerLink;
    },
    createHost: options => {
      tools = options.toolDescriptors ?? [];
      return new MuseHost({ ...options, cwd: root,
      executable: fileURLToPath(
        new URL("./fixtures/muse.mjs", import.meta.url)),
      env: { ...process.env, HOME: root,
          XDG_CONFIG_HOME: join(root, "config") } });
    },
    onHostCreated: value => { host = value; },
  });
  try {
    await vi.waitFor(() => expect(host?.state).toBe("waiting_input"),
      { timeout: 5_000 });
    expect(host.statusExtSnapshot().session_capabilities).toMatchObject({
      supports_session_reset: true, session_reset_modes: ["new", "clear"],
    });
    // One row negotiated the state sheet; the approval count below covers it.
    expect(tools.map(d => d.name).filter(name => SHEET_TOOLS.includes(name)))
      .toEqual(mode === "clear" ? SHEET_TOOLS : []);
    // Issue 1597: one row checks the link bindings on the live CLI.
    if (mode === "clear") {
      await expectSheetTools(sheets, tools, (name, args) =>
        tools.find(d => d.name === name)!.handler(args));
      await expectHttpAssignments(sheets, tools);
      await expectLinkToolsReachLink(linkTools, tools, tools.map(d => d.name), true);
    }
    const checkClose = mode === "new" && answer === "deny";
    if (checkClose) {
      expect(tools.filter(d => d.name === "list_conversations")).toHaveLength(1);
      const close = tools.filter(d => d.name === "close_conversation");
      expect(close).toHaveLength(1);
      const result = await close[0]!.handler({ conversation_id: "cid" }, {
        signal: new AbortController().signal,
      });
      expect(result.isError).toBe(true);
      expect(envelopes.find(e => e.type === "permission_request")?.payload.tool_name)
        .toBe("mcp__kaoiro__close_conversation");
    }
    await host.send(`reset:${mode}:${end}`).catch(() => {});
    if (count) await vi.waitFor(() => expect(resets).toHaveLength(count));
    else await new Promise(resolve => setTimeout(resolve, 250));
    expect(resets).toHaveLength(count);
    if (count) {
      expect(resets).toEqual([mode]);
      expect(timeline.indexOf("result")).toBeGreaterThanOrEqual(0);
      expect(timeline.indexOf("result"))
        .toBeLessThan(timeline.indexOf("reset"));
    }
    expect(envelopes.filter(e => e.type === "permission_request"))
      .toHaveLength(checkClose ? 2 : 1);
  } finally {
    host?.close();
    await work;
    rmSync(root, { recursive: true, force: true });
  }
}, 15_000);
