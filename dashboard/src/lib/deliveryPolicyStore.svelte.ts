import { own } from "./personaName";
import { msg } from "./i18n/index.svelte";
import type { Envelope, KaoiroConnection } from "./protocol";
import { DeliveryPolicyError, parseDeliveryPolicy, unknownDeliveryPolicy, hasDeliveryMechanism,
  type DeliveryPolicy, type DeliveryPolicyView } from "./deliveryPolicy";

// What a notice says, kept apart from its wording: decisions look at the kind,
// never at the translated text, so a language switch cannot change them.
type NoticeKind =
  | "saveUnconfirmed"
  | "saveUnconfirmedRefreshFailed"
  | "refreshFailed"
  | "conflictReselectAfterRefresh"
  | "saveFailed"
  | "conflictReselect";

export class DeliveryPolicyStore {
  views = $state<Record<string, DeliveryPolicyView>>({});
  notices = $state<Record<string, string>>({});
  saving = $state<Record<string, boolean>>({});
  reading = $state<Record<string, boolean>>({});
  available = $state(false);
  generation = $state(0);
  private ready = false;
  private buffered = new Map<string, DeliveryPolicyView>();
  private versions = new Map<string, number>();
  private floors = new Map<string, number>();
  private noticeEpochs = new Map<string, number>();
  private noticeKinds = new Map<string, NoticeKind>();
  private requests = new Map<string, symbol>();
  private reads = new Map<string, symbol>();

  constructor(private access: () => { connection: KaoiroConnection | null; operator: boolean; connected: boolean }) {}

