import "./isolation.setup";
// @vitest-environment jsdom
// AgentCard の 頭上リング (issue #170, ADR-0019/0047/0048): activeTaskCount
// > 0 のときだけ .task-ring を描画する。数値そのものはテキストとして表示
// しない (こはく scoping: 数値表示は対象外) — activeTaskCount の値に応じた
// dot 数の生成自体は issue #233、TaskRing.svelte 自身のテストが担当する。
import { mount, tick, unmount } from "svelte";
import childTaskEnvelopes from "../../wrapper/codex/test/child_task_envelopes.json";
import openCodeTaskEnvelopes from "../../wrapper/opencode/test/child_task_envelopes.json";
import { afterEach, describe, expect, it } from "vitest";
import AgentCard from "../src/lib/AgentCard.svelte";
import {
  applyTaskEnvelope,
  computeActiveTaskCountByAgent,
} from "../src/lib/protocol";
import type { Envelope, PersonaManifest } from "../src/lib/protocol";

const mounted: object[] = [];

afterEach(async () => {
  for (const component of mounted.splice(0)) await unmount(component);
  document.body.innerHTML = "";
});

function envelope(): Envelope {
  return {
    version: "0",
    agent_id: "host-a.p",
    ts: "2026-08-09T00:00:00Z",
    type: "state_change",
    state: "tool_running",
    payload: {},
    persona: { id: "p", name: "P", sprite_set: "p" },
  };
}

const manifestWithSprite: PersonaManifest = {
  version: "1",
  personas: {
    p: {
      states: {
        idle: { url: "/sprites/p/idle.png", hash: "sha256:idle" },
        tool_running: { url: "/sprites/p/tool_running.png", hash: "sha256:tr" },
      },
    },
  },
};

async function render(
  activeTaskCount?: number,
  manifest: PersonaManifest | null = null,
  parent = envelope(),
) {
  const target = document.createElement("div");
  document.body.append(target);
  const component = mount(AgentCard, {
    target,
    props: {
      envelope: parent,
      manifest,
      ...(activeTaskCount !== undefined ? { activeTaskCount } : {}),
    },
  });
  mounted.push(component);
  await tick();
  return target;
}

