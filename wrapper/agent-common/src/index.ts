// @kaoiro/agent-common public surface — the AI-agent common layer shared by
// every engine adapter (ADR-0017 / ADR-0032 F1): the state machine and
// envelope builders, the EngineAdapter interface, the permission / question
// brokers, and the common tool description layer.

export { ENGINE_ARTIFACTS } from "./engine-artifacts.js";
export { OperatorAnswers, type OperatorAnswer } from "./operator_answers.js";
export { askUserQuestionDescriptor } from "./ask_user_question.js";
export {
  OPERATOR_QUESTION_INPUT_SHAPES, operatorAnswerInput, operatorQuestionTools,
} from "./operator_questions.js";
export { STATE_SHEET_INPUT_SHAPES, stateSheetInputShapes, stateSheetTools } from "./state_sheet.js";
export { AGENT_MARKER_ENV, withAgentMarker } from "./agent_environment.js";
export { mergeExtraModels } from "./catalog.js";
export {
  CLOSE_CONVERSATION_INPUT_SHAPE,
  CLOSE_CONVERSATION_TOOL_FQN,
  LIST_CONVERSATIONS_INPUT_SHAPE,
  LIST_CONVERSATIONS_TOOL_FQN,
  validateCloseConversationInput,
} from "./conversation_tools.js";
export type { EngineAdapter } from "./engine.js";
export { mergePendingDisplayNameSync } from "./engine.js";
export { HistoryReplayer } from "./history_replay.js";
export {
  createDeliveryAcknowledgementRuntime,
  createDeliveryAcknowledgementWiring,
  DeliveryAcknowledgement,
  DeliveryAcknowledger,
} from "./delivery_ack.js";
export type {
  DeliveryAcknowledgementRuntime,
  DeliveryAcknowledgementWiring,
  DeliveryTurnSource,
} from "./delivery_ack.js";
export { DeliveryStageReporter } from "./delivery_stages.js";
export type { DeliveryStageIdentity, DeliveryStageSender, DeliveryStageTurnSource } from "./delivery_stages.js";
export type {
  HistoryReplayerOptions,
  HydrationVerdict,
} from "./history_replay.js";
export {
  IaSidecar,
  defaultPendingDir,
  isIngressStamp,
  isValidSidecarSessionId,
  parseSidecarLine,
} from "./ia_sidecar.js";
export type { IaSidecarOptions, SidecarRecord } from "./ia_sidecar.js";
export {
  INTER_AGENT_ERROR_CODES,
  INTER_AGENT_ERROR_MESSAGE_CODES,
  INTER_AGENT_TOOL_FQN,
  InterAgentTool,
  RECEIVE_HELD_INPUT_TOOL_FQN,
  LIST_AGENTS_TOOL_FQN,
  MAX_COALESCED_BYTES,
  MAX_COALESCED_MESSAGES,
  MAX_SERVER_COALESCED_MESSAGES,
  RAISE_ACTION_NEEDED_INPUT_SHAPE,
  RAISE_ACTION_NEEDED_TOOL_FQN,
  READ_STATUS_LINE_INPUT_SHAPE,
  READ_STATUS_LINE_TOOL_FQN,
  SEND_TO_AGENT_INPUT_SHAPE,
  SET_STATUS_LINE_INPUT_SHAPE,
  SET_STATUS_LINE_TOOL_FQN,
  WHOAMI_TOOL_FQN,
  WITHDRAW_ACTION_NEEDED_INPUT_SHAPE,
  WITHDRAW_ACTION_NEEDED_TOOL_FQN,
  canAddToCoalescedBatch,
  classifyInterAgentError,
  coalescedMessageCap,
  formatInboundMessage,
  formatInboundMessages,
  formatInboundTurnText,
  isFormattedInterAgentMessage,
} from "./inter_agent.js";
export type {
  HeldInputClaimProvider,
  InboundReplyMode,
  InterAgentErrorClassifyInput,
  InterAgentToolOptions,
  InterAgentDeliverySnapshot,
  WhoamiSnapshot,
} from "./inter_agent.js";
export { MAX_LOG_BYTES, clipText, logEntryToPayload } from "./logpayload.js";
export {
  boundErrorDetail,
  redactCredentials,
  writeRedactedStderr,
} from "./redact.js";
export { PendingRegistry } from "./pending.js";
export {
  computeResumeDrift,
  effectiveStatusEnvelopeFields,
  effectiveStatusWhoamiFields,
} from "./snapshot.js";
export type {
  EffectiveStatusSnapshot,
  EffectiveWhoamiFields,
} from "./snapshot.js";
export {
  fitsApprovalPayload,
  MAX_INPUT_BYTES,
  PermissionBroker,
} from "./permission.js";
export type {
  PermissionBrokerOptions,
  PermissionDecideOptions,
  PermissionDecision,
  SettledPermissionDecision,
} from "./permission.js";
export type { PermissionDecisionMessage } from "./permission.js";
export { QuestionBroker } from "./question.js";
export type {
  QuestionBrokerOptions,
  QuestionDecision,
  QuestionResponseMessage,
} from "./question.js";
export {
  REQUEST_SESSION_RESET_INPUT_SHAPE,
  REQUEST_SESSION_RESET_TOOL_FQN,
  SESSION_RESET_NOTICE_PREFIX,
  SESSION_RESET_RETRY_DELAY_MS,
  SessionResetCoordinator,
  requestSessionResetDescriptor,
  validateRequestSessionResetInput,
} from "./request_session_reset.js";
export type {
  RequestSessionResetOptions,
  SessionResetAccepted,
  SessionResetCoordinatorOptions,
  SessionResetMode,
  TurnBoundary,
} from "./request_session_reset.js";
export {
  REQUEST_PEER_SESSION_RESET_INPUT_SHAPE,
  REQUEST_PEER_SESSION_RESET_TOOL_FQN,
  peerSessionResetRootInput,
  PEER_RESET_COMPLETED_PREFIX,
  PEER_RESET_FAILED_PREFIX,
  requestPeerSessionResetDescriptor,
  validateRequestPeerSessionResetInput,
} from "./request_peer_session_reset.js";
export type {
  PeerSessionResetCall,
  PeerSessionResetNotice,
  PeerSessionResetRequestInput,
  RequestPeerSessionResetOptions,
} from "./request_peer_session_reset.js";
export { operatorApprovalGated } from "./approval_gate.js";
export { personaOptInSource } from "./persona_opt_in.js";
export type { PersonaOptInSource } from "./persona_opt_in.js";
export { isStandaloneTrial } from "./standalone.js";
export type { ApprovalGateOptions } from "./approval_gate.js";
export {
  initialMachineState,
  makeAttachRejected,
  makeInstructionRejected,
  makeInterAgentMessage,
  makeLog,
  makePermissionRequest,
  makeQuestionRequest,
  makeResult,
  makeRefreshModelsResult,
  makeStateChange,
  makeTask,
  reduceStates,
  stepState,
} from "./state.js";
export type { MachineState } from "./state.js";
export {
  STATE_CHANGE_REFRESH_MS,
  StateChangeDedup,
  canonicalJson,
  stateChangeKey,
} from "./state_key.js";
export type {
  ToolDescriptor,
  ToolHandlerContext,
  ToolResult,
  ToolResultContent,
} from "./tooling.js";
export type {
  AdapterEvent,
  AssistantBlockKind,
  AttachRejectedPayload,
  Envelope,
  EngineKind,
  FileUploadRejectReason,
  InstructionRejectedPayload,
  InterAgentMessageKind,
  InterAgentMessagePayload,
  KaoiroState,
  LogEntry,
  LogKind,
  LogPayload,
  DisplayedModelSource,
  ModelSource,
  PendingPermissionExt,
  PendingQuestionExt,
  PermissionAxesExt,
  PermissionSelection,
  PermissionMode,
  Persona,
  Question,
  QuestionOption,
  ResolvedSnapshotExt,
  ResultPayload,
  ResultSubtype,
  ResumeDriftEntry,
  ResumeDriftExt,
  SessionCapabilitiesExt,
  SwitchErrorExt,
  TaskPayload,
  TaskStatus,
  WirePersona,
  WrapperConfig,
} from "./types.js";

