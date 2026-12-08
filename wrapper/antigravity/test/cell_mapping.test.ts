import "../../../scripts/test/fixtures/test-isolation.mjs";
import { describe, expect, it } from "vitest";
import type { PermissionAxesExt } from "@kaoiro/protocol";
import { cellMapping } from "../src/cell_mapping.js";

type Sandbox = PermissionAxesExt["sandbox"];
type Approval = PermissionAxesExt["approval"];

// Design r2 §2, the operator-approved table.
const MAPPED: [Sandbox, Approval, boolean, readonly string[], string | null, "relay" | "reject"][] = [
  ["danger-full-access", "never", false, ["--dangerously-skip-permissions"], null, "reject"],
  ["danger-full-access", "never", true, ["--dangerously-skip-permissions"], null, "reject"],
  ["danger-full-access", "on-request", false, [], "default", "relay"],
  ["danger-full-access", "untrusted", true, [], "default", "relay"],
  ["workspace-write", "on-request", false, ["--sandbox"], "auto", "relay"],
  ["workspace-write", "never", false, ["--sandbox"], "auto", "reject"],
  ["workspace-write", "untrusted", false, ["--sandbox"], "accept-edits", "relay"],
  ["read-only", "on-request", false, ["--sandbox"], "default", "relay"],
  ["read-only", "untrusted", true, ["--sandbox"], "default", "relay"],
];

const REFUSED: [Sandbox, Approval, boolean][] = [
  ["read-only", "never", false],
  ["workspace-write", "on-request", true],
  ["workspace-write", "never", true],
  ["workspace-write", "untrusted", true],
  ...(["read-only", "workspace-write", "danger-full-access"] as const).flatMap((sandbox) =>
    (["local", "on-failure"] as const).map((approval) => [sandbox, approval, false] as [Sandbox, Approval, boolean])),
];

describe("cellMapping", () => {
  it.each(MAPPED)("%s + %s (network %s) runs with %j, mode %s, asks %s", (sandbox, approval, network_access, flags, mode, asks) => {
    expect(cellMapping({ sandbox, approval, network_access })).toEqual({ refused: false, flags, mode, asks });
  });

  it.each(REFUSED)("%s + %s (network %s) is refused", (sandbox, approval, network_access) => {
    expect(cellMapping({ sandbox, approval, network_access })).toEqual({ refused: true, reason: "unsupported_permission_pair" });
  });

  it("covers every sandbox, approval and network value", () => {
    const seen = new Set([...MAPPED, ...REFUSED].map(([sandbox, approval, network]) => `${sandbox}/${approval}/${String(network)}`));
    for (const sandbox of ["read-only", "workspace-write", "danger-full-access"]) {
      for (const approval of ["untrusted", "on-request", "local", "on-failure", "never"]) {
        // Network does not change a read-only or danger-full-access cell.
        const networks = sandbox === "workspace-write" ? [false, true] : [false];
        for (const network of networks) {
          const cell = { sandbox, approval, network_access: network } as const;
          expect(cellMapping(cell as never)).toBeDefined();
          if (!seen.has(`${sandbox}/${approval}/${String(network)}`)) {
            expect(cellMapping({ ...cell, network_access: !network } as never)).toEqual(cellMapping(cell as never));
          }
        }
      }
    }
  });
});
