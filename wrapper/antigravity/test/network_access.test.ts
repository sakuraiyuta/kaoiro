import "../../../scripts/test/fixtures/test-isolation.mjs";
import { describe, expect, it } from "vitest";
import { effectiveNetworkAccess } from "../src/network_access.js";

describe("effectiveNetworkAccess", () => {
  it("reports network only for danger-full-access, whatever the toggle says", () => {
    for (const configuredNetworkAccess of [false, true]) {
      expect(effectiveNetworkAccess("danger-full-access", configuredNetworkAccess)).toBe(true);
      expect(effectiveNetworkAccess("workspace-write", configuredNetworkAccess)).toBe(false);
      expect(effectiveNetworkAccess("read-only", configuredNetworkAccess)).toBe(false);
    }
  });
});
