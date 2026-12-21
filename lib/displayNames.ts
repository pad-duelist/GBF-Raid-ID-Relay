// lib/displayNames.ts
// サイト側で設定する表示名（profiles.display_name）を引く。
// 拡張機能はユーザーIDだけを送るので、名前はここで決める。
// supabase/add_display_name.sql が未実行でも落ちないよう select("*") で読む。
import type { SupabaseClient } from "@supabase/supabase-js";

export const DISPLAY_NAME_MAX = 32;

const CACHE_MS = 60 * 1000;
const cache = new Map<string, { name: string | null; at: number }>();

function pickName(p: any): string | null {
  const dn = typeof p?.display_name === "string" ? p.display_name.trim() : "";
  if (dn) return dn;
  const discord = typeof p?.discord_name === "string" ? p.discord_name.trim() : "";
  return discord || null;
}

/** 表示名の入力値を整える（不正なら null） */
export function normalizeDisplayName(v: unknown): string | null {
  if (typeof v !== "string") return null;
  // 制御文字を除き、連続空白を1つに
  const s = v.replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim();
  if (!s || Array.from(s).length > DISPLAY_NAME_MAX) return null;
  return s;
}

export function forgetDisplayName(userId: string) {
  cache.delete(userId);
}

/** userId → 表示名（display_name、無ければ Discord 名）。見つからない人は含まれない */
export async function getDisplayNames(
  sb: SupabaseClient,
  userIds: Array<string | null | undefined>
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const now = Date.now();
  const missing: string[] = [];

  for (const raw of Array.from(new Set(userIds))) {
    const id = String(raw ?? "").trim();
    if (!id) continue;
    const hit = cache.get(id);
    if (hit && now - hit.at < CACHE_MS) {
      if (hit.name) out.set(id, hit.name);
    } else {
      missing.push(id);
    }
  }

  // profiles.user_id は uuid なので、それ以外の値で問い合わせるとエラーになる
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const queryIds = missing.filter((id) => UUID_RE.test(id));

  for (let i = 0; i < queryIds.length; i += 200) {
    const chunk = queryIds.slice(i, i + 200);
    try {
      const { data, error } = await sb.from("profiles").select("*").in("user_id", chunk);
      if (error) {
        console.warn("[displayNames] profiles lookup failed:", error.message);
        continue; // 失敗時はキャッシュしない
      }
      const found = new Map<string, string | null>();
      for (const p of data ?? []) found.set(String((p as any).user_id), pickName(p));
      for (const id of chunk) {
        const name = found.get(id) ?? null;
        cache.set(id, { name, at: now });
        if (name) out.set(id, name);
      }
    } catch (e) {
      console.warn("[displayNames] profiles lookup error:", e);
    }
  }
  for (const id of missing) {
    if (!UUID_RE.test(id)) cache.set(id, { name: null, at: now });
  }

  return out;
}

/** 行の user_name をサイト側の表示名で置き換える（見つからなければ元の値のまま） */
export async function applyDisplayNames<T extends Record<string, any>>(
  sb: SupabaseClient,
  rows: T[],
  idKey = "sender_user_id",
  nameKey = "user_name"
): Promise<T[]> {
  if (!rows.length) return rows;
  const names = await getDisplayNames(
    sb,
    rows.map((r) => r?.[idKey])
  );
  if (names.size === 0) return rows;
  return rows.map((r) => {
    const n = names.get(String(r?.[idKey] ?? "").trim());
    return n ? { ...r, [nameKey]: n } : r;
  });
}
