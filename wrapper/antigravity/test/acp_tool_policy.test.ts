import "../../../scripts/test/fixtures/test-isolation.mjs";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PermissionBroker, type Envelope } from "@kaoiro/agent-common";
import { AcpToolPolicy, type AntigravityLaunchConfig, type HookToolCall } from "../src/gate.js";

type Sandbox = NonNullable<AntigravityLaunchConfig["sandbox"]>;
type Approval = NonNullable<AntigravityLaunchConfig["approval"]>;
const APPROVALS: readonly Approval[] = ["untrusted", "on-request", "local", "on-failure", "never"];
const UNKNOWN_CALL = { name: "unclassified_test_tool", args: {} };

let root: string;
let cwd: string;
let customizationDir: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "agy-acp-policy-test-"));
  cwd = join(root, "workspace");
  customizationDir = join(root, "custom");
  mkdirSync(join(cwd, ".git"), { recursive: true });
  mkdirSync(customizationDir);
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

function config(sandbox: Sandbox, approval: Approval, network: boolean): AntigravityLaunchConfig {
  return {
    agent_id: "a1",
    persona: { id: "momo", name: "もも", sprite_set: "momo" },
    display_name: "もも",
    server_url: "ws://localhost:4000",
    sandbox,
    approval,
    network_access: network,
  };
}

function policy(sandbox: Sandbox, approval: Approval, network: boolean, broker?: PermissionBroker): AcpToolPolicy {
  const launch = config(sandbox, approval, network);
  return new AcpToolPolicy({
    config: launch,
    cwd,
    customizationDir,
    kaoiroToolNames: () => new Set(["whoami"]),
    broker: broker ?? new PermissionBroker({ config: launch, send: () => {} }),
  });
}

/** One representative call per row of the design's section 4.2 table. */
function calls(): Record<string, HookToolCall> {
  return {
    read: { name: "read_file", args: { Path: join(cwd, "a.txt") } },
    readTask: { name: "manage_task", args: { Action: "status" } },
    writeIn: { name: "write_file", args: { Path: join(cwd, "a.txt"), Content: "x" } },
    writeOut: { name: "write_file", args: { Path: join(root, "out.txt"), Content: "x" } },
    writeGit: { name: "write_file", args: { Path: join(cwd, ".git", "config"), Content: "x" } },
    shell: { name: "run_command", args: { CommandLine: "make deploy", Cwd: "/" } },
    shellLocal: { name: "run_command", args: { CommandLine: "ls", Cwd: cwd } },
    bypass: { name: "run_command", args: { CommandLine: "make deploy", BypassSandbox: true } },
    network: { name: "search_web", args: { query: "kaoiro" } },
    // No Role: not an admitted shape, so the cell is the shell column's own.
    subagent: { name: "invoke_subagent", args: { TypeName: "helper", Prompt: "p" } },
    unknown: UNKNOWN_CALL,
    otherMcp: { name: "mcp_other_tool", args: {} },
    unregisteredKaoiro: { name: "mcp_kaoiro_nosuch", args: {} },
    kaoiro: { name: "mcp_kaoiro_whoami", args: {} },
    internal: { name: "send_message", args: { Recipient: "x" } },
  };
}

/** Expected letter per approval, in the order of APPROVALS: A allow, Q ask,
 *  D deny. Written from the design table, not derived from the code. */
