// lib/useSenderNames.ts (ブラウザ用)
// 投稿者ID → いまの表示名。
// DO中継の行に入っている名前は拡張機能のトークン発行時のもので、変更後もしばらく古いまま届く。
// そのため表示名は行の値ではなく、ここで投稿者ごとに1つに揃える。
import { useCallback, useEffect, useRef, useState } from "react";
import { getSupabaseBrowserClient } from "@/lib/supabase/browser";

const FRESH_MS = 60 * 1000; // 同じ人を引き直す間隔
const BATCH_MS = 100;
const MAX_IDS = 100; // /api/display-names の上限

type NamedRow = { sender_user_id?: string | null; user_name?: string | null };

export function useSenderNames() {
  const [names, setNames] = useState<Record<string, string>>({});
  const checkedAtRef = useRef<Map<string, number>>(new Map());
  const queueRef = useRef<Set<string>>(new Set());
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(timerRef.current), []);

  const merge = useCallback((found: Record<string, string>) => {
    setNames((prev) =>
      Object.keys(found).some((id) => prev[id] !== found[id]) ? { ...prev, ...found } : prev
    );
  }, []);

  /** /api/raids の行（サーバーで最新の名前に置き換え済み）から覚える */
  const learnNames = useCallback(
    (rows: NamedRow[]) => {
      const found: Record<string, string> = {};
      for (const r of rows) {
        if (!r.sender_user_id || !r.user_name) continue;
        found[r.sender_user_id] = r.user_name;
        checkedAtRef.current.set(r.sender_user_id, Date.now());
      }
      merge(found);
    },
    [merge]
  );

  /** 中継で届いた行の投稿者の名前を確認する（直近に確認済みなら何もしない） */
  const checkName = useCallback(
    (userId: string | null | undefined) => {
      if (!userId) return;
      if (Date.now() - (checkedAtRef.current.get(userId) ?? 0) < FRESH_MS) return;
      checkedAtRef.current.set(userId, Date.now());
      queueRef.current.add(userId);
      clearTimeout(timerRef.current);
      timerRef.current = setTimeout(async () => {
        const userIds = Array.from(queueRef.current).slice(0, MAX_IDS);
        queueRef.current.clear();
        try {
          const { data } = (await getSupabaseBrowserClient()?.auth.getSession()) ?? { data: null };
          const token = data?.session?.access_token;
          if (!token) throw new Error("login_required");
          const res = await fetch("/api/display-names", {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
            body: JSON.stringify({ userIds }),
            cache: "no-store",
          });
          if (!res.ok) throw new Error(String(res.status));
          merge((await res.json()).names ?? {});
        } catch (e) {
          console.warn("display name lookup failed:", e);
          // 次の投稿で引き直す
          userIds.forEach((id) => checkedAtRef.current.delete(id));
        }
      }, BATCH_MS);
    },
    [merge]
  );

  return { names, learnNames, checkName };
}
