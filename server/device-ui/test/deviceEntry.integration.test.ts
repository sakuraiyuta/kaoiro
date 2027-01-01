import "../../../scripts/test/fixtures/test-isolation.mjs";
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { createDeviceFake, installDeviceFetch } from "./deviceApprovalFake";

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  history.replaceState(null, "", "/");
});

it("the page entry starts a fresh check on hashchange", async () => {
  installDeviceFetch(createDeviceFake());
  document.body.innerHTML = '<div id="app"></div>';
  history.replaceState(null, "", "/device#code=first");
  await import("../src/device");
  const input = () => document.querySelector<HTMLInputElement>("#device-user-code");
  await vi.waitFor(() => expect(input()?.value).toBe("first"));
  expect(document.querySelector("h1")).toBeTruthy();
  history.replaceState(null, "", "/device#code=next");
  window.dispatchEvent(new HashChangeEvent("hashchange"));
  expect(location.hash).toBe("");
  await vi.waitFor(() => expect(input()?.value).toBe("next"));
});

it("reports a failed page import", async () => {
  vi.resetModules();
  vi.doMock("../src/DevicePage.svelte", () => { throw new Error("load"); });
  try {
    document.body.innerHTML = '<div id="app"></div>';
    history.replaceState(null, "", "/device#code=first");
    await import("../src/device");
    expect(location.hash).toBe("");
    await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toBeTruthy());
  } finally {
    vi.doUnmock("../src/DevicePage.svelte");
  }
});
