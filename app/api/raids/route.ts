// app/api/raids/route.ts
import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { getUserDamageOverrideMap } from "@/lib/userDamageOverrides";
import { computeRangeUtc, type RankingPeriod } from "@/lib/rankingRange";
import { applyDisplayNames, getDisplayNames } from "@/lib/displayNames";

import crypto from "crypto";

export const dynamic = "force-dynamic";

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY!;
const supabase = createClient(supabaseUrl, supabaseKey, {
  auth: { persistSession: false },
});
const sb: any = supabase; // ★ビルドの型深掘り回避

// ===== Realtime broadcast 用チャンネル名（推測されにくいように secret で署名） =====
const REALTIME_CHANNEL_SECRET = process.env.REALTIME_CHANNEL_SECRET || "";

function realtimeChannelNameForGroup(groupUuid: string): string {
  if (!REALTIME_CHANNEL_SECRET) return `raids:${groupUuid}`;

  const sig = crypto
    .createHmac("sha256", REALTIME_CHANNEL_SECRET)
    .update(groupUuid)
    .digest("hex")
    .slice(0, 16);

  return `raids:${groupUuid}:${sig}`;
}

async function broadcastRaid(channelName: string, payload: any, event: string = "raid") {
  try {
    const ch = sb.channel(channelName);

    await new Promise<void>((resolve) => {
      const t = setTimeout(() => resolve(), 1200);
      ch.subscribe((status: string) => {
        if (status === "SUBSCRIBED") {
          clearTimeout(t);
          resolve();
        }
      });
    });

    await ch.send({
      type: "broadcast",
      event,
      payload,
    });

    await sb.removeChannel(ch);
  } catch (e) {
    console.error("[realtime broadcast] failed:", e);
  }
}

// ===== created_at を日本時間(JST)のISO(+09:00)に差し替える（返却・配信用） =====
function toJstIsoString(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;

  const parts = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(d);

  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
  const yyyy = get("year");
  const mm = get("month");
  const dd = get("day");
  const hh = get("hour");
  const mi = get("minute");
  const ss = get("second");

  return `${yyyy}-${mm}-${dd}T${hh}:${mi}:${ss}+09:00`;
}

// ===== 定数: 特殊ボスの判定 =====
const ULT_BAHAMUT_NAME = "Lv200 アルティメットバハムート";
const ULT_BAHAMUT_HP_THRESHOLD_DEFAULT = 70000000;

// ===== groupId 解決（Apoklisi -> UUID） =====
function isUuidLike(s: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    s
  );
}

async function resolveGroupUuidCandidates(groupIdParam: string): Promise<string[]> {
  const candidates = new Set<string>();

  if (isUuidLike(groupIdParam)) {
    candidates.add(groupIdParam);
    return Array.from(candidates);
  }

  try {
    const r = await sb.from("groups").select("id").eq("slug", groupIdParam).limit(10);
    if (!r.error && r.data?.length) {
      for (const row of r.data) {
        const id = String(row?.id ?? "");
        if (id && isUuidLike(id)) candidates.add(id);
      }
    }
  } catch {}

  try {
    const r = await sb.from("groups").select("id").eq("name", groupIdParam).limit(10);
    if (!r.error && r.data?.length) {
      for (const row of r.data) {
        const id = String(row?.id ?? "");
        if (id && isUuidLike(id)) candidates.add(id);
      }
    }
  } catch {}

  try {
    const r = await sb.from("groups").select("id").eq("group_name", groupIdParam).limit(10);
    if (!r.error && r.data?.length) {
      for (const row of r.data) {
        const id = String(row?.id ?? "");
        if (id && isUuidLike(id)) candidates.add(id);
      }
    }
  } catch {}

  return Array.from(candidates);
}

async function findMembershipMatchedGroupId(opts: {
  groupIdParam: string;
  userId: string;
}): Promise<
  | { ok: true; matchedGroupId: string; status: string | null }
  | { ok: false; statusCode: number; reason: string; resolvedGroupIds?: string[] }
> {
  const { groupIdParam, userId } = opts;

  const resolvedGroupIds = await resolveGroupUuidCandidates(groupIdParam);
  if (resolvedGroupIds.length === 0) {
    return { ok: false, statusCode: 404, reason: "group_not_found", resolvedGroupIds };
  }

  for (const gid of resolvedGroupIds) {
    const { data, error } = await sb
      .from("group_memberships")
      .select("id,status,group_id,user_id")
      .eq("group_id", gid)
      .eq("user_id", userId)
      .maybeSingle();

    if (error) {
      console.error("membership check error:", error);
      return { ok: false, statusCode: 500, reason: "membership_check_failed", resolvedGroupIds };
    }

    if (!data) continue;

    const status = ((data as any)?.status as string | null | undefined) ?? null;
    if (status && ["removed", "banned", "disabled", "inactive"].includes(status)) {
      return { ok: false, statusCode: 403, reason: "status_blocked", resolvedGroupIds };
    }

    return { ok: true, matchedGroupId: gid, status };
  }

  return { ok: false, statusCode: 403, reason: "not_member", resolvedGroupIds };
}

// ===== ボス名ブロックリスト関連 =====
const BOSS_BLOCKLIST_CSV_URL =
  process.env.BOSS_BLOCKLIST_CSV_URL ?? process.env.NEXT_PUBLIC_BOSS_BLOCKLIST_CSV_URL;

let bossBlockList: Set<string> | null = null;
let lastBossBlockListFetched = 0;
const BOSS_BLOCKLIST_TTL = 5 * 60 * 1000;

