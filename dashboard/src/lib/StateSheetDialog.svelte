<script lang="ts">
  import Modal from "./Modal.svelte";
  import { intlTag, msg } from "./i18n/index.svelte";
  import { formatRelative } from "./relativeTime";
  import { roomName, type Room } from "./rooms";
  import { headOmitted, headOmittedText, type StatusLineView } from "./statusLine";
  import SheetPanelView from "./SheetPanelView.svelte";
  import type { RoomSection, StateSheets } from "./stateSheetStore.svelte";

  let { sheets, rooms, statusLineOf, isHere, agentName, onClose }: {
    sheets: StateSheets;
    /** In the order the grid shows them. */
    rooms: Room[];
    statusLineOf: (agentId: string) => StatusLineView;
    /** Null when the dashboard cannot tell. */
    isHere: (agentId: string, roomId: string) => boolean | null;
    agentName: (agentId: string) => string;
    onClose: () => void;
  } = $props();

  const rank = $derived(new Map(rooms.map((room, index) => [room.id, index])));
  const sections = $derived([...sheets.sections].sort((a, b) =>
    (rank.get(a.roomId) ?? rank.size) - (rank.get(b.roomId) ?? rank.size)));

  const titleOf = ({ roomId }: RoomSection) =>
    roomName(rooms.find((room) => room.id === roomId) ??
      { id: roomId, name: null });

  function leadingReport(section: RoomSection) {
    const id = rooms.find((room) => room.id === section.roomId)?.representative;
    if (!id || !isHere(id, section.roomId)) return;
    return section.rows.find((row) => row.agent_id === id);
  }

  // A panel carries only the ID of its author.
  function panelsOf(section: RoomSection) {
    return (section.panels ?? []).map((panel) => {
      const name = section.rows.find((r) => r.agent_id === panel.agent_id)
        ?.display_name ?? agentName(panel.agent_id);
      return { panel, name: name === panel.agent_id ? null : name,
        // Only when known to be away: null means the dashboard cannot tell.
        away: isHere(panel.agent_id, section.roomId) === false };
    }).sort((a, b) =>
      (a.name ?? a.panel.agent_id).localeCompare(b.name ?? b.panel.agent_id));
  }

  const stamp = (iso: string) => {
    const time = new Date(iso);
    return Number.isNaN(time.getTime()) ? "—" : new Intl.DateTimeFormat(
      intlTag(), { month: "numeric", day: "numeric", hour: "2-digit",
        minute: "2-digit" }).format(time);
  };

  function statusOf(agentId: string) {
    const line = statusLineOf(agentId);
    if (line.kind !== "set") return null;
    const [first = "", ...rest] = line.head.split("\n");
    return {
      text: headOmitted(line) ? headOmittedText() : first,
      // The size is for a head the server cut; further lines only get "…".
      more: line.truncated
        ? msg().statusLine.moreAvailable({
          kb: (line.bytes / 1024).toFixed(1),
        })
        : rest.some((part) => part.trim() !== "") ? "…" : null,
      updatedAt: line.updatedAt,
    };
  }
</script>