  reset(): void {
    this.generation++;
    this.available = false;
    this.ready = false;
    this.views = {}; this.notices = {}; this.saving = {}; this.reading = {};
    this.noticeKinds.clear();
    this.buffered.clear(); this.versions.clear(); this.floors.clear(); this.requests.clear(); this.reads.clear(); this.noticeEpochs.clear();
  }
  disconnect(): void {
    this.generation++;
    this.available = false;
    this.saving = {}; this.reading = {};
    this.requests.clear(); this.reads.clear();
  }
  snapshot(agents: Record<string, Envelope>): void {
    this.views = Object.fromEntries(Object.entries(agents).map(([id, envelope]) =>
      [id, this.buffered.get(id) ?? parseDeliveryPolicy(envelope.ext?.delivery_policy)]));
    this.buffered.clear();
    this.ready = true;
  }
  seed(envelope: Envelope): void {
    if (!Object.hasOwn(this.views, envelope.agent_id)) {
      this.views = { ...this.views, [envelope.agent_id]: parseDeliveryPolicy(envelope.ext?.delivery_policy) };
    }
  }
  event(id: string, view: DeliveryPolicyView): void {
    if (!this.ready) {
      if (this.buffered.has(id) || this.buffered.size < 200) this.buffered.set(id, view);
      return;
    }
    if (!Object.hasOwn(this.views, id)) return;
    this.observe(id, view);
  }
  private observe(id: string, view: DeliveryPolicyView): void {
    this.versions.set(id, (this.versions.get(id) ?? 0) + 1);
    const floor = this.floors.get(id);
    if (floor !== undefined && view.revision !== undefined && view.revision < floor) return;
    this.views = { ...this.views, [id]: view };
    if (view.revision !== undefined && floor !== undefined && view.revision >= floor) this.floors.delete(id);
    this.setNotice(id, null);
  }
  remove(id: string): void {
    const { [id]: _view, ...views } = this.views; this.views = views;
    const { [id]: _notice, ...notices } = this.notices; this.notices = notices;
    this.noticeKinds.delete(id);
    this.buffered.delete(id); this.versions.delete(id); this.floors.delete(id); this.requests.delete(id);
    this.reads.delete(id); this.noticeEpochs.delete(id);
    const { [id]: _saving, ...saving } = this.saving; this.saving = saving;
    const { [id]: _reading, ...reading } = this.reading; this.reading = reading;
  }
  /** Shows a notice in the current language; null clears it. */
  private setNotice(id: string, kind: NoticeKind | null): void {
    if (kind === null) this.noticeKinds.delete(id); else this.noticeKinds.set(id, kind);
    this.notices = { ...this.notices, [id]: kind === null ? "" : msg().deliveryPolicy[kind] };
  }
  clearNotice(id: string): void {
    this.noticeEpochs.set(id, (this.noticeEpochs.get(id) ?? 0) + 1);
    this.setNotice(id, null);
  }
  private authorized(): KaoiroConnection | null {
    const access = this.access();
    return this.available && access.operator && access.connected ? access.connection : null;
  }
  async refresh(id: string, reportFailure = true): Promise<void> {
    const connection = this.authorized();
    if (!connection || !Object.hasOwn(this.views, id) || own(this.reading, id)) return;
    const generation = this.generation;
    const noticeEpoch = this.noticeEpochs.get(id) ?? 0;
    const version = this.versions.get(id) ?? 0;
    const token = Symbol(); this.reads.set(id, token);
    const current = () => generation === this.generation && this.reads.get(id) === token;
    this.reading = { ...this.reading, [id]: true };
    try {
      const view = await connection.getDeliveryPolicy(id);
      if (!current() || !this.authorized() || !Object.hasOwn(this.views, id) ||
          version !== (this.versions.get(id) ?? 0)) return;
      this.observe(id, view);
    } catch {
      if (reportFailure && current() && noticeEpoch === (this.noticeEpochs.get(id) ?? 0)) this.setNotice(id, this.noticeKinds.get(id) === "saveUnconfirmed" ? "saveUnconfirmedRefreshFailed" : "refreshFailed");
    } finally {
      if (current()) { this.reads.delete(id); this.reading = { ...this.reading, [id]: false }; }
    }
  }
  async set(id: string, policy: DeliveryPolicy, ownerConnected: boolean): Promise<void> {
    const connection = this.authorized();
    const view = own(this.views, id) ?? unknownDeliveryPolicy();
    if (!connection || !ownerConnected || own(this.saving, id) || !view.revision || !view.wrapper_support ||
        !hasDeliveryMechanism(view.mechanisms) || view.policy === policy) return;
    const generation = this.generation;
    const noticeEpoch = this.noticeEpochs.get(id) ?? 0;
    const token = Symbol(); this.requests.set(id, token);
    const version = this.versions.get(id) ?? 0;
    this.saving = { ...this.saving, [id]: true };
    this.setNotice(id, null);
    const current = () => generation === this.generation && this.requests.get(id) === token &&
      Object.hasOwn(this.views, id) && this.authorized() !== null;
    try {
      const accepted = await connection.setDeliveryPolicy(id, policy, view.revision);
      if (!current()) return;
      const observed = this.views[id];
      if ((this.versions.get(id) ?? 0) !== version && (observed?.policy === "unknown" ||
          (observed?.revision !== undefined && observed.revision >= accepted.revision))) return;
      this.floors.set(id, accepted.revision);
      this.views = { ...this.views, [id]: { ...view, policy, revision: accepted.revision, confirmed: false, pending: true } };
    } catch (error) {
      if (!current()) return;
      const conflict = error instanceof DeliveryPolicyError && error.reason === "revision_conflict";
      const uncertain = !(error instanceof DeliveryPolicyError) || error.uncertain;
      if ((this.versions.get(id) ?? 0) === version && noticeEpoch === (this.noticeEpochs.get(id) ?? 0)) {
        this.setNotice(id, conflict ? "conflictReselectAfterRefresh" : uncertain ? "saveUnconfirmed" : "saveFailed");
      }
      if (conflict || uncertain) {
        await this.refresh(id, noticeEpoch === (this.noticeEpochs.get(id) ?? 0));
        if (current() && conflict && noticeEpoch === (this.noticeEpochs.get(id) ?? 0)) this.setNotice(id, "conflictReselect");
      }
    } finally {
      if (current()) { this.requests.delete(id); this.saving = { ...this.saving, [id]: false }; }
    }
  }
}