const EXPECTED: Record<string, Record<string, string>> = {
  "read-only/off": {
    read: "AAAAA", readTask: "AAAAA", writeIn: "DDDDD", writeOut: "DDDDD", writeGit: "DDDDD",
    shell: "DDDDD", shellLocal: "DDDDD", bypass: "DDDDD", network: "DDDDD", subagent: "DDDDD",
    unknown: "DDDDD", otherMcp: "DDDDD", unregisteredKaoiro: "DDDDD", kaoiro: "AAAAA", internal: "DDDDD",
  },
  "read-only/on": {
    read: "AAAAA", readTask: "AAAAA", writeIn: "DDDDD", writeOut: "DDDDD", writeGit: "DDDDD",
    shell: "DDDDD", shellLocal: "DDDDD", bypass: "DDDDD", network: "DDDDD", subagent: "DDDDD",
    unknown: "DDDDD", otherMcp: "DDDDD", unregisteredKaoiro: "DDDDD", kaoiro: "AAAAA", internal: "DDDDD",
  },
  "workspace-write/off": {
    read: "AAAAA", readTask: "AAAAA", writeIn: "QAAAA", writeOut: "DDDDD", writeGit: "QAQAA",
    shell: "DDDDD", shellLocal: "DDDDD", bypass: "DDDDD", network: "DDDDD", subagent: "DDDDD",
    unknown: "QQQQD", otherMcp: "QQQQD", unregisteredKaoiro: "QQQQD", kaoiro: "AAAAA", internal: "DDDDD",
  },
  "workspace-write/on": {
    read: "AAAAA", readTask: "AAAAA", writeIn: "QAAAA", writeOut: "DDDDD", writeGit: "QAQAA",
    shell: "QQQQD", shellLocal: "QQQQD", bypass: "DDDDD", network: "QQQQD", subagent: "QQQQD",
    unknown: "QQQQD", otherMcp: "QQQQD", unregisteredKaoiro: "QQQQD", kaoiro: "AAAAA", internal: "DDDDD",
  },
  "danger-full-access/off": {
    read: "AAAAA", readTask: "AAAAA", writeIn: "QAAAA", writeOut: "QAAAA", writeGit: "QAQAA",
    shell: "QQQQA", shellLocal: "QQAQA", bypass: "QQQQA", network: "QQQQA", subagent: "QQQQA",
    unknown: "QQQQD", otherMcp: "QQQQD", unregisteredKaoiro: "QQQQD", kaoiro: "AAAAA", internal: "DDDDD",
  },
  "danger-full-access/on": {
    read: "AAAAA", readTask: "AAAAA", writeIn: "QAAAA", writeOut: "QAAAA", writeGit: "QAQAA",
    shell: "QQQQA", shellLocal: "QQAQA", bypass: "QQQQA", network: "QQQQA", subagent: "QQQQA",
    unknown: "QQQQD", otherMcp: "QQQQD", unregisteredKaoiro: "QQQQD", kaoiro: "AAAAA", internal: "DDDDD",
  },
};

const LETTER = { allow: "A", ask: "Q", deny: "D" } as const;

describe("AcpToolPolicy: the section 4.2 cells", () => {
  for (const [key, rows] of Object.entries(EXPECTED)) {
    const [sandbox, net] = key.split("/") as [Sandbox, "on" | "off"];
    it(`${key}: every class and approval`, () => {
      const actual: Record<string, string> = {};
      for (const [row, call] of Object.entries(calls())) {
        actual[row] = APPROVALS.map((approval) => LETTER[policy(sandbox, approval, net === "on").evaluate(call).decision]).join("");
      }
      expect(actual).toEqual(rows);
    });
  }
});

