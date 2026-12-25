import "./isolation.setup";
// @vitest-environment jsdom
import { mount, tick, unmount } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import StatusLineHistoryDialog from "../src/lib/StatusLineHistoryDialog.svelte";
import type { StatusLineHistoryEntry } from "../src/lib/statusLine";
import { renderUntrustedInline, renderUntrustedTokens } from "../src/lib/untrustedMarkdown";
import { reactiveObject } from "./reactiveObject.svelte";

// The real renderers, observed: the dialog must parse markdown in full for the
// entries the operator actually looks at, and for no others, and must hand the
// inline renderer only a short summary of a collapsed entry.
vi.mock("../src/lib/untrustedMarkdown", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/untrustedMarkdown")>();
  return {
    ...actual,
    renderUntrustedTokens: vi.fn(actual.renderUntrustedTokens),
    renderUntrustedInline: vi.fn(actual.renderUntrustedInline),
  };
});

// jsdom does not implement HTMLDialogElement.showModal/close; the Modal
// primitive calls them on mount.
if (
  typeof HTMLDialogElement !== "undefined" &&
  typeof HTMLDialogElement.prototype.showModal !== "function"
) {
  HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
    this.removeAttribute("open");
  };
}

const mounted: object[] = [];
const renderCalls = () => vi.mocked(renderUntrustedTokens).mock.calls.length;
const inlineCalls = () => vi.mocked(renderUntrustedInline).mock.calls.map(([text]) => text);

beforeEach(() => {
  vi.mocked(renderUntrustedTokens).mockClear();
  vi.mocked(renderUntrustedInline).mockClear();
});

afterEach(async () => {
  for (const component of mounted.splice(0)) await unmount(component);
  document.body.innerHTML = "";
});

function entry(seq: number, text: string | null, updatedAt = `2026-10-03T12:00:${String(seq % 60).padStart(2, "0")}.000000Z`): StatusLineHistoryEntry {
  return { seq, text, bytes: text === null ? null : text.length, updatedAt };
}

/** A log of `n` entries, newest first: seq n .. 1. */
function log(n: number, text = (seq: number) => `entry ${seq}`): StatusLineHistoryEntry[] {
  return Array.from({ length: n }, (_, i) => entry(n - i, text(n - i)));
}

async function open(
  fetchHistory: (agentId: string) => Promise<StatusLineHistoryEntry[]>,
  props: { refreshKey?: string | null; onClear?: (agentId: string) => Promise<void> } = {},
) {
  const state = reactiveObject({ agentId: "a.one", refreshKey: props.refreshKey ?? "k0" });
  const target = document.createElement("div");
  document.body.append(target);
  mounted.push(
    mount(StatusLineHistoryDialog, {
      target,
      props: {
        get agentId() { return state.agentId; },
        label: "あお",
        fetchHistory,
        get refreshKey() { return state.refreshKey; },
        onClear: props.onClear,
        onClose: () => {},
      },
    }),
  );
  await vi.waitFor(() => expect(target.querySelector(".loading")).toBeNull());
  await tick();
  return { target, state };
}

const items = (target: HTMLElement) => [...target.querySelectorAll<HTMLElement>("li.entry")];

