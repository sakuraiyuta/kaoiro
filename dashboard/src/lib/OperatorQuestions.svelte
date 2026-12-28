<script lang="ts">
  import { tick } from "svelte";
  import { msg } from "./i18n/index.svelte";
  import UntrustedMarkdown from "./UntrustedMarkdown.svelte";
  import {
    answerable, ASK_BACK_LIMIT, askedBack, type OperatorQuestions,
  } from "./operatorQuestionStore.svelte";
  import type { KaoiroConnection, OperatorQuestion } from "./protocol";

  let { questions, agentName, send, askBack }: {
    questions: OperatorQuestions;
    agentName: (id: string) => string;
    send: KaoiroConnection["answerOperatorQuestion"];
    askBack: KaoiroConnection["askBackOperatorQuestion"];
  } = $props();
  const t = $derived(msg().app.questions);
  const titles = $derived(
    { open: t.open, waiting: t.waitingReply, history: t.history });
  const HISTORY_PAGE = 20;
  let historyShown = $state(HISTORY_PAGE);

  // Any of these after a send says that the operator has moved on.
  const INPUT = ["keydown", "mousedown", "pointerdown", "touchstart", "wheel"];

  // What became of a send is said by a line that answers it (`data-says` names
  // the send), else by the line that the question was rewritten, else by the
  // head of the card, as after a move to another section. Show the first of
  // these, moving no further than needed.
  async function sendAndShow(button: HTMLElement, id: string,
    kind: "answer" | "ask", send: () => Promise<void>) {
    const list = button.closest("article")!.parentElement!;
    let movedOn = false;
    const note = () => { movedOn = true; };
    const show = async () => {
      await tick();
      const card = [...list.querySelectorAll<HTMLElement>(":scope > article")]
        .find(a => a.dataset.question === id);
      const said = [kind, "rewritten"]
        .map(says => card?.querySelector(`:scope > [data-says="${says}"]`))
        .find(Boolean);
      (said ?? card?.querySelector(":scope > .summary"))
        ?.scrollIntoView?.({ block: "nearest", behavior: "instant" });
    };
    for (const type of INPUT) window.addEventListener(type, note, true);
    try {
      const sent = send();
      await show();
      await sent;
      if (!movedOn) await show();
    } finally {
      for (const type of INPUT) window.removeEventListener(type, note, true);
    }
  }
</script>

