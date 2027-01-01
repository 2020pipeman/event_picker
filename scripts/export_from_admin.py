#!/usr/bin/env python3
"""루돌뿌 관리자 DB에서 상용 events.json을 만든다.

배포기준(주최사~마감일 7개 셀 모두 채워짐, '확인불가' 아님, 마감
지나지 않음)을 충족하고 카드형식 변환에 성공한 행만 새 목록에 넣는다.
특성 11개 값은 features(셀 전문)와 feature_inputs(가중치 계산용
정규화 입력)로 함께 포함한다. 카드 화면에는 표시되지 않는다.

기존 상용 목록에 있던 행은 카테고리·로고·등록일 등 관리자 DB에 없는
필드를 기존 값으로 유지한다. 공개 목록은 배포기준 충족 변환분만으로
구성한다. 마감이 지난 이벤트는 공개 파일에 남기지 않으며, 참여완료한
본인에게만 프론트엔드가 브라우저·서버 기록으로 참여완료 탭에 보여준다.
"""
import argparse
import json
import re
import sqlite3
import sys
from datetime import datetime, timedelta, timezone
from urllib.parse import urlparse

FEATURE_KEYS = [
    "top_value", "guaranteed", "repeat", "additional_spend",
    "locked", "visit", "sns_post", "invite", "share_boost",
    "new_signup_required", "transfer_required",
]

# 관리자 actions.ts MEMBER_WEIGHT_GROUPS와 같은 선택지 표기.
FEATURE_OPTIONS = {
    "guaranteed": [("yes", ["있음"]), ("no", ["없음"])],
    "repeat": [("required", ["반복필수"]), ("optional", ["반복가능"]),
               ("impossible", ["반복불가"])],
    "additional_spend": [("extra", ["지출발생"]), ("substitute", ["수단변경"]),
                         ("none", ["없음"])],
    "locked": [("yes", ["있음"]), ("no", ["없음"])],
    "visit": [("required", ["방문필수"]), ("not_required", ["불필요"])],
    "sns_post": [("post", ["게시물작성", "게시물"]),
                 ("comment", ["댓글등", "댓글", "팔로우", "좋아요"]),
                 ("not_required", ["불필요"])],
    "invite": [("required", ["초대필수"]), ("not_required", ["불필요"])],
    "share_boost": [("possible", ["상승가능"]), ("none", ["없음"])],
    "new_signup_required": [("required", ["신규필수", "신규가입필수"]),
                            ("not_required", ["필수아님"])],
    "transfer_required": [("required", ["이동필수", "타사이동필수"]),
                          ("not_required", ["필수아님"])],
}

# 최고가액 금액 구간(만원). 관리자 TOP_VALUE_BRACKETS와 같다.
TOP_VALUE_BRACKETS = [
    ("lt_10", 0, 10), ("10_50", 10, 50), ("50_100", 50, 100),
    ("100_500", 100, 500), ("500_1000", 500, 1000),
    ("gte_1000", 1000, float("inf")),
]


def top_value_input(text):
    compact = re.sub(r"[\s,]", "", text)
    if not compact or "판단불가" in compact:
        return None
    manwon = None
    m = re.search(r"([\d.]+)억원", compact)
    if m:
        manwon = float(m.group(1)) * 10000
    else:
        m = re.search(r"([\d.]+)만원", compact)
        if m:
            manwon = float(m.group(1))
        else:
            m = re.search(r"([\d.]+)원", compact)
            if m:
                manwon = float(m.group(1)) / 10000
    if manwon is None or manwon <= 0:
        return None
    for key, lo, hi in TOP_VALUE_BRACKETS:
        if lo <= manwon < hi:
            return {"key": f"top_value:{key}", "value": 1}
    return None


