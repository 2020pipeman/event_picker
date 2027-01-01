// 사용자 상태는 localStorage에 저장하고, 로그인하면 분류는 이벤트
// 단위로, 설정은 분리해 서버와 동기화한다(auth.js). 특성 11개 가중치는 저장하지 않고 분류 스냅샷
// (learning.classifications)을 weight-learning.js 규칙으로 재생해 만든다.
const WL = window.RudolppuWeights;
const LS_KEY = "event-service-v1";
const LS_BACKUP_KEY = "event-service-v1-backup";
const TABS = [["pending","검토 대기"],["joined","참여 완료"],["thinking","고민중"],
              ["not_interested","안땡김"],["cannot_join","참여 불가"]];
const CASH_CATS = [["cash","현금"],["gift_card","상품권"],["points","포인트"],["cashback","캐시백"]];
let events = [];
let publicEvents = [];
// 서버 참여완료 기록으로 만든 최소 카드(스냅샷 없는 기존 참여완료 마이그레이션).
let serverJoinedCards = {};
let ui = { tab: "pending", search: "", sort: "taste", interestOnly: false, cashEditorOpen: false, addingInterest: false, settingsRendered: false, expandedPrizes: new Set() };
let me = load();
let settingsDraft = null;
// 가중치 학습 설정: 기본값은 관리자 DB 현재 값과 같고, 로드 뒤
// /api/weight-settings에서 관리자 설정을 받아 교체한다.
let weightSettings = { ...WL.DEFAULT_SETTINGS };
let featureWeights = {};
recomputeLearning();
ui.sort = hasTasteBasis() ? "taste" : "prize";
function emptyLearning() {
  // classifications: { [eventId]: { state, inputs, eligibilityTags, order } }
  // inputs는 분류 당시 feature_inputs 스냅샷이라 이벤트가 목록에서
  // 사라져도 가중치 재생에 남는다. eligibility는 classifications에서
  // 파생해 다시 계산하므로 저장본은 캐시일 뿐이다.
  return { version: 2, classifications: {}, eligibility: {}, tasteAutoText: "",
           personalFeatures: [], historySeededAt: null };
}
function normalizeProfile(saved) {
  const base = fresh();
  if (!saved || typeof saved !== "object") return base;
  saved.states = saved.states && typeof saved.states === "object" ? saved.states : {};
  // 기기 간 병합용 분류 메타: { [eventId]: { state, updatedAt } }.
  // state가 null이면 분류 해제(tombstone)라 다른 기기에서도 사라진다.
  // 메타 없는 기존 분류는 updatedAt 0으로 둬 첫 병합 때 합집합이 된다.
  const rawMeta = saved.stateMeta && typeof saved.stateMeta === "object" ? saved.stateMeta : {};
  saved.stateMeta = {};
  for (const [id, row] of Object.entries(rawMeta)) {
    if (!row || typeof row !== "object") continue;
    saved.stateMeta[id] = { state: row.state ? String(row.state) : null,
                            updatedAt: Number(row.updatedAt) || 0 };
  }
  for (const [id, state] of Object.entries(saved.states)) {
    if (!saved.stateMeta[id]) saved.stateMeta[id] = { state: String(state), updatedAt: 0 };
  }
  saved.settingsUpdatedAt = Number(saved.settingsUpdatedAt) || 0;
  // 참여완료 카드 스냅샷: 공개 목록에서 빠진 마감 지난 이벤트를 본인의
  // 참여완료 탭에만 보여주기 위해 카드 객체를 프로필에 함께 저장한다.
  saved.joinedCards = saved.joinedCards && typeof saved.joinedCards === "object"
    ? saved.joinedCards : {};
  saved.interests = Array.isArray(saved.interests) ? saved.interests.filter((i) => typeof i === "string" && i) : [];
  if (typeof saved.tasteText !== "string") saved.tasteText = "";
  saved.cash = saved.cash && typeof saved.cash === "object" ? saved.cash : base.cash;
  saved.cash.enabled = Boolean(saved.cash.enabled);
  saved.cash.min = Number(saved.cash.min) || null;
  saved.cash.cats = Array.isArray(saved.cash.cats) ? saved.cash.cats : base.cash.cats;
  const rawLearning = saved.learning && typeof saved.learning === "object" ? saved.learning : {};
  const learning = emptyLearning();
  // 옛 형식(version 1)의 canonical 특징 가중치(weights·snapshots 기여분)는
  // 특성 11개 가중치와 같은 내용을 두 번 세므로 버린다. 분류 상태(states)와
  // 참여불가 자격 태그는 ensureClassificationSnapshots가 스냅샷으로 옮긴다.
  learning.legacySnapshots = rawLearning.snapshots && typeof rawLearning.snapshots === "object"
    ? rawLearning.snapshots : {};
  const classifications = rawLearning.classifications
    && typeof rawLearning.classifications === "object" ? rawLearning.classifications : {};
  for (const [id, row] of Object.entries(classifications)) {
    if (!row || typeof row !== "object" || !row.state) continue;
    learning.classifications[id] = {
      state: String(row.state),
      inputs: WL.validInputs(row.inputs),
      eligibilityTags: Array.isArray(row.eligibilityTags)
        ? row.eligibilityTags.filter((t) => typeof t === "string" && t) : [],
      order: Number(row.order) || 0,
    };
  }
  learning.eligibility = rawLearning.eligibility && typeof rawLearning.eligibility === "object"
    ? rawLearning.eligibility : {};
  if (typeof rawLearning.tasteAutoText === "string") learning.tasteAutoText = rawLearning.tasteAutoText;
  learning.personalFeatures = Array.isArray(rawLearning.personalFeatures)
    ? rawLearning.personalFeatures.filter((f) => f && f.key && f.label
        && Array.isArray(f.keywords) && f.keywords.length)
    : [];
  learning.historySeededAt = rawLearning.historySeededAt || null;
  saved.learning = learning;
  return saved;
}
function load() {
  // 배포는 localStorage를 지우지 않는다. 다만 본 키가 비었거나 깨졌을 때
  // 빈 프로필로 시작해 다음 save()가 기존 값을 덮어쓰지 않도록 백업에서 복원한다.
  for (const key of [LS_KEY, LS_BACKUP_KEY]) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      const saved = JSON.parse(raw);
      if (saved && typeof saved === "object") return normalizeProfile(saved);
    } catch { /* 다음 키로 복원 시도 */ }
  }
  return fresh();
}
function fresh() {
  return { states: {}, stateMeta: {}, settingsUpdatedAt: 0, joinedCards: {}, interests: [], tasteText: "", learning: emptyLearning(),
           cash: { enabled: false, min: 1000000, cats: ["cash","gift_card"] } };
}
function save() {
  const raw = JSON.stringify(me);
  try { localStorage.setItem(LS_KEY, raw); } catch { /* 백업만이라도 시도 */ }
  try { localStorage.setItem(LS_BACKUP_KEY, raw); } catch { /* 저장 공간 부족 등 */ }
  // 분류·설정 변경 즉시 서버 동기화를 트리거한다(auth.js가 로그인 상태에서 전송).
  try { window.dispatchEvent(new CustomEvent("rudolppu-profile-saved")); } catch { /* 무시 */ }
}
// 다른 탭(배포 전후로 열린 탭 포함)에서 저장하면 이 탭의 낡은 프로필이
// 다음 분류 저장 때 취향 문장을 덮어쓰지 않도록 최신 값을 받아온다.
window.addEventListener("storage", (ev) => {
  if (ev.key !== LS_KEY || !ev.newValue) return;
  try {
    const saved = JSON.parse(ev.newValue);
    if (saved && typeof saved === "object") {
      me = normalizeProfile(saved);
      recomputeLearning();
      if (typeof rebuildEvents === "function" && publicEvents.length) rebuildEvents();
      if (typeof render === "function" && events.length) render();
    }
  } catch { /* 깨진 값은 무시 */ }
});
// 분류 변경은 로컬 큐에 남기고 auth.js가 이벤트 단위로 서버에 보낸다.
// 오프라인·전송 실패 시 큐에 남아 다음 동기화 때 재전송된다.
const LS_QUEUE_KEY = "rudolppu-classification-queue";
function queueClassification(id) {
  const meta = me.stateMeta[id];
  if (!meta) return;
  const change = { event_id: id, state: meta.state, updatedAt: meta.updatedAt,
    card: meta.state === "joined" ? (me.joinedCards[id] || null) : null,
    snapshot: me.learning.classifications[id] || null };
  try {
    const queue = JSON.parse(localStorage.getItem(LS_QUEUE_KEY) || "[]")
      .filter((c) => c.event_id !== id);
    queue.push(change);
    localStorage.setItem(LS_QUEUE_KEY, JSON.stringify(queue));
  } catch { /* 큐 저장 실패 시에도 화면 반영은 유지 */ }
  try { window.dispatchEvent(new CustomEvent("rudolppu-classification-changed", { detail: change })); } catch { /* 무시 */ }
}
// 서버 병합 결과(auth.js가 localStorage에 쓴 뒤 알림)를 새로고침 없이
// 화면에 반영한다. 여기서 save()를 부르면 동기화가 다시 돌아 루프가
// 되므로 메모리 프로필만 교체한다.
window.addEventListener("rudolppu-profile-merged", (ev) => {
  const saved = ev.detail;
  if (!saved || typeof saved !== "object") return;
  me = normalizeProfile(saved);
  recomputeLearning();
  if (publicEvents.length) { ensureClassificationSnapshots(); rebuildEvents(); }
  if (events.length) render();
});
// 브라우저가 저장소를 임의로 비우는 경우를 줄인다(지원 브라우저만).
try { navigator.storage?.persist?.(); } catch { /* 미지원 무시 */ }
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c]));
const won = (n) => n ? Number(n).toLocaleString("ko-KR") + "원" : "";
const formatAmount = (v) => {
  const digits = String(v ?? "").replace(/\D/g, "").replace(/^0+(?=\d)/, "");
  return digits ? Number(digits).toLocaleString("ko-KR") : "";
};
const parseAmount = (v) => Number(String(v ?? "").replace(/\D/g, "")) || null;

