import type { Messages } from "../ja";
import { plural } from "./plural";

function launchReason(reason: string): string {
  if (reason === "engine_auth_invalid") {
    return `${reason} — Invalid antigravity.auth. Use google-cloud-adc, google-cloud-sign-in, or personal-sign-in.`;
  }
  return reason === "engine_auth_unsupported"
    ? `${reason} — Check antigravity.auth in the runner configuration and the authentication environment variables.`
    : reason;
}

export const app = {
  questions: {
    open: "Open questions", history: "Answered questions", room: "Room when asked",
    decision: "Decision", background: "Background", options: "Options",
    none: "No selection", recommendation: "Recommendation", waiting: "Work on hold",
    orderOptions: "Options (number all of them in order)",
    placed: (n: number, total: number) => `${n} of ${total} placed`,
    startOver: "Start over", unrecordedOrder: "Order that was not recorded",
    optionNumber: (n: number) => `(option ${n})`,
    matter: "Matter when asked",
    matterUnknown: "The matter could not be determined",
    showMore: "Show more",
    meanwhile: "Work in progress", needed: "Needed by", cost: "Cost of changing later",
    comment: "Comment", send: "Send answer", answer: "Answer", reason: "Reason for withdrawal",
    note: "You cannot change or withdraw an answer after sending it.",
    kept: "Held for the agent", handed_over: "Handed over (receipt unknown)",
    accepted: "Received", impossible: "Cannot deliver",
    withdrawn: "Withdrawn", closed: "Closed",
    hint: "Ask the agent in chat to read its own questions so it can see the answer.",
    unsent: "Unsent comment",
    unavailable: "Question records are unavailable. You cannot answer right now.",
    sending: "Sending", conflict: "Someone else acted first. Your answer was not saved.",
    unknown: "Result unknown. Wait for an update or reconnect.",
    refused: "Your answer was refused.", tooLarge: "Shorten your comment.",
    waitingReply: "Waiting for the agent's reply", askBack: "Ask back",
    askText: "Your question back", askSend: "Send question back",
    operatorAsked: "Operator asked", agentReplied: "Agent replied",
    noReply: "No reply.",
    decideNow: "You can decide without waiting for the reply.",
    rewritten: "The question was rewritten.", unsentAsk: "Draft of your question back",
    hintAsked: "Ask the agent in chat to read its own questions so it can see your question back.",
    askLimit: "You can ask back 3 times at most.",
    askUnsupported: "You cannot ask back now. The agent's connection may not support it, or the record of an old question may be too long. Your text is still here.",
    askConflict: "Someone else acted first. Your question back was not sent.",
    askedAlready: "Someone already asked back. You can copy your text.",
    askTooLarge: "Shorten your question back.",
    askUnavailable: "Question records are unavailable. You cannot ask back right now.",
    askRefused: "Your question back was refused.",
  },
  turnEnd: "Turn ended",
  operatorRequest: "Action requested",
  peerEscalation: "A peer needs a decision",
  actionNeeded: "Action needed",
  actionMarkerCount: ({ count }) => `Action needed (${count})`,
  actionMarkerAuthor: "Written by this peer.",
  actionMarkerClear: "Clear",
  actionMarkerClearConfirm: ({ name, reason }) =>
    `Clear this request from ${name}? This cannot be undone.\n\n${reason}`,
  actionMarkerClearFailed: ({ reason }) =>
    `Could not confirm that the request was cleared: ${reason}`,
  actionRequestKind: {
    permission: "Waiting for permission", question: "Waiting for an answer",
    permission_recovery: "Permission settings",
  },
  noActionMarkers: "No open requests.",
  actionMarkerClose: "Close",
  actionMarkerOffline: "Offline",
  ceilingNarrow: ({ axis, ceiling, current }) =>
    `Narrow ${axis} to ${ceiling} before the reset (current: ${current})`,
  ceilingSandboxFixed: ({ ceiling }) =>
    `The current sandbox is danger-full-access, so network_access is fixed to true. Narrow the sandbox to ${ceiling} first.`,
  ceilingNetworkNarrow: ({ ceiling }) =>
    `If network_access still exceeds the ceiling after that, narrow it to ${ceiling}.`,
  spawnStarted: ({ label }) => `Launched: ${label}`,
  spawnFailed: ({ label, reason }) => `Launch failed: ${label} (${launchReason(reason)})`,
  terminateFailed: ({ reason }) => `Cannot terminate (${reason})`,
  restoreFailed: ({ reason }) => `Cannot restore (${launchReason(reason)})`,
  terminateHeldConfirm: ({ name }) =>
    `"${name}" is disconnected. This ends its old process if one is left. ` +
    "If it is starting or reconnecting, it may come back by itself. " +
    "Work in progress and queued instructions are lost. Terminate?",
  restoreHeld: ({ label }) =>
    `"${label}" was not started: its old process is still there, or a launch ` +
    "is in progress. If it does not come back, terminate it, then restore it.",
  heldTerminateRequested: ({ label }) =>
    `Termination of "${label}" requested. Wait about 10 seconds, then press ` +
    "Restore.",
  attachRejected: ({ uploadId, reason, detail }) =>
    `Attachment rejected: ${uploadId} (${reason}${detail !== null ? ` — ${detail}` : ""})`,
  instructionRejected: ({ reason, detail }) =>
    `Instruction rejected: ${reason}${detail !== null ? ` — ${detail}` : ""}`,
  sessionResetFailed: ({ mode, reason, hint }) =>
    `session_reset failed (${mode}): ${launchReason(reason)}${hint !== null ? ` — ${hint}` : ""}`,
  restoreAllConfirm: ({ count }) =>
    `This restores ${plural(count, "offline agent", "offline agents")} in bulk. Continue?`,
  deleteAllConfirm: ({ count }) =>
    `This permanently deletes ${plural(count, "offline agent", "offline agents")}.` +
    "\nTheir conversation restore information is deleted too. This cannot be undone. Continue?",
  deleteAllFailed: ({ failed }) =>
    `Could not delete ${plural(failed, "agent", "agents")}`,
  loginTokenInvalid: "The token is invalid.",
  loginSessionEnded: "Your login has ended. Log in again.",
  loginServerUnreachable: "Could not connect to the server.",
  logoutConfirm: "Log out?",
  authErrorProvider: "Login with the authentication provider failed.",
  authErrorNotAllowed:
    "This account is not allowed to access kaoiro. Ask an administrator.",
  authErrorInvalidState:
    "The authentication session has expired. Please try again.",
  authErrorDefault: "Login failed. Please try again.",
  loginRelaunch: "Run the kaoiro launcher again to sign in.",
  loginEnterToken: "Enter the access token.",
  loginChooseMethod: "Choose a login method.",
  loginNoMethod:
    "No authentication method is configured. Ask an administrator.",
  loginForDevice: "Log in first to approve the device login.",
  tokenPlaceholder: "Token",
  tokenAria: "Access token",
  loginChecking: "Checking…",
  loginSubmit: "Log in",
  loginOr: "or",
  loginWithProvider: ({ provider }) => `Log in with ${provider}`,
  buildInfoAria: "Build information",
  agentListAria: "Agent list",
  settings: "Settings",
  launch: "+ Launch",
  logout: "Log out",
  snapshotAgentsCapped:
    "Some agents are not shown because of the snapshot limit.",
  snapshotDeliveryCapped:
    "Some inter-agent delivery confirmations are not shown because of the snapshot limit.",
  snapshotBuildInfoPartial: "Part of the build information cannot be shown.",
  snapshotHistoryPartial: "Part of the history cannot be shown.",
  snapshotHostsPartial: "Part of the host list cannot be shown.",
  snapshotDirectoryPartial: "Part of the agent list cannot be shown.",
  previousAgentAria: ({ name }) => `Go to the previous agent, ${name}`,
  previousAgentTitle: ({ name }) => `Previous: ${name}`,
  nextAgentAria: ({ name }) => `Go to the next agent, ${name}`,
  nextAgentTitle: ({ name }) => `Next: ${name}`,
  offlineSummary: ({ count }) => `Offline (${count})`,
  restoreAllTitle: "Restore all offline agents",
  restoreAll: "Restore previous state",
  deleteAllTitle: "Delete all offline agents from the ledger",
  deleteAll: "Delete all",
  deletingAll: "Deleting…",
  connecting: "Connecting…",
} satisfies Messages["app"];