describe("AcpToolPolicy: evaluation order and reasons", () => {
  const bypassDenied = {
    decision: "deny",
    reason: "kaoiro: running outside the sandbox is not allowed in workspace-write",
  };
  const run = (value: unknown): HookToolCall => ({
    name: "run_command", args: { CommandLine: "pwd", BypassSandbox: value },
  });

  it("checks only a present BypassSandbox on run_command", () => {
    const gate = policy("workspace-write", "on-request", true);
    expect(gate.evaluate(calls().shell!)).toEqual({ decision: "ask" });
    expect(gate.evaluate({
      name: "send_command_input", args: run(true).args,
    })).toEqual({ decision: "ask" });
    for (const approval of ["on-request", "untrusted", "local"] as const) {
      const eligible = policy("workspace-write", approval, true);
      expect(eligible.evaluate(run(false))).toEqual({ decision: "ask" });
      expect(eligible.evaluate(run(true))).toEqual(bypassDenied);
    }
    for (const malformed of [null, "true", "false", 0, 1, [], {}]) {
      expect(gate.evaluate(run(malformed))).toEqual({
        decision: "deny", reason: "kaoiro: BypassSandbox must be a boolean",
      });
    }
  });

  it("keeps earlier denials and the full-access cell for bypass arguments", () => {
    const cases = [
      [policy("workspace-write", "on-request", false),
        "kaoiro: this tool needs network access in workspace-write"],
      [policy("workspace-write", "never", true),
        "kaoiro: approval policy never denies this tool"],
      [policy("read-only", "on-request", true), "kaoiro: read-only sandbox"],
    ] as const;
    for (const value of [true, false, null]) {
      for (const [gate, reason] of cases) {
        expect(gate.evaluate(run(value))).toEqual({ decision: "deny", reason });
      }
      const gate = policy("workspace-write", "on-request", true);
      const protectedCall = run(value);
      protectedCall.args.Cwd = customizationDir;
      expect(gate.evaluate(protectedCall)).toEqual({
        decision: "deny", reason: "kaoiro: customization directory is protected",
      });
      expect(policy("danger-full-access", "never", true).evaluate(run(value)))
        .toEqual({ decision: "allow" });
    }
  });

  it("denies a malformed read_file before anything else, even where everything else is allowed", () => {
    const gate = policy("danger-full-access", "never", true);
    expect(gate.evaluate({ name: "read_file", args: {} })).toEqual({
      decision: "deny", reason: "kaoiro: read_file argument is missing or malformed",
    });
    expect(gate.evaluate({ name: "read_file", args: { Path: join(cwd, "a"), Extra: 1 } }).decision).toBe("deny");
  });

  it("denies a write without a parseable target: write_file and edit_file take Path", () => {
    const gate = policy("danger-full-access", "never", true);
    const malformed = { decision: "deny", reason: "kaoiro: write target is missing or malformed" };
    expect(gate.evaluate({ name: "write_file", args: { Content: "x" } })).toEqual(malformed);
    expect(gate.evaluate({ name: "edit_file", args: { TargetFile: join(cwd, "a") } })).toEqual(malformed);
    expect(gate.evaluate({ name: "write_file", args: { Path: 7 } })).toEqual(malformed);
    expect(gate.evaluate({ name: "write_file", args: { Path: join(cwd, "a"), AbsolutePath: 7, Content: "x" } })).toEqual(malformed);
    expect(gate.evaluate({ name: "edit_file", args: { Path: join(cwd, "a") } })).toEqual({ decision: "allow" });
  });

  it("decides edit_file with its measured arguments (Path, Replacement, Target) as a write to Path", () => {
    // The argument names and types of the 1.5.14 hook requests in the
    // implementation-review native runs (read-only and workspace-write).
    const edit = (path: string) => ({ name: "edit_file", args: { Path: path, Replacement: "goodbye", Target: "hello" } });
    expect(policy("read-only", "never", false).evaluate(edit(join(cwd, "a.txt")))).toEqual({ decision: "deny", reason: "kaoiro: read-only sandbox" });
    expect(policy("workspace-write", "on-request", false).evaluate(edit(join(cwd, "a.txt")))).toEqual({ decision: "allow" });
    expect(policy("workspace-write", "on-request", false).evaluate(edit(join(root, "outside.txt")))).toEqual({
      decision: "deny", reason: "kaoiro: write is outside the permitted workspace",
    });
    expect(policy("workspace-write", "on-request", false).evaluate({ name: "edit_file", args: { Replacement: "goodbye", Target: "hello" } })).toEqual({
      decision: "deny", reason: "kaoiro: write target is missing or malformed",
    });
  });

  it("protects the customization directory through any path argument, a command's Cwd included", () => {
    const protectedReason = { decision: "deny", reason: "kaoiro: customization directory is protected" };
    const gate = policy("danger-full-access", "never", true);
    expect(gate.evaluate({ name: "run_command", args: { CommandLine: "ls", Cwd: customizationDir } })).toEqual(protectedReason);
    expect(gate.evaluate({ name: "generate_image", args: { Path: join(customizationDir, "x.png") } })).toEqual(protectedReason);
    expect(gate.evaluate({
      name: "update_steps", args: { Path: join(customizationDir, "hooks.json") },
    })).toEqual(protectedReason);
    expect(gate.evaluate({ name: "invoke_subagent", args: { Prompt: `edit ${customizationDir}/.agents/hooks.json`, CommandLine: `cat ${customizationDir}` } }))
      .toEqual(protectedReason);
  });

  it("does not take another prefix of the same length for the kaoiro prefix", () => {
    expect(policy("workspace-write", "on-request", true).evaluate({ name: "mcp_other__whoami", args: {} })).toEqual({ decision: "ask" });
    expect(policy("read-only", "on-request", true).evaluate({ name: "mcp_other__whoami", args: {} })).toEqual({
      decision: "deny", reason: "kaoiro: unclassified tool denied",
    });
  });

  it("uses the local allowlist only for run_command with a command line", () => {
    const gate = policy("danger-full-access", "local", true);
    expect(gate.evaluate({ name: "run_command", args: {} })).toEqual({ decision: "ask" });
    expect(gate.evaluate({ name: "run_command", args: { CommandLine: 7 } })).toEqual({ decision: "ask" });
    expect(gate.evaluate({ name: "send_command_input", args: { CommandLine: "ls" } })).toEqual({ decision: "ask" });
    expect(gate.evaluate({ name: "run_command", args: { CommandLine: "ls" } })).toEqual({ decision: "allow" });
  });

  it("protects the customization directory for reads, writes and commands in every cell", () => {
    const protectedReason = { decision: "deny", reason: "kaoiro: customization directory is protected" };
    for (const sandbox of ["read-only", "workspace-write", "danger-full-access"] as const) {
      const gate = policy(sandbox, "never", true);
      expect(gate.evaluate({ name: "read_file", args: { Path: join(customizationDir, "hooks.json") } })).toEqual(protectedReason);
      expect(gate.evaluate({ name: "run_command", args: { CommandLine: `cat ${customizationDir}/x` } })).toEqual(protectedReason);
    }
    expect(policy("danger-full-access", "never", true).evaluate({
      name: "write_file", args: { Path: join(customizationDir, "x"), Content: "x" },
    })).toEqual(protectedReason);
  });

  it("denies agent-internal tools with their own reason, also where the shell column allows", () => {
    expect(policy("danger-full-access", "never", true).evaluate({ name: "run_workflow", args: {} })).toEqual({
      decision: "deny", reason: "kaoiro: tool is not available through kaoiro",
    });
  });

  it("allows a registered kaoiro tool before the network check and the cell", () => {
    expect(policy("workspace-write", "never", false).evaluate({ name: "mcp_kaoiro_whoami", args: {} })).toEqual({ decision: "allow" });
    expect(policy("read-only", "untrusted", false).evaluate({ name: "mcp_kaoiro_whoami", args: {} })).toEqual({ decision: "allow" });
  });

  it("names the reason for each kind of deny", () => {
    expect(policy("workspace-write", "on-request", false).evaluate(calls().network!)).toEqual({
      decision: "deny", reason: "kaoiro: network access is disabled",
    });
    expect(policy("workspace-write", "on-request", false).evaluate(calls().shell!)).toEqual({
      decision: "deny", reason: "kaoiro: this tool needs network access in workspace-write",
    });
    expect(policy("workspace-write", "never", true).evaluate(calls().shell!)).toEqual({
      decision: "deny", reason: "kaoiro: approval policy never denies this tool",
    });
    expect(policy("workspace-write", "on-request", true).evaluate(calls().writeOut!)).toEqual({
      decision: "deny", reason: "kaoiro: write is outside the permitted workspace",
    });
    expect(policy("read-only", "on-request", true).evaluate(calls().shell!)).toEqual({
      decision: "deny", reason: "kaoiro: read-only sandbox",
    });
    expect(policy("read-only", "on-request", true).evaluate(calls().unknown!)).toEqual({
      decision: "deny", reason: "kaoiro: unclassified tool denied",
    });
  });

  it("does not read Cwd: a command is decided the same wherever it says it runs", () => {
    for (const sandbox of ["workspace-write", "danger-full-access"] as const) {
      for (const approval of APPROVALS) {
        const gate = policy(sandbox, approval, true);
        const inside = gate.evaluate({ name: "run_command", args: { CommandLine: "ls", Cwd: cwd } });
        const outside = gate.evaluate({ name: "run_command", args: { CommandLine: "ls", Cwd: "/" } });
        const none = gate.evaluate({ name: "run_command", args: { CommandLine: "ls" } });
        expect(outside).toEqual(inside);
        expect(none).toEqual(inside);
      }
    }
  });
});

