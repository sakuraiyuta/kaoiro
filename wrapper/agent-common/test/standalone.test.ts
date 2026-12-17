import "../../../scripts/test/fixtures/test-isolation.mjs";
import { expect, it } from "vitest";
import { isStandaloneTrial } from "../src/index.js";

it("takes only the literal value that the trial's start stage sets", () => {
  expect(isStandaloneTrial({ KAOIRO_STANDALONE: "true" })).toBe(true);
  for (const value of [undefined, "", "1", "TRUE", "false"]) {
    expect(isStandaloneTrial({ KAOIRO_STANDALONE: value }), String(value)).toBe(false);
  }
});
