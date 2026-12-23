// lib/fetchBattles.ts
// ボス一覧の取得 (ブラウザ用)。同時に呼ばれた分は1回の通信にまとめる
import type { BattleRow } from "@/lib/mastersShared";

let inflight: Promise<BattleRow[]> | null = null;

export function fetchBattles(): Promise<BattleRow[]> {
  inflight ??= fetch("/api/masters/battles", { cache: "no-store" })
    .then(async (res) => {
      if (!res.ok) throw new Error(`battles: ${res.status}`);
      return ((await res.json())?.battles ?? []) as BattleRow[];
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}
