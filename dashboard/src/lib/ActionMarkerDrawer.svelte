<script lang="ts">
  import type { ActionMarker } from "@kaoiro/protocol";
  import type { ActionRequest } from "./actionMarkers";
  import { msg } from "./i18n/index.svelte";
  import Modal from "./Modal.svelte";
  import OperatorQuestions from "./OperatorQuestions.svelte";
  import type { OperatorQuestions as Questions } from "./operatorQuestionStore.svelte";
  import type { KaoiroConnection } from "./protocol";

  let { rows, requests, questions, send, askBack, agentName, canSelect, isOffline, onSelect, onClear, onClose }: {
    questions: Questions;
    send: KaoiroConnection["answerOperatorQuestion"];
    askBack: KaoiroConnection["askBackOperatorQuestion"];
    rows: Map<string, ActionMarker[]>;
    /** These end in the agent's own view; nothing here can end one. */
    requests: Map<string, ActionRequest[]>;
    agentName: (id: string) => string;
    canSelect: (id: string) => boolean;
    isOffline: (id: string) => boolean;
    onSelect: (id: string) => void;
    /** Absent when the server cannot clear one marker. */
    onClear: ((agentId: string, id: string) => Promise<void>) | undefined;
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

  const requestEntries = $derived(
    [...requests]
      .sort(([a], [b]) => a.localeCompare(b))
      .flatMap(([agentId, rows]) => rows.map(({ kind }) => ({ agentId, kind }))),
  );

  let clearing = $state<ReadonlySet<string>>(new Set());
  let clearFailure = $state<{ id: string; reason: string } | null>(null);

  // The row leaves with the server's change event, so every operator's list
  // shows the same thing and a refused clear never looks done.
  async function clear(agentId: string, mark: ActionMarker): Promise<void> {
    if (!onClear || clearing.has(mark.id)) return;
    const name = agentName(agentId);
    if (!window.confirm(
      msg().app.actionMarkerClearConfirm({ name, reason: mark.reason }),
    )) return;
    clearing = new Set([...clearing, mark.id]);
    clearFailure = null;
    try {
      await onClear(agentId, mark.id);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      // It already ended, which is what the operator asked for.
      if (reason !== "unknown_action_marker") {
        clearFailure = { id: mark.id, reason };
      }
    } finally {
      const next = new Set(clearing);
      next.delete(mark.id);
      clearing = next;
    }
  }
</script>

{#snippet peer(agentId: string)}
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
{/snippet}

<Modal ariaLabel={msg().app.actionNeeded} {onClose} contentClass="marker-drawer">
  <header>
    <h2>{msg().app.actionNeeded}</h2>
    <button type="button" onclick={onClose}>{msg().app.actionMarkerClose}</button>
  </header>
  {#if entries.length || requestEntries.length}
    <ul>
      {#each requestEntries as { agentId, kind } (`${kind}:${agentId}`)}
        <li>
          {@render peer(agentId)}
          <p>{msg().app.actionRequestKind[kind]}</p>
        </li>
      {/each}
      {#each entries as { agentId, mark } (mark.id)}
        <li>
          {@render peer(agentId)}
          <p id="marker-reason-{mark.id}">
            {msg().app.actionMarkerAuthor} {mark.reason}
          </p>
          {#if onClear}
            <button
              type="button"
              aria-describedby="marker-reason-{mark.id}"
              disabled={clearing.has(mark.id)}
              onclick={() => void clear(agentId, mark)}
            >
              {msg().app.actionMarkerClear}
            </button>
            {#if clearFailure?.id === mark.id}
              <p role="alert">
                {msg().app.actionMarkerClearFailed({ reason: clearFailure.reason })}
              </p>
            {/if}
          {/if}
        </li>
      {/each}
    </ul>
  {:else if !questions.entries.length && !questions.unavailable}
    <p>{msg().app.noActionMarkers}</p>
  {/if}
  <OperatorQuestions {questions} {send} {askBack} {agentName} />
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
  button { min-height: 44px; }
  li { padding-block: 0.65rem; border-bottom: 1px solid var(--border); }
  p { overflow-wrap: anywhere; white-space: normal; }
</style>
