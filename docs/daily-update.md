# 매일 업데이트를 외부 배포판까지 반영하기

현재 매일 낮 12시(KST) 업데이트는 Muse 공간과 관리자 DB를 갱신한다.
외부 배포판(`https://event-picker.2020pipeman.workers.dev/`)은 GitHub
`2020pipeman/event_picker`의 `public/data/events.json`을 읽으므로, 같은
실행에서 아래 단계를 이어서 해야 외부에도 반영된다. cron 자체 수정은
부모 에이전트가 담당한다.

## cron 실행 순서

1. 기존 규칙대로 신규 이벤트를 공식 상세페이지 기준으로 검증해 Muse
   공간과 관리자 DB에 추가한다. 공모전 제외, 공식 링크 필수, 중복 제외.
2. 최신 이벤트 목록을 getstate JSON으로 export해 `/tmp/getstate.json`에 둔다.
   (getstate를 못 얻으면 `~/workspace/event-db` 파일 기준으로 변환하되,
   그 경우 Muse 공간에만 있는 교정은 빠질 수 있음을 보고에 남긴다.)
3. 변환·검증·push를 한 번에 실행한다.

   ```bash
   cd ~/workspace/event-service-external
   python3 scripts/update_external.py --from-getstate /tmp/getstate.json --push
   ```

4. 검증 오류가 있으면 스크립트가 push 전에 멈춘다. 오류를 고치기 전에는
   외부 배포판을 갱신했다고 보고하지 않는다.
5. push가 끝나면 Cloudflare가 자동 배포한다. 배포 후 외부 링크에서
   이벤트 건수와 신규 이벤트가 보이는지 확인한다.

## 참여 방법 품질 규칙

- 참여 방법 요약은 실제 행동 단계로 쓴다. 본 이벤트와 추가 혜택
  (소문내기, 댓글 이벤트 등)은 구분해서 적는다.
- `SNS 팔로우·댓글`, `친구 초대`, `잔고 유지`처럼 특징 태그만 나열한
  요약은 `scripts/validate_seed.py`가
  `태그형 참여 방법 검수 필요` 경고로 표시하고,
  `scripts/convert_seed.py`가 `audit/participation-p1.md` 검수 목록에 남긴다.
- 경고가 있는 이벤트는 임의로 단계를 만들지 말고 공식페이지를 다시
  확인해 원본 참여 방법을 고친 뒤 다음 변환에 반영한다.
- 공식페이지로 확인해 바로잡은 항목은 `convert_seed.py`의
  `PARTICIPATION_OVERRIDES`에 넣어, 원본이 아직 태그형이어도 매일 변환
  때 잘못된 요약으로 되돌아가지 않게 한다.
  (예: NH농협은행 올원 연말 감사제 — 본 이벤트는 NH올원뱅크 앱 응모,
  추가 이벤트 1은 SNS 팔로우·친구 태그 소문내기, 추가 이벤트 2는
  나에게 한마디 댓글.)

## push되는 파일

- `public/data/events.json` — 외부 프론트엔드가 읽는 이벤트 데이터
- `supabase/seed.sql` — 2단계 Supabase seed
- `audit/participation-p1.json`, `audit/participation-p1.md` — 참여 방법 검수 목록
