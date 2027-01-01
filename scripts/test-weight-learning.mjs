// 특성 11개 가중치 연동 로컬 검증. 배포 없이 node로 실행한다.
//   node scripts/test-weight-learning.mjs
// 관리자 DB가 있으면 그 분류 이력을 재생해 member_feature_weights와
// 같은 값이 나오는지도 대조한다(읽기 전용).
import { createRequire } from "node:module";
import { readFileSync, existsSync } from "node:fs";
import vm from "node:vm";
import assert from "node:assert";

const require = createRequire(import.meta.url);
const WL = require("../public/weight-learning.js");
const data = JSON.parse(readFileSync(new URL("../public/data/events.json", import.meta.url)));
const events = data.events;
let passed = 0;
const ok = (name, cond) => { assert(cond, name); passed++; console.log("ok -", name); };
const score = (e, weights, extra = {}) => WL.scoreEvent({
  inputs: e.feature_inputs, weights, hasBasis: WL.hasFeatureWeights(weights),
  interest: false, cash: false, personalFactors: [], eligibilityFactors: [], ...extra,
});

// 1. 신규 유저: 가중치 없음 → 배지 근거 없음, 기본 정렬은 경품 큰 순
{
  const { weights } = WL.replayWeights({}, WL.DEFAULT_SETTINGS);
  ok("신규 유저 가중치 비어 있음", Object.keys(weights).length === 0);
  ok("신규 유저 일치율 근거 없음(배지 없음)", score(events[0], weights).hasBasis === false);
  const byPrize = [...events].sort((a, b) =>
    (b.max_prize_value_krw || 0) - (a.max_prize_value_krw || 0));
  ok("신규 유저 기본 정렬 경품 큰 순", byPrize[0].max_prize_value_krw >= byPrize[1].max_prize_value_krw);
}

// 2. 분류 후 가중치·일치율 변화, '내 취향 순' 정렬
{
  const joined = events.find((e) => e.feature_inputs.some((i) => i.key === "visit:not_required")
    && e.feature_inputs.some((i) => i.key === "additional_spend:none"));
  const disliked = events.find((e) => e.feature_inputs.some((i) => i.key === "visit:required"));
  const classifications = {
    [joined.dedupe_key]: { state: "joined", inputs: joined.feature_inputs, order: 1 },
    [disliked.dedupe_key]: { state: "not_interested", inputs: disliked.feature_inputs, order: 2 },
  };
  const { weights, learned } = WL.replayWeights(classifications, WL.DEFAULT_SETTINGS);
  ok("분류 2건 학습됨", learned === 2 && WL.hasFeatureWeights(weights));
  ok("참여완료 특성은 양수 쪽", weights["visit:not_required"] > weights["visit:required"]);
  const similar = events.find((e) => e.dedupe_key !== joined.dedupe_key
    && e.feature_inputs.some((i) => i.key === "visit:not_required")
    && e.feature_inputs.some((i) => i.key === "additional_spend:none"));
  ok("비슷한 이벤트 일치율이 방문필수보다 높음",
    score(similar, weights).pct > score(disliked, weights).pct);
  const list = events.map((e) => ({ e, t: score(e, weights) })).sort(WL.compareTaste);
  ok("내 취향 순 정렬은 일치율 내림차순",
    list.every((x, i) => i === 0 || list[i - 1].t.pct >= x.t.pct));
  // 분류 취소 = 스냅샷 제거 후 재생하면 원래대로
  delete classifications[joined.dedupe_key];
  delete classifications[disliked.dedupe_key];
  ok("분류 취소하면 가중치 사라짐",
    Object.keys(WL.replayWeights(classifications, WL.DEFAULT_SETTINGS).weights).length === 0);
}

