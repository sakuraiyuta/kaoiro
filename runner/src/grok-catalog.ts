// The Grok launch catalog, read at register time from a short-lived
// `initialize` (issue #646). That the probe sends `initialize` and nothing
// else is pinned by grok-catalog.test.ts; that `initialize` creates no
// session and attempts no model request is a dated measurement of Grok
// 1.0.52 (docs/evidence/grok/2026-10-15-catalog-and-quota.md). Grok answers
// with a built-in list when it cannot fetch its own, and nothing in the
// answer marks it, so such a list is taken as it comes.

import type { EngineModelInfo } from "@kaoiro/protocol";
import { parseModelState } from "@kaoiro/grok";
import { GrokProbeError, runGrokProbe, type GrokProbeOptions } from "./grok_acp_probe.js";

export const GROK_DEFAULT_ENTRY: EngineModelInfo = { value: "default", display_name: "Account default" };

/** The server refuses a whole register that holds a longer model value or
 *  display name (runner_channel.ex). */
const MAX_TEXT_BYTES = 256;
const fits = (text: string): boolean => Buffer.byteLength(text) <= MAX_TEXT_BYTES;

export class GrokCatalogInvalid extends Error {
  constructor(readonly detail: string) {
    super(`grok model state is invalid: ${detail}`);
  }
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** What one `initialize` response offers. */
export interface GrokCatalogReading {
  /** The `default` entry, then one entry per usable model. */
  models: EngineModelInfo[];
  /** How many entries Grok listed, and how many of them are not usable. */
  listed: number;
  leftOut: number;
}

/** Reads the catalog entry by entry: one that the rest of the path cannot
 *  carry is left out alone. Throws GrokCatalogInvalid when there is no list
 *  or nothing in it is usable. Grok's own `default` is its Auto router; it
 *  adds no entry, because `default` means "no request" to kaoiro and Grok
 *  then starts on another model. Descriptions stay out: the launch dialog
 *  shows none, and a large register loses its delivery settings. */
export function grokCatalogFromInitialize(initialized: unknown): GrokCatalogReading {
  const meta = record(record(initialized)?._meta);
  const available = record(meta?.modelState)?.availableModels;
  if (!Array.isArray(available)) throw new GrokCatalogInvalid("no availableModels");
  const models = [GROK_DEFAULT_ENTRY];
  const ids = new Set<string>();
  for (const { window: _window, description: _description, ...model } of parseModelState(meta)) {
    const id = model.value;
    if (/\p{Cc}/u.test(id) || !fits(id) || ids.has(id) || !fits(model.display_name)) continue;
    ids.add(id);
    if (id !== GROK_DEFAULT_ENTRY.value) models.push(model);
  }
  if (ids.size === 0) throw new GrokCatalogInvalid("no usable model");
  return { models, listed: available.length, leftOut: available.length - ids.size };
}

export type GrokCatalogProbeOptions = Omit<GrokProbeOptions, "cwd"> & { cwd?: string };

/** Runs `initialize` alone against a fresh Grok and reads its catalog. */
export function probeGrokCatalog(options: GrokCatalogProbeOptions = {}): Promise<GrokCatalogReading> {
  return runGrokProbe({ ...options, cwd: options.cwd ?? process.cwd() },
    async (_call, initialized) => grokCatalogFromInitialize(initialized));
}

/** The runner's Grok catalog: the last good reading kept in memory, else the
 *  `default` entry. One probe runs at a time; a newer refresh or abort()
 *  supersedes the one in flight, whose result is then dropped. */
export class GrokCatalog {
  #lastKnownGood: EngineModelInfo[] | undefined;
  #running: AbortController | undefined;

  constructor(
    private readonly probe: (options: GrokCatalogProbeOptions) => Promise<GrokCatalogReading> = probeGrokCatalog,
    private readonly options: GrokCatalogProbeOptions = {},
    private readonly warn: (line: string) => void = (line) => process.stderr.write(line),
  ) {}

  current(): EngineModelInfo[] {
    return this.#lastKnownGood ?? [GROK_DEFAULT_ENTRY];
  }

  /** Resolves true when this probe changed the catalog the caller should
   *  publish, false when it failed, or was superseded or aborted: both of
   *  those clear `#running`, so its result is dropped quietly. */
  async refresh(): Promise<boolean> {
    this.abort();
    const running = new AbortController();
    this.#running = running;
    try {
      const { models, listed, leftOut } = await this.probe({ ...this.options, signal: running.signal });
      if (this.#running !== running) return false;
      if (leftOut > 0)
        this.warn(`runner: grok catalog left out ${leftOut} of ${listed} models (id or name not usable)\n`);
      this.#lastKnownGood = models;
      return true;
    } catch (error) {
      if (this.#running !== running) return false;
      const reason = error instanceof GrokCatalogInvalid ? error.detail
        : error instanceof GrokProbeError ? error.message : "unexpected failure";
      this.warn(`runner: grok catalog probe failed (${reason}); keeping the ${
        this.#lastKnownGood ? "last good catalog" : "default entry"}\n`);
      return false;
    } finally {
      if (this.#running === running) this.#running = undefined;
    }
  }

  /** Aborts the probe in flight, if any; its group is ended before its
   *  promise settles. */
  abort(): void {
    this.#running?.abort();
    this.#running = undefined;
  }
}
