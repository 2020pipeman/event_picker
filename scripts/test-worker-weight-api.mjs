// Worker 가중치 설정·이력 시드 엔드포인트 로컬 검증(D1 목 사용).
//   node scripts/test-worker-weight-api.mjs
import assert from "node:assert";
import worker from "../src/index.js";

const settings = new Map();
const seed = [];
function prepare(sql) {
  let args = [];
  const stmt = {
    bind(...a) { args = a; return stmt; },
    async run() {
      if (sql.includes("INSERT INTO app_settings")) settings.set("weight_learning_settings", { value: args[0], updated_at: args[1] });
      else if (sql.includes("DELETE FROM member_history_seed")) {
        for (let i = seed.length - 1; i >= 0; i--)
          if (seed[i].provider === args[0] && seed[i].member_id === args[1]) seed.splice(i, 1);
      } else if (sql.includes("INSERT INTO member_history_seed")) {
        seed.push({ provider: args[0], member_id: args[1], event_key: args[2], state: args[3], inputs_json: args[4], first_seen_at: args[5] });
      }
      return {};
    },
    async first() {
      if (sql.includes("FROM app_settings")) return settings.get("weight_learning_settings") || null;
      return null;
    },
    async all() {
      if (sql.includes("FROM member_history_seed"))
        return { results: seed.filter((r) => r.provider === args[0] && r.member_id === args[1]) };
      return { results: [] };
    },
  };
  return stmt;
}
const env = {
  ADMIN_TOKEN: "test-token",
  SESSION_SECRET: "dev",
  DB: { prepare, batch: async () => [] },
  ASSETS: { fetch: async () => new Response("asset") },
};
const call = (path, init = {}) => worker.fetch(new Request(`https://x.test${path}`, init), env);
let passed = 0;
const ok = (name, cond) => { assert(cond, name); passed++; console.log("ok -", name); };

// 설정 기본값 → 관리자 푸시 → 반영
let res = await call("/api/weight-settings");
let body = await res.json();
ok("설정 없으면 기본값", body.source === "default" && body.settings.base_learning_rate === 0.5);
res = await call("/api/admin/weight-settings", { method: "POST", body: "{}" });
ok("토큰 없으면 403", res.status === 403);
const newSettings = { joined_target: 1, thinking_target: 0.5, not_interested_target: 0,
  thinking_strength: 0.4, base_learning_rate: 1.2, decay_base: 10, weight_cap: 3, regularization: 0.01 };
res = await call("/api/admin/weight-settings", { method: "POST",
  headers: { "x-admin-token": "test-token", "content-type": "application/json" },
  body: JSON.stringify({ settings: newSettings }) });
ok("관리자 설정 푸시 저장", res.status === 200 && (await res.json()).ok);
res = await call("/api/weight-settings");
body = await res.json();
ok("푸시한 설정이 GET에 반영", body.source === "db" && body.settings.base_learning_rate === 1.2);
res = await call("/api/admin/weight-settings", { method: "POST",
  headers: { "x-admin-token": "test-token", "content-type": "application/json" },
  body: JSON.stringify({ settings: { ...newSettings, weight_cap: 99 } }) });
ok("범위 밖 설정 거부", res.status === 400);

// 이력 시드 적재 → 본인만 조회
res = await call("/api/admin/member-history", { method: "POST",
  headers: { "x-admin-token": "test-token", "content-type": "application/json" },
  body: JSON.stringify({ members: [{ provider: "google", member_id: "m1", classifications: [
    { event_key: "past-1", state: "joined", inputs: [{ key: "top_value:100_500", value: 1 }], first_seen_at: 123 },
    { event_key: "bad", state: "pending", inputs: [], first_seen_at: 124 },
  ] }] }) });
body = await res.json();
ok("시드 적재(잘못된 상태 제외)", body.ok && body.written === 1);
res = await call("/api/me/history-seed");
ok("비로그인 시드 조회 401", res.status === 401);
// 세션 쿠키 직접 발급(worker와 같은 HMAC 방식)
const enc = new TextEncoder();
const payload = Buffer.from(JSON.stringify(
  { provider: "google", id: "m1", nickname: "t", exp: Date.now() + 60000 })).toString("base64url");
const key = await crypto.subtle.importKey("raw", enc.encode("dev"),
  { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
const sig = Buffer.from(await crypto.subtle.sign("HMAC", key, enc.encode(payload))).toString("base64url");
res = await call("/api/me/history-seed", { headers: { cookie: `session=${payload}.${sig}` } });
body = await res.json();
ok("로그인 본인 시드 조회", body.ok && body.items.length === 1
  && body.items[0].inputs[0].key === "top_value:100_500");

console.log(`\n전부 통과 (${passed}개)`);
