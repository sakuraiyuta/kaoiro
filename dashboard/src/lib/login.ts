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

export function oauthProviderLabel(provider: string): string {
  switch (provider) {
    case "google":
      return "Google";
    case "github":
      return "GitHub";
    case "nextcloud":
      return "Nextcloud";
    default:
      return provider;
  }
}
