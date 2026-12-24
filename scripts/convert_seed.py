#!/usr/bin/env python3
"""Muse getstate export 또는 event-db JSON을 외부 배포용 seed로 변환한다.

출력:
  public/data/events.json   프론트엔드(1단계, 로그인 없음)가 읽는 정규화 데이터
  supabase/seed.sql         Supabase에 upsert 하는 seed (dedupe_key 기준 멱등)

사용:
  python3 scripts/convert_seed.py --from-event-db ~/workspace/event-db
  python3 scripts/convert_seed.py --from-getstate ./getstate-export.json
"""
import argparse, hashlib, json, pathlib, re, sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
PHONE_RE = re.compile(r"01[016789]-?\d{3,4}-?\d{4}")

def scrub(text):
    if not isinstance(text, str):
        return text
    text = EMAIL_RE.sub("공식페이지에 안내된 이메일", text)
    return PHONE_RE.sub("공식페이지에 안내된 연락처", text)

def dedupe_key(title, url):
    return hashlib.sha256(f"{title.strip()}|{url.strip()}".encode()).hexdigest()[:32]

def prize_value(p):
    return p.get("face_value_krw") or p.get("estimated_market_value_krw") or 0

def normalize(raw):
    title = scrub(raw.get("title") or raw.get("canonical_title") or "")
    url = raw.get("official_url") or raw.get("officialUrl") or ""
    if not title or not url:
        return None
    tiers = raw.get("prize_tiers") or raw.get("prizes") or ([raw["prize"]] if raw.get("prize") else [])
    prizes = []
    for p in tiers:
        prizes.append({
            "rank_label": p.get("rank_label") or p.get("rankLabel"),
            "prize_name": scrub(p.get("prize_name") or p.get("prizeName") or p.get("name") or ""),
            "prize_type": p.get("prize_type") or p.get("prizeType") or p.get("type"),
            "quantity": p.get("quantity"),
            "face_value_krw": p.get("face_value_krw", p.get("faceValueKrw")),
            "estimated_market_value_krw": p.get("estimated_market_value_krw", p.get("estimatedMarketValueKrw")),
            "selection_method": p.get("selection_method") or p.get("selectionMethod"),
        })
    prizes = [p for p in prizes if p["prize_name"]]
    prizes.sort(key=prize_value, reverse=True)  # 1인당 경품가액 높은 순
    steps = raw.get("participation_steps") or []
    if not steps:  # 초기 파일은 조건 설명이 참여 방법 역할을 한다
        steps = [c.get("description") or c.get("title") for c in (raw.get("conditions") or [])]
        steps = [s for s in steps if s]
    if not steps and raw.get("participationMethod"):
        steps = [s for s in str(raw["participationMethod"]).split("\n") if s.strip()]
    est = raw.get("resource_estimate") or (raw.get("estimates") or [{}])[0]
    confidence = raw.get("confidence_score", raw.get("confidence", 0.5))
    return {
        "dedupe_key": raw.get("dedupe_key") or raw.get("dedupeKey") or dedupe_key(title, url),
        "title": title,
        "organizer": scrub(raw.get("organizer") or ""),
        "category": raw.get("category"),
        "event_type": raw.get("event_type") or raw.get("eventType") or "draw",
        "start_at": raw.get("start_at") or raw.get("startAt"),
        "deadline_at": raw.get("deadline_at") or raw.get("deadlineAt"),
        "deadline_precision": raw.get("deadline_precision") or raw.get("deadlinePrecision") or "day",
        "announcement_at": raw.get("announcement_date") or raw.get("announcementAt"),
        "announcement_note": scrub(raw.get("announcement_note") or raw.get("announcementNote") or ""),
        "official_url": url,
        "eligibility_summary": scrub(raw.get("eligibility_summary") or raw.get("eligibilitySummary") or ""),
        "participation_summary": [scrub(s) for s in steps],
        "prerequisite_tags": raw.get("prerequisite_tags") or raw.get("prerequisiteTags") or [],
        "max_prize_value_krw": raw.get("max_prize_value_krw") or raw.get("maxPrizeValueKrw")
            or max([prize_value(p) for p in prizes], default=None),
        "confidence_score": confidence,
        "needs_detail_check": bool(confidence is not None and confidence <= 0.5),
        "prizes": prizes,
        "conditions": [
            {"condition_type": c.get("type") or c.get("conditionType") or "other",
             "title": scrub(c.get("title") or ""), "description": scrub(c.get("description") or ""),
             "numeric_value": c.get("numeric_value", c.get("numericValue")),
             "numeric_unit": c.get("numeric_unit", c.get("numericUnit"))}
            for c in (raw.get("conditions") or [])],
        "resource_estimate": {
            "minutes_min": est.get("estimated_minutes_min", est.get("minutesMin")),
            "minutes_max": est.get("estimated_minutes_max", est.get("minutesMax")),
            "upfront_spend_krw": est.get("upfront_spend_krw", est.get("upfrontSpendKrw", 0)) or 0,
            "locked_amount_krw": est.get("locked_amount_krw", est.get("lockedAmountKrw", 0)) or 0,
            "locked_days": est.get("locked_days", est.get("lockedDays", 0)) or 0,
            "visit_required": bool(est.get("travel_required", est.get("travelRequired", False))),
            "sns_public_required": bool(est.get("sns_public_required", est.get("snsRequired", False))),
            "new_account_required": bool(est.get("new_account_required", est.get("newAccountRequired", False))),
            "new_card_required": bool(est.get("new_card_required", est.get("newCardRequired", False))),
            "repeat_required": bool(est.get("recurring_obligation", est.get("recurringObligation", False))),
            "privacy_level": est.get("privacy_level", est.get("privacyLevel", 0)) or 0,
            "assumptions": scrub(est.get("assumptions") or est.get("note") or ""),
        },
    }

