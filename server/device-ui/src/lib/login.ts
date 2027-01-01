import { msg } from "./i18n/index.svelte";

export function authErrorMessage(code: string): string {
  switch (code) {
    case "provider_error":
      return msg().app.authErrorProvider;
    case "not_allowed":
      return msg().app.authErrorNotAllowed;
    case "invalid_state":
      return msg().app.authErrorInvalidState;
    default:
      return msg().app.authErrorDefault;
  }
}

const providerLabels = {
  google: "Google",
  github: "GitHub",
  nextcloud: "Nextcloud",
};

export type OAuthProvider = keyof typeof providerLabels;

export function isOAuthProvider(provider: unknown): provider is OAuthProvider {
  return typeof provider === "string" && Object.hasOwn(providerLabels, provider);
}

export function oauthProviderLabel(provider: OAuthProvider): string {
  return providerLabels[provider];
}
