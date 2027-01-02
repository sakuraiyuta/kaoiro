/** Must outlive the 300-second synchronous inter-agent waiter. */
export const BRIDGE_TOOL_TIMEOUT_SEC = 310;
export const BRIDGE_STARTUP_TIMEOUT_SEC = 30;

// The pinned CLI otherwise omits optional MCP servers after a one-second
// grace. A missing kaoiro bridge must fail startup, not silently remove tools.
export const BRIDGE_MCP_POLICY = {
  required: true,
  startup_timeout_sec: BRIDGE_STARTUP_TIMEOUT_SEC,
  default_tools_approval_mode: "approve",
  tool_timeout_sec: BRIDGE_TOOL_TIMEOUT_SEC,
} as const;

/** The tool that waits for a person. Codex takes a timeout only per server, so
 * a server of its own offers it. */
export const QUESTION_TOOL = "ask_user_question";
export const QUESTION_SERVER = "kaoiro__ask";
export const QUESTION_MCP_POLICY = {
  ...BRIDGE_MCP_POLICY,
  // Codex has no way to say "no limit".
  tool_timeout_sec: 7 * 24 * 3600,
  // In a script the call would give back every 31 s, and each time the model
  // asks again. A direct call waits without the model.
  omit_tools_from: ["code_mode", "deferred"],
} as const;

// Leave time to receive the CLI's startup failure before the RPC deadline.
export const BRIDGE_THREAD_OPEN_TIMEOUT_MS = (BRIDGE_STARTUP_TIMEOUT_SEC + 5) * 1000;
