import type { Messages } from "../ja";

export const statusLine = {
  workState: {
    IDLE: "No assignment",
    WORKING: "In progress",
    WAITING: "Waiting on something",
    reply: "Awaiting reply",
    review: "Awaiting review",
    CI: "Awaiting CI",
    operator: "Awaiting operator",
    quota: "Awaiting quota",
    BLOCKED: "Blocked",
    DONE: "Result returned",
    COORDINATING: "Coordinating",
  },
  headOmitted: "(beginning omitted: too long)",
  moreAvailable: ({ kb }) => `…more (${kb} KB)`,
  unset: "Not set",
} satisfies Messages["statusLine"];