// 3. 판단불가·빈 특성 건너뜀, 참여불가 학습 제외
{
  const unknownTop = events.find((e) => e.features?.top_value === "판단불가");
  ok("판단불가 최고가액은 입력 없음",
    unknownTop && !unknownTop.feature_inputs.some((i) => i.key.startsWith("top_value:")));
  const { weights, withoutFeatures } = WL.replayWeights({
    a: { state: "joined", inputs: unknownTop.feature_inputs, order: 1 },
    b: { state: "joined", inputs: [], order: 2 },
    c: { state: "joined", inputs: [{ key: "top_value:판단불가", value: 1 }], order: 3 },
  }, WL.DEFAULT_SETTINGS);
  ok("판단불가 구간 가중치 안 생김",
    !Object.keys(weights).some((k) => k.startsWith("top_value:")));
  ok("빈 입력 분류는 건너뜀", withoutFeatures === 2);
  const base = { x: { state: "joined", inputs: events[0].feature_inputs, order: 1 } };
  const withCannot = { ...base,
    y: { state: "cannot_join", inputs: events[1].feature_inputs, order: 2 } };
  assert.deepStrictEqual(
    WL.replayWeights(withCannot, WL.DEFAULT_SETTINGS).weights,
    WL.replayWeights(base, WL.DEFAULT_SETTINGS).weights);
  ok("참여불가는 가중치를 바꾸지 않음", true);
}

// 4. 최고가액 구간 6개가 따로 학습됨
{
  const brackets = ["lt_10", "10_50", "50_100", "100_500", "500_1000", "gte_1000"];
  ok("최고가액 구간 키 6개 모두 유효",
    brackets.every((b) => WL.WEIGHT_KEYS.has(`top_value:${b}`)));
  const classifications = {};
  brackets.forEach((b, i) => {
    classifications[`e${i}`] = {
      state: b === "100_500" ? "joined" : "not_interested",
      inputs: [{ key: `top_value:${b}`, value: 1 }], order: i + 1,
    };
  });
  const { weights } = WL.replayWeights(classifications, WL.DEFAULT_SETTINGS);
  ok("100~500만원 구간만 양수", weights["top_value:100_500"] > 0
    && brackets.filter((b) => b !== "100_500")
      .every((b) => weights[`top_value:${b}`] < 0));
  const inBracket = { feature_inputs: [{ key: "top_value:100_500", value: 1 }] };
  const below = { feature_inputs: [{ key: "top_value:lt_10", value: 1 }] };
  ok("구간별 일치율 차이 반영", score(inBracket, weights).pct > score(below, weights).pct);
  // 추가 지출 지출발생+수단변경 동시 입력도 둘 다 학습
  const both = events.find((e) => e.feature_inputs.filter(
    (i) => i.key.startsWith("additional_spend:")).length === 2);
  const w2 = WL.replayWeights(
    { z: { state: "not_interested", inputs: both.feature_inputs, order: 1 } },
    WL.DEFAULT_SETTINGS).weights;
  ok("추가 지출 2개 입력 모두 가중치 생김",
    w2["additional_spend:extra"] < 0 && w2["additional_spend:substitute"] < 0);
}

// 5. 고민중 강도, 설정 변경 반영, 관심·주관식·자격 제한 합성
{
  const input = [{ key: "guaranteed:yes", value: 1 }];
  const joinedW = WL.replayWeights(
    { a: { state: "joined", inputs: input, order: 1 } }, WL.DEFAULT_SETTINGS).weights;
  // 고민중 목표값 0.5는 중립 예측과 같아 첫 분류로는 안 움직인다.
  // 음수 가중치가 있는 상태에서 고민중이 참여완료보다 약하게 되돌리는지 본다.
  const prior = { p: { state: "not_interested", inputs: input, order: 1 } };
  const thinkingW = WL.replayWeights(
    { ...prior, a: { state: "thinking", inputs: input, order: 2 } },
    WL.DEFAULT_SETTINGS).weights;
  const joinedAfterW = WL.replayWeights(
    { ...prior, a: { state: "joined", inputs: input, order: 2 } },
    WL.DEFAULT_SETTINGS).weights;
  ok("고민중은 참여완료보다 약하게 학습",
    thinkingW["guaranteed:yes"] > WL.replayWeights(prior, WL.DEFAULT_SETTINGS)
      .weights["guaranteed:yes"]
    && thinkingW["guaranteed:yes"] < joinedAfterW["guaranteed:yes"]);
  const faster = { ...WL.DEFAULT_SETTINGS, base_learning_rate: 1.5 };
  const fasterW = WL.replayWeights(
    { a: { state: "joined", inputs: input, order: 1 } }, faster).weights;
  ok("관리자 설정(학습률) 바꾸면 가중치 달라짐",
    fasterW["guaranteed:yes"] > joinedW["guaranteed:yes"]);
  ok("범위 밖 설정은 거부", WL.validateSettings({ ...WL.DEFAULT_SETTINGS, weight_cap: 99 }) === null);
  const e = { feature_inputs: input };
  const plain = score(e, joinedW).pct;
  ok("관심 경품 가점 유지", score(e, joinedW, { interest: true }).pct > plain);
  ok("주관식 개인 특징 가점 유지",
    score(e, joinedW, { personalFactors: [{ label: "x", delta: 8 }] }).pct > plain);
  const penalized = score(e, joinedW, {
    eligibilityFactors: [{ label: "자격 제한: a", delta: -30 },
                         { label: "자격 제한: b", delta: -30 }],
  }).pct;
  ok("자격 제한 감점은 최대 20점", plain - penalized <= 20 && penalized < plain);
}

