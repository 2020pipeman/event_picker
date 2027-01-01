// 특성 11개 선택지별 가중치 학습·취향 일치율 계산의 유일한 구현.
//
// 관리자 DB(ibenteu-db-gwanrija)의 recalculateMemberWeights와 같은 규칙이다:
// 분류 이력을 순서대로 재생하는 온라인 로지스틱 학습으로, 분류마다 현재
// 가중치로 p = sigmoid(Σ 가중치×특성입력)을 예측하고 오차(목표값 − p)에
// 학습률을 곱한 만큼 그 이벤트에 나타난 선택지 가중치를 조정한다.
// 참여불가(cannot_join)는 취향이 아니라 자격 제한이라 학습에서 제외하고,
// '판단불가'·빈 특성은 feature_inputs에 입력 자체가 없어 건너뛴다.
//
// 가중치는 저장하지 않고 프로필의 분류 스냅샷(learning.classifications)에서
// 매번 재생해 만든다. 그래서 관리자 '가중치 관리' 설정이 바뀌면 설정값만
// 새로 받아 재생하면 되고, 분류를 바꾸거나 취소해도 이력 재생으로 정확히
// 되돌아간다. 설정 기본값은 관리자 DB app_settings의
// weight_learning_settings_v1 현재 값과 같다. 관리자가 설정을 바꾸면
// POST /api/admin/weight-settings로 상용 Worker에 밀어 넣고, 클라이언트는
// 로드할 때 GET /api/weight-settings로 받아 재생에 쓴다(못 받으면 기본값).
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.RudolppuWeights = api;
})(typeof self !== "undefined" ? self : globalThis, function () {
  "use strict";

  // 관리자 MEMBER_WEIGHT_GROUPS와 같은 구성. 1행 특성 명칭, 2행 선택지.
  // 최고가액은 금액 구간 6개로 나누고, 추가 지출은 지출발생·수단변경이
  // 함께 나타날 수 있어 입력이 2개일 수 있다. '판단불가'는 항목이 없다.
  const FEATURE_GROUPS = [
    { feature: "top_value", label: "최고가액", options: [
      { key: "lt_10", label: "10만원 미만" },
      { key: "10_50", label: "10~50만원" },
      { key: "50_100", label: "50~100만원" },
      { key: "100_500", label: "100~500만원" },
      { key: "500_1000", label: "500~1,000만원" },
      { key: "gte_1000", label: "1,000만원 이상" },
    ] },
    { feature: "guaranteed", label: "전원지급", options: [
      { key: "yes", label: "있음" }, { key: "no", label: "없음" },
    ] },
    { feature: "repeat", label: "반복", options: [
      { key: "required", label: "반복필수" },
      { key: "optional", label: "반복가능" },
      { key: "impossible", label: "반복불가" },
    ] },
    { feature: "additional_spend", label: "추가 지출", options: [
      { key: "extra", label: "지출발생" },
      { key: "substitute", label: "수단변경" },
      { key: "none", label: "없음" },
    ] },
    { feature: "locked", label: "묶이는 돈", options: [
      { key: "yes", label: "있음" }, { key: "no", label: "없음" },
    ] },
    { feature: "visit", label: "방문", options: [
      { key: "required", label: "방문필수" },
      { key: "not_required", label: "불필요" },
    ] },
    { feature: "sns_post", label: "SNS게시", options: [
      { key: "post", label: "게시물작성" },
      { key: "comment", label: "댓글 등" },
      { key: "not_required", label: "불필요" },
    ] },
    { feature: "invite", label: "친구초대", options: [
      { key: "required", label: "초대필수" },
      { key: "not_required", label: "불필요" },
    ] },
    { feature: "share_boost", label: "확률상승", options: [
      { key: "possible", label: "상승가능" }, { key: "none", label: "없음" },
    ] },
    { feature: "new_signup_required", label: "신규가입필수", options: [
      { key: "required", label: "신규필수" },
      { key: "not_required", label: "필수아님" },
    ] },
    { feature: "transfer_required", label: "타사이동필수", options: [
      { key: "required", label: "이동필수" },
      { key: "not_required", label: "필수아님" },
    ] },
  ];
  const WEIGHT_KEYS = new Set(FEATURE_GROUPS.flatMap((g) =>
    g.options.map((o) => `${g.feature}:${o.key}`)));
  const WEIGHT_LABELS = {};
  FEATURE_GROUPS.forEach((g) => g.options.forEach((o) => {
    WEIGHT_LABELS[`${g.feature}:${o.key}`] = `${g.label} ${o.label}`;
  }));

  // 관리자 DB weight_learning_settings_v1 현재 저장값과 동일하다.
  const DEFAULT_SETTINGS = {
    joined_target: 1,
    thinking_target: 0.5,
    not_interested_target: 0,
    thinking_strength: 0.4,
    base_learning_rate: 0.5,
    decay_base: 10,
    weight_cap: 3,
    regularization: 0.01,
  };
  // 관리자 weightLearningSettingsSchema와 같은 허용 범위.
  const SETTING_RANGES = {
    joined_target: [0, 1],
    thinking_target: [0, 1],
    not_interested_target: [0, 1],
    thinking_strength: [0, 1],
    base_learning_rate: [0.01, 2],
    decay_base: [1, 1000],
    weight_cap: [0.1, 10],
    regularization: [0, 0.1],
  };
  function validateSettings(raw) {
    if (!raw || typeof raw !== "object") return null;
    const out = {};
    for (const [key, [min, max]] of Object.entries(SETTING_RANGES)) {
      const value = Number(raw[key]);
      if (!Number.isFinite(value) || value < min || value > max) return null;
      out[key] = value;
    }
    return out;
  }

  // events.json feature_inputs([{key, value}])에서 아는 선택지만 남긴다.
  // 판단불가·빈 특성은 입력이 없어 자연히 빠지고, 모르는 키도 버린다.
  function validInputs(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const out = [];
    for (const item of raw) {
      const key = item && typeof item.key === "string" ? item.key : "";
      const value = Number(item && item.value);
      if (!WEIGHT_KEYS.has(key) || seen.has(key)) continue;
      if (!Number.isFinite(value) || value === 0) continue;
      seen.add(key);
      out.push({ key, value });
    }
    return out;
  }

  const sigmoid = (x) => 1 / (1 + Math.exp(-x));
  const clampWeight = (v, cap) => Math.min(cap, Math.max(-cap, v));

  // classifications: { [eventId]: { state, inputs, order } }
  // order는 처음 분류한 시각(ms). 관리자 이력 재생 순서(first_seen_at)와 같다.
  function replayWeights(classifications, settings) {
    const s = validateSettings(settings) || { ...DEFAULT_SETTINGS };
    const targetOf = (state) =>
      state === "joined" ? s.joined_target
        : state === "thinking" ? s.thinking_target
          : state === "not_interested" ? s.not_interested_target
            : null; // cannot_join 등: 학습 제외
    const rows = Object.entries(classifications || {})
      .map(([id, row]) => ({ id, ...(row || {}) }))
      .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0)
        || String(a.id).localeCompare(String(b.id)));
    const weights = {};
    let processed = 0;
    let learned = 0;
    let skippedCannotJoin = 0;
    let withoutFeatures = 0;
    for (const row of rows) {
      const target = targetOf(row.state);
      if (target == null) {
        if (row.state === "cannot_join") skippedCannotJoin++;
        continue;
      }
      const inputs = validInputs(row.inputs);
      if (!inputs.length) { withoutFeatures++; continue; }
      // 학습률은 분류가 쌓일수록 줄어든다: 처리 건수가 decay_base와
      // 같아지면 처음의 절반, 2배면 3분의 1 수준이 된다.
      const lr = s.base_learning_rate * s.decay_base / (s.decay_base + processed);
      const strength = row.state === "thinking" ? s.thinking_strength : 1;
      const score = inputs.reduce(
        (sum, input) => sum + (weights[input.key] || 0) * input.value, 0);
      const error = target - sigmoid(score);
      // 근거가 약한 가중치는 매 분류마다 0 쪽으로 조금씩 당긴다.
      if (s.regularization > 0)
        for (const key of Object.keys(weights))
          weights[key] *= 1 - lr * s.regularization;
      for (const input of inputs)
        weights[input.key] = clampWeight(
          (weights[input.key] || 0) + lr * strength * error * input.value,
          s.weight_cap);
      processed++;
      learned++;
    }
    return { weights, learned, skippedCannotJoin, withoutFeatures };
  }

  function hasFeatureWeights(weights) {
    return Object.values(weights || {}).some((w) => Math.abs(w) > 0.03);
  }

  // 취향 일치율: 특성 가중치 합을 로지스틱으로 바꿔 0~100으로 두고,
  // 특성 11개에 없는 요소만 따로 더한다. 관심 경품·현금성 경품(사용자
  // 설정), 주관식 취향에서 뽑은 개인 특징, 자격 제한 감점이 그것이다.
  // 옛 고정 감점(추가 지출 -8 등)과 옛 canonical 특징 가중치는 특성
  // 가중치와 같은 내용을 두 번 세는 것이라 여기 넣지 않는다.
  function scoreEvent({ inputs, weights, hasBasis, interest, cash,
                        personalFactors, eligibilityFactors }) {
    if (!hasBasis) return { pct: 50, positive: [], negative: [], hasBasis: false };
    const valid = validInputs(inputs);
    const logit = valid.reduce(
      (sum, input) => sum + ((weights || {})[input.key] || 0) * input.value, 0);
    let score = hasFeatureWeights(weights) ? sigmoid(logit) * 100 : 50;
    const factorMap = new Map();
    const add = (label, delta) => {
      score += delta;
      factorMap.set(label, (factorMap.get(label) || 0) + delta);
    };
    // 특성별 근거: 그 선택지 가중치를 뺐을 때 일치율이 얼마나 달라지는지.
    valid.forEach((input) => {
      const w = (weights || {})[input.key] || 0;
      if (Math.abs(w) < 0.03) return;
      const delta = (sigmoid(logit) - sigmoid(logit - w * input.value)) * 100;
      if (Math.abs(delta) >= 0.35)
        factorMap.set(WEIGHT_LABELS[input.key] || input.key, delta);
    });
    if (interest) add("관심 경품", 25);
    if (cash) add("현금성 경품", 20);
    (personalFactors || []).forEach((f) => add(f.label, f.delta));
    const eligibilityTotal = (eligibilityFactors || [])
      .reduce((sum, f) => sum + Math.abs(f.delta), 0);
    const eligibilityScale = eligibilityTotal > 20 ? 20 / eligibilityTotal : 1;
    (eligibilityFactors || []).forEach((f) => add(f.label, f.delta * eligibilityScale));
    const factors = [...factorMap.entries()]
      .map(([label, delta]) => ({ label, delta }))
      .filter((f) => Math.abs(f.delta) >= 0.35);
    const byImpact = (a, b) => Math.abs(b.delta) - Math.abs(a.delta);
    return {
      pct: Math.max(0, Math.min(100, Math.round(score))),
      hasBasis: true,
      logit,
      positive: factors.filter((f) => f.delta > 0).sort(byImpact),
      negative: factors.filter((f) => f.delta < 0).sort(byImpact),
    };
  }

  // '내 취향 순' 정렬: 일치율 높은 순, 동점이면 경품 큰 순.
  function compareTaste(a, b) {
    return b.t.pct - a.t.pct
      || (b.e.max_prize_value_krw || 0) - (a.e.max_prize_value_krw || 0);
  }

  return {
    FEATURE_GROUPS, WEIGHT_KEYS, WEIGHT_LABELS,
    DEFAULT_SETTINGS, validateSettings, validInputs,
    sigmoid, replayWeights, hasFeatureWeights, scoreEvent, compareTaste,
  };
});
