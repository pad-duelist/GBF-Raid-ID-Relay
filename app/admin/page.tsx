"use client";

// app/admin/page.tsx
// アカウント管理 (owner のグループを持つ人だけ)。
// 承認待ち = ログインしたが自分のどのグループにも所属していない人。
// 許可 = member として所属させる / 停止 = banned (入れない・投稿できない) / 削除 = 所属を外す。

import React, { useCallback, useEffect, useMemo, useState } from "react";
import { getSupabaseBrowserClient } from "@/lib/supabase/browser";

type Group = { id: string; name: string };
type Account = {
  userId: string;
  discordId: string | null;
  name: string | null;
  username: string | null;
  avatar: string | null;
  createdAt: string | null;
  lastSignInAt: string | null;
  memberships: Record<string, string>;
  self: boolean;
};
type PreApproval = { discord_id: string; group_id: string; created_at: string };

const LABEL: Record<string, string> = {
  owner: "管理者",
  member: "許可済み",
  banned: "停止",
  removed: "停止",
  disabled: "停止",
  inactive: "停止",
};
const TAG: Record<string, string> = {
  owner: "bg-yellow-500/15 text-yellow-200",
  member: "bg-teal-500/15 text-teal-300",
  pending: "bg-amber-500/15 text-amber-300",
  blocked: "bg-rose-500/15 text-rose-300",
};
const tagClass = (s: string) =>
  TAG[s] ?? (["banned", "removed", "disabled", "inactive"].includes(s) ? TAG.blocked : TAG.member);

const fmt = (t: string | null) => (t ? new Date(t).toLocaleString("ja-JP") : "-");

const btn =
  "rounded border px-3 py-1 text-xs whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed";
const btnPrimary = `${btn} border-teal-400 bg-teal-400 font-bold text-slate-900 hover:bg-teal-300`;
const btnNormal = `${btn} border-slate-600 bg-slate-800 text-slate-100 hover:bg-slate-700`;
const btnDanger = `${btn} border-rose-800 bg-transparent text-rose-300 hover:bg-rose-950`;

