-- ランキングの日次集計を毎日実行にする
--
-- ランキングは「前日以前 = raid_stats_*_daily」「当日 = raids」から集計するが、
-- 日次集計が毎月1回しか動いておらず、前回の集計日以降〜前日の投稿が表示されなかった。
begin;

-- 1. 未集計の日を補完（最後の集計日は途中までの可能性があるので集計し直す）
--    raids は読むだけ。backfill_all_raid_stats() は、削除ジョブで一部が消えた最古の日を
--    少ない件数で上書きしてしまうため使わない。
select public.aggregate_raids_daily(d::date)
from generate_series(
  (select max(stat_date) from public.raid_stats_poster_daily)::timestamp,
  ((now() at time zone 'UTC') + interval '4 hours')::date - interval '1 day',
  interval '1 day'
) as d;

-- 2. 月1回の全期間集計を、毎日の集計に置き換える
select cron.unschedule('aggregate-raids-monthly');

-- 毎日 JST 05:05 (UTC 20:05)。実行に失敗した日があっても翌日以降に補えるよう直近3日分を集計
select cron.schedule(
  'aggregate-raids-daily',
  '5 20 * * *',
  $cron$SELECT public.aggregate_raids_daily((now() AT TIME ZONE 'Asia/Tokyo')::date - n) FROM generate_series(1, 3) AS n$cron$
);

commit;
