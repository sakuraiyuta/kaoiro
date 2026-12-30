<script lang="ts">
  import AssignmentTable from "./AssignmentTable.svelte";
  import { msg } from "./i18n/index.svelte";
  import { drawnBlocks, safeText, type PanelCell } from "./panel";
  import type { SheetPanel } from "./stateSheet";

  let { panel, author, away, agentName }: {
    panel: SheetPanel;
    /** Null when the dashboard knows no name for the ID. */
    author: string | null;
    /** The author is no longer a member of this room. */
    away: boolean;
    /** The name the dashboard currently knows for an ID, else the ID. */
    agentName: (agentId: string) => string;
  } = $props();

  const MARKS = { plus: "+", minus: "−", equal: "=" };
  const blocks = $derived(drawnBlocks(panel.title, panel.surface));
  // An assignment table is updated in place, so that a new revision keeps the
  // keyboard focus and the sideways scroll. Other panels are drawn afresh.
  const drawing = $derived(
    blocks?.some((b) => b.kind === "assignments")
      ? "assignments" : panel.revision);
  // Always UTC, so that the frame reads the same for every operator.
  const written = $derived.by(() => {
    const at = new Date(panel.reported_at);
    return Number.isNaN(at.getTime()) ? "—"
      : `${at.toISOString().slice(0, 16).replace("T", " ")} UTC`;
  });
</script>

{#snippet value(cell: PanelCell)}
  {#if typeof cell === "string"}
    <bdi>{cell}</bdi>
  {:else}
    <span class="mark">{MARKS[cell.mark]}</span> <bdi>{cell.text}</bdi>
  {/if}
{/snippet}

<article class="panel" data-panel={panel.agent_id}>
  <p class="meta">
    <span class="tag">{msg().stateSheet.readOnly}</span>
    {#if author}<bdi>{author}</bdi>{/if}
    <bdi>{panel.agent_id}</bdi>
    {#if away}<span class="tag">{msg().stateSheet.left}</span>{/if}
    <time datetime={panel.reported_at}>{written}</time>
  </p>
  <!-- Drawn afresh or updated in place; see `drawing`. -->
  {#key drawing}
    {#if blocks}
      <h5 dir="auto">{panel.title}</h5>
      {#each blocks as block, index
        (block.kind === "text" ? index : block.kind)}
        {#if block.kind === "text"}
          <p dir="auto">{block.text}</p>
        {:else if block.kind === "steps"}
          <ol>
            {#each block.items as item}
              <li>
                <span class="tag">{msg().stateSheet.step[item.state]}</span>
                <bdi>{item.text}</bdi>
                {#if item.note !== undefined}
                  <small><bdi>{item.note}</bdi></small>
                {/if}
              </li>
            {/each}
          </ol>
        {:else if block.kind === "assignments"}
          <AssignmentTable label={panel.title} table={block} {agentName} />
        {:else}
          <!-- Focusable so that the keyboard can scroll a wide table. -->
          <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
          <div class="scroll" tabindex="0" role="region"
            aria-label={panel.title}>
            <table style:min-width="{block.columns.length * 7}rem">
              <thead>
                <tr>
                  {#each block.columns as column}
                    <th scope="col"><bdi>{column}</bdi></th>
                  {/each}
                </tr>
              </thead>
              <tbody>
                {#each block.rows as row}
                  <tr>
                    {#each row as cell}<td>{@render value(cell)}</td>{/each}
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {/if}
      {/each}
    {:else if panel.text && safeText(panel.text)}
      {#each panel.text.split("\n") as line}
        <div class="fallback" dir="auto">{line}</div>
      {/each}
    {:else}
      <p>{msg().stateSheet.panelUnsafe}</p>
    {/if}
  {/key}
</article>

<style>
  /* Neutral colours only: nothing here may pass for a question, a permission
     request or a stopped agent. The one exception is the state marks of an
     assignment table (AssignmentTable.svelte, ADR-0095). */
  .panel {
    margin-bottom: 0.6rem;
    padding: 0.5rem 0.7rem;
    border: 1px solid var(--line);
    border-radius: 0.5rem;
    /* Stacked combining marks stay inside the frame. */
    overflow: clip;
  }
  .meta {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 0.5rem;
    margin: 0;
  }
  .tag, time, small { color: var(--sheet-quiet); font-size: var(--fs-body-sm); }
  /* Size and a rule, not only weight: a font without a bold face fakes one
     that barely differs from the text below. */
  h5 {
    margin: 0.4rem 0;
    padding-bottom: 0.2rem;
    border-bottom: 1px solid var(--line);
    font-size: var(--fs-h1);
  }
  p, h5, li, .fallback, th, td { overflow-wrap: anywhere; min-width: 0; }
  /* Not on list items: it would cut their numbers off. */
  p, h5, .fallback, th, td, li bdi { overflow: clip; }
  li bdi { display: inline-block; max-width: 100%; vertical-align: top; }
  ol { margin: 0.3rem 0; padding-inline-start: 1.2rem; }
  .scroll { overflow-x: auto; margin: 0.4rem 0; }
  /* Equal columns: sized by their content, one long word squeezes the
     others to a single letter each. */
  table { border-collapse: collapse; width: 100%; table-layout: fixed; }
  th, td {
    padding: 0.25rem 0.5rem;
    border: 1px solid var(--line);
    text-align: start;
    vertical-align: top;
  }
  .fallback { min-height: 1lh; }
  /* Runs of spaces in a value stay: only on the elements that hold one, so
     that the template's own line breaks never show. */
  h5, p[dir], bdi, .fallback { white-space: pre-wrap; }
</style>
