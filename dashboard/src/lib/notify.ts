// Hand-wait notifications (#7): alert the operator the moment an agent hands
// control back or asks for a decision. A backgrounded tab can send a
// notification plus a short, per-state cue sound. Mobile browsers can use
// the registered service worker when the page constructor is unavailable.

import { currentLocale, msg } from "./i18n/index.svelte";
import { expressionFor } from "./expression";
import type { Envelope } from "./protocol";
import { agentTurnEnds, settings } from "./settings.svelte";
import inputSound from "./sounds/input.wav";
import permissionSound from "./sounds/permission.wav";

/** States that hand control back to the operator. */
const WAIT_STATES = new Set([
  "waiting_input",
  "waiting_permission",
  "waiting_question",
]);

let registration: Promise<ServiceWorkerRegistration | null> = Promise.resolve(null);
let warned = false;

export function registerNotificationWorker(): void {
  try {
    registration = navigator.serviceWorker
      .register("/notification-worker/sw.js")
      .catch(() => null);
  } catch {
    registration = Promise.resolve(null);
  }
}

export function activeRegistration(): Promise<ServiceWorkerRegistration | null> {
  return new Promise((resolve) => {
    let finished = false;
    let worker: ServiceWorker | undefined;
    const finish = (result: ServiceWorkerRegistration | null) => {
      finished = true;
      clearTimeout(timer);
      worker?.removeEventListener("statechange", changed);
      resolve(result);
    };
    let current: ServiceWorkerRegistration | null = null;
    const changed = () => {
      if (current?.active?.state === "activated") finish(current);
      else if (worker?.state === "redundant") finish(null);
    };
    const timer = setTimeout(() => finish(null), 5000);
    void registration.then((result) => {
      if (finished) return;
      current = result;
      if (!result) return finish(null);
      worker = result.active ?? result.installing ?? result.waiting ?? undefined;
      if (!worker) return finish(null);
      worker.addEventListener("statechange", changed);
      changed();
    });
  });
}

async function showWorkerNotification(
  title: string,
  options: () => NotificationOptions,
  current: () => boolean = () => true,
): Promise<void> {
  try {
    const active = await activeRegistration();
    if (!active) throw new Error("notification worker unavailable");
    if (current()) await active.showNotification(title, options());
  } catch {
    if (!warned) {
      warned = true;
      console.warn("Unable to show a hand-wait notification");
    }
  }
}

/**
 * True only when an agent crosses from a non-wait state into a wait state, so
 * the operator is alerted once per hand-off rather than on every envelope
 * while waiting. A request directly after a turn end also needs an
 * alert, especially when the turn-end cue is disabled. A
 * first-seen agent (prev undefined) that arrives already waiting counts as a
 * transition.
 */
export function isWaitTransition(
  prev: string | undefined,
  next: string,
): boolean {
  return WAIT_STATES.has(next) && (
    !WAIT_STATES.has(prev ?? "") ||
    (prev === "waiting_input" && next !== prev)
  );
}

export interface NotificationContent {
  title: string;
  body: string;
}

/** Keep the state label separate from the localized notification kind. */
export function waitNotificationContent(
  envelope: Envelope,
): NotificationContent {
  const kind = envelope.state === "waiting_input"
    ? msg().app.turnEnd : msg().app.operatorRequest;
  return {
    title: `${kind} - ${envelope.display_name ?? envelope.agent_id}`,
    body: expressionFor(envelope.state).label,
  };
}

/** Ask for desktop-notification permission once, while it is still undecided.
 *  No-op where the API is absent (non-secure context / test env). */
export function requestNotificationPermission(): void {
  if (typeof Notification === "undefined") return;
  if (Notification.permission === "default") {
    void Notification.requestPermission();
  }
}

/** The cue sound URL for a wait state, or undefined for any other state
 *  (which never raises an alert). */
export function soundUrlFor(state: string): string | undefined {
  if (state === "waiting_input") return inputSound;
  if (state === "waiting_permission") return permissionSound;
  // Reuse the permission cue for the question hand-off (no separate asset).
  if (state === "waiting_question") return permissionSound;
  return undefined;
}

/** Play the per-state cue for a wait-state envelope. Best-effort: silent
 *  where the HTMLAudioElement API is absent (test/node) or autoplay is
 *  blocked by browser policy until a user gesture. Respects the operator's
 *  notification-sound settings (#85): muted when disabled, scaled by volume. */
function playWaitSound(state: string): void {
  if (!settings.notificationSoundEnabled) return;
  const url = soundUrlFor(state);
  if (url === undefined || typeof Audio === "undefined") return;
  try {
    const audio = new Audio(url);
    audio.volume = settings.notificationSoundVolume;
    void audio.play().catch(() => {
      // Autoplay may be blocked until a user gesture; ignore.
    });
  } catch {
    // Some contexts forbid constructing Audio; never break notification.
  }
}

/** Fire the hand-wait alert for a wait-state envelope: a notification
 *  (when granted) tagged by agent so repeats replace rather than stack, plus a
 *  beep. Safe to call where the APIs are missing. */
export function notifyWait(
  envelope: Envelope,
  current: () => boolean = () => true,
  preview: () => string | undefined = () => undefined,
  push = false,
): void {
  const enabled = () =>
    envelope.state !== "waiting_input" ||
    (settings.notifyTurnEnds && agentTurnEnds(envelope.agent_id));
  if (!enabled()) return;
  const { title, body } = waitNotificationContent(envelope);
  const valid = () => current() && enabled();
  if (push && typeof Notification !== "undefined" &&
      Notification.permission === "granted") {
    const language = currentLocale();
    const wait = { name: envelope.display_name || envelope.agent_id,
      kind: envelope.state };
    void activeRegistration().then((active) => {
      if (!valid()) return;
      if (active?.active) {
        active.active.postMessage({ type: "kaoiro:wait", wait, language });
      } else {
        showNotification(title, { body, tag: "kaoiro:wait" }, valid);
      }
    });
  } else {
    showNotification(title, () => ({
      body: settings.notificationSummaryEnabled ? preview() ?? body : body,
      tag: `kaoiro:${envelope.agent_id}`,
    }), valid);
  }
  playWaitSound(envelope.state);
}

export function notifyEscalation(sender: string, current: () => boolean): void {
  const copy = msg().app;
  // Omit the tag so a second decision cannot replace the first.
  showNotification(`${copy.operatorRequest} - ${sender}`,
    { body: copy.peerEscalation }, current);
  playWaitSound("waiting_permission");
}

export function notifyActionMarker(
  agentId: string,
  markerId: string,
  title: string,
  body: string,
  current: () => boolean,
): void {
  showNotification(
    title, { body, tag: `kaoiro:action-needed:${agentId}:${markerId}` }, current,
  );
  playWaitSound("waiting_input");
}

function showNotification(
  title: string,
  options: NotificationOptions | (() => NotificationOptions),
  current: () => boolean = () => true,
): void {
  const resolve = typeof options === "function" ? options : () => options;
  if (
    typeof Notification !== "undefined" &&
    Notification.permission === "granted"
  ) {
    try {
      if (current()) new Notification(title, resolve());
    } catch {
      void showWorkerNotification(title, resolve, current);
    }
  }
}
