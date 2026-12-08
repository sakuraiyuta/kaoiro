import { AsyncHistoryReplay, type AsyncHistoryJob, type AsyncHistoryReplayOptions } from "@kaoiro/agent-common";
import type { AppServerHistory } from "./app_server_history.js";
import { MAX_HISTORY } from "./history.js";

export type AppServerHistoryJob = AsyncHistoryJob<AppServerHistory>;
type Options = Omit<AsyncHistoryReplayOptions<AppServerHistory>, "limit" | "warningPrefix" | "onError">;

export class CodexHistoryReplay extends AsyncHistoryReplay<AppServerHistory> {
  constructor(options: Options) {
    super({ ...options, limit: MAX_HISTORY, warningPrefix: "codex", onError: error => { throw error; } });
  }
}
