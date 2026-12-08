import type { WrapperConfig } from "@kaoiro/agent-common";
import type { PermissionAxesExt, PermissionConfiguration } from "@kaoiro/protocol";

export type AntigravityLaunchConfig = WrapperConfig & {
  approval?: PermissionAxesExt["approval"];
};

/** The `agy` session modes a cell selects (measured on 1.5.25). */
export type AntigravityMode = "default" | "accept-edits" | "auto";

export type CellMapping =
  | {
    refused: false;
    /** The launch flags after `acp`, besides `--add-dir`. */
    flags: readonly string[];
    /** Sent before each prompt; `null` when no ask can arrive. */
    mode: AntigravityMode | null;
    /** How an ask that names no kaoiro tool is answered. */
    asks: "relay" | "reject";
  }
  | { refused: true; reason: "unsupported_permission_pair" };

const REFUSED: CellMapping = { refused: true, reason: "unsupported_permission_pair" };

function mapped(flags: readonly string[], mode: AntigravityMode | null, asks: "relay" | "reject"): CellMapping {
  return { refused: false, flags, mode, asks };
}

/** How `agy` runs a resolved kaoiro cell. `agy` decides each call by its
 *  own mode and sandbox; neither is a boundary against the model. */
export function cellMapping(cell: Required<PermissionConfiguration>): CellMapping {
  const { sandbox, approval } = cell;
  if (approval === "local" || approval === "on-failure") return REFUSED;
  switch (sandbox) {
    case "danger-full-access":
      return approval === "never"
        ? mapped(["--dangerously-skip-permissions"], null, "reject")
        : mapped([], "default", "relay");
    case "workspace-write":
      // `agy --sandbox` cannot allow network for the model's commands.
      if (cell.network_access) return REFUSED;
      if (approval === "untrusted") return mapped(["--sandbox"], "accept-edits", "relay");
      return mapped(["--sandbox"], "auto", approval === "never" ? "reject" : "relay");
    case "read-only":
      return approval === "never" ? REFUSED : mapped(["--sandbox"], "default", "relay");
  }
}
