<script lang="ts">
  import { onMount } from "svelte";
  import DeviceApproval from "./lib/DeviceApproval.svelte";
  import { readDeviceLink, rememberCode } from "./lib/deviceLink";
  import { authErrorMessage, oauthProviderLabel } from "./lib/login";
  import { currentLocale, msg } from "./lib/i18n/index.svelte";

  type Link = ReturnType<typeof readDeviceLink>;
  let { initial }: { initial: Link } = $props();
  let link = $state<Link>(null);
  type Phase = "loading" | "login" | "entry" | "unavailable" | "failed";
  let phase = $state<Phase>("loading");
  let providers = $state<{ id: string; label: string }[]>([]);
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
      providers = oauth
        .filter((p) => ["github", "google", "nextcloud"].includes(p))
        .map((id) => ({ id, label: oauthProviderLabel(id) }));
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
      {#each providers as provider (provider.id)}
        <a href={`/auth/${provider.id}?device=1`}
          onclick={(e) => rememberCode(e, link?.code ?? "")}>
          {msg().deviceApproval.loginWith({ provider: provider.label })}
        </a>
      {/each}
    {:else}
      <DeviceApproval initialCode={link.code} available={true} {providers}
        onClose={() => open({ code: null, error: null })}
        onLogout={() => {
          link = { code: null, error: null };
          phase = "login";
        }} />
    {/if}
  {/if}
</main>

<style>
  main {
    width: min(32rem, 100%);
    margin: 5vh auto;
    padding: 1.25rem;
    overflow-wrap: anywhere;
    background: var(--bg-card);
    border: 1px solid var(--line);
    border-radius: 0.75rem;
  }
  h1 { font-size: 1.25rem; }
  a { display: block; color: var(--fg); padding: 0.75rem 0; }
</style>
