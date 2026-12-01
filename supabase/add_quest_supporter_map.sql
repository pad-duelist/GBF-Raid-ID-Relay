-- クエストごとのサポーターURL末尾・ボス名の記録テーブル
-- Supabase の SQL Editor で実行してください。
--
-- 用途:
--  1) サポーター遷移URLの末尾（例: 1/5/0/7）をクエストIDから引けるようにする
--  2) サポーター選択画面に入った時点（ボス名がまだ分からない）で、クエストIDからボス名を判別して流す
--
-- 中身は参戦時（start.json）の送信から自動で埋まります。

create table if not exists public.quest_supporter_map (
  quest_id         text primary key,
  supporter_suffix text,
  boss_name        text,
  updated_at       timestamptz not null default now()
);

-- サーバー（service role）からのみ読み書きする
alter table public.quest_supporter_map enable row level security;

notify pgrst, 'reload schema';
