import "../../../scripts/test/fixtures/test-isolation.mjs";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync }
  from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { PermissionRuleValue, PermissionUpdate }
  from "@anthropic-ai/claude-agent-sdk";
import { historyLine, offerFor, sessionUpdate } from "../src/remember.js";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "offer-")));
const users = join(root, "users"), home = join(users, "test");
const links = join(root, "links"), alias = join(links, "test");
const other = join(root, "other"), stuff = join(root, "stuff");
beforeAll(() => {
  mkdirSync(home, { recursive: true });
  mkdirSync(links);
  mkdirSync(stuff);
  symlinkSync(home, alias);
  symlinkSync(home, other);
  symlinkSync("/", join(root, "root"));
  vi.stubEnv("HOME", alias);
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true });
});

const bash = (ruleContent: string) => ({ toolName: "Bash", ruleContent });
const read = (path: string) => ({
  toolName: "Read", ruleContent: "/" + path + "/**" });
const add = (...rules: PermissionRuleValue[]): PermissionUpdate => ({
  type: "addRules", behavior: "allow", destination: "localSettings", rules,
});
const command = "npm run build", prefix = bash("npm run *");
const suggestions = [add(prefix)];
type Row = [string, string, Record<string, unknown>,
  Parameters<typeof offerFor>[2], unknown?];
const shell = (cmd: string, text: string, match?: "exact" | "prefix"): Row =>
  [cmd + " / " + text, "Bash", { command: cmd },
    { suggestions: [add(bash(text))] },
    match && [{ tool: "Bash", match,
      value: match === "exact" ? text : text.slice(0, -2) }]];
