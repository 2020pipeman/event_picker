#!/usr/bin/env python3
"""루돌뿌 관리자 DB에서 상용 events.json을 만든다.

배포기준(주최사~마감일 7개 셀 모두 채워짐, '확인불가' 아님, 마감
지나지 않음)을 충족하고 카드형식 변환에 성공한 행만 새 목록에 넣는다.
특성 11개 값은 features(셀 전문)와 feature_inputs(가중치 계산용
정규화 입력)로 함께 포함한다. 카드 화면에는 표시되지 않는다.

기존 상용 목록에 있던 행은 카테고리·로고·등록일 등 관리자 DB에 없는
필드를 기존 값으로 유지한다. 배포기준에서 빠진 기존 행 중 마감이
지난 행은 참여완료 탭 표시를 위해 남기고, 마감이 지나지 않은 행은
목록에서 뺀다.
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
    prizes, errors = [], []
    lines = [l.strip() for l in re.split(r"\n+", text) if l.strip()]
    if not lines:
        errors.append("경품 셀이 비어 있습니다")
    for raw in lines:
        line = re.sub(r"^[-•*·]\s*", "", raw)
        rank = None
        m = re.match(r"^(\d+\s*등|대상|최우수상|우수상|장려상)\s*[:.)]?\s+", line)
        if m:
            rank = re.sub(r"\s+", "", m.group(1))
            line = line[m.end():]
        face = None
        manwon = list(re.finditer(r"([\d,]+(?:\.\d+)?)\s*만원", line))
        won = list(re.finditer(r"([\d,]+)\s*원", line))
        if manwon:
            m = manwon[-1]
            face = round(float(m.group(1).replace(",", "")) * 10000)
            line = line[:m.start()] + " " + line[m.end():]
        elif won:
            m = won[-1]
            face = int(m.group(1).replace(",", ""))
            line = line[:m.start()] + " " + line[m.end():]
        quantity = None
        m = re.search(r"(\d[\d,]*)\s*명", line)
        if m:
            quantity = int(m.group(1).replace(",", ""))
            line = line[:m.start()] + " " + line[m.end():]
        else:
            m = re.search(r"(전원|선착순)", line)
            if m:
                line = line[:m.start()] + " " + line[m.end():]
        name = re.sub(r"[\s:·,()/\-]+", " ", line).strip()
        if not name or re.fullmatch(r"[\d\s]+", name):
            errors.append(f'경품 줄을 나누지 못했습니다: "{raw}"')
            continue
        prizes.append({
            "rank_label": rank,
            "prize_name": name,
            "prize_type": "other",
            "quantity": quantity,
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
            "logo_domain": base.get("logo_domain") or host,
            "logo_url": base.get("logo_url") or "",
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
    # 마감이 지난 기존 행은 참여완료 탭 표시를 위해 남긴다.
    kept_ended = [
        e for e in live["events"]
        if e["dedupe_key"] not in converted_keys
        and (e.get("deadline_at") or "")[:10] < today
    ]
    dropped = [
        e for e in live["events"]
        if e["dedupe_key"] not in converted_keys
        and (e.get("deadline_at") or "")[:10] >= today
    ]
    events = converted + kept_ended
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
        "kept_ended": len(kept_ended),
        "dropped_future": len(dropped),
        "dropped_titles": [e["title"] for e in dropped],
        "total": len(events),
        "added": len([e for e in converted
                      if e["dedupe_key"] not in live_by_key]),
    }, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
