import { deviceApproval } from "./en/deviceApproval";
import { time } from "./en/time";
import type { Messages } from "./ja";

export const en = {
  deviceApproval,
  time,
  app: {
    loginServerUnreachable: "Could not connect to the server.",
    logoutConfirm: "Log out?",
    authErrorProvider: "Login with the authentication provider failed.",
    authErrorNotAllowed:
      "This account is not allowed to access kaoiro. Ask an administrator.",
    authErrorInvalidState:
      "The authentication session has expired. Please try again.",
    authErrorDefault: "Login failed. Please try again.",
    loginForDevice: "Log in first to approve the device login.",
    logout: "Log out",
  },
  common: {
    close: "Close",
    loading: "Loading…",
  },
} satisfies Messages;
