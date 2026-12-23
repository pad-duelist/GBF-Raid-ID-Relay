"use client";

// app/admin/masters/page.tsx
// マスタ設定 (owner のグループを持つ人だけ)。スプレッドシートの5つのタブをここで編集する。
// タブごとに編集 → 「保存」で丸ごと保存。未保存のタブはスプレッドシートの内容を表示する。

import React, { useCallback, useEffect, useMemo, useState } from "react";
import { getSupabaseBrowserClient } from "@/lib/supabase/browser";
import {
  MASTER_KEYS,
  cleanText,
  sanitizeRows,
  type MasterKey,
  type MasterSource,
} from "@/lib/mastersShared";

type Row = { _id: number } & Record<string, any>;
type Master = {
  rows: Row[];
  version: number;
  updatedAt: string | null;
  source: MasterSource;
  sheetError?: boolean;
};
type Account = { userId: string; name: string | null; username: string | null };
type Column = { field: string; label: string; placeholder?: string; width?: string };

const TABS: Record<MasterKey, { label: string; help: string; columns: Column[] }> = {
  battles: {
    label: "ボス画像・シリーズ",
    help: "救援一覧に出す画像と、シリーズ絞り込みの分類。画像欄に数字のIDだけを入れると、URL (…_high.png) に変換します。",
    columns: [
      { field: "boss_name", label: "ボス名", placeholder: "Lv200 …", width: "min-w-[220px]" },
      { field: "image", label: "画像URL または ID", placeholder: "https://… / 2040446000", width: "min-w-[240px]" },
      { field: "series", label: "シリーズ", width: "min-w-[120px]" },
    ],
  },
  damage: {
    label: "アルバハ設定",
    help: "Lv200 アルティメットバハムートで、残りHPがこの値以下の救援は流しません。登録が無い人は 70,000,000 です。",
    columns: [
      { field: "name", label: "名前 (メモ)", width: "min-w-[140px]" },
      { field: "user_id", label: "ユーザーID", width: "min-w-[290px]" },
      { field: "damage", label: "ダメージ", placeholder: "90,000,000", width: "min-w-[120px]" },
    ],
  },
  blocklist: {
    label: "ブロックリスト",
    help: "ここに登録したボスの救援は流しません。「ボス名の統合」で変換した後の名前と照合します。",
    columns: [{ field: "boss_name", label: "ボス名", placeholder: "Lv30 …", width: "min-w-[260px]" }],
  },
  name_map: {
    label: "ボス名の統合",
    help: "変換前の名前を含むボスを、変換後の名前にまとめます。",
    columns: [
      { field: "before", label: "変換前", width: "min-w-[220px]" },
      { field: "after", label: "変換後", width: "min-w-[220px]" },
    ],
  },
  series_max: {
    label: "表示人数設定",
    help: "シリーズごとに、参戦者が何人までの救援を流すか。空欄は標準の判定 (18人・30人マルチは10人以上、6人マルチは満員で非表示)。シリーズ名は「ボス画像・シリーズ」と完全に一致させてください。",
    columns: [
      { field: "series", label: "シリーズ", width: "min-w-[160px]" },
      { field: "max", label: "最大人数", placeholder: "空欄 = 標準", width: "min-w-[100px]" },
    ],
  },
};
const TAB_ORDER: MasterKey[] = ["battles", "damage", "blocklist", "name_map", "series_max"];

const ERRORS: Record<string, string> = {
  forbidden: "管理者 (グループの owner) のアカウントでログインしてください。",
  login_required: "ログインが必要です。",
  conflict: "他の人が先に保存しています。ページを再読み込みしてから、もう一度編集してください。",
  table_missing:
    "保存用のテーブルがまだありません。Supabase の SQL Editor で supabase/add_admin_masters.sql を実行してください。",
  sheet_fetch_failed: "スプレッドシートを読み込めませんでした。",
};

const btn =
  "rounded border px-3 py-1 text-xs whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed";
const btnPrimary = `${btn} border-teal-400 bg-teal-400 font-bold text-slate-900 hover:bg-teal-300`;
const btnNormal = `${btn} border-slate-600 bg-slate-800 text-slate-100 hover:bg-slate-700`;
const btnDanger = `${btn} border-rose-800 bg-transparent text-rose-300 hover:bg-rose-950`;
const sec = "mb-4 rounded-lg border border-slate-700 bg-slate-800/60 p-4";
const inputCls = "w-full rounded border border-slate-600 bg-slate-900 px-2 py-1 text-sm";

