<script lang="ts">
  // The change log of one agent's self-written status line (issue 482).
  // Newest first. Only the latest entry is rendered in full on open; an older
  // entry shows its time and its first line, cut short and drawn as inline
  // markdown like the agent card (issue 514), and is rendered in full only when
  // expanded, so opening the dialog parses one entry in full however long the
  // log is. Entries are immutable, and a component instance is kept for as
  // long as its entry stays, so a refetch re-parses nothing that did not
  // change.
  import { intlTag, msg } from "./i18n/index.svelte";
  import Modal from "./Modal.svelte";
  import UntrustedMarkdown from "./UntrustedMarkdown.svelte";
  import type { StatusLineHistoryEntry } from "./statusLine";

  let {
    agentId,
    label,
    fetchHistory,
    refreshKey,
    onClear,
    onClose,
  }: {
    agentId: string;
    /** What to call the agent in the title. */
    label: string;
    fetchHistory: (agentId: string) => Promise<StatusLineHistoryEntry[]>;
    /** Changes whenever the agent's latest line changes, so the log is read
     *  again. */
    refreshKey: string | null;
    onClear?: ((agentId: string) => Promise<void>) | undefined;
    onClose: () => void;
  } = $props();

  let entries = $state<StatusLineHistoryEntry[] | null>(null);
  let notice = $state<string | null>(null);
  let expanded = $state<Record<string, true>>({});
  let clearing = $state(false), reloadTick = $state(0), clearGen = 0;
  const canClear = $derived(entries !== null && entries.length > 0 && !(entries.length === 1 && entries[0]!.text === null));
  $effect(() => { void agentId; clearGen += 1; clearing = false; return () => { clearGen += 1; }; });

  // Identity of an entry: stable, because entries never change.
  function keyOf(entry: StatusLineHistoryEntry): string {
    return `${agentId}#${entry.seq}#${entry.updatedAt}`;
  }

  // A collapsed entry is a summary, drawn as inline markdown like the card. A
  // first line can be a whole 16 KiB text with no newline, and up to 100
  // entries are summarised at once, so the line is cut before it is parsed.
  const SUMMARY_MAX_CODE_POINTS = 160;

  function firstLine(text: string): string {
    const line = text.split("\n", 1)[0] ?? "";
    return line === "" ? msg().statusLineHistoryDialog.emptyFirstLine : line;
  }

  function summary(text: string): string {
    const points = Array.from(firstLine(text));
    return points.length > SUMMARY_MAX_CODE_POINTS
      ? `${points.slice(0, SUMMARY_MAX_CODE_POINTS).join("")}…`
      : points.join("");
  }

  function clock(iso: string): string {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return iso;
    return date.toLocaleString(intlTag(), { hour12: false });
  }

  // Reads on open and again when the agent writes. A reply that arrives after
  // the agent or the key changed belongs to a request nobody is waiting for.
  $effect(() => {
    const id = agentId;
    void refreshKey;
    void reloadTick;
    let cancelled = false;
    fetchHistory(id).then(
      (next) => {
        if (cancelled) return;
        // Entries are immutable, so one already shown stays the very same
        // object: a fresh object for the same entry would make Svelte treat its
        // text as changed and render the markdown again.
        const held = new Map((entries ?? []).map((e) => [keyOf(e), e]));
        entries = next.map((e) => held.get(keyOf(e)) ?? e);
        notice = null;
      },
      (err: unknown) => {
        if (cancelled) return;
        const reason = err instanceof Error ? err.message : "error";
        if (reason === "unknown_agent") {
          // The agent left the set this viewer may see while the dialog was
          // open: keep nothing, so a stale log is not shown as current.
          entries = [];
          notice = msg().statusLineHistoryDialog.agentGone;
        } else if (reason === "status_line_unavailable") {
          notice = msg().statusLineHistoryDialog.temporarilyUnavailable;
        } else {
          notice = msg().common.historyFetchFailed({ reason });
        }
      },
    );
    return () => {
      cancelled = true;
    };
  });

  function toggle(entry: StatusLineHistoryEntry): void {
    const key = keyOf(entry);
    if (key in expanded) {
      const { [key]: _removed, ...rest } = expanded;
      expanded = rest;
    } else {
      expanded = { ...expanded, [key]: true };
    }
  }

  async function clearAll(): Promise<void> {
    if (onClear === undefined || clearing || !canClear) return;
    if (!window.confirm(msg().statusLineHistoryDialog.clearConfirm({ label }))) return;
    const id = agentId, gen = clearGen;
    clearing = true;
    try {
      await onClear(id);
      if (gen !== clearGen) return;
      entries = null; expanded = {}; notice = null; reloadTick += 1;
    } catch (err: unknown) {
      if (gen !== clearGen) return;
      const reason = err instanceof Error ? err.message : "error";
      notice = reason === "status_line_unavailable" || reason === "timeout" || reason === "error"
        ? msg().statusLineHistoryDialog.clearUnconfirmed : msg().statusLineHistoryDialog.clearFailed({ reason });
    } finally { if (gen === clearGen) clearing = false; }
  }
