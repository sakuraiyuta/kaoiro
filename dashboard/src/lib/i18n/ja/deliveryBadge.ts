export const deliveryBadge = {
  notice: "配送要求の対象外",
  unknown: "不明",
  decision: (p: { request: string; grant: string }) =>
    `要求 ${p.request} → 許可 ${p.grant}`,
  missing: (p: { request: string }) =>
    `要求 ${p.request} · この写しには許可の記録なし`,
  target: (p: { id: string }) => `対象 work_id ${p.id}`,
  knownReason: (p: { text: string; code: string }) => `${p.text} (${p.code})`,
  downgrade: (p: { reason: string }) => `降格理由 ${p.reason}`,
  reasons: {
    recipient_policy_off: "受信側の割込配送がオフ",
    policy_unknown: "配送設定が不明",
    policy_unconfirmed: "配送設定の反映が未確認",
    unsupported_by_recipient: "受信側が非対応",
    yield_not_authorized: "停止要求が許可されませんでした",
    yield_interval: "停止要求の間隔が短すぎます",
    yield_capacity: "保留中の停止要求が上限に達しました",
    yield_token_unavailable: "要求された配送方法を利用できません",
    early_quota: "early の保留数が上限に達しました",
    recipient_legacy: "受信側が旧バージョン",
  },
};
