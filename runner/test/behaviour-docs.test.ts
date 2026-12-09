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

function tableCells(): string[][] {
  return readFileSync(RUNNER_DOC, "utf8")
    .split("\n")
    .map((line) => line.split("|").map((cell) => cell.trim()));
}

function documentedKeys(): string[] {
  const keys: string[] = [];
  for (const cells of tableCells()) {
    const key = /^`([a-z0-9_.]+)`$/.exec(cells[1] ?? "");
    if (key !== null && /^(integer|boolean|string)$/.test(cells[2] ?? "")) {
      keys.push(key[1]!);
    }
  }
  return keys;
}

function documentedVariables(): Array<[string, string]> {
  const rows: Array<[string, string]> = [];
  for (const cells of tableCells()) {
    const variable = /^`(KAOIRO_[A-Z0-9_]+)`$/.exec(cells[1] ?? "");
    const key = /^`([a-z0-9_.]+)`$/.exec(cells[2] ?? "");
    if (variable !== null && key !== null) {
      rows.push([variable[1]!, key[1]!]);
    }
  }
  return rows;
}

describe("runner.md behaviour settings tables", () => {
  it("lists every registry row's config key, in registry order, and nothing else", () => {
    expect(documentedKeys()).toEqual(BEHAVIOUR_ROWS.map(behaviourConfigPath));
  });

  it("lists exactly the deprecated variables still read, with their config key", () => {
    expect(documentedVariables()).toEqual(
      BEHAVIOUR_ROWS.filter((row) => row.env !== undefined).map((row) => [
        row.env,
        behaviourConfigPath(row),
      ]),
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
  const carryNames = splitTopLevel(carry).flatMap((alt) => expandNames(alt));
  const blindNames = splitTopLevel(blind).flatMap((alt) => expandNames(alt));
  const readRows = BEHAVIOUR_ROWS.filter((row) => row.env !== undefined);
  const registryEnvs = new Set(readRows.map((row) => row.env));

  it("lists literal names only, each of a variable the runner still reads", () => {
    expect(carryNames.every((name) => /^[A-Z0-9_]+$/.test(name))).toBe(true);
    expect(new Set(carryNames).size).toBe(carryNames.length);
    for (const name of carryNames) {
      expect(registryEnvs.has(name), name).toBe(true);
    }
    expect(blindNames.every((name) => /^[A-Z0-9_]+$/.test(name))).toBe(
      true,
    );
    expect(new Set(blindNames).size).toBe(blindNames.length);
    for (const name of blindNames) {
      expect(registryEnvs.has(name), name).toBe(true);
    }
  });

  it("matches each variable still read to one list and no path name", () => {
    const carried = (row: (typeof readRows)[number]) =>
      row.env !== SERVER_URL_ENV &&
      (row.engine === "claude-code" || row.engine === "all" || row.engine === "runner");
    expect([...carryNames].sort()).toEqual(
      readRows.filter(carried).map((row) => row.env!).sort(),
    );
    for (const row of readRows) {
      const env = row.env!;
      const inCarry = fullMatch(carry, env);
      const inBlind = fullMatch(blind, env);
      expect([env, fullMatch(paths, env)]).toEqual([env, false]);
      if (env === SERVER_URL_ENV) {
        expect([env, inCarry, inBlind]).toEqual([env, false, false]);
      } else if (carried(row)) {
        expect([env, inCarry, inBlind]).toEqual([env, true, false]);
      } else {
        expect([env, inBlind, inCarry]).toEqual([env, true, false]);
      }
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
