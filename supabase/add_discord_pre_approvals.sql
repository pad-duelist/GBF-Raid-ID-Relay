-- 管理画面 (/admin) の「Discord ID を指定して先に許可する」用。
-- 相手がまだ一度もログインしていない時点で許可を予約しておき、
-- 初回ログイン後に /api/profile/groups が group_memberships へ移す。
-- サービスロールからしか触らないので RLS を有効にしてポリシーは作らない。
create table if not exists public.discord_pre_approvals (
  discord_id text not null,
  group_id uuid not null references public.groups(id) on delete cascade,
  created_by uuid,
  created_at timestamptz not null default now(),
  primary key (discord_id, group_id)
);

alter table public.discord_pre_approvals enable row level security;
