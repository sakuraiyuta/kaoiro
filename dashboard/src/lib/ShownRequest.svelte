<script lang="ts" module>
  export interface Shown {
    /** False while Allow waits. */
    ready: boolean;
    remember: boolean;
    /** The operator accepts to allow what is not shown. */
    unseen: boolean;
    /** Runs `send` if the current click began after the wait. */
    allow: (send: () => void) => void;
  }
</script>

<script lang="ts">
  // Holds the controls of ONE shown request; the parent keys it by what the
  // operator judges. A pointer click counts only on the control that the
  // latest press on the page began on.
  import { onMount, type Snippet } from "svelte";
  let { children }: { children: Snippet<[Shown]> } = $props();
  const WAIT_MS = 1_000;
  let readyAt = Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let press: { control: Element | null; at: number } | undefined;
  let spaceAt: number | undefined;
  let began = 0;
  const shown = $state<Shown>({ ready: false, remember: false, unseen: false, allow });

  // A label and the choice inside it are one control.
  const control = (event: Event) =>
    (event.target as Element).closest?.("button, label") ?? null;

  function wait(): void {
    readyAt = performance.now() + WAIT_MS;
    shown.ready = false;
    clearTimeout(timer);
    timer = setTimeout(() => (shown.ready = true), WAIT_MS);
  }
  onMount(() => {
    wait();
    return () => clearTimeout(timer);
  });
  function keydown(event: KeyboardEvent): void {
    if (control(event) === null) return;
    if (event.key === " " && !event.repeat) spaceAt = event.timeStamp;
    // A repeated Enter would click again, and a repeated Space would adopt a
    // press that began elsewhere.
    else if (event.repeat && (event.key === "Enter" ||
        (event.key === " " && spaceAt === undefined))) event.preventDefault();
  }
  function click(event: MouseEvent): void {
    const own = control(event);
    if (own === null) return;
    if (event.detail === 0) {
      // Enter and assistive technology click at once.
      began = spaceAt ?? event.timeStamp;
      spaceAt = undefined;
    } else if (press?.control === own) began = press.at;
    else {
      event.preventDefault();
      event.stopPropagation();
    }
  }
  function allow(send: () => void): void {
    const accepted = began >= readyAt;
    wait();
    if (accepted) send();
  }
</script>

<svelte:window onpointercancelcapture={() => (press = undefined)}
  onpointerdowncapture={(event) => {
    if (event.isPrimary) press = { control: control(event), at: event.timeStamp };
  }} />

<!-- svelte-ignore a11y_no_static_element_interactions, a11y_click_events_have_key_events -->
<div onkeydowncapture={keydown} onclickcapture={click}
  onfocusoutcapture={() => (spaceAt = undefined)}>{@render children(shown)}</div>

<style>
  div { display: contents; }
</style>
