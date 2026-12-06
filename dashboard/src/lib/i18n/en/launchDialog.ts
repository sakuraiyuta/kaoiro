import type { Messages } from "../ja";

export const launchDialog = {
  noOperations: "No operations available",
  selectAgain: "Select again",
  retryEnumeration: "Reconnect to retry if the session list does not arrive.",
  launchFailed: "Could not launch.",
  dialogTitle: "Launch an agent",
  heading: "Launch an agent",
  tabNew: "New",
  tabResume: "Resume",
  noHosts: "No host can launch agents (no runner connected).",
  deliveryLabel: "Interrupt delivery while running",
  hintApiUnconfirmed: "The operation API of this server is not confirmed",
  hintMethodUnconfirmed: "The delivery method at launch is not confirmed",
  hintHostDefaultUnknown: "The default setting of the host is not confirmed",
  hintHostCeilingOff: "Disabled by the host's upper limit setting",
  hintEngineUnsupported:
    "Unsupported by this engine. Messages go into the queue",
  hintManual: "Using the manually chosen setting",
  hintFallbackOn: "The host has no default, so on is used",
  hintHostDefault: "Using the default setting of the host",
  deliveryDescription:
    "Input from you or from agents is delivered by the matching method; anything else goes into the normal queue.",
  host: "Host",
  packDiagnosticsUnknown:
    "Pack diagnostics are unsupported or not confirmed.",
  ingestWarnings: ({ warnings }) =>
    `${warnings}. Fix the configuration, restart the server, then reload the page.`,
  persona: "Persona",
  cwd: "Working directory",
  engine: "Engine",
  museExperimental: "Muse (experimental)",
  museCatalogHint:
    "Muse models are listed when the runner starts. Default uses Muse settings.",
  museEffortHint:
    "Effort carries into reset only for the same model when passed to the " +
    "current process. It does not carry into resume or restore.",
  room: "Room",
  model: "Model",
  defaultOption: "Default",
  resolvedModelBefore: "Resolved when fetched:",
  resolvedModelAfter: "(may change at launch)",
  refreshCatalog: "Refresh the model list",
  refreshCatalogTitle:
    "Refresh the model list (live probe, ignoring the runner cache)",
  refreshing: "Refreshing…",
  permissionMode: "permission mode (work intent)",
  permissionKeep: "Keep the previous value (server-stored)",
  permissionModeTitle: ({ sandbox, approval }) =>
    `Write: ${sandbox} / Approval: ${approval}`,
  permissionModeOption: ({ mode, sandbox, approval }) =>
    `${mode} (write ${sandbox} / approval ${approval})`,
  sandboxLabel: "sandbox (write scope)",
  sandboxReadOnly: "read-only — read only",
  sandboxWorkspace: "workspace-write — writes only inside the working directory",
  sandboxFull: "danger-full-access — unrestricted (dangerous)",
  networkAccess: "Allow network access inside the sandbox",
  approvalLabel: "Approval",
  approvalUntrusted: "untrusted — always confirm",
  approvalOnRequest: "on-request — confirm only when needed",
  approvalLocal: "local — auto-allow reads and selected Git forms",
  approvalNever: "never — never confirm",
  approvalNote:
    "The sandbox axis is advisory for this engine (the wrapper inspects " +
    "arguments without OS enforcement). With local and danger-full-access, " +
    "read-only coreutils and selected Git forms such as git diff can run " +
    "automatically. git status requires approval. Writes to .git and " +
    "commit / merge need confirmation, and helpers named by existing repo / " +
    "global config are within the operator's trust.",
  approvalFixedNever:
    "Approval is fixed to never — Codex does not support approval requests while running.",
  agentName: "Agent name (optional)",
  agentNamePlaceholder: "Persona name if left empty",
  initialPrompt: "Initial prompt (optional)",
  initialPromptPlaceholder: "First instruction (the agent waits idle if empty)",
  session: "Session",
  noSessions: "No session can be resumed in this cwd.",
  cancel: "Cancel",
  launching: "Launching…",
  launch: "Launch",
} satisfies Messages["launchDialog"];
