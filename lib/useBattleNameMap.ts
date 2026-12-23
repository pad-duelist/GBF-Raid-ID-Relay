"use client";

import { useEffect, useState } from "react";
import { fetchBattles } from "@/lib/fetchBattles";

export type BattleNameMap = Record<string, string>; // boss_name → image URL

export function useBattleNameMap(): BattleNameMap {
  const [map, setMap] = useState<BattleNameMap>({});

  useEffect(() => {
    let cancelled = false;
    fetchBattles()
      .then((battles) => {
        if (cancelled) return;
        const next: BattleNameMap = {};
        for (const b of battles) if (b.image) next[b.boss_name] = b.image;
        setMap(next);
      })
      .catch((e) => console.error("useBattleNameMap error", e));
    return () => {
      cancelled = true;
    };
  }, []);

  return map;
}
