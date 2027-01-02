import "../../../scripts/test/fixtures/test-isolation.mjs";
import { mount, unmount } from "svelte";
import { expect, it, vi } from "vitest";
import {
  createDeviceFake,
  decisionOk,
  installDeviceFetch,
  lookupOk,
} from "./deviceApprovalFake";

it("renders the approval page in the web client's preferred language", async () => {
  localStorage.setItem("kaoiro-client-ng.locale", "en");
  const fake = createDeviceFake({ lookup: () => lookupOk({ expires_in: 65 }) });
  installDeviceFetch(fake);
  const { default: DevicePage } = await import("../src/DevicePage.svelte");
  const component = mount(DevicePage, {
    target: document.body,
    props: { initial: { code: "BCD-FGH-JKL", error: null } },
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

    document.querySelector("form")!.requestSubmit();
    await vi.waitFor(() => expect(document.querySelector("dl.info")).toBeTruthy());
    const detail = "dl.info > *, dl.info ~ p, .decisions button";
    expect([...document.querySelectorAll(detail)].map((node) =>
      `${node.tagName}:${node.textContent?.replace(/\s+/g, " ").trim()}`
    )).toEqual([
      "DT:Code", "DD:BCD-FGH-JKL",
      "DT:Client",
      "DD:kaoiro-client.nvim (self-reported by the client; not a basis for trust)",
      "DT:Issued", expect.stringMatching(/^DD:\d.* \(.+\)$/),
      "DT:Remaining", "DD:1 min 5 s",
      "DT:Identity to approve", "DD:github / alice",
      "DT:Role", "DD:operator",
      "P:The device will connect with this identity and role.",
      "P:Make sure it matches the code shown on the device. "
        + "Deny it unless you just started this login yourself.",
      "BUTTON:Approve", "BUTTON:Deny",
    ]);
    const { formatRemaining } = await import("../src/lib/deviceApproval");
    expect(formatRemaining(7)).toBe("7 s");

    fake.authMethods = { device: false, oauth: [] };
    component.open({ code: null, error: null });
    await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent)
      .toBe("This server does not provide device approval."));
  } finally {
    await unmount(component);
    vi.unstubAllGlobals();
    localStorage.removeItem("kaoiro-client-ng.locale");
  }
});

it("the English result says the tab can be closed and offers a new code", async () => {
  localStorage.setItem("kaoiro-client-ng.locale", "en");
  const fake = createDeviceFake({
    lookup: () => lookupOk({ expires_in: 65 }),
    decision: () => decisionOk("approved"),
  });
  installDeviceFetch(fake);
  const { default: DevicePage } = await import("../src/DevicePage.svelte");
  const component = mount(DevicePage, {
    target: document.body,
    props: { initial: { code: "BCD-FGH-JKL", error: null } },
  });
  try {
    await vi.waitFor(() => expect(document.querySelector("form")).toBeTruthy());
    document.querySelector("form")!.requestSubmit();
    await vi.waitFor(() => expect(document.querySelector("dl.info")).toBeTruthy());
    const buttons = () => [...document.querySelectorAll<HTMLButtonElement>("main button")];
    buttons().find((b) => b.textContent?.trim() === "Approve")!.click();
    await vi.waitFor(() => expect(document.querySelector('[role="status"]')?.textContent)
      .toBe("Approved. The device connects within a few seconds. You can close this tab."));
    expect(buttons().map((b) => b.textContent?.trim())).toContain("Enter another code");
  } finally {
    await unmount(component);
    vi.unstubAllGlobals();
    localStorage.removeItem("kaoiro-client-ng.locale");
  }
});