def feature_inputs(cells):
    inputs = []
    for feature in FEATURE_KEYS:
        text = cells.get(feature)
        if not text:
            continue
        if feature == "top_value":
            item = top_value_input(text)
            if item:
                inputs.append(item)
            continue
        compact = re.sub(r"\s", "", text)
        if not compact or compact.startswith("판단불가"):
            continue
        found = []
        for option, labels in FEATURE_OPTIONS[feature]:
            positions = [compact.find(label) for label in labels]
            positions = [p for p in positions if p >= 0]
            if positions:
                found.append((min(positions), f"{feature}:{option}"))
        found.sort()
        if not found:
            continue
        if feature == "additional_spend":
            spends = [f for f in found if f[1] != "additional_spend:none"]
            picked = spends if spends else found[:1]
            inputs.extend({"key": k, "value": 1} for _, k in picked)
        else:
            inputs.append({"key": found[0][1], "value": 1})
    return inputs


def parse_prizes(text):
    """경품 셀 양식 "{경품명} {대상인원} {1인당 가액}"을 오른쪽부터 나눈다.

    인원수와 가액만 떼어내고 경품명은 셀에 적힌 표현 그대로 보존한다.
    경품명 안의 금액 표기(예: "3만원권", "현금 100만원")를 풀어 쓰거나
    콤마를 공백으로 바꾸지 않는다. 가액 앞의 "약"은 가액 표현의 일부라
    경품명에 남기지 않는다.
    """
    prizes, errors = [], []
    lines = [l.strip() for l in re.split(r"\n+", text) if l.strip()]
    if not lines:
        errors.append("경품 셀이 비어 있습니다")
    for raw in lines:
        line = re.sub(r"^[-•*·]\s*", "", raw).strip()
        rank = None
        m = re.match(r"^(\d+\s*등|대상|최우수상|우수상|장려상)\s*[:.)]?\s+", line)
        if m:
            rank = re.sub(r"\s+", "", m.group(1))
            line = line[m.end():].strip()
        rest = line
        face = None
        # 1) 맨 끝 가액만 떼어낸다. 경품명 안 금액 표기(예: "상품권 3천원",
        #    "구매지원금 5만원")는 대상인원 앞이라 그대로 보존된다.
        #    가액 표기: "약/최대" 접두, 억원·만원·천원·백원·원(숫자와 단위
        #    사이 공백 허용, 예: "100만 원"), 범위("32만~55만원",
        #    "100원~1만 원"), 달러("849달러", "849달러(약 113만원)",
        #    "약 $185 USD" — 환산하지 않고 face는 null),
        #    "판단불가/확인불가/가액 미공시"류 가액 자리 표기.
        unit_won = {"억원": 100000000, "만원": 10000, "천원": 1000,
                    "백원": 100, "원": 1}
        m = re.search(
            r"(?:^|\s)(?:약|최대|최소)?\s*[\d,]+(?:\.\d+)?\s*"
            r"(?:억|만|천|백)?\s*원?\s*~\s*"
            r"([\d,]+(?:\.\d+)?)\s*"
            r"(억원|만원|천원|백원|만\s*원|천\s*원|백\s*원|억\s*원|원)\s*$",
            rest)
        if m:
            face = round(float(m.group(1).replace(",", ""))
                         * unit_won[re.sub(r"\s", "", m.group(2))])
            rest = rest[:m.start()].strip()
        else:
            m = re.search(
                r"(?:^|\s)(?:약|최대|최소)?\s*([\d,]+(?:\.\d+)?)\s*"
                r"(억원|만원|천원|백원|만\s*원|천\s*원|백\s*원|억\s*원|원)\s*$",
                rest)
            if m:
                amount = float(m.group(1).replace(",", ""))
                unit = unit_won[re.sub(r"\s", "", m.group(2))]
                face = round(amount * unit)
                rest = rest[:m.start()].strip()
            else:
                m = re.search(
                    r"(?:^|\s)(?:약|최대|최소)?\s*(?:"
                    r"[\d,]+(?:\.\d+)?\s*달러(?:\s*\(약\s*[\d,]+(?:\.\d+)?\s*"
                    r"(?:억원|만원|천원|백원|원)\))?"
                    r"|\$\s*[\d,]+(?:\.\d+)?(?:\s*USD)?"
                    r"|[\d,]+(?:\.\d+)?\s*USD)\s*$",
                    rest)
                if m:
                    # 달러 가액은 환산하지 않는다(face null). 이름에서만 뗀다.
                    rest = rest[:m.start()].strip()
                else:
                    m = re.search(
                        r"(?:^|\s)(?:(?:가액|금액|가격)\s*)?"
                        r"(?:판단불가|미확인|확인불가|미공개|미공시|미표기|미공지|미표시)\s*$", rest)
                    if m:
                        rest = rest[:m.start()].strip()
        # 2) 가액 바로 앞 대상인원: "10명" / "전원" / "조건 충족자 전원" 등.
        #    숫자가 아닌 문구는 quantity_text에 그대로 담아 카드에 표기한다.
        quantity = None
        quantity_text = None
        m = re.search(r"(?:^|\s)(\d[\d,]*)\s*(만)?\s*명\s*$", rest)
        if m:
            quantity = int(m.group(1).replace(",", "")) * (10000 if m.group(2) else 1)
            rest = rest[:m.start()].strip()
            # "선착순 100명"의 선착순은 대상 문구라 이름에 남기지 않는다.
            m2 = re.search(r"(?:^|\s)선착순\s*$", rest)
            if m2:
                quantity_text = f"선착순 {quantity:,}명"
                quantity = None
                rest = rest[:m2.start()].strip()
        if quantity is None and quantity_text is None:
            m = re.search(r"(?:^|\s)(\d[\d,]*)\s*(팀|인|건|편)\s*$", rest)
            if m:
                quantity_text = f"{m.group(1)}{m.group(2)}"
                rest = rest[:m.start()].strip()
        if quantity is None and quantity_text is None:
            m = re.search(
                r"(?:^|\s)("
                r"조건\s*충족자\s*전원|조건충족시\s*전원|조건\s*충족\s*시\s*전원|"
                r"\S+\s+(?:작성자|고객|회원|구매자|가입자|신청자|참여자|응모자|이용자|당선자)\s*전원|"
                r"각\s*부문\s*당선자|전원|선착순|모두)\s*$",
                rest)
            if m:
                quantity_text = re.sub(r"\s+", " ", m.group(1)).strip()
                rest = rest[:m.start()].strip()
        if quantity is None and quantity_text is None:
            # 인원 미공시류는 표시할 문구가 아니라 이름에서만 떼어낸다.
            # 대상인원 자리에 접두어 없이 '확인불가'만 적힌 형태
            # (예: "현금 최대 300만원 확인불가 300만원")도 인원 없음으로 본다.
            # 접두어 없는 형태는 뒤 괄호까지 삼키지 않는다. 삼키면
            # "인원 미공시 가액 미공시 (모델 미공시)"에서 가액 쪽
            # 미공시와 괄호만 떨어져 "인원 미공시 가액"이 남는다.
            # 그 형태는 아래 2-1 반복 제거가 순서대로 떼어낸다.
            m = re.search(
                r"(?:^|\s)(?:"
                r"(?:당첨\s*인원|대상\s*인원|인원수|인원)\s*"
                r"(?:미공개|미확인|확인불가|미공시|미표기|판단불가|미공지|미표시)"
                r"(?:\s*\([^)]*\))?"
                r"|(?:미공개|미확인|확인불가|미공시|미표기|판단불가|미공지|미표시)"
                r")\s*$",
                rest)
            if m:
                rest = rest[:m.start()].strip()
        # 2-1) 말미에 남은 미표기/미공시류 표기 제거: "(모델 미공시)",
        #      "인원 미공시(EVENT 02 총 141명 중)", "금액 미표기" 등.
        for _ in range(4):
            m = re.search(
                r"(?:\s*\([^)]*(?:미표기|미공시|확인불가|판단불가|미공개|미확인|미공지|미표시)[^)]*\)"
                r"|(?:당첨\s*인원|대상\s*인원|인원수|인원|가액|금액|가격)\s*"
                r"(?:미표기|미공시|확인불가|판단불가|미공개|미확인|미공지|미표시)(?:\s*\([^)]*\))?"
                r"|미표기|미공시|확인불가|판단불가|미공개|미확인|미공지|미표시"
                r"|(?:^|\s)가액)\s*$", rest)
            if not m:
                break
            rest = rest[:m.start()].strip()
        # 3) 남은 앞부분이 경품명. 표현은 그대로 두고 공백만 정리한다.
        name = re.sub(r"\s+", " ", rest).strip(" :·,-")
        if not name or re.fullmatch(r"[\d\s]+", name):
            errors.append(f'경품 줄을 나누지 못했습니다: "{raw}"')
            continue
        prizes.append({
            "rank_label": rank,
            "prize_name": name,
            "prize_type": "other",
            "quantity": quantity,
            "quantity_text": quantity_text,
            "face_value_krw": face,
            "estimated_market_value_krw": face,
            "selection_method": None,
        })
    if not prizes and not errors:
        errors.append("경품 목록으로 나눈 항목이 없습니다")
    return prizes, errors


