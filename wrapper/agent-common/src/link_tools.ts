import type { ActionMarkerResult } from "@kaoiro/protocol";
import type { ServerLink } from "@kaoiro/wrapper-core";
import type { WorkToolHandlers } from "./work_tools.js";

type WorkLink = Pick<ServerLink, "workControlSupported" | "deliveryModes" |
  "deliveryModesState" | "requestWorkStatus" | "requestWorkOpResult" |
  "requestDeliveryStatus"> & Partial<Pick<ServerLink, "sheetMatterAvailable">>;
type MarkerLink = Pick<ServerLink, "raiseActionNeeded" | "withdrawActionNeeded">;

/** Read the link on every call: the CLIs build their tools before the link
 *  exists, and a reconnect may replace it. The `typeof` checks keep partial
 *  test links answering "unsupported" instead of throwing. */
export function linkWorkTools(
  getLink: () => WorkLink | null | undefined,
): WorkToolHandlers {
  const unavailable = () => Promise.reject(new Error("work_control_unavailable"));
  return {
    workControlSupported: () => {
      const link = getLink();
      return typeof link?.workControlSupported === "function" &&
        link.workControlSupported();
    },
    deliveryModesSupported: () => {
      const link = getLink();
      return typeof link?.deliveryModes === "function" &&
        link.deliveryModes() !== null;
    },
    deliveryModes: () => {
      const link = getLink();
      return typeof link?.deliveryModesState === "function"
        ? link.deliveryModesState() : "pending";
    },
    sheetMatterAvailable: () => getLink()?.sheetMatterAvailable?.() === true,
    workStatus: ({ work_id }) => {
      const link = getLink();
      return link
        ? link.requestWorkStatus(work_id === undefined ? {} : { work_id })
        : unavailable();
    },
    workOpResult: (input) => getLink()?.requestWorkOpResult(input) ??
      unavailable(),
    deliveryStatus: ({ conversation_id, turn_number }) => {
      const link = getLink();
      if (!link) return unavailable();
      return link.requestDeliveryStatus(
        conversation_id === undefined || turn_number === undefined
          ? {} : { conversation_id, turn_number },
      );
    },
  };
}

/** No link means nothing was stored or read; the tools report that rather
 *  than queueing for later (issue 482). */
export function linkActionMarkers(
  getLink: () => MarkerLink | null | undefined,
): {
  raiseActionNeeded: (reason: string) => Promise<ActionMarkerResult>;
  withdrawActionNeeded: (id: string) => Promise<ActionMarkerResult>;
} {
  const notConnected = (): Promise<ActionMarkerResult> =>
    Promise.resolve({ kind: "error", reason: "not_connected" });
  return {
    raiseActionNeeded: (reason) =>
      getLink()?.raiseActionNeeded(reason) ?? notConnected(),
    withdrawActionNeeded: (id) =>
      getLink()?.withdrawActionNeeded(id) ?? notConnected(),
  };
}
