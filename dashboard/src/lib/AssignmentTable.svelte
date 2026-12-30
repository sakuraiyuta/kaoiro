<script lang="ts">
  import { msg } from "./i18n/index.svelte";
  import type { AssignmentCell, Assignments } from "./panel";

  let { label, table, agentName }: {
    /** Names the scrolling region for a keyboard or screen reader user. */
    label: string;
    table: Assignments;
    /** The name the dashboard currently knows for an ID, else the ID. */
    agentName: (agentId: string) => string;
  } = $props();

  type State = Exclude<AssignmentCell, null>["state"] | "notStarted";
  const STATES: State[] = [
    "done", "active", "stopped", "skipped", "notStarted",
  ];

  const words = $derived(msg().stateSheet.assignments);
</script>

<!-- Decoration only: the word beside each mark is what gets read. -->
{#snippet mark(state: State)}
  {#if state === "notStarted"}
    <span class="dash" aria-hidden="true">—</span>
  {:else}
    <svg class="mark {state}" viewBox="0 0 16 16" aria-hidden="true">
      {#if state === "stopped"}
        <circle cx="8" cy="8" r="6.6" />
        <path d="M3.4 12.6 12.6 3.4" />
      {:else}
        <circle cx="8" cy="8" r="8" />
        {#if state === "done"}
          <path d="M4.2 8.4 6.8 11l5-5.4" />
        {:else if state === "active"}
          <path d="M5.8 4.2v7.6L12 8z" />
        {:else}
          <path d="M4 4.8 7.2 8 4 11.2M8.6 4.8 11.8 8l-3.2 3.2" />
        {/if}
      {/if}
    </svg>
  {/if}
{/snippet}

<!-- Focusable so that the keyboard can scroll a wide table. -->
<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
<div class="scroll" tabindex="0" role="region" aria-label={label}>
  <table style:min-width="{13 + table.stages.length * 6}rem">
    <thead>
      <tr>
        <th scope="col" class="work">{words.work}</th>
        <th scope="col" class="agent">{words.agent}</th>
        {#each table.stages as stage (stage.key)}
          <th scope="col"><bdi>{stage.name}</bdi></th>
        {/each}
      </tr>
    </thead>
    <tbody>
      {#each table.rows as row (row.key)}
        <tr>
          <th scope="row"><bdi>{row.title}</bdi></th>
          <td>
            {#if row.agent_id === null}
              {words.unassigned}
            {:else}
              <bdi>{agentName(row.agent_id)}</bdi>
            {/if}
          </td>
          {#each table.stages as stage, index (stage.key)}
            {@const cell = row.cells[index] ?? null}
            <td>
              {#if cell === null}
                {@render mark("notStarted")}
                <span class="sr-only">{words.state.notStarted}</span>
              {:else}
                <span class="state">
                  {@render mark(cell.state)}
                  <span>{words.state[cell.state]}</span>
                </span>
                <span class="detail">
                  {#if "reason" in cell}
                    <bdi>{cell.reason}</bdi>
                  {:else}
                    <!-- UTC as the server sends it, cut to the minute. -->
                    <time datetime={cell.at}>
                      <span>{cell.at.slice(0, 10)}</span>
                      <span>{cell.at.slice(11, 16)} UTC</span>
                    </time>
                    {#if cell.source === "author"}
                      <span class="by-author">({words.byAuthor})</span>
                    {/if}
                  {/if}
                </span>
              {/if}
            </td>
          {/each}
        </tr>
      {/each}
    </tbody>
  </table>
</div>
<ul class="legend" aria-label={words.legend}>
  {#each STATES as state}
    <li>{@render mark(state)} <span>{words.state[state]}</span></li>
  {/each}
</ul>

<style>
  /* Positioned, so that the screen-reader text scrolls with its cell. */
  .scroll {
    position: relative;
    overflow-x: auto;
    margin: 0.4rem 0;
    container-type: inline-size;
  }
  /* Separate borders, so that a pinned column keeps its own lines. */
  table {
    border-collapse: separate;
    border-spacing: 0;
    width: 100%;
    table-layout: fixed;
    font-size: var(--fs-body-sm);
  }
  th, td {
    padding: 0.25rem 0.35rem;
    border: 0 solid var(--line);
    border-width: 0 1px 1px 0;
    text-align: start;
    vertical-align: top;
    /* Long words wrap, and stacked marks stay inside their cell. */
    overflow-wrap: anywhere;
    overflow: clip;
  }
  thead th { border-top-width: 1px; }
  tr > :first-child { border-left-width: 1px; }
  .work { width: 7rem; }
  /* The work title stays in view while the columns scroll, but only while it
     is at most 40% of the frame: its 7rem against 17.5rem. */
  @container (min-width: 17.5rem) {
    tr > :first-child {
      position: sticky;
      left: 0;
      z-index: 1;
      background: var(--bg-card);
    }
  }
  .agent { width: 6rem; }
  bdi { white-space: pre-wrap; }
  .state, .legend li {
    display: flex;
    align-items: center;
    gap: 0.25rem;
  }
  /* Lighter than --fg-dim, which is too faint for small text. */
  .detail {
    display: block;
    color: color-mix(in srgb, var(--fg) 60%, var(--fg-dim));
  }
  time > span, .by-author { display: inline-block; }
  .mark { width: 0.9rem; height: 0.9rem; flex: none; }
  .done circle { fill: #2f9e62; }
  .done path { fill: none; stroke: #fff; stroke-width: 2.2; }
  .active circle { fill: #e3b52a; }
  .active path { fill: #14141d; }
  .stopped circle, .stopped path {
    fill: none;
    stroke: #e5484d;
    stroke-width: 2.4;
  }
  .skipped circle { fill: #9296a8; }
  .skipped path { fill: none; stroke: #14141d; stroke-width: 1.8; }
  .dash { display: inline-block; width: 0.9rem; text-align: center; }
  .legend {
    display: flex;
    flex-wrap: wrap;
    gap: 0.25rem 0.8rem;
    margin: 0.4rem 0 0;
    padding: 0;
    list-style: none;
    font-size: var(--fs-body-sm);
  }
  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
</style>