function normalizeBossName(name: string): string {
  return (name ?? "")
    .replace(/\u00A0/g, " ") // NBSP(見えない空白)
    .replace(/\u3000/g, " ") // 全角スペース
    .replace(/\r/g, "")      // CR混入対策
    .replace(/\s+/g, " ")    // 連続空白を1つに
    .trim();
}
async function loadBossBlockList(): Promise<Set<string>> {
  const now = Date.now();

  if (bossBlockList && now - lastBossBlockListFetched < BOSS_BLOCKLIST_TTL) {
    return bossBlockList;
  }

  if (!BOSS_BLOCKLIST_CSV_URL) {
    bossBlockList = new Set();
    lastBossBlockListFetched = now;
    return bossBlockList;
  }

  try {
    const res = await fetch(BOSS_BLOCKLIST_CSV_URL, { cache: "no-store" });
    if (!res.ok) throw new Error(`Failed to fetch blocklist: ${res.status}`);
    const text = await res.text();

    const lines = text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    const set = new Set<string>();
    for (const line of lines) {
      const first = line.split(",")[0]?.trim();
      if (!first) continue;
      if (first.toLowerCase() === "boss_name") continue;
      set.add(normalizeBossName(first));
    }

    bossBlockList = set;
    lastBossBlockListFetched = now;
    return set;
} catch (e) {
  console.error("loadBossBlockList error:", e);

  // 重要：取得失敗で空Setに切り替えると、その間ブロックが無効化されて「たまに漏れる」原因になる
  if (bossBlockList) {
    // 失敗時は lastBossBlockListFetched を更新しない（次リクエストで早めに再取得させる）
    return bossBlockList;
  }

  // 初回取得に失敗した場合だけ空（やむを得ない）
  bossBlockList = new Set();
  lastBossBlockListFetched = now;
  return bossBlockList;
}
}

async function isBossBlocked(name: string | null | undefined): Promise<boolean> {
  if (!name) return false;
  const set = await loadBossBlockList();
  return set.has(normalizeBossName(name));
}

// ===== ボス名 CSV マッピング関連 =====
const BOSS_MAP_CSV_URL =
  process.env.BOSS_MAP_CSV_URL ?? process.env.NEXT_PUBLIC_BOSS_NAME_MAP_CSV_URL;


// ===== battle mapping（boss_name -> series）CSV =====
// 既存の NEXT_PUBLIC_BATTLE_MAPPING_CSV_URL をサーバ側でも参照してシリーズ判定に使う
const BATTLE_MAPPING_CSV_URL =
  process.env.BATTLE_MAPPING_CSV_URL ?? process.env.NEXT_PUBLIC_BATTLE_MAPPING_CSV_URL;

// ===== series ごとの参戦者数上限（series,max）CSV =====
// 例: 禁禍,17  (min は 1 固定)
const SERIES_MEMBER_MAX_CSV_URL = process.env.SERIES_MEMBER_MAX_CSV_URL;

let bossMapCache: { map: Record<string, string>; sortedKeys: string[] } | null = null;
let lastBossMapFetched = 0;
const BOSS_MAP_TTL = 5 * 60 * 1000;

