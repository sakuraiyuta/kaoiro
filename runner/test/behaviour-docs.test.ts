import "../../scripts/test/fixtures/test-isolation.mjs";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  BEHAVIOUR_ROWS,
  HOST_DELIVERY_ROWS,
  SERVER_URL_ENV,
  behaviourConfigPath,
} from "../src/behaviour-settings.js";

const RUNNER_DOC = new URL(
  "../../docs/reference/configuration/runner.md",
  import.meta.url,
);

function documentedRows(): Array<[string, string]> {
  const rows: Array<[string, string]> = [];
  for (const line of readFileSync(RUNNER_DOC, "utf8").split("\n")) {
    const cells = line.split("|").map((cell) => cell.trim());
    const variable = /^`(KAOIRO_[A-Z0-9_]+)`$/.exec(cells[1] ?? "");
    const key = /^`([a-z0-9_.]+)`$/.exec(cells[2] ?? "");
    if (variable !== null && key !== null) {
      rows.push([variable[1]!, key[1]!]);
    }
  }
  return rows;
}

describe("runner.md behaviour settings table", () => {
  it("lists every registry row, with the same variable and config key, and nothing else", () => {
    expect(documentedRows()).toEqual(
      BEHAVIOUR_ROWS.map((row) => [row.env, behaviourConfigPath(row)]),
    );
  });
});


describe("host delivery registry documentation", () => {
  it("pins canonical engine prefixes and independently resolved defaults", () => {
    const rows = readFileSync(RUNNER_DOC, "utf8").split("\n").filter(line => line.includes("| `in_flight_delivery."));
    expect(rows).toEqual(HOST_DELIVERY_ROWS.map(row =>
      `| \`${row.engine}\` | \`in_flight_delivery.${row.engine}\` | \`${row.enabled}\` | \`${row.default}\` |`));
  });
});

const RELEASE_DOC = new URL(
  "../../docs/operations/high-risk-change-release.md",
  import.meta.url,
);

const CLAUDE_WILDCARD = "KAOIRO_CLAUDE_[A-Z0-9_]+";

const PATH_NAMES = [
  "KAOIRO_RUNNER_DIR",
  "KAOIRO_RUNNER_CONFIG",
  "KAOIRO_RUNNER_ENV",
];

function quotedAssignment(
  source: string,
  name: "carry" | "blind" | "paths",
): string {
  const found = source.match(new RegExp(`^${name}='([^']*)'$`, "gm"));
  if (found === null || found.length !== 1) {
    throw new Error(`${name} assignment count is ${found?.length ?? 0}`);
  }
  const value = /^[a-z]+='([^']*)'$/.exec(found[0] ?? "");
  if (value === null) throw new Error(`${name} assignment did not parse`);
  return value[1] ?? "";
}

function splitTopLevel(pattern: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (const [index, ch] of [...pattern].entries()) {
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth < 0) throw new Error("unbalanced )");
    } else if (ch === "|" && depth === 0) {
      parts.push(pattern.slice(start, index));
      start = index + 1;
    }
  }
  if (depth !== 0) throw new Error("unbalanced (");
  parts.push(pattern.slice(start));
  return parts;
}

function fullMatch(pattern: string, value: string): boolean {
  return new RegExp(`^(?:${pattern})$`).test(value);
}

function expandNames(pattern: string): string[] {
  const open = pattern.indexOf("(");
  if (open < 0) return [pattern];
  let depth = 0;
  let close = -1;
  for (let i = open; i < pattern.length; i += 1) {
    if (pattern[i] === "(") depth += 1;
    else if (pattern[i] === ")") {
      depth -= 1;
      if (depth === 0) {
        close = i;
        break;
      }
    }
  }
  if (close < 0) throw new Error(`unbalanced (: ${pattern}`);
  const prefix = pattern.slice(0, open);
  const suffix = pattern.slice(close + 1);
  return splitTopLevel(pattern.slice(open + 1, close)).flatMap((alt) =>
    expandNames(prefix + alt + suffix),
  );
}

describe("high-risk release gate name lists", () => {
  const source = readFileSync(RELEASE_DOC, "utf8");
  const carry = quotedAssignment(source, "carry");
  const blind = quotedAssignment(source, "blind");
  const paths = quotedAssignment(source, "paths");
  const carryAlts = splitTopLevel(carry);
  const literals = carryAlts.filter((alt) => alt !== CLAUDE_WILDCARD);
  const carryLiteralNames = literals.flatMap((alt) => expandNames(alt));
  const blindNames = splitTopLevel(blind).flatMap((alt) => expandNames(alt));
  const registryEnvs = new Set(BEHAVIOUR_ROWS.map((row) => row.env));

  it("keeps the Claude wildcard separate from literal carry names", () => {
    expect(carryAlts.filter((alt) => alt === CLAUDE_WILDCARD)).toEqual([
      CLAUDE_WILDCARD,
    ]);
    expect(
      carryLiteralNames.every((name) => /^[A-Z0-9_]+$/.test(name)),
    ).toBe(true);
    expect(new Set(carryLiteralNames).size).toBe(carryLiteralNames.length);
    for (const name of carryLiteralNames) {
      const row = BEHAVIOUR_ROWS.find((item) => item.env === name);
      expect(row, name).toBeDefined();
      expect(row?.engine, name).not.toBe("claude-code");
    }
    expect(blindNames.every((name) => /^[A-Z0-9_]+$/.test(name))).toBe(
      true,
    );
    expect(new Set(blindNames).size).toBe(blindNames.length);
    for (const name of blindNames) {
      expect(registryEnvs.has(name), name).toBe(true);
    }
  });

  it("matches each registry row to one list and no path name", () => {
    const carryLiteralEnvs = BEHAVIOUR_ROWS
      .filter((row) =>
        row.env !== SERVER_URL_ENV &&
        (row.engine === "all" || row.engine === "runner"))
      .map((row) => row.env);
    expect([...carryLiteralNames].sort()).toEqual(
      [...carryLiteralEnvs].sort(),
    );
    for (const row of BEHAVIOUR_ROWS) {
      const inCarry = fullMatch(carry, row.env);
      const inBlind = fullMatch(blind, row.env);
      const inPaths = fullMatch(paths, row.env);
      expect([row.env, inPaths]).toEqual([row.env, false]);
      if (row.env === SERVER_URL_ENV) {
        expect([row.env, inCarry, inBlind]).toEqual([
          row.env, false, false,
        ]);
        continue;
      }
      if (row.engine === "claude-code") {
        expect([
          row.env,
          fullMatch(CLAUDE_WILDCARD, row.env),
          carryLiteralNames.includes(row.env),
          inCarry,
          inBlind,
        ]).toEqual([row.env, true, false, true, false]);
        continue;
      }
      if (row.engine === "all" || row.engine === "runner") {
        expect([
          row.env,
          carryLiteralNames.includes(row.env),
          inCarry,
          inBlind,
        ]).toEqual([row.env, true, true, false]);
        continue;
      }
      expect([row.env, inBlind, inCarry, carryLiteralNames.includes(row.env)])
        .toEqual([row.env, true, false, false]);
    }
  });

  it("expands paths to the three runner path names", () => {
    const names = expandNames(paths);
    expect(names).toEqual(PATH_NAMES);
    for (const name of names) {
      expect(registryEnvs.has(name), name).toBe(false);
      expect(fullMatch(paths, name), name).toBe(true);
    }
  });
});