describe("StatusLineHistoryDialog", () => {
  it("renders only the latest entry as markdown when it opens, however long the log is", async () => {
    const { target } = await open(async () => log(100));

    expect(items(target)).toHaveLength(100);
    expect(renderCalls()).toBe(1);
    expect(items(target)[0]!.querySelector(".untrusted-markdown")).not.toBeNull();
    // Older entries show their first line as plain text, and offer to expand.
    expect(items(target)[1]!.querySelector(".first-line")?.textContent).toBe("entry 99");
    expect(items(target)[1]!.querySelector(".toggle")?.textContent).toBe("展開");
  });

  it("parses nothing in full for 99 collapsed pathological entries", async () => {
    const hostile = ">".repeat(3000);
    const { target } = await open(async () => [entry(100, "# latest"), ...log(99, () => hostile).map((e, i) => ({ ...e, seq: 99 - i }))]);

    expect(items(target)).toHaveLength(100);
    expect(renderCalls()).toBe(1);
  });

  it("draws a collapsed entry's first line as inline markdown, with nothing pressable in it", async () => {
    const text = (seq: number) => `**bold ${seq}** [issue](https://e.test/${seq}) <img src=x onerror=alert(1)>\nsecond line`;
    const { target } = await open(async () => log(3, text));

    const collapsed = items(target)[1]!;
    expect(collapsed.querySelector(".first-line strong")?.textContent).toBe("bold 2");
    expect(collapsed.querySelector(".first-line span.md-link")?.textContent).toBe("issue");
    expect(collapsed.querySelector(".first-line")?.textContent).toContain("<img src=x onerror=alert(1)>");
    expect(collapsed.querySelector(".first-line")?.textContent).not.toContain("second line");
    expect(collapsed.querySelector(".first-line a, .first-line img, .first-line button, .first-line div, .first-line p")).toBeNull();
    // The unexpanded entries were never parsed in full.
    expect(renderCalls()).toBe(1);
  });

  it("switches to the full profile when the entry is expanded, with real links", async () => {
    const { target } = await open(async () => log(3, (seq) => `**b${seq}** [issue](https://e.test/${seq})`));
    const second = items(target)[1]!;
    expect(second.querySelector("a")).toBeNull();

    second.querySelector<HTMLButtonElement>(".toggle")!.click();
    await tick();
    await vi.waitFor(() => expect(document.querySelectorAll('[data-markdown-state="pending"]')).toHaveLength(0));

    expect(second.querySelector(".first-line")).toBeNull();
    const link = second.querySelector<HTMLAnchorElement>("a")!;
    expect(link.getAttribute("href")).toBe("https://e.test/2");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer nofollow");
    expect(renderCalls()).toBe(2);
  });

  it("cuts a long first line before it is parsed", async () => {
    const longLine = "*a _b".repeat(3000);
    const { target } = await open(async () => [entry(2, "# latest"), entry(1, longLine)]);

    const summarised = inlineCalls().filter((text) => text !== "");
    expect(summarised).toHaveLength(1);
    expect(Array.from(summarised[0]!).length).toBeLessThanOrEqual(161);
    expect(summarised[0]!.endsWith("…")).toBe(true);
    expect(items(target)[1]!.querySelector(".first-line")?.textContent?.endsWith("…")).toBe(true);
  });

  it("shows a first line that draws nothing as the text the author wrote", async () => {
    const { target } = await open(async () => [entry(2, "# latest"), entry(1, "---\nrest")]);

    expect(items(target)[1]!.querySelector(".first-line")?.textContent?.trim()).toBe("---");
  });

  it("renders an older entry only once it is expanded, and not again on collapse", async () => {
    const { target } = await open(async () => log(5, (seq) => `# heading ${seq}`));
    expect(renderCalls()).toBe(1);

    items(target)[2]!.querySelector<HTMLButtonElement>(".toggle")!.click();
    await tick();
    await vi.waitFor(() => expect(document.querySelectorAll('[data-markdown-state="pending"]')).toHaveLength(0));

    expect(renderCalls()).toBe(2);
    expect(items(target)[2]!.querySelector("h1")?.textContent).toBe("heading 3");
    expect(items(target)[2]!.querySelector(".toggle")?.textContent).toBe("折りたたむ");

    items(target)[2]!.querySelector<HTMLButtonElement>(".toggle")!.click();
    await tick();
    await vi.waitFor(() => expect(document.querySelectorAll('[data-markdown-state="pending"]')).toHaveLength(0));

    expect(items(target)[2]!.querySelector("h1")).toBeNull();
    expect(renderCalls()).toBe(2);
  });

  it("re-reads on a new line, parses only the new latest, and does not re-parse an expanded entry", async () => {
    let current = log(5, (seq) => `# heading ${seq}`);
    const { target, state } = await open(async () => current);
    items(target)[3]!.querySelector<HTMLButtonElement>(".toggle")!.click();
    await tick();
    await vi.waitFor(() => expect(document.querySelectorAll('[data-markdown-state="pending"]')).toHaveLength(0));
    expect(renderCalls()).toBe(2);

    current = [entry(6, "# heading 6"), ...current];
    state.refreshKey = "k1";
    await vi.waitFor(() => expect(items(target)).toHaveLength(6));
    await tick();
    await vi.waitFor(() => expect(document.querySelectorAll('[data-markdown-state="pending"]')).toHaveLength(0));

    expect(renderCalls()).toBe(3);
    expect(items(target)[0]!.querySelector("h1")?.textContent).toBe("heading 6");
    // The expanded entry (seq 2) is still expanded, with the same rendering.
    expect(items(target).find((li) => li.dataset.seq === "2")!.querySelector("h1")?.textContent).toBe("heading 2");
  });

  it("shows a clear as (クリア) with no markdown", async () => {
    const { target } = await open(async () => [entry(3, null), entry(2, "was set"), entry(1, null)]);

    expect(items(target)[0]!.querySelector(".cleared")?.textContent).toBe("(クリア)");
    expect(items(target)[2]!.querySelector(".cleared")?.textContent).toBe("(クリア)");
    expect(renderCalls()).toBe(0);
  });

  it("renders the latest as sanitized markdown and shows hostile markup literally", async () => {
    const { target } = await open(async () => [entry(1, "# Title\n\n<img src=x onerror=alert(1)> [x](javascript:alert(1))")]);

    expect(target.querySelector("h1")?.textContent).toBe("Title");
    expect(target.querySelector("img")).toBeNull();
    expect(target.querySelector("a")).toBeNull();
    expect(target.textContent).toContain("<img src=x onerror=alert(1)>");
  });

  it("says so when there is no log", async () => {
    const { target } = await open(async () => []);

    expect(target.querySelector(".empty")?.textContent).toBe("履歴はありません");
  });

  it("clears the list and says the log cannot be shown when the agent left the set the viewer may see", async () => {
    let fail = false;
    const { target, state } = await open(async () => {
      if (fail) throw new Error("unknown_agent");
      return log(3);
    });
    expect(items(target)).toHaveLength(3);

    fail = true;
    state.refreshKey = "k1";
    await vi.waitFor(() => expect(target.querySelector(".notice")).not.toBeNull());

    expect(target.querySelector(".notice")?.textContent).toBe("このエージェントの履歴は現在表示できません");
    expect(items(target)).toHaveLength(0);
  });

  it("keeps the last log and says it is temporarily unavailable", async () => {
    let fail = false;
    const { target, state } = await open(async () => {
      if (fail) throw new Error("status_line_unavailable");
      return log(3);
    });

    fail = true;
    state.refreshKey = "k1";
    await vi.waitFor(() => expect(target.querySelector(".notice")).not.toBeNull());

    expect(target.querySelector(".notice")?.textContent).toBe("履歴を一時的に取得できません");
    expect(items(target)).toHaveLength(3);
  });

  it("clears the notice once a later read succeeds", async () => {
    let fail = true;
    const { target, state } = await open(async () => {
      if (fail) throw new Error("status_line_unavailable");
      return log(2);
    });
    expect(target.querySelector(".notice")).not.toBeNull();

    fail = false;
    state.refreshKey = "k1";
    await vi.waitFor(() => expect(items(target)).toHaveLength(2));

    expect(target.querySelector(".notice")).toBeNull();
  });

  it("ignores a reply that arrives after a newer read", async () => {
    const resolvers: Array<(entries: StatusLineHistoryEntry[]) => void> = [];
    const fetchHistory = () => new Promise<StatusLineHistoryEntry[]>((resolve) => resolvers.push(resolve));
    const state = reactiveObject({ refreshKey: "k0" });
    const target = document.createElement("div");
    document.body.append(target);
    mounted.push(
      mount(StatusLineHistoryDialog, {
        target,
        props: {
          agentId: "a.one",
          label: "あお",
          fetchHistory,
          get refreshKey() { return state.refreshKey; },
          onClose: () => {},
        },
      }),
    );
    await tick();
    await vi.waitFor(() => expect(document.querySelectorAll('[data-markdown-state="pending"]')).toHaveLength(0));
    state.refreshKey = "k1";
    await vi.waitFor(() => expect(resolvers).toHaveLength(2));

    resolvers[1]!(log(2));
    await vi.waitFor(() => expect(items(target)).toHaveLength(2));
    resolvers[0]!(log(5));
    await tick();
    await vi.waitFor(() => expect(document.querySelectorAll('[data-markdown-state="pending"]')).toHaveLength(0));
    await Promise.resolve();

    expect(items(target)).toHaveLength(2);
  });

  it("hides clear without onClear, confirms before calling it, and reloads cleared log", async () => {
    expect((await open(async () => log(2))).target.querySelector(".clear")).toBeNull();
    let current = log(2);
    const onClear = vi.fn(async () => { current = [entry(3, null)]; });
    const spy = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    try {
      const { target } = await open(async () => current, { onClear });
      const btn = target.querySelector<HTMLButtonElement>(".clear")!;
      btn.click(); await tick();
      expect(onClear).not.toHaveBeenCalled();
      btn.click();
      await vi.waitFor(() => expect(items(target)).toHaveLength(1));
      expect(spy.mock.calls[0]![0]).toMatch(/会話の記録.*無効/s);
      expect(onClear).toHaveBeenCalledWith("a.one");
      expect(items(target)[0]!.querySelector(".cleared")?.textContent).toBe("(クリア)");
      expect(btn.disabled).toBe(true);
    } finally { spy.mockRestore(); }
  });

  it("drops text on clear even if reload fails, and distinguishes error notices", async () => {
    let failRead = false, clearErr: Error | null = null;
    const spy = vi.spyOn(window, "confirm").mockReturnValue(true);
    try {
      const { target } = await open(
        async () => { if (failRead) throw new Error("status_line_unavailable"); return [entry(1, "secret")]; },
        { onClear: async () => { if (clearErr) throw clearErr; failRead = true; } },
      );
      const btn = target.querySelector<HTMLButtonElement>(".clear")!;
      for (const [err, want] of [[new Error("status_line_unavailable"), "消去を確認できませんでした"], [new Error("forbidden"), "消去されていません（forbidden）"], [new Error("timeout"), "消去を確認できませんでした"], [null, "履歴を一時的に取得できません"]] as const) {
        clearErr = err; btn.click();
        await vi.waitFor(() => { expect(target.querySelector(".notice")?.textContent).toContain(want); if (err) expect(btn.disabled).toBe(false); });
      }
      expect(target.textContent).not.toContain("secret");
      expect(items(target)).toHaveLength(0);
    } finally { spy.mockRestore(); }
  });

  it("ignores double press and stale in-flight clear replies after agent switch or close", async () => {
    const defer = () => { let ok!: () => void, no!: (e: Error) => void; return { p: new Promise<void>((a, b) => { ok = a; no = b; }), ok, no }; };
    const spy = vi.spyOn(window, "confirm").mockReturnValue(true);
    try {
      const d1 = defer(); const onClear1 = vi.fn(() => d1.p);
      const { target: t1 } = await open(async () => log(2), { onClear: onClear1 });
      const b1 = t1.querySelector<HTMLButtonElement>(".clear")!;
      b1.click(); b1.click(); b1.dispatchEvent(new MouseEvent("click")); await tick();
      expect(b1.disabled).toBe(true); b1.click();
      expect(onClear1).toHaveBeenCalledTimes(1); expect(spy).toHaveBeenCalledTimes(1);
      d1.ok(); await vi.waitFor(() => expect(b1.disabled).toBe(false));

      for (const how of ["ok", "fail"] as const) {
        const d = defer(); const onClear = vi.fn(() => d.p); let reads = 0;
        const { target, state } = await open(async (id) => { reads += 1; return [entry(id === "a.one" ? 1 : 5, `text of ${id}`)]; }, { onClear });
        const b = target.querySelector<HTMLButtonElement>(".clear")!;
        b.click(); await tick(); state.agentId = "a.two";
        await vi.waitFor(() => expect(target.textContent).toContain("text of a.two"));
        expect(b.disabled).toBe(false); const before = reads;
        if (how === "ok") d.ok(); else d.no(new Error("forbidden"));
        await new Promise((r) => setTimeout(r, 20));
        expect(target.textContent).toContain("text of a.two"); expect(target.querySelector(".notice")).toBeNull();
        expect(reads).toBe(before); expect(onClear.mock.calls).toEqual([["a.one"]]);
      }

      const d3 = defer(); let reads3 = 0;
      const { target: t3 } = await open(async () => { reads3 += 1; return log(2); }, { onClear: () => d3.p });
      t3.querySelector<HTMLButtonElement>(".clear")!.click(); await tick();
      await unmount(mounted.pop()!); d3.ok(); await new Promise((r) => setTimeout(r, 20));
      expect(reads3).toBe(1);
    } finally { spy.mockRestore(); }
  });
});
