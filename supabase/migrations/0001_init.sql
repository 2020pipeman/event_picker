-- 이벤트 서비스 외부 배포 스키마 (Supabase Postgres)
-- 핵심: 이벤트 사실(event_features 연결 행)은 공통으로 한 번 저장하고,
-- 사용자별 차이는 가중치(user_feature_weights)로만 둔다.
create extension if not exists pgcrypto;

create table if not exists public.events (
  id uuid primary key default gen_random_uuid(),
  dedupe_key text not null unique,            -- title+official_url 해시
  title text not null,
  organizer text not null,
  category text,
  event_type text not null default 'draw',
  start_at timestamptz,
  deadline_at timestamptz,
  deadline_precision text not null default 'day',
  announcement_at timestamptz,
  announcement_note text,
  official_url text not null,
  eligibility_summary text,
  participation_summary text[] not null default '{}',  -- [참여 방법 요약] 단계
  prerequisite_tags text[] not null default '{}',      -- 기존 보유·가입 필수인 경우만
  max_prize_value_krw bigint,
  confidence_score numeric(4,3) not null default 0.5,
  needs_detail_check boolean not null default false,   -- '상세 내용 직접 확인 필요'
  evidence_notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists events_deadline_idx on public.events (deadline_at);
create index if not exists events_category_idx on public.events (category);

create table if not exists public.prizes (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  rank_label text,
  prize_name text not null,
  prize_type text,                            -- cash/gift_card/product/travel/points/other
  quantity int,
  face_value_krw bigint,                      -- 공식 명시 금액만
  estimated_market_value_krw bigint,          -- 추정가는 여기에만
  selection_method text,
  sort_order int not null default 0           -- 1인당 경품가액 높은 순
);
create index if not exists prizes_event_idx on public.prizes (event_id, sort_order);

create table if not exists public.event_conditions (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  condition_type text not null,
  title text not null,
  description text,
  numeric_value numeric,
  numeric_unit text
);

create table if not exists public.resource_estimates (
  event_id uuid primary key references public.events(id) on delete cascade,
  minutes_min int, minutes_max int,
  upfront_spend_krw bigint not null default 0,
  spend_kind text check (spend_kind in ('substitutable','additional','none')), -- 생활비 대체 / 추가 지출
  locked_amount_krw bigint not null default 0,
  locked_days int not null default 0,
  visit_required boolean not null default false,
  sns_public_required boolean not null default false,
  friend_invite_required boolean not null default false,
  share_boost boolean not null default false,        -- 공유 시 확률 상승 (기본 감점 0)
  account_kind text check (account_kind in ('existing_ok','new_required','none')),
  card_kind text check (card_kind in ('existing_ok','new_required','none')),
  repeat_required boolean not null default false,
  privacy_level int not null default 0,
  assumptions text
);

-- 특징 사전: 공통 특징과 개인 특징이 같은 테이블에 행으로 들어간다.
create table if not exists public.features (
  id uuid primary key default gen_random_uuid(),
  key text not null unique,
  label text not null,
  description text,
  owner_user_id uuid,                          -- null이면 공통 특징
  is_common boolean not null default true,
  created_at timestamptz not null default now()
);

-- 이벤트-특징 연결 행은 공통으로 한 번만 만든다.
create table if not exists public.event_features (
  event_id uuid not null references public.events(id) on delete cascade,
  feature_id uuid not null references public.features(id) on delete cascade,
  value numeric not null default 1,
  confidence numeric(4,3) not null default 0.5,
  primary key (event_id, feature_id)
);

-- 사용자 데이터 (2단계 로그인 이후 사용. 1단계는 브라우저 저장)
create table if not exists public.profiles (
  user_id uuid primary key,
  taste_text text,                             -- 주관식 내 취향
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table if not exists public.user_event_states (
  user_id uuid not null,
  event_id uuid not null references public.events(id) on delete cascade,
  state text not null check (state in ('joined','thinking','not_interested','cannot_join')),
  reason text,
  updated_at timestamptz not null default now(),
  primary key (user_id, event_id)
);
create table if not exists public.user_interests (
  user_id uuid not null,
  label text not null,
  primary key (user_id, label)
);
create table if not exists public.user_cash_settings (
  user_id uuid primary key,
  enabled boolean not null default false,
  min_amount_krw bigint,
  categories text[] not null default '{}'      -- cash/gift_card/points/cashback
);
create table if not exists public.user_feature_weights (
  user_id uuid not null,
  feature_id uuid not null references public.features(id) on delete cascade,
  weight numeric not null default 0,           -- 양수=선호, 음수=회피. 공유 확률 상승 기본 0
  source text not null default 'learned',      -- learned/manual/taste_text
  updated_at timestamptz not null default now(),
  primary key (user_id, feature_id)
);
create table if not exists public.push_subscriptions (
  user_id uuid not null,
  endpoint text not null,
  subscription jsonb not null,
  created_at timestamptz not null default now(),
  primary key (user_id, endpoint)
);
create table if not exists public.import_runs (
  id uuid primary key default gen_random_uuid(),
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  added_count int not null default 0,
  skipped_count int not null default 0,
  notes text
);

-- RLS: 이벤트 데이터는 공개 읽기, 쓰기는 service_role(수집 작업)만.
-- 사용자 데이터는 본인 행만.
alter table public.events enable row level security;
alter table public.prizes enable row level security;
alter table public.event_conditions enable row level security;
alter table public.resource_estimates enable row level security;
alter table public.features enable row level security;
alter table public.event_features enable row level security;
do $$ begin
  create policy events_read on public.events for select using (true);
exception when duplicate_object then null; end $$;
do $$ begin
  create policy prizes_read on public.prizes for select using (true);
exception when duplicate_object then null; end $$;
do $$ begin
  create policy conditions_read on public.event_conditions for select using (true);
exception when duplicate_object then null; end $$;
do $$ begin
  create policy estimates_read on public.resource_estimates for select using (true);
exception when duplicate_object then null; end $$;
do $$ begin
  create policy features_read on public.features for select using (is_common or owner_user_id = auth.uid());
exception when duplicate_object then null; end $$;
do $$ begin
  create policy event_features_read on public.event_features for select using (true);
exception when duplicate_object then null; end $$;

alter table public.profiles enable row level security;
alter table public.user_event_states enable row level security;
alter table public.user_interests enable row level security;
alter table public.user_cash_settings enable row level security;
alter table public.user_feature_weights enable row level security;
alter table public.push_subscriptions enable row level security;
do $$ begin
  create policy profiles_own on public.profiles for all using (user_id = auth.uid()) with check (user_id = auth.uid());
exception when duplicate_object then null; end $$;
do $$ begin
  create policy states_own on public.user_event_states for all using (user_id = auth.uid()) with check (user_id = auth.uid());
exception when duplicate_object then null; end $$;
do $$ begin
  create policy interests_own on public.user_interests for all using (user_id = auth.uid()) with check (user_id = auth.uid());
exception when duplicate_object then null; end $$;
do $$ begin
  create policy cash_own on public.user_cash_settings for all using (user_id = auth.uid()) with check (user_id = auth.uid());
exception when duplicate_object then null; end $$;
do $$ begin
  create policy weights_own on public.user_feature_weights for all using (user_id = auth.uid()) with check (user_id = auth.uid());
exception when duplicate_object then null; end $$;
do $$ begin
  create policy push_own on public.push_subscriptions for all using (user_id = auth.uid()) with check (user_id = auth.uid());
exception when duplicate_object then null; end $$;
