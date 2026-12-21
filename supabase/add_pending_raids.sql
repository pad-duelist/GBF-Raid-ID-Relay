-- 「ID待ち」行（サポーター選択画面に入った時点の早期送信）の保存用テーブル
-- Supabase の SQL Editor でまとめて実行してください。何度実行しても問題ありません。
--
-- ・保存しておくことで、ページを後から開いた人・リロードした人にも「ID待ち」行が表示される
-- ・参戦（start.json）時の送信で raids に正式な行が入ると、ここの行は削除される
-- ・参戦されずに放置された行は10分で表示されなくなり、そのうち自動で削除される
--
-- 未実行でも既存機能は動きます（その場合「ID待ち」は配信のみで、後から開いた人には出ません）。

create table if not exists public.pending_raids (
  group_id         uuid        not null,
  raid_internal_id text        not null,
  quest_id         text,
  supporter_suffix text,
  boss_name        text,
  hp_percent       double precision,
  member_current   integer,
  member_max       integer,
  user_name        text,
  sender_user_id   uuid,
  created_at       timestamptz not null default now(),
  primary key (group_id, raid_internal_id)
);

create index if not exists pending_raids_group_created_idx
  on public.pending_raids (group_id, created_at desc);

-- サーバー（service role）からのみ読み書きする
alter table public.pending_raids enable row level security;

-- ------------------------------------------------------------
-- クエストID → ボス名・サポーターURL末尾 の記録（add_quest_supporter_map.sql と同じ）
-- 未作成だと、サポーター選択画面の時点でボス名が分からず「ID待ち」行を出せないことがある
-- ------------------------------------------------------------
create table if not exists public.quest_supporter_map (
  quest_id         text primary key,
  supporter_suffix text,
  boss_name        text,
  updated_at       timestamptz not null default now()
);

alter table public.quest_supporter_map enable row level security;

notify pgrst, 'reload schema';
