import "./isolation.setup";
// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { flick, flickDirection } from "../src/lib/flick";

it.each([
  [-60, 0, 1], [60, 0, -1], [-59, 0, 0], [59, 0, 0],
  [-120, 60, 1], [120, -60, -1], [-120, 61, 0], [120, -61, 0],
])("reads a move of %i, %i as %i", (dx, dy, direction) => {
  expect(flickDirection(dx, dy)).toBe(direction);
});

let narrow: boolean, scale: number, action: ReturnType<typeof flick>;
const onFlick = vi.fn();
const one = (selector: string) => document.querySelector<HTMLElement>(selector)!;
beforeEach(() => {
  [narrow, scale] = [true, 1];
  vi.stubGlobal("matchMedia", (q: string) => ({ matches: narrow && q === "(max-width: 939px)" }));
  vi.stubGlobal("visualViewport", { get scale() { return scale; } });
  document.body.innerHTML = `<header class="log"></header><main><i class="bar"></i>
    <div class="log"><p>text</p><pre style="overflow-x: auto"></pre></div>
    <i class="pinned-slot-main"></i><i class="composer"></i></main>`;
  action = flick(one("main"), { agentId: "a", onFlick });
});
afterEach(() => { action.destroy(); onFlick.mockReset(); vi.unstubAllGlobals(); });
function touch(type: string, on: string, touches: number, clientX = 0,
  finger = { clientX, clientY: 0 }): void {
  one(on).dispatchEvent(Object.assign(new Event(type, { bubbles: true }),
    { touches: Array(touches).fill(finger), changedTouches: [finger] }));
}
const wide = (px: number) => Object.defineProperty(one("pre"), "scrollWidth", { value: px });

type Step = (() => unknown) | undefined;
it.each<[string, string, number, Step?, Step?]>([
  ["the conversation", "p", 1],
  ["the top row", ".bar", 1],
  ["the open pinned area", ".pinned-slot-main", 1],
  ["the composer", ".composer", 0],
  ["outside the detail", "header", 0],
  ["code that fits but for rounding", "pre", 1, undefined, () => wide(1)],
  ["code that scrolls", "pre", 0, undefined, () => wide(2)],
  ["a wide layout that narrows", "p", 0, () => { narrow = true; }, () => { narrow = false; }],
  ["a narrow layout that widens", "p", 0, () => { narrow = false; }],
  ["a zoomed page that zooms out", "p", 0, () => { scale = 1; }, () => { scale = 2; }],
  ["a page that zooms in", "p", 0, () => { scale = 2; }],
  ["two fingers", "p", 0, () => touch("touchstart", "p", 2)],
  ["a second finger elsewhere that lifts first", "p", 0,
    () => { touch("touchstart", "header", 2); touch("touchend", "header", 1); }],
  ["a cancelled touch", "p", 0, () => touch("touchcancel", "p", 0)],
  ["text being selected", "p", 0, () => getSelection()!.selectAllChildren(one("p"))],
  ["an agent that changes", "p", 0, () => action.update({ agentId: "b", onFlick })],
  ["a rerender of the same agent", "p", 1, () => action.update({ agentId: "a", onFlick })],
  ["a detail that closes", "p", 0, () => action.destroy()],
])("a flick on %s (%s) switches %i times", (_name, on, times, during, before) => {
  getSelection()!.removeAllRanges();
  before?.();
  touch("touchstart", on, 1, 200);
  during?.();
  touch("touchend", on, 0, 100);
  expect(onFlick.mock.calls).toEqual(Array(times).fill([1]));
});

it("compares with where the finger went down when its Touch object is reused", () => {
  const finger = { clientX: 200, clientY: 0 };
  touch("touchstart", "p", 1, 0, finger);
  finger.clientX = 100;
  touch("touchend", "p", 0, 0, finger);
  expect(onFlick.mock.calls).toEqual([[1]]);
});