describe("AgentCard 頭上リング (issue #170)", () => {
  it("activeTaskCount 省略時 (既定 0) はリングを描画しない", async () => {
    const target = await render(undefined);
    expect(target.querySelector(".task-ring")).toBeNull();
  });

  it("activeTaskCount 0 はリングを描画しない", async () => {
    const target = await render(0);
    expect(target.querySelector(".task-ring")).toBeNull();
  });

  it("draws no ring for a command, and one dot when a subagent joins it", async () => {
    const parent = envelope();
    const task = (task_id: string, task_type: string) => ({
      ...parent, type: "task",
      payload: { agent_id: parent.agent_id, task_id, task_type,
        kind: "started", status: "running" },
    } as Envelope);
    const dots = async (table: Parameters<typeof applyTaskEnvelope>[0]) =>
      (await render(computeActiveTaskCountByAgent(table)[parent.agent_id] ?? 0))
        .querySelectorAll(".task-ring").length;
    const command = applyTaskEnvelope({}, task("c1", "local_bash"));
    expect(await dots(command)).toBe(0);
    expect(await dots(applyTaskEnvelope(command, task("a1", "local_agent")))).toBe(1);
  });

  it("production task 集計では親自身の tasklist だけで AgentCard のリングを出さない (issue #178)", async () => {
    const parent = envelope();
    const tasklist = {
      ...parent,
      type: "task",
      payload: {
        agent_id: parent.agent_id,
        task_id: "tasklist",
        task_type: "tasklist",
        kind: "updated",
        status: "running",
        items: [{ text: "調査", status: "in_progress" }],
      },
    } as Envelope;
    const tasks = applyTaskEnvelope({}, tasklist);
    const count = computeActiveTaskCountByAgent(tasks)[parent.agent_id] ?? 0;

    // `activeTaskCount={0}` を手で渡すだけでなく、App.svelte が使う実際の
    // table -> production aggregator -> AgentCard prop の経路で固定する。
    expect(count).toBe(0);
    const target = await render(count);
    expect(target.querySelector(".task-ring")).toBeNull();
  });

  it("activeTaskCount > 0 はリングを描画するが、数値は表示しない", async () => {
    const target = await render(3);
    const ring = target.querySelector(".task-ring");
    expect(ring).not.toBeNull();
    // N1 (クロエ 2026-08-09): サブエージェント稼働の唯一のインジケータで
    // あり装飾ではないため、aria-hidden ではなく role="img" +
    // aria-label で読み上げ対象にする。issue #233: count が TaskRing まで
    // 配線され、label に実際の件数を含める(複数 dot 描画そのものの
    // 詳細は taskRing.integration.test.ts が担当)。
    expect(ring?.getAttribute("role")).toBe("img");
    expect(ring?.getAttribute("aria-label")).toBe(
      "サブエージェント/workflow実行中 (3件)",
    );
    // 数値表示は対象外(こはく scoping) — ring 自体もその祖先である
    // .sprite-slot 配下にも "3" というテキストノードは存在しない。
    expect(target.querySelector(".sprite-slot")?.textContent?.trim()).toBe("");
  });

  // S1 (クロエ 最終版, 2026-08-09): face fallback は sprite より小さいため
  // 専用の軌道半径 (.face-orbit) を持つ。manifest 無しなら face fallback、
  // manifest 有り(sprite URL 解決)なら sprite が使われる。
  it("sprite 無し (face fallback) は .task-ring.face-orbit を付与する", async () => {
    const target = await render(1, null);
    expect(target.querySelector(".face")).not.toBeNull();
    const ring = target.querySelector(".task-ring");
    expect(ring).not.toBeNull();
    expect(ring?.classList.contains("face-orbit")).toBe(true);
  });

  it("sprite 有りは .task-ring に face-orbit を付与しない", async () => {
    const target = await render(1, manifestWithSprite);
    expect(target.querySelector("img.portrait-sprite")).not.toBeNull();
    const ring = target.querySelector(".task-ring");
    expect(ring).not.toBeNull();
    expect(ring?.classList.contains("face-orbit")).toBe(false);
  });
});

it("keeps the Codex dot across a parent interrupt until child completion", async () => {
  const parent = { ...envelope(), agent_id: "parent" };
  const tasks = childTaskEnvelopes.map(frame => ({ ...parent, ...frame } as Envelope));
  let table = applyTaskEnvelope({}, parent);
  const dots = async () => {
    const target = await render(computeActiveTaskCountByAgent(table).parent ?? 0, null, parent);
    return target.querySelectorAll(".task-ring").length;
  };
  expect(await dots()).toBe(0);
  table = applyTaskEnvelope(table, tasks[0]!);
  expect(await dots()).toBe(1);
  table = applyTaskEnvelope(table, { ...parent, state: "waiting_input" });
  expect(await dots()).toBe(1);
  table = applyTaskEnvelope(table, tasks[1]!);
  expect(await dots()).toBe(0);
});

it("renders direct OpenCode children across a parent response", async () => {
  const parent = { ...envelope(), agent_id: openCodeTaskEnvelopes[0]!.agent_id };
  let table = applyTaskEnvelope({}, parent);
  const dots = async () => {
    const count = computeActiveTaskCountByAgent(table)[parent.agent_id] ?? 0;
    return (await render(count, null, parent)).querySelectorAll(".task-ring").length;
  };
  expect(await dots()).toBe(0);
  const frames = openCodeTaskEnvelopes.map(frame => ({ ...parent, ...frame } as Envelope));
  for (const [index, count] of [1, 2, 1, 0].entries()) {
    if (index === 3) {
      table = applyTaskEnvelope(table, { ...parent, state: "waiting_input" });
      expect(await dots()).toBe(1);
    }
    table = applyTaskEnvelope(table, frames[index]!);
    expect(await dots()).toBe(count);
  }
});
