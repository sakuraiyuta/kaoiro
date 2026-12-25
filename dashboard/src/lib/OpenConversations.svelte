<script lang="ts">
  import { intlTag, msg } from "./i18n/index.svelte";
  import type { OpenConversation } from "./openConversations";
  import { roomName, type RoomGroup } from "./rooms";

  // The first full-width row of the agent grid: how many conversations are open,
  // and on request who is in them, by room (issue #536). It only shows; closing
  // a conversation stays in the operator's settings.
  let { groups, incomplete, nameOf }: {
    groups: RoomGroup<OpenConversation>[];
    incomplete: boolean;
    nameOf: (agentId: string) => string;
  } = $props();

  // Kept here so the row comes back as it was after a moment with none open.
  let open = $state(false);
  const count = $derived(groups.reduce((sum, group) => sum + group.items.length, 0));

  function since(iso: string): string {
    const at = new Date(iso);
    if (Number.isNaN(at.getTime())) return "—";
    return at.toLocaleString(intlTag(), {
      month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    });
  }
</script>

{#if count > 0 || incomplete}
  <li class="open-conversations">
    <details bind:open>
      <summary>{msg().openConversations.title({ n: count })}</summary>
      <div class="list">
        {#if incomplete}<p>{msg().openConversations.incomplete}</p>{/if}
        {#each groups as group (group.key)}
          {#if group.room !== null}
            <h3>{group.room === "unknown" ? msg().rooms.unknownGroup : roomName(group.room)}</h3>
          {/if}
          <ul>
            {#each group.items as row}
              <li>
                {#each row.participants as id, index}
                  {#if index > 0}<span aria-hidden="true">{" ⇔ "}</span>{/if}
                  <span title={id}>{nameOf(id)}</span>
                {/each}
                <span class="figures">
                  {msg().openConversations.figures({ turns: row.turns, tokens: row.tokens, since: since(row.startedAt) })}
                </span>
              </li>
            {/each}
          </ul>
        {/each}
      </div>
    </details>
  </li>
{/if}

<style>
  .open-conversations {
    grid-column: 1 / -1;
    font-size: var(--fs-body-sm);
    overflow-wrap: anywhere;
  }

  summary {
    cursor: pointer;
    color: var(--fg-dim);
  }

  .list {
    max-height: 40vh;
    overflow-y: auto;
    padding: 0.3rem 0.8rem;
  }

  h3, p {
    margin: 0.4rem 0 0.2rem;
    font-size: inherit;
  }

  ul {
    list-style: none;
    margin: 0;
    padding: 0;
  }

  /* Rows wrap on a narrow screen: keep them apart. */
  ul li {
    margin-block: 0.3rem;
  }

  .figures {
    margin-inline-start: 0.6rem;
    color: var(--fg-dim);
  }
</style>