// 주최측 로고: official_url 도메인의 파비콘을 쓴다. 다만 인스타그램·유튜브 같은
// 플랫폼 도메인은 주최측이 아니라 플랫폼 로고가 나오므로 이니셜 아바타로 대체한다.
const PLATFORM_HOSTS = ["instagram.com", "facebook.com", "fb.com", "youtube.com",
  "youtu.be", "threads.com", "threads.net", "x.com", "twitter.com", "tiktok.com",
  "daangn.com", "naver.com", "kakao.com", "google.com", "goo.gl", "forms.gle",
  "linktr.ee", "litt.ly", "bit.ly", "cafe24.com", "imweb.me", "sixshop.com",
  "wixsite.com", "notion.site", "typeform.com"];
const KR_SECOND_LEVEL = new Set(["co.kr", "or.kr", "go.kr", "ac.kr", "ne.kr",
  "re.kr", "pe.kr", "hs.kr", "ms.kr", "es.kr", "sc.kr", "kg.kr", "seoul.kr",
  "busan.kr", "daegu.kr", "incheon.kr", "gwangju.kr", "daejeon.kr", "ulsan.kr",
  "gyeonggi.kr", "gangwon.kr", "chungbuk.kr", "chungnam.kr", "jeonbuk.kr",
  "jeonnam.kr", "gyeongbuk.kr", "gyeongnam.kr", "jeju.kr", "sejong.kr"]);
function logoDomain(officialUrl) {
  let host = "";
  try { host = new URL(officialUrl).hostname.toLowerCase(); } catch { return ""; }
  if (!host || (host !== "pay.naver.com" && PLATFORM_HOSTS.some((p) => host === p || host.endsWith("." + p)))) return "";
  const parts = host.split(".").filter(Boolean);
  if (parts.length <= 2) return host;
  // blog.kbsec.com, m.megastudy.net처럼 서브도메인은 상위 도메인 로고를 쓴다.
  return KR_SECOND_LEVEL.has(parts.slice(-2).join("."))
    ? parts.slice(-3).join(".") : parts.slice(-2).join(".");
}
function organizerLogo(e) {
  const name = String(e.organizer || "").trim();
  const initial = (Array.from(name.replace(/^\([^)]*\)\s*/, "").replace(/^\[[^\]]*\]\s*/, "")
    .replace(/^[^0-9A-Za-z가-힣]+/, ""))[0] || "?").toUpperCase();
  let hash = 0;
  for (const ch of name) hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
  // logo_url이 있으면 그 파일을 그대로 쓴다. 없으면 logo_domain(주최사 공식
  // 도메인)의 파비콘을 쓰되, www·서브도메인을 떼면 Google 파비콘이 없는
  // 도메인이 많아(예: emart.com은 없고 www.emart.com은 있음) 전체 호스트 →
  // www 호스트 → 상위 도메인 순으로 시도한다. 캠페인·플랫폼 도메인은
  // logoDomain이 걸러 이니셜 아바타로 대체한다.
  let img = "";
  if (e.logo_url) {
    img = `<img src="${esc(e.logo_url)}" alt="" loading="lazy" referrerpolicy="no-referrer" onload="this.classList.add('is-loaded')" onerror="this.remove()">`;
  } else {
    const rawHost = (() => {
      try { return new URL(e.logo_domain ? 'https://' + e.logo_domain : e.official_url).hostname.toLowerCase(); }
      catch { return ""; }
    })();
    const registrable = logoDomain(e.logo_domain ? 'https://' + e.logo_domain : e.official_url);
    const candidates = [...new Set([rawHost, rawHost && !rawHost.startsWith("www.") ? "www." + rawHost : "", registrable]
      .filter((h) => h && logoDomain('https://' + h)))];
    if (candidates.length) {
      const urls = candidates.map((h) => `https://www.google.com/s2/favicons?domain=${encodeURIComponent(h)}&sz=128`);
      img = `<img src="${urls[0]}" data-fallbacks="${esc(urls.slice(1).join("|"))}" alt="" loading="lazy" referrerpolicy="no-referrer" onload="if(this.naturalWidth<=16){var f=(this.dataset.fallbacks||'').split('|').filter(Boolean);if(f.length){this.dataset.fallbacks=f.slice(1).join('|');this.src=f[0];}else this.remove();}else this.classList.add('is-loaded')" onerror="var f=(this.dataset.fallbacks||'').split('|').filter(Boolean);if(f.length){this.dataset.fallbacks=f.slice(1).join('|');this.src=f[0];}else this.remove();">`;
    }
  }
  return `<span class="organizer-logo" style="--logo-hue:${hash % 360}" aria-hidden="true"><span class="organizer-initial">${esc(initial)}</span>${img}</span>`;
}

