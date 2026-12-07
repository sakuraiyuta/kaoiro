// @kaoiro/wrapper-core public surface — the entity-agnostic base of the
// wrapper family (ADR-0017 / ADR-0032 F1): server transport, config
// loading/validation, and CLI argument parsing. No AI-engine concepts here.

export { CliUsageError, parseCliArgs } from "./args.js";
export { registerSelfEntry, selfCommand } from "./self_command.js";
export {
  ConfigError,
  MODEL_SOURCES,
  PERMISSION_MODES,
  loadConfig,
  parseConfig,
  parsePreToolUseGuards,
} from "./persona.js";
export {
  CLAUDE_SCHEDULER_SETTINGS,
  claudeSchedulerRangeMessage,
  isClaudeSchedulerEnvSet,
  parseClaudeSchedulerNumber,
} from "./claude_scheduler.js";
export { formatConsumerSettingsLine } from "./consumer_settings.js";
export { requirePositiveSafePid } from "./pid.js";
export {
  PERMISSION_TIMEOUT_ENV,
  isPermissionTimeoutEnvSet,
  parsePermissionTimeoutEnv,
} from "./permission_timeout.js";
export {
  TURN_WATCHDOG_MAX_DELAY_MS,
  TURN_WATCHDOG_MIN_ABORT_GRACE_MS,
  TURN_WATCHDOG_MIN_INACTIVITY_MS,
  formatTurnWatchdogLine,
  readDigitsMs,
  resolveDigitsMs,
  resolveStandardTurnWatchdogSettings,
} from "./turn_watchdog_settings.js";
export { TurnWatchdog } from "./turn_watchdog.js";
export type {
  TurnWatchdogOptions,
  TurnWatchdogSettings,
  TurnWatchdogWarning,
} from "./turn_watchdog.js";
export type { ResolvedMs, SettingSource } from "./turn_watchdog_settings.js";
export type {
  ClaudeSchedulerField,
  ClaudeSchedulerSetting,
} from "./claude_scheduler.js";
export {
  isWrapperBuildIdentityValid,
  isWrapperBuildInfoConsistent,
  loadWrapperBuildInfo,
  normalizeWrapperBuildInfo,
} from "./build_info.js";
export type { WrapperBuildInfo } from "./build_info.js";
export {
  MAX_LOG_BYTES,
  boundErrorDetail,
  clipText,
  redactCredentials,
  writeRedactedStderr,
} from "./redact.js";
export {
  clipUtf16Head,
  clipUtf16Tail,
  clipUtf8Head,
  clipUtf8Tail,
  utf8HeadEnd,
} from "./utf8_clip.js";
export { DeliveryPolicyController } from "./delivery_policy.js";
export type { DeliveryPolicyAck, DeliveryPolicyDecision, DeliveryPolicyApplication } from "./delivery_policy.js";
export { createPhoenixSocket } from "./phoenix_socket.js";
export type { PhoenixSocketOptions } from "./phoenix_socket.js";
export {
  MAX_REPLAY_IA_PUSH_BYTES,
  PEER_SESSION_RESET_WAIT_MS,
  ServerLink,
  PermissionSyncTimeoutError,
  PERMISSION_SYNC_TIMEOUT_MS,
  PERMISSION_APPROVALS,
  PERMISSION_ENFORCEMENTS,
  PERMISSION_SANDBOXES,
  chunkReplayIaItems,
  deliveryModesFrom,
  deliveryStatusFrom,
  hydrationVerdictFrom,
  projectContext,
  projectRateLimits,
  roomFrom,
  validDisplayNameOrNull,
} from "./transport.js";
export type {
  AttachOpenMessage,
  HydrationVerdictMessage,
  InterAgentAcceptance,
  PeerSessionResetCall,
  PeerSessionResetNotice,
  PeerSessionResetRequestInput,
  PermissionDecisionMessage,
  QuestionResponseMessage,
  ReplayIaItem,
  ServerLinkOptions,
} from "./transport.js";
/** Backward-compatible type exports. New consumers should import these
 * directory wire shapes from `@kaoiro/protocol`. */
export type {
  DirectoryContext,
  DirectoryConversation,
  DirectoryEntry,
  DirectoryRateLimitWindow,
  DirectoryResult,
  InterAgentDeliveryStatus,
  UserDirectoryEntry,
  UserRole,
} from "@kaoiro/protocol";

export { RecoveryReporter, RecoveryFailure, recoveryExitCode, shutdownForRecovery, readRecoveryCheckpoint, writeRecoveryCheckpoint, RECOVERY_CHECKPOINT_UNAVAILABLE_EXIT_CODE } from "./recovery_checkpoint.js";
export type { RecoveryRecord, RecoverySnapshot, RecoveryBlockReason } from "./recovery_checkpoint.js";
