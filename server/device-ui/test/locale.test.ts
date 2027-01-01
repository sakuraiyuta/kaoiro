import "../../../scripts/test/fixtures/test-isolation.mjs";
import { afterEach, expect, it, vi } from "vitest";
import { resolveLocale } from "../src/lib/i18n/index.svelte";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

it.each([
  ["en", '{"locale":"ja"}', ["ja-JP"], "en"],
  ["ja", '{"locale":"en"}', ["en-US"], "ja"],
  [null, '{"locale":"ja"}', ["en-US"], "ja"],
  ["unsupported", '{"locale":"en"}', ["ja-JP"], "en"],
  [null, '{"locale":"auto"}', ["fr", "ja-JP", "en"], "ja"],
  ["unsupported", "{", ["fr", "ja"], "ja"],
  [null, "null", ["fr", "en-US"], "en"],
  [null, null, ["fr"], "en"],
  [null, null, [], "en"],
] as const)("resolves saved web %s and dashboard %s with %j", (
  web, dashboard, languages, expected,
) => {
  localStorage.clear();
  if (web !== null) localStorage.setItem("kaoiro-client-ng.locale", web);
  if (dashboard !== null) localStorage.setItem("kaoiro:settings:v1", dashboard);
  expect(resolveLocale(languages)).toBe(expected);
});

it("falls back to the browser when storage cannot be read", () => {
  vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
    throw new DOMException("Unavailable", "SecurityError");
  });
  expect(resolveLocale(["ja-JP"])).toBe("ja");
});