function hasInterestSetting() {
  return me.interests.length > 0 || me.cash.enabled;
}
let toastTimer = null;
function showToast(message) {
  const toast = $("toast");
  toast.textContent = message;
  toast.hidden = false;
  requestAnimationFrame(() => toast.classList.add("show"));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.classList.remove("show");
    toast.hidden = true;
  }, 1000);
}
function interestMatch(e) {
  return e.prizes.some((p) => me.interests.some((i) => i && p.prize_name.includes(i)));
}
function cashMatch(e) {
  if (!me.cash.enabled || !me.cash.min) return false;
  // 현금성 매칭은 액면가와 경품명 명시 금액으로만 판정한다. 추정가·할인 제외.
  return e.prizes.some((p) => {
    if (!me.cash.cats.includes(p.prize_type)) return false;
    if (/할인|쿠폰|바우처|식사권/.test(p.prize_name)) return false;
    const named = Number((p.prize_name.match(/([0-9,]+)\s*만원/) || [])[1]?.replace(/,/g, "")) * 10000;
    return (p.face_value_krw || named || 0) >= me.cash.min;
  });
}
// 분류 누적 학습: 이벤트가 목록에서 사라져도 분류 당시 feature_inputs
// 스냅샷이 사용자 프로필에 남아 가중치 재생에 쓰인다. 참여 불가는
// 취향이 아니라 자격 제한으로 분리한다.
const personalFeatureCache = new Map();
// 새 특징 자동 추가: 내 취향 문장에서 기존 고정 특징으로 설명되지 않는
// 관점을 개인 특징으로 만들어 프로필에 저장한다. 이후 이벤트 텍스트에
// 해당 키워드가 있으면 일치율 근거와 분류 누적 학습에 함께 반영된다.
const KNOWN_FEATURE_TOKENS = new Set([
  "온라인", "짧게", "끝나는", "추가", "지출", "자산", "이동", "잔고", "유지", "신규", "계좌",
  "카드", "발급", "공개", "sns", "게시", "오프라인", "방문", "친구", "초대", "공유", "댓글",
  "팔로우", "구독", "퀴즈", "설문", "투표", "구매", "결제", "앱", "설치", "회원가입", "가입",
  "인증", "제출", "반복", "개인정보", "금융", "경품", "이벤트", "참여", "선호", "관심", "부담",
  "현금", "상품권", "포인트", "캐시백", "실물", "여행", "기타", "자격", "제한", "분류", "완료",
  "고민중", "안땡김", "불가", "있을", "수", "있어요", "없어요", "관련", "경우", "정도", "방식",
  "것", "때", "등", "및", "또는", "그리고", "하지만", "너무", "정말", "조금", "많이", "자주",
  "항상", "기본", "기본적으로", "대체로", "주로", "특히", "가능하면", "되도록", "원해요",
  "좋아요", "싫어요", "선호해요", "피하고", "싶어요", "하고", "싶다", "좋다", "싫다", "피한다",
  "좋아", "끝나", "부담스러울", "어려워요", "어렵다", "힘들어요", "귀찮아요", "불편해요", "제외", "말고",
  // 특성 11개 명칭·선택지: 자동 생성 취향 문장에 들어가는 말이라 개인
  // 특징으로 다시 뽑히면 특성 가중치와 이중 계산된다.
  "최고가액", "전원지급", "반복필수", "반복가능", "반복불가", "지출발생", "수단변경",
  "묶이는", "방문필수", "게시물작성", "초대필수", "확률상승", "상승가능", "신규가입필수",
  "신규필수", "타사이동필수", "이동필수", "필수아님", "불필요", "만원", "미만", "이상",
]);
const TASTE_NEGATIVE_RE = /(싫|피하|부담|어렵|힘들|귀찮|불편|제외|말고|안\s*하|하지\s*않|없으면|없는\s*(것|참여|이벤트)|원하지\s*않|불가|못\s*하|안\s*됨|해당\s*없)/;
const TASTE_POSITIVE_RE = /(좋|선호|관심|원해|하고\s*싶|즐기|자주|많이)/;
function cleanTasteToken(token) {
  let t = String(token || "").toLowerCase().replace(/^[^0-9a-z가-힣]+|[^0-9a-z가-힣]+$/g, "");
  t = t.replace(/(을|를|이|가|은|는|에|에서|으로|로|와|과|도|만|의|에게|한테|부터|까지)$/, "");
  t = t.replace(/(해요|합니다|했어요|이에요|예요|입니다|싶어요|좋아요|싫어요|선호해요)$/, "");
  return t;
}
function extractPersonalFeatures(text) {
  const found = new Map();
  const sentences = String(text || "").split(/[\n.!?。;]+/).map((s) => s.trim()).filter(Boolean);
  sentences.forEach((sentence) => {
    const polarity = TASTE_NEGATIVE_RE.test(sentence) ? -1
      : TASTE_POSITIVE_RE.test(sentence) ? 1 : 0;
    if (!polarity) return;
    const quoted = [...sentence.matchAll(/['"“]([^'"”]{2,30})['"”]/g)].map((m) => m[1].trim());
    const tokens = quoted.length ? quoted
      : sentence.split(/[\s,·/()[\]]+/).map(cleanTasteToken);
    tokens.forEach((raw) => {
      const token = cleanTasteToken(raw);
      if (token.length < 2 || KNOWN_FEATURE_TOKENS.has(token)) return;
      if (/^\d+$/.test(token)) return;
      const key = `personal:${token}`;
      if (!found.has(key)) {
        found.set(key, { key, label: token, keywords: [token], polarity,
                         source: "tasteText" });
      }
    });
  });
  return [...found.values()];
}
function syncPersonalFeatures(text = me.tasteText) {
  const next = extractPersonalFeatures(text);
  const before = JSON.stringify(me.learning.personalFeatures || []);
  const now = new Date().toISOString();
  const previous = new Map((me.learning.personalFeatures || []).map((f) => [f.key, f]));
  me.learning.personalFeatures = next.map((f) => ({
    ...f,
    createdAt: previous.get(f.key)?.createdAt || now,
    updatedAt: now,
  }));
  if (JSON.stringify(me.learning.personalFeatures) !== before) personalFeatureCache.clear();
  return me.learning.personalFeatures;
}
function eventSearchText(e) {
  return [e.organizer, e.title, e.category, e.eligibility_summary,
    ...(e.participation_summary || []), ...(e.prerequisite_tags || []),
    ...(e.conditions || []).flatMap((c) => [c.title, c.description]),
    ...(e.prizes || []).map((p) => p.prize_name),
    ...(e.feature_candidates || []).flatMap((f) => [f.label, ...(f.keywords || [])]),
  ].filter(Boolean).join(" ").toLowerCase();
}
// 주관식 취향에서 뽑은 개인 특징 중 이 이벤트 텍스트에 나타나는 것만.
// 특성 11개에 없는 관점이라 일치율에 따로 더한다(가중치 학습 대상은 아님).
function personalFeaturesForEvent(e) {
  const personal = me.learning.personalFeatures || [];
  if (!personal.length) return [];
  if (personalFeatureCache.has(e.dedupe_key)) return personalFeatureCache.get(e.dedupe_key);
  const haystack = eventSearchText(e);
  const found = personal.filter((feature) =>
    (feature.keywords || []).some((k) => k && haystack.includes(String(k).toLowerCase())));
  personalFeatureCache.set(e.dedupe_key, found);
  return found;
}
// 분류 스냅샷 전체를 재생해 특성 가중치와 자격 제한 누적을 다시 만든다.
// 가중치 계산은 weight-learning.js 한곳에서만 한다.
function recomputeLearning() {
  featureWeights = WL.replayWeights(me.learning.classifications, weightSettings).weights;
  const eligibility = {};
  Object.values(me.learning.classifications).forEach((row) => {
    if (row.state !== "cannot_join") return;
    (row.eligibilityTags || []).forEach((tag) => {
      const item = eligibility[tag] || { label: tag, count: 0 };
      item.count += 1;
      eligibility[tag] = item;
    });
  });
  me.learning.eligibility = eligibility;
}
function applyClassification(e, nextState) {
  if (!e?.dedupe_key) return;
  const id = e.dedupe_key;
  // 병합 기준 시각. 해제도 tombstone으로 남겨 다른 기기에 전파한다.
  me.stateMeta[id] = { state: nextState || null, updatedAt: Date.now() };
  if (!nextState) {
    delete me.states[id];
    delete me.joinedCards[id];
    delete me.learning.classifications[id];
    recomputeLearning();
    return;
  }
  me.states[id] = nextState;
  // 참여완료면 카드 스냅샷을 남기고, 다른 분류로 바꾸면 스냅샷을 지운다.
  // 공개 목록에서 빠진 뒤에도 본인 참여완료 탭에만 보이게 하기 위함이다.
  if (nextState === "joined") {
    const card = { ...e };
    delete card._joinedOnly;
    me.joinedCards[id] = card;
  } else {
    delete me.joinedCards[id];
  }
  const previous = me.learning.classifications[id];
  me.learning.classifications[id] = {
    state: nextState,
    // 판단불가·빈 특성은 feature_inputs에 없어 학습에서 건너뛴다.
    inputs: WL.validInputs(e.feature_inputs),
    eligibilityTags: nextState === "cannot_join"
      ? [...new Set(e.prerequisite_tags || [])] : [],
    // 재생 순서는 처음 분류한 시각 기준(관리자 이력 first_seen_at과 동일).
    order: previous?.order || Date.now(),
  };
  recomputeLearning();
}
// 기존 분류(states)에 스냅샷이 없으면 지금 목록·참여완료 카드의
// feature_inputs로 채운다. 목록에서 사라진 이벤트는 입력 없이 남겨
// 학습에서 건너뛰고, 관리자 이력 시드(mergeHistorySeed)가 채운다.
function ensureClassificationSnapshots() {
  let changed = false;
  const legacy = me.learning.legacySnapshots || {};
  Object.entries(me.states).forEach(([id, state]) => {
    const existing = me.learning.classifications[id];
    if (existing && existing.state === state && existing.inputs.length) return;
    const event = events.find((e) => e.dedupe_key === id);
    const inputs = WL.validInputs(event?.feature_inputs
      || me.joinedCards[id]?.feature_inputs);
    if (existing && existing.state === state && !inputs.length) return;
    const legacyRow = legacy[id];
    me.learning.classifications[id] = {
      state,
      inputs: inputs.length ? inputs : (existing?.inputs || []),
      eligibilityTags: state === "cannot_join"
        ? [...new Set([...(event?.prerequisite_tags || []),
            ...(legacyRow?.eligibilityTags || []),
            ...(existing?.eligibilityTags || [])])]
        : [],
      order: existing?.order
        || Date.parse(legacyRow?.classifiedAt || "") || 0,
    };
    changed = true;
  });
  // 상태가 사라진 스냅샷은 학습에 남기지 않는다.
  Object.keys(me.learning.classifications).forEach((id) => {
    if (!me.states[id]) { delete me.learning.classifications[id]; changed = true; }
  });
  if (me.learning.legacySnapshots) {
    delete me.learning.legacySnapshots;
    changed = true;
  }
  if (changed) { recomputeLearning(); save(); }
  return changed;
}
// 관리자 분류 이력 시드 병합(로그인 시 1회). 상용 프로필에 스냅샷이
// 없던 기존 분류의 feature_inputs를 채워 처음부터 가중치에 반영한다.
// 이미 분류한 적 있는 프로필은 현재 상태(states)를 기준으로 입력만
// 채우고, 빈 프로필(새 기기 첫 로그인 등)은 상태까지 받아온다.
// 한 번 병합하면 historySeededAt을 남겨, 이후 분류 취소가 시드로
// 되살아나지 않게 한다.
function mergeHistorySeed(items) {
  if (!Array.isArray(items) || !items.length || me.learning.historySeededAt) return false;
  const adoptStates = !Object.keys(me.states).length;
  let changed = false;
  items.forEach((item) => {
    const id = String(item?.event_key || "");
    const state = String(item?.state || "");
    if (!id || !["joined", "thinking", "not_interested", "cannot_join"].includes(state)) return;
    // 분류 해제(tombstone)가 있는 건은 시드로 되살리지 않는다.
    if (me.stateMeta[id] && !me.stateMeta[id].state) return;
    if (adoptStates) {
      if (!me.states[id]) {
        me.states[id] = state;
        if (!me.stateMeta[id]) me.stateMeta[id] = { state, updatedAt: Number(item.first_seen_at) || 0 };
        changed = true;
      }
    } else if (!me.states[id]) return; // 지금은 분류 안 한 건은 되살리지 않는다
    const existing = me.learning.classifications[id];
    const inputs = WL.validInputs(item.inputs);
    if (existing && existing.inputs.length) return;
    me.learning.classifications[id] = {
      state: me.states[id],
      inputs,
      eligibilityTags: existing?.eligibilityTags || [],
      order: existing?.order || Number(item.first_seen_at) || 0,
    };
    changed = true;
  });
  me.learning.historySeededAt = new Date().toISOString();
  recomputeLearning();
  save();
  return changed;
}
// 관리자 '가중치 관리' 설정과 기존 분류 이력 시드를 받아온다.
// 설정은 로그인 여부와 무관하게 받고(숫자 설정뿐), 시드는 로그인
// 회원 본인 것만 받는다. 실패하면 기본 설정·로컬 스냅샷으로 진행한다.
async function loadWeightSettingsAndSeed() {
  try {
    const res = await fetch("/api/weight-settings");
    if (res.ok) {
      const data = await res.json();
      const settings = WL.validateSettings(data?.settings);
      if (settings) { weightSettings = settings; recomputeLearning(); }
    }
  } catch { /* 기본 설정 유지 */ }
  if (!me.learning.historySeededAt) {
    try {
      const res = await fetch("/api/me/history-seed");
      if (res.ok) {
        const data = await res.json();
        if (mergeHistorySeed(data?.items)) {
          rebuildEvents();
          if (!ui.sortChosen && hasTasteBasis()) ui.sort = "taste";
        }
      }
    } catch { /* 비로그인 등: 시드 없이 진행 */ }
  }
  if (events.length) render();
}
// 내 취향 일치율의 근거가 있는지. 신규·비로그인 유저는 근거가 없어
// 배지가 없고 기본 정렬이 경품 큰 순이다. 당첨 인원은 반영하지 않는다.
function hasTasteBasis() {
  return Boolean((me.tasteText || "").trim() || me.interests.length || me.cash.enabled
    || (me.learning.personalFeatures || []).length
    || WL.hasFeatureWeights(featureWeights)
    || Object.values(me.learning.eligibility || {}).some((item) => (item?.count || 0) > 0));
}
const ELIGIBILITY_GENERIC_TOKENS = new Set([
  "고객", "이용자", "보유자", "회원", "대상", "가능", "필요", "전용", "이상", "이하", "미만", "초과",
]);
function normalizeEligibilityText(value) {
  return String(value || "").toLowerCase().replace(/[^0-9a-z가-힣]/g, "");
}
function eligibilityTokens(value) {
  return [...new Set(String(value || "").toLowerCase()
    .split(/[^0-9a-z가-힣]+/)
    .map((token) => token.replace(/(이용자|보유자|고객|회원)$/, ""))
    .filter((token) => token.length >= 2 && !ELIGIBILITY_GENERIC_TOKENS.has(token)))];
}
function eligibilityPenaltyFactors(e) {
  const learned = Object.entries(me.learning.eligibility || {})
    .filter(([, item]) => (item?.count || 0) > 0);
  if (!learned.length) return [];
  const eventTags = new Set((e.prerequisite_tags || []).map((tag) => String(tag).trim()).filter(Boolean));
  const qualificationText = [e.eligibility_summary, ...(e.prerequisite_tags || []),
    ...(e.conditions || []).flatMap((c) => [c.title, c.description])].filter(Boolean).join(" ");
  const normalizedText = normalizeEligibilityText(qualificationText);
  const textTokens = new Set(eligibilityTokens(qualificationText));
  return learned.flatMap(([tag, item]) => {
    const label = String(item.label || tag).trim();
    if (!label) return [];
    const exact = eventTags.has(tag) || eventTags.has(label);
    const normalizedLabel = normalizeEligibilityText(label);
    const included = normalizedLabel.length >= 3 && normalizedText.includes(normalizedLabel);
    const tokens = eligibilityTokens(label);
    const tokenMatch = tokens.length > 0 && tokens.every((token) =>
      textTokens.has(token) || normalizedText.includes(normalizeEligibilityText(token)));
    if (!exact && !included && !tokenMatch) return [];
    const count = Math.max(1, Number(item.count) || 1);
    // 참여 불가 기록이 반복될수록 감점을 키우되, 자격 제한은 취향 가중치와 분리해
    // 일치율 계산에서만 사용한다. 텍스트로만 겹친 경우는 조금 약하게 반영한다.
    const basePenalty = 7 + Math.min(5, (count - 1) * 1.5);
    const matchScale = exact || included ? 1 : 0.8;
    return [{ label: `자격 제한: ${label}`, delta: -basePenalty * matchScale }];
  });
}
function tasteScore(e) {
  // 특성 11개 가중치가 본체다. 옛 고정 감점(resource_estimate 기반)과
  // 옛 canonical 특징 가중치는 추가 지출·묶이는 돈·신규가입·SNS게시·
  // 방문·반복을 특성 가중치와 두 번 세므로 넣지 않는다. 관심 경품,
  // 주관식 개인 특징, 자격 제한 감점만 따로 더한다.
  return WL.scoreEvent({
    inputs: e.feature_inputs,
    weights: featureWeights,
    hasBasis: hasTasteBasis(),
    interest: interestMatch(e),
    cash: cashMatch(e),
    personalFactors: personalFeaturesForEvent(e)
      .map((f) => ({ label: f.label, delta: (f.polarity || 1) * 8 })),
    eligibilityFactors: eligibilityPenaltyFactors(e),
  });
}
// 공개 목록에 없는 참여완료 카드(스냅샷·서버 최소 카드)를 합친다.
// 상태가 joined인 것만 합치고 _joinedOnly 표시를 붙여 참여완료 탭
// 밖으로 새지 않게 한다.
function normalizeJoinedCard(card, id) {
  return {
    dedupe_key: id,
    title: card.title || "",
    organizer: card.organizer || "",
    official_url: card.official_url || card.winner_url || "",
    logo_domain: card.logo_domain || "",
    logo_url: card.logo_url || "",
    prizes: Array.isArray(card.prizes) ? card.prizes : [],
    participation_summary: Array.isArray(card.participation_summary)
      ? card.participation_summary : [],
    prerequisite_tags: Array.isArray(card.prerequisite_tags)
      ? card.prerequisite_tags : [],
    deadline_at: card.deadline_at || null,
    announcement_at: card.announcement_at || null,
    winner_url: card.winner_url || "",
    added_at: card.added_at || null,
    max_prize_value_krw: card.max_prize_value_krw || null,
    category: card.category || "",
    features: card.features || null,
    feature_inputs: card.feature_inputs || null,
    _joinedOnly: true,
  };
}
function rebuildEvents() {
  const publicKeys = new Set(publicEvents.map((e) => e.dedupe_key));
  const extra = [];
  const seen = new Set();
  for (const [id, card] of Object.entries(me.joinedCards || {})) {
    if (publicKeys.has(id) || seen.has(id)) continue;
    if (me.states[id] !== "joined" || !card || typeof card !== "object") continue;
    seen.add(id);
    extra.push(normalizeJoinedCard(card, id));
  }
  for (const [id, card] of Object.entries(serverJoinedCards)) {
    if (publicKeys.has(id) || seen.has(id)) continue;
    if (me.states[id] !== "joined") continue;
    seen.add(id);
    extra.push(normalizeJoinedCard(card, id));
  }
  events = [...publicEvents, ...extra];
}
function visibleInTab(e, tab) {
  if (e._joinedOnly && tab !== "joined") return false;
  const state = me.states[e.dedupe_key] || "pending";
  if (state !== tab) return false;
  const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Seoul" });
  const deadline = (e.deadline_at || "").slice(0, 10);
  if (tab === "joined") {
    const ann = (e.announcement_at || "").slice(0, 10);
    if (ann) { const d = new Date(ann); d.setDate(d.getDate() + 7);
               if (today > d.toISOString().slice(0, 10)) return false; }
    else if (deadline) { const d = new Date(deadline); d.setDate(d.getDate() + 30);
               if (today > d.toISOString().slice(0, 10)) return false; }
  } else if (deadline && today > deadline) return false;
  return true;
}
function visible(e) {
  if (!visibleInTab(e, ui.tab)) return false;
  if (ui.interestOnly && !interestMatch(e) && !cashMatch(e)) return false;
  if (ui.search) {
    const hay = [e.organizer, e.title, ...e.prizes.map((p) => p.prize_name)].join(" ");
    if (!hay.includes(ui.search)) return false;
  }
  return true;
}