export default function AdminPage() {
  const supabase = useMemo(() => getSupabaseBrowserClient(), []);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [groups, setGroups] = useState<Group[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [preApprovals, setPreApprovals] = useState<PreApproval[] | null>([]);
  const [groupId, setGroupId] = useState<string>("");
  const [filter, setFilter] = useState("");
  const [preId, setPreId] = useState("");
  const [preMsg, setPreMsg] = useState("");

  const call = useCallback(
    async (method: "GET" | "POST", body?: unknown) => {
      if (!supabase) throw new Error("Supabase の初期化に失敗しました。");
      const { data } = await supabase.auth.getSession();
      const token = data.session?.access_token;
      if (!token) throw new Error("ログインが必要です。");
      const res = await fetch("/api/admin/accounts", {
        method,
        cache: "no-store",
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json?.ok) {
        const code = json?.error ?? res.status;
        if (code === "forbidden") throw new Error("管理者 (グループの owner) のアカウントでログインしてください。");
        if (code === "login_required") throw new Error("ログインが必要です。");
        throw new Error(`失敗しました (${code})`);
      }
      return json;
    },
    [supabase]
  );

  const load = useCallback(async () => {
    try {
      const d = await call("GET");
      setGroups(d.groups ?? []);
      setAccounts(d.accounts ?? []);
      setPreApprovals(d.preApprovals ?? null);
      setGroupId((cur) => cur || d.groups?.[0]?.id || "");
      setError(null);
    } catch (e: any) {
      setError(e?.message ?? String(e));
    } finally {
      setLoading(false);
    }
  }, [call]);

  useEffect(() => {
    void load();
  }, [load]);

  const act = async (body: Record<string, unknown>, confirmText?: string) => {
    if (confirmText && !window.confirm(confirmText)) return;
    setBusy(true);
    try {
      const r = await call("POST", body);
      await load();
      return r;
    } catch (e: any) {
      window.alert(e?.message ?? String(e));
    } finally {
      setBusy(false);
    }
  };

  const groupName = (id: string) => groups.find((g) => g.id === id)?.name ?? id;

  // 承認待ち = 自分のどのグループにも所属行が無い人
  const waiting = accounts.filter((a) => !a.self && Object.keys(a.memberships).length === 0);

  const q = filter.trim().toLowerCase();
  const shown = q
    ? accounts.filter((a) =>
        [a.name, a.username, a.discordId, a.userId].some((v) => v && v.toLowerCase().includes(q))
      )
    : accounts;

  const who = (a: Account) => (
    <div className="flex items-center gap-2">
      {a.avatar ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={a.avatar} alt="" className="h-7 w-7 rounded-full bg-slate-700" />
      ) : (
        <div className="h-7 w-7 rounded-full bg-slate-700" />
      )}
      <div className="min-w-0">
        <div className="truncate">
          {a.name ?? "(名前なし)"}
          {a.username && a.username !== a.name && (
            <span className="ml-1 text-xs text-slate-400">{a.username}</span>
          )}
        </div>
        <div className="font-mono text-[11px] text-slate-400">{a.discordId ?? a.userId}</div>
      </div>
    </div>
  );

  // 選択中グループでの操作ボタン
  const actions = (a: Account) => {
    if (!groupId || a.self) return null;
    const st = a.memberships[groupId];
    if (st === "owner") return <span className="text-xs text-slate-400">管理者</span>;
    const name = a.name ?? a.discordId ?? a.userId;
    return (
      <div className="flex flex-wrap gap-1">
        {st !== "member" && (
          <button
            className={btnPrimary}
            disabled={busy}
            onClick={() => act({ action: "set", userId: a.userId, groupId, status: "member" })}
          >
            許可
          </button>
        )}
        {st !== "banned" && (
          <button
            className={btnNormal}
            disabled={busy}
            onClick={() => act({ action: "set", userId: a.userId, groupId, status: "banned" })}
          >
            停止
          </button>
        )}
        {st && (
          <button
            className={btnDanger}
            disabled={busy}
            onClick={() =>
              act(
                { action: "delete", userId: a.userId, groupId },
                `${name} を「${groupName(groupId)}」から外します。\n(ログインアカウント自体は残り、承認待ちに戻ります) よろしいですか？`
              )
            }
          >
            削除
          </button>
        )}
      </div>
    );
  };

  const statusTags = (a: Account) => {
    const entries = Object.entries(a.memberships);
    if (entries.length === 0) return <span className={`rounded px-2 py-0.5 text-[11px] ${TAG.pending}`}>承認待ち</span>;
    return (
      <div className="flex flex-wrap gap-1">
        {entries.map(([gid, st]) => (
          <span key={gid} className={`rounded px-2 py-0.5 text-[11px] ${tagClass(st)}`}>
            {groups.length > 1 ? `${groupName(gid)}: ` : ""}
            {LABEL[st] ?? st}
          </span>
        ))}
      </div>
    );
  };

  const table = (list: Account[]) => (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-sm">
        <thead>
          <tr className="text-left text-xs text-slate-400">
            <th className="border-b border-slate-700 px-1.5 py-2 font-normal">アカウント</th>
            <th className="border-b border-slate-700 px-1.5 py-2 font-normal">状態</th>
            <th className="border-b border-slate-700 px-1.5 py-2 font-normal">初回ログイン</th>
            <th className="border-b border-slate-700 px-1.5 py-2 font-normal"></th>
          </tr>
        </thead>
        <tbody>
          {list.map((a) => (
            <tr key={a.userId} className="align-middle">
              <td className="border-b border-slate-800 px-1.5 py-2">{who(a)}</td>
              <td className="border-b border-slate-800 px-1.5 py-2">{statusTags(a)}</td>
              <td className="border-b border-slate-800 px-1.5 py-2 font-mono text-[11px] text-slate-400">
                {fmt(a.createdAt)}
              </td>
              <td className="border-b border-slate-800 px-1.5 py-2">{actions(a)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );

  const submitPre = async () => {
    const id = preId.trim();
    if (!/^\d{5,25}$/.test(id)) {
      setPreMsg("Discord ID は数字だけです");
      return;
    }
    setPreMsg("登録中…");
    const r = await act({ action: "preapprove", discordId: id, groupId });
    if (!r) {
      setPreMsg("登録できませんでした");
      return;
    }
    setPreId("");
    setPreMsg(
      r.applied === "pre_approved"
        ? "許可しました (相手が初めてログインした時に反映されます)"
        : r.applied === "already_owner"
          ? "このユーザーは既に管理者です"
          : "ログイン済みのユーザーだったので、その場で許可しました"
    );
  };

  const sec = "mb-4 rounded-lg border border-slate-700 bg-slate-800/60 p-4";

  return (
    <div className="min-h-screen bg-slate-900 px-4 pb-16 pt-6 text-sm text-slate-100">
      <div className="mx-auto max-w-4xl">
        <h1 className="mb-1 text-lg font-bold">アカウント管理</h1>
        <div className="mb-4 text-xs text-slate-400">
          GBF Raid ID Relay —{" "}
          <a href="/extension-token" className="text-sky-400 hover:underline">
            マイページへ戻る
          </a>
        </div>

        {error && <div className={`${sec} text-rose-300`}>{error}</div>}
        {loading && !error && <div className={sec}>読み込み中…</div>}

        {!loading && !error && (
          <>
            <div className={`${sec} flex flex-wrap items-center gap-2`}>
              <span className="text-xs text-slate-400">操作するグループ</span>
              <select
                value={groupId}
                onChange={(e) => setGroupId(e.target.value)}
                className="rounded border border-slate-600 bg-slate-900 px-2 py-1"
              >
                {groups.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name}
                  </option>
                ))}
              </select>
              <span className="text-xs text-slate-400">
                許可 / 停止 / 削除 はこのグループに対して行われます
              </span>
            </div>

            <div className={sec}>
              <h2 className="mb-2 font-semibold">
                承認待ち{" "}
                {waiting.length > 0 && <span className="text-xs text-slate-400">({waiting.length}件)</span>}
              </h2>
              {waiting.length ? table(waiting) : <div className="text-slate-400">承認待ちはありません。</div>}
            </div>

            <div className={sec}>
              <h2 className="mb-2 font-semibold">Discord ID を指定して先に許可する</h2>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  value={preId}
                  onChange={(e) => setPreId(e.target.value)}
                  inputMode="numeric"
                  placeholder="例: 123456789012345678"
                  className="min-w-[200px] flex-1 rounded border border-slate-600 bg-slate-900 px-2.5 py-1.5"
                />
                <button className={btnPrimary} disabled={busy || !groupId} onClick={submitPre}>
                  許可する
                </button>
                <span className="font-mono text-[11px] text-slate-400">{preMsg}</span>
              </div>
              <div className="mt-2 text-[11px] leading-relaxed text-slate-400">
                相手がまだ一度もログインしていなくても登録できます (相手が初めてログインして
                マイページを開いた時に「{groupName(groupId)}」へ所属します)。相手の Discord ID は、相手側で
                設定 → 詳細設定 → 開発者モードをON → 自分のアイコンを右クリック → 「ユーザーIDをコピー」で分かります。
              </div>
              {preApprovals === null && (
                <div className="mt-2 text-[11px] text-amber-300">
                  先行許可用のテーブルがまだありません。Supabase の SQL Editor で
                  supabase/add_discord_pre_approvals.sql を実行してください (ログイン済みの人への許可は今でも使えます)。
                </div>
              )}
              {preApprovals && preApprovals.length > 0 && (
                <ul className="mt-3 space-y-1">
                  {preApprovals.map((p) => (
                    <li key={`${p.discord_id}-${p.group_id}`} className="flex items-center gap-2 text-xs">
                      <span className="font-mono">{p.discord_id}</span>
                      <span className="text-slate-400">→ {groupName(p.group_id)} (未ログイン)</span>
                      <button
                        className={btnDanger}
                        disabled={busy}
                        onClick={() =>
                          act({ action: "unpreapprove", discordId: p.discord_id, groupId: p.group_id })
                        }
                      >
                        取り消し
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className={sec}>
              <div className="mb-2 flex flex-wrap items-center gap-2">
                <h2 className="font-semibold">すべてのアカウント</h2>
                <span className="text-xs text-slate-400">({accounts.length}件)</span>
                <input
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                  placeholder="名前 / Discord ID で絞り込み"
                  className="ml-auto min-w-[180px] rounded border border-slate-600 bg-slate-900 px-2 py-1 text-xs"
                />
              </div>
              {shown.length ? table(shown) : <div className="text-slate-400">該当するアカウントはありません。</div>}
            </div>

            <div className={sec}>
              <h2 className="mb-1 font-semibold">状態の意味</h2>
              <div className="text-[11px] leading-loose text-slate-400">
                <b className="text-slate-200">許可済み</b>: そのグループの救援一覧を見られ、拡張機能から投稿できる。
                <br />
                <b className="text-slate-200">承認待ち</b>: ログインはしたが、どのグループにも所属していない。
                <br />
                <b className="text-slate-200">停止</b>: そのグループに入れず、投稿もできない (所属の記録は残る)。
                <br />
                <b className="text-slate-200">削除</b>: そのグループの所属を外す (ログインアカウント自体は残り、承認待ちに戻る)。
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