// 6. 관리자 DB 대조: 같은 이력·설정 재생 = member_feature_weights
{
  const dbPath = new URL("../../ts-spaces/ibenteu-db-gwanrija/app.db", import.meta.url).pathname;
  if (existsSync(dbPath)) {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const settingsRow = db.prepare(
      "SELECT value FROM app_settings WHERE key='weight_learning_settings_v1'").get();
    const adminSettings = JSON.parse(settingsRow.value).settings;
    assert.deepStrictEqual(adminSettings, WL.DEFAULT_SETTINGS);
    ok("기본 설정 = 관리자 DB 현재 설정", true);
    const history = db.prepare(
      "SELECT event_key,state,feature_snapshot,first_seen_at FROM member_classification_history ORDER BY first_seen_at,id").all();
    const classifications = {};
    history.forEach((row, i) => {
      classifications[row.event_key] = {
        state: row.state,
        inputs: JSON.parse(row.feature_snapshot).inputs,
        order: Number(row.first_seen_at) * 1000 + i,
      };
    });
    const { weights } = WL.replayWeights(classifications, adminSettings);
    const stored = Object.fromEntries(db.prepare(
      "SELECT weight_key,value FROM member_feature_weights").all()
      .map((r) => [r.weight_key, r.value]));
    const keys = new Set([...Object.keys(weights), ...Object.keys(stored)]);
    const maxDiff = Math.max(...[...keys].map(
      (k) => Math.abs((weights[k] || 0) - (stored[k] || 0))));
    ok(`관리자 가중치와 재생 결과 일치 (최대 차이 ${maxDiff.toExponential(2)})`, maxDiff < 1e-9);
    db.close();
  } else {
    console.log("skip - 관리자 DB 없음");
  }
}