function winnerListHtml(e) {
  const ann = (e.announcement_at || "").slice(0, 10);
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Seoul" });
  if (!ann || ann > today) return "발표 전";
  const url = e.winner_url || e.announcement_url || "";
  return url ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">바로가기</a>` : "확인 불가";
}
function renderTabs() {
  $("tabs").innerHTML = TABS.map(([key, label]) => {
    const n = events.filter((e) => visibleInTab(e, key)).length;
    return `<button data-tab="${key}" class="${ui.tab === key ? "active" : ""}" aria-pressed="${ui.tab === key}">${label} <b>${n}</b></button>`;
  }).join("");
  $("tabs").querySelectorAll("button").forEach((b) =>
    b.onclick = () => { ui.tab = b.dataset.tab; render(); });
}
function pulseTab(key) {
  const btn = $("tabs").querySelector(`button[data-tab="${key}"]`);
  if (!btn) return;
  btn.classList.remove("tab-pulse");
  void btn.offsetWidth;
  btn.classList.add("tab-pulse");
  setTimeout(() => btn.classList.remove("tab-pulse"), 850);
}
// 분류한 카드가 갑자기 사라지지 않고 해당 분류 탭 쪽으로 축소되며 날아가게 한다.
function animateCardToTab(card, targetTab, done) {
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const tabsEl = $("tabs");
  const tabBtn = tabsEl?.querySelector(`button[data-tab="${targetTab}"]`);
  if (reduced || !card || !tabBtn) { done(); return; }
  // 대상 탭이 가로 스크롤 밖에 있으면 먼저 보이게 옮긴 뒤 위치를 잰다.
  tabsEl.scrollLeft = Math.max(0, tabBtn.offsetLeft - (tabsEl.clientWidth - tabBtn.offsetWidth) / 2);
  const cardRect = card.getBoundingClientRect();
  const tabRect = tabBtn.getBoundingClientRect();
  const dx = (tabRect.left + tabRect.width / 2) - (cardRect.left + cardRect.width / 2);
  const dy = (tabRect.top + tabRect.height / 2) - (cardRect.top + cardRect.height / 2);
  const clone = card.cloneNode(true);
  clone.classList.add("card-fly");
  clone.removeAttribute("id");
  Object.assign(clone.style, {
    left: cardRect.left + "px", top: cardRect.top + "px",
    width: cardRect.width + "px", height: cardRect.height + "px",
  });
  document.body.appendChild(clone);
  // 원본 자리는 서서히 접어 아래 카드들이 갑자기 튀어 오르지 않게 한다.
  const gap = parseFloat(getComputedStyle($("list")).rowGap) || 10;
  card.classList.add("card-leaving");
  card.style.height = cardRect.height + "px";
  void card.offsetHeight;
  requestAnimationFrame(() => {
    card.style.height = "0px";
    card.style.opacity = "0";
    card.style.paddingTop = "0px";
    card.style.paddingBottom = "0px";
    card.style.borderTopWidth = "0px";
    card.style.borderBottomWidth = "0px";
    card.style.marginBottom = (-gap) + "px";
  });
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    clone.remove();
    done();
  };
  const anim = clone.animate([
    { transform: "translate(0, 0) scale(1)", opacity: 1, offset: 0 },
    { transform: `translate(${dx * 0.55}px, ${dy * 0.55 - 24}px) scale(0.45)`, opacity: 0.95, offset: 0.55 },
    { transform: `translate(${dx}px, ${dy}px) scale(0.08)`, opacity: 0, offset: 1 },
  ], { duration: 540, easing: "cubic-bezier(.22,.8,.3,1)", fill: "forwards" });
  anim.onfinish = finish;
  setTimeout(finish, 700);
}
function render() {
  if (!hasInterestSetting()) {
    ui.interestOnly = false;
    $("interestOnly").checked = false;
  }
  renderTabs();
  $("sort").value = ui.sort;
  let list = events.filter(visible).map((e) => ({ e, t: tasteScore(e) }));
  if (ui.sort === "taste") list.sort(WL.compareTaste);
  if (ui.sort === "prize") list.sort((a, b) =>
    (b.e.max_prize_value_krw || 0) - (a.e.max_prize_value_krw || 0));
  if (ui.sort === "deadline") list.sort((a, b) =>
    String(a.e.deadline_at).localeCompare(String(b.e.deadline_at)));
  if (ui.sort === "latest") list.sort((a, b) =>
    String(b.e.added_at || "").localeCompare(String(a.e.added_at || ""))
    || String(a.e.deadline_at || "9999").localeCompare(String(b.e.deadline_at || "9999"))
    || String(a.e.title).localeCompare(String(b.e.title), "ko"));
  $("list").innerHTML = list.length ? list.slice(0, 100).map(({ e, t }) => {
    const isInterest = interestMatch(e) || cashMatch(e);
    const taste = t.hasBasis ? `<div class="taste"><div class="taste-head"><span class="badge">내 취향 일치율 ${t.pct}%</span></div></div>` : "";
    const steps = e.participation_summary.filter((s) => !/^\s*부담\s*[:：]/.test(s));
    const prizesOpen = ui.expandedPrizes.has(e.dedupe_key);
    const shownPrizes = prizesOpen ? e.prizes : e.prizes.slice(0, 3);
    return `
    <article class="card${isInterest ? " has-interest-ribbon" : ""}">
      ${isInterest ? '<span class="interest-ribbon">관심경품</span>' : ""}
      <div class="card-head">${organizerLogo(e)}<div class="card-head-text"><h3>${esc(e.organizer)}</h3>
      <div class="title-row"><p class="title"><a class="title-link" href="${esc(e.official_url)}" target="_blank" rel="noopener noreferrer" aria-label="공식페이지: ${esc(e.title)}" title="공식페이지">${esc(e.title)}</a></p></div></div></div>
      ${taste}
      <section class="section"><h4>[경품]</h4>
      <ul class="prize-list">${shownPrizes.map((p) => `<li><span class="prize">${esc(p.prize_name)}</span>${p.quantity ? `<span class="prize-meta"> · ${Number(p.quantity).toLocaleString("ko-KR")}명</span>` : p.quantity_text ? `<span class="prize-meta"> · ${esc(p.quantity_text)}</span>` : ""}</li>`).join("")}</ul>${e.prizes.length > 3 ? `<button type="button" class="prize-toggle" data-prize-toggle="${e.dedupe_key}" aria-expanded="${prizesOpen}">${prizesOpen ? "간략히" : "더보기"}</button>` : ""}</section>
      <section class="section"><h4>[참여 방법 요약]</h4>
      <ol class="steps">${steps.length ? steps.map((s) => `<li>${esc(s)}</li>`).join("") : "<li>공식 페이지 참고</li>"}</ol></section>
      <div class="meta${ui.tab === "joined" ? " meta-joined" : ""}">
        <div><span>[마감일]</span><strong>${esc((e.deadline_at || "미확인").slice(0, 10))}</strong></div>
        <div><span>[발표일]</span><strong>${esc((e.announcement_at || "미확인").slice(0, 10))}</strong></div>
        ${ui.tab === "joined" ? `<div><span>[당첨 명단]</span><strong>${winnerListHtml(e)}</strong></div>` : ""}
      </div>
      <div class="states">${TABS.slice(1).map(([key, label]) =>
        `<button data-state="${key}" data-id="${e.dedupe_key}" aria-pressed="${me.states[e.dedupe_key] === key}"
          class="${me.states[e.dedupe_key] === key ? "on-" + key : ""}">${label}</button>`).join("")}</div>
    </article>`;
  }).join("") : '<div class="empty">해당하는 이벤트가 없어요</div>';
  $("list").querySelectorAll("[data-prize-toggle]").forEach((b) => b.onclick = () => {
    const id = b.dataset.prizeToggle;
    if (ui.expandedPrizes.has(id)) ui.expandedPrizes.delete(id);
    else ui.expandedPrizes.add(id);
    render();
  });
  $("list").querySelectorAll("[data-state]").forEach((b) => b.onclick = () => {
    if (ui.classifying) return;
    const id = b.dataset.id;
    const event = events.find((e) => e.dedupe_key === id);
    const nextState = me.states[id] === b.dataset.state ? null : b.dataset.state;
    const targetTab = nextState || "pending";
    // 눌린 상태를 먼저 보여준 뒤, 카드가 해당 탭으로 날아가는 모션을 재생한다.
    b.closest(".card")?.querySelectorAll("[data-state]").forEach((x) => {
      x.className = nextState && x.dataset.state === nextState ? "on-" + nextState : "";
      x.setAttribute("aria-pressed", String(Boolean(nextState && x.dataset.state === nextState)));
      x.disabled = true;
    });
    if (event) { applyClassification(event, nextState); autoUpdateTaste(); }
    else if (nextState) {
      me.stateMeta[id] = { state: nextState, updatedAt: Date.now() };
      me.states[id] = nextState;
      if (nextState !== "joined") delete me.joinedCards[id];
      const prev = me.learning.classifications[id];
      me.learning.classifications[id] = { state: nextState, inputs: prev?.inputs || [],
        eligibilityTags: nextState === "cannot_join" ? (prev?.eligibilityTags || []) : [],
        order: prev?.order || Date.now() };
      recomputeLearning();
    }
    else {
      me.stateMeta[id] = { state: null, updatedAt: Date.now() };
      delete me.states[id];
      delete me.joinedCards[id];
      delete me.learning.classifications[id];
      recomputeLearning();
    }
    rebuildEvents();
    save();
    queueClassification(id);
    ui.classifying = true;
    animateCardToTab(b.closest(".card"), targetTab, () => {
      ui.classifying = false;
      render();
      pulseTab(targetTab);
    });
  });
}
function cashSummary(cash = settingsDraft?.cash || me.cash) {
  if (!cash.enabled) return "현금성 경품 미포함";
  const cats = CASH_CATS.filter(([key]) => cash.cats.includes(key)).map(([, label]) => label).join("/");
  return `현금성 경품 · ${formatAmount(cash.min)}원 이상${cats ? " · " + cats : ""}`;
}
function cloneSettings() {
  return { tasteText: me.tasteText || "", interests: [...me.interests],
           cash: { enabled: me.cash.enabled, min: me.cash.min, cats: [...me.cash.cats] },
           tasteAutoText: me.learning.tasteAutoText || "" };
}
function ensureSettingsDraft() {
  if (!settingsDraft) settingsDraft = cloneSettings();
  return settingsDraft;
}
function captureSettingsDraft() {
  if (!ui.settingsRendered) return ensureSettingsDraft();
  const draft = ensureSettingsDraft();
  draft.tasteText = $("tasteText").value;
  draft.cash.enabled = $("cashEnabled").checked;
  draft.cash.min = parseAmount($("cashMin").value);
  draft.cash.cats = [...document.querySelectorAll("[data-cat]:checked")].map((c) => c.dataset.cat);
  return draft;
}
function autoUpdateTaste() {
  const draft = { tasteText: me.tasteText || "", tasteAutoText: me.learning.tasteAutoText || "" };
  const prevDraft = settingsDraft; settingsDraft = draft;
  const el = $("tasteText"); const prevVal = el.value;
  refreshTasteFromStates();
  me.tasteText = draft.tasteText; me.learning.tasteAutoText = draft.tasteAutoText;
  syncPersonalFeatures(me.tasteText);
  settingsDraft = prevDraft; el.value = prevVal;
}
function refreshTasteFromStates() {
  const draft = captureSettingsDraft();
  ensureClassificationSnapshots();
  // 특성 선택지 가중치에서 취향 문장을 만든다. 문장 속 특성 명칭은
  // 개인 특징으로 다시 뽑히지 않게 KNOWN_FEATURE_TOKENS에 들어 있다.
  const weights = Object.entries(featureWeights)
    .map(([key, score]) => ({ key, score, label: WL.WEIGHT_LABELS[key] || key }));
  const eligibility = Object.values(me.learning.eligibility);
  if (!weights.length && !eligibility.length) return;
  const byScore = (a, b) => Math.abs(b.score) - Math.abs(a.score);
  const preferred = weights.filter((w) => w.score >= 0.16).sort(byScore).slice(0, 5);
  const disliked = weights.filter((w) => w.score <= -0.16).sort(byScore).slice(0, 5);
  const additions = [];
  if (preferred.length) {
    const weak = preferred.every((w) => w.score < 0.5);
    additions.push(weak
      ? `${preferred.map((w) => w.label).join(", ")}에 관심이 있을 수 있어요.`
      : `${preferred.map((w) => w.label).join(", ")}을 선호해요.`);
  }
  if (disliked.length) {
    const weak = disliked.every((w) => Math.abs(w.score) < 0.5);
    additions.push(weak
      ? `${disliked.map((w) => w.label).join(", ")}은 부담스러울 수 있어요.`
      : `${disliked.map((w) => w.label).join(", ")}은 피하고 싶어요.`);
  }
  const limits = eligibility.sort((a, b) => b.count - a.count).slice(0, 5).map((x) => x.label);
  if (limits.length) additions.push(`참여 불가로 분류한 이벤트에는 ${limits.join(", ")} 같은 자격 제한이 있었어요.`);
  let current = (draft.tasteText || "").trim();
  const previousAuto = (draft.tasteAutoText || "").trim();
  if (previousAuto && current.includes(previousAuto)) {
    current = current.replace(previousAuto, "").replace(/\n{3,}/g, "\n\n").trim();
  }
  const autoText = additions.join("\n");
  draft.tasteAutoText = autoText;
  draft.tasteText = [current, autoText].filter(Boolean).join("\n");
  $("tasteText").value = draft.tasteText;
}
function renderSettings() {
  const draft = ui.settingsRendered ? captureSettingsDraft() : ensureSettingsDraft();
  $("tasteText").value = draft.tasteText || "";
  $("cashEnabled").checked = draft.cash.enabled;
  $("cashMin").value = formatAmount(draft.cash.min);
  $("cashCats").innerHTML = CASH_CATS.map(([key, label]) =>
    `<label><input type="checkbox" data-cat="${key}" ${draft.cash.cats.includes(key) ? "checked" : ""}> ${label}</label>`).join("");
  $("cashEditor").hidden = !ui.cashEditorOpen;
  const pencil = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 3a2.8 2.8 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg>';
  const cashChip = `<span class="chip cash-chip${draft.cash.enabled ? "" : " muted"}">${esc(cashSummary(draft.cash))}<button id="editCash" type="button" aria-label="현금성 경품 설정 수정" aria-expanded="${ui.cashEditorOpen}" title="수정">${pencil}</button></span>`;
  const chips = draft.interests.map((i) =>
    `<span class="chip">${esc(i)} <button data-del="${esc(i)}" type="button" aria-label="${esc(i)} 삭제">×</button></span>`).join("");
  const add = ui.addingInterest
    ? `<form id="interestForm" class="chip chip-input"><input id="interestInput" placeholder="경품 입력" aria-label="관심 경품 입력" autocomplete="off"><button type="submit" aria-label="관심 경품 추가 확정">✓</button></form>`
    : `<button id="addInterest" class="chip-add" type="button" aria-label="관심 경품 추가">+</button>`;
  $("interestChips").innerHTML = cashChip + chips + add;
  $("editCash").onclick = () => { ui.cashEditorOpen = !ui.cashEditorOpen; renderSettings();
    if (ui.cashEditorOpen) $("cashEnabled").focus(); };
  $("interestChips").querySelectorAll("[data-del]").forEach((b) => b.onclick = () => {
    draft.interests = draft.interests.filter((i) => i !== b.dataset.del); renderSettings();
  });
  const addBtn = $("addInterest");
  if (addBtn) addBtn.onclick = () => { ui.addingInterest = true; renderSettings(); $("interestInput").focus(); };
  const form = $("interestForm");
  if (form) {
    form.onsubmit = (ev) => {
      ev.preventDefault();
      const v = $("interestInput").value.trim();
      if (v && !draft.interests.includes(v)) draft.interests.push(v);
      ui.addingInterest = false; renderSettings();
    };
    $("interestInput").onkeydown = (ev) => {
      if (ev.key === "Escape") { ui.addingInterest = false; renderSettings(); $("addInterest")?.focus(); }
    };
  }
  ui.settingsRendered = true;
}
$("searchOpen").onclick = () => { const bar = $("searchbar"); bar.hidden = !bar.hidden; if (!bar.hidden) $("search").focus(); };
$("searchCancel").onclick = () => { $("searchbar").hidden = true; };
$("searchClear").onclick = () => { $("search").value = ""; $("searchClear").classList.remove("show"); ui.search = ""; render(); $("search").focus(); };
$("settingsMenuBtn").onclick = (ev) => { ev.stopPropagation(); const m = $("settingsMenu"); m.hidden = !m.hidden; $("settingsMenuBtn").setAttribute("aria-expanded", String(!m.hidden)); };
document.addEventListener("click", (ev) => { if (!$("settingsMenu").contains(ev.target)) $("settingsMenu").hidden = true; });
$("search").oninput = (ev) => { $("searchClear").classList.toggle("show", !!ev.target.value); ui.search = ev.target.value.trim(); render(); };
$("sort").onchange = (ev) => { ui.sort = ev.target.value; ui.sortChosen = true; render(); };
$("interestOnly").onchange = (ev) => {
  if (ev.target.checked && !hasInterestSetting()) {
    ev.target.checked = false;
    ui.interestOnly = false;
    showToast("관심 경품을 설정해주세요");
    return;
  }
  ui.interestOnly = ev.target.checked;
  render();
};
function setPanel(open) { $("panel").hidden = !open; $("scrim").hidden = !open; }
$("openSettings").onclick = () => openPanelMode("taste");
$("openInterestSettings").onclick = () => openPanelMode("interest");
function openPanelMode(mode) { $("settingsMenu").hidden = true; $("tasteSection").hidden = mode !== "taste"; $("tasteText").hidden = mode !== "taste"; $("interestSection").hidden = mode !== "interest"; $("panelTitle").textContent = mode === "interest" ? "관심 경품 설정" : "내 이벤트 취향"; document.querySelector(".info-wrap").hidden = mode === "interest"; $("cashEditor").hidden = true; ui.cashEditorOpen = false; ui.addingInterest = false; ui.settingsRendered = false; settingsDraft = cloneSettings(); renderSettings(); if (mode !== "interest") $("cashEditor").hidden = true; setPanel(true); fitTaste(); }
function cancelSettings() { settingsDraft = null; ui.settingsRendered = false; ui.cashEditorOpen = false; ui.addingInterest = false; setPanel(false); }
$("closeSettings").onclick = cancelSettings;
$("scrim").onclick = cancelSettings;
$("cashMin").oninput = (ev) => {
  const input = ev.target;
  const digitsBeforeCaret = input.value.slice(0, input.selectionStart ?? input.value.length).replace(/\D/g, "").length;
  input.value = formatAmount(input.value);
  let pos = 0, seen = 0;
  while (pos < input.value.length && seen < digitsBeforeCaret) {
    if (/\d/.test(input.value[pos])) seen++;
    pos++;
  }
  input.setSelectionRange(pos, pos);
};
$("tasteInfo").onclick = () => {
  const wrap = $("tasteInfo").parentElement;
  const open = wrap.classList.toggle("open");
  $("tasteInfo").setAttribute("aria-expanded", String(open));
};
$("saveSettings").onclick = () => {
  const draft = captureSettingsDraft();
  me.tasteText = draft.tasteText;
  me.interests = [...draft.interests];
  me.cash = { enabled: draft.cash.enabled, min: draft.cash.min, cats: [...draft.cash.cats] };
  me.learning.tasteAutoText = draft.tasteAutoText;
  // 설정 병합 기준 시각(기기 간 최신 설정이 이긴다).
  me.settingsUpdatedAt = Date.now();
  syncPersonalFeatures(me.tasteText);
  settingsDraft = null;
  ui.settingsRendered = false;
  ui.cashEditorOpen = false;
  ui.addingInterest = false;
  save();
  try { window.dispatchEvent(new CustomEvent("rudolppu-settings-changed")); } catch { /* 무시 */ }
  setPanel(false); render();
  showToast("내 취향이 저장되었습니다");
};
function fitTaste() { const el = $("tasteText"); el.style.height = "auto"; el.style.height = Math.min(el.scrollHeight, window.innerHeight - 130) + "px"; }
$("tasteText").addEventListener("input", fitTaste);
fetch("./data/events.json").then((r) => r.json()).then((d) => {
  publicEvents = d.events || [];
  rebuildEvents();
  syncPersonalFeatures(me.tasteText);
  // 기존 분류에 특성 스냅샷을 채우고 가중치를 재생한다.
  ensureClassificationSnapshots();
  rebuildEvents();
  render();
  // 관리자 가중치 설정·기존 분류 이력 시드를 받아 다시 재생한다.
  loadWeightSettingsAndSeed();
  // 스냅샷이 없는 기존 참여완료(로그인 유저)는 서버 participations
  // 기록으로 최소 카드를 만들어 참여완료 탭에 보여준다.
  fetch("/api/participations").then((r) => (r.ok ? r.json() : null)).then((res) => {
    const items = res?.items || [];
    if (!items.length) return;
    let changed = false;
    for (const it of items) {
      const id = String(it.id || "");
      if (!id || me.states[id] !== "joined") continue;
      if (publicEvents.some((e) => e.dedupe_key === id)) continue;
      if (me.joinedCards[id]) continue;
      const card = normalizeJoinedCard({
        title: it.title || "",
        organizer: it.organizer || "",
        announcement_at: it.announcement_date || null,
        winner_url: it.winner_url || "",
        official_url: it.winner_url || "",
      }, id);
      serverJoinedCards[id] = card;
      // 다음부터는 스냅샷으로 유지되게 프로필에도 남긴다.
      const stored = { ...card };
      delete stored._joinedOnly;
      me.joinedCards[id] = stored;
      changed = true;
    }
    if (changed) { rebuildEvents(); save(); render(); }
  }).catch(() => { /* 비로그인 등: 최소 카드 없이 진행 */ });
});
