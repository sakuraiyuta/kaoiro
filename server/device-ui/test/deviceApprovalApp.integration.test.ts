import "../../../scripts/test/fixtures/test-isolation.mjs";
// @vitest-environment jsdom
import { mount, unmount } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import DevicePage from "../src/DevicePage.svelte";
import { readDeviceLink } from "../src/lib/deviceLink";
import {
  ALREADY_DECIDED,
  createDeviceFake,
  decisionOk,
  EXPIRED,
  installDeviceFetch,
  lookupOk,
  OAUTH_SESSION_REQUIRED,
  RATE_LIMITED,
  reply,
  UNAUTHORIZED,
  UNKNOWN_CODE,
  type DeviceFake,
  type FakeReply,
} from "./deviceApprovalFake";

const CODE = "BCD-FGH-JKL";
const identity = { provider: "github", uid: "alice" };
let component: object | null;
let fake: DeviceFake;

beforeEach(() => {
  component = null;
  sessionStorage.clear();
  history.replaceState(null, "", "/");
  fake = createDeviceFake();
  installDeviceFetch(fake);
});

afterEach(async () => {
  if (component) await unmount(component);
  component = null;
  document.body.innerHTML = "";
  sessionStorage.clear();
  history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function follow(link: HTMLAnchorElement) {
  document.addEventListener("click", (event) => event.preventDefault(), { once: true });
  link.click();
}

async function start(url: string): Promise<void> {
  if (component) await unmount(component);
  document.body.innerHTML = "";
  history.replaceState(null, "", url);
  component = mount(DevicePage, {
    target: document.body, props: { initial: readDeviceLink() },
  });
}

const pageText = () => document.querySelector("main")?.textContent?.replace(/\s+/g, " ") ?? "";
const codeInput = (): HTMLInputElement | null => document.querySelector("#device-user-code");
const stored = () => sessionStorage.getItem("kaoiro:device-login");
const calls = (path: string) => fake.calls.filter((c) => c.path === path);

function button(label: string): HTMLButtonElement {
  const found = [...document.querySelectorAll<HTMLButtonElement>("main button")].find(
    (b) => b.textContent?.trim() === label,
  );
  if (!found) throw new Error(`no button "${label}" in: ${pageText()}`);
  return found;
}

async function typeCode(value: string): Promise<void> {
  const input = codeInput()!;
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await vi.waitFor(() => expect(button("確認").disabled).toBe(value.trim() === ""));
}

async function submitCode(value: string): Promise<void> {
  await typeCode(value);
  button("確認").form!.requestSubmit();
}

async function returnFromOAuth(): Promise<void> {
  fake.loggedIn = true;
  await start("/device?resume=1#_");
}

describe("entry paths", () => {
  it("logged in + typed code: opens on an empty entry, then confirm", async () => {
    await start("/device");
    await vi.waitFor(() => expect(codeInput()).not.toBeNull());
    expect(codeInput()!.value).toBe("");
    await submitCode(CODE);
    await vi.waitFor(() => expect(pageText()).toContain("承認するアカウント"));
    expect(calls("/session/device/lookup")).toEqual([
      expect.objectContaining({ method: "POST", contentType: "application/json", body: { user_code: CODE } }),
    ]);
  });

  it("logged in + complete URI: the code is prefilled and confirm is still shown", async () => {
    await start(`/device#code=${CODE}`);
    await vi.waitFor(() => expect(codeInput()?.value).toBe(CODE));
    expect(calls("/session/device/lookup")).toHaveLength(0);
    button("確認").form!.requestSubmit();
    await vi.waitFor(() => expect(pageText()).toContain("承認するアカウント"));
  });

  it("offers manual entry after OAuth without a code", async () => {
    fake.loggedIn = false;
    await start("/device");
    await vi.waitFor(() => expect(document.querySelector("main a")).toBeTruthy());
    follow(document.querySelector<HTMLAnchorElement>("main a")!);
    await returnFromOAuth();
    await vi.waitFor(() => expect(codeInput()).not.toBeNull());
    expect(codeInput()!.value).toBe("");
    await submitCode(CODE);
    await vi.waitFor(() => expect(pageText()).toContain("承認するアカウント"));
  });

  it("a fresh link discards a previous code, with or without a new code", async () => {
    for (const next of ["", CODE]) {
      sessionStorage.setItem("kaoiro:device-login", "old");
      await start(`/device#code=${next}`);
      await vi.waitFor(() => expect(codeInput()?.value).toBe(next));
      expect(location.hash).toBe("");
      expect(stored()).toBeNull();
    }
  });

  it("blocked storage still permits login and manual entry", async () => {
    fake.loggedIn = false;
    vi.spyOn(window, "sessionStorage", "get").mockImplementation(() => {
      throw new Error("denied");
    });
    try {
      await start(`/device#code=${CODE}`);
      await vi.waitFor(() => expect(document.querySelector("main a")).toBeTruthy());
      expect(location.hash).toBe("");
      follow(document.querySelector<HTMLAnchorElement>("main a")!);
      await returnFromOAuth();
      await vi.waitFor(() => expect(codeInput()?.value).toBe(""));
      await submitCode(CODE);
      await vi.waitFor(() => expect(pageText()).toContain("承認するアカウント"));
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("an empty or blank code cannot be submitted", async () => {
    await start("/device");
    await vi.waitFor(() => expect(codeInput()).not.toBeNull());
    await typeCode("   ");
    button("確認").form!.requestSubmit();
    await Promise.resolve();
    expect(calls("/session/device/lookup")).toHaveLength(0);
  });
});

describe("confirm", () => {
  async function toConfirm(answer: FakeReply = lookupOk()): Promise<void> {
    fake.lookup = () => answer;
    await start(`/device#code=${CODE}`);
    await vi.waitFor(() => expect(codeInput()?.value).toBe(CODE));
    button("確認").form!.requestSubmit();
    await vi.waitFor(() => expect(pageText()).toContain("承認するアカウント"));
  }

  it("shows the normalized code, the client's own claim, the time, the identity and role, and the cross-check advice", async () => {
    await toConfirm(lookupOk({ user_code: CODE, client_id: "some-client", expires_in: 540 }));
    const detail = document.querySelectorAll(
      "dl.info > *, dl.info ~ p, .actions button",
    );
    expect([...detail].map((node) => [
      node.tagName, node.textContent?.replace(/\s+/g, " ").trim(),
    ])).toEqual([
      ["DT", "コード"],
      ["DD", CODE],
      ["DT", "クライアント"],
      ["DD", "some-client (相手の申告のままです。信頼の根拠にはなりません)"],
      ["DT", "発行"],
      ["DD", expect.stringMatching(/\d.*\(たった今\)$/)],
      ["DT", "残り"],
      ["DD", "9 分 0 秒"],
      ["DT", "承認するアカウント"],
      ["DD", "github / alice"],
      ["DT", "権限"],
      ["DD", "operator"],
      ["P", "端末は、このアカウントと権限で接続します。"],
      [
        "P",
        "端末に表示されたコードと同じか確かめてください。"
          + "自分が今始めたログインでなければ、拒否してください。",
      ],
      ["BUTTON", "承認"],
      ["BUTTON", "拒否"],
    ]);
  });

  it("omits the issue time when it cannot be read, and shows another role as given", async () => {
    await toConfirm(lookupOk({ issued_at: "garbage", role: "viewer" }));
    expect(pageText()).not.toContain("発行");
    expect(pageText()).toContain("viewer");
  });

  it("approve sends the server's normalized code and shows the result", async () => {
    await toConfirm();
    fake.decision = () => decisionOk("approved");
    button("承認").click();
    await vi.waitFor(() => expect(pageText()).toContain("承認しました"));
    expect(calls("/session/device/decision")).toEqual([
      expect.objectContaining({
        method: "POST",
        contentType: "application/json",
        body: { user_code: CODE, identity, decision: "approve" },
      }),
    ]);
    expect(pageText()).toContain("数秒で接続します");
    expect(pageText()).toContain("このタブは閉じて構いません。");
  });

  it("a code typed loosely is looked up as typed, and the decision uses the server's normalized form", async () => {
    fake.lookup = () => lookupOk({ user_code: CODE });
    await start("/device");
    await vi.waitFor(() => expect(codeInput()).not.toBeNull());
    await submitCode("  bcd fgh jkl ");
    await vi.waitFor(() => expect(pageText()).toContain("承認するアカウント"));
    expect(calls("/session/device/lookup")[0]!.body).toEqual({ user_code: "bcd fgh jkl" });
    button("承認").click();
    await vi.waitFor(() => expect(pageText()).toContain("承認しました"));
    expect(calls("/session/device/decision")[0]!.body).toEqual({ user_code: CODE, identity, decision: "approve" });
  });

  it("deny sends deny", async () => {
    await toConfirm();
    fake.decision = () => decisionOk("denied");
    button("拒否").click();
    await vi.waitFor(() => expect(pageText()).toContain("拒否しました"));
    expect(pageText()).toContain("このタブは閉じて構いません。");
    expect(calls("/session/device/decision")[0]!.body).toEqual({ user_code: CODE, identity, decision: "deny" });
  });

  it("the result's button starts again with an empty code", async () => {
    await toConfirm();
    button("承認").click();
    await vi.waitFor(() => expect(pageText()).toContain("承認しました"));
    button("別のコードを入力").click();
    await vi.waitFor(() => expect(codeInput()?.value).toBe(""));
    expect(stored()).toBeNull();
  });

  it("a pending decision disables both choices and logout", async () => {
    await toConfirm();
    let release!: (value: FakeReply) => void;
    fake.decision = () => new Promise<FakeReply>((resolve) => (release = resolve));
    button("承認").click();
    await vi.waitFor(() => expect(calls("/session/device/decision")).toHaveLength(1));
    expect(button("承認").disabled).toBe(true);
    expect(button("拒否").disabled).toBe(true);
    expect(button("ログアウト").disabled).toBe(true);
    button("拒否").click();
    expect(calls("/session/device/decision")).toHaveLength(1);

    release(decisionOk("approved"));
    await vi.waitFor(() => expect(pageText()).toContain("承認しました"));
    expect(button("ログアウト").disabled).toBe(false);
  });
});

describe("errors", () => {
  async function toError(answer: FakeReply, via: "lookup" | "decision" = "lookup"): Promise<void> {
    fake.lookup = () => (via === "lookup" ? answer : lookupOk());
    fake.decision = () => answer;
    await start(`/device#code=${CODE}`);
    await vi.waitFor(() => expect(codeInput()?.value).toBe(CODE));
    button("確認").form!.requestSubmit();
    if (via === "decision") {
      await vi.waitFor(() => expect(pageText()).toContain("承認するアカウント"));
      button("承認").click();
    }
    await vi.waitFor(() => expect(document.querySelector("main [role=alert]")).not.toBeNull());
  }

  it("404 unknown_code: says so and goes back to the entry with the code kept", async () => {
    await toError(UNKNOWN_CODE);
    expect(pageText()).toContain("見つかりません");
    button("入力し直す").click();
    await vi.waitFor(() => expect(codeInput()?.value).toBe(CODE));
  });

  it("404 unknown_code: the back button starts again with an empty code", async () => {
    await toError(UNKNOWN_CODE);
    button("最初の画面に戻る").click();
    await vi.waitFor(() => expect(codeInput()?.value).toBe(""));
    expect(pageText()).not.toContain("見つかりません");
  });

  it("410 expired: tells the operator to log in again on the device", async () => {
    await toError(EXPIRED);
    expect(pageText()).toContain("期限が切れています");
    expect(pageText()).toContain("端末でログインをやり直し");
    expect(button("入力し直す")).toBeTruthy();
  });

  it("429 rate_limited: shows retry_after and keeps the input", async () => {
    await toError(RATE_LIMITED);
    expect(pageText()).toContain("30 秒");
    button("入力し直す").click();
    await vi.waitFor(() => expect(codeInput()?.value).toBe(CODE));
  });

  it("409 already_decided on a decision", async () => {
    await toError(ALREADY_DECIDED, "decision");
    expect(pageText()).toContain("すでに承認または拒否されています");
  });

  it("410 on a decision (it expired while the operator read the screen)", async () => {
    await toError(EXPIRED, "decision");
    expect(pageText()).toContain("期限が切れています");
  });

  it("400, 415, 5xx and an unreadable body are one generic error that returns to the entry", async () => {
    for (const answer of [
      reply(400, { error: "invalid_request" }),
      reply(415, { error: "unsupported_media_type" }),
      reply(500, { error: "server_error" }),
      reply(200, { unexpected: true }),
    ]) {
      await toError(answer);
      expect(pageText()).toContain("処理に失敗しました");
      button("入力し直す").click();
      await vi.waitFor(() => expect(codeInput()?.value).toBe(CODE));
    }
  });

  it("a request that fails to complete is the same generic error", async () => {
    fake.lookup = () => Promise.reject(new TypeError("offline"));
    await start(`/device#code=${CODE}`);
    await vi.waitFor(() => expect(codeInput()?.value).toBe(CODE));
    button("確認").form!.requestSubmit();
    await vi.waitFor(() => expect(pageText()).toContain("処理に失敗しました"));
  });

  it("403 oauth_session_required: offers each provider and saves the code before leaving", async () => {
    fake.authMethods = { token: true, oauth: ["github", "google"], device: true };
    await toError(OAUTH_SESSION_REQUIRED);
    expect(pageText()).toContain(
      "共有トークンのログインでは承認できません。下のサービスでログインし直してください。",
    );
    expect(stored()).toBeNull();
    const links = [...document.querySelectorAll<HTMLAnchorElement>("main a.provider-button")];
    expect(links.map((a) => a.getAttribute("href"))).toEqual([
      "/auth/github?device=1", "/auth/google?device=1",
    ]);
    expect(links.map((a) => a.textContent?.trim())).toEqual(["GitHub でログイン", "Google でログイン"]);
    follow(links[0]!);
    expect(stored()).toBe(CODE);
  });

  it("401: says the session ended and goes to OAuth the same way", async () => {
    await toError(UNAUTHORIZED);
    expect(pageText()).toContain("ログインの期限が切れました");
    expect(button("最初の画面に戻る")).toBeTruthy();
    follow(document.querySelector<HTMLAnchorElement>("main a.provider-button")!);
    expect(stored()).toBe(CODE);
    // Back from OAuth the entry is open again with the code in place.
    await returnFromOAuth();
    await vi.waitFor(() => expect(codeInput()?.value).toBe(CODE));
  });
});
