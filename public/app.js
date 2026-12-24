// 1단계: 로그인 없음. 사용자 상태는 localStorage에만 저장한다.
// 2단계에서 Supabase Auth + user_event_states 동기화로 교체한다.
const LS_KEY = "event-service-v1";
const TABS = [["pending","검토 대기"],["joined","참여 완료"],["thinking","고민중"],
              ["not_interested","안땡김"],["cannot_join","참여 불가"]];
const CASH_CATS = [["cash","현금"],["gift_card","상품권"],["points","포인트"],["cashback","캐시백"]];
const DEFAULT_TASTE = "추가 지출이나 자산 이동, 신규 카드·계좌 같은 금융상품 발급, 친구 동원, 공개 SNS 게시 없이 온라인에서 짧게 끝나는 이벤트를 선호해요. 공유하면 확률이 오르는 건 기본적으로 감점하지 않고, 당첨 인원은 내 취향 순에 반영하지 않아요.";

let events = [];
let ui = { tab: "pending", search: "", sort: "taste", interestOnly: false };
let me = load();
function load() {
  try { return JSON.parse(localStorage.getItem(LS_KEY)) || fresh(); } catch { return fresh(); }
}
function fresh() {
  return { states: {}, interests: ["아이패드"], tasteText: DEFAULT_TASTE,
           cash: { enabled: true, min: 1000000, cats: ["cash","gift_card"] } };
}
function save() { localStorage.setItem(LS_KEY, JSON.stringify(me)); }
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c]));
const won = (n) => n ? Number(n).toLocaleString("ko-KR") + "원" : "";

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
// 내 취향 일치율: 중립 50%에서 시작. 당첨 인원은 반영하지 않고,
// 공유 시 확률 상승은 기본 감점 0이다.
function tasteScore(e) {
  let score = 50; const reasons = [];
  if (interestMatch(e)) { score += 25; reasons.push("관심 경품"); }
  if (cashMatch(e)) { score += 20; reasons.push("현금성 경품"); }
  const r = e.resource_estimate || {};
  if (r.upfront_spend_krw > 0) score -= 8;
  if (r.locked_amount_krw > 0) score -= 10;
  if (r.new_account_required || r.new_card_required) score -= 8;
  if (r.sns_public_required) score -= 6;
  if (r.visit_required) score -= 6;
  if (r.repeat_required) score -= 4;
  if ((r.minutes_max || 0) > 30) score -= 4;
  if (e.max_prize_value_krw >= 1000000) score += 5;
  return { pct: Math.max(0, Math.min(100, Math.round(score))), reasons };
}
function visible(e) {
  const state = me.states[e.dedupe_key] || "pending";
  if (state !== ui.tab) return false;
  const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Seoul" });
  const deadline = (e.deadline_at || "").slice(0, 10);
  if (ui.tab === "joined") {
    const ann = (e.announcement_at || "").slice(0, 10);
    if (ann) { const d = new Date(ann); d.setDate(d.getDate() + 7);
               if (today > d.toISOString().slice(0, 10)) return false; }
    else if (deadline) { const d = new Date(deadline); d.setDate(d.getDate() + 30);
               if (today > d.toISOString().slice(0, 10)) return false; }
  } else if (deadline && today > deadline) return false;
  if (ui.interestOnly && !interestMatch(e) && !cashMatch(e)) return false;
  if (ui.search) {
    const hay = [e.organizer, e.title, ...e.prizes.map((p) => p.prize_name)].join(" ");
    if (!hay.includes(ui.search)) return false;
  }
  return true;
}
function renderTabs() {
  $("tabs").innerHTML = TABS.map(([key, label]) => {
    const n = events.filter((e) => (me.states[e.dedupe_key] || "pending") === key).length;
    return `<button data-tab="${key}" class="${ui.tab === key ? "active" : ""}" aria-pressed="${ui.tab === key}">${label} <b>${n}</b></button>`;
  }).join("");
  $("tabs").querySelectorAll("button").forEach((b) =>
    b.onclick = () => { ui.tab = b.dataset.tab; render(); });
}
function render() {
  renderTabs();
  let list = events.filter(visible).map((e) => ({ e, t: tasteScore(e) }));
  if (ui.sort === "taste") list.sort((a, b) => b.t.pct - a.t.pct
    || (b.e.max_prize_value_krw || 0) - (a.e.max_prize_value_krw || 0));
  if (ui.sort === "prize") list.sort((a, b) =>
    (b.e.max_prize_value_krw || 0) - (a.e.max_prize_value_krw || 0));
  if (ui.sort === "deadline") list.sort((a, b) =>
    String(a.e.deadline_at).localeCompare(String(b.e.deadline_at)));
  $("count").textContent = `${list.length}건`;
  $("list").innerHTML = list.length ? list.slice(0, 100).map(({ e, t }) => {
    const isInterest = interestMatch(e) || cashMatch(e);
    const badges = [
      t.pct >= 65 && t.reasons.length
        ? `<span class="badge">내 취향 일치율 ${t.pct}% ${esc(t.reasons.join(" · "))}</span>` : "",
      e.needs_detail_check ? '<span class="badge neutral">상세 내용 직접 확인 필요</span>' : "",
    ].join("");
    const steps = e.participation_summary.filter((s) => !/^\s*부담\s*[:：]/.test(s));
    return `
    <article class="card${isInterest ? " has-interest-ribbon" : ""}">
      ${isInterest ? '<span class="interest-ribbon">관심경품</span>' : ""}
      <div class="card-head"><div><h3>${esc(e.organizer)}</h3>
      <p class="title">${esc(e.title)}</p></div></div>
      ${badges ? `<div class="badges">${badges}</div>` : ""}
      <section class="section"><h4>[경품]</h4>
      <ul class="prize-list">${e.prizes.map((p) => `<li><span class="prize">${esc(p.prize_name)}</span>${p.quantity ? `<span class="prize-meta"> · ${p.quantity}명</span>` : ""}${p.face_value_krw ? `<span class="prize-meta"> · ${won(p.face_value_krw)}</span>` : ""}</li>`).join("")}</ul></section>
      <section class="section"><h4>[참여 방법 요약]</h4>
      <ol class="steps">${steps.map((s) => `<li>${esc(s)}</li>`).join("")}</ol></section>
      <div class="meta">
        <div><span>[마감일]</span><strong>${esc((e.deadline_at || "미확인").slice(0, 10))}</strong></div>
        <div><span>[발표일]</span><strong>${esc((e.announcement_at || "미확인").slice(0, 10))}</strong></div>
      </div>
      <div class="tags">${e.prerequisite_tags.map((t2) => `<span>${esc(t2)}</span>`).join("")}</div>
      <div class="states">${TABS.slice(1).map(([key, label]) =>
        `<button data-state="${key}" data-id="${e.dedupe_key}" aria-pressed="${me.states[e.dedupe_key] === key}"
          class="${me.states[e.dedupe_key] === key ? "on-" + key : ""}">${label}</button>`).join("")}</div>
      <a class="official" href="${esc(e.official_url)}" target="_blank" rel="noopener">공식페이지</a>
    </article>`;
  }).join("") : '<div class="empty">해당하는 이벤트가 없어요</div>';
  $("list").querySelectorAll("[data-state]").forEach((b) => b.onclick = () => {
    const id = b.dataset.id;
    if (me.states[id] === b.dataset.state) delete me.states[id];
    else me.states[id] = b.dataset.state;
    save(); render();
  });
}
function renderSettings() {
  $("tasteText").value = me.tasteText;
  $("cashEnabled").checked = me.cash.enabled;
  $("cashMin").value = me.cash.min || "";
  $("cashCats").innerHTML = CASH_CATS.map(([key, label]) =>
    `<label><input type="checkbox" data-cat="${key}" ${me.cash.cats.includes(key) ? "checked" : ""}> ${label}</label>`).join("");
  $("interestChips").innerHTML = me.interests.map((i) =>
    `<span class="chip">${esc(i)} <button data-del="${esc(i)}" type="button">×</button></span>`).join("");
  $("interestChips").querySelectorAll("[data-del]").forEach((b) => b.onclick = () => {
    me.interests = me.interests.filter((i) => i !== b.dataset.del); save(); renderSettings(); render();
  });
}
$("search").oninput = (ev) => { ui.search = ev.target.value.trim(); render(); };
$("sort").onchange = (ev) => { ui.sort = ev.target.value; render(); };
$("interestOnly").onchange = (ev) => { ui.interestOnly = ev.target.checked; render(); };
function setPanel(open) { $("panel").hidden = !open; $("scrim").hidden = !open; }
$("openSettings").onclick = () => { renderSettings(); setPanel(true); };
$("closeSettings").onclick = () => setPanel(false);
$("scrim").onclick = () => setPanel(false);
$("interestForm").onsubmit = (ev) => {
  ev.preventDefault();
  const v = $("interestInput").value.trim();
  if (v && !me.interests.includes(v)) me.interests.push(v);
  $("interestInput").value = ""; save(); renderSettings(); render();
};
$("saveSettings").onclick = () => {
  me.tasteText = $("tasteText").value;
  me.cash.enabled = $("cashEnabled").checked;
  me.cash.min = Number($("cashMin").value) || null;
  me.cash.cats = [...document.querySelectorAll("[data-cat]:checked")].map((c) => c.dataset.cat);
  save(); setPanel(false); render();
};
fetch("./data/events.json").then((r) => r.json()).then((d) => { events = d.events; render(); });
