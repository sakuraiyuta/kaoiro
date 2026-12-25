/** Sideways flick on the narrow detail view (issue 1077). */
const MIN_X = 60;
const RATIO = 2;
/** Where a flick may start; everything else in the detail keeps its touch. */
const SURFACE = ".log, .bar, .pinned-slot-main";

/** 1 = next (to the left), -1 = previous, 0 = not a flick. */
export function flickDirection(dx: number, dy: number): -1 | 0 | 1 {
  if (Math.abs(dx) < MIN_X || Math.abs(dx) < RATIO * Math.abs(dy)) return 0;
  return dx < 0 ? 1 : -1;
}

/** Also true at the end of the scroll range. One pixel is layout rounding. */
function scrollsSideways(from: Element, stop: Element): boolean {
  for (let el: Element | null = from; el && el !== stop; el = el.parentElement) {
    if (el.scrollWidth - el.clientWidth > 1 &&
      /auto|scroll/.test(getComputedStyle(el).overflowX)) return true;
  }
  return false;
}

/** Asked when the finger goes down (1 touch) and again when it lifts (0). */
const ready = (event: TouchEvent, touches: 0 | 1): boolean =>
  event.touches.length === touches &&
  matchMedia("(max-width: 939px)").matches && (visualViewport?.scale ?? 1) <= 1;
type FlickParams = { agentId: string | null; onFlick: (direction: -1 | 1) => void };

/** The listeners sit on the document so that a second finger anywhere drops
 *  the flick, not only one on `node`. A touched element that leaves the page
 *  keeps its touchend to itself, which drops the flick as well. */
export function flick(node: HTMLElement, params: FlickParams) {
  const listeners = new AbortController();
  const options = { passive: true, signal: listeners.signal };
  // Numbers, not the Touch: an engine may reuse that object for later events.
  let start: { x: number; y: number } | null = null;
  document.addEventListener("touchstart", (event) => {
    start = null;
    const { target } = event;
    if (!ready(event, 1) || !(target instanceof Element)) return;
    if (!node.contains(target) || !target.closest(SURFACE)) return;
    if (scrollsSideways(target, node)) return;
    start = { x: event.touches[0]!.clientX, y: event.touches[0]!.clientY };
  }, options);
  document.addEventListener("touchend", (event) => {
    const from = start;
    start = null;
    if (!from || !ready(event, 0) || getSelection()?.isCollapsed === false) return;
    const to = event.changedTouches[0]!;
    const direction = flickDirection(to.clientX - from.x, to.clientY - from.y);
    if (direction !== 0) params.onFlick(direction);
  }, options);
  document.addEventListener("touchcancel", () => { start = null; }, options);
  return {
    update(next: FlickParams): void {
      // Another agent took over the view; a mere rerender keeps the flick.
      if (next.agentId !== params.agentId) start = null;
      params = next;
    },
    destroy: () => listeners.abort(),
  };
}
