import { en } from "./en";
import { ja, type Messages } from "./ja";

type Locale = "ja" | "en";

function saved(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function dashboardLocale(): Locale | undefined {
  const raw = saved("kaoiro:settings:v1");
  if (raw === null) return;
  try {
    const value = JSON.parse(raw)?.locale;
    if (value === "ja" || value === "en") return value;
  } catch {
    // Invalid saved dashboard settings are equivalent to auto.
  }
}

export function resolveLocale(languages = navigator.languages ?? []): Locale {
  const web = saved("kaoiro-client-ng.locale");
  if (web === "ja" || web === "en") return web;
  const dashboard = dashboardLocale();
  if (dashboard !== undefined) return dashboard;
  for (const tag of languages) {
    const primary = tag.toLowerCase().split("-")[0];
    if (primary === "ja" || primary === "en") return primary;
  }
  return "en";
}

const locale = resolveLocale();

export function currentLocale(): Locale {
  return locale;
}

export function msg(): Messages {
  return locale === "ja" ? ja : en;
}

export function intlTag(): string {
  return locale === "ja" ? "ja-JP" : "en-US";
}
