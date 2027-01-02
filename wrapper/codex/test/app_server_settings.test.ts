import "../../../scripts/test/fixtures/test-isolation.mjs";
import { expect, it, vi } from "vitest";
import { appServerTurnSettings, questionServerChoice } from "../src/app_server_settings.js";
import { AppServerConnectionError, AppServerRpcError } from "../src/app_server_rpc.js";

it("samples changed config on every reset and preserves an explicit effort without reading defaults", async () => {
  const request = vi.fn().mockResolvedValueOnce({ config: { model_reasoning_effort: "medium" } })
    .mockResolvedValueOnce({ config: { model_reasoning_effort: "low" } });
  const settings = { model: "target", resetEffort: true };
  expect(await appServerTurnSettings(settings, request)).toEqual({ model: "target", effort: "medium" });
  expect(await appServerTurnSettings(settings, request)).toEqual({ model: "target", effort: "low" });
  expect(await appServerTurnSettings({ model: "target", effort: "high" }, request)).toEqual({ model: "target", effort: "high" });
  expect(request).toHaveBeenCalledTimes(2);
});

it("uses the target model from later catalog pages, not the current or default model", async () => {
  const request = vi.fn().mockResolvedValueOnce({ config: {} })
    .mockResolvedValueOnce({ data: [{ model: "current", defaultReasoningEffort: "high" }], nextCursor: "page-2" })
    .mockResolvedValueOnce({ data: [{ model: "target", defaultReasoningEffort: "low" }], nextCursor: null });
  expect(await appServerTurnSettings({ model: "target", resetEffort: true }, request)).toEqual({ model: "target", effort: "low" });
  expect(request).toHaveBeenLastCalledWith("model/list", { includeHidden: true, cursor: "page-2" });
});

it.each([
  [{ config: null }], [{ config: { model_reasoning_effort: 1 } }], [{ config: { model_reasoning_effort: "" } }],
  [{ config: {} }, { data: [], nextCursor: null }],
  [{ config: {} }, { data: [{ model: "target" }], nextCursor: null }],
  [{ config: {} }, { data: null }],
  [{ config: {} }, { data: [], nextCursor: "loop" }, { data: [], nextCursor: "loop" }],
].map(responses => ({ responses })))("rejects unavailable or malformed defaults without inventing an effort (%j)", async ({ responses }) => {
  let index = 0;
  const request = vi.fn(async () => responses[index++]);
  await expect(appServerTurnSettings({ model: "target", resetEffort: true }, request)).rejects.toMatchObject({ reason: "default_effort_unavailable" });
  expect(request).toHaveBeenCalledTimes(responses.length);
});

it("bounds a catalog whose cursor never ends", async () => {
  let pages = 0;
  const request = vi.fn(async method => method === "config/read" ? { config: {} } : { data: [], nextCursor: String(++pages) });
  await expect(appServerTurnSettings({ model: "target", resetEffort: true }, request)).rejects.toMatchObject({ reason: "default_effort_unavailable" });
  expect(pages).toBe(100);
});

it("uses a closed reason for RPC rejection but preserves connection failures", async () => {
  const request = vi.fn().mockRejectedValueOnce(new AppServerRpcError(-32600, "private vendor message"));
  await expect(appServerTurnSettings({ model: "target", resetEffort: true }, request)).rejects.toMatchObject({ message: "App-server settings rejected: default_effort_unavailable" });
  const failure = new AppServerConnectionError("closed");request.mockRejectedValueOnce(failure);
  await expect(appServerTurnSettings({ model: "target", resetEffort: true }, request)).rejects.toBe(failure);
});

it.each([
  { permission: null }, { effort: null }, { effort: "" }, { model: "" }, { cwd: "relative" }, { resetEffort: true },
  { model: "target", effort: "high", resetEffort: true }, { resetEffort: "yes" },
  { permission: { sandbox: "future", networkAccess: false } },
  { permission: { sandbox: "workspace-write", networkAccess: "yes" } },
])("rejects invalid settings before any RPC (%j)", async settings => {
  const request = vi.fn();
  await expect(appServerTurnSettings(settings as never, request)).rejects.toMatchObject({ reason: "invalid_settings" });
  expect(request).not.toHaveBeenCalled();
});

it.each([
  ["read-only", true, { type: "readOnly", networkAccess: false }],
  ["workspace-write", true, { type: "workspaceWrite", networkAccess: true }],
  ["danger-full-access", false, { type: "dangerFullAccess" }],
] as const)("maps %s without widening its effective network policy", async (sandbox, networkAccess, sandboxPolicy) => {
  expect(await appServerTurnSettings({ permission: { sandbox, networkAccess } }, vi.fn())).toEqual({ sandboxPolicy });
});

