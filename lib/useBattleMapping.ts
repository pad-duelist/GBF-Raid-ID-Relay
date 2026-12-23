// /lib/useBattleMapping.ts
"use client";
import { useEffect, useState } from "react";
import { fetchBattles } from "@/lib/fetchBattles";

export type BattleEntry = {
  name: string;      // 正規化したキー
  rawName: string;   // 元の表記
  image?: string | null;
  series?: string | null;
  // サポーター遷移モード用（任意）：拡張機能から届かなかった場合の補完に使う
  questId?: string | null;         // 例) 303141
  supporterSuffix?: string | null; // 例) 1/5/0/7
};

export function normalizeKey(s: string | null | undefined) {
  if (!s) return "";
  return s.replace(/\u3000/g, " ").trim();
}

export default function useBattleMapping() {
  const [map, setMap] = useState<Record<string, BattleEntry>>({});
  const [loading, setLoading] = useState<boolean>(true);

  useEffect(() => {
    let cancelled = false;
    fetchBattles()
      .then((battles) => {
        if (cancelled) return;
        const m: Record<string, BattleEntry> = {};
        for (const b of battles) {
          const key = normalizeKey(b.boss_name);
          if (!key) continue;
          m[key] = {
            name: key,
            rawName: b.boss_name,
            image: b.image || undefined,
            series: b.series || undefined,
            questId: b.quest_id || undefined,
            supporterSuffix: b.supporter_suffix || undefined,
          };
        }
        setMap(m);
      })
      .catch((e) => console.error("useBattleMapping fetch error", e))
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return { map, loading };
}
