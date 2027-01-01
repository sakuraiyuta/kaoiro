import "../../../scripts/test/fixtures/test-isolation.mjs";
// @vitest-environment jsdom
import { mount, unmount } from "svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import DevicePage from "../src/DevicePage.svelte";
import { readDeviceLink } from "../src/lib/deviceLink";
import { createDeviceFake, installDeviceFetch, lookupOk, reply, UNAUTHORIZED } from "./deviceApprovalFake";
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
  const scrub = vi.spyOn(history, "replaceState");
  const read = vi.spyOn(Storage.prototype, "getItem");
  const remove = vi.spyOn(Storage.prototype, "removeItem");
  start(`/device#code=${code}`);
  const cleared = scrub.mock.invocationCallOrder[1]!;
  expect(cleared).toBeLessThan(read.mock.invocationCallOrder[0]!);
  expect(cleared).toBeLessThan(remove.mock.invocationCallOrder[0]!);
  expect(location.hash).toBe("");
  expect(sessionStorage.length).toBe(0);
  await vi.waitFor(() => expect(link()?.getAttribute("href")).toBe("/auth/github?device=1"));
  expect(document.body.textContent).toContain(msg().app.loginForDevice);
  follow(true);
  expect(sessionStorage.length).toBe(0);
  follow();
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

it("offers only supported provider links in the server's order", async () => {
  fake.loggedIn = false;
  const ids = ["nextcloud", "github", "google"];
  fake.authMethods = { device: true, oauth: [...ids, "constructor", "other"] };
  start("/device");
  const links = () => [...document.querySelectorAll("a.provider-button")];
  await vi.waitFor(() => expect(links().map((item) =>
    item.getAttribute("href")
  )).toEqual(ids.map((id) => `/auth/${id}?device=1`)));
  expect(links().map((item) => item.textContent?.trim())).toEqual([
    "Nextcloud でログイン", "GitHub でログイン", "Google でログイン",
  ]);
});

it("offers login to shared-token sessions and explains callback errors", async () => {
  fake.sharedToken = true;
  start("/device?resume=1&auth_error=invalid_state#_");
  await vi.waitFor(() => expect(alert()).toBe(msg().app.authErrorInvalidState));
  expect(link()).toBeTruthy();
  expect(input()).toBeNull();
});

it.each([
  { oauth: ["github"] },
  { device: false, oauth: ["github"] },
  { device: "yes", oauth: ["github"] },
  { device: true, oauth: [] },
])(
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
  vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 500 }));
  logout.click();
  await vi.waitFor(() => expect(alert()).toBe(msg().deviceApproval.logoutFailed));
  logout.click();
  await vi.waitFor(() => expect(link()).toBeTruthy());
  expect(fake.calls.at(-1)).toMatchObject({ method: "DELETE", path: "/session" });
  expect(sessionStorage.length).toBe(0);
  follow();
  start("/device?resume=1");
  await vi.waitFor(() => expect(input()?.value).toBe(code));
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

function follow(ctrlKey = false) {
  document.addEventListener("click", (e) => e.preventDefault(), { once: true });
  link()!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey }));
}

it("only resumes on request and prefers a fresh link", async () => {
  sessionStorage.setItem("kaoiro:device-login", "old");
  start("/device");
  await vi.waitFor(() => expect(input()?.value).toBe(""));
  expect(sessionStorage.length).toBe(0);
  sessionStorage.setItem("kaoiro:device-login", "old");
  start(`/device?resume=1#code=${code}`);
  await vi.waitFor(() => expect(input()?.value).toBe(code));
  expect(sessionStorage.length).toBe(0);
  expect(vi.mocked(fetch)).toHaveBeenCalledWith(
    "/session/ticket", expect.objectContaining({ redirect: "error" }),
  );
});

it("returns to device login with the typed code after a 401", async () => {
  fake.lookup = () => UNAUTHORIZED;
  start("/device");
  await vi.waitFor(() => expect(input()).toBeTruthy());
  input()!.value = code;
  input()!.dispatchEvent(new Event("input", { bubbles: true }));
  input()!.form!.requestSubmit();
  await vi.waitFor(() => expect(link()?.getAttribute("href")).toBe("/auth/github?device=1"));
  expect(sessionStorage.length).toBe(0);
  follow();
  start("/device?resume=1");
  await vi.waitFor(() => expect(input()?.value).toBe(code));
});

it("returns to Check when the displayed account needs reconfirmation", async () => {
  const identity = { provider: "google", uid: "example" };
  fake.lookup = () => lookupOk({ identity });
  fake.decision = () => reply(409, { error: "identity_changed" });
  start(`/device#code=${code}`);
  await vi.waitFor(() => expect(input()?.value).toBe(code));
  input()!.form!.requestSubmit();
  const button = () => document.querySelector<HTMLButtonElement>(".actions button");
  await vi.waitFor(() => expect(button()?.textContent).toBe(msg().deviceApproval.approve));
  button()!.click();
  await vi.waitFor(() => expect(alert()).toBe(msg().deviceApproval.identityChanged));
  expect(fake.calls.at(-1)?.body).toEqual({ user_code: code, decision: "approve", identity });
  expect(document.querySelector('[role="status"]')).toBeNull();
  button()!.click();
  await vi.waitFor(() => expect(input()?.value).toBe(code));
});
