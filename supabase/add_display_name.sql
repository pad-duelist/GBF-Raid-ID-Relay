-- サイト側で設定する表示名
-- Supabase の SQL Editor で実行してください（未実行でも既存機能は従来どおり動きます）
--
-- これまでは拡張機能のオプションで入力した「ハンドルネーム」を送信ごとに raids.user_name に
-- 保存していた。今後は拡張機能はユーザーIDだけを送り、名前は profiles.display_name を使う。

alter table public.profiles
  add column if not exists display_name text;

-- 既存ユーザーは「最後に拡張機能から送った名前」を初期値にする（名前が変わらないように）
update public.profiles p
set display_name = latest.user_name
from (
  select distinct on (sender_user_id)
    sender_user_id, btrim(user_name) as user_name
  from public.raids
  where sender_user_id is not null
    and user_name is not null
    and btrim(user_name) <> ''
    and btrim(user_name) <> 'extension-user'
  order by sender_user_id, created_at desc
) latest
where p.user_id::text = latest.sender_user_id::text
  and (p.display_name is null or btrim(p.display_name) = '');

-- PostgREST のスキーマキャッシュを即時更新
notify pgrst, 'reload schema';
