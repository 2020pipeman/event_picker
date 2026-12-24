#!/usr/bin/env python3
"""public/data/events.json 검증: 중복, 공식 URL, 경품·참여방법 누락, 연락처 잔존."""
import json, pathlib, re, sys
ROOT = pathlib.Path(__file__).resolve().parent.parent
data = json.loads((ROOT / "public/data/events.json").read_text(encoding="utf-8"))
events = data["events"]
errors, warnings = [], []
# 실제 단계가 아니라 특징 태그만 나열한 요약은 검수 대상으로 경고한다.
TAG_ONLY_STEPS = {
    "SNS 팔로우·댓글", "SNS 팔로우", "SNS 댓글", "친구 초대", "친구 태그",
    "잔고 유지", "구매", "상품 구매", "제품 구매", "방문", "매장 방문",
    "오프라인 방문", "현장 방문", "현장 참여", "회원가입", "신규 회원가입",
    "앱 설치", "공유", "댓글", "팔로우", "좋아요", "리그램", "결제", "주문",
    "순입금", "자산 입금", "자산 이전", "계좌 개설", "카드 발급", "자동이체",
    "상담", "견적 상담",
    "설문 응답", "설문 참여", "미션 참여", "미션 완료", "이벤트 참여",
    "유튜브 댓글", "인스타그램 댓글", "인스타그램 팔로우", "유튜브 구독",
    "SNS 좋아요", "SNS 공유", "SNS 공개 게시", "리뷰 작성", "후기 작성",
    "강의 수강", "영상 시청", "퀴즈 참여", "투표 참여", "응모", "신청",
    "인증", "제출", "게임 참여", "체험 참여",
}
def is_tag_only(steps):
    normalized = [re.sub(r"\s+", " ", str(x)).strip(" .·/-") for x in steps if str(x).strip()]
    return bool(normalized) and all(x in TAG_ONLY_STEPS for x in normalized)
def is_overcompressed(steps):
    normalized = [re.sub(r"\s+", " ", str(x)).strip(" .·/-") for x in steps if str(x).strip()]
    if not normalized:
        return True
    if all(x in TAG_ONLY_STEPS for x in normalized):
        return True
    return len(normalized) == 1 and len(normalized[0]) <= 10 and not re.search(
        r"(\d|만원|이상|매일|매주|후|위해|대상|제품|상품|강의|영상|매장|현장)", normalized[0])
keys = [e["dedupe_key"] for e in events]
if len(keys) != len(set(keys)):
    errors.append("dedupe_key 중복")
for e in events:
    added = e.get("added_at")
    if added is not None and not re.match(r"^\d{4}-\d{2}-\d{2}", str(added)):
        errors.append(f"added_at 형식 오류: {e['title']}")
    if not e["official_url"].startswith("http"):
        errors.append(f"공식 URL 없음: {e['title']}")
    if not e["prizes"]:
        warnings.append(f"경품 없음: {e['title']}")
    if not e["participation_summary"]:
        warnings.append(f"참여 방법 요약 없음: {e['title']}")
    elif is_tag_only(e["participation_summary"]):
        warnings.append(
            f"태그형 참여 방법 검수 필요: {e['organizer']} | {e['title']} "
            f"({' / '.join(e['participation_summary'])})")
    elif is_overcompressed(e["participation_summary"]):
        warnings.append(
            f"축약 참여 방법 검수 필요(핵심 행동·부담 확인): {e['organizer']} | {e['title']} "
            f"({' / '.join(e['participation_summary'])})")
    candidates = e.get("feature_candidates") or []
    if not isinstance(candidates, list):
        errors.append(f"feature_candidates 형식 오류: {e['title']}")
    else:
        cand_keys = [c.get("key") for c in candidates if isinstance(c, dict)]
        if len(cand_keys) != len(set(cand_keys)):
            errors.append(f"feature_candidates 중복: {e['title']}")
        for c in candidates:
            if not isinstance(c, dict) or not c.get("key") or not c.get("label") \
                    or not c.get("keywords"):
                errors.append(f"feature_candidates 항목 오류: {e['title']}")
                break
blob = json.dumps(events, ensure_ascii=False)
if re.search(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}", blob):
    errors.append("이메일 주소 잔존")
print(f"이벤트 {len(events)}건 / 오류 {len(errors)}건 / 경고 {len(warnings)}건")
for x in errors[:20]:
    print("ERROR", x)
for x in warnings[:50]:
    print("WARN ", x)
sys.exit(1 if errors else 0)