describe("AcpToolPolicy: sub-agent admission (issue 1092)", () => {
  /** Today's letters of the class for every shape, and the letters of an admitted
   *  call, per sandbox and network, in the order of APPROVALS. Written from the
   *  design table. `untrusted` keeps asking (the operator's ruling). */
  const GRID: readonly (readonly [Sandbox, boolean, string, string])[] = [
    ["read-only", false, "DDDDD", "DDDDD"],
    ["read-only", true, "DDDDD", "DDDDD"],
    ["workspace-write", false, "DDDDD", "DDDDD"],
    ["workspace-write", true, "QQQQD", "QAAAD"],
    ["danger-full-access", false, "QQQQA", "QAAAA"],
    ["danger-full-access", true, "QQQQA", "QAAAA"],
  ];
  const letters = (call: HookToolCall, sandbox: Sandbox, network: boolean): string =>
    APPROVALS.map((approval) => LETTER[policy(sandbox, approval, network).evaluate(call).decision]).join("");
  const defineBase = { Name: "helper", Description: "d", SystemPrompt: "s" };
  const invokeBase = { Prompt: "p", TypeName: "helper", Role: "runner" };
  const define = (extra: Record<string, unknown> = {}, drop?: string): HookToolCall => {
    const args: Record<string, unknown> = { ...defineBase, ...extra };
    if (drop !== undefined) delete args[drop];
    return { name: "define_subagent", args };
  };
  const invoke = (extra: Record<string, unknown> = {}, drop?: string): HookToolCall => {
    const args: Record<string, unknown> = { ...invokeBase, ...extra };
    if (drop !== undefined) delete args[drop];
    return { name: "invoke_subagent", args };
  };
  const manage = (args: Record<string, unknown>): HookToolCall => ({ name: "manage_subagents", args });

  it.each([
    ["define_subagent", define()],
    ["define_subagent with EnableWriteTools true", define({ EnableWriteTools: true })],
    ["define_subagent with EnableWriteTools false", define({ EnableWriteTools: false })],
    ["invoke_subagent", invoke()],
    ["invoke_subagent with Workspace inherit", invoke({ Workspace: "inherit" })],
    ["manage_subagents list", manage({ Action: "list" })],
  ])("%s is admitted: allowed where the column asks, except under untrusted", (_, call) => {
    for (const [sandbox, network, , admitted] of GRID) {
      expect(letters(call, sandbox, network), `${sandbox}/${network}`).toBe(admitted);
    }
  });

  it.each([
    ["invoke: an unknown key", invoke({ Model: "m" })],
    ["invoke: an extra key the hook may add", invoke({ toolSummary: "s" })],
    ["invoke: no Role", invoke({}, "Role")],
    ["invoke: no TypeName", invoke({}, "TypeName")],
    ["invoke: no Prompt", invoke({}, "Prompt")],
    ["invoke: an empty Prompt", invoke({ Prompt: "" })],
    ["invoke: an empty TypeName", invoke({ TypeName: "" })],
    ["invoke: an empty Role", invoke({ Role: "" })],
    ["invoke: a numeric Prompt", invoke({ Prompt: 7 })],
    ["invoke: a null Role", invoke({ Role: null })],
    ["invoke: Workspace branch", invoke({ Workspace: "branch" })],
    ["invoke: Workspace share", invoke({ Workspace: "share" })],
    ["invoke: Workspace Inherit", invoke({ Workspace: "Inherit" })],
    ["invoke: an empty Workspace", invoke({ Workspace: "" })],
    ["invoke: a null Workspace", invoke({ Workspace: null })],
    ["invoke: a numeric Workspace", invoke({ Workspace: 7 })],
    ["invoke: an empty object", { name: "invoke_subagent", args: {} }],
    ["define: an unknown key", define({ Model: "m" })],
    ["define: no Name", define({}, "Name")],
    ["define: no Description", define({}, "Description")],
    ["define: no SystemPrompt", define({}, "SystemPrompt")],
    ["define: an empty Name", define({ Name: "" })],
    ["define: a numeric Description", define({ Description: 7 })],
    ["define: EnableWriteTools as a string", define({ EnableWriteTools: "true" })],
    ["define: EnableWriteTools null", define({ EnableWriteTools: null })],
    ["define: EnableWriteTools as a number", define({ EnableWriteTools: 1 })],
    ["define: an empty object", { name: "define_subagent", args: {} }],
    ["manage: Action kill", manage({ Action: "kill" })],
    ["manage: Action LIST", manage({ Action: "LIST" })],
    ["manage: a numeric Action", manage({ Action: 7 })],
    ["manage: no Action", manage({})],
    ["manage: an extra key", manage({ Action: "list", Target: "x" })],
  ] as const)("%s is not admitted and keeps today's cell in every row", (_, call) => {
    for (const [sandbox, network, today] of GRID) {
      expect(letters(call, sandbox, network), `${sandbox}/${network}`).toBe(today);
    }
  });

  it("denies an admitted shape that carries a path to the customization directory, in every cell", () => {
    const protectedReason = { decision: "deny", reason: "kaoiro: customization directory is protected" };
    const calls = [
      invoke({ Cwd: customizationDir }),
      define({ Path: customizationDir }),
      manage({ Action: "list", AbsolutePath: join(customizationDir, "x") }),
    ];
    for (const call of calls) {
      for (const [sandbox, network] of GRID) {
        for (const approval of APPROVALS) {
          expect(policy(sandbox, approval, network).evaluate(call), `${call.name} ${sandbox}/${network}/${approval}`)
            .toEqual(protectedReason);
        }
      }
    }
  });

  it("keeps run_workflow and swarm denied, and browser_subagent in the network class, in every cell", () => {
    for (const [key, rows] of Object.entries(EXPECTED)) {
      const [sandbox, net] = key.split("/") as [Sandbox, "on" | "off"];
      for (const name of ["run_workflow", "swarm"]) {
        expect(letters({ name, args: { Action: "list" } }, sandbox, net === "on"), `${name} ${key}`).toBe("DDDDD");
      }
      expect(letters({ name: "browser_subagent", args: { query: "kaoiro" } }, sandbox, net === "on"), key)
        .toBe(rows.network);
    }
  });
});

