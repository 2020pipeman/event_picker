#!/usr/bin/env python3
"""public/data/events.json 검증: 중복, 공식 URL, 경품·참여방법 누락, 연락처 잔존."""
import json, pathlib, re, sys
ROOT = pathlib.Path(__file__).resolve().parent.parent
data = json.loads((ROOT / "public/data/events.json").read_text(encoding="utf-8"))
events = data["events"]
errors, warnings = [], []
keys = [e["dedupe_key"] for e in events]
if len(keys) != len(set(keys)):
    errors.append("dedupe_key 중복")
for e in events:
    if not e["official_url"].startswith("http"):
        errors.append(f"공식 URL 없음: {e['title']}")
    if not e["prizes"]:
        warnings.append(f"경품 없음: {e['title']}")
    if not e["participation_summary"]:
        warnings.append(f"참여 방법 요약 없음: {e['title']}")
blob = json.dumps(events, ensure_ascii=False)
if re.search(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}", blob):
    errors.append("이메일 주소 잔존")
print(f"이벤트 {len(events)}건 / 오류 {len(errors)}건 / 경고 {len(warnings)}건")
for x in errors[:20]:
    print("ERROR", x)
for x in warnings[:20]:
    print("WARN ", x)
sys.exit(1 if errors else 0)