function toHalfwidthAndLower(s: string) {
  return (s || "")
    .replace(/[Ａ-Ｚａ-ｚ０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function removeCommonNoise(s: string) {
  return (s || "")
    .replace(/[\[\]【】()（）]/g, " ")
    .replace(/[・]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeKey(raw: string) {
  return removeCommonNoise(toHalfwidthAndLower(raw || ""));
}

async function fetchBossNameMapCached(
  force = false
): Promise<{ map: Record<string, string>; sortedKeys: string[] }> {
  const now = Date.now();
  if (!force && bossMapCache && now - lastBossMapFetched < BOSS_MAP_TTL) {
    return bossMapCache;
  }

  const empty = { map: {} as Record<string, string>, sortedKeys: [] as string[] };
  if (!BOSS_MAP_CSV_URL) {
    bossMapCache = empty;
    lastBossMapFetched = now;
    return empty;
  }

  try {
    const res = await fetch(BOSS_MAP_CSV_URL, { cache: "no-store" });
    if (!res.ok) throw new Error(`failed to fetch boss map csv: ${res.status}`);
    const text = await res.text();

    const lines = text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    const map: Record<string, string> = {};

    const header = lines[0]?.toLowerCase() ?? "";
    const startIndex =
      header.includes("from") || header.includes("before") || header.includes("変換前") ? 1 : 0;

    for (let i = startIndex; i < lines.length; i++) {
      const cols = lines[i].split(",");
      const from = cols[0]?.trim();
      const to = cols[1]?.trim();
      if (!from || !to) continue;
      map[normalizeKey(from)] = to;
    }

    const sortedKeys = Object.keys(map).sort((a, b) => b.length - a.length);

    bossMapCache = { map, sortedKeys };
    lastBossMapFetched = now;
    return bossMapCache;
  } catch (e) {
    console.error("fetchBossNameMapCached error:", e);
    bossMapCache = empty;
    lastBossMapFetched = now;
    return empty;
  }
}

async function mapNormalize(name: string | null | undefined): Promise<string | null> {
  if (!name) return null;

  const raw = String(name).trim();
  if (!raw) return null;

  const { map, sortedKeys } = await fetchBossNameMapCached(false);
  if (!sortedKeys.length) return raw;

  const key = normalizeKey(raw);

  if (map[key]) return map[key];

  for (const k of sortedKeys) {
    if (!k) continue;
    if (key.includes(k)) return map[k];
  }

  return raw;
}


// ===== battle mapping cache（boss_name -> series） =====
let battleSeriesMapCache: Record<string, string> | null = null;
let lastBattleSeriesMapFetched = 0;
const BATTLE_SERIES_MAP_TTL = 5 * 60 * 1000;

async function fetchBattleSeriesMapCached(force = false): Promise<Record<string, string>> {
  const now = Date.now();
  if (!force && battleSeriesMapCache && now - lastBattleSeriesMapFetched < BATTLE_SERIES_MAP_TTL) {
    return battleSeriesMapCache;
  }

  if (!BATTLE_MAPPING_CSV_URL) {
    battleSeriesMapCache = {};
    lastBattleSeriesMapFetched = now;
    return battleSeriesMapCache;
  }

  try {
    const res = await fetch(BATTLE_MAPPING_CSV_URL, { cache: "no-store" });
    if (!res.ok) throw new Error(`failed to fetch battle mapping csv: ${res.status}`);
    const text = await res.text();

    const lines = text.split(/\r?\n/).filter(Boolean);
    if (lines.length === 0) {
      battleSeriesMapCache = {};
      lastBattleSeriesMapFetched = now;
      return battleSeriesMapCache;
    }

    const header = lines[0].split(",").map((h) => (h ?? "").trim().toLowerCase());
    const iBoss = header.indexOf("boss_name");
    const iSeries = header.indexOf("series");

    const map: Record<string, string> = {};
    for (let i = 1; i < lines.length; i++) {
      const cols = lines[i].split(",");
      const boss = (cols[iBoss] ?? "").trim();
      const series = (cols[iSeries] ?? "").trim();
      if (!boss || !series) continue;
      map[normalizeKey(boss)] = series;
    }

    battleSeriesMapCache = map;
    lastBattleSeriesMapFetched = now;
    return map;
  } catch (e) {
    console.error("fetchBattleSeriesMapCached error:", e);
    battleSeriesMapCache = {};
    lastBattleSeriesMapFetched = now;
    return battleSeriesMapCache;
  }
}

// ===== series,max cache =====
let seriesMemberMaxCache: Record<string, number> | null = null;
let lastSeriesMemberMaxFetched = 0;
const SERIES_MEMBER_MAX_TTL = 5 * 60 * 1000;

async function fetchSeriesMemberMaxCached(force = false): Promise<Record<string, number>> {
  const now = Date.now();
  if (!force && seriesMemberMaxCache && now - lastSeriesMemberMaxFetched < SERIES_MEMBER_MAX_TTL) {
    return seriesMemberMaxCache;
  }

  if (!SERIES_MEMBER_MAX_CSV_URL) {
    seriesMemberMaxCache = {};
    lastSeriesMemberMaxFetched = now;
    return seriesMemberMaxCache;
  }

  try {
    const res = await fetch(SERIES_MEMBER_MAX_CSV_URL, { cache: "no-store" });
    if (!res.ok) throw new Error(`failed to fetch series max csv: ${res.status}`);
    const text = await res.text();

    const lines = text.split(/\r?\n/).filter(Boolean);
    if (lines.length === 0) {
      seriesMemberMaxCache = {};
      lastSeriesMemberMaxFetched = now;
      return seriesMemberMaxCache;
    }

    const header = lines[0].split(",").map((h) => (h ?? "").trim().toLowerCase());
    const iSeries = header.indexOf("series");
    const iMax = header.indexOf("max");

    const map: Record<string, number> = {};
    for (let i = 1; i < lines.length; i++) {
      const cols = lines[i].split(",");
      const series = (cols[iSeries] ?? "").trim();
      const maxRaw = (cols[iMax] ?? "").trim();
      if (!series || !maxRaw) continue;
      const n = Number(maxRaw);
      if (Number.isFinite(n)) map[series] = Math.trunc(n);
    }

    seriesMemberMaxCache = map;
    lastSeriesMemberMaxFetched = now;
    return map;
  } catch (e) {
    console.error("fetchSeriesMemberMaxCached error:", e);
    seriesMemberMaxCache = {};
    lastSeriesMemberMaxFetched = now;
    return seriesMemberMaxCache;
  }
}


// ===== 参戦者数抑制 =====
function toIntOrNull(v: any): number | null {
  if (v === null || v === undefined) return null;
  const n = typeof v === "number" ? v : Number(String(v).trim());
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function shouldSuppressByMembers(memberCurrent: any, memberMax: any): boolean {
  const cur = toIntOrNull(memberCurrent);
  const max = toIntOrNull(memberMax);
  if (cur === null || max === null) return false;

  if (max === 6 && cur === 6) return true;
  if (max === 18 && cur >= 10) return true;
  if (max === 30 && cur >= 10) return true;
  return false;
}

// ===== raids の取得カラム =====
const RAID_BASE_COLS = [
  "id",
  "group_id",
  "group_name",
  "raid_id",
  "boss_name",
  "battle_name",
  "hp_value",
  "hp_percent",
  "member_current",
  "member_max",
  "user_name",
  "created_at",
  "sender_user_id",
];

// サポーター遷移モード用（supabase/add_supporter_columns.sql で追加するカラム）
const RAID_SUPPORTER_COLS = ["raid_internal_id", "quest_id", "supporter_suffix"];

// マイグレーション未適用でも既存機能を壊さないためのフォールバック
// （カラムが無いと分かったら 5分間は旧カラムのみで動かす）
let supporterColsMissingAt = 0;
const SUPPORTER_COLS_RECHECK_MS = 5 * 60 * 1000;

function supporterColsEnabled(): boolean {
  return Date.now() - supporterColsMissingAt > SUPPORTER_COLS_RECHECK_MS;
}

function isMissingColumnError(error: any): boolean {
  const code = String(error?.code ?? "");
  const msg = String(error?.message ?? "");
  return (
    code === "42703" ||
    code === "PGRST204" ||
    /column .* does not exist/i.test(msg) ||
    /could not find the .* column/i.test(msg)
  );
}

function raidSelectCols(withSupporter: boolean): string {
  return (withSupporter ? [...RAID_BASE_COLS, ...RAID_SUPPORTER_COLS] : RAID_BASE_COLS).join(",");
}

// 数字のみ（内部レイドID / クエストID）
function digitsOrNull(v: any): string | null {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return /^\d{1,20}$/.test(s) ? s : null;
}

// サポーターURL末尾（例: "1/5/0/7"）
function supporterSuffixOrNull(v: any): string | null {
  if (v === null || v === undefined) return null;
  const s = String(v).trim().replace(/^\/+|\/+$/g, "");
  return /^\d{1,6}(\/\d{1,6}){0,7}$/.test(s) ? s : null;
}

// ===== クエスト別の記録（quest_supporter_map） =====
// supabase/add_quest_supporter_map.sql で作るテーブル。無くても既存機能は動く。
type QuestInfo = { supporter_suffix: string | null; boss_name: string | null };

async function getQuestInfo(questId: string): Promise<QuestInfo | null> {
  try {
    const { data, error } = await sb
      .from("quest_supporter_map")
      .select("supporter_suffix,boss_name")
      .eq("quest_id", questId)
      .maybeSingle();
    if (error || !data) return null;
    return {
      supporter_suffix: (data as any).supporter_suffix ?? null,
      boss_name: (data as any).boss_name ?? null,
    };
  } catch {
    return null;
  }
}

// 参戦時の送信から「クエストID → 末尾・ボス名」を学習する（null では上書きしない）
async function learnQuestInfo(
  questId: string | null,
  suffix: string | null,
  bossName: string | null
): Promise<void> {
  if (!questId || (!suffix && !bossName)) return;
  try {
    const row: Record<string, any> = { quest_id: questId, updated_at: new Date().toISOString() };
    if (suffix) row.supporter_suffix = suffix;
    if (bossName) row.boss_name = bossName;
    const { error } = await sb.from("quest_supporter_map").upsert(row, { onConflict: "quest_id" });
    if (error) console.warn("[quest map] upsert failed:", error.message);
  } catch (e) {
    console.warn("[quest map] upsert error:", e);
  }
}

// ===== 「ID待ち」行の保存（pending_raids） =====
// supabase/add_pending_raids.sql で作るテーブル。無い場合は配信のみで動く（後から開いた人には出ない）。
const PENDING_TTL_MS = 10 * 60 * 1000; // 表示する期間（サイト側と同じ）
const PENDING_PURGE_MS = 60 * 60 * 1000; // これより古い行は削除
let pendingTableMissingAt = 0;

function pendingTableEnabled(): boolean {
  return Date.now() - pendingTableMissingAt > SUPPORTER_COLS_RECHECK_MS;
}

function isMissingTableError(error: any): boolean {
  const code = String(error?.code ?? "");
  const msg = String(error?.message ?? "");
  return code === "PGRST205" || code === "42P01" || /could not find the table/i.test(msg);
}

function notePendingError(where: string, error: any) {
  if (isMissingTableError(error)) {
    if (pendingTableEnabled()) {
      console.warn("[pending_raids] table missing; run supabase/add_pending_raids.sql");
    }
    pendingTableMissingAt = Date.now();
    return;
  }
  console.warn(`[pending_raids] ${where} failed:`, error?.message ?? error);
}

async function savePending(row: Record<string, any>): Promise<void> {
  if (!pendingTableEnabled()) return;
  try {
    const purgeBefore = new Date(Date.now() - PENDING_PURGE_MS).toISOString();
    const [ins, purge] = await Promise.all([
      // 先に入れた人の行を残す（同じレイドを複数人がサポーター画面で開いた場合）
      sb.from("pending_raids").upsert(row, {
        onConflict: "group_id,raid_internal_id",
        ignoreDuplicates: true,
      }),
      sb.from("pending_raids").delete().lt("created_at", purgeBefore),
    ]);
    if (ins.error) notePendingError("save", ins.error);
    else if (purge.error) notePendingError("purge", purge.error);
  } catch (e) {
    console.warn("[pending_raids] save error:", e);
  }
}

// 参戦（正式な行）・抑制で消す。消した件数を返す
async function deletePending(groupUuid: string, raidInternalId: string | null): Promise<number> {
  if (!raidInternalId || !pendingTableEnabled()) return 0;
  try {
    const { data, error } = await sb
      .from("pending_raids")
      .delete()
      .eq("group_id", groupUuid)
      .eq("raid_internal_id", raidInternalId)
      .select("raid_internal_id");
    if (error) {
      notePendingError("delete", error);
      return 0;
    }
    return Array.isArray(data) ? data.length : 0;
  } catch (e) {
    console.warn("[pending_raids] delete error:", e);
    return 0;
  }
}

// GET 用：表示期間内の「ID待ち」行（サイトの行と同じ形にする）
async function listPending(opts: {
  groupUuid: string;
  excludeUserId: string | null;
  bossName: string | null;
}): Promise<any[]> {
  if (!pendingTableEnabled()) return [];
  try {
    const since = new Date(Date.now() - PENDING_TTL_MS).toISOString();
    let q = sb
      .from("pending_raids")
      .select("*")
      .eq("group_id", opts.groupUuid)
      .gte("created_at", since)
      .order("created_at", { ascending: false })
      .limit(50);
    if (opts.excludeUserId) q = q.not("sender_user_id", "eq", opts.excludeUserId);
    if (opts.bossName) q = q.eq("boss_name", opts.bossName);
    const { data, error } = await q;
    if (error) {
      notePendingError("list", error);
      return [];
    }
    return (data ?? []).map((p: any) => pendingRowToRaid(p));
  } catch (e) {
    console.warn("[pending_raids] list error:", e);
    return [];
  }
}

function pendingRowToRaid(p: any) {
  return {
    id: `pre:${p.group_id}:${p.raid_internal_id}`,
    pending: true,
    group_id: p.group_id,
    raid_id: null,
    boss_name: p.boss_name ?? null,
    battle_name: null,
    hp_value: null,
    hp_percent: p.hp_percent ?? null,
    member_current: p.member_current ?? null,
    member_max: p.member_max ?? null,
    user_name: p.user_name ?? null,
    created_at: p.created_at,
    sender_user_id: p.sender_user_id ?? null,
    raid_internal_id: p.raid_internal_id,
    quest_id: p.quest_id ?? null,
    supporter_suffix: p.supporter_suffix ?? null,
  };
}

// クエストIDからボス名を引く（記録テーブル → 過去の参戦行の順）
async function resolveBossNameForQuest(
  questId: string,
  quest: QuestInfo | null
): Promise<string | null> {
  if (quest?.boss_name) return String(quest.boss_name);
  if (!supporterColsEnabled()) return null;
  try {
    const { data } = await sb
      .from("raids")
      .select("boss_name")
      .eq("quest_id", questId)
      .not("boss_name", "is", null)
      .order("created_at", { ascending: false })
      .limit(1);
    const name = data?.[0]?.boss_name ? String(data[0].boss_name) : null;
    // 記録テーブルにも入れておく（テーブルがあれば次回から速い）
    if (name) await learnQuestInfo(questId, null, name);
    return name;
  } catch {
    return null;
  }
}

// 早期送信を打ち消す（参戦時に抑制・ブロックされた場合）
// 保存済みの「ID待ち」行を消し、表示中のサイトにも取り消しを配信する
async function retractEarly(
  groupUuid: string,
  raidInternalId: string | null,
  earlySent: boolean
) {
  if (!raidInternalId) return;
  const deleted = await deletePending(groupUuid, raidInternalId);
  if (deleted === 0 && !earlySent) return;
  await broadcastRaid(
    realtimeChannelNameForGroup(groupUuid),
    { raid_internal_id: raidInternalId },
    "retract"
  );
}

// 参戦人数による抑制（POST本体と同じルール）
async function isSuppressedByMemberRule(
  bossName: string | null,
  curNum: number | null,
  maxNum: number | null
): Promise<boolean> {
  if (curNum === null || maxNum === null) return false;
  const battleSeriesMap = await fetchBattleSeriesMapCached(false);
  const seriesMaxMap = await fetchSeriesMemberMaxCached(false);
  const bossKey = bossName ? normalizeKey(String(bossName)) : "";
  const series = (bossKey && battleSeriesMap[bossKey]) || "";
  const overrideMax = series ? seriesMaxMap[series] : undefined;
  if (overrideMax && Number.isFinite(overrideMax)) {
    const omax = Math.trunc(Number(overrideMax));
    return !(curNum >= 1 && curNum <= omax) || (omax === 6 && curNum === 6);
  }
  return shouldSuppressByMembers(curNum, maxNum);
}

// ===== サポーター選択画面に入った時点の送信（「ID待ち」行として保存・配信） =====
async function handleEarlyPost(opts: {
  body: any;
  matchedGroupId: string;
  userName: string | null;
  senderUserId: string;
}) {
  const { body, matchedGroupId, userName, senderUserId } = opts;

  const raidInternalId = digitsOrNull(body.raidInternalId ?? body.raid_internal_id);
  const questId = digitsOrNull(body.questId ?? body.quest_id);
  if (!raidInternalId || !questId) {
    return NextResponse.json({ error: "raidInternalId and questId are required" }, { status: 400 });
  }

  const quest = await getQuestInfo(questId);

  // ボス名：記録 → 過去の参戦行 → サポーター画面のクエスト名（初めてのクエスト）
  // クエスト名はボス名と違うことがあるので、学習には使わない（参戦時に正しいボス名で学習される）
  let bossName = await resolveBossNameForQuest(questId, quest);
  if (!bossName) {
    const raidName = typeof body.raidName === "string" ? body.raidName.trim().slice(0, 100) : "";
    bossName = raidName ? (await mapNormalize(raidName)) ?? raidName : null;
  }
  if (!bossName) {
    return NextResponse.json({ ok: true, skipped: "unknown_quest" }, { status: 200 });
  }

  if (await isBossBlocked(bossName)) {
    return NextResponse.json({ ok: true, blocked: true }, { status: 200 });
  }

  // サポーター選択画面のHPゲージ・参戦人数（取れなかったら null）
  const hpRaw = body.hpPercent == null ? null : Number(body.hpPercent);
  const hpPercent = hpRaw != null && Number.isFinite(hpRaw) && hpRaw >= 0 && hpRaw <= 100 ? hpRaw : null;
  const memberCurrent = toIntOrNull(body.memberCurrent ?? body.member_current);
  const memberMax = toIntOrNull(body.memberMax ?? body.member_max);

  if (await isSuppressedByMemberRule(bossName, memberCurrent, memberMax)) {
    return NextResponse.json({ ok: true, suppressed: true }, { status: 200 });
  }

  const sentSuffix = supporterSuffixOrNull(body.supporterSuffix ?? body.supporter_suffix);
  const suffix = sentSuffix ?? supporterSuffixOrNull(quest?.supporter_suffix);

  // 末尾が新しいときだけ学習（ボス名は参戦時に学習）
  if (sentSuffix && sentSuffix !== quest?.supporter_suffix) {
    await learnQuestInfo(questId, sentSuffix, null);
  }

  // 既に参戦済みとして流れているレイドなら流さない（サポーター遷移で来た人の再送防止）
  if (supporterColsEnabled()) {
    try {
      const since = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
      const { data } = await sb
        .from("raids")
        .select("id")
        .eq("group_id", matchedGroupId)
        .eq("raid_internal_id", raidInternalId)
        .gte("created_at", since)
        .limit(1);
      if (data && data.length > 0) {
        return NextResponse.json({ ok: true, skipped: "already_posted" }, { status: 200 });
      }
    } catch {}
  }

  const createdAt = new Date().toISOString();
  const pendingRow = {
    group_id: matchedGroupId,
    raid_internal_id: raidInternalId,
    quest_id: questId,
    supporter_suffix: suffix,
    boss_name: bossName,
    hp_percent: hpPercent,
    member_current: memberCurrent,
    member_max: memberMax,
    user_name: userName ?? null,
    sender_user_id: senderUserId,
    created_at: createdAt,
  };

  const payload = {
    ...pendingRowToRaid(pendingRow),
    created_at: toJstIsoString(createdAt),
  };

  await Promise.all([
    savePending(pendingRow),
    broadcastRaid(realtimeChannelNameForGroup(matchedGroupId), payload),
  ]);
  return NextResponse.json({ ok: true, early: true }, { status: 200 });
}

// ===== GET =====
export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);

  const groupIdParam = searchParams.get("groupId");
  const bossNameParam = searchParams.get("bossName");
  const limitParam = searchParams.get("limit");
  const excludeUserId = searchParams.get("excludeUserId");
  const mode = searchParams.get("mode"); // mode=channel
  const period = searchParams.get("period") as RankingPeriod | null; // day|week|month
  const date = searchParams.get("date"); // YYYY-MM-DD


  if (!groupIdParam) {
    return NextResponse.json({ error: "groupId is required" }, { status: 400 });
  }

  const callerUserId = searchParams.get("userId") || excludeUserId;
  if (!callerUserId) {
    return NextResponse.json({ error: "userId is required" }, { status: 401 });
  }

  const mem = await findMembershipMatchedGroupId({
    groupIdParam,
    userId: callerUserId,
  });

  if (!mem.ok) {
    return NextResponse.json(
      { error: mem.reason, resolvedGroupIds: mem.resolvedGroupIds ?? undefined },
      { status: mem.statusCode }
    );
  }

  const matchedGroupId = mem.matchedGroupId;

  // チャンネル名のみ返す
  if (mode === "channel") {
    const channel = realtimeChannelNameForGroup(matchedGroupId);
    return NextResponse.json({ channel, matchedGroupId }, { status: 200 });
  }

  try {
    let range: { startUtc: string; endUtc: string } | null = null;
    if (period && date) {
      try {
        range = computeRangeUtc(period, date);
      } catch {
        return NextResponse.json({ error: "invalid period/date" }, { status: 400 });
      }
    }

    const normalizedBossNameParam = bossNameParam ? await mapNormalize(bossNameParam) : null;

    const runQuery = (withSupporter: boolean) => {
      let query = sb
        .from("raids")
        .select(raidSelectCols(withSupporter))
        .eq("group_id", matchedGroupId);

      if (range) {
        query = query.gte("created_at", range.startUtc).lt("created_at", range.endUtc);
      }

      query = query
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .limit(isNaN(Number(limitParam)) ? 50 : Number(limitParam));

      if (normalizedBossNameParam) {
        query = query.or(
          `boss_name.eq.${normalizedBossNameParam},battle_name.eq.${normalizedBossNameParam}`
        );
      }

      if (excludeUserId) {
        query = query.not("sender_user_id", "eq", excludeUserId);
      }

      return query;
    };

    // 「ID待ち」行（最新一覧のときだけ。期間指定の集計には含めない）
    const pendingPromise: Promise<any[]> = range
      ? Promise.resolve([])
      : listPending({
          groupUuid: matchedGroupId,
          excludeUserId: excludeUserId || null,
          bossName: normalizedBossNameParam,
        });

    const withSupporter = supporterColsEnabled();
    let { data, error } = await runQuery(withSupporter);

    if (error && withSupporter && isMissingColumnError(error)) {
      console.warn("[GET /api/raids] supporter columns missing; falling back");
      supporterColsMissingAt = Date.now();
      ({ data, error } = await runQuery(false));
    }

    if (error) {
      console.error("[GET /api/raids] supabase error:", error);
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    // 参戦者数フィルタ
// 既存の参戦者数抑制(18/30はcur>=10で抑制など)は基本維持しつつ、
// スプシ(battle mapping)でシリーズが判定できて series,max が設定されている場合は
// その max を優先して「人数 1..max」範囲で通す（禁禍=17 など）。
const battleSeriesMap = await fetchBattleSeriesMapCached(false);
const seriesMaxMap = await fetchSeriesMemberMaxCached(false);

const filtered = (data ?? []).filter((r: any) => {
  const cur = toIntOrNull(r?.member_current);
  const max = toIntOrNull(r?.member_max);

  // 参戦人数が取れないものは、既存挙動に合わせて通す
  if (cur === null || max === null) return true;

  // まずシリーズ自動判定（boss_name 優先、無ければ battle_name）
  const bossRaw = (r?.boss_name ?? "").toString();
  const battleRaw = (r?.battle_name ?? "").toString();

  const bossKey = bossRaw ? normalizeKey(bossRaw) : "";
  const battleKey = battleRaw ? normalizeKey(battleRaw) : "";

  const series =
    (bossKey && battleSeriesMap[bossKey]) || (battleKey && battleSeriesMap[battleKey]) || "";

  const overrideMax = series ? seriesMaxMap[series] : undefined;

  // series,max があるシリーズは、その max を優先（min=1固定）
  if (overrideMax && Number.isFinite(overrideMax)) {
    // 6人マルチで「満員は弾きたい」用途も残せるように特例
    if (overrideMax === 6 && cur === 6) return false;
    return cur >= 1 && cur <= overrideMax;
  }

  // 上書きが無い場合は、従来の抑制ロジックを適用
  return !shouldSuppressByMembers(cur, max);
});

// 「ID待ち」行を混ぜる（正式な行が既にあるレイドは除く）
const postedInternalIds = new Set(
  filtered.map((r: any) => r?.raid_internal_id).filter((v: any) => !!v)
);
const pendingRows = (await pendingPromise).filter(
  (p: any) => !postedInternalIds.has(p.raid_internal_id)
);
const merged =
  pendingRows.length === 0
    ? filtered
    : [...pendingRows, ...filtered].sort(
        (a: any, b: any) => Date.parse(b.created_at) - Date.parse(a.created_at)
      );

const named = await applyDisplayNames(sb, merged as any[]);
const rows = named.map((r: any) => ({
      ...r,
      created_at: toJstIsoString(r?.created_at),
    }));

    return NextResponse.json(rows, { status: 200 });
  } catch (e) {
    console.error("[GET /api/raids] error:", e);
    return NextResponse.json({ error: "internal error" }, { status: 500 });
  }
}

// ===== CORS =====
// 拡張機能の content script はゲーム画面のオリジンから送るため、許可しないと必ず失敗して
// background 経由の再送になっていた。
const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
};

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

// ===== POST =====
export async function POST(req: NextRequest) {
  const res = await handlePost(req);
  for (const [k, v] of Object.entries(CORS_HEADERS)) res.headers.set(k, v);
  return res;
}

async function handlePost(req: NextRequest): Promise<NextResponse> {
  try {
    const contentType = req.headers.get("content-type") || "";

    let body: any;
    if (contentType.includes("application/json")) {
      body = await req.json();
    } else if (contentType.includes("application/x-www-form-urlencoded")) {
      const formData = await req.formData();
      body = Object.fromEntries(formData.entries());
    } else {
      return NextResponse.json({ error: "Unsupported content type" }, { status: 415 });
    }

    const groupIdParam = body.groupId ?? body.group_id;
    const raidId = body.raidId ?? body.raid_id;

    // 送信仕様が固定：boss_name が基本、battle_name は来ないなら NULL のまま
    let bossName = body.bossName ?? body.boss_name;
    let battleName = body.battleName ?? body.battle_name;

    const hpValue = body.hpValue ?? body.hp_value;
    const hpPercent = body.hpPercent ?? body.hp_percent;

    const senderUserId = body.senderUserId ?? body.sender_user_id;

    const memberCurrent = body.memberCurrent ?? body.member_current ?? null;
    const memberMax = body.memberMax ?? body.member_max ?? null;

    // group_name は「送られてくる値をそのまま使う」方針（無ければフォールバック）
    const groupNameRaw = body.groupName ?? body.group_name ?? null;

    const isEarly = body.stage === "supporter";

    if (!groupIdParam || (!raidId && !isEarly)) {
      return NextResponse.json({ error: "groupId and raidId are required" }, { status: 400 });
    }
    if (!senderUserId) {
      return NextResponse.json({ error: "senderUserId is required" }, { status: 401 });
    }

    const mem = await findMembershipMatchedGroupId({
      groupIdParam,
      userId: senderUserId,
    });

    if (!mem.ok) {
      return NextResponse.json(
        { error: mem.reason, resolvedGroupIds: mem.resolvedGroupIds ?? undefined },
        { status: mem.statusCode }
      );
    }

    const matchedGroupId = mem.matchedGroupId;

    // 表示名はサイト側の設定（profiles）から決める。拡張機能から送られた名前は使わない
    const userName =
      (await getDisplayNames(sb, [String(senderUserId)])).get(String(senderUserId).trim()) ?? null;

    if (isEarly) {
      return await handleEarlyPost({ body, matchedGroupId, userName, senderUserId });
    }

    // 抑制・ブロック時は、このレイドの「ID待ち」行を消す（早期送信済みなら打ち消しも配信）
    const earlyInternalId = digitsOrNull(body.raidInternalId ?? body.raid_internal_id);
    const earlySent = !!body.earlySent;

    // ★group_name の保存値（固定仕様に合わせ、サーバー側で勝手に変えない）
    const groupNameForRow =
      (groupNameRaw && String(groupNameRaw).trim().length > 0
        ? String(groupNameRaw).trim()
        : String(groupIdParam).trim()) || String(groupIdParam);

    // ボス名マッピング（必要なら）
    bossName = await mapNormalize(bossName);
    battleName = await mapNormalize(battleName);

    // ブロック判定
    const bossBlocked = await isBossBlocked(bossName);
    const battleBlocked = await isBossBlocked(battleName);
    if (bossBlocked || battleBlocked) {
      await retractEarly(matchedGroupId, earlyInternalId, earlySent);
      return NextResponse.json({ ok: true, blocked: true }, { status: 200 });
    }

    // 参戦者数抑制（シリーズ上書き対応）
    // battle mapping でシリーズが判定できて series,max が設定されている場合は
    // その max を優先して「人数 1..max」範囲で通す（禁禍=17 など）。
    const curNum = toIntOrNull(memberCurrent);
    const maxNum = toIntOrNull(memberMax);

    if (curNum !== null && maxNum !== null) {
      const battleSeriesMap = await fetchBattleSeriesMapCached(false);
      const seriesMaxMap = await fetchSeriesMemberMaxCached(false);

      const bossKey = bossName ? normalizeKey(String(bossName)) : "";
      const battleKey = battleName ? normalizeKey(String(battleName)) : "";
      const series =
        (bossKey && battleSeriesMap[bossKey]) || (battleKey && battleSeriesMap[battleKey]) || "";
      const overrideMax = series ? seriesMaxMap[series] : undefined;

      if (overrideMax && Number.isFinite(overrideMax)) {
        const omax = Math.trunc(Number(overrideMax));
        if (!(curNum >= 1 && curNum <= omax) || (omax === 6 && curNum === 6)) {
          await retractEarly(matchedGroupId, earlyInternalId, earlySent);
          return NextResponse.json({ ok: true, suppressed: true }, { status: 200 });
        }
      } else {
        if (shouldSuppressByMembers(curNum, maxNum)) {
          await retractEarly(matchedGroupId, earlyInternalId, earlySent);
          return NextResponse.json({ ok: true, suppressed: true }, { status: 200 });
        }
      }
    }
    // アルバハ200のHP抑制（user_idごとにスプシで上書き可）
const hpValueNum = hpValue == null ? null : Number(hpValue);
const isUltBaha = bossName === ULT_BAHAMUT_NAME || battleName === ULT_BAHAMUT_NAME;

// ★送信者IDの変数名はあなたのroute.tsに合わせてください（例：sender_user_id）
const senderId = typeof senderUserId === "string" ? senderUserId : null;


let ultBahaThreshold = ULT_BAHAMUT_HP_THRESHOLD_DEFAULT;

if (isUltBaha && senderId) {
  const damageOverrides = await getUserDamageOverrideMap();
  const override = damageOverrides.get(senderId);
  if (override != null) ultBahaThreshold = override;
}

if (
  isUltBaha &&
  hpValueNum != null &&
  !Number.isNaN(hpValueNum) &&
  hpValueNum <= ultBahaThreshold
) {
  await retractEarly(matchedGroupId, earlyInternalId, earlySent);
  return NextResponse.json({ ok: true, suppressed: true }, { status: 200 });
}

    // ★重要：canonical_boss_name は「書かない」方針（NULLのまま運用）
    const baseRow = {
      group_id: matchedGroupId,
      group_name: groupNameForRow,
      raid_id: raidId,

      boss_name: bossName ?? null,
      battle_name: battleName ?? null,

      hp_value: hpValue == null ? null : Number(hpValue),
      hp_percent: hpPercent == null ? null : Number(hpPercent),

      member_current: memberCurrent == null ? null : Number(memberCurrent),
      member_max: memberMax == null ? null : Number(memberMax),

      user_name: userName ?? null,
      sender_user_id: senderUserId,
    };

    // サポーター遷移モード用（旧バージョンの拡張機能からは来ないので NULL）
    const supporterRow = {
      raid_internal_id: digitsOrNull(body.raidInternalId ?? body.raid_internal_id),
      quest_id: digitsOrNull(body.questId ?? body.quest_id),
      supporter_suffix: supporterSuffixOrNull(body.supporterSuffix ?? body.supporter_suffix),
    };

    // クエストID → 末尾・ボス名 を学習し、末尾が無ければ記録から補う
    // 学習は配信を遅らせないよう並行で走らせ、レスポンス前に待つ
    const learnPromise = learnQuestInfo(
      supporterRow.quest_id,
      supporterRow.supporter_suffix,
      bossName ?? null
    );
    if (supporterRow.quest_id && !supporterRow.supporter_suffix) {
      const q = await getQuestInfo(supporterRow.quest_id);
      supporterRow.supporter_suffix = supporterSuffixOrNull(q?.supporter_suffix);
    }

    const insertRaid = (withSupporter: boolean) =>
      sb
        .from("raids")
        .insert([withSupporter ? { ...baseRow, ...supporterRow } : baseRow])
        .select(raidSelectCols(withSupporter))
        .single();

    const withSupporter = supporterColsEnabled();
    let { data: inserted, error } = await insertRaid(withSupporter);

    if (error && withSupporter && isMissingColumnError(error)) {
      console.warn("[POST /api/raids] supporter columns missing; falling back");
      supporterColsMissingAt = Date.now();
      ({ data: inserted, error } = await insertRaid(false));
    }

    if (error) {
      console.error("[POST /api/raids] supabase error:", error);
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    const payload = {
      ...inserted,
      created_at: toJstIsoString((inserted as any)?.created_at),
    };

    const channelName = realtimeChannelNameForGroup(matchedGroupId);
    await broadcastRaid(channelName, payload);
    // 正式な行が入ったので「ID待ち」行は不要（表示中のサイトは raid_internal_id で置き換え済み）
    await Promise.all([learnPromise, deletePending(matchedGroupId, supporterRow.raid_internal_id)]);

    return NextResponse.json({ ok: true }, { status: 200 });
  } catch (e) {
    console.error("[POST /api/raids] error:", e);
    return NextResponse.json({ error: "internal error" }, { status: 500 });
  }
}