{#snippet field(title: string, text?: string | null)}
  {#if text}
    <h4>{title}</h4>
    <UntrustedMarkdown {text} />
  {/if}
{/snippet}

{#snippet ranked(title: string, order: number[],
  options: OperatorQuestion["content"]["options"])}
  <h4>{title}</h4>
  <ol>
    {#each order as n}
      {@const option = options?.[n - 1]}
      {#if option}
        <li>
          <!-- A name used twice says nothing about which one is placed. -->
          {#if options?.some((o, i) => i !== n - 1 && o.label === option.label)}
            <UntrustedMarkdown text={option.label} variant="inline" />
            <span class="which">{t.optionNumber(n)}</span>
            <UntrustedMarkdown text={option.description} />
          {:else}
            <UntrustedMarkdown text={option.label} />
          {/if}
        </li>
      {/if}
    {/each}
  </ol>
{/snippet}

{#if questions.unavailable}
  <p role="alert">{t.unavailable}</p>
{/if}
{#each ["open", "waiting", "history"] as const as section}
  {@const all = questions[section]}
  {#if all.length}
    <h3>{titles[section]}</h3>
    {#each section === "history" ? all.slice(0, historyShown) : all
      as item (item.row.id)}
      {@const q = item.row}
      {@const c = q.content}
      {@const busy = item.notice === "sending" || item.notice === "unknown"}
      {@const held = busy || item.held}
      {@const asked = askedBack(q)}
      {@const counter = asked ? q.exchanges?.at(-1)?.delivery : undefined}
      {@const askBusy = busy || item.askNotice === "sending" ||
        item.askNotice === "unknown"}
      {@const askField = item.expanded && item.askOpen && questions.canAsk(q)}
      {@const rewritten = q.state === "open" && (item.rewritten || item.held)}
      <article class="operator-question" data-question={q.id}>
        <button class="summary" aria-expanded={item.expanded}
          onclick={() => item.expanded = !item.expanded}>
          <span class="who">{agentName(q.agent_id)}</span>
          <span class="room">{t.room} · {q.room_name ?? msg().rooms.lobbyDefaultName}</span>
          {#if q.matter !== undefined}
            <span class="matter">{q.matter
              ? `${t.matter} · ${q.matter.title ?? q.matter.id}`
              : t.matterUnknown}</span>
          {/if}
          {#if !item.expanded}
            <span class="decision"><UntrustedMarkdown text={c.decision} variant="inline" /></span>
          {/if}
          {#if q.delivery}
            <strong>{t[q.delivery]}</strong>
          {:else if counter && counter !== "not_needed"}
            <strong>{t[counter]}</strong>
          {:else if q.state === "withdrawn" || q.state === "closed"}
            <strong>{t[q.state]}</strong>
          {/if}
        </button>
        <p role="status" class="rewritten"
          data-says={rewritten ? "rewritten" : undefined}
        >{rewritten ? t.rewritten : ""}</p>
        {#if item.expanded}
          {@render field(t.decision, c.decision)}
          {@render field(t.background, c.background)}
          {#if c.options}
            <fieldset disabled={busy}>
              <legend>{c.order && q.state === "open" ? t.orderOptions
                : t.options}</legend>
              {#each c.options as choice, i}
                {#if q.state === "open" && c.order}
                  {@const rank = item.order.indexOf(i + 1) + 1}
                  <label>
                    <input type="checkbox" checked={rank > 0}
                      aria-describedby="choice-{q.id}-{i}"
                      onchange={() => item.order = rank
                        ? item.order.filter(n => n !== i + 1)
                        : [...item.order, i + 1]} />
                    {#if rank}<span class="rank">{rank}.</span>{/if}
                    <UntrustedMarkdown text={choice.label} variant="inline" />
                  </label>
                {:else if q.state === "open"}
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
              {#if q.state === "open" && c.order}
                <p role="status">
                  {t.placed(item.order.length, c.options.length)}</p>
                <button type="button" class="restart" disabled={!item.order.length}
                  onclick={() => item.order = []}>{t.startOver}</button>
              {:else if q.state === "open"}
                <label><input type="radio" name={q.id} checked={!item.option}
                  onchange={() => item.option = 0} />{t.none}</label>
              {/if}
            </fieldset>
          {/if}
          {#each q.exchanges ?? [] as exchange}
            {@render field(t.operatorAsked, exchange.text)}
            {#if exchange.reply != null}
              {@render field(t.agentReplied, exchange.reply)}
            {:else}
              <p>{t.noReply}</p>
            {/if}
          {/each}
          {#if counter === "handed_over"}<p>{t.hintAsked}</p>{/if}
          {@render field(t.recommendation, c.recommendation)}
          {@render field(c.waiting ? t.waiting : t.meanwhile, c.meanwhile)}
          {@render field(t.needed, c.needed_by)}
          {@render field(t.cost, c.cost_of_change)}
          {#if q.state === "open"}
            {#if asked}<p>{t.decideNow}</p>{/if}
            <label for={q.id}>{t.comment}</label>
            <textarea id={q.id} rows="3" bind:value={item.comment} disabled={busy}></textarea>
            <small>{t.note}</small>
            <button class="answer" disabled={held ||
              !answerable(q, item.option, item.order, item.comment)}
              onclick={e => void sendAndShow(e.currentTarget, q.id, "answer",
                () => questions.answer(item, send))}>{t.send}</button>
          {:else if q.answer}
            {#if q.answer.order}
              {@render ranked(t.answer, q.answer.order, c.options)}
            {:else}
              <h4>{t.answer}</h4>
              {#if q.answer.option && c.options?.[q.answer.option - 1]}
                <UntrustedMarkdown text={c.options[q.answer.option - 1].label} />
              {/if}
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
          {#if q.state !== "open" && item.order.length &&
            item.order.join() !== q.answer?.order?.join()}
            {@render ranked(t.unrecordedOrder, item.order, c.options)}
          {/if}
          {#if item.askText.trim() && !questions.canAsk(q)}
            <label for="ask-{q.id}">{t.unsentAsk}</label>
            <textarea id="ask-{q.id}" rows="3" readonly value={item.askText}></textarea>
          {/if}
        {/if}
        <p role="status" data-says={item.notice ? "answer"
          : !askField && item.askNotice ? "ask" : undefined}
        >{item.notice ? t[item.notice]
          : !askField && item.askNotice ? t[item.askNotice] : ""}</p>
        {#if item.expanded && questions.canAskBack && q.state === "open" && !asked}
          {#if (q.exchanges?.length ?? 0) >= ASK_BACK_LIMIT}
            <p>{t.askLimit}</p>
          {:else}
            <button type="button" class="ask-toggle" aria-expanded={item.askOpen}
              onclick={() => item.askOpen = !item.askOpen}>{t.askBack}</button>
            {#if item.askOpen}
              <label for="ask-{q.id}">{t.askText}</label>
              <textarea id="ask-{q.id}" rows="3" bind:value={item.askText}
                disabled={askBusy} oninput={() => item.askSent = undefined}></textarea>
              <button type="button" class="ask-send"
                disabled={askBusy || held || !item.askText.trim()}
                onclick={e => void sendAndShow(e.currentTarget, q.id, "ask",
                  () => questions.askBack(item, askBack))}>{t.askSend}</button>
              <p role="status" data-says={item.askNotice ? "ask" : undefined}
              >{item.askNotice ? t[item.askNotice] : ""}</p>
            {/if}
          {/if}
        {/if}
      </article>
    {/each}
    {#if section === "history" && all.length > historyShown}
      <button type="button" class="more"
        onclick={() => historyShown += HISTORY_PAGE}>{t.showMore}</button>
    {/if}
  {/if}
{/each}

<style>
  article { border-top: 1px solid var(--line); padding: .65rem 0; overflow-wrap: anywhere; }
  button, label { min-height: 44px; }
  button { width: 100%; white-space: normal; overflow-wrap: anywhere; }
  .summary { text-align: left; padding: .7rem; line-height: 1.5; }
  .summary::before { content: "+"; float: right; color: var(--c-thinking); }
  .summary[aria-expanded="true"]::before { content: "-"; }
  .room, .matter, strong, small { display: block; color: var(--fg); font-size: .95em; }
  .decision { display: block; margin-block: .25rem; font-size: 1rem; }
  .who, strong { color: var(--c-thinking); font-weight: bold; }
  h4, legend { margin: 1rem 0 .3rem; color: var(--c-thinking); font-size: .95rem; }
  article :global(.untrusted-markdown p) { margin: .25rem 0; }
  article :global(pre) { white-space: pre-wrap; }
  fieldset { min-width: 0; margin: .9rem 0; border: 1px solid var(--line); }
  label { display: flex; gap: .5rem; align-items: center; font-weight: bold; }
  input { flex-shrink: 0; width: 1rem; margin: 0; }
  .indent { padding-left: 1.5rem; }
  .rank { flex-shrink: 0; color: var(--c-thinking); }
  .restart { margin-top: .35rem; }
  .more { margin-top: .35rem; }
  [role="status"] { margin: .35rem 0 0; }
  .rewritten:empty { margin: 0; }
  .answer + [role="status"], .ask-send + [role="status"] { min-height: 2lh; }
  /* Scroll offsets snap to whole pixels, which would cut a line brought to
     the edge of the drawer. */
  .summary, [role="status"] { scroll-margin-block: 1px; }
  textarea { width: 100%; box-sizing: border-box; font-size: 1rem; }
  .answer, .ask-send { margin-top: .65rem; }
  .answer:enabled { background: var(--c-thinking); color: var(--bg); font-weight: bold; }
</style>