let nextId = 1;
const withIds = (rows: any[], key: MasterKey): Row[] =>
  rows.map((r) => ({
    ...r,
    _id: nextId++,
    ...(key === "damage" ? { damage: Number(r.damage).toLocaleString("en-US") } : {}),
  }));

const imageUrlOf = (v: string) => {
  const s = cleanText(v);
  return /^\d+$/.test(s)
    ? `https://prd-game-a-granbluefantasy.akamaized.net/assets/img/sp/assets/summon/qm/${s}_high.png`
    : s;
};

export default function MastersPage() {
  const supabase = useMemo(() => getSupabaseBrowserClient(), []);
  const [masters, setMasters] = useState<Record<MasterKey, Master> | null>(null);
  const [tableMissing, setTableMissing] = useState(false);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [fatal, setFatal] = useState<string | null>(null);
  const [tab, setTab] = useState<MasterKey>("battles");
  const [dirty, setDirty] = useState<Partial<Record<MasterKey, boolean>>>({});
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; lines: string[] } | null>(null);

  const call = useCallback(
    async (url: string, body?: unknown) => {
      if (!supabase) throw new Error("Supabase の初期化に失敗しました。");
      const { data } = await supabase.auth.getSession();
      const token = data.session?.access_token;
      if (!token) throw new Error(ERRORS.login_required);
      const res = await fetch(url, {
        method: body ? "POST" : "GET",
        cache: "no-store",
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json?.ok) {
        const code = String(json?.error ?? res.status);
        if (Array.isArray(json?.details)) throw new Error(json.details.join("\n"));
        throw new Error(ERRORS[code] ?? `失敗しました (${code})`);
      }
      return json;
    },
    [supabase]
  );

  useEffect(() => {
    let cancelled = false;
    call("/api/admin/masters")
      .then((d) => {
        if (cancelled) return;
        const next = {} as Record<MasterKey, Master>;
        for (const k of MASTER_KEYS) next[k] = { ...d.masters[k], rows: withIds(d.masters[k].rows, k) };
        setTableMissing(!!d.tableMissing);
        setMasters(next);
      })
      .catch((e) => !cancelled && setFatal(e?.message ?? String(e)));
    // アルバハ設定でユーザーを選ぶための一覧 (取れなくても編集はできる)
    call("/api/admin/accounts")
      .then((d) => !cancelled && setAccounts(d.accounts ?? []))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [call]);

  const anyDirty = Object.values(dirty).some(Boolean);
  useEffect(() => {
    if (!anyDirty) return;
    const h = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", h);
    return () => window.removeEventListener("beforeunload", h);
  }, [anyDirty]);

  const setRows = (key: MasterKey, fn: (rows: Row[]) => Row[]) => {
    setMasters((cur) => cur && { ...cur, [key]: { ...cur[key], rows: fn(cur[key].rows) } });
    setDirty((d) => ({ ...d, [key]: true }));
    setMessage(null);
  };

  const edit = (id: number, patch: Record<string, any>) =>
    setRows(tab, (rows) => rows.map((r) => (r._id === id ? { ...r, ...patch } : r)));

  const add = (init: Record<string, any> = {}) => {
    setFilter("");
    const blank = Object.fromEntries(TABS[tab].columns.map((c) => [c.field, ""]));
    setRows(tab, (rows) => [{ ...blank, ...init, _id: nextId++ }, ...rows]);
  };

  const save = async () => {
    if (!masters) return;
    const key = tab;
    const input =
      key === "battles"
        ? masters[key].rows.map((r) => ({ ...r, image: imageUrlOf(r.image) }))
        : masters[key].rows;
    const { rows, errors } = sanitizeRows(key, input);
    if (errors.length) {
      setMessage({ ok: false, lines: errors });
      return;
    }
    if (rows.length === 0 && !window.confirm(`「${TABS[key].label}」を0件で保存します。よろしいですか？`)) return;
    setBusy(true);
    try {
      const d = await call("/api/admin/masters", { key, rows, version: masters[key].version });
      setMasters(
        (cur) =>
          cur && {
            ...cur,
            [key]: { rows: withIds(d.rows, key), version: d.version, updatedAt: d.updatedAt, source: "db" },
          }
      );
      setDirty((x) => ({ ...x, [key]: false }));
      setMessage({ ok: true, lines: ["保存しました。サイトへの反映には1分ほどかかります。"] });
    } catch (e: any) {
      setMessage({ ok: false, lines: String(e?.message ?? e).split("\n") });
    } finally {
      setBusy(false);
    }
  };

  const importSheet = async () => {
    const key = tab;
    if (!window.confirm(`「${TABS[key].label}」の編集内容を、スプレッドシートの内容で置き換えます。\n(「保存」を押すまでサイトには反映されません)`)) return;
    setBusy(true);
    try {
      const d = await call(`/api/admin/masters?sheet=${key}`);
      setRows(key, () => withIds(d.rows, key));
      setMessage({ ok: true, lines: [`スプレッドシートから ${d.rows.length} 件読み込みました。内容を確認して保存してください。`] });
    } catch (e: any) {
      setMessage({ ok: false, lines: [e?.message ?? String(e)] });
    } finally {
      setBusy(false);
    }
  };

  const cur = masters?.[tab];
  const def = TABS[tab];
  const q = filter.trim().toLowerCase();
  const shown = (cur?.rows ?? []).filter(
    (r) => !q || def.columns.some((c) => String(r[c.field] ?? "").toLowerCase().includes(q))
  );

  // シリーズ名の候補と、そのシリーズのボス数 (表示人数設定が実際に効くかの確認用)
  const seriesCount = useMemo(() => {
    const m = new Map<string, number>();
    for (const r of masters?.battles.rows ?? []) {
      const s = cleanText(r.series);
      if (s) m.set(s, (m.get(s) ?? 0) + 1);
    }
    return m;
  }, [masters]);

  const listFor = (field: string) =>
    field === "series" ? "series-list" : field === "user_id" ? "account-list" : undefined;

  const statusText = (m: Master) => {
    if (m.source === "db")
      return `この画面の保存内容を使用中 (最終保存: ${m.updatedAt ? new Date(m.updatedAt).toLocaleString("ja-JP") : "-"})`;
    if (m.source === "sheet")
      return "まだ保存されていません。サイトは今もスプレッドシートを読んでいます。保存すると、この画面の内容に切り替わります。";
    return "まだ保存されていません。サイト側に読み込み先 (環境変数) の設定が無いため、この設定は現在使われていません。保存すると有効になります。";
  };

  return (
    <div className="min-h-screen bg-slate-900 px-4 pb-16 pt-6 text-sm text-slate-100">
      <div className="mx-auto max-w-5xl">
        <h1 className="mb-1 text-lg font-bold">マスタ設定</h1>
        <div className="mb-4 text-xs text-slate-400">
          GBF Raid ID Relay —{" "}
          <a href="/admin" className="text-sky-400 hover:underline">
            アカウント管理
          </a>{" "}
          /{" "}
          <a href="/extension-token" className="text-sky-400 hover:underline">
            マイページへ戻る
          </a>
        </div>

        {fatal && <div className={`${sec} text-rose-300`}>{fatal}</div>}
        {!masters && !fatal && <div className={sec}>読み込み中…</div>}

        {masters && cur && (
          <>
            {tableMissing && <div className={`${sec} text-amber-300`}>{ERRORS.table_missing}</div>}

            <div className="mb-3 flex flex-wrap gap-1.5" role="tablist">
              {TAB_ORDER.map((k) => (
                <button
                  key={k}
                  role="tab"
                  aria-selected={k === tab}
                  className={k === tab ? btnPrimary : btnNormal}
                  disabled={busy}
                  onClick={() => {
                    setTab(k);
                    setFilter("");
                    setMessage(null);
                  }}
                >
                  {TABS[k].label} ({masters[k].rows.length}){dirty[k] ? " ●未保存" : ""}
                </button>
              ))}
            </div>

            <div className={sec}>
              <div className="mb-1 text-xs leading-relaxed text-slate-300">{def.help}</div>
              <div className={`mb-3 text-xs ${cur.source === "db" ? "text-slate-400" : "text-amber-300"}`}>
                {statusText(cur)}
              </div>
              {cur.sheetError && (
                <div className="mb-3 text-xs text-rose-300">
                  {ERRORS.sheet_fetch_failed} このまま保存すると、表示されている内容だけになります。
                </div>
              )}

              <div className="sticky top-0 z-10 -mx-4 mb-2 flex flex-wrap items-center gap-2 border-b border-slate-700 bg-slate-800 px-4 py-2">
                <button className={btnPrimary} disabled={busy || tableMissing || (!dirty[tab] && cur.source === "db")} onClick={save}>
                  保存
                </button>
                <button className={btnNormal} disabled={busy} onClick={() => add()}>
                  ＋ 行を追加
                </button>
                {tab === "damage" && accounts.length > 0 && (
                  <select
                    value=""
                    disabled={busy}
                    aria-label="アカウントから追加"
                    onChange={(e) => {
                      const a = accounts.find((x) => x.userId === e.target.value);
                      if (a) add({ user_id: a.userId, name: a.name ?? a.username ?? "" });
                    }}
                    className="max-w-[200px] rounded border border-slate-600 bg-slate-900 px-2 py-1 text-xs"
                  >
                    <option value="">アカウントから追加…</option>
                    {accounts
                      .filter((a) => !cur.rows.some((r) => cleanText(r.user_id) === a.userId))
                      .map((a) => (
                        <option key={a.userId} value={a.userId}>
                          {a.name ?? a.username ?? a.userId}
                        </option>
                      ))}
                  </select>
                )}
                <button className={btnNormal} disabled={busy} onClick={importSheet}>
                  スプレッドシートから読み込む
                </button>
                <input
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                  placeholder="絞り込み"
                  aria-label="絞り込み"
                  className="ml-auto min-w-[140px] rounded border border-slate-600 bg-slate-900 px-2 py-1 text-xs"
                />
                {message && (
                  <ul className={`w-full text-xs ${message.ok ? "text-teal-300" : "text-rose-300"}`} role="status">
                    {message.lines.slice(0, 8).map((l, i) => (
                      <li key={i}>{l}</li>
                    ))}
                    {message.lines.length > 8 && <li>ほか {message.lines.length - 8} 件</li>}
                  </ul>
                )}
              </div>

              {shown.length === 0 ? (
                <div className="py-2 text-slate-400">該当する行はありません。</div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full border-collapse">
                    <thead>
                      <tr className="text-left text-xs text-slate-400">
                        {tab === "battles" && <th className="px-1 py-2 font-normal">画像</th>}
                        {def.columns.map((c) => (
                          <th key={c.field} className="px-1 py-2 font-normal">
                            {c.label}
                          </th>
                        ))}
                        {tab === "series_max" && <th className="px-1 py-2 font-normal">対象ボス</th>}
                        <th />
                      </tr>
                    </thead>
                    <tbody>
                      {shown.map((r) => {
                        const n = seriesCount.get(cleanText(r.series)) ?? 0;
                        return (
                          <tr key={r._id} className="border-t border-slate-800">
                            {tab === "battles" && (
                              <td className="px-1 py-1">
                                {/^https:\/\//.test(imageUrlOf(r.image)) ? (
                                  // eslint-disable-next-line @next/next/no-img-element
                                  <img
                                    key={r.image}
                                    src={imageUrlOf(r.image)}
                                    alt="画像なし"
                                    loading="lazy"
                                    className="h-9 w-14 min-w-[56px] rounded bg-slate-700 object-cover text-[10px] text-rose-300"
                                  />
                                ) : (
                                  <div className="h-9 w-14 rounded bg-slate-700" />
                                )}
                              </td>
                            )}
                            {def.columns.map((c) => (
                              <td key={c.field} className={`px-1 py-1 ${c.width ?? ""}`}>
                                <input
                                  value={r[c.field] ?? ""}
                                  placeholder={c.placeholder}
                                  aria-label={c.label}
                                  list={listFor(c.field)}
                                  disabled={busy}
                                  inputMode={c.field === "damage" || c.field === "max" ? "numeric" : undefined}
                                  onChange={(e) => edit(r._id, { [c.field]: e.target.value })}
                                  onBlur={() => {
                                    if (c.field === "image" && imageUrlOf(r.image) !== r.image)
                                      edit(r._id, { image: imageUrlOf(r.image) });
                                  }}
                                  className={inputCls}
                                />
                              </td>
                            ))}
                            {tab === "series_max" && (
                              <td
                                className={`whitespace-nowrap px-1 py-1 text-xs ${n === 0 ? "text-amber-300" : "text-slate-400"}`}
                              >
                                {n === 0 ? "0件 (この設定は効きません)" : `${n}件`}
                              </td>
                            )}
                            <td className="px-1 py-1 text-right">
                              <button
                                className={btnDanger}
                                disabled={busy}
                                onClick={() => setRows(tab, (rows) => rows.filter((x) => x._id !== r._id))}
                              >
                                削除
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <datalist id="series-list">
              {Array.from(seriesCount.keys()).map((s) => (
                <option key={s} value={s} />
              ))}
            </datalist>
            <datalist id="account-list">
              {accounts.map((a) => (
                <option key={a.userId} value={a.userId}>
                  {a.name ?? a.username ?? ""}
                </option>
              ))}
            </datalist>
          </>
        )}
      </div>
    </div>
  );
}