def load_event_db(path):
    names = ["events_2026-12-23.json", "events_noncontest_2026-12-23.json",
             "events_all_2026-12-23.json"]
    rows = []
    for name in names:
        f = pathlib.Path(path) / name
        if f.exists():
            rows += json.loads(f.read_text(encoding="utf-8"))
    # 전수 감사 교정 적용: corrected_record로 교체하고 remove 판정은 제외한다.
    corr_file = pathlib.Path(path) / "audit_2026-12-23/corrections.json"
    if corr_file.exists():
        corrections = json.loads(corr_file.read_text(encoding="utf-8"))
        by_title = {c.get("match_title"): c for c in corrections}
        merged = []
        for row in rows:
            c = by_title.get(row.get("title"))
            if c and c.get("verdict") == "remove":
                continue
            if c and c.get("corrected_record"):
                row = {**row, **c["corrected_record"]}
            merged.append(row)
        rows = merged
    # 발표일 조사 결과 병합 (제목 기준, 기존 값 우선)
    ann_file = pathlib.Path(path) / "announcement_dates_2026-12-23.json"
    if ann_file.exists():
        ann = {a.get("title"): a for a in json.loads(ann_file.read_text(encoding="utf-8"))}
        for row in rows:
            a = ann.get(row.get("title"))
            if a:
                row.setdefault("announcement_date", a.get("announcement_date") or a.get("announcement_at"))
                if not row.get("announcement_date"):
                    row["announcement_date"] = a.get("announcement_date") or a.get("announcement_at")
                row.setdefault("announcement_note", a.get("announcement_note"))
    for f in sorted(pathlib.Path(path).glob("events_daily_*.json")):
        rows += json.loads(f.read_text(encoding="utf-8"))
    return rows

def sql_str(v):
    if v is None:
        return "null"
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, (int, float)):
        return str(v)
    return "'" + str(v).replace("'", "''") + "'"

def sql_array(values):
    if not values:
        return "'{}'::text[]"
    return "array[" + ",".join(sql_str(v) for v in values) + "]::text[]"

