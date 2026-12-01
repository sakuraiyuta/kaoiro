<script lang="ts">
  import type { ActionMarker } from "@kaoiro/protocol";
  import { msg } from "./i18n/index.svelte";
  import Modal from "./Modal.svelte";

  let { rows, agentName, canSelect, isOffline, onSelect, onClose }: {
    rows: Map<string, ActionMarker[]>;
    agentName: (id: string) => string;
    canSelect: (id: string) => boolean;
    isOffline: (id: string) => boolean;
    onSelect: (id: string) => void;
    onClose: () => void;
  } = $props();

  const entries = $derived(
    [...rows].flatMap(([agentId, marks]) =>
      marks.map((mark) => ({ agentId, mark })),
    ).sort((a, b) =>
      b.mark.updated_at.localeCompare(a.mark.updated_at) ||
      a.agentId.localeCompare(b.agentId) || a.mark.id.localeCompare(b.mark.id),
    ),
  );
</script>

<Modal ariaLabel={msg().app.actionNeeded} {onClose} contentClass="marker-drawer">
  <header>
    <h2>{msg().app.actionNeeded}</h2>
    <button type="button" onclick={onClose}>{msg().app.actionMarkerClose}</button>
  </header>
  {#if entries.length === 0}
    <p>{msg().app.noActionMarkers}</p>
  {:else}
    <ul>
      {#each entries as { agentId, mark } (mark.id)}
        <li>
          {#if canSelect(agentId)}
            <button type="button" onclick={() => onSelect(agentId)}>
              {agentName(agentId)}
            </button>
          {:else}
            <strong>{agentName(agentId)}</strong>
          {/if}
          {#if isOffline(agentId)}
            <small>{msg().app.actionMarkerOffline}</small>
          {/if}
          <p>{msg().app.actionMarkerAuthor} {mark.reason}</p>
        </li>
      {/each}
    </ul>
  {/if}
</Modal>

<style>
  :global(.marker-drawer) {
    position: fixed;
    inset: 0 0 0 auto;
    width: min(28rem, 100vw);
    max-height: 100dvh;
    overflow: auto;
    overscroll-behavior: contain;
  }
  @media (max-width: 939px) {
    :global(.marker-drawer) {
      inset: auto 0 0;
      width: 100%;
      max-height: 65dvh;
    }
  }
  header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
  }
  ul { list-style: none; padding: 0; }
  li { padding-block: 0.65rem; border-bottom: 1px solid var(--border); }
  p { overflow-wrap: anywhere; white-space: normal; }
</style>
