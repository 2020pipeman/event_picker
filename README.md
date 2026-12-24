# 이벤트 서비스 외부 배포 (1단계)

Muse 공간 `ibenteu-seobiseu`를 Muse를 쓰지 않는 사용자도 쓸 수 있게 외부 배포하기 위한 골격이다.
1단계 목표는 **로그인 없는 버전**이다. 이벤트 목록은 정적 JSON으로 읽고, 참여 상태·관심 경품·현금성 설정·내 취향 문장은 브라우저 `localStorage`에 저장한다.

## 구조

- `public/` — 정적 프론트엔드 (빌드 도구 없이 그대로 배포 가능)
- `public/data/events.json` — seed 변환 결과 (프론트엔드가 읽는 이벤트 데이터)
- `scripts/convert_seed.py` — Muse `getstate` export 또는 `~/workspace/event-db/*.json`을 정규화 JSON + Supabase seed SQL로 변환
- `scripts/validate_seed.py` — 변환 결과 검증 (중복, 공식 URL, 경품·참여방법 누락)
- `supabase/migrations/0001_init.sql` — Supabase Postgres 스키마 + RLS
- `docs/deploy.md` — GitHub / Cloudflare Pages / Vercel / Supabase 연결 절차
- `.github/workflows/daily-import.yml` — 매일 수집 작업 골격 (기본 비활성, 수동 실행만)

## 로컬 실행

```bash
python3 scripts/convert_seed.py --from-event-db ~/workspace/event-db
python3 scripts/validate_seed.py
python3 -m http.server 5173 --directory public
# http://localhost:5173
```

Muse 공간에서 export한 `getstate` JSON이 있으면 그쪽이 최신이다.

```bash
python3 scripts/convert_seed.py --from-getstate ./getstate-export.json
```

## 원칙

- 비밀키는 이 저장소에 넣지 않는다. `.env.example`의 이름만 참고하고 실제 값은 배포 서비스 환경변수 / GitHub Secrets에만 둔다.
- 공식페이지 링크가 있는 이벤트만 본 DB에 넣는다. 앱 전용·확인 불가 이벤트는 후보로 분리한다.
- 당첨 인원은 추천 가중치에 넣지 않는다. 공유 시 확률 상승은 기본 감점 0, 사용자별 학습으로만 반영한다.
- 카드·계좌는 기존 보유 가능 / 신규 발급 필수, 지출은 생활비 대체 가능 / 추가 지출 발생으로 분리한다.
- 공식 본문을 직접 확인하지 못한 이벤트는 `needs_detail_check = true`로 구분한다.
