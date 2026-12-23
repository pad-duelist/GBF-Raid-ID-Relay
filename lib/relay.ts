// lib/relay.ts (サーバー専用)
// DO中継（Cloudflare Worker "gbf-raid-relay"）との連携。
//
// 環境変数（RELAY_URL が無ければ中継は使わず、すべて従来どおり動く）:
//   RELAY_URL            例: https://gbf-raid-relay.<account>.workers.dev
//   TOKEN_SECRET / ADMIN_SECRET / PERSIST_SECRET   Worker 側と同じ値
//   RELAY_VIEWER         "1" でグループ画面の受信を中継に切り替える
//   RELAY_SENDER_MODE    拡張機能の送信先: legacy(既定) | dual(両送り) | relay(中継のみ)
//   RELAY_STOP_BROADCAST "1" で従来の Realtime 配信を止める
import crypto from "crypto";
import { getServiceClient } from "@/lib/adminAuth";
import { isMissingTable, readAllMastersStrict } from "@/lib/masters";

const RELAY_TIMEOUT_MS = 2000;
const SYNC_INTERVAL_MS = 5 * 60 * 1000;

export type RelayEventType = "raid" | "pending" | "retract";
export type SenderMode = "legacy" | "dual" | "relay";

/** 中継を使う設定が揃っていれば URL を返す */
export function relayUrl(): string | null {
  const url = (process.env.RELAY_URL ?? "").trim().replace(/\/+$/, "");
  return url && process.env.TOKEN_SECRET && process.env.ADMIN_SECRET ? url : null;
}

export function senderMode(): SenderMode {
  const mode = process.env.RELAY_SENDER_MODE;
  return relayUrl() && (mode === "dual" || mode === "relay") ? mode : "legacy";
}

export function sameSecret(given: string | null | undefined, expected: string | null | undefined) {
  if (!given || !expected) return false;
  const digest = (s: string) => crypto.createHash("sha256").update(s).digest();
  return crypto.timingSafeEqual(digest(given), digest(expected));
}

/** Worker の src/core.js verifyToken が検証する形式 */
export function signRelayToken(payload: {
  sub: string;
  role: "sender" | "viewer";
  groups: string[];
  exp: number;
  name?: string | null;
  // live: raids に保存 / shadow: 両送り中。raids へは旧経路が書くので照合用テーブルに保存
  persist?: "live" | "shadow";
}): string {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto.createHmac("sha256", process.env.TOKEN_SECRET!).update(body).digest("base64url");
  return `${body}.${sig}`;
}

async function postToRelay(path: string, body: string): Promise<boolean> {
  const url = relayUrl();
  if (!url) return false;
  try {
    const res = await fetch(url + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-admin-secret": process.env.ADMIN_SECRET! },
      body,
      cache: "no-store",
      signal: AbortSignal.timeout(RELAY_TIMEOUT_MS),
    });
    if (!res.ok) console.error(`[relay] ${path} failed:`, res.status);
    return res.ok;
  } catch (e) {
    console.error(`[relay] ${path} error:`, e);
    return false;
  }
}

/** 旧経路（/api/raids）で受けた投稿を、中継につないでいる画面へ流す */
export async function relayIngest(type: RelayEventType, group: string, row: any): Promise<void> {
  if (!relayUrl()) return;
  await Promise.all([
    postToRelay("/ingest", JSON.stringify({ events: [{ type, group, row }] })),
    syncRelayConfig(),
  ]);
}

async function readQuests(): Promise<any[]> {
  const sb = getServiceClient();
  if (!sb) throw new Error("supabase not configured");
  const { data, error } = await sb
    .from("quest_supporter_map")
    .select("quest_id,boss_name,supporter_suffix")
    .order("quest_id")
    .limit(1000);
  if (error) {
    if (isMissingTable(error)) return [];
    throw new Error(error.message);
  }
  return data ?? [];
}

let syncedAt = 0;

/** 判定用マスタを中継へ送る。force 以外はサーバーインスタンスごとに5分に1回まで */
export async function syncRelayConfig(opts: { force?: boolean } = {}): Promise<boolean> {
  if (!relayUrl()) return false;
  if (!opts.force && Date.now() - syncedAt < SYNC_INTERVAL_MS) return true;
  syncedAt = Date.now();
  try {
    const [m, quests] = await Promise.all([readAllMastersStrict(), readQuests()]);
    return await postToRelay(
      "/admin/config",
      JSON.stringify({
        nameMap: m.name_map,
        blocklist: m.blocklist,
        battles: m.battles.map(({ boss_name, series }) => ({ boss_name, series })),
        seriesMax: m.series_max,
        damage: m.damage.map(({ user_id, damage }) => ({ user_id, damage })),
        quests,
      })
    );
  } catch (e) {
    console.error("[relay] config sync failed; relay keeps previous config:", e);
    return false;
  }
}
