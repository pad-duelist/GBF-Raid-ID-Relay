"use client";

import React, { useEffect, useState, useRef, useCallback, useMemo } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getSupabaseBrowserClient } from "@/lib/supabase/browser";
import { formatNumberWithComma } from "@/lib/numberFormat";
import GbfAssistList, { type AssistCardItem } from "./GbfAssistList";
import { useBattleNameMap } from "@/lib/useBattleNameMap";
import useBattleMapping, { normalizeKey } from "@/lib/useBattleMapping";
import { useSenderNames } from "@/lib/useSenderNames";
import { connectRelay, type RelayEvent, type RelaySession } from "@/lib/relayClient";

type RaidRow = {
  id: string;
  group_id: string;
  group_name?: string | null; // あっても使わない（互換のため）
  raid_id: string | null; // サポーター画面到達時の早期送信ではまだ無い
  boss_name: string | null;
  battle_name: string | null;
  hp_value: number | null;
  hp_percent: number | null;
  member_current: number | null;
  member_max: number | null;
  user_name: string | null;
  created_at: string;
  sender_user_id?: string | null; // Realtime受信時の自分除外用（あってもなくてもOK）
  series?: string | null;
  // サポーター遷移モード用（新しい拡張機能から届く。古い行は null）
  raid_internal_id?: string | null;
  quest_id?: string | null;
  supporter_suffix?: string | null; // 例: "1/5/0/7"
  pending?: boolean; // サポーター画面到達時点の早期送信（参戦後に正式な行へ置き換わる）
};

// 同じレイドを表すキー（早期送信と参戦時の送信を同一視する）
const raidKey = (r: RaidRow): string =>
  r.raid_internal_id ? `in:${r.raid_internal_id}` : `id:${r.id}`;

// DO中継から届いた行のID（中継側で付けたもの）。DBの行は別のIDを持つので、この形で同じ投稿と見なす
const relayRowId = (r: Pick<RaidRow, "group_id" | "raid_id">): string =>
  `rl:${r.group_id}:${r.raid_id}`;
const isRelayRow = (r: RaidRow): boolean => r.id.toString().startsWith("rl:");

// この端末だけ受信経路を切り替える（"1": 中継 / "0": 従来の Realtime）。無ければサーバーの設定に従う
const RELAY_OVERRIDE_KEY = "gbf-raid-relay";

// 早期送信の行を残す時間（参戦されないまま放置されたもの）
const PENDING_TTL_MS = 10 * 60 * 1000;

const looksLikeUrl = (s: string | null | undefined): boolean =>
  !!s && /^https?:\/\//.test(s);

const NOTIFY_ENABLED_KEY = "gbf-raid-notify-enabled";
const NOTIFY_VOLUME_KEY = "gbf-raid-notify-volume";
const AUTO_COPY_ENABLED_KEY = "gbf-raid-auto-copy-enabled";
const SETTINGS_COLLAPSED_KEY = "gbf-raid-settings-collapsed";
const COPIED_IDS_KEY = "gbf-copied-raid-ids";
// 全グループ表示（/owner/raids）でのみ使う「自分の投稿を表示」
const SHOW_OWN_KEY = "gbf-raid-owner-show-own";

// クリック時の動作：IDコピー（従来） / サポーター石選択画面へ遷移
type ClickMode = "copy" | "supporter";
const CLICK_MODE_KEY = "gbf-raid-click-mode";
// サポーター遷移は参戦時にエラーが出るため一時停止中。true に戻せば再開する
const SUPPORTER_MODE_ENABLED = false;
// クエストIDごとのURL末尾（1/5/0/7 など）を覚えておくキャッシュ
const SUPPORTER_SUFFIX_CACHE_KEY = "gbf-supporter-suffix-by-quest";
const GBF_SUPPORTER_BASE_URL = "https://game.granbluefantasy.jp/#quest/supporter_raid";

// 旧：参戦者数はグローバルキーのみだった（互換維持のため残す）
const MEMBER_MAX_FILTER_KEY = "gbf-raid-member-max-filter";

// ★追加Remember対象：マルチ/シリーズ
const BOSS_FILTER_KEY = "gbf-raid-boss-filter";
const SERIES_FILTER_KEY = "gbf-raid-series-filter";

// ★追加：グループ別保存キー
const keyForGroup = (base: string, groupId: string) => `${base}:${groupId}`;

type GroupPageClientProps = {
  groupId?: string;
  groupIds?: string[];
  pageTitle?: string;
  storageKey?: string;
  skipAccessCheck?: boolean;
};

/**
 * ★ラッパー：アクセス判定だけを担当
 * Hook の順序が崩れないように、UI本体は別コンポーネントへ切り出す
 */
