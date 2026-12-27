import "./isolation.setup";
// @vitest-environment jsdom
import { mount, unmount } from "svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import DevicePage from "../src/DevicePage.svelte";
import { readDeviceLink } from "../src/lib/deviceLink";
import { createDeviceFake, installDeviceFetch } from "./deviceApprovalFake";
import { msg } from "../src/lib/i18n/index.svelte";

let page: { open: (link: ReturnType<typeof readDeviceLink>) => void } | undefined;
let fake: ReturnType<typeof createDeviceFake>;
const code = "BCD-FGH-JKL";
const input = () => document.querySelector<HTMLInputElement>("#device-user-code");
const link = () => document.querySelector<HTMLAnchorElement>("a");
const alert = () => document.querySelector('[role="alert"]')?.textContent;

function start(url: string) {
  history.replaceState(null, "", url);
  const initial = readDeviceLink();
  if (page) page.open(initial);
  else page = mount(DevicePage, { target: document.body, props: { initial } });
}

beforeEach(() => {
  fake = createDeviceFake();
  installDeviceFetch(fake);
});

afterEach(async () => {
  if (page) await unmount(page);
  page = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  history.replaceState(null, "", "/");
});

it("scrubs before storage, keeps the code only on OAuth departure and takes it once", async () => {
  fake.loggedIn = false;
  sessionStorage.setItem("kaoiro:device", "legacy");
  start(`/device#code=${code}`);
  expect(location.hash).toBe("");
  expect(sessionStorage.length).toBe(0);
  await vi.waitFor(() => expect(link()?.getAttribute("href")).toBe("/auth/github?device=1"));
  document.addEventListener("click", (event) => event.preventDefault(), { once: true });
  link()!.click();
  expect(sessionStorage.length).toBe(1);
  fake.loggedIn = true;
  start("/device?resume=1#_");
  await vi.waitFor(() => expect(input()?.value).toBe(code));
  expect(location.search).toBe("");
  expect(sessionStorage.length).toBe(0);
  start("/device?resume=1");
  await vi.waitFor(() => expect(input()?.value).toBe(""));
  expect(fake.calls.every(({ path }) => !path.includes("/device/"))).toBe(true);
});

it("offers login to shared-token sessions and explains callback errors", async () => {
  fake.sharedToken = true;
  start("/device?resume=1&auth_error=invalid_state#_");
  await vi.waitFor(() => expect(alert()).toBe(msg().app.authErrorInvalidState));
  expect(link()).toBeTruthy();
  expect(input()).toBeNull();
});

it.each([{ device: false, oauth: ["github"] }, { device: true, oauth: [] }])(
  "offers no actions when unavailable %j", async (methods) => {
    fake.authMethods = methods;
    start("/device");
    await vi.waitFor(() => expect(alert()).toBe(msg().deviceApproval.unavailable));
    expect(input()).toBeNull();
    expect(link()).toBeNull();
    expect(fake.calls.map((c) => c.path)).toEqual(["/session/auth-methods"]);
  },
);

it("refuses to continue if the URL could not be cleared", async () => {
  start("/device");
  await vi.waitFor(() => expect(input()).toBeTruthy());
  vi.spyOn(history, "replaceState").mockImplementation(() => { throw new Error(); });
  page!.open(readDeviceLink());
  await vi.waitFor(() => expect(alert()).toBe(msg().deviceApproval.scrubFailed));
  expect(input()).toBeNull();
});

it("checks before a decision, and logout reports failure or returns to login", async () => {
  vi.stubGlobal("confirm", () => true);
  start(`/device#code=${code}`);
  await vi.waitFor(() => expect(input()?.value).toBe(code));
  input()!.form!.requestSubmit();
  await vi.waitFor(() => expect(document.querySelector(".code")?.textContent).toBe(code));
  expect(vi.mocked(fetch)).toHaveBeenCalledWith(
    "/session/device/lookup", expect.objectContaining({ redirect: "error" }),
  );
  const logout = document.querySelector<HTMLButtonElement>("header button")!;
  vi.mocked(fetch).mockRejectedValueOnce(new Error());
  logout.click();
  await vi.waitFor(() => expect(alert()).toBe(msg().deviceApproval.logoutFailed));
  logout.click();
  await vi.waitFor(() => expect(link()).toBeTruthy());
  expect(fake.calls.at(-1)).toMatchObject({ method: "DELETE", path: "/session" });
});

it("retries a failed check and ignores the previous link's late answer", async () => {
  let finish!: (response: Response) => void;
  vi.mocked(fetch).mockImplementationOnce(() => new Promise((r) => { finish = r; }));
  start("/device");
  await vi.waitFor(() => expect(finish).toBeDefined());
  vi.mocked(fetch).mockRejectedValueOnce(new Error());
  start(`/device#code=${code}`);
  await vi.waitFor(() => expect(alert()).toBe(msg().app.loginServerUnreachable));
  document.querySelector("button")!.click();
  await vi.waitFor(() => expect(input()?.value).toBe(code));
  finish(Response.json({ device: false, oauth: [] }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(input()?.value).toBe(code);
});
