import type { Messages } from "../ja";

export const deliveryBadge = {
  notice: "Delivery request not applicable",
  unknown: "unknown",
  decision: ({ request, grant }) => `Requested ${request} → granted ${grant}`,
  missing: ({ request }) =>
    `Requested ${request} · no grant recorded on this copy`,
  target: ({ id }) => `Target work_id ${id}`,
  knownReason: ({ text, code }) => `${text} (${code})`,
  downgrade: ({ reason }) => `Downgrade reason: ${reason}`,
  reasons: {
    recipient_policy_off: "Recipient disabled interrupt delivery",
    policy_unknown: "Delivery policy unknown",
    policy_unconfirmed: "Delivery policy change unconfirmed",
    unsupported_by_recipient: "Unsupported by recipient",
    yield_not_authorized: "Yield not authorized",
    yield_interval: "Yield requests too close together",
    yield_capacity: "Pending yield limit reached",
    yield_token_unavailable: "Requested delivery mode unavailable",
    early_quota: "Pending early limit reached",
    recipient_legacy: "Legacy recipient",
  },
} satisfies Messages["deliveryBadge"];
