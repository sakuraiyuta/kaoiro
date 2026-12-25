<script lang="ts">
  import { untrack } from "svelte";
  import { msg } from "./i18n/index.svelte";
  import type { RunningTask } from "./protocol";
  import { formatRelative } from "./relativeTime";
  import { runningTaskRows, type RunningTaskRow } from "./runningTasks";

  // What the agent in view is running now, by kind (issue #805).
  let { tasks }: { tasks: RunningTask[] } = $props();

  // Kept here so a folded list stays folded after a moment without rows.
  let open = $state(true);

  // App's 30-second clock would show a command up to 40 seconds late.
  const TICK_MS = 5_000;
  let now = $state(0);
  let rows = $state.raw<RunningTaskRow[]>([]);

  // Reads the time again for a changed `tasks` too: by the time of the last
  // tick, a task that has just started would lie in the future.
  function refresh(): void {
    now = Date.now();
    rows = runningTaskRows(tasks, now, rows);
  }
  $effect.pre(() => {
    void tasks;
    untrack(refresh);
  });

  const running = $derived(tasks.length > 0);
  $effect(() => {
    if (!running) return;
    const timer = setInterval(refresh, TICK_MS);
    return () => clearInterval(timer);
  });

  function facts(row: RunningTaskRow): string {
    const start = Number.isNaN(row.start) ? "" : new Date(row.start).toISOString();
    return [row.name, formatRelative(start, now), row.lastTool].filter(Boolean).join(" · ");
  }
</script>

{#if rows.length > 0}
  <details class="running-tasks" bind:open>
    <summary>{msg().runningTasks.title({ n: rows.length })}</summary>
    <ul>
      {#each rows as row (row.id)}
        <li>
          <span class="kind">{msg().runningTasks[row.kind]}</span>
          <span class="description" title={row.description || undefined}>
            {row.description || msg().runningTasks.noDescription}
          </span>
          <span class="facts">{facts(row)}</span>
        </li>
      {/each}
    </ul>
  </details>
{/if}

<style>
  /* Same text sizes and dim labels as the rows of the panels below. */
  .running-tasks {
    padding-block: 0.6rem;
    font-size: var(--fs-metadata);
    line-height: 1.4; /* less lets the cut third line of a description show */
    overflow-wrap: anywhere;
  }

  summary {
    cursor: pointer;
    color: var(--fg-dim);
  }

  ul {
    display: grid;
    gap: 0.55rem;
    margin: 0.5rem 0 0;
    padding: 0;
    list-style: none;
  }

  li {
    display: grid;
    grid-template-columns: 3.6rem minmax(0, 1fr);
    gap: 0.1rem 0.5rem;
  }

  .description {
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    overflow: hidden;
  }

  .kind,
  .facts {
    color: var(--fg-dim);
  }

  .facts {
    grid-column: 2;
  }
</style>