{#snippet time(iso: string)}
  <time datetime={iso} title={formatRelative(iso, Date.now())}>{stamp(iso)}</time>
{/snippet}

{#snippet course(row: RoomSection["rows"][number])}
  <ol>
    {#each row.course as step}
      <li class={step.state}>
        <span class="tag">{msg().stateSheet.step[step.state]}</span>
        <bdi>{step.name}</bdi>
        {#if step.note !== undefined}<small><bdi>{step.note}</bdi></small>{/if}
      </li>
    {/each}
  </ol>
{/snippet}

<Modal ariaLabel={msg().stateSheet.title} {onClose} contentClass="sheet-drawer">
  <header>
    <h2>{msg().stateSheet.title}</h2>
    <button type="button" onclick={onClose}>{msg().stateSheet.close}</button>
  </header>
  {#if sheets.mattersUnavailable}
    <p role="status">{msg().stateSheet.mattersUnavailable}</p>
  {:else if !sections.length}
    <p role="status">{msg().stateSheet.unconfirmed}</p>
  {/if}
  {#each sections as section (section.roomId)}
    <section data-room={section.roomId}>
      <h3>
        <bdi>{titleOf(section)}</bdi>
        <span class="matter">
          {#if section.matter}
            <bdi>{section.matter.title}</bdi>
          {:else}
            {msg().stateSheet.noMatter}
          {/if}
        </span>
      </h3>
      {#if section.status !== "ready"}
        <p role="status">{msg().stateSheet[section.status]}</p>
      {:else if !section.rows.length}
        <p>{msg().stateSheet.empty}</p>
      {:else}
        {@const lead = leadingReport(section)}
        {#if lead?.course.length}
          <div class="leading-course">
            <p class="who">
              {msg().stateSheet.course}
              <bdi>{lead.display_name}</bdi> <bdi>{lead.agent_id}</bdi>
              {@render time(lead.reported_at)}
            </p>
            {@render course(lead)}
          </div>
        {/if}
        <ul>
          {#each lead ? [lead, ...section.rows.filter((r) => r !== lead)] : section.rows as row (row.agent_id)}
            {@const here = isHere(row.agent_id, section.roomId)}
            {@const status = here ? statusOf(row.agent_id) : null}
            <li data-agent={row.agent_id}>
              <p class="who">
                <strong><bdi>{row.display_name}</bdi></strong>
                <span class="tag">{msg().stateSheet.agentReport}</span>
                {#if row === lead}
                  <span class="tag">{msg().rooms.representative}</span>
                {/if}
                {#if here === false}
                  <span class="tag left">{msg().stateSheet.left}</span>
                {/if}
                {@render time(row.reported_at)}
              </p>
              <dl>
                <dt>{msg().stateSheet.reached}</dt>
                <dd>{row.reached}</dd>
                {#if row.next !== undefined}
                  <dt>{msg().stateSheet.next}</dt>
                  <dd>{row.next}</dd>
                {/if}
                {#if row !== lead && row.course.length}
                  <dt>{msg().stateSheet.course}</dt>
                  <dd>{@render course(row)}</dd>
                {/if}
              </dl>
              {#if status}
                <p class="status-line">
                  <span class="tag">{msg().stateSheet.publicStatus}</span>
                  <bdi>{status.text}</bdi>
                  {#if status.more}<span>{status.more}</span>{/if}
                  {@render time(status.updatedAt)}
                </p>
              {/if}
            </li>
          {/each}
        </ul>
      {/if}
      <!-- Only a confirmed list carries panels, so none show before it. -->
      {#if section.panels === null}
        <p role="status">{msg().stateSheet.panelsUnavailable}</p>
      {/if}
      {#each panelsOf(section) as { panel, name, away } (panel.agent_id)}
        <SheetPanelView {panel} author={name} {away} {agentName} />
      {/each}
    </section>
  {/each}
</Modal>

<style>
  :global(.sheet-drawer) {
    position: fixed;
    inset: 0 0 0 auto;
    /* One width whatever it shows, so a new revision never moves it. */
    width: min(48rem, 100vw);
    max-height: 100dvh;
    overflow: auto;
    overscroll-behavior: contain;
    /* Every quiet text of the sheet, panels included: lighter than --fg-dim,
       which is too faint for small text. */
    --sheet-quiet: color-mix(in srgb, var(--fg) 60%, var(--fg-dim));
  }
  @media (max-width: 939px) {
    :global(.sheet-drawer) {
      inset: auto 0 0;
      width: 100%;
      max-height: 85dvh;
    }
  }
  header, .who, h3 {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 0.5rem;
  }
  header { justify-content: space-between; }
  h3 { margin-bottom: 0.3rem; border-top: 1px solid var(--line); }
  .leading-course { margin: 0.6rem 0; }
  .who bdi { min-width: 0; }
  ul { list-style: none; padding: 0; margin: 0; }
  ul > li {
    margin-bottom: 0.6rem;
    padding: 0.5rem 0.7rem;
    border: 1px solid var(--line);
    border-radius: 0.5rem;
  }
  button { min-height: 44px; }
  .matter, .tag, time, small {
    color: var(--sheet-quiet);
    font-size: var(--fs-body-sm);
    font-weight: normal;
  }
  .left { color: var(--c-waiting_permission); }
  .who { margin: 0; }
  time { margin-inline-start: auto; }
  dl { margin: 0.3rem 0 0; display: grid; grid-template-columns: auto 1fr;
    gap: 0.2rem 0.7rem; }
  dt { color: var(--sheet-quiet); font-size: var(--fs-body-sm); }
  dd { margin: 0; }
  ol { margin: 0; padding-inline-start: 1.2rem; }
  .done { color: var(--sheet-quiet); }
  .active { font-weight: 700; }
  .status-line { margin: 0.4rem 0 0; font-size: var(--fs-body-sm); }
  h3, p, dd, ol { overflow-wrap: anywhere; min-width: 0; }
</style>
