import { en } from "./en";
import { ja, type Messages } from "./ja";

type Locale = "ja" | "en";

function dashboardLocale(): Locale | undefined {
  try {
    const raw = localStorage.getItem("kaoiro:settings:v1");
    if (raw === null) return;
    const value = JSON.parse(raw)?.locale;
    if (value === "ja" || value === "en") return value;
  } catch {
    // Storage may be unavailable or the saved settings may be malformed.
  }
}

function browserLocale(): Locale {
  for (const tag of navigator.languages) {
    const primary = tag.toLowerCase().split("-")[0];
    if (primary === "ja" || primary === "en") return primary;
  }
  return "en";
}

const locale = dashboardLocale() ?? browserLocale();

export function currentLocale(): Locale {
  return locale;
}

export function msg(): Messages {
  return locale === "ja" ? ja : en;
}

export function intlTag(): string {
  return locale === "ja" ? "ja-JP" : "en-US";
}
