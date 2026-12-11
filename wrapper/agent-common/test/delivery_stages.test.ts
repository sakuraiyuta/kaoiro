import "../../../scripts/test/fixtures/test-isolation.mjs";
import { describe, expect, it, vi } from "vitest";
import { DeliveryStageReporter } from "../src/delivery_stages.js";
import type { Envelope } from "@kaoiro/protocol";

const envelope = (seq: number): Envelope => ({
  version: "0", agent_id: "sender", persona: { id: "p", name: "P", sprite_set: "p" },
  display_name: "P", ts: "T", type: "inter_agent_message", state: "idle",
  payload: { to: "self", conversation_id: "cid", turn_number: 1, kind: "inform", body: "hello", delivery_authority: { requested: "normal", granted: "normal" } },
  delivery_seq: seq,
} as unknown as Envelope);

describe("DeliveryStageReporter", () => {
  it("records a local fence once under its captured identity and keeps later root handoff normal", () => {
    const reports: Record<string, unknown>[] = [];
    const item = envelope(7);
    item.payload.delivery_authority = { requested: "early", granted: "early" };
    let identity = { incarnation: "i", generation: "g" };
    const reporter = new DeliveryStageReporter({ send: report => { reports.push(report); },
      identity: () => identity, turns: { deliveryEnvelopesForTurn: () => [item] } });
    reporter.queued(item);
    reporter.localPolicyDisabled([item]);
    reporter.localPolicyDisabled([item]);
    expect(reports.filter(report => report.reason === "local_policy_disabled")).toEqual([
      expect.objectContaining({ stage: "queued", mode: "normal", incarnation: "i", generation: "g", delivery_seq: 7 }),
    ]);
    expect(item.payload.delivery_authority).toMatchObject({ granted: "early" });
    reporter.submitted("root", "prompt_hook");
    reporter.localPolicyDisabled([item]);
    expect(reports.at(-1)).toMatchObject({ stage: "submitted", mode: "normal", handoff: "prompt_hook" });
    identity = { incarnation: "next", generation: "next" };
    reporter.localPolicyDisabled([item]);
    expect(reports).toHaveLength(3);
  });

  it("does not borrow a later identity or revive retired inputs on policy refusal", () => {
    const reports: Record<string, unknown>[] = [];
    let identity: { incarnation: string; generation: string } | null = null;
    const beforeJoin = envelope(7), retired = envelope(8);
    const reporter = new DeliveryStageReporter({ send: report => { reports.push(report); },
      identity: () => identity, turns: { deliveryEnvelopesForTurn: () => [] } });
    reporter.capture(beforeJoin);
    identity = { incarnation: "i", generation: "g" };
    reporter.localPolicyDisabled([beforeJoin]);
    expect(reports).toEqual([]);
    reporter.queued(retired);
    reporter.settleEnvelope(retired, "terminal_skip");
    reporter.localPolicyDisabled([retired]);
    expect(reports.map(report => report.stage)).toEqual(["queued", "settled"]);
  });

  it("keeps an already submitted early input accepted when off arrives", () => {
    const reports: Record<string, unknown>[] = [];
    const accepted = envelope(9);
    accepted.payload.delivery_authority = { requested: "early", granted: "early" };
    const reporter = new DeliveryStageReporter({
      send: report => { reports.push(report); },
      identity: () => ({ incarnation: "i", generation: "g" }),
      turns: { deliveryEnvelopesForTurn: () => [accepted] },
    });
    reporter.queued(accepted);
    reporter.submittedEnvelopes("turn", [accepted], "fold_hook");
    reporter.localPolicyDisabled([accepted]);
    reporter.includedEnvelopes([accepted]);
    reporter.settled("turn");
    expect(reports.map(report => report.stage)).toEqual(["queued", "submitted", "included", "settled"]);
    expect(reports[1]).toMatchObject({ mode: "early", handoff: "fold_hook" });
    expect(reports.some(report => report.reason === "local_policy_disabled")).toBe(false);
    expect(accepted.payload.delivery_authority).toMatchObject({ granted: "early" });
  });
  it("reports fold inclusion, yield disposition, and a voided receipt under the captured identity", () => {
    const reports: Record<string, unknown>[] = [];
    const folded = envelope(20);
    folded.payload.delivery_authority = { requested: "early", granted: "early" };
    const yielded = envelope(21);
    yielded.payload.delivery_authority = { requested: "yield", granted: "yield" };
    const voided = envelope(22);
    const reporter = new DeliveryStageReporter({
      send: report => { reports.push(report); },
      identity: () => ({ incarnation: "i", generation: "g" }),
      turns: { deliveryEnvelopesForTurn: () => [folded] },
      now: () => "T",
    });
    reporter.queued(folded);
    reporter.submittedEnvelopes("turn", [folded], "fold_hook");
    reporter.includedEnvelopes([folded]);
    reporter.settled("turn");
    reporter.queued(yielded);
    reporter.yieldDisposition(yielded, { outcome: "downgraded", reason: "mixed_turn", at: "T" });
    reporter.queued(voided);
    reporter.unknownEnvelopes([voided], "digest_mismatch");
    expect(reports.map(report => [report.delivery_seq, report.stage])).toEqual([
      [20, "queued"], [20, "submitted"], [20, "included"], [20, "settled"],
      [21, "queued"], [21, "queued"], [22, "queued"], [22, "unknown"],
    ]);
    expect(reports[1]).toMatchObject({ handoff: "fold_hook" });
    expect(reports[2]).toMatchObject({ evidence: "ticket_used" });
    expect(reports[5]).toMatchObject({ yield_disposition: { outcome: "downgraded", reason: "mixed_turn" } });
    expect(reports[7]).toMatchObject({ reason: "digest_mismatch" });
    expect(reports.every(report => report.incarnation === "i" && report.generation === "g")).toBe(true);
  });

  it("reports queued, submitted and terminal stages with the server identity", () => {
    const reports: Record<string, unknown>[] = [];
    const root = envelope(7);
    const reporter = new DeliveryStageReporter({
      send: report => { reports.push(report); },
      identity: () => ({ incarnation: "server-incarnation", generation: "wrapper-generation" }),
      turns: { deliveryEnvelopesForTurn: token => token === "turn" ? [root] : [] },
      now: () => "T",
    });
    reporter.queued(root);
    reporter.submitted("turn", "prompt_hook");
    reporter.settled("turn");
    expect(reports).toEqual([
      expect.objectContaining({ incarnation: "server-incarnation", generation: "wrapper-generation", delivery_seq: 7, stage: "queued", mode: "normal" }),
      expect.objectContaining({ incarnation: "server-incarnation", generation: "wrapper-generation", delivery_seq: 7, stage: "submitted", handoff: "prompt_hook", mode: "normal" }),
      expect.objectContaining({ incarnation: "server-incarnation", generation: "wrapper-generation", delivery_seq: 7, stage: "settled", reason: "turn_end" }),
    ]);
  });

  it("reports one submitted per delivery for the turn_start_accepted handoff", () => {
    const reports: Record<string, unknown>[] = [];
    const root = envelope(7);
    const reporter = new DeliveryStageReporter({
      send: report => { reports.push(report); },
      identity: () => ({ incarnation: "inc", generation: "g" }),
      turns: { deliveryEnvelopesForTurn: () => [root] },
      now: () => "T",
    });
    reporter.queued(root);
    reporter.submitted("turn", "turn_start_accepted");
    reporter.submitted("turn", "turn_start_accepted");
    reporter.settled("turn");
    expect(reports.filter(report => report.stage === "submitted")).toEqual([
      expect.objectContaining({ delivery_seq: 7, handoff: "turn_start_accepted" }),
    ]);
    expect(reports.at(-1)).toMatchObject({ stage: "settled", reason: "turn_end" });
  });

  it("ends an unsubmitted delivery on unknown with the given reason and never settles it afterwards", () => {
    const reports: Record<string, unknown>[] = [];
    const root = envelope(7);
    const reporter = new DeliveryStageReporter({
      send: report => { reports.push(report); },
      identity: () => ({ incarnation: "inc", generation: "g" }),
      turns: { deliveryEnvelopesForTurn: () => [root] },
      now: () => "T",
    });
    reporter.queued(root);
    reporter.unknownTurn("turn", "turn_start_timeout");
    reporter.settled("turn");
    expect(reports.map(report => report.stage)).toEqual(["queued", "unknown"]);
    expect(reports[1]).toMatchObject({ delivery_seq: 7, stage: "unknown", reason: "turn_start_timeout" });
  });

  it("does not report a submitted delivery as unknown", () => {
    const reports: Record<string, unknown>[] = [];
    const root = envelope(7);
    const reporter = new DeliveryStageReporter({
      send: report => { reports.push(report); },
      identity: () => ({ incarnation: "inc", generation: "g" }),
      turns: { deliveryEnvelopesForTurn: () => [root] },
      now: () => "T",
    });
    reporter.queued(root);
    reporter.submitted("turn", "turn_start_accepted");
    reporter.unknownTurn("turn", "turn_start_timeout");
    expect(reports.map(report => report.stage)).toEqual(["queued", "submitted", "settled"]);
    expect(reports[2]).toMatchObject({ reason: "turn_end" });
  });

  it("leaves an accepted steer for steer settlement on unknown turn end", () => {
    const reports: Record<string, unknown>[] = [];
    const root = envelope(7);
    const steer = envelope(8);
    steer.payload.delivery_authority = { requested: "early", granted: "early" };
    const reporter = new DeliveryStageReporter({
      send: report => { reports.push(report); },
      identity: () => ({ incarnation: "i", generation: "g" }),
      turns: { deliveryEnvelopesForTurn: () => [root] },
    });
    reporter.queued(root);
    reporter.queued(steer);
    reporter.steerSubmitted("turn", [steer], "turn_steer_accepted");

    reporter.unknownTurn("turn", "turn_start_disconnected");
    reporter.steerUnknown([steer], "turn_steer_not_observed", "turn_steer_accepted");

    expect(reports.map(report => [
      report.delivery_seq, report.stage, report.handoff ?? report.reason,
    ])).toEqual([
      [7, "queued", undefined],
      [8, "queued", undefined],
      [8, "submitted", "turn_steer_accepted"],
      [7, "unknown", "turn_start_disconnected"],
      [8, "unknown", "turn_steer_not_observed"],
    ]);
  });

  it("does not attach a later incarnation to a delivery received before the first join", () => {
    const reports: unknown[] = [];
    let currentIdentity: { incarnation: string; generation: string } | null = null;
    const root = envelope(7);
    const reporter = new DeliveryStageReporter({
      send: report => { reports.push(report); },
      identity: () => currentIdentity,
      turns: { deliveryEnvelopesForTurn: () => [root] },
      now: () => "T",
    });
    reporter.queued(root);
    currentIdentity = { incarnation: "new", generation: "g" };
    reporter.submitted("turn", "exec_input_written");
    reporter.settled("turn");
    expect(reports).toEqual([]);
  });

  it("keeps a disconnected handoff in its captured identity and retires it after replacement", () => {
    const reports: Record<string, unknown>[] = [];
    let currentIdentity: { incarnation: string; generation: string } | null = {
      incarnation: "old", generation: "g",
    };
    const root = envelope(7);
    const reporter = new DeliveryStageReporter({
      send: report => { reports.push(report); },
      identity: () => currentIdentity,
      turns: { deliveryEnvelopesForTurn: () => [root] },
      now: () => "T",
    });
    reporter.queued(root);
    currentIdentity = null;
    reporter.submitted("turn", "exec_input_written");
    expect(reports.at(-1)).toMatchObject({ incarnation: "old", generation: "g", delivery_seq: 7, stage: "submitted" });

    currentIdentity = { incarnation: "new", generation: "g" };
    reporter.submitted("turn", "exec_input_written");
    expect(reports.filter(report => report.stage === "submitted")).toEqual([
      expect.objectContaining({ incarnation: "old", delivery_seq: 7 }),
    ]);
    const fresh = envelope(7);
    reporter.queued(fresh);
    expect(reports.at(-1)).toMatchObject({ incarnation: "new", delivery_seq: 7, stage: "queued" });
    expect(reports.filter(report => report.stage === "submitted")).toEqual([
      expect.objectContaining({ incarnation: "old", delivery_seq: 7 }),
    ]);
  });

  it("does not relabel an old turn when its sequence is reused after identity replacement", () => {
    const reports: Record<string, unknown>[] = [];
    let currentIdentity: { incarnation: string; generation: string } | null = {
      incarnation: "old", generation: "g",
    };
    const old = envelope(12);
    const fresh = envelope(12);
    const turnItems: Record<string, readonly Envelope[]> = { "old-turn": [old], "new-turn": [fresh] };
    const reporter = new DeliveryStageReporter({
      send: report => { reports.push(report); },
      identity: () => currentIdentity,
      turns: { deliveryEnvelopesForTurn: token => turnItems[token] ?? [] },
      now: () => "T",
    });
    reporter.queued(old);
    currentIdentity = { incarnation: "new", generation: "g" };
    reporter.submitted("old-turn", "exec_input_written");
    expect(reports).toEqual([
      expect.objectContaining({ incarnation: "old", generation: "g", delivery_seq: 12, stage: "queued" }),
    ]);

    reporter.queued(fresh);
    reporter.submitted("new-turn", "exec_input_written");
    reporter.settled("old-turn");
    expect(reports.filter(report => report.stage === "settled")).toEqual([]);
    reporter.settled("new-turn");
    expect(reports.filter(report => report.incarnation === "new")).toEqual([
      expect.objectContaining({ delivery_seq: 12, stage: "queued" }),
      expect.objectContaining({ delivery_seq: 12, stage: "submitted" }),
      expect.objectContaining({ delivery_seq: 12, stage: "settled", reason: "turn_end" }),
    ]);
  });

  it("settles only the fresh record when a captured old receive completes late", () => {
    const reports: Record<string, unknown>[] = [];
    let currentIdentity: { incarnation: string; generation: string } | null = {
      incarnation: "old", generation: "g",
    };
    const old = envelope(7);
    const fresh = envelope(7);
    const turnItems: Record<string, readonly Envelope[]> = { "old-turn": [old], "new-turn": [fresh] };
    const reporter = new DeliveryStageReporter({
      send: report => { reports.push(report); },
      identity: () => currentIdentity,
      turns: { deliveryEnvelopesForTurn: token => turnItems[token] ?? [] },
      now: () => "T",
    });
    reporter.capture(old);
    currentIdentity = { incarnation: "new", generation: "g" };
    reporter.queued(fresh);
    reporter.submitted("new-turn", "prompt_hook");
    reporter.queued(old);
    reporter.settleEnvelope(old, "stale_skip");
    reporter.settled("old-turn");
    reporter.settled("new-turn");
    expect(reports.filter(report => report.stage === "submitted")).toEqual([
      expect.objectContaining({ incarnation: "new", delivery_seq: 7 }),
    ]);
    expect(reports.filter(report => report.stage === "settled")).toEqual([
      expect.objectContaining({ incarnation: "new", delivery_seq: 7, reason: "turn_end" }),
    ]);
  });

  it("settles the captured envelope identity before an async disposition completes", () => {
    const reports: Record<string, unknown>[] = [];
    let currentIdentity: { incarnation: string; generation: string } | null = {
      incarnation: "old", generation: "g",
    };
    const reporter = new DeliveryStageReporter({
      send: report => { reports.push(report); },
      identity: () => currentIdentity,
      turns: { deliveryEnvelopesForTurn: () => [] },
      now: () => "T",
    });
    const oldDelivery = envelope(13);
    reporter.capture(oldDelivery);
    currentIdentity = { incarnation: "new", generation: "g" };
    const newDelivery = envelope(13);
    reporter.queued(newDelivery);

    reporter.settleEnvelope(oldDelivery, "stale_skip");
    expect(reports).toEqual([
      expect.objectContaining({ incarnation: "new", generation: "g", delivery_seq: 13, stage: "queued" }),
    ]);
    reporter.settleEnvelope(newDelivery, "terminal_skip");
    expect(reports.at(-1)).toMatchObject({
      incarnation: "new", generation: "g", delivery_seq: 13, stage: "settled", reason: "terminal_skip",
    });
  });

  it("settles a stream that ends before its first handoff as failed_before_handoff", () => {
    const reports: Record<string, unknown>[] = [];
    const root = envelope(3);
    const reporter = new DeliveryStageReporter({
      send: report => { reports.push(report); },
      identity: () => ({ incarnation: "i", generation: "g" }),
      turns: { deliveryEnvelopesForTurn: () => [root] },
      now: () => "T",
    });
    reporter.queued(root);
    reporter.settled("turn");
    expect(reports.at(-1)).toMatchObject({ stage: "settled", reason: "failed_before_handoff" });
  });

  it("settles a consumed reply only after its tool-result handoff", () => {
    const reports: Record<string, unknown>[] = [];
    const reply = envelope(9);
    const reporter = new DeliveryStageReporter({
      send: report => { reports.push(report); },
      identity: () => ({ incarnation: "i", generation: "g" }),
      turns: { deliveryEnvelopesForTurn: () => [] },
      now: () => "T",
    });
    reporter.queued(reply);
    reporter.submittedEnvelopes("tool-turn", [reply], "tool_result");
    expect(reports.map(report => report.stage)).toEqual(["queued", "submitted"]);
    reporter.settled("tool-turn");
    expect(reports.at(-1)).toMatchObject({ stage: "settled", reason: "turn_end" });
  });

  it("joins a reused sequence waiter reply to its exact identity in the live turn", () => {
    const reports: Record<string, unknown>[] = [];
    let currentIdentity: { incarnation: string; generation: string } | null = {
      incarnation: "old", generation: "g",
    };
    const root = envelope(7);
    const reply = envelope(7);
    const reporter = new DeliveryStageReporter({
      send: report => { reports.push(report); },
      identity: () => currentIdentity,
      turns: { deliveryEnvelopesForTurn: () => [root] },
      now: () => "T",
    });
    reporter.queued(root);
    reporter.submitted("live-turn", "prompt_hook");
    currentIdentity = { incarnation: "new", generation: "g" };
    reporter.queued(reply);
    reporter.submittedEnvelopes("live-turn", [reply], "tool_result");
    expect(reports.filter(report => report.stage === "submitted" && report.incarnation === "new")).toEqual([
      expect.objectContaining({ delivery_seq: 7, handoff: "tool_result" }),
    ]);
    reporter.settled("live-turn");
    expect(reports.filter(report => report.stage === "settled" && report.incarnation === "new")).toEqual([
      expect.objectContaining({ delivery_seq: 7, reason: "turn_end" }),
    ]);
  });

  it("keeps a distinct-sequence waiter reply control", () => {
    const reports: Record<string, unknown>[] = [];
    let currentIdentity: { incarnation: string; generation: string } | null = {
      incarnation: "old", generation: "g",
    };
    const root = envelope(7);
    const reply = envelope(8);
    const reporter = new DeliveryStageReporter({
      send: report => { reports.push(report); },
      identity: () => currentIdentity,
      turns: { deliveryEnvelopesForTurn: () => [root] },
      now: () => "T",
    });
    reporter.queued(root);
    reporter.submitted("live-turn", "prompt_hook");
    currentIdentity = { incarnation: "new", generation: "g" };
    reporter.queued(reply);
    reporter.submittedEnvelopes("live-turn", [reply], "tool_result");
    expect(reports.filter(report => report.stage === "submitted" && report.incarnation === "new")).toEqual([
      expect.objectContaining({ delivery_seq: 8, handoff: "tool_result" }),
    ]);
    reporter.settled("live-turn");
    expect(reports.filter(report => report.stage === "settled" && report.incarnation === "new")).toEqual([
      expect.objectContaining({ delivery_seq: 8, reason: "turn_end" }),
    ]);
  });

  it("retires old identity records before applying the local capacity limit", () => {
    const reports: Record<string, unknown>[] = [];
    let currentIdentity: { incarnation: string; generation: string } | null = {
      incarnation: "old", generation: "g",
    };
    const reporter = new DeliveryStageReporter({
      send: report => { reports.push(report); },
      identity: () => currentIdentity,
      turns: { deliveryEnvelopesForTurn: () => [] },
      now: () => "T",
    });
    for (let sequence = 1; sequence <= 512; sequence += 1) reporter.capture(envelope(sequence));
    currentIdentity = { incarnation: "new", generation: "g" };
    reporter.queued(envelope(513));
    expect(reports).toEqual([
      expect.objectContaining({ incarnation: "new", delivery_seq: 513, stage: "queued" }),
    ]);
  });

  it("bounds unresolved local deliveries and warns only once while full", () => {
    const reports: Record<string, unknown>[] = [];
    const onOverflow = vi.fn();
    const reporter = new DeliveryStageReporter({
      send: report => { reports.push(report); },
      identity: () => ({ incarnation: "i", generation: "g" }),
      turns: { deliveryEnvelopesForTurn: () => [] },
      onOverflow,
      now: () => "T",
    });
    for (let sequence = 1; sequence <= 512; sequence += 1) reporter.queued(envelope(sequence));
    reporter.queued(envelope(513));
    reporter.queued(envelope(514));
    expect(reports).toHaveLength(512);
    expect(onOverflow).toHaveBeenCalledOnce();
  });

  it("does not let an overflow-rejected old envelope borrow a reused sequence", () => {
    const reports: Record<string, unknown>[] = [];
    let currentIdentity: { incarnation: string; generation: string } = {
      incarnation: "old", generation: "g",
    };
    const old = envelope(513);
    const fresh = envelope(513);
    const reporter = new DeliveryStageReporter({
      send: report => { reports.push(report); },
      identity: () => currentIdentity,
      turns: {
        deliveryEnvelopesForTurn: token => token === "old-turn" ? [old] : [fresh],
      },
      now: () => "T",
    });

    for (let sequence = 1; sequence <= 512; sequence += 1) reporter.capture(envelope(sequence));
    reporter.capture(old);
    currentIdentity = { incarnation: "new", generation: "g" };
    reporter.queued(fresh);
    reporter.submitted("old-turn", "prompt_hook");
    reporter.settled("old-turn");
    expect(reports).toEqual([
      expect.objectContaining({ incarnation: "new", delivery_seq: 513, stage: "queued" }),
    ]);

    reporter.submitted("new-turn", "prompt_hook");
    reporter.settled("new-turn");
    expect(reports.slice(1)).toEqual([
      expect.objectContaining({ incarnation: "new", delivery_seq: 513, stage: "submitted" }),
      expect.objectContaining({ incarnation: "new", delivery_seq: 513, stage: "settled" }),
    ]);
  });
});

it("retires exact local tracking without a stage and reclaims capacity while retaining its active sibling", () => {
  const send = vi.fn(), overflow = vi.fn(), active = envelope(1);
  const retired = Array.from({length:511}, (_, i) => envelope(i + 2));
  const reporter = new DeliveryStageReporter({send,identity:()=>({incarnation:"i",generation:"g"}),
    turns:{deliveryEnvelopesForTurn: token => token === "active" ? [active] : retired},onOverflow:overflow});
  reporter.submitted("active","prompt_hook");for (const item of retired) reporter.queued(item);
  send.mockClear();reporter.retireEnvelopes([...retired,envelope(5000)]);expect(send).not.toHaveBeenCalled();
  for (let i=513;i<1024;i++) reporter.queued(envelope(i));expect(overflow).not.toHaveBeenCalled();
  reporter.settled("active");expect(send).toHaveBeenCalledWith(expect.objectContaining({delivery_seq:1,stage:"settled"}));
  send.mockClear();reporter.settled("retired");expect(send).not.toHaveBeenCalled();
});
