-- 両送り期間の照合（読み取りのみ）。中継で受けた投稿と旧経路の投稿を突き合わせる。
-- 直近10分は処理途中の可能性があるので除く。

-- 1) 中継には届いたのに raids に無い（旧経路側の欠け）
select 'relay_only' as kind, s.group_name, s.raid_id, s.boss_name, s.sender_user_id, s.created_at
from public.raids_relay_shadow s
where s.created_at between now() - interval '1 day' and now() - interval '10 minutes'
  and not exists (
    select 1 from public.raids r
    where r.group_id = s.group_id and r.raid_id = s.raid_id
      and r.created_at between s.created_at - interval '90 minutes' and s.created_at + interval '90 minutes'
  )
order by s.created_at desc;

-- 2) 両送りしている人の投稿で、raids にあるのに中継に無い（中継側の欠け。0件が目標）
--    同じレイドを先に別の人が投稿していた場合は中継で重複排除されるので、raid_id 単位で比べる。
--    先に投稿したのが旧版の拡張機能の人だと、その分もここに出る（欠けではない）。
select 'legacy_only' as kind, r.group_name, r.raid_id, r.boss_name, r.sender_user_id, r.created_at
from public.raids r
where r.created_at between now() - interval '1 day' and now() - interval '10 minutes'
  and r.created_at > (select min(created_at) from public.raids_relay_shadow)
  and r.sender_user_id::text in (select distinct sender_user_id from public.raids_relay_shadow)
  and not exists (
    select 1 from public.raids_relay_shadow s
    where s.group_id = r.group_id and s.raid_id = r.raid_id
      and s.created_at between r.created_at - interval '90 minutes' and r.created_at + interval '90 minutes'
  )
order by r.created_at desc;
