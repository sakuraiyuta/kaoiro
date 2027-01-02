import type { Messages } from "../ja";

export const deviceApproval = {
  unknownCode:
    "This code was not found. Check the code shown on the device and what you typed.",
  expired:
    "This code has expired. Log in again on the device to get a new code.",
  rateLimited: ({ seconds }) =>
    `Too many attempts. Wait about ${seconds} seconds, then enter it again.`,
  identityChanged: "The signed-in account changed. Check the code again.",
  alreadyDecided: "This code has already been approved or denied.",
  unauthorized: "The session has expired. Log in again with OAuth.",
  oauthSessionRequired:
    "A shared-token session cannot approve this. Log in again with OAuth.",
  unavailable: "This server does not provide device approval.",
  generic: "The request failed. Enter the code again.",
  retry: "Retry",
  logoutFailed: "Could not confirm logout. Please try again.",
  scrubFailed: "Could not clear the code from the address. Close this tab.",
  title: "Approve a device login",
  enterCode: "Enter the code shown on the device",
  checking: "Checking…",
  check: "Check",
  selfReported: "(self-reported by the client; not a basis for trust)",
  codeLabel: "Code",
  clientLabel: "Client",
  roleLabel: "Role",
  issued: "Issued",
  remaining: "Remaining",
  identityToApprove: "Identity to approve",
  connectsAs: "The device will connect with this identity and role.",
  verifyWarning:
    "Make sure it matches the code shown on the device. Deny it unless you just started this login yourself.",
  approve: "Approve",
  deny: "Deny",
  approved:
    "Approved. The device connects within a few seconds. You can close this tab.",
  denied:
    "Denied. The device is told that it was denied. You can close this tab.",
  enterAnotherCode: "Enter another code",
  backToStart: "Back to the start",
  loginWith: ({ provider }) => `Log in with ${provider}`,
  enterAgain: "Enter again",
  remainingSeconds: ({ seconds }) => `${seconds} s`,
  remainingMinutes: ({ minutes, seconds }) => `${minutes} min ${seconds} s`,
} satisfies Messages["deviceApproval"];
