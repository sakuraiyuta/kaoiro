// The launcher chooses the language from the user's locale and passes it
// as KAOIRO_LANG. The container's own locale is not the user's, so it is
// not read here.
import { en } from "./messages/en.mjs";
import { ja } from "./messages/ja.mjs";

export function resolveLang(variables) {
  return (variables.KAOIRO_LANG ?? "").startsWith("ja") ? "ja" : "en";
}

// A key missing from the chosen language falls back to English. A key
// missing from English too is a programming error.
export function translator(table, fallback = en) {
  return (key, ...args) => {
    const value = Object.hasOwn(table, key) ? table[key]
      : Object.hasOwn(fallback, key) ? fallback[key]
      : undefined;
    if (value === undefined) throw new Error(`missing message: ${key}`);
    return typeof value === "function" ? value(...args) : value;
  };
}

export const tables = { en, ja };
export const t = translator(tables[resolveLang(process.env)]);
