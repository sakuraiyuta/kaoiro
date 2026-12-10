import { statSync } from "node:fs";

export function requireBuiltRunner() {
  const entry = new URL("../../../runner/dist/kaoiro.js", import.meta.url);
  if (!statSync(entry, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(
      "Missing runner/dist/kaoiro.js. Run pnpm -C wrapper build, then " +
      "pnpm -C runner build (docs/contributing/test-isolation.md).",
    );
  }
}
