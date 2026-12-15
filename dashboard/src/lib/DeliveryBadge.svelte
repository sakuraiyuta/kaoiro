<script lang="ts">
  import { msg } from "./i18n/index.svelte";
  import { lookupTable, type messageDelivery } from "./protocol";

  let { delivery }: { delivery: ReturnType<typeof messageDelivery> } = $props();
  const labels = $derived(msg().deliveryBadge);
</script>

{#if delivery}
  <span
    class="delivery-badge"
    class:confirmed={delivery !== "notice" && delivery.granted}
  >
    {#if delivery === "notice"}
      {labels.notice}
    {:else}
      {@const request = delivery.requested ?? labels.unknown}
      <span>
        {delivery.granted
          ? labels.decision({ request, grant: delivery.granted })
          : labels.missing({ request })}
      </span>
      {#if delivery.downgrade !== undefined}
        {@const code = delivery.downgrade}
        {@const text = code && lookupTable<string>(labels.reasons)[code]}
        <span>
          {labels.downgrade({ reason: code && text
            ? labels.knownReason({ text, code }) : code ?? labels.unknown })}
        </span>
      {/if}
      {#if delivery.work_id !== undefined}
        <span>{labels.target({ id: delivery.work_id ?? labels.unknown })}</span>
      {/if}
    {/if}
  </span>
{/if}

<style>
  .delivery-badge {
    display: flex;
    flex-wrap: wrap;
    column-gap: 0.5em;
    box-sizing: border-box;
    width: fit-content;
    max-width: 100%;
    overflow-wrap: anywhere;
    font-size: var(--fs-metadata);
    color: var(--fg-dim);
  }

  .confirmed {
    color: var(--fg);
    background: color-mix(in srgb, var(--c-thinking) 14%, transparent);
    border-radius: 0.3rem;
    padding-inline: 0.25rem;
  }
</style>