</script>

<Modal ariaLabel={msg().statusLineHistoryDialog.ariaLabel({ label })} {onClose} contentClass="status-line-history">
  <header class="head">
    <h2>{msg().statusLineHistoryDialog.title({ label })}</h2>
    <div class="head-actions">
      {#if onClear !== undefined}
        <button type="button" class="clear" disabled={clearing || !canClear} onclick={clearAll}>
          {clearing ? msg().statusLineHistoryDialog.clearing : msg().statusLineHistoryDialog.clearButton}
        </button>
      {/if}
      <button type="button" class="close" onclick={onClose} aria-label={msg().common.close}>✕</button>
    </div>
  </header>

  {#if notice !== null}
    <p class="notice" role="status">{notice}</p>
  {/if}

  {#if entries === null}
    {#if notice === null}<p class="loading">{msg().common.loading}</p>{/if}
  {:else if entries.length === 0 && notice === null}
    <p class="empty">{msg().common.noHistory}</p>
  {:else}
    <ol class="entries">
      {#each entries as entry, index (keyOf(entry))}
        <li class="entry" data-seq={entry.seq}>
          <p class="meta">
            <time datetime={entry.updatedAt}>{clock(entry.updatedAt)}</time>
            {#if entry.bytes !== null}<span class="size">{entry.bytes} B</span>{/if}
          </p>
          {#if entry.text === null}
            <p class="cleared">{msg().statusLineHistoryDialog.cleared}</p>
          {:else if index === 0 || keyOf(entry) in expanded}
            <UntrustedMarkdown text={entry.text} execution="worker" />
            {#if index !== 0}
              <button type="button" class="toggle" onclick={() => toggle(entry)}>{msg().statusLineHistoryDialog.collapse}</button>
            {/if}
          {:else}
            <p class="first-line"><UntrustedMarkdown text={summary(entry.text)} variant="inline" /></p>
            <button type="button" class="toggle" onclick={() => toggle(entry)}>{msg().statusLineHistoryDialog.expand}</button>
          {/if}
        </li>
      {/each}
    </ol>
  {/if}
</Modal>

<style>
  :global(.modal-content.status-line-history) {
    width: min(42rem, 92vw);
    max-height: 80vh;
    overflow-y: auto;
    padding: 1rem 1.2rem;
  }

  .head {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 0.5rem;
  }

  h2 {
    margin: 0;
    font-size: var(--fs-body);
  }

  .close {
    border-radius: 0;
    padding: 1px 6px;
    border: none;
    background: none;
    font: inherit;
    color: inherit;
    cursor: pointer;
  }

  .head-actions { display: flex; align-items: center; gap: 0.4rem; }
  .clear { padding: 0.15rem 0.5rem; border: 1px solid var(--c-error); border-radius: 0.25rem; background: none; font: inherit; font-size: var(--fs-caption); color: var(--c-error); cursor: pointer; }
  .clear:disabled { opacity: 0.45; cursor: default; }

  .notice,
  .loading,
  .empty {
    margin: 0.6rem 0;
    font-size: var(--fs-body-sm);
    color: var(--fg-dim);
  }

  .entries {
    list-style: none;
    margin: 0.6rem 0 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 0.8rem;
  }

  .entry {
    border-top: 1px solid var(--line);
    padding-top: 0.5rem;
  }

  .meta {
    margin: 0 0 0.25rem;
    font-size: var(--fs-caption);
    color: var(--fg-dim);
    display: flex;
    gap: 0.6rem;
  }

  .cleared {
    margin: 0;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }

  .first-line {
    margin: 0;
    overflow-wrap: anywhere;
  }

  .cleared {
    opacity: 0.6;
  }

  .toggle {
    border-radius: 0;
    padding: 1px 6px;
    margin-top: 0.3rem;
    border: none;
    background: none;
    font: inherit;
    font-size: var(--fs-caption);
    color: var(--fg-dim);
    text-decoration: underline;
    cursor: pointer;
  }
</style>
