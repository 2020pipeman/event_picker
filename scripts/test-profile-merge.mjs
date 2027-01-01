// 기기 간 참여분류 병합 시뮬레이션.
// 서버 mergeProfiles를 그대로 불러 두 기기 동기화 순서를 재현한다.
import { mergeProfiles } from "../src/index.js";

let failures = 0;
const check = (name, cond) => {
  console.log((cond ? "PASS" : "FAIL") + " " + name);
  if (!cond) failures++;
};
const prof = (states, meta, extra = {}) => ({
  states, stateMeta: meta, interests: [], tasteText: "",
  cash: { enabled: false, min: 1000000, cats: ["cash", "gift_card"] },
  joinedCards: {}, learning: { classifications: {} }, ...extra,
});

// 1) A가 e1 분류, B가 e2 분류 → 양쪽 동기화 후 합쳐진다.
let server = null;
const a1 = prof({ e1: "joined" }, { e1: { state: "joined", updatedAt: 100 } },
  { joinedCards: { e1: { title: "E1" } } });
server = mergeProfiles(server, a1);
const b1 = prof({ e2: "thinking" }, { e2: { state: "thinking", updatedAt: 200 } });
server = mergeProfiles(server, b1);
check("A+B 분류 합집합", server.states.e1 === "joined" && server.states.e2 === "thinking");
check("참여완료 카드 스냅샷 유지", server.joinedCards.e1?.title === "E1");
// A가 다시 동기화하면 e2를 받아온다.
const aAfter = mergeProfiles(server, a1);
check("A 재동기화 시 B 분류 반영", aAfter.states.e2 === "thinking");

// 2) B에서 e1 분류 해제(tombstone) → A에서도 사라진다.
const b2 = prof({ e2: "thinking" },
  { e1: { state: null, updatedAt: 300 }, e2: { state: "thinking", updatedAt: 200 } });
server = mergeProfiles(server, b2);
check("해제 전파", !server.states.e1 && server.states.e2 === "thinking");
const aStale = mergeProfiles(server, a1); // A의 옛 로컬이 다시 올라와도
check("옛 기기 재동기화가 해제를 되살리지 않음", !aStale.states.e1);

// 3) 같은 이벤트를 양쪽에서 다르게 분류하면 최신 수정이 이긴다.
const a3 = prof({ e3: "joined" }, { e3: { state: "joined", updatedAt: 400 } });
const b3 = prof({ e3: "not_interested" }, { e3: { state: "not_interested", updatedAt: 500 } });
server = mergeProfiles(mergeProfiles(server, a3), b3);
check("최신 분류 승리", server.states.e3 === "not_interested");
server = mergeProfiles(server, a3);
check("옛 분류 재전송은 무시", server.states.e3 === "not_interested");

// 4) 메타 없는 기존 데이터 첫 병합은 합집합 + classifications 테이블 복구.
const legacyA = prof({ e4: "joined" }, {});
const legacyB = prof({ e5: "cannot_join" }, {});
let legacy = mergeProfiles(mergeProfiles(null, legacyA), legacyB,
  [{ event_id: "e6", state: "thinking", updated_at: "2026-12-30T00:00:00Z" }]);
check("기존 데이터 합집합", legacy.states.e4 === "joined" && legacy.states.e5 === "cannot_join");
check("classifications 테이블 복구", legacy.states.e6 === "thinking");

// 5) 설정은 최신 수정 쪽이 이긴다.
const sA = prof({}, {}, { interests: ["아이패드"], settingsUpdatedAt: 100 });
const sB = prof({}, {}, { interests: ["맥북"], settingsUpdatedAt: 200,
  cash: { enabled: true, min: 500000, cats: ["cash"] } });
const sMerged = mergeProfiles(mergeProfiles(null, sA), sB);
check("최신 설정 승리", sMerged.interests[0] === "맥북" && sMerged.cash.enabled === true);
const sStale = mergeProfiles(sMerged, sA);
check("옛 설정 재전송은 무시", sStale.interests[0] === "맥북");

console.log(failures ? `\n${failures}건 실패` : "\n전부 통과");
process.exit(failures ? 1 : 0);