export { ReplyBasis, REPLY_AUTHORIZATION_USAGE_GUIDANCE, FOLLOWUP_AUTHORIZATION_GUIDANCE, ordinaryPeerInput, bindToolResultHandoff, appendToolResultHandoff, handoffToolResult, discardToolResult, bindAcceptedSend, retireToolResult } from "./reply_basis.js";
export type { ReplyOrigin, ReplyAttempt, ReplyAuthorization, DetachedReplyBasis, ReplyProofValidator } from "./reply_basis.js";

export { ToolOrigins } from "./tool_origins.js";
export {
  workToolDescriptors,
  WORK_STATUS_INPUT_SHAPE,
  WORK_STATUS_TOOL_FQN,
  WORK_OP_RESULT_INPUT_SHAPE,
  WORK_OP_RESULT_TOOL_FQN,
  DELIVERY_STATUS_INPUT_SHAPE,
  DELIVERY_STATUS_TOOL_FQN,
} from "./work_tools.js";
export { linkActionMarkers, linkWorkTools } from "./link_tools.js";
export { DELIVERY_ENGINE_SETTINGS, resolveDelivery } from "./delivery_modes.js";
export type { DeliveryInputs } from "./delivery_modes.js";
export { deliveryPersonaList } from "./persona_opt_in.js";
export type { WorkToolHandlers } from "./work_tools.js";

export const DEFAULT_CODEX_BACKEND = "app-server" as const;

export { permissionSyncFailure, retirePermissionSyncInput } from "./permission_sync_failure.js";

export { AsyncHistoryReplay } from "./async_history_replay.js";
export type { AsyncHistoryJob, AsyncHistoryReplayOptions, AsyncHistorySnapshot } from "./async_history_replay.js";
