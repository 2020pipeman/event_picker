# 배포 절차 (사용자가 해야 하는 계정 연결)

이 저장소에는 비밀키가 없다. 아래 계정 연결은 사용자가 직접 해야 한다.

## 1. GitHub 저장소 만들기
1. GitHub에서 새 저장소를 만든다 (예: `event-service`).
2. 이 폴더를 push 한다.
   ```bash
   git init && git add . && git commit -m "external deployment phase 1"
   git branch -M main
   git remote add origin <저장소 URL>
   git push -u origin main
   ```

## 2. 프론트엔드 배포 (둘 중 하나)
- Cloudflare Pages: 저장소 연결 → Framework preset `None`, Build command 비움, Output directory `public`.
- Vercel: 저장소 연결 → Framework preset `Other`, Output directory `public`.

이후 `main`에 push하면 자동 배포된다.

## 3. Supabase 프로젝트 만들기 (2단계에서 사용)
1. Supabase에서 새 프로젝트를 만든다.
2. SQL Editor에서 `supabase/migrations/0001_init.sql`을 실행한다.
3. `scripts/convert_seed.py`가 만든 `supabase/seed.sql`을 실행해 이벤트를 넣는다.
4. Project Settings → API에서 URL과 anon key를 확인한다. **service_role key는 프론트엔드에 넣지 않는다.**
5. 배포 서비스 환경변수에 `SUPABASE_URL`, `SUPABASE_ANON_KEY`를 등록한다.

## 4. 매일 수집 (3단계)
- GitHub Actions Secrets에 `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`를 등록한다.
- `.github/workflows/daily-import.yml`의 schedule 주석을 해제한다.
- 수집 스크립트는 공식페이지 검증 통과분만 upsert 한다.

## 5. 로그인·알림 (4단계)
- Supabase Auth 이메일/카카오 로그인 활성화 후 `localStorage` 상태를 `user_event_states` 등으로 동기화한다.
- 발표일 웹 푸시는 `push_subscriptions` 테이블과 발송 작업을 추가한다.
