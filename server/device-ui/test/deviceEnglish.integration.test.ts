import "../../../scripts/test/fixtures/test-isolation.mjs";
import { mount, unmount } from "svelte";
import { expect, it, vi } from "vitest";
import { createDeviceFake, installDeviceFetch } from "./deviceApprovalFake";

it("renders the approval page in the web client's preferred language", async () => {
  localStorage.setItem("kaoiro-client-ng.locale", "en");
  installDeviceFetch(createDeviceFake());
  const { default: DevicePage } = await import("../src/DevicePage.svelte");
  const component = mount(DevicePage, {
    target: document.body,
    props: { initial: { code: null, error: null } },
  });
  try {
    await vi.waitFor(() => expect(document.querySelector("form")).toBeTruthy());
    expect(document.documentElement.lang).toBe("en");
    expect(document.querySelector("h1")?.textContent)
      .toBe("Approve a device login");
    expect(document.querySelector("form label")?.textContent)
      .toBe("Enter the code shown on the device");
    expect(document.querySelector("form button")?.textContent?.trim())
      .toBe("Check");
  } finally {
    await unmount(component);
    vi.unstubAllGlobals();
    localStorage.removeItem("kaoiro-client-ng.locale");
  }
});
