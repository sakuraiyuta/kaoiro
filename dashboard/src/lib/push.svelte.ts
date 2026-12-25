import { currentLocale } from "./i18n/index.svelte";
import { activeRegistration } from "./notify";
import { mutedTurnEnds, settings } from "./settings.svelte";

const url = "/api/push";
const consent = "kaoiro:push-consent:v1";

async function deviceId(subscription: PushSubscription): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256",
    new TextEncoder().encode(subscription.endpoint));
  return Array.from(new Uint8Array(hash),
    (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function preferences(): string {
  return JSON.stringify({ language: currentLocale(),
    turn_ends: settings.notifyTurnEnds, excluded: mutedTurnEnds() });
}

async function write(method: "PUT" | "DELETE", body: string): Promise<void> {
  const response = await fetch(url, {
    method, headers: { "content-type": "application/json" },
    body,
  });
  if (!response.ok) throw new Error("push registration");
}

export class PushDevice {
  available = $state(false);
  enabled = $state(false);
  expires = $state<number | null>(null);
  warning = $state(false);
  busy = $state(false);
  #user: string | undefined;
  #queue: Promise<void> = Promise.resolve();
  #session = 0;
  #warned = false;
  #registration: ServiceWorkerRegistration | undefined;
  #subscription: PushSubscription | undefined;
  #key: string | undefined;
  #saved: string | undefined;

  open(user: string): void {
    if (user === this.#user) return;
    this.#user = user;
    this.#warned = this.warning = this.enabled = this.available = false;
    this.expires = null;
    this.#registration = this.#subscription = this.#key = this.#saved = undefined;
    this.#run(async (current) => {
      const owner = localStorage.getItem(consent);
      if (owner !== null && owner !== user) localStorage.removeItem(consent);
      const registration = await activeRegistration();
      if (!current()) return;
      if (!registration?.pushManager) throw new Error("push worker unavailable");
      this.#registration = registration;
      const subscription = await registration.pushManager.getSubscription();
      const config = await this.#status(subscription);
      if (!current()) return;
      this.#key = config.public_key;
      this.available = !!this.#key;
      if (!this.available) throw new Error("push keys unavailable");
      if (subscription && (owner !== user || !config.expires_at)) {
        await subscription.unsubscribe();
      } else if (subscription) {
        this.#subscription = subscription;
        this.expires = config.expires_at ?? null;
        this.enabled = true;
        return;
      }
      if (current() && user && owner === user) {
        await this.#enroll(await this.#subscribe(), current);
      }
    }, ++this.#session, true);
  }

  reset(): void {
    ++this.#session;
    this.#user = undefined;
    this.enabled = this.warning = this.available = this.busy = false;
  }

  stop(clear = false): void {
    if (!clear && this.#user === undefined) return;
    this.reset();
    if (clear) {
      try { localStorage.removeItem(consent); } catch { /* Storage disabled. */ }
    }
    this.#queue = this.#queue.then(async () => {
      const registration = await activeRegistration();
      await (await registration?.pushManager?.getSubscription())?.unsubscribe();
    }).catch(() => {});
  }

  toggle(): void {
    if (this.busy || this.#user === undefined || !this.available) return;
    if (this.enabled) {
      this.enabled = false;
      this.expires = null;
      this.#run(async (current) => {
        localStorage.removeItem(consent);
        const subscription = this.#subscription;
        this.#subscription = undefined;
        if (!subscription) return;
        const id = await deviceId(subscription);
        try {
          await subscription.unsubscribe();
        } finally {
          if (current()) await write("DELETE", JSON.stringify({ device: id }));
        }
      });
    } else {
      const subscription = this.#subscribe().catch(() => null);
      this.#run(async (current) => {
        const granted = await subscription;
        if (!granted) throw new Error("push subscription");
        await this.#enroll(granted, current);
        if (current()) localStorage.setItem(consent, this.#user!);
      });
    }
  }

  sync(): void {
    if (!this.enabled) return;
    const next = preferences();
    this.#run(async (current) => {
      if (this.enabled && next !== this.#saved && this.#subscription) {
        await this.#save(this.#subscription, next, current);
      }
    }, this.#session, true);
  }

  #run(action: (current: () => boolean) => Promise<void>,
       session = this.#session, automatic = false): void {
    const current = () => session === this.#session;
    this.busy = true;
    this.#queue = this.#queue.then(async () => {
      if (current()) await action(current);
    }).catch(() => {
      if (!current() || this.#warned) return;
      if (!automatic || this.#hasConsent()) {
        this.warning = this.#warned = true;
      }
    }).finally(() => { if (current()) this.busy = false; });
  }

  #hasConsent(): boolean {
    try {
      return localStorage.getItem(consent) === this.#user;
    } catch {
      return false;
    }
  }

  #subscribe(): Promise<PushSubscription> {
    return this.#registration!.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: this.#key!,
    });
  }

  async #enroll(subscription: PushSubscription, current: () => boolean) {
    if (!current()) return;
    await this.#save(subscription, preferences(), current);
    if (current()) {
      this.#subscription = subscription;
      this.enabled = true;
      this.warning = false;
    }
  }

  async #save(sub: PushSubscription, next: string, current: () => boolean) {
    await write("PUT", JSON.stringify({ ...JSON.parse(next),
      endpoint: sub.endpoint }));
    if (!current()) return;
    const config = await this.#status(sub);
    if (current()) {
      this.#saved = next;
      this.expires = config.expires_at ?? null;
    }
  }

  async #status(sub: PushSubscription | null): Promise<{
    public_key?: string; expires_at?: number | null;
  }> {
    const headers = new Headers();
    if (sub) headers.set("x-push-device", await deviceId(sub));
    const response = await fetch(url, { headers, cache: "no-store" });
    if (!response.ok) throw new Error("push status");
    return response.json();
  }
}
