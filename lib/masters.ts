// lib/masters.ts (サーバー専用)
// 管理画面 (/admin/masters) のマスタを読む。
//   admin_masters に行がある        → それを使う (空配列でも「0件」として扱う)
//   行が無い / テーブルが未作成     → これまで通り環境変数の CSV (スプレッドシート) を読む
// 取得に失敗したときは、直前に取れていた内容を使い続ける
// (空に切り替えると、その間ブロックリストが無効になってしまうため)。
import Papa from "papaparse";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import {
  MASTER_KEYS,
  cleanText,
  sanitizeRows,
  type MasterKey,
  type MasterRows,
  type MasterSource,
} from "@/lib/mastersShared";

const DB_TTL = 30 * 1000;
const CSV_TTL = 5 * 60 * 1000;

const env = process.env;
const CSV_URLS: Record<MasterKey, string | undefined> = {
  battles: env.BATTLE_MAPPING_CSV_URL || env.NEXT_PUBLIC_BATTLE_MAPPING_CSV_URL,
  blocklist: env.BOSS_BLOCKLIST_CSV_URL || env.NEXT_PUBLIC_BOSS_BLOCKLIST_CSV_URL,
  name_map: env.BOSS_MAP_CSV_URL || env.NEXT_PUBLIC_BOSS_NAME_MAP_CSV_URL,
  series_max: env.SERIES_MEMBER_MAX_CSV_URL,
  damage: env.USER_DAMAGE_CSV_URL,
};

// 管理画面での取り込み用。環境変数が無いタブも取り込めるように、公開中のシートを直接指す
const SHEET_BASE =
  "https://docs.google.com/spreadsheets/d/e/2PACX-1vQMVmFly1kJbdHuDtLSSfbR7uC4UU18k4dGyMAtp62z11hTu0syE2ceIig-LYdtv2EgcSly3wF_UmrZ/pub?single=true&output=csv&gid=";
const SHEET_GIDS: Record<MasterKey, string> = {
  battles: "0",
  blocklist: "1166290353",
  name_map: "600249130",
  series_max: "1563277609",
  damage: "1680496892",
};

const noStoreFetch: typeof fetch = (input, init) => fetch(input, { ...init, cache: "no-store" });

let client: SupabaseClient | null = null;
function db(): SupabaseClient | null {
  if (client) return client;
  const url = env.SUPABASE_URL ?? env.NEXT_PUBLIC_SUPABASE_URL ?? "";
  const key = env.SUPABASE_SERVICE_ROLE_KEY ?? "";
  if (!url || !key) return null;
  client = createClient(url, key, {
    auth: { persistSession: false },
    global: { fetch: noStoreFetch },
  });
  return client;
}

export function isMissingTable(error: any): boolean {
  return ["PGRST205", "42P01"].includes(String(error?.code ?? ""));
}

/** CSV を行に変換する。使えない行 (名前が空など) は捨てる */
export function parseMasterCsv<K extends MasterKey>(key: K, text: string): MasterRows[K] {
  const table = (Papa.parse(text, { skipEmptyLines: true }) as { data: unknown[][] }).data;
  const header = (table[0] ?? []).map((h) => cleanText(h).toLowerCase());
  const body = table.slice(1);
  const at = (names: string[]) => header.findIndex((h) => names.includes(h));
  const objects = (cols: Record<string, number>, rows = body) =>
    rows.map((r) =>
      Object.fromEntries(Object.entries(cols).map(([k, i]) => [k, i >= 0 ? r[i] : ""]))
    );

  let raw: any[];
  if (key === "battles") {
    raw = objects({
      boss_name: at(["boss_name", "name", "battle_name", "display_name"]),
      image: at(["image", "img", "url", "battle_image", "image_url"]),
      series: at(["series", "series_name"]),
      quest_id: at(["quest_id", "questid"]),
      supporter_suffix: at(["supporter_suffix", "suffix"]),
    });
  } else if (key === "blocklist") {
    raw = objects({ boss_name: 0 }, header[0] === "boss_name" ? body : table);
  } else if (key === "name_map") {
    const hasHeader = header.some((h) => /from|before|変換前/.test(h));
    raw = objects({ before: 0, after: 1 }, hasHeader ? body : table);
  } else if (key === "series_max") {
    raw = objects({ series: at(["series"]), max: at(["max"]) });
  } else {
    raw = objects({ name: at(["name"]), user_id: at(["user_id"]), damage: at(["damage"]) });
  }

  // 重複は後の行を優先 (これまでの読み方と同じ)
  const idCol = { battles: "boss_name", blocklist: "boss_name", name_map: "before", series_max: "series", damage: "user_id" }[key];
  const byId = new Map<string, any>();
  for (const r of raw) {
    const { rows } = sanitizeRows(key, [r]);
    if (rows.length) byId.set((rows[0] as any)[idCol], rows[0]);
  }
  return Array.from(byId.values()) as MasterRows[K];
}

