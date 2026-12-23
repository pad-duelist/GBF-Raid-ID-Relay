-- 管理画面 (/admin/masters) で編集するマスタ (旧スプレッドシートの各タブ) の保存先。
-- 1タブ = 1行。rows に行の配列をそのまま入れる。
--   battles    … Image          (boss_name, image, series)
--   blocklist  … ブロックリスト (boss_name)
--   name_map   … 統合           (before, after)
--   series_max … 表示人数設定   (series, max)
--   damage     … アルバハ設定   (name, user_id, damage)
-- 行が無いキーは、これまで通りスプレッドシート (CSV) を読む。
-- サービスロールからしか触らないので RLS を有効にしてポリシーは作らない。
create table if not exists public.admin_masters (
  key text primary key,
  rows jsonb not null default '[]'::jsonb,
  version integer not null default 1,
  updated_at timestamptz not null default now(),
  updated_by uuid
);

alter table public.admin_masters enable row level security;
