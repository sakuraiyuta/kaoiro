<script lang="ts">
  import { rememberCode } from "./deviceLink";
  import { msg } from "./i18n/index.svelte";
  import { oauthProviderLabel, type OAuthProvider } from "./login";
  import githubLogo from "./provider-logos/github.svg";
  import googleDark from "./provider-logos/google-dark.png";
  import googleLight from "./provider-logos/google-light.png";
  import nextcloudLogo from "./provider-logos/nextcloud.svg";

  let { providers, code }: { providers: OAuthProvider[]; code: string } =
    $props();
</script>

<div class="providers">
  {#each providers as provider (provider)}
    <a
      class="provider-button"
      data-provider={provider}
      href={`/auth/${provider}?device=1`}
      onclick={(event) => rememberCode(event, code)}
    >
      {#if provider === "google"}
        <picture class="google-logo">
          <source media="(prefers-color-scheme: dark)" srcset={googleDark} />
          <img src={googleLight} alt="" />
        </picture>
      {:else}
        <img
          class="provider-logo"
          src={provider === "github" ? githubLogo : nextcloudLogo}
          alt=""
        />
      {/if}
      <span>{msg().deviceApproval.loginWith({
        provider: oauthProviderLabel(provider),
      })}</span>
    </a>
  {/each}
</div>

<style>
  .providers {
    display: grid;
    gap: 8px;
    margin-block: 12px;
  }
  .provider-button {
    display: grid;
    grid-template-columns: 24px minmax(0, 1fr) 24px;
    align-items: center;
    gap: 8px;
    min-height: 44px;
    padding: 6px 16px;
    border: 1px solid transparent;
    border-radius: 8px;
    font-weight: 700;
    text-align: center;
    text-decoration: none;
    line-height: 1.4;
  }
  .provider-button[data-provider="google"] {
    color: #1f1f1f;
    background: #fff;
    border-color: #747775;
  }
  .provider-button[data-provider="github"] {
    color: #fff;
    background: #24292f;
    border-color: #24292f;
  }
  .provider-button[data-provider="nextcloud"] {
    color: #fff;
    background: #0076b6;
  }
  @media (prefers-color-scheme: dark) {
    .provider-button[data-provider="google"] {
      color: #e3e3e3;
      background: #131314;
      border-color: #8e918f;
    }
    .provider-button[data-provider="github"] {
      border-color: #8b949e;
    }
  }
  .provider-button span { word-break: auto-phrase; }
  .provider-button:hover span { text-decoration: underline; }
  .provider-button:active span { transform: translateY(1px); }

  .provider-logo {
    width: 24px;
    height: 24px;
    object-fit: contain;
  }
  /* The provider's square artwork has a border outside the mark. */
  .google-logo {
    position: relative;
    width: 24px;
    height: 24px;
    overflow: hidden;
  }
  .google-logo img {
    position: absolute;
    inset: -8px;
    width: 40px;
    height: 40px;
  }
</style>