it("keeps explicit intent across model changes and resolves only reset or default intent", async () => {
  const { appServerSettingsForAttempt: prepare, appServerSettingsAfterSuccess: commit, successfulResetEffort } = await import("../src/app_server_settings.js");
  const baseline = { model: "old", effort: "high", effortIntent: "explicit" as const };
  const pending = { model: "new", effort: null, effortReset: false };
  expect(prepare(baseline, pending)).toEqual({ model: "new", effort: "high" });
  expect(prepare(baseline, { ...pending, effort: "medium", effortReset: true })).toEqual({ model: "new", effort: "medium" });
  expect(prepare(baseline, { ...pending, effortReset: true })).toEqual({ model: "new", resetEffort: true });
  expect(prepare({ ...baseline, effortIntent: "default" }, pending)).toEqual({ model: "new", resetEffort: true });
  expect(prepare({ ...baseline, effortIntent: "default" }, { ...pending, model: null })).toEqual({});
  expect(commit(baseline, pending, { model: "new", effort: "high" })).toEqual({ ...baseline, model: "new" });
  expect(commit(baseline, { ...pending, effortReset: true }, { model: "new", effort: "medium" })).toEqual({ model: "new", effort: "medium", effortIntent: "default" });
  expect(successfulResetEffort("medium", "low")).toBe("medium");
  expect(successfulResetEffort(undefined, "low")).toBe("low");
  expect(successfulResetEffort(undefined, null)).toBeNull();
});

it("resends the successful baseline on rollback and resamples default intent", async () => {
  const { appServerSettingsForAttempt: prepare, appServerSettingsAfterSuccess: commit } = await import("../src/app_server_settings.js");
  const baseline = { model: "good", effort: "high", effortIntent: "explicit" as const };
  const pending = { model: null, effort: null, effortReset: false };
  expect(prepare(baseline, pending, true)).toEqual({ model: "good", effort: "high" });
  const defaults = { ...baseline, effortIntent: "default" as const };
  expect(prepare(defaults, pending, true)).toEqual({ model: "good", resetEffort: true });
  expect(commit(defaults, pending, { model: "good", effort: "medium" }, true)).toEqual({ ...defaults, effort: "medium" });
  for (const unknown of [null, { ...baseline, model: "" }, { ...baseline, effort: null }]) {
    expect(() => prepare(unknown, pending, true)).toThrow(expect.objectContaining({ reason: "default_effort_unavailable" }));
  }
  expect(() => commit(defaults, { ...pending, model: "new" }, {})).toThrow(expect.objectContaining({ reason: "default_effort_unavailable" }));
});

const ASK = "ask_user_question", prompt = { tools: { [ASK]: { approval_mode: "prompt" } } };
const servers = (kaoiro: object, own: object) => ({ config: { mcp_servers: {
  kaoiro: { enabled: true, ...kaoiro }, kaoiro__ask: { enabled: true, ...own },
} } });

it.each<[string, object, object, object]>([
  ["nothing", {}, {}, {}],
  ["other tools only", { enabled_tools: [ASK], disabled_tools: ["whoami"], tools: { whoami: { approval_mode: "prompt" } } }, {}, {}],
  ["the server off", { enabled: false }, {}, { enabled: false }],
  ["a list of enabled tools without it", { enabled_tools: ["whoami"] }, {}, { enabled: false }],
  ["it among the disabled tools", { disabled_tools: ["whoami", ASK] }, { disabled_tools: [] }, { enabled: false }],
  ["its approval, and only that", { tools: { [ASK]: { approval_mode: "prompt", output_token_limit: 9 } } }, {}, prompt],
  ["its approval, beside another field of the new name", prompt, { tools: { [ASK]: { output_token_limit: 9 } } }, prompt],
  ["its approval, which the new name sets too", prompt, { tools: { [ASK]: { approval_mode: "approve" } } }, {}],
])("the server of the question takes over what the entry kaoiro says: %s", async (_name, kaoiro, own, choice) => {
  const request = vi.fn().mockResolvedValue(servers(kaoiro, own));
  await expect(questionServerChoice(request, "/work")).resolves.toEqual(choice);
  expect(request.mock.calls).toEqual([["config/read", { cwd: "/work", includeLayers: false }]]);
});

it.each([
  null, { config: null }, { config: {} }, { config: { mcp_servers: { kaoiro: { enabled: true } } } },
  { config: { mcp_servers: { kaoiro__ask: { enabled: true } } } }, servers({ enabled: undefined }, {}),
  servers({ enabled_tools: ASK }, {}), servers({ disabled_tools: ASK }, {}), servers({ tools: ASK }, {}),
  servers({ tools: { [ASK]: "prompt" } }, {}), servers({}, { tools: ASK }),
  servers({ tools: { [ASK]: null } }, {}), servers(prompt, { tools: { [ASK]: null } }),
  servers({ tools: { [ASK]: { approval_mode: null } } }, {}), servers(prompt, { tools: { [ASK]: { approval_mode: null } } }),
])("does not take an answer that it cannot read for an empty one: %j", async response => {
  await expect(questionServerChoice(async () => response)).rejects.toThrow("Could not read the Codex config");
});

it("says that the config was the reason, and keeps what the failure was", async () => {
  const refused = new AppServerRpcError(-32600, "invalid transport", undefined, "config/read");
  await expect(questionServerChoice(async () => { throw refused; })).rejects.toMatchObject({
    name: "AppServerRpcError", code: -32600, method: "config/read",
    message: "Could not read the Codex config for the question tool: invalid transport",
  });
  const gone = new AppServerConnectionError("gone");
  await expect(questionServerChoice(async () => { throw gone; })).rejects.toBe(gone);
});