describe("AcpToolPolicy.decide", () => {
  const checklist = { steps: [{ title: "Review", status: "in_progress" }] };
  const swarmStart = { action: "add", name: "helper", brief: "Review" };
  const internalReason = "kaoiro: tool is not available through kaoiro";
  const unclassifiedReason = "kaoiro: unclassified tool denied";
  it.each([
    ["swarm status", { name: "swarm", args: { action: "status" } }, internalReason],
    ["swarm add", { name: "swarm", args: swarmStart }, internalReason],
    ["checklist", { name: "update_steps", args: checklist }, unclassifiedReason],
    ["malformed checklist", { name: "update_steps", args: { steps: "Review" } },
      unclassifiedReason],
    ["prefixed checklist", { name: "mcp_other_update_steps", args: checklist },
      unclassifiedReason],
    ["unknown name", UNKNOWN_CALL, unclassifiedReason],
  ] as const)("decides %s across the permission matrix", async (_, call, reason) => {
    for (const [cell, rows] of Object.entries(EXPECTED)) {
      const [sandbox, net] = cell.split("/") as [Sandbox, "on" | "off"];
      for (const [index, approval] of APPROVALS.entries()) {
        const decide = vi.fn(async () => ({ allow: true }));
        const gate = policy(sandbox, approval, net === "on",
          { decide } as unknown as PermissionBroker);
        if (reason === unclassifiedReason && rows.unknown![index] === "Q") {
          await expect(gate.decide(call)).resolves.toEqual({ decision: "allow" });
          expect(decide).toHaveBeenCalledTimes(1);
          expect(decide).toHaveBeenCalledWith(call.name, call.args, undefined);
        } else {
          await expect(gate.decide(call)).resolves.toEqual({ decision: "deny", reason });
          expect(decide).not.toHaveBeenCalled();
        }
      }
    }
  });

  it("asks the operator through the broker with the hook's signal and maps the answer", async () => {
    const decide = vi.fn(async () => ({ allow: false, message: "no thanks" }));
    const gate = policy("workspace-write", "on-request", true, { decide } as unknown as PermissionBroker);
    const signal = new AbortController().signal;
    await expect(gate.decide(calls().shell!, signal)).resolves.toEqual({ decision: "deny", reason: "no thanks" });
    expect(decide).toHaveBeenCalledWith("run_command", calls().shell!.args, signal);
    decide.mockResolvedValueOnce({ allow: true, message: undefined as never });
    await expect(gate.decide(calls().shell!, signal)).resolves.toEqual({ decision: "allow" });
  });

  it.each([
    "git status --short",
    "git ls-files",
    "git ls-tree HEAD",
    "git cat-file -t HEAD",
    "git describe --always",
    "git rev-parse HEAD",
  ])("requests local approval for %s", async (command) => {
    const sent: Envelope[] = [];
    const requestId = "git-approval";
    const broker = new PermissionBroker({
      config: config("danger-full-access", "local", false),
      newId: () => requestId,
      send: (envelope) => sent.push(envelope),
    });
    const gate = policy("danger-full-access", "local", false, broker);
    const call = { name: "run_command", args: { CommandLine: command } };
    try {
      const answer = gate.decide(call, new AbortController().signal);
      expect(sent).toMatchObject([{
        type: "permission_request",
        payload: { request_id: requestId, tool_name: call.name, input: call.args },
      }]);
      broker.resolve({ request_id: requestId, allow: false });
      await expect(answer).resolves.toEqual({
        decision: "deny",
        reason: "kaoiro: operator rejected",
      });
    } finally {
      broker.close();
    }
  });

  it("does not ask for a decided cell", async () => {
    const decide = vi.fn();
    const gate = policy("workspace-write", "on-request", false, { decide } as unknown as PermissionBroker);
    await expect(gate.decide(calls().shell!)).resolves.toMatchObject({ decision: "deny" });
    await expect(gate.decide(calls().read!)).resolves.toEqual({ decision: "allow" });
    expect(decide).not.toHaveBeenCalled();
  });

  it("denies without a dialog when the hook connection already closed", async () => {
    const launch = config("workspace-write", "on-request", true);
    const sent: unknown[] = [];
    const gate = policy("workspace-write", "on-request", true, new PermissionBroker({ config: launch, send: (e) => sent.push(e) }));
    const closed = new AbortController();
    closed.abort();
    await expect(gate.decide(calls().shell!, closed.signal)).resolves.toMatchObject({ decision: "deny" });
    expect(sent).toEqual([]);
  });
});
