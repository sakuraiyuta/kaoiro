<script lang="ts">
  import { msg } from "./i18n/index.svelte";
  import UntrustedMarkdown from "./UntrustedMarkdown.svelte";
  import type { OperatorQuestions } from "./operatorQuestionStore.svelte";
  import type { KaoiroConnection } from "./protocol";

  let { questions, agentName, send }: {
    questions: OperatorQuestions;
    agentName: (id: string) => string;
    send: KaoiroConnection["answerOperatorQuestion"];
  } = $props();
  const t = $derived(msg().app.questions);
</script>

{#snippet field(title: string, text?: string | null)}
  {#if text}
    <h4>{title}</h4>
    <UntrustedMarkdown {text} />
  {/if}
{/snippet}

{#if questions.unavailable}
  <p role="alert">{t.unavailable}</p>
{/if}
{#each ["open", "history"] as const as section}
  {#if questions[section].length}
    <h3>{t[section]}</h3>
    {#each questions[section] as item (item.row.id)}
      {@const q = item.row}
      {@const c = q.content}
      {@const busy = item.notice === "sending" || item.notice === "unknown"}
      <article class="operator-question">
        <button class="summary" aria-expanded={item.expanded}
          onclick={() => item.expanded = !item.expanded}>
          <span class="who">{agentName(q.agent_id)}</span>
          <span class="room">{t.room} · {q.room_name ?? msg().rooms.lobbyDefaultName}</span>
          {#if !item.expanded}
            <span class="decision"><UntrustedMarkdown text={c.decision} variant="inline" /></span>
          {/if}
          {#if q.delivery}
            <strong>{t[q.delivery]}</strong>
          {:else if q.state === "withdrawn" || q.state === "closed"}
            <strong>{t[q.state]}</strong>
          {/if}
        </button>
        {#if item.expanded}
          {@render field(t.decision, c.decision)}
          {@render field(t.background, c.background)}
          {#if c.options}
            <fieldset disabled={busy}>
              <legend>{t.options}</legend>
              {#each c.options as choice, i}
                {#if q.state === "open"}
                  <label>
                    <input type="radio" name={q.id} checked={item.option === i + 1}
                      aria-describedby="choice-{q.id}-{i}"
                      onchange={() => item.option = i + 1} />
                    <UntrustedMarkdown text={choice.label} variant="inline" />
                  </label>
                {:else}
                  <UntrustedMarkdown text={choice.label} />
                {/if}
                <div id="choice-{q.id}-{i}" class:indent={q.state === "open"}>
                  <UntrustedMarkdown text={choice.description} />
                </div>
              {/each}
              {#if q.state === "open"}
                <label><input type="radio" name={q.id} checked={!item.option}
                  onchange={() => item.option = 0} />{t.none}</label>
              {/if}
            </fieldset>
          {/if}
          {@render field(t.recommendation, c.recommendation)}
          {@render field(c.waiting ? t.waiting : t.meanwhile, c.meanwhile)}
          {@render field(t.needed, c.needed_by)}
          {@render field(t.cost, c.cost_of_change)}
          {#if q.state === "open"}
            <label for={q.id}>{t.comment}</label>
            <textarea id={q.id} rows="3" bind:value={item.comment} disabled={busy}></textarea>
            <small>{t.note}</small>
            <button class="answer" disabled={busy || !(item.option || item.comment.trim())}
              onclick={() => void questions.answer(item, send)}>{t.send}</button>
          {:else if q.answer}
            <h4>{t.answer}</h4>
            {#if q.answer.option && c.options?.[q.answer.option - 1]}
              <UntrustedMarkdown text={c.options[q.answer.option - 1].label} />
            {/if}
            {#if q.answer.comment}<UntrustedMarkdown text={q.answer.comment} />{/if}
            {#if q.delivery === "handed_over"}<p>{t.hint}</p>{/if}
          {:else}
            {@render field(t.reason, q.withdraw_reason)}
          {/if}
          {#if q.state !== "open" && item.comment.trim() && item.comment.trim() !== q.answer?.comment}
            <label for={q.id}>{t.unsent}</label>
            <textarea id={q.id} rows="3" readonly value={item.comment}></textarea>
          {/if}
        {/if}
        <p role="status">{item.notice ? t[item.notice] : ""}</p>
      </article>
    {/each}
  {/if}
{/each}

<style>
  article { border-top: 1px solid var(--line); padding: .65rem 0; overflow-wrap: anywhere; }
  button, label { min-height: 44px; }
  button { width: 100%; white-space: normal; overflow-wrap: anywhere; }
  .summary { text-align: left; padding: .7rem; line-height: 1.5; }
  .summary::before { content: "+"; float: right; color: var(--c-thinking); }
  .summary[aria-expanded="true"]::before { content: "-"; }
  .room, strong, small { display: block; color: var(--fg); font-size: .95em; }
  .decision { display: block; margin-block: .25rem; font-size: 1rem; }
  .who, strong { color: var(--c-thinking); font-weight: bold; }
  h4, legend { margin: 1rem 0 .3rem; color: var(--c-thinking); font-size: .95rem; }
  article :global(.untrusted-markdown p) { margin: .25rem 0; }
  article :global(pre) { white-space: pre-wrap; }
  fieldset { min-width: 0; margin: .9rem 0; border: 1px solid var(--line); }
  label { display: flex; gap: .5rem; align-items: center; font-weight: bold; }
  input { flex-shrink: 0; width: 1rem; margin: 0; }
  .indent { padding-left: 1.5rem; }
  [role="status"] { margin: .35rem 0 0; }
  .answer + [role="status"] { min-height: 2lh; }
  textarea { width: 100%; box-sizing: border-box; font-size: 1rem; }
  .answer { margin-top: .65rem; }
  .answer:enabled { background: var(--c-thinking); color: var(--bg); font-weight: bold; }
</style>