def parse_participation(text):
    steps = []
    for line in text.split("\n"):
        step = re.sub(r"^(?:\d+\s*[.)]|[-•*·])\s*", "", line.strip()).strip()
        if step:
            steps.append(step)
    return steps


def filled(v):
    return bool(v and v.strip() and v.strip() != "확인불가")


def date_value(v):
    if not filled(v):
        return None
    return v.strip().replace(".", "-")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--admin-db", required=True)
    parser.add_argument("--live", required=True, help="현재 상용 events.json")
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    today = datetime.now(timezone(timedelta(hours=9))).strftime("%Y-%m-%d")
    live = json.load(open(args.live, encoding="utf-8"))
    live_by_key = {e["dedupe_key"]: e for e in live["events"]}

    con = sqlite3.connect(f"file:{args.admin_db}?mode=ro", uri=True)
    con.row_factory = sqlite3.Row
    rows = con.execute("""
        SELECT e.id, e.title, e.official_url,
               m.external_dedupe_key AS event_key,
               x.organizer, x.event_title, x.prize, x.participation_method,
               x.eligibility, x.start_date, x.deadline_date,
               x.announcement_date
        FROM events e
        LEFT JOIN event_identity_mappings m ON m.event_id = e.id
        LEFT JOIN organized_extracted_fields x ON x.event_id = e.id
    """).fetchall()
    feature_rows = con.execute(
        "SELECT event_id, column_key, value FROM feature_column_values"
    ).fetchall()
    cells_by_event = {}
    for fr in feature_rows:
        if fr["value"] and fr["value"].strip():
            cells_by_event.setdefault(fr["event_id"], {})[fr["column_key"]] = \
                fr["value"].strip()

    # 로고 수집 단계(주최사 확정 이후) 결과: 주최사 단위 캐시를 우선 쓴다.
    # base 병합의 옛 로고가 새 로고 단계 값을 덮지 않는다.
    logos_by_organizer = {}
    tables = {r[0] for r in con.execute(
        "SELECT name FROM sqlite_master WHERE type='table'")}
    if "organizer_logos" in tables:
        cols = {r[1] for r in con.execute("PRAGMA table_info(organizer_logos)")}
        name_col = next((c for c in ("organizer", "organizer_name", "name")
                         if c in cols), None)
        if name_col:
            for lr in con.execute("SELECT * FROM organizer_logos"):
                d = dict(lr)
                logo_url = (d.get("logo_url") or "").strip()
                logo_domain = (d.get("logo_domain") or "").strip()
                if logo_url or logo_domain:
                    logos_by_organizer[(d.get(name_col) or "").strip()] = (
                        logo_domain, logo_url)

    converted, failed = [], []
    feature_complete = 0
    for r in rows:
        criterion = all(filled(r[k]) for k in (
            "organizer", "event_title", "prize", "participation_method",
            "eligibility", "start_date", "deadline_date",
        )) and (date_value(r["deadline_date"]) or "") >= today
        if not criterion:
            continue
        reasons = []
        if not r["event_key"]:
            reasons.append("이벤트ID가 없습니다")
        if not (r["official_url"] or "").strip():
            reasons.append("공식링크가 없습니다")
        prizes, prize_errors = parse_prizes(r["prize"] or "")
        reasons.extend(prize_errors)
        participation = parse_participation(r["participation_method"] or "")
        if not participation:
            reasons.append("참여방법을 단계로 나누지 못했습니다")
        if reasons:
            failed.append({"event_key": r["event_key"],
                           "title": r["event_title"], "reasons": reasons})
            continue
        cells = cells_by_event.get(r["id"], {})
        inputs = feature_inputs(cells)
        input_features = {i["key"].split(":")[0] for i in inputs}
        if len(input_features) == len(FEATURE_KEYS):
            feature_complete += 1
        base = dict(live_by_key.get(r["event_key"], {}))
        host = urlparse(r["official_url"]).hostname or ""
        event = {
            "dedupe_key": r["event_key"],
            "added_at": base.get("added_at") or today,
            "title": r["event_title"].strip(),
            "organizer": r["organizer"].strip(),
            "category": base.get("category") or "",
            "event_type": base.get("event_type") or "draw",
            "start_at": date_value(r["start_date"]),
            "deadline_at": date_value(r["deadline_date"]),
            "deadline_precision": base.get("deadline_precision") or "day",
            "announcement_at": date_value(r["announcement_date"]),
            "announcement_note": base.get("announcement_note") or "",
            "winner_url": base.get("winner_url") or "",
            "logo_domain": (logos_by_organizer.get(r["organizer"].strip(), ("", ""))[0]
                            or base.get("logo_domain") or host),
            "logo_url": (logos_by_organizer.get(r["organizer"].strip(), ("", ""))[1]
                         or base.get("logo_url") or ""),
            "official_url": r["official_url"].strip(),
            "eligibility_summary": r["eligibility"].strip(),
            "participation_summary": participation,
            "prerequisite_tags": base.get("prerequisite_tags") or [],
            "max_prize_value_krw": max(
                [p["face_value_krw"] or 0 for p in prizes] or [0]) or None,
            "confidence_score": base.get("confidence_score"),
            "needs_detail_check": base.get("needs_detail_check") or False,
            "prizes": prizes,
            "conditions": base.get("conditions") or [],
            "resource_estimate": base.get("resource_estimate"),
            "feature_candidates": base.get("feature_candidates") or [],
            "features": {k: cells.get(k) for k in FEATURE_KEYS},
            "feature_inputs": inputs,
        }
        converted.append(event)

    converted_keys = {e["dedupe_key"] for e in converted}
    # 공개 목록은 배포기준 충족 변환분만이다. 마감 지난 기존 행도 남기지
    # 않는다(참여완료 본인 표시는 프론트엔드 스냅샷·서버 기록이 맡는다).
    removed = [
        e for e in live["events"] if e["dedupe_key"] not in converted_keys
    ]
    removed_ended = [
        e for e in removed if (e.get("deadline_at") or "")[:10] < today
    ]
    dropped = [e for e in removed if e not in removed_ended]
    events = converted
    out = {
        "source": f"admin export {today} (ibenteu-db-gwanrija)",
        "count": len(events),
        "events": events,
    }
    with open(args.out, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=1)
    print(json.dumps({
        "today": today,
        "converted": len(converted),
        "failed": failed,
        "feature_complete": feature_complete,
        "feature_missing": len(converted) - feature_complete,
        "removed_ended": len(removed_ended),
        "removed_total": len(removed),
        "dropped_future": len(dropped),
        "dropped_titles": [e["title"] for e in dropped],
        "total": len(events),
        "added": len([e for e in converted
                      if e["dedupe_key"] not in live_by_key]),
    }, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
