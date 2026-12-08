import { AsyncHistoryReplay, type AsyncHistoryJob, type AsyncHistoryReplayOptions, type AsyncHistorySnapshot } from "@kaoiro/agent-common";

const MAX_HISTORY = 200;
export type MuseHistoryJob = AsyncHistoryJob<AsyncHistorySnapshot>;
type Options = Omit<AsyncHistoryReplayOptions<AsyncHistorySnapshot>, "limit" | "warningPrefix" | "onError">;

export class MuseHistoryReplay extends AsyncHistoryReplay<AsyncHistorySnapshot> {
  constructor(options: Options) {
    super({ ...options, limit: MAX_HISTORY, warningPrefix: "muse", onError: (_error, warn) => warn("load_failed") });
  }
}
