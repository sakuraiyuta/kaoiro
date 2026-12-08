import type { WrapperConfig } from "@kaoiro/agent-common";

/** `agy --sandbox` gives commands no network, and a `workspace-write` cell
 *  with network is refused, so only `danger-full-access` has network. */
export function effectiveNetworkAccess(
  sandbox: NonNullable<WrapperConfig["sandbox"]>,
  _configuredNetworkAccess: boolean,
): boolean {
  return sandbox === "danger-full-access";
}