def write_seed_sql(events, out):
    lines = ["-- 자동 생성 seed. dedupe_key 기준 멱등 upsert. 직접 수정하지 말 것.", "begin;"]
    for e in events:
        lines.append(
            "insert into public.events (dedupe_key,title,organizer,category,event_type,start_at,deadline_at,"
            "deadline_precision,announcement_at,announcement_note,official_url,eligibility_summary,"
            "participation_summary,prerequisite_tags,max_prize_value_krw,confidence_score,needs_detail_check) values ("
            + ",".join([sql_str(e["dedupe_key"]), sql_str(e["title"]), sql_str(e["organizer"]),
                        sql_str(e["category"]), sql_str(e["event_type"]), sql_str(e["start_at"]),
                        sql_str(e["deadline_at"]), sql_str(e["deadline_precision"]), sql_str(e["announcement_at"]),
                        sql_str(e["announcement_note"]), sql_str(e["official_url"]), sql_str(e["eligibility_summary"]),
                        sql_array(e["participation_summary"]), sql_array(e["prerequisite_tags"]),
                        sql_str(e["max_prize_value_krw"]), sql_str(e["confidence_score"]),
                        sql_str(e["needs_detail_check"])])
            + ") on conflict (dedupe_key) do update set title=excluded.title, deadline_at=excluded.deadline_at,"
              "announcement_at=excluded.announcement_at, participation_summary=excluded.participation_summary,"
              "max_prize_value_krw=excluded.max_prize_value_krw, needs_detail_check=excluded.needs_detail_check,"
              "updated_at=now();")
        lines.append(
            "delete from public.prizes where event_id = (select id from public.events where dedupe_key = "
            + sql_str(e["dedupe_key"]) + ");")
        for i, p in enumerate(e["prizes"]):
            lines.append(
                "insert into public.prizes (event_id,rank_label,prize_name,prize_type,quantity,face_value_krw,"
                "estimated_market_value_krw,selection_method,sort_order) select id,"
                + ",".join([sql_str(p["rank_label"]), sql_str(p["prize_name"]), sql_str(p["prize_type"]),
                            sql_str(p["quantity"]), sql_str(p["face_value_krw"]),
                            sql_str(p["estimated_market_value_krw"]), sql_str(p["selection_method"]), str(i)])
                + " from public.events where dedupe_key = " + sql_str(e["dedupe_key"]) + ";")
    lines.append("commit;")
    out.write_text("\n".join(lines) + "\n", encoding="utf-8")

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--from-event-db")
    ap.add_argument("--from-getstate")
    args = ap.parse_args()
    if args.from_getstate:
        data = json.loads(pathlib.Path(args.from_getstate).read_text(encoding="utf-8"))
        rows = data.get("events", data) if isinstance(data, dict) else data
        source = f"getstate export: {args.from_getstate}"
    elif args.from_event_db:
        rows = load_event_db(args.from_event_db)
        source = f"event-db files: {args.from_event_db}"
    else:
        sys.exit("--from-event-db 또는 --from-getstate 중 하나가 필요하다")
    by_key = {}
    for raw in rows:
        e = normalize(raw)
        if e:
            by_key[e["dedupe_key"]] = e
    events = sorted(by_key.values(), key=lambda e: (e["deadline_at"] or "9999", e["title"]))
    out_json = ROOT / "public/data/events.json"
    out_json.parent.mkdir(parents=True, exist_ok=True)
    out_json.write_text(json.dumps(
        {"source": source, "count": len(events), "events": events},
        ensure_ascii=False, indent=1), encoding="utf-8")
    write_seed_sql(events, ROOT / "supabase/seed.sql")
    print(f"{source}: 원본 {len(rows)}건 → 중복 제거 후 {len(events)}건")
    print(f"  {out_json}")
    print(f"  {ROOT / 'supabase/seed.sql'}")

if __name__ == "__main__":
    main()
