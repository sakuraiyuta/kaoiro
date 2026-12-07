import "./fixtures/test-isolation.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { entryProblem, runCli, runNodeEntries } from "../test-isolation/run-node-tests.mjs";

function fixture(files, fn) {
  const root = mkdtempSync(join(tmpdir(), "kaoiro-node-ci-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: root });
    for (const [path, body] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), body);
    }
    execFileSync("git", ["add", "--", ...Object.keys(files)], { cwd: root });
    return fn(root, Object.keys(files));
  } finally { rmSync(root, { recursive: true, force: true }); }
}
const testFile = body => `import { test, describe, it } from "node:test";\n${body}\n`;
const skipped = testFile('test("skipped", { skip: true }, () => {});');
const exception = path => [{ path, issue: 872, reason: "fixture" }];
const has = (problems, text) => assert.ok(problems.some(problem => problem.includes(text)), problems.join("\n"));

for (const [name, body] of Object.entries({
  "all skipped": skipped,
  "no tests": testFile(""),
  "empty suite": testFile('describe("empty", () => {});'),
  "suite with only skipped tests": testFile('describe("only skipped", () => { it("x", { skip: true }, () => {}); });'),
})) {
  test(`an entry with ${name} is rejected`, () => fixture({ "empty.test.mjs": body }, (root, entries) => {
    has(runNodeEntries(root, entries, []), "no real test ran");
  }));
}

test("real tests with partial skips and todo are accepted", () => fixture({ "good.test.mjs":
  testFile('test("works", () => {}); test("skip", { skip: true }, () => {}); test.todo("later");') }, (root, entries) => {
  assert.deepEqual(runNodeEntries(root, entries, []), []);
}));

test("a missing path alongside a real test is detected", () => fixture({ "good.test.mjs": testFile('test("ok", () => {});') }, (root, entries) => {
  has(runNodeEntries(root, [...entries, "missing.test.mjs"], []), "missing.test.mjs: no Node test event");
}));

test("an all-skipped exception is reached and accepted", () => fixture({ "except.test.mjs": skipped }, (root, entries) => {
  assert.deepEqual(runNodeEntries(root, entries, exception(entries[0])), []);
}));

test("an exception cannot hide a failure", () => fixture({ "except.test.mjs":
  testFile('test("fail", () => { throw Error("bad"); });') }, (root, entries) => {
  const module = new URL("../test-isolation/run-node-tests.mjs", import.meta.url).href;
  // Piped nested-runner stderr counts against runNodeEntries's inner 64 MiB spawnSync maxBuffer.
  const source = `import { runNodeEntries } from ${JSON.stringify(module)}; console.log(JSON.stringify(runNodeEntries(${JSON.stringify(root)}, ${JSON.stringify(entries)}, ${JSON.stringify(exception(entries[0]))}, { stderr: "pipe" })));`;
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  delete env.NO_COLOR;
  delete env.FORCE_COLOR;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", source], { env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const lines = result.stdout.trim().split("\n").filter(Boolean);
  const problems = JSON.parse(lines.pop());
  has(problems, "test failed: fail");
}));

test("a real test makes its exception stale", () => fixture({ "except.test.mjs":
  testFile('test("ok", () => {});') }, (root, entries) => {
  has(runNodeEntries(root, entries, exception(entries[0])), "stale exception, a real test ran");
}));

test("an exception must remain present, tracked, unique and issue-linked", () => fixture({ "except.test.mjs": skipped }, (root, entries) => {
  for (const records of [exception("missing.test.mjs"), [...exception(entries[0]), ...exception(entries[0])],
    [{ path: entries[0], issue: 0, reason: "fixture" }], [{ path: entries[0], issue: 872, reason: "" }]]) {
    has(runNodeEntries(root, entries, records), "invalid or stale exception");
  }
}));

