// app/api/relay/persist/route.ts
// 中継（DO）からのバッチ保存。表示は済んでいるので、ここが遅れても画面には影響しない。
// 2xx 以外を返すと DO が同じバッチを再送する。relay_key の一意制約で重複は無視される。
//
//   persist="live"   … raids に保存し、「ID待ち」行・クエスト記録も更新する
//   persist="shadow" … 両送り中の投稿。raids へは旧経路が書くため、照合用の raids_relay_shadow に保存する
//
// 事前に supabase/add_relay.sql を実行しておくこと。
import { NextRequest, NextResponse } from "next/server";
import { getServiceClient } from "@/lib/adminAuth";
import { getDisplayNames } from "@/lib/displayNames";
import { sameSecret, syncRelayConfig } from "@/lib/relay";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

const MAX_EVENTS = 500;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type RelayEvent = {
  type: "raid" | "pending" | "retract";
  seq: number;
  group: string;
  persist: "live" | "shadow";
  row: any;
};

const isValid = (e: any): e is RelayEvent =>
  ["raid", "pending", "retract"].includes(e?.type) &&
  Number.isSafeInteger(e.seq) &&
  UUID_RE.test(String(e.group)) &&
  ["live", "shadow"].includes(e.persist) &&
  !!e.row &&
  (e.type === "raid" ? !!e.row.raid_id : !!e.row.raid_internal_id);

// 再送しても成功しない、値そのものの誤り（22: 不正な値、23: 制約違反）
const isRowError = (error: any) => /^2[23]/.test(String(error?.code ?? ""));

async function insertRows(table: any, rows: any[]): Promise<void> {
  if (rows.length === 0) return;
  const insert = (r: any[]) => table().upsert(r, { onConflict: "relay_key", ignoreDuplicates: true });
  const { error } = await insert(rows);
  if (!error) return;
  if (!isRowError(error)) throw new Error(error.message);
  // 1件の不正な行でバッチ全体が止まらないよう、1件ずつ入れて駄目な行だけ捨てる
  for (const row of rows) {
    const { error: e } = await insert([row]);
    if (!e) continue;
    if (!isRowError(e)) throw new Error(e.message);
    console.error("[relay/persist] row rejected:", row.relay_key, e.message);
  }
}

export async function POST(req: NextRequest) {
  const auth = req.headers.get("authorization") ?? "";
  if (!sameSecret(auth.replace(/^Bearer /, ""), process.env.PERSIST_SECRET)) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  const body = await req.json().catch(() => null);
  if (!Array.isArray(body?.events) || body.events.length > MAX_EVENTS) {
    return NextResponse.json({ error: "bad_payload" }, { status: 400 });
  }
  const sb: any = getServiceClient();
  if (!sb) return NextResponse.json({ error: "server_not_configured" }, { status: 500 });

  const events: RelayEvent[] = body.events.filter(isValid);
  if (events.length < body.events.length) {
    console.error("[relay/persist] invalid events skipped:", body.events.length - events.length);
  }

  try {
    const [names, groupNames] = await Promise.all([
      getDisplayNames(sb, events.map((e) => e.row.sender_user_id)),
      loadGroupNames(sb, Array.from(new Set(events.map((e) => e.group)))),
    ]);
    const nameOf = (row: any) => names.get(String(row.sender_user_id ?? "")) ?? row.user_name ?? null;
    const raidRow = ({ seq, group, row }: RelayEvent) => ({
      relay_key: `${group}:${row.raid_id}:${seq}`,
      group_id: group,
      group_name: groupNames.get(group) ?? group,
      raid_id: row.raid_id,
      boss_name: row.boss_name ?? null,
      battle_name: row.battle_name ?? null,
      hp_value: row.hp_value ?? null,
      hp_percent: row.hp_percent ?? null,
      member_current: row.member_current ?? null,
      member_max: row.member_max ?? null,
      user_name: nameOf(row),
      sender_user_id: row.sender_user_id,
      created_at: row.created_at,
      raid_internal_id: row.raid_internal_id ?? null,
      quest_id: row.quest_id ?? null,
      supporter_suffix: row.supporter_suffix ?? null,
    });

    const raids = events.filter((e) => e.type === "raid");
    const live = raids.filter((e) => e.persist === "live");
    await Promise.all([
      insertRows(() => sb.from("raids"), live.map(raidRow)),
      insertRows(
        () => sb.from("raids_relay_shadow"),
        raids.filter((e) => e.persist === "shadow").map(raidRow)
      ),
    ]);

    // 以下は補助データ。失敗しても投稿は保存済みなので、再送はさせない
    await Promise.all([
      updatePending(sb, events.filter((e) => e.persist === "live"), nameOf),
      learnQuests(sb, live),
      syncRelayConfig(),
    ]);
    return NextResponse.json({ ok: true, saved: raids.length });
  } catch (e) {
    console.error("[relay/persist] failed; relay will retry:", e);
    return NextResponse.json({ error: "save_failed" }, { status: 500 });
  }
}

