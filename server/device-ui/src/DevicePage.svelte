<script lang="ts">
  import { onMount } from "svelte";
  import DeviceApproval from "./lib/DeviceApproval.svelte";
  import ProviderLinks from "./lib/ProviderLinks.svelte";
  import brandMark from "./brand-mark.svg";
  import { readDeviceLink } from "./lib/deviceLink";
  import { authErrorMessage, isOAuthProvider, type OAuthProvider }
    from "./lib/login";
  import { currentLocale, msg } from "./lib/i18n/index.svelte";

  type Link = ReturnType<typeof readDeviceLink>;
  let { initial }: { initial: Link } = $props();
  let link = $state<Link>(null);
  type Phase = "loading" | "login" | "entry" | "unavailable" | "failed";
  let phase = $state<Phase>("loading");
  let providers = $state<OAuthProvider[]>([]);
  let attempt = 0;

  export function open(next: Link) {
    link = next;
    phase = "loading";
    const id = ++attempt;
    if (link) void checkSession(id);
  }

  onMount(() => {
    document.documentElement.lang = currentLocale();
    document.title = msg().deviceApproval.title;
    open(initial);
    return () => { ++attempt; };
  });

  async function checkSession(id: number) {
    try {
      const methods = await fetch("/session/auth-methods", { redirect: "error" });
      if (!methods.ok) throw new Error();
      const { device, oauth } = await methods.json();
      if (id !== attempt) return;
      if (!Array.isArray(oauth)) throw new Error();
      providers = oauth.filter(isOAuthProvider);
      if (device !== true || !providers.length) {
        phase = "unavailable";
        return;
      }
      const ticket = await fetch("/session/ticket", { redirect: "error" });
      if (ticket.status !== 401 && !ticket.ok) throw new Error();
      const session = ticket.ok ? await ticket.json() : null;
      if (id !== attempt) return;
      phase = typeof session?.user === "string" ? "entry" : "login";
    } catch {
      if (id === attempt) phase = "failed";
    }
  }
</script>

<main>
  <img class="brand-mark" src={brandMark} alt="" />
  {#if phase !== "entry"}
    <h1>{msg().deviceApproval.title}</h1>
  {/if}
  {#if link === null}
    <p role="alert">{msg().deviceApproval.scrubFailed}</p>
  {:else if phase === "loading"}
    <p role="status">{msg().common.loading}</p>
  {:else if phase === "failed"}
    <p role="alert">{msg().app.loginServerUnreachable}</p>
    <button onclick={() => open(link)}>{msg().deviceApproval.retry}</button>
  {:else if phase === "unavailable"}
    <p role="alert">{msg().deviceApproval.unavailable}</p>
  {:else}
    {#if link.error}
      <p role="alert">{authErrorMessage(link.error)}</p>
    {/if}
    {#if phase === "login"}
      <p>{msg().app.loginForDevice}</p>
      <ProviderLinks {providers} code={link.code ?? ""} />
    {:else}
      <DeviceApproval initialCode={link.code} {providers}
        onClose={() => open({ code: null, error: null })}
        onLogout={(code) => {
          link = { code, error: null };
          phase = "login";
        }} />
    {/if}
  {/if}
</main>

<style>
  main {
    width: min(480px, calc(100% - 28px));
    margin: clamp(24px, 8vh, 68px) auto 24px;
    padding: 26px 28px 20px;
    overflow-wrap: anywhere;
    background: var(--paper);
    border-radius: 4px;
    box-shadow: var(--shadow);
  }
  .brand-mark {
    display: block;
    width: 36px;
    height: 36px;
    margin-bottom: 12px;
  }
  @media (max-width: 640px) {
    main { padding: 18px; }
  }
</style>