test("Node reports an empty file as a synthetic pass with the expected shape", () => fixture({ "empty.test.mjs": testFile("") }, (root, entries) => {
  const file = resolve(realpathSync(root), entries[0]);
  const reporter = fileURLToPath(new URL("../test-isolation/node-reporter.mjs", import.meta.url));
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ["--test", `--test-reporter=${reporter}`, file], { cwd: root, env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const events = result.stdout.trim().split("\n").map(JSON.parse);
  assert.ok(events.some(event => event.event === "test:pass" && event.file === file && event.name === file &&
    event.nesting === 0 && event.line === 1 && event.column === 1 && event.type === "test"), result.stdout);
}));

test("an unobserved exception is rejected", () => {
  assert.equal(entryProblem("except.test.mjs", { reached: false, real: 0 }, true), "except.test.mjs: no Node test event");
});

test("an untracked exception is rejected", () => fixture({ "tracked.test.mjs": skipped }, root => {
  const path = "untracked.test.mjs";
  writeFileSync(join(root, path), skipped);
  has(runNodeEntries(root, [path], exception(path)), "invalid or stale exception");
}));

test("exception issue and fields have exact types and shape", () => fixture({ "except.test.mjs": skipped }, (root, entries) => {
  const path = entries[0];
  for (const issue of ["872", 1.5, -1]) {
    has(runNodeEntries(root, entries, [{ path, issue, reason: "fixture" }]), "invalid or stale exception");
  }
  has(runNodeEntries(root, entries, [{ path, issue: 872, reason: "fixture", run: false }]), "invalid or stale exception");
}));

test("runner forwards failure diagnostics and stack on stderr", () => fixture({ "bad.test.mjs":
  testFile('test("bad", () => { throw Error("diagnostic-canary"); });') }, (root, entries) => {
  const module = new URL("../test-isolation/run-node-tests.mjs", import.meta.url).href;
  const source = `import { runNodeEntries } from ${JSON.stringify(module)}; runNodeEntries(${JSON.stringify(root)}, ${JSON.stringify(entries)}, []);`;
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", source], { env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /diagnostic-canary/);
  assert.match(result.stderr, /at TestContext/);
}));

for (const input of [undefined, "0"]) {
  test(`the runner activates the real gate when its input is ${input}`, () => fixture({ "opt-in.test.mjs":
    testFile('test("activated", { skip: process.env.KAOIRO_PREGATE_REAL !== "1" }, () => {});') }, (root, entries) => {
    const before = process.env.KAOIRO_PREGATE_REAL;
    try {
      if (input === undefined) delete process.env.KAOIRO_PREGATE_REAL;
      else process.env.KAOIRO_PREGATE_REAL = input;
      assert.deepEqual(runNodeEntries(root, entries, []), []);
    } finally {
      if (before === undefined) delete process.env.KAOIRO_PREGATE_REAL;
      else process.env.KAOIRO_PREGATE_REAL = before;
    }
  }));
}

// Lanes: the exception table is validated against the whole inventory, then
// only the selected lane's entries run and only its exceptions apply.
const lanes = { lanes: ["one", "rest"], named: { one: ["one.test.mjs"] } };

test("a valid exception for a file in another lane is accepted and ignored", () => fixture({
  "one.test.mjs": skipped, "two.test.mjs": testFile('test("ok", () => {});') }, (root, entries) => {
  assert.deepEqual(runNodeEntries(root, entries, exception("one.test.mjs"), { lane: "rest", laneConfig: lanes }), []);
  assert.deepEqual(runNodeEntries(root, entries, exception("one.test.mjs"), { lane: "one", laneConfig: lanes }), []);
}));

test("an exception for no canonical file, or a duplicated one, fails every lane", () => fixture({
  "one.test.mjs": skipped, "two.test.mjs": testFile('test("ok", () => {});') }, (root, entries) => {
  for (const lane of ["one", "rest"]) {
    has(runNodeEntries(root, entries, exception("missing.test.mjs"), { lane, laneConfig: lanes }), "invalid or stale exception");
    has(runNodeEntries(root, entries, [...exception("one.test.mjs"), ...exception("one.test.mjs")], { lane, laneConfig: lanes }),
      "invalid or stale exception");
  }
}));

test("a stale exception fails in its own lane", () => fixture({
  "one.test.mjs": testFile('test("ok", () => {});'), "two.test.mjs": testFile('test("ok", () => {});') }, (root, entries) => {
  has(runNodeEntries(root, entries, exception("one.test.mjs"), { lane: "one", laneConfig: lanes }), "stale exception, a real test ran");
}));

test("a skip-only entry fails inside a lane", () => fixture({
  "one.test.mjs": testFile('test("ok", () => {});'), "two.test.mjs": skipped }, (root, entries) => {
  has(runNodeEntries(root, entries, [], { lane: "rest", laneConfig: lanes }), "two.test.mjs: no real test ran");
}));

test("an unknown or empty lane runs nothing and fails", () => fixture({ "one.test.mjs": testFile('test("ok", () => {});') }, (root, entries) => {
  has(runNodeEntries(root, entries, [], { lane: "nope", laneConfig: lanes }), "unknown Node test lane: nope");
  has(runNodeEntries(root, entries, [], { lane: "rest", laneConfig: lanes }), "Node test lane rest: no canonical Node test entries");
}));

// The CLI as the workflow starts it, on a repository with its own canonical
// discovery: a newly added entry runs in lane `rest` without being listed.
const guarded = (module, body) => `import "${module}";\n${testFile(body)}`;
const laneRepository = fresh => ({
  "scripts/test/fixtures/test-isolation.mjs": "export {};\n",
  "scripts/test/fresh.test.mjs": guarded("./fixtures/test-isolation.mjs", fresh),
  "server/deploy/test/recovery-property.test.mjs": guarded("../../../scripts/test/fixtures/test-isolation.mjs", 'test("recovery", () => {});'),
});

test("a new canonical entry runs in lane rest through the CLI", () => fixture(laneRepository('test("fresh", () => {});'), root => {
  assert.deepEqual(runCli(root, ["--lane", "rest"], { stderr: "pipe" }), []);
  assert.deepEqual(runCli(root, ["--lane", "recovery-property"], { stderr: "pipe" }), []);
}));

test("a failing new canonical entry fails lane rest through the CLI", () => fixture(laneRepository('test("fresh", () => { throw Error("bad"); });'), root => {
  has(runCli(root, ["--lane", "rest"], { stderr: "pipe" }), "test failed: fresh");
  assert.deepEqual(runCli(root, ["--lane", "recovery-property"], { stderr: "pipe" }), []);
}));

test("the CLI rejects malformed lane arguments", () => fixture(laneRepository('test("fresh", () => {});'), root => {
  for (const args of [["--lane"], ["rest"], ["--lane", "rest", "extra"], ["--lanes", "rest"]]) {
    assert.deepEqual(runCli(root, args), ["usage: run-node-tests.mjs [--lane <lane>]"]);
  }
  has(runCli(root, ["--lane", "nope"]), "unknown Node test lane: nope");
}));
