-- DO中継（/api/relay/persist）からの保存用
-- Supabase の SQL Editor で実行してください。何度実行しても問題ありません。
-- 既存の行は変更しません（relay_key は NULL のまま。NULL 同士は重複扱いになりません）。

-- 1) 中継の再送で同じ投稿が2回入らないようにするキー
--    ※ (group_id, raid_id) の一意制約にはできない。従来は同じレイドを参加者それぞれが
--      投稿した行が残っており、参戦IDも長期間では使い回されるため。
alter table public.raids add column if not exists relay_key text;
create unique index if not exists raids_relay_key_uidx on public.raids (relay_key);

-- 2) 両送り期間の照合用（raids へは旧経路が書くので、二重計上を避けて別に保存する）
create table if not exists public.raids_relay_shadow (
  relay_key        text primary key,
  group_id         uuid not null,
  group_name       text,
  raid_id          text not null,
  boss_name        text,
  battle_name      text,
  hp_value         double precision,
  hp_percent       double precision,
  member_current   integer,
  member_max       integer,
  user_name        text,
  sender_user_id   text,
  created_at       timestamptz not null default now(),
  raid_internal_id text,
  quest_id         text,
  supporter_suffix text
);
create index if not exists raids_relay_shadow_group_raid_idx
  on public.raids_relay_shadow (group_id, raid_id);

-- サーバー（service role）からのみ読み書きする
alter table public.raids_relay_shadow enable row level security;

notify pgrst, 'reload schema';