async function fetchCsv<K extends MasterKey>(key: K, url: string): Promise<MasterRows[K]> {
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) throw new Error(`csv ${key}: ${res.status}`);
  const text = await res.text();
  if (/^\s*</.test(text)) throw new Error(`csv ${key}: got html`);
  return parseMasterCsv(key, text);
}

/** 管理画面用: 公開中のスプレッドシートの内容 (保存はしない) */
export function fetchSheetRows<K extends MasterKey>(key: K): Promise<MasterRows[K]> {
  return fetchCsv(key, SHEET_BASE + SHEET_GIDS[key]);
}

export type StoredMaster = { rows: any[]; version: number; updated_at: string };

/** 保存済みの内容 (キャッシュなし)。テーブル未作成なら null */
export async function readStoredMasters(): Promise<Partial<Record<MasterKey, StoredMaster>> | null> {
  const sb = db();
  if (!sb) throw new Error("supabase not configured");
  const { data, error } = await sb.from("admin_masters").select("key,rows,version,updated_at");
  if (error) {
    if (isMissingTable(error)) return null;
    throw new Error(error.message);
  }
  const out: Partial<Record<MasterKey, StoredMaster>> = {};
  for (const r of (data ?? []) as any[]) {
    if ((MASTER_KEYS as readonly string[]).includes(r.key) && Array.isArray(r.rows)) {
      out[r.key as MasterKey] = { rows: r.rows, version: r.version, updated_at: r.updated_at };
    }
  }
  return out;
}

/** 保存していないキーがサイトでどう扱われるか */
export function fallbackSource(key: MasterKey): MasterSource {
  return CSV_URLS[key] ? "sheet" : "unset";
}

// ===== キャッシュ付きの読み込み (サイト本体用) =====
let stored: Partial<Record<MasterKey, StoredMaster>> = {};
let storedAt = 0;
let storedLoading: Promise<void> | null = null;

async function refreshStored(): Promise<void> {
  if (storedAt && Date.now() - storedAt < DB_TTL) return;
  storedLoading ??= (async () => {
    try {
      stored = (await readStoredMasters()) ?? {};
    } catch (e) {
      console.error("[masters] db read failed; keeping previous:", e);
    } finally {
      storedAt = Date.now();
      storedLoading = null;
    }
  })();
  await storedLoading;
}

const csvCache: Partial<Record<MasterKey, { rows: any[]; expires: number }>> = {};

export async function getMasterRows<K extends MasterKey>(key: K): Promise<MasterRows[K]> {
  await refreshStored();
  const hit = stored[key];
  if (hit) return hit.rows as MasterRows[K];

  const url = CSV_URLS[key];
  if (!url) return [] as unknown as MasterRows[K];

  const cached = csvCache[key];
  if (cached && Date.now() < cached.expires) return cached.rows as MasterRows[K];
  try {
    const rows = await fetchCsv(key, url);
    csvCache[key] = { rows, expires: Date.now() + CSV_TTL };
    return rows;
  } catch (e) {
    console.error("[masters] csv read failed; keeping previous:", e);
    const rows = cached?.rows ?? [];
    csvCache[key] = { rows, expires: Date.now() + DB_TTL };
    return rows as unknown as MasterRows[K];
  }
}

/**
 * 全マスタを読み直す。1つでも読めなければ例外にする。
 * 中継サーバーへの同期用: getMasterRows は失敗時に空を返すことがあり、
 * それを送るとブロックリストが無効になってしまうため。
 */
export async function readAllMastersStrict(): Promise<MasterRows> {
  const saved = (await readStoredMasters()) ?? {};
  const entries = await Promise.all(
    MASTER_KEYS.map(async (key) => {
      const url = CSV_URLS[key];
      return [key, saved[key]?.rows ?? (url ? await fetchCsv(key, url) : [])];
    })
  );
  return Object.fromEntries(entries) as MasterRows;
}

/** 保存直後に、同じサーバーインスタンスでは待たずに反映させる */
export function invalidateMasters() {
  storedAt = 0;
}