// 7. app.js 통합: 신규 프로필 → 분류 → 배지 근거·스냅샷 저장
function elementStub() {
  return {
    value: "", checked: false, hidden: false, innerHTML: "", textContent: "",
    style: {}, dataset: {}, classList: { add() {}, remove() {}, toggle: () => false, contains: () => false },
    querySelectorAll: () => [], querySelector: () => elementStub(),
    addEventListener() {}, setAttribute() {}, focus() {},
    get parentElement() { return elementStub(); }, closest: () => null,
  };
}
async function loadApp({ profile = null, seedItems = null, settings = null } = {}) {
  const store = {};
  if (profile) store["event-service-v1"] = JSON.stringify(profile);
  const elements = {};
  const ctx = {
    console, URL, Date, JSON, Math, Set, Map, Promise, CustomEvent: class {},
    setTimeout, clearTimeout, requestAnimationFrame: (fn) => fn(),
    localStorage: {
      getItem: (k) => store[k] ?? null,
      setItem: (k, v) => { store[k] = String(v); },
    },
    navigator: { storage: { persist() {} } },
    document: {
      getElementById: (id) => (elements[id] ??= elementStub()),
      querySelectorAll: () => [], querySelector: () => elementStub(),
      addEventListener() {},
    },
    fetch: async (url) => {
      if (String(url).includes("events.json"))
        return { ok: true, json: async () => data };
      if (String(url).includes("/api/weight-settings"))
        return { ok: true, json: async () => ({ settings: settings || WL.DEFAULT_SETTINGS }) };
      if (String(url).includes("/api/me/history-seed"))
        return seedItems
          ? { ok: true, json: async () => ({ items: seedItems }) }
          : { ok: false, json: async () => ({}) };
      return { ok: false, json: async () => null };
    },
  };
  ctx.window = ctx; ctx.self = ctx; ctx.globalThis = ctx;
  ctx.addEventListener = () => {}; ctx.dispatchEvent = () => {};
  vm.createContext(ctx);
  vm.runInContext(readFileSync(new URL("../public/weight-learning.js", import.meta.url), "utf8"), ctx);
  vm.runInContext(readFileSync(new URL("../public/app.js", import.meta.url), "utf8"), ctx);
  await new Promise((r) => setTimeout(r, 30));
  return { ctx, store };
}
{
  const { ctx, store } = await loadApp();
  ok("app 신규 유저 배지 근거 없음", ctx.hasTasteBasis() === false
    && ctx.tasteScore(events[0]).hasBasis === false);
  const target = events.find((e) => e.feature_inputs.length >= 10);
  ctx.applyClassification(target, "joined");
  ctx.save();
  const saved = JSON.parse(store["event-service-v1"]);
  ok("분류 시 feature_inputs 스냅샷 저장",
    saved.learning.classifications[target.dedupe_key].inputs.length
      === WL.validInputs(target.feature_inputs).length);
  ok("분류 후 배지 근거 생김", ctx.hasTasteBasis() === true);
  ctx.applyClassification(target, "cannot_join");
  ctx.save();
  const saved2 = JSON.parse(store["event-service-v1"]);
  ok("참여불가로 바꾸면 가중치 근거 사라짐(자격 태그만 남음)",
    WL.hasFeatureWeights(WL.replayWeights(
      saved2.learning.classifications, WL.DEFAULT_SETTINGS).weights) === false);
}
{
  // 옛 프로필(version 1 가중치) 마이그레이션: 상태는 유지, 입력 채움
  const e1 = events[0], e2 = events[1];
  const legacy = {
    states: { [e1.dedupe_key]: "not_interested", [e2.dedupe_key]: "cannot_join" },
    joinedCards: {}, interests: [], tasteText: "",
    cash: { enabled: false, min: 1000000, cats: ["cash", "gift_card"] },
    learning: { version: 1, weights: { spend: { score: -1, evidence: 1 } },
      eligibility: {}, tasteAutoText: "", personalFeatures: [],
      snapshots: { [e2.dedupe_key]: { state: "cannot_join",
        eligibilityTags: ["테스트자격"], contributions: {}, evidence: {},
        classifiedAt: "2026-12-30T00:00:00.000Z" } } },
  };
  const { ctx, store } = await loadApp({ profile: legacy });
  const saved = JSON.parse(store["event-service-v1"]);
  ok("옛 프로필 스냅샷에 feature_inputs 채워짐",
    saved.learning.classifications[e1.dedupe_key].inputs.length > 0);
  ok("옛 canonical 가중치는 버려짐", !("weights" in saved.learning));
  ok("참여불가 자격 태그 유지",
    saved.learning.classifications[e2.dedupe_key].eligibilityTags.includes("테스트자격"));
  ok("마이그레이션 후 가중치 근거 있음", ctx.hasTasteBasis() === true);
}
{
  // 빈 프로필 + 관리자 이력 시드: 목록에 없는 기존 분류까지 반영
  const seedItems = [{
    event_key: "past-event-not-in-list", state: "joined",
    inputs: [{ key: "top_value:100_500", value: 1 },
             { key: "visit:not_required", value: 1 }],
    first_seen_at: 1798552136028,
  }];
  const { ctx, store } = await loadApp({ seedItems });
  const saved = JSON.parse(store["event-service-v1"]);
  ok("시드 병합으로 기존 분류 상태·스냅샷 반영",
    saved.states["past-event-not-in-list"] === "joined"
    && saved.learning.classifications["past-event-not-in-list"].inputs.length === 2
    && Boolean(saved.learning.historySeededAt));
  ok("시드만으로 배지 근거 생김", ctx.hasTasteBasis() === true);
  const inBracket = events.find((e) => e.feature_inputs.some(
    (i) => i.key === "top_value:100_500"));
  ok("시드 가중치가 일치율에 반영", ctx.tasteScore(inBracket).pct > 50);
}

console.log(`\n전부 통과 (${passed}개)`);