async function loadGroupNames(sb: any, ids: string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const { data, error } = await sb.from("groups").select("id,name").in("id", ids);
  if (error) throw new Error(error.message);
  return new Map((data ?? []).map((g: any) => [String(g.id), String(g.name ?? g.id)]));
}

// 「ID待ち」行（pending_raids）を、バッチ内の最後の状態に合わせる
async function updatePending(sb: any, events: RelayEvent[], nameOf: (row: any) => string | null) {
  const last = new Map<string, RelayEvent>();
  for (const e of events) {
    if (e.row.raid_internal_id) last.set(`${e.group}:${e.row.raid_internal_id}`, e);
  }
  const all = Array.from(last.values());
  const add = all
    .filter((e) => e.type === "pending")
    .map(({ group, row }) => ({
      group_id: group,
      raid_internal_id: row.raid_internal_id,
      quest_id: row.quest_id,
      supporter_suffix: row.supporter_suffix,
      boss_name: row.boss_name,
      hp_percent: row.hp_percent,
      member_current: row.member_current,
      member_max: row.member_max,
      user_name: nameOf(row),
      sender_user_id: row.sender_user_id,
      created_at: row.created_at,
    }));
  const remove = new Map<string, string[]>();
  for (const e of all) {
    if (e.type === "pending") continue;
    remove.set(e.group, (remove.get(e.group) ?? []).concat(e.row.raid_internal_id));
  }
  const jobs: any[] = Array.from(remove.entries()).map(([group, ids]) =>
    sb.from("pending_raids").delete().eq("group_id", group).in("raid_internal_id", ids)
  );
  if (add.length > 0) {
    const purgeBefore = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    jobs.push(
      sb.from("pending_raids").upsert(add, {
        onConflict: "group_id,raid_internal_id",
        ignoreDuplicates: true,
      }),
      sb.from("pending_raids").delete().lt("created_at", purgeBefore)
    );
  }
  for (const { error } of await Promise.all(jobs)) {
    if (error) console.warn("[relay/persist] pending_raids:", error.message);
  }
}

// クエストID → ボス名・末尾 の記録（末尾が無い行で既存の末尾を消さないよう分けて書く）
async function learnQuests(sb: any, events: RelayEvent[]) {
  const quests = new Map<string, any>();
  for (const { row } of events) {
    if (!row.quest_id || !row.boss_name) continue;
    quests.set(row.quest_id, {
      quest_id: row.quest_id,
      boss_name: row.boss_name,
      updated_at: new Date().toISOString(),
      ...(row.supporter_suffix ? { supporter_suffix: row.supporter_suffix } : {}),
    });
  }
  const rows = Array.from(quests.values());
  for (const part of [rows.filter((r) => r.supporter_suffix), rows.filter((r) => !r.supporter_suffix)]) {
    if (part.length === 0) continue;
    const { error } = await sb.from("quest_supporter_map").upsert(part, { onConflict: "quest_id" });
    if (error) console.warn("[relay/persist] quest_supporter_map:", error.message);
  }
}
