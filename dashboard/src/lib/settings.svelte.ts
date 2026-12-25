import { SvelteMap } from "svelte/reactivity";
import type { LocaleSetting } from "./i18n/index.svelte";

export interface Settings {
  notifyTurnEnds: boolean;
  notificationSummaryEnabled: boolean;
  notificationSoundEnabled: boolean;
  notificationSoundVolume: number;
  /** AgentCard の engine・model・effort / ctx・5h・7day 追加表示 (issue #183)。
   *  agent_id 行は #183 以前からの既存表示でこのトグルの対象外 — 常に表示
   *  する (envelope の top-level フィールドで viewer にも配信されるため
   *  ext の有無ではそもそも gate できない)。ext はそもそも viewer に配信
   *  されない (ADR-0021) ので、この設定は operator 限定表示を別途判定せず
   *  自然に満たす。既定 on。 */
  agentCardStatsEnabled: boolean;
  /** AgentDetail のログから tool_use/tool_result kind を隠す (issue #228)。
   *  system・ターン境界・assistant/user 本文は対象外で常時表示 — この設定
   *  では gate しない。既定 off (導入前の表示を変えない)。 */
  hideNonMessageLogEntries: boolean;
  /** Order of the live agent grid. "name" is the original agent_id order;
   *  "recent" puts the agent with the newest grid envelope first (mostly a
   *  state change; see gridSort.ts), so the cards move as states change. */
  gridSort: GridSort;
  /** UI language: "auto" follows the browser's language list (see
   *  i18n/index.svelte.ts); "ja" / "en" is an explicit choice. */
  locale: LocaleSetting;
  /** The AgentDetail tab last opened, one value for every agent (issue
   *  1075). Only a click or a key on the tab bar changes it. */
  detailTab: DetailTab;
  /** Show the room controls in the agent grid (issue 1098): create, rename,
   *  delete, cleanup, the up/down order buttons and "Change room" on cards.
   *  Display only: permissions, open dialogs, the saved room order and the
   *  fold state do not read it. Default on. */
  gridRoomControlsEnabled: boolean;
}

export type GridSort = "name" | "recent";

export type DetailTab = "engine" | "kaoiro";

export const SETTINGS_STORAGE_KEY = "kaoiro:settings:v1";

// Per-ID keys let a stale tab change one agent without rewriting others.
// Only choices made in this tab override storage, including a failed removal.
const turnEndChoices = new SvelteMap<string, boolean>();
const mutePrefix = "kaoiro:turn-end-muted:v1:";
const muteKey = (id: string) => mutePrefix + id;

export function mutedTurnEnds(): string[] {
  const ids = new Set(turnEndChoices.keys());
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(mutePrefix)) ids.add(key.slice(mutePrefix.length));
    }
  } catch { /* Use this tab's choices when storage is unavailable. */ }
  return [...ids].filter((id) => id && !agentTurnEnds(id)).sort();
}

export function agentTurnEnds(id: string): boolean {
  const choice = turnEndChoices.get(id);
  if (choice !== undefined) return choice;
  try {
    return localStorage.getItem(muteKey(id)) !== "1";
  } catch {
    return true;
  }
}

/** Pass undefined on confirmed agent deletion to forget the local choice. */
export function setAgentTurnEnds(id: string, enabled: boolean | undefined) {
  try {
    if (enabled === false) localStorage.setItem(muteKey(id), "1");
    else localStorage.removeItem(muteKey(id));
    if (enabled === undefined) {
      turnEndChoices.delete(id);
      return;
    }
  } catch {
    // Keep this tab usable even if persistence failed.
  }
  turnEndChoices.set(id, enabled ?? true);
}

export const DEFAULT_SETTINGS: Settings = {
  notifyTurnEnds: true,
  notificationSummaryEnabled: true,
  notificationSoundEnabled: true,
  notificationSoundVolume: 0.7,
  agentCardStatsEnabled: true,
  hideNonMessageLogEntries: false,
  gridSort: "name",
  locale: "auto",
  detailTab: "engine",
  gridRoomControlsEnabled: true,
};