const search = { toolName: "WebSearch" };
const reset = "mcp__kaoiro__request_session_reset";
const unsupported = [reset, "mcp__other__tool", "Edit", "Write"];
const rows: Row[] = [
  shell(" node s.js ", "node s.js", "exact"),
  shell("git push * topic", "git push *", "prefix"),
  shell(command, "npm run *", "prefix"),
  shell(command, "npm run*"), shell(command, "npm run  *"),
  shell(command, " *"), shell(command, "n*m *"), shell(command, "npm"),
  shell("python3 <<EOF\nprint(1)\nEOF", "python3"),
  ...["node s*.js", "node s.js *", "npm run *", "node", "bash -s",
    "A=1 bash", "A+=1 bash", 'A="x y" bash', "node '-'", "bash '-s'", 'node "-" a',
    "node \\- a", "bash ''",
    "python3 - arg", "node a\nx", "node a\u200bx", "node a\u2028x",
    "node a\u2029x", "node " + "x".repeat(496)].map(c => shell(c, c)),
  shell("node " + "x".repeat(495), "node " + "x".repeat(495), "exact"),
  ["absent", "Bash", { command }, {}],
  ["empty", "Bash", {}, { suggestions: [] }],
  ["empty update", "Bash", {}, { suggestions: [add()] }],
  ["suppress", "Bash", { command }, { suggestions,
    suppressAlwaysAllowRule: true }],
  ["auto", "Bash", { command }, { suggestions, autoModeUnchecked: true }],
  ["default no", "Bash", { command }, { suggestions, defaultToNo: true }],
  ["ask", "Bash", { command }, { suggestions,
    matchedAskRule: { source: "userSettings", toolName: "Bash" } }],
  ["sandbox", "Bash", { command,
    dangerouslyDisableSandbox: true }, { suggestions }],
  ["size", "Bash", { command, extra: "x".repeat(16384) }, { suggestions }],
  ["missing text", "Bash", { command },
    { suggestions: [add({ toolName: "Bash" })] }],
  ["missing command", "Bash", {}, { suggestions }],
  ["mode", "Bash", { command }, { suggestions: [...suggestions, {
    type: "setMode", mode: "acceptEdits", destination: "session" }] }],
  ["replace", "Bash", { command }, { suggestions: [{ type: "replaceRules",
    rules: [prefix], behavior: "allow", destination: "session" }] }],
  ["deny", "Bash", { command }, { suggestions: [{ type: "addRules",
    rules: [prefix], behavior: "deny", destination: "session" }] }],
  ["six", "Bash", { command }, { suggestions: [add(prefix),
    add(...Array(5).fill(prefix))] }],
  ["offer bytes", "Bash", { command }, { suggestions: [
    add(...Array(3).fill(bash("字".repeat(300) + " *")))] }],
  ["all or none", "Bash", { command }, { suggestions: [add(prefix, search)] }],
  ["monitor", "Monitor", { command },
    { suggestions: [add(prefix, read(stuff))] },
    [{ tool: "Bash", match: "prefix", value: "npm run" },
      { tool: "Read", match: "directory", value: stuff }]],
  ["read", "Read", {}, { suggestions: [add(read(stuff))] },
    [{ tool: "Read", match: "directory", value: stuff }]],
  ...["/", home, users, alias, links, other, join(root, "root"),
    stuff + "/", "/a/../b", "/a\\b", "/a*", "/a?", "/a[b]", "/a{b}"]
    .map(path =>
    [path, "Read", {}, { suggestions: [add(read(path))] }] as Row),
  ["read glob", "Read", {}, { suggestions: [add({ toolName: "Read",
    ruleContent: "//folder/*" })] }],
  ["relative", "Read", {}, { suggestions: [add(read("stuff"))] }],
  ["search", "WebSearch", {}, { suggestions: [add(search)] },
    [{ tool: "WebSearch", match: "any" }]],
  ["search content", "WebSearch", {}, { suggestions: [add({ ...search,
    ruleContent: "q" })] }],
  ["fetch", "WebFetch", {}, { suggestions: [add({ toolName: "WebFetch",
    ruleContent: "domain:a-1.test" })] },
    [{ tool: "WebFetch", match: "domain", value: "a-1.test" }]],
  ["host glob", "WebFetch", {}, { suggestions: [add({ toolName: "WebFetch",
    ruleContent: "domain:*.test" })] }],
  ["search request", "Read", {}, { suggestions: [add(search)] }],
  ["search rule", "WebSearch", {}, { suggestions: [add({ toolName: reset })] }],
  ["fetch request", "Read", {}, { suggestions: [add({ toolName: "WebFetch",
    ruleContent: "domain:test" })] }],
  ["fetch rule", "WebFetch", {}, { suggestions: [add(bash("domain:test"))] }],
  ["read rule", "Read", {}, { suggestions: [add(bash("//stuff/**"))] }],
  ["wrong request", "Read", { command }, { suggestions }],
  ["write", "Write", {}, { suggestions: [add(read("/a"))] }],
  ...unsupported.map(toolName => [toolName, toolName, {},
    { suggestions: [add({ toolName, ruleContent: command })] }] as Row),
  ["foreign rule", "Bash", { command }, { suggestions: [add({
    toolName: reset, ruleContent: command })] }],
];
it.each(rows)("describes the complete suggestion or none: %s",
  (_, tool, input, options, expected) => {
    expect(offerFor(tool, input, options)?.public.allows).toEqual(expected);
  });

it("makes no offer for a directory that cannot be resolved", () => {
  expect(() => offerFor("Read", {},
    { suggestions: [add(read(join(root, "missing")))] })).toThrow();
});
it.each(unsupported)("independently rejects %s at application", toolName => {
  expect(() => sessionUpdate([prefix, { toolName,
    ruleContent: command }])).toThrow();
});
it.each(["Bash", "Read", "WebFetch"])(
  "rejects an unrestricted %s at application", toolName => {
    expect(() => sessionUpdate([{ toolName }])).toThrow();
    expect(() => sessionUpdate([{ toolName, ruleContent: "" }])).toThrow();
  });
it("keeps values out of the history line", () => {
  expect(historyLine([prefix, read("/marker"), prefix])).toBe(
    "Permission for the rest of this session was chosen: " +
      "commands, reading files",
  );
});
it.each(["userSettings", "projectSettings", "localSettings", "session",
  "cliArg"] as const)(
  "rebuilds %s as session only", destination => {
    const offer = offerFor("Bash", { command }, { suggestions: [
      { ...add({ ...prefix, extra: "marker" } as PermissionRuleValue),
        destination }] });
    expect(sessionUpdate(offer!.rules)).toStrictEqual({ type: "addRules",
      behavior: "allow", destination: "session", rules: [prefix] });
  });