export default function GroupPageClient({
  groupId,
  groupIds,
  pageTitle,
  storageKey,
  skipAccessCheck,
}: GroupPageClientProps) {
  const router = useRouter();

  const [accessOk, setAccessOk] = useState(false);
  const [accessChecking, setAccessChecking] = useState(true);
  const [accessErrorText, setAccessErrorText] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    (async () => {
      try {
        if (typeof window === "undefined") return;

        setAccessChecking(true);
        setAccessErrorText(null);
        setAccessOk(false);

        const userId = window.localStorage.getItem("extensionUserId");
        if (!userId || userId.trim().length === 0) {
          setAccessErrorText("ユーザーIDが未設定です。extension-token へ移動します…");
          router.replace("/extension-token");
          return;
        }

        // owner統合ページ等：呼び出し側で権限確認済みならスキップ
        if (skipAccessCheck) {
          if (!cancelled) setAccessOk(true);
          return;
        }

        if (!groupId) {
          setAccessErrorText("groupId が不正です。extension-token へ移動します…");
          router.replace("/extension-token");
          return;
        }

        const res = await fetch(
          `/api/group-access?groupId=${encodeURIComponent(groupId)}&userId=${encodeURIComponent(
            userId.trim()
          )}`,
          { cache: "no-store" }
        );

        if (!res.ok) {
          setAccessErrorText("グループ権限の確認に失敗しました。extension-token へ移動します…");
          router.replace("/extension-token");
          return;
        }

        const json = await res.json();
        if (!json?.allowed) {
          setAccessErrorText("このグループへのアクセス権限がありません。extension-token へ移動します…");
          router.replace("/extension-token");
          return;
        }

        if (!cancelled) setAccessOk(true);
      } catch (e) {
        console.error("group access check failed", e);
        setAccessErrorText("グループ権限の確認中にエラーが発生しました。extension-token へ移動します…");
        router.replace("/extension-token");
      } finally {
        if (!cancelled) setAccessChecking(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [groupId, router, skipAccessCheck]);

  const titleLine =
    pageTitle ??
    (groupId ? `グループ: ${groupId}` : "GBF Raid ID Relay");

  if (!accessOk) {
    return (
      <div className="min-h-screen bg-slate-900 text-slate-50 p-4">
        <div className="max-w-3xl mx-auto space-y-2">
          <div className="text-lg font-bold">GBF Raid ID Relay</div>
          <div className="text-sm text-slate-300">{titleLine}</div>
          <div className="text-sm">{accessChecking ? "権限確認中..." : "アクセス不可"}</div>
          {accessErrorText && <div className="text-xs text-slate-400">{accessErrorText}</div>}
        </div>
      </div>
    );
  }

  // accessOk になったら UI本体へ（Hook順序が崩れない）
  return (
    <GroupPageInner
      groupId={groupId}
      groupIds={groupIds}
      pageTitle={pageTitle}
      storageKey={storageKey}
    />
  );
}

/**
 * ★UI本体（Realtime対応）
 * - 初回は /api/raids で取得
 * - 以降は DO中継の WebSocket（/api/relay/token で接続先を取得）で受信
 * - 中継が無効・使えないときは /api/raids?mode=channel で得たチャンネルを Realtime(broadcast)購読
 */
function GroupPageInner({
  groupId,
  groupIds,
  pageTitle,
  storageKey,
}: {
  groupId?: string;
  groupIds?: string[];
  pageTitle?: string;
  storageKey?: string;
}) {
  const router = useRouter();

  const targetGroupIds = useMemo(() => {
    if (groupIds && groupIds.length > 0) return groupIds;
    if (groupId) return [groupId];
    return [];
  }, [groupId, groupIds]);

  // localStorage の保存先（単一は groupId、統合は owner_all など）
  const groupKey = useMemo(() => {
    return storageKey ?? groupId ?? "owner_all";
  }, [storageKey, groupId]);

  const targetKey = useMemo(() => {
    const ids = [...targetGroupIds].sort();
    return ids.join(",");
  }, [targetGroupIds]);

  const primaryGroupId = targetGroupIds[0] ?? groupId ?? "";

  const [raids, setRaids] = useState<RaidRow[]>([]);
  const { names: senderNames, learnNames, checkName } = useSenderNames();
  const [loading, setLoading] = useState(true);
  const raidsRef = useRef<RaidRow[]>([]);
  useEffect(() => {
    raidsRef.current = raids;
  }, [raids]);

  // 同じ投稿が中継とDB取得の両方から来るので、先に表示した方のIDに揃える
  // （途中でIDが変わると、新着と誤認して通知音・自動コピーが動いてしまう）
  const relayIdsRef = useRef<Set<string>>(new Set());
  const fetchedIdsRef = useRef<Set<string>>(new Set());
  const initialFetchRef = useRef<Promise<unknown>>(Promise.resolve());

  // 自分の投稿の表示切り替え（全グループ表示のみ。通常のグループページでは常に非表示）
  const canToggleOwn = !!groupIds && groupIds.length > 0;
  const [showOwnSetting, setShowOwnSetting] = useState<boolean>(
    () => typeof window !== "undefined" && window.localStorage.getItem(SHOW_OWN_KEY) === "true"
  );
  const showOwn = canToggleOwn && showOwnSetting;
  const showOwnRef = useRef<boolean>(showOwn);
  useEffect(() => {
    showOwnRef.current = showOwn;
  }, [showOwn]);

  const [bossFilter, setBossFilter] = useState<string>("");
  const [seriesFilter, setSeriesFilter] = useState<string>("");
  const [memberMaxFilter, setMemberMaxFilter] = useState<number | null>(null);

  const [copyMessage, setCopyMessage] = useState<string | null>(null);

  const audioRef = useRef<HTMLAudioElement | null>(null);

  const [notifyEnabled, setNotifyEnabled] = useState<boolean>(true);
  const [notifyVolume, setNotifyVolume] = useState<number>(0.7);

  const [autoCopyEnabled, setAutoCopyEnabled] = useState<boolean>(true);
  const [settingsCollapsed, setSettingsCollapsed] = useState<boolean>(false);

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (window.localStorage.getItem(SETTINGS_COLLAPSED_KEY) === "true") setSettingsCollapsed(true);
  }, []);

  const toggleSettingsCollapsed = () => {
    setSettingsCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(SETTINGS_COLLAPSED_KEY, String(next));
      } catch {}
      return next;
    });
  };
  const [lastAutoCopiedRaidId, setLastAutoCopiedRaidId] = useState<string | null>(null);
  const seenFilteredRaidIdsRef = useRef<Set<string>>(new Set());
  const autoCopyInitializedRef = useRef<boolean>(false);
  const prevFilterRef = useRef<string>("");

  const [copiedIds, setCopiedIds] = useState<Set<string>>(new Set());

  const [clickMode, setClickMode] = useState<ClickMode>("copy");
  const supporterSuffixCacheRef = useRef<Record<string, string>>({});

  const battleMap = useBattleNameMap();

  // クエストID → 末尾 のサーバー記録（URL補完用）
  const questSuffixMapRef = useRef<Record<string, string>>({});
  useEffect(() => {
    let cancelled = false;
    fetch("/api/quests", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => {
        if (cancelled || !j?.quests) return;
        const m: Record<string, string> = {};
        for (const [qid, v] of Object.entries(j.quests as Record<string, any>)) {
          if (v?.supporter_suffix) m[qid] = String(v.supporter_suffix);
        }
        questSuffixMapRef.current = m;
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);
  const { map: battleMappingMap } = useBattleMapping();

  const battleMappingMapRef = useRef<Record<string, any>>({});
  useEffect(() => {
    battleMappingMapRef.current = battleMappingMap as any;
  }, [battleMappingMap]);

  const prevAllIdsRef = useRef<Set<string>>(new Set());
  const prevSoundClickModeRef = useRef<ClickMode | null>(null);

  const lastActiveCopiedRaidInternalIdRef = useRef<string | null>(null);
  const filteredRaidsRef = useRef<RaidRow[]>([]);
  const autoCopyEnabledRef = useRef<boolean>(true);
  const fetchRaidsRef = useRef<() => Promise<RaidRow[]>>(async () => []);
  const bossFilterRef = useRef<string>("");
  const seriesFilterRef = useRef<string>("");
  const memberMaxFilterRef = useRef<number | null>(null);

  const currentUserIdRef = useRef<string | null>(null);
  const isOwnRaid = useCallback((r: RaidRow): boolean => {
    const mine = currentUserIdRef.current?.trim();
    return !!mine && r.sender_user_id === mine;
  }, []);

  const toggleShowOwn = (next: boolean) => {
    try {
      window.localStorage.setItem(SHOW_OWN_KEY, String(next));
    } catch {}
    // 一覧を取り直す。入れ替わった行を新着扱いして通知音・自動コピーが動かないよう初期状態に戻す
    showOwnRef.current = next;
    autoCopyInitializedRef.current = false;
    setRaids([]);
    setShowOwnSetting(next);
  };

  // Supabase client / Realtime channel 管理（複数チャンネル対応）
  const sbRef = useRef<SupabaseClient | null>(null);
  const channelsRef = useRef<any[]>([]);
  const subscribedKeyRef = useRef<string | null>(null);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryCountRef = useRef<number>(0);
  const MAX_RETRY = 5;
  const BASE_RETRY_MS = 2000; // 2s, 4s, 8s, 16s, 32s

  const lastUserGestureAtRef = useRef<number>(0);
  const markUserGesture = useCallback(() => {
    lastUserGestureAtRef.current = Date.now();
  }, []);
  useEffect(() => {
    if (typeof window === "undefined") return;

    const onPointer = () => markUserGesture();
    const onKey = () => markUserGesture();

    window.addEventListener("pointerdown", onPointer, { capture: true });
    window.addEventListener("keydown", onKey, { capture: true });

    return () => {
      window.removeEventListener("pointerdown", onPointer, { capture: true } as any);
      window.removeEventListener("keydown", onKey, { capture: true } as any);
    };
  }, [markUserGesture]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    currentUserIdRef.current = window.localStorage.getItem("extensionUserId");
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      const raw = window.localStorage.getItem(COPIED_IDS_KEY);
      if (raw) {
        const arr = JSON.parse(raw) as string[];
        setCopiedIds(new Set(arr));
      }
    } catch (e) {
      console.warn("copied ids load failed", e);
    }
  }, []);

  const addToCopied = useCallback((id: string) => {
    setCopiedIds((prev) => {
      const next = new Set(prev);
      next.add(id);
      try {
        if (typeof window !== "undefined") {
          window.localStorage.setItem(COPIED_IDS_KEY, JSON.stringify(Array.from(next)));
        }
      } catch (e) {
        console.warn("failed to save copied ids", e);
      }
      return next;
    });
  }, []);

  const canAttemptAutoClipboard = useCallback(async (): Promise<boolean> => {
    if (typeof window === "undefined") return false;
    if (!window.isSecureContext) return false;
    if (document.visibilityState !== "visible") return false;
    if (!document.hasFocus()) return false;

    const ms = Date.now() - (lastUserGestureAtRef.current || 0);
    if (ms > 15000) return false;

    try {
      if ("permissions" in navigator && (navigator.permissions as any)?.query) {
        const st = await navigator.permissions.query({ name: "clipboard-write" as PermissionName });
        if (st.state === "denied") return false;
      }
    } catch {}

    return true;
  }, []);

  async function writeClipboard(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        const ok = document.execCommand("copy");
        document.body.removeChild(ta);
        return ok;
      } catch {
        return false;
      }
    }
  }

  const playNotifySound = useCallback(() => {
    if (!notifyEnabled) return;
    if (!audioRef.current) audioRef.current = new Audio("/notify.mp3");

    const audio = audioRef.current;
    audio.volume = notifyVolume;
    audio.currentTime = 0;
    audio.play().catch(() => {});
  }, [notifyEnabled, notifyVolume]);

  const getDisplayName = useCallback((raid: RaidRow): string => {
    const boss = raid.boss_name?.trim() || "";
    const battle = raid.battle_name?.trim() || "";
    if (boss && !looksLikeUrl(boss)) return boss;
    if (battle && !looksLikeUrl(battle)) return battle;
    return "不明なマルチ";
  }, []);

  const enrichSeries = useCallback((r: RaidRow): RaidRow => {
    const boss = r.boss_name?.trim() || "";
    const battle = r.battle_name?.trim() || "";
    let displayName = "不明なマルチ";
    if (boss && !looksLikeUrl(boss)) displayName = boss;
    else if (battle && !looksLikeUrl(battle)) displayName = battle;

    const key = normalizeKey(displayName);
    const mapping = (battleMappingMapRef.current as any)?.[key];
    const mergedSeries =
      r.series && r.series.toString().trim().length > 0
        ? r.series.toString().trim()
        : mapping?.series ?? null;

    return { ...r, series: mergedSeries };
  }, []);

  useEffect(() => {
    setRaids((prev) => prev.map((r) => enrichSeries(r)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [battleMappingMap]);

  const fetchRaids = useCallback(async (): Promise<RaidRow[]> => {
    if (!targetGroupIds || targetGroupIds.length === 0) {
      setRaids([]);
      setLoading(false);
      return [];
    }

    try {
      let userId: string | null = null;
      if (typeof window !== "undefined") {
        userId = localStorage.getItem("extensionUserId");
      }

      const fetchOne = async (gid: string) => {
        const query = new URLSearchParams({
          groupId: String(gid),
          limit: "50",
        });

        if (userId && userId.trim().length > 0) {
          query.set(showOwn ? "userId" : "excludeUserId", userId.trim());
        }

        const res = await fetch(`/api/raids?${query.toString()}`, { cache: "no-store" });
        if (!res.ok) {
          console.error("failed to fetch raids", res.status);
          return [] as RaidRow[];
        }

        const json = await res.json();
        const rawData: RaidRow[] = Array.isArray(json) ? json : (json.raids as RaidRow[]) ?? [];
        learnNames(rawData);
        return rawData.map((r) => {
          if (!r.raid_id) return enrichSeries(r);
          const relayId = relayRowId(r);
          if (relayIdsRef.current.has(relayId)) return enrichSeries({ ...r, id: relayId });
          fetchedIdsRef.current.add(relayId);
          return enrichSeries(r);
        });
      };

      const chunks = await Promise.all(targetGroupIds.map((gid) => fetchOne(gid)));
      // 取得中に表示設定が切り替わったら、古い設定の結果は捨てる
      if (showOwnRef.current !== showOwn) return [];
      const merged = chunks.flat();

      const uniq = new Map<string, RaidRow>();
      for (const r of merged) uniq.set(r.id, r);

      const sorted = Array.from(uniq.values()).sort((a, b) => {
        const ta = Date.parse(a.created_at);
        const tb = Date.parse(b.created_at);
        if (Number.isNaN(ta) || Number.isNaN(tb)) return 0;
        return tb - ta;
      });

      const sliced = sorted.slice(0, 50);

      const fetchedKeys = new Set(sliced.map(raidKey));
      const fetchedIds = new Set(sliced.map((r) => r.id));
      // 中継で届いた行はDBへの保存が後追いなので、まだ取得結果に無くても残す
      const withUnsaved = (prev: RaidRow[]): RaidRow[] => {
        const now = Date.now();
        const keep = prev.filter((r) =>
          r.pending
            ? !fetchedKeys.has(raidKey(r)) && now - Date.parse(r.created_at) < PENDING_TTL_MS
            : isRelayRow(r) && !fetchedIds.has(r.id)
        );
        if (keep.length === 0) return sliced;
        return [...keep, ...sliced]
          .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
          .slice(0, 50);
      };
      setRaids(withUnsaved);
      return withUnsaved(raidsRef.current);
    } catch (e) {
      console.error("fetchRaids error", e);
      setRaids([]);
      return [];
    } finally {
      setLoading(false);
    }
  }, [enrichSeries, targetGroupIds, showOwn, learnNames]);

  useEffect(() => {
    fetchRaidsRef.current = fetchRaids;
  }, [fetchRaids]);

  useEffect(() => {
    setLoading(true);
    initialFetchRef.current = fetchRaids();
  }, [targetKey, fetchRaids]);

  // ===== サポーター遷移モード =====
  // 同じクエストIDの他の行から末尾（1/5/0/7 など）を補完するためのマップ
  const suffixByQuestFromRaids = useMemo(() => {
    const m: Record<string, string> = {};
    for (const r of raids) {
      if (r.quest_id && r.supporter_suffix && !m[r.quest_id]) m[r.quest_id] = r.supporter_suffix;
    }
    return m;
  }, [raids]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const cache = supporterSuffixCacheRef.current;
    let changed = false;
    for (const [qid, suffix] of Object.entries(suffixByQuestFromRaids)) {
      if (cache[qid] !== suffix) {
        cache[qid] = suffix;
        changed = true;
      }
    }
    if (!changed) return;
    try {
      window.localStorage.setItem(SUPPORTER_SUFFIX_CACHE_KEY, JSON.stringify(cache));
    } catch {}
  }, [suffixByQuestFromRaids]);

  // 内部レイドID + クエストID + 末尾 → サポーター石選択画面のURL（作れなければ null）
  const buildSupporterUrl = (raid: RaidRow): string | null => {
    const raidInternalId = (raid.raid_internal_id ?? "").toString().trim();
    if (!/^\d+$/.test(raidInternalId)) return null;

    const mapping = (battleMappingMap as any)?.[normalizeKey(getDisplayName(raid))];

    const questId = ((raid.quest_id ?? mapping?.questId ?? "") as string).toString().trim();
    if (!/^\d+$/.test(questId)) return null;

    const suffix = (
      raid.supporter_suffix ||
      suffixByQuestFromRaids[questId] ||
      supporterSuffixCacheRef.current[questId] ||
      questSuffixMapRef.current[questId] ||
      mapping?.supporterSuffix ||
      ""
    )
      .toString()
      .trim();
    if (!/^\d+(\/\d+)*$/.test(suffix)) return null;

    return `${GBF_SUPPORTER_BASE_URL}/${raidInternalId}/${questId}/${suffix}`;
  };

  function openSupporter(raid: RaidRow) {
    markUserGesture();

    const url = buildSupporterUrl(raid);
    if (!url) {
      // URLを作れない行（古い拡張機能からの送信など）は従来どおりIDコピー
      void copyId(raid.raid_id, raid.id, "サポーターURLを作れないため、");
      return;
    }

    addToCopied(raid.id);

    // 新しいタブは開かず、このタブのままゲームへ遷移する
    // （既読の保存を先に終わらせるため一拍おく）
    setTimeout(() => {
      window.location.href = url;
    }, 0);
  }

  async function copyId(text: string | null, internalId?: string, notePrefix = "") {
    markUserGesture();
    if (!text) {
      // 早期送信（サポーター画面到達時点）の行はまだバトルIDが無い
      setCopyMessage("まだIDが届いていません（送信者の参戦待ち）。サポーター遷移モードなら開けます");
      setTimeout(() => setCopyMessage(null), 2500);
      return;
    }
    try {
      const ok = await writeClipboard(text);
      if (!ok) return;

      setCopyMessage(`${notePrefix}ID ${text} をコピーしました`);
      setTimeout(() => setCopyMessage(null), 1500);

      if (internalId) addToCopied(internalId);
    } catch (e) {
      console.error(e);
    }
  }

  useEffect(() => {
    audioRef.current = new Audio("/notify.mp3");

    if (typeof window === "undefined") return;

    const savedEnabled = window.localStorage.getItem(NOTIFY_ENABLED_KEY);
    const savedVolume = window.localStorage.getItem(NOTIFY_VOLUME_KEY);
    const savedAutoCopy = window.localStorage.getItem(AUTO_COPY_ENABLED_KEY);

    if (savedEnabled !== null) setNotifyEnabled(savedEnabled === "true");
    if (savedVolume !== null) {
      const v = Number(savedVolume);
      if (!Number.isNaN(v) && v >= 0 && v <= 1) setNotifyVolume(v);
    }
    if (savedAutoCopy !== null) setAutoCopyEnabled(savedAutoCopy === "true");

    const savedClickMode = window.localStorage.getItem(CLICK_MODE_KEY);
    if (savedClickMode === "copy" || (SUPPORTER_MODE_ENABLED && savedClickMode === "supporter")) {
      setClickMode(savedClickMode);
    }

    try {
      const rawSuffix = window.localStorage.getItem(SUPPORTER_SUFFIX_CACHE_KEY);
      if (rawSuffix) {
        const parsed = JSON.parse(rawSuffix);
        if (parsed && typeof parsed === "object") {
          supporterSuffixCacheRef.current = { ...parsed, ...supporterSuffixCacheRef.current };
        }
      }
    } catch {}

    // ★マルチ/シリーズ/参戦者数 ensure groupKey
    if (!groupKey) return;

    const savedBoss = window.localStorage.getItem(keyForGroup(BOSS_FILTER_KEY, groupKey));
    if (savedBoss != null) setBossFilter(savedBoss);

    const savedSeriesRaw = window.localStorage.getItem(keyForGroup(SERIES_FILTER_KEY, groupKey));
    if (savedSeriesRaw != null) {
      const normalized = savedSeriesRaw.replace(/\u3000/g, " ").trim();
      setSeriesFilter(normalized);
    }

    const savedMemberMax =
      window.localStorage.getItem(keyForGroup(MEMBER_MAX_FILTER_KEY, groupKey)) ??
      window.localStorage.getItem(MEMBER_MAX_FILTER_KEY);

    if (savedMemberMax !== null) {
      const n = Number(savedMemberMax);
      if (!Number.isNaN(n) && n >= 2 && n <= 5) setMemberMaxFilter(n);
      else setMemberMaxFilter(null);
    }
  }, [groupKey]);

  useEffect(() => {
    if (typeof window === "undefined") return;

    window.localStorage.setItem(NOTIFY_ENABLED_KEY, String(notifyEnabled));
    window.localStorage.setItem(NOTIFY_VOLUME_KEY, String(notifyVolume));
    window.localStorage.setItem(AUTO_COPY_ENABLED_KEY, String(autoCopyEnabled));
    window.localStorage.setItem(CLICK_MODE_KEY, clickMode);
    window.localStorage.setItem(
      MEMBER_MAX_FILTER_KEY,
      memberMaxFilter == null ? "" : String(memberMaxFilter)
    );

    if (!groupKey) return;
    window.localStorage.setItem(keyForGroup(BOSS_FILTER_KEY, groupKey), bossFilter);
    window.localStorage.setItem(keyForGroup(SERIES_FILTER_KEY, groupKey), seriesFilter);
    window.localStorage.setItem(
      keyForGroup(MEMBER_MAX_FILTER_KEY, groupKey),
      memberMaxFilter == null ? "" : String(memberMaxFilter)
    );
  }, [
    groupKey,
    notifyEnabled,
    notifyVolume,
    autoCopyEnabled,
    clickMode,
    bossFilter,
    seriesFilter,
    memberMaxFilter,
  ]);

  useEffect(() => {
    autoCopyEnabledRef.current = autoCopyEnabled;
  }, [autoCopyEnabled]);
  useEffect(() => {
    bossFilterRef.current = bossFilter;
  }, [bossFilter]);
  useEffect(() => {
    seriesFilterRef.current = seriesFilter;
  }, [seriesFilter]);
  useEffect(() => {
    memberMaxFilterRef.current = memberMaxFilter;
  }, [memberMaxFilter]);

  const getImageUrl = (raid: RaidRow): string | undefined => {
    if (looksLikeUrl(raid.battle_name)) return raid.battle_name as string;
    if (looksLikeUrl(raid.boss_name)) return raid.boss_name as string;
    const name = getDisplayName(raid);
    return (battleMap as any)?.[name];
  };

  const matchesMemberMax = (raid: RaidRow, max: number | null): boolean => {
    if (max == null) return true;
    if (raid.member_current == null) return true;
    return raid.member_current <= max;
  };

  // ===== Realtime購読セットアップ（複数グループ対応） =====
  const teardownRealtime = useCallback(async () => {
    // リトライタイマーをクリア
    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    try {
      const sb = sbRef.current;
      const list = channelsRef.current;
      if (sb && list && list.length > 0) {
        await Promise.all(list.map((ch) => sb.removeChannel(ch)));
      }
    } catch {
      // noop
    } finally {
      channelsRef.current = [];
      subscribedKeyRef.current = null;
    }
  }, []);

  const upsertIncomingRaid = useCallback(
    (incoming: RaidRow) => {
      if (!showOwnRef.current && isOwnRaid(incoming)) return;

      setRaids((prevAll) => {
        if (prevAll.some((r) => r.id === incoming.id)) return prevAll;

        // 参戦されないまま時間が経った早期送信の行は消す
        const now = Date.now();
        const prev = prevAll.filter(
          (r) => !r.pending || now - Date.parse(r.created_at) < PENDING_TTL_MS
        );

        const key = raidKey(incoming);
        const sameRaid = prev.filter((r) => raidKey(r) === key);

        // 早期送信：同じレイドが既に一覧にあれば無視
        if (incoming.pending && sameRaid.length > 0) return prev;

        // 正式な行：同じレイドの早期送信の行を置き換える
        const base =
          !incoming.pending && sameRaid.some((r) => r.pending)
            ? prev.filter((r) => !(r.pending && raidKey(r) === key))
            : prev;

        const enriched = enrichSeries(incoming);
        const next = [enriched, ...base];

        next.sort((a, b) => {
          const ta = Date.parse(a.created_at);
          const tb = Date.parse(b.created_at);
          if (Number.isNaN(ta) || Number.isNaN(tb)) return 0;
          return tb - ta;
        });

        return next.slice(0, 50);
      });
    },
    [enrichSeries, isOwnRaid]
  );

  const removePending = useCallback((internalId: string) => {
    // 参戦時に抑制・ブロックされた早期送信を取り消す
    setRaids((prev) => {
      const next = prev.filter((r) => !(r.pending && r.raid_internal_id === internalId));
      return next.length === prev.length ? prev : next;
    });
  }, []);

  // ===== DO中継での受信 =====
  const fetchRelaySession = useCallback(async (): Promise<RelaySession | null> => {
    const override = window.localStorage.getItem(RELAY_OVERRIDE_KEY);
    if (override === "0" || targetGroupIds.length === 0) return null;

    // 中継は本人確認にログイン情報を使う（ログインが切れていれば従来の経路で受信する）
    const { data } = (await getSupabaseBrowserClient()?.auth.getSession()) ?? { data: null };
    const accessToken = data?.session?.access_token;
    if (!accessToken) return null;

    const res = await fetch("/api/relay/token", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ role: "viewer", groupIds: targetGroupIds }),
      cache: "no-store",
    });
    if (res.status >= 500) throw new Error(`relay token: ${res.status}`);
    if (!res.ok) return null;
    const json = await res.json();
    if (!json?.token || (!json.enabled && override !== "1")) return null;
    return { url: json.url, token: json.token, exp: json.exp };
  }, [targetGroupIds]);

  const onRelayEvent = useCallback(
    (event: RelayEvent) => {
      const row = event.row as RaidRow;
      if (event.type === "retract") {
        if (row.raid_internal_id) removePending(row.raid_internal_id);
        return;
      }
      if (!showOwnRef.current && isOwnRaid(row)) return;
      checkName(row.sender_user_id);
      if (event.type === "raid") {
        if (fetchedIdsRef.current.has(row.id)) return; // DBから取得済み
        relayIdsRef.current.add(row.id);
      }
      upsertIncomingRaid(row);
    },
    [checkName, isOwnRaid, removePending, upsertIncomingRaid]
  );

  const setupRealtime = useCallback(async () => {
    if (!targetGroupIds || targetGroupIds.length === 0) return;

    if (!sbRef.current) {
      sbRef.current = getSupabaseBrowserClient();
    }
    if (!sbRef.current) {
      console.warn("Supabase client not initialized (missing NEXT_PUBLIC_SUPABASE_* env).");
      return;
    }

    // すでに同一セットで購読中なら何もしない
    if (subscribedKeyRef.current === targetKey && channelsRef.current.length > 0) return;

    await teardownRealtime();

    let userId = currentUserIdRef.current?.trim() || "";
    if (!userId && typeof window !== "undefined") {
      userId = window.localStorage.getItem("extensionUserId")?.trim() || "";
      currentUserIdRef.current = userId || null;
    }
    if (!userId) {
      console.warn("userId missing for channel fetch");
      return;
    }

    const fetchChannelName = async (gid: string): Promise<string | null> => {
      const q = new URLSearchParams({
        groupId: String(gid),
        mode: "channel",
        userId,
      });

      const res = await fetch(`/api/raids?${q.toString()}`, { cache: "no-store" });
      if (!res.ok) return null;

      const json = await res.json();
      const channelName = json?.channel as string | undefined;
      return channelName ?? null;
    };

    const channelNames = await Promise.all(targetGroupIds.map((gid) => fetchChannelName(gid)));
    const validNames = channelNames.filter((x): x is string => !!x);

    if (validNames.length === 0) return;

    const sb = sbRef.current;

    const channels = validNames.map((channelName) =>
      sb
        .channel(channelName)
        .on("broadcast", { event: "raid" }, (payload: any) => {
          const row = (payload as any)?.payload as RaidRow | undefined;
          if (!row?.id) return;
          if (!row.raid_id && !row.pending) return;
          upsertIncomingRaid(row);
        })
        .on("broadcast", { event: "retract" }, (payload: any) => {
          const internalId = (payload as any)?.payload?.raid_internal_id as string | undefined;
          if (internalId) removePending(internalId);
        })
    );

    channelsRef.current = channels;
    subscribedKeyRef.current = targetKey;

    channels.forEach((ch) => {
      ch.subscribe((status: string) => {
        if (status === "SUBSCRIBED") {
          // 購読成功 → リトライカウントをリセット
          retryCountRef.current = 0;
        } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
          console.warn("realtime subscribe failed:", status);
          scheduleRetry();
        }
      });
    });
  }, [targetGroupIds, targetKey, teardownRealtime, upsertIncomingRaid, removePending]);

  // setupRealtime を Ref 経由で参照（scheduleRetry との相互依存を回避）
  const setupRealtimeRef = useRef(setupRealtime);
  useEffect(() => {
    setupRealtimeRef.current = setupRealtime;
  }, [setupRealtime]);

  // ===== 購読失敗時の指数バックオフ再接続 =====
  const scheduleRetry = useCallback(() => {
    // すでにリトライ予約済みなら何もしない
    if (retryTimerRef.current) return;

    if (retryCountRef.current >= MAX_RETRY) {
      console.error(
        `realtime: ${MAX_RETRY}回リトライしましたが接続できませんでした。ページをリロードしてください。`
      );
      return;
    }

    const count = retryCountRef.current;
    const delay = BASE_RETRY_MS * Math.pow(2, count); // 2s, 4s, 8s, 16s, 32s
    retryCountRef.current = count + 1;

    console.log(`realtime: ${delay}ms 後にリトライします (${count + 1}/${MAX_RETRY})`);

    retryTimerRef.current = setTimeout(async () => {
      retryTimerRef.current = null;
      try {
        // 既存チャンネルを破棄してから再セットアップ
        subscribedKeyRef.current = null; // setupRealtimeの早期リターンを防ぐ
        await teardownRealtime();
        await setupRealtimeRef.current();
      } catch (e) {
        console.error("realtime retry failed:", e);
        scheduleRetry(); // リトライ自体が失敗したら再スケジュール
      }
    }, delay);
  }, [teardownRealtime]);

  useEffect(() => {
    let disposed = false;
    let stopRelay: (() => void) | null = null;

    const startLegacy = () => {
      if (disposed) return;
      setupRealtime().catch((e) => console.error("setupRealtime error", e));
    };

    (async () => {
      let session: RelaySession | null = null;
      try {
        session = await fetchRelaySession();
      } catch (e) {
        console.warn("relay unavailable; using realtime:", e);
      }
      if (!session) return startLegacy();

      // 先に一覧を出しておく（直近分のスナップショットを新着扱いして通知音が鳴るのを防ぐ）
      await initialFetchRef.current;
      if (disposed) return;
      stopRelay = connectRelay({
        session,
        fetchSession: fetchRelaySession,
        onEvent: onRelayEvent,
        onUnavailable: startLegacy,
      });
    })();

    return () => {
      disposed = true;
      stopRelay?.();
      void teardownRealtime();
    };
  }, [targetKey, setupRealtime, teardownRealtime, fetchRelaySession, onRelayEvent]);

  // ===== タブ/ウィンドウ復帰時の「瞬間コピー」ロジック（あなたの元のまま） =====
  useEffect(() => {
    let disposed = false;

    const pickLatestByCreatedAt = (list: RaidRow[]) => {
      if (!list || list.length === 0) return null;
      return list.reduce((a, b) => {
        const ta = Date.parse(a.created_at);
        const tb = Date.parse(b.created_at);
        if (Number.isNaN(ta) || Number.isNaN(tb)) return a;
        return tb > ta ? b : a;
      });
    };

    const applySuppressForAutoCopyEffect = (list: RaidRow[]) => {
      const bf = bossFilterRef.current;
      const sf = seriesFilterRef.current;
      const mf = memberMaxFilterRef.current;
      prevFilterRef.current = `${bf}|${sf}|${mf ?? ""}`;
      autoCopyInitializedRef.current = true;
      seenFilteredRaidIdsRef.current = new Set(list.map((r) => r.id));
    };

    const doCopy = async (latest: RaidRow) => {
      if (!latest?.raid_id) return false;
      if (lastActiveCopiedRaidInternalIdRef.current === latest.id) return false;

      const okToTry = await canAttemptAutoClipboard();
      if (!okToTry) return false;

      const ok = await writeClipboard(latest.raid_id);
      if (!ok) return false;

      lastActiveCopiedRaidInternalIdRef.current = latest.id;

      setLastAutoCopiedRaidId(latest.id);
      addToCopied(latest.id);
      setCopyMessage(`ID ${latest.raid_id} をコピーしました`);
      setTimeout(() => setCopyMessage(null), 1500);

      return true;
    };

    const copyLatestOnActive = async () => {
      if (disposed) return;

      if (!autoCopyEnabledRef.current) return;

      if (document.visibilityState !== "visible") return;
      if (!document.hasFocus()) return;

      const immediateList = filteredRaidsRef.current.filter(
        (r) => !!r.raid_id && !isOwnRaid(r)
      );
      if (immediateList && immediateList.length > 0) {
        const latestNow = pickLatestByCreatedAt(immediateList);
        if (latestNow) {
          await doCopy(latestNow);
          applySuppressForAutoCopyEffect(immediateList);
        }
      }

      fetchRaidsRef
        .current()
        .then(async (merged) => {
          if (disposed) return;
          if (!merged || merged.length === 0) return;

          if (document.visibilityState !== "visible") return;
          if (!document.hasFocus()) return;

          const bf = bossFilterRef.current;
          const sf = seriesFilterRef.current;
          const mf = memberMaxFilterRef.current;

          const list = merged.filter((r) => {
            const matchBoss = bf ? getDisplayName(r) === bf : true;
            const raidSeries = (r.series ?? "").toString().trim();
            const matchSeries = sf ? raidSeries === sf : true;
            const matchMember = matchesMemberMax(r, mf);
            return !!r.raid_id && !isOwnRaid(r) && matchBoss && matchSeries && matchMember;
          });
          if (!list || list.length === 0) return;

          const latestFetched = pickLatestByCreatedAt(list);
          if (!latestFetched) return;

          await doCopy(latestFetched);
          applySuppressForAutoCopyEffect(list);
        })
        .catch(() => {});
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") void copyLatestOnActive();
    };
    const onFocus = () => {
      markUserGesture();
      void copyLatestOnActive();
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("focus", onFocus);

    void copyLatestOnActive();

    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("focus", onFocus);
    };
  }, [addToCopied, canAttemptAutoClipboard, getDisplayName, isOwnRaid, markUserGesture]);

  // IDコピーモードでは「ID待ち」行を出さない（コピーできるIDが無いため）。サポーター遷移モードでは表示する
  const visibleRaids = useMemo(
    () => (clickMode === "copy" ? raids.filter((r) => !r.pending) : raids),
    [raids, clickMode]
  );

  useEffect(() => {
    if (!visibleRaids) return;

    const currentIdsSet = new Set(visibleRaids.map(raidKey));
    const prev = prevAllIdsRef.current;

    // モード切替で表示行が増減したときは鳴らさない
    const modeChanged = prevSoundClickModeRef.current !== clickMode;
    prevSoundClickModeRef.current = clickMode;

    if (prev.size === 0 || modeChanged) {
      prevAllIdsRef.current = currentIdsSet;
      return;
    }

    // 自分の投稿では鳴らさない
    const newIds = visibleRaids.filter((r) => !prev.has(raidKey(r)) && !isOwnRaid(r));
    prevAllIdsRef.current = currentIdsSet;

    if (newIds.length === 0) return;

    const hasMatch = newIds.some((r) => {
      const matchBoss = bossFilter ? getDisplayName(r) === bossFilter : true;
      const raidSeries = (r.series ?? "").toString().trim();
      const matchSeries = seriesFilter ? raidSeries === seriesFilter : true;
      const matchMember = matchesMemberMax(r, memberMaxFilter);
      return matchBoss && matchSeries && matchMember;
    });

    if (hasMatch) playNotifySound();
  }, [visibleRaids, clickMode, bossFilter, seriesFilter, memberMaxFilter, playNotifySound, getDisplayName, isOwnRaid]);

  const filteredRaids = visibleRaids.filter((raid) => {
    const matchBoss = bossFilter ? getDisplayName(raid) === bossFilter : true;
    const raidSeries = (raid.series ?? "").toString().trim();
    const matchSeries = seriesFilter ? raidSeries === seriesFilter : true;
    const matchMember = matchesMemberMax(raid, memberMaxFilter);
    return matchBoss && matchSeries && matchMember;
  });

  useEffect(() => {
    filteredRaidsRef.current = filteredRaids;
  }, [filteredRaids]);

  useEffect(() => {
    if (!filteredRaids || filteredRaids.length === 0) {
      seenFilteredRaidIdsRef.current = new Set();
      return;
    }

    const currentIds = new Set(filteredRaids.map((r) => r.id));
    const combinedFilterKey = `${bossFilter}|${seriesFilter}|${memberMaxFilter ?? ""}`;
    const filterChanged = combinedFilterKey !== prevFilterRef.current;
    prevFilterRef.current = combinedFilterKey;

    if (!autoCopyInitializedRef.current || filterChanged) {
      seenFilteredRaidIdsRef.current = currentIds;
      autoCopyInitializedRef.current = true;
      return;
    }

    if (!autoCopyEnabled) {
      seenFilteredRaidIdsRef.current = currentIds;
      return;
    }

    const newlyAdded = filteredRaids.filter(
      (raid) =>
        !seenFilteredRaidIdsRef.current.has(raid.id) && !!raid.raid_id && !isOwnRaid(raid)
    );

    if (newlyAdded.length > 0) {
      const target = newlyAdded[0];
      const targetRaidId = target.raid_id as string;

      (async () => {
        const okToTry = await canAttemptAutoClipboard();
        if (!okToTry) return;

        const ok = await writeClipboard(targetRaidId);
        if (!ok) return;

        setLastAutoCopiedRaidId(target.id);
        addToCopied(target.id);
        setCopyMessage(`ID ${target.raid_id} をコピーしました`);
        setTimeout(() => setCopyMessage(null), 1500);
      })().catch(() => {});
    }

    seenFilteredRaidIdsRef.current = currentIds;
  }, [
    filteredRaids,
    bossFilter,
    seriesFilter,
    memberMaxFilter,
    autoCopyEnabled,
    addToCopied,
    canAttemptAutoClipboard,
    isOwnRaid,
  ]);

  const uniqueBosses = Array.from(
    new Set(
      raids
        .map((r) => getDisplayName(r))
        .filter((v) => v && v !== "不明なマルチ")
    )
  );

  const seriesCountMap = raids.reduce<Record<string, number>>((acc, r) => {
    const raw = (r.series ?? "").toString();
    const normalized = raw.replace(/\u3000/g, " ").trim();
    if (!normalized) return acc;
    acc[normalized] = (acc[normalized] || 0) + 1;
    return acc;
  }, {});

  const uniqueSeries = Object.keys(seriesCountMap).sort();

  useEffect(() => {
    if (loading) return;
    if (!raids || raids.length === 0) return;
    if (!bossFilter) return;

    if (!uniqueBosses.includes(bossFilter)) {
      setBossFilter("");
    }
  }, [bossFilter, uniqueBosses, loading, raids]);

  useEffect(() => {
    if (loading) return;
    if (!raids || raids.length === 0) return;
    if (!seriesFilter) return;

    if (!uniqueSeries.includes(seriesFilter)) {
      setSeriesFilter("");
    }
  }, [seriesFilter, uniqueSeries, loading, raids]);

  const titleLine =
    pageTitle ??
    (groupIds && groupIds.length > 0 ? "Ownerまとめ（全グループ）" : `グループ: ${groupId}`);

  return (
    <div className="min-h-screen bg-slate-900 text-slate-50 p-4">
      <div className="max-w-3xl mx-auto space-y-4">
        <div className={`relative ${settingsCollapsed ? "h-4" : ""}`}>
        <button
          type="button"
          onClick={toggleSettingsCollapsed}
          aria-expanded={!settingsCollapsed}
          title={settingsCollapsed ? "設定を表示" : "設定を隠す"}
          className="absolute top-0 right-0 z-10 bg-slate-700/80 hover:bg-slate-600 text-slate-200 text-[10px] leading-none px-1.5 py-0.5 rounded whitespace-nowrap"
        >
          {settingsCollapsed ? "▼ 表示" : "▲ 隠す"}
        </button>
        <header
          className={`${
            settingsCollapsed ? "hidden" : "flex"
          } flex-col gap-2 pt-4 sm:flex-row sm:items-center sm:justify-between`}
        >
          <div>
            <Link
              href="/"
              className="text-xs sm:text-sm text-slate-300 hover:text-white hover:underline"
            >
              ← トップへ戻る
            </Link>
            <h1 className="text-lg font-bold">
              <Link href="/" className="hover:underline">
                GBF Raid ID Relay
              </Link>
            </h1>
            <div className="text-xl font-bold text-white mt-1">{titleLine}</div>
          </div>

          <div className="flex flex-col gap-2 sm:items-end">
            <div className="flex items-stretch gap-2">
              <div className="flex flex-col">
                <label className="text-xs sm:text-sm text-slate-300 mb-1">マルチ絞り込み</label>
                <select
                  className="bg-slate-800 border border-slate-600 rounded px-3 text-xs sm:text-sm h-9"
                  value={bossFilter}
                  onChange={(e) => setBossFilter(e.target.value)}
                >
                  <option value="">すべて</option>
                  {uniqueBosses.map((boss) => (
                    <option key={boss} value={boss}>
                      {boss}
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex flex-col">
                <label className="text-xs sm:text-sm text-slate-300 mb-1">シリーズ</label>
                <select
                  className="bg-slate-800 border border-slate-600 rounded px-3 text-xs sm:text-sm h-9"
                  value={seriesFilter}
                  onChange={(e) => setSeriesFilter(e.target.value)}
                >
                  <option value="">すべて</option>
                  {uniqueSeries.map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex flex-col">
                <label className="text-xs sm:text-sm text-slate-300 mb-1">参戦者数</label>
                <select
                  className="bg-slate-800 border border-slate-600 rounded px-3 text-xs sm:text-sm h-9"
                  value={memberMaxFilter == null ? "" : String(memberMaxFilter)}
                  onChange={(e) => {
                    const v = e.target.value;
                    if (!v) setMemberMaxFilter(null);
                    else {
                      const n = Number(v);
                      if (!Number.isNaN(n)) setMemberMaxFilter(n);
                      else setMemberMaxFilter(null);
                    }
                  }}
                >
                  <option value="">すべて</option>
                  <option value="5">5人以下</option>
                  <option value="4">4人以下</option>
                  <option value="3">3人以下</option>
                  <option value="2">2人以下</option>
                </select>
              </div>

              <div className="flex items-end gap-2">
                <button
                  type="button"
                  onClick={() => {
                    markUserGesture();
                    playNotifySound();
                  }}
                  className="bg-slate-700 hover:bg-slate-600 text-xs px-2 py-1 rounded h-9 flex items-center min-w-[48px] whitespace-nowrap"
                >
                  音テスト
                </button>

                <button
                  type="button"
                  onClick={() => {
                    markUserGesture();
                    // もともとのUIを崩さないためボタンは残す。
                    // 統合表示の場合は先頭のgroupIdで開く（同一UI優先）
                    if (primaryGroupId) router.push(`/raids/rankings?groupId=${primaryGroupId}`);
                  }}
                  className="bg-yellow-500 hover:bg-yellow-400 text-black text-xs px-2 py-1 rounded h-9 flex items-center"
                >
                  ランキングを見る
                </button>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-3 text-xs sm:text-sm">
              <label className="inline-flex items-center gap-1 cursor-pointer select-none">
                <input
                  type="checkbox"
                  className="h-4 w-4"
                  checked={notifyEnabled}
                  onChange={(e) => setNotifyEnabled(e.target.checked)}
                />
                <span>通知音</span>
              </label>

              <div className="flex items-center gap-2">
                <span className="whitespace-nowrap">音量</span>
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={Math.round(notifyVolume * 100)}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    const normalized = Math.min(100, Math.max(0, v)) / 100;
                    setNotifyVolume(normalized);
                  }}
                />
                <span className="w-10 text-right">{Math.round(notifyVolume * 100)}%</span>
              </div>

              <label className="inline-flex items-center gap-1 cursor-pointer select-none">
                <input
                  type="checkbox"
                  className="h-4 w-4"
                  checked={autoCopyEnabled}
                  onChange={(e) => setAutoCopyEnabled(e.target.checked)}
                />
                <span>自動コピー</span>
              </label>

              {canToggleOwn && (
                <label className="inline-flex items-center gap-1 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    className="h-4 w-4"
                    checked={showOwn}
                    onChange={(e) => toggleShowOwn(e.target.checked)}
                  />
                  <span>自分の投稿を表示</span>
                </label>
              )}

              <button
                type="button"
                onClick={() => router.push("/extension-token")}
                title="ユーザーID・所属グループ・拡張機能の案内ページへ"
                className="bg-slate-700 hover:bg-slate-600 text-xs px-2 py-1 rounded h-9 flex items-center whitespace-nowrap"
              >
                ユーザーID・グループ
              </button>
            </div>
          </div>
        </header>
        </div>

        {copyMessage && <div className="text-sm text-emerald-300">{copyMessage}</div>}

        <GbfAssistList
          tabMode={clickMode}
          supporterEnabled={SUPPORTER_MODE_ENABLED}
          onTabChange={(mode) => {
            markUserGesture();
            if (mode === "supporter" && !SUPPORTER_MODE_ENABLED) return;
            setClickMode(mode);
          }}
          onRefresh={() => {
            markUserGesture();
            setLoading(true);
            void fetchRaidsRef.current();
          }}
          refreshing={loading}
          loading={loading}
          emptyText="まだIDが流れていません。"
          items={filteredRaids.map((raid): AssistCardItem => {
            const supporterMode = clickMode === "supporter";
            const canOpenSupporter = supporterMode && buildSupporterUrl(raid) != null;
            return {
              key: raid.id,
              imageUrl: getImageUrl(raid),
              name: getDisplayName(raid),
              raidId: raid.raid_id,
              hpPercent: raid.hp_percent,
              hpValueText: raid.hp_value != null ? formatNumberWithComma(raid.hp_value) : null,
              memberCurrent: raid.member_current,
              memberMax: raid.member_max,
              createdAt: raid.created_at,
              userName: senderNames[raid.sender_user_id ?? ""] ?? raid.user_name ?? "匿名",
              isCopied: copiedIds.has(raid.id) || copiedIds.has(relayRowId(raid)),
              isAutoCopied: raid.id === lastAutoCopiedRaidId,
              modeBadge: supporterMode
                ? canOpenSupporter
                  ? { text: "サポーター選択へ", disabled: false }
                  : { text: "IDコピーのみ", disabled: true }
                : null,
              title: !supporterMode
                ? "クリックでIDをコピー"
                : canOpenSupporter
                ? "クリックでサポーター選択画面へ"
                : "サポーターURLを作れないためIDコピーになります",
              onClick: () => (supporterMode ? openSupporter(raid) : copyId(raid.raid_id, raid.id)),
            };
          })}
        />
      </div>
    </div>
  );
}