function clampVolume(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/** Reads and validates persisted settings, falling back to defaults on a
 *  missing key, malformed JSON, or an invalid field. */
export function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (raw === null) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<Settings>;
    const enabled =
      typeof parsed.notificationSoundEnabled === "boolean"
        ? parsed.notificationSoundEnabled
        : DEFAULT_SETTINGS.notificationSoundEnabled;
    const volume =
      typeof parsed.notificationSoundVolume === "number" &&
      Number.isFinite(parsed.notificationSoundVolume)
        ? clampVolume(parsed.notificationSoundVolume)
        : DEFAULT_SETTINGS.notificationSoundVolume;
    const agentCardStatsEnabled =
      typeof parsed.agentCardStatsEnabled === "boolean"
        ? parsed.agentCardStatsEnabled
        : DEFAULT_SETTINGS.agentCardStatsEnabled;
    const hideNonMessageLogEntries =
      typeof parsed.hideNonMessageLogEntries === "boolean"
        ? parsed.hideNonMessageLogEntries
        : DEFAULT_SETTINGS.hideNonMessageLogEntries;
    const gridSort =
      parsed.gridSort === "name" || parsed.gridSort === "recent"
        ? parsed.gridSort
        : DEFAULT_SETTINGS.gridSort;
    const locale =
      parsed.locale === "auto" || parsed.locale === "ja" || parsed.locale === "en"
        ? parsed.locale
        : DEFAULT_SETTINGS.locale;
    const detailTab =
      parsed.detailTab === "engine" || parsed.detailTab === "kaoiro"
        ? parsed.detailTab
        : DEFAULT_SETTINGS.detailTab;
    const gridRoomControlsEnabled =
      typeof parsed.gridRoomControlsEnabled === "boolean"
        ? parsed.gridRoomControlsEnabled
        : DEFAULT_SETTINGS.gridRoomControlsEnabled;
    return {
      notifyTurnEnds: parsed.notifyTurnEnds !== false,
      notificationSummaryEnabled: parsed.notificationSummaryEnabled !== false,
      notificationSoundEnabled: enabled,
      notificationSoundVolume: volume,
      agentCardStatsEnabled,
      hideNonMessageLogEntries,
      gridSort,
      locale,
      detailTab,
      gridRoomControlsEnabled,
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

/** Persists settings to localStorage; a write failure (quota, private mode)
 *  is swallowed so a settings change never breaks the UI. */
export function saveSettings(next: Settings): void {
  try {
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // best-effort persistence
  }
}

/** The live settings object. Read directly (`settings.notificationSoundEnabled`);
 *  write via updateSettings() so changes persist. */
export const settings = $state<Settings>(loadSettings());

/** Applies a partial update (clamping volume), then persists the result. */
export function updateSettings(patch: Partial<Settings>): void {
  if (patch.notificationSummaryEnabled !== undefined) {
    settings.notificationSummaryEnabled = patch.notificationSummaryEnabled;
  }
  if (patch.notifyTurnEnds !== undefined) {
    settings.notifyTurnEnds = patch.notifyTurnEnds;
  }
  if (patch.notificationSoundEnabled !== undefined) {
    settings.notificationSoundEnabled = patch.notificationSoundEnabled;
  }
  if (patch.notificationSoundVolume !== undefined) {
    settings.notificationSoundVolume = clampVolume(patch.notificationSoundVolume);
  }
  if (patch.agentCardStatsEnabled !== undefined) {
    settings.agentCardStatsEnabled = patch.agentCardStatsEnabled;
  }
  if (patch.hideNonMessageLogEntries !== undefined) {
    settings.hideNonMessageLogEntries = patch.hideNonMessageLogEntries;
  }
  if (patch.gridSort !== undefined) {
    settings.gridSort = patch.gridSort;
  }
  if (patch.locale !== undefined) {
    settings.locale = patch.locale;
  }
  if (patch.detailTab !== undefined) {
    settings.detailTab = patch.detailTab;
  }
  if (patch.gridRoomControlsEnabled !== undefined) {
    settings.gridRoomControlsEnabled = patch.gridRoomControlsEnabled;
  }
  saveSettings(settings);
}
