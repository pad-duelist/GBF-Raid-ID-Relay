"use client";

// app/admin/page.tsx
// アカウント管理 (owner のグループを持つ人だけ)。
// 一覧は1つ (承認待ちが先頭)。「編集」で行を開き、グループをチェックして
//   許可 = チェックしたグループに所属させる (外したグループからは外す)
//   停止 = 全グループで banned (入れない・投稿できない)
//   削除 = ユーザーデータごと消す (auth ユーザー / プロフィール / トークン / 所属)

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

const BLOCKED = ["banned", "removed", "disabled", "inactive"];
const fmt = (t: string | null) => (t ? new Date(t).toLocaleString("ja-JP") : "-");

const btn =
  "rounded border px-3 py-1 text-xs whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed";
const btnPrimary = `${btn} border-teal-400 bg-teal-400 font-bold text-slate-900 hover:bg-teal-300`;
const btnNormal = `${btn} border-slate-600 bg-slate-800 text-slate-100 hover:bg-slate-700`;
const btnDanger = `${btn} border-rose-800 bg-transparent text-rose-300 hover:bg-rose-950`;
const tagBase = "rounded px-2 py-0.5 text-[11px]";
const TAG = {
  owner: `${tagBase} bg-yellow-500/15 text-yellow-200`,
  member: `${tagBase} bg-teal-500/15 text-teal-300`,
  pending: `${tagBase} bg-amber-500/15 text-amber-300`,
  blocked: `${tagBase} bg-rose-500/15 text-rose-300`,
};

type Kind = "pending" | "member" | "blocked" | "owner";
function kindOf(a: Account): Kind {
  const st = Object.values(a.memberships);
  if (st.includes("owner")) return "owner";
  if (st.includes("member")) return "member";
  if (st.length > 0 && st.every((s) => BLOCKED.includes(s))) return "blocked";
  return "pending";
}

export default function AdminPage() {
  const supabase = useMemo(() => getSupabaseBrowserClient(), []);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [groups, setGroups] = useState<Group[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [preApprovals, setPreApprovals] = useState<PreApproval[] | null>([]);
  const [filter, setFilter] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [preId, setPreId] = useState("");
  const [preGroup, setPreGroup] = useState("");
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
      setPreGroup((cur) => cur || d.groups?.[0]?.id || "");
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

  const startEdit = (a: Account) => {
    if (editing === a.userId) {
      setEditing(null);
      return;
    }
    setEditing(a.userId);
    setChecked(
      new Set(Object.entries(a.memberships).filter(([, s]) => s === "member").map(([g]) => g))
    );
  };

  const toggle = (gid: string) =>
    setChecked((cur) => {
      const n = new Set(cur);
      if (n.has(gid)) n.delete(gid);
      else n.add(gid);
      return n;
    });

  // 承認待ちを先頭に、その中は新しい順 (API が新しい順で返す)
  const ORDER: Record<Kind, number> = { pending: 0, member: 1, blocked: 2, owner: 3 };
  const sorted = useMemo(
    () => [...accounts].sort((x, y) => ORDER[kindOf(x)] - ORDER[kindOf(y)]),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [accounts]
  );
  const nWait = accounts.filter((a) => !a.self && kindOf(a) === "pending").length;

  const q = filter.trim().toLowerCase();
  const shown = q
    ? sorted.filter((a) =>
        [a.name, a.username, a.discordId, a.userId].some((v) => v && v.toLowerCase().includes(q))
      )
    : sorted;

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

  const statusTags = (a: Account) => {
    const entries = Object.entries(a.memberships);
    if (entries.length === 0) return <span className={TAG.pending}>承認待ち</span>;
    return (
      <div className="flex flex-wrap gap-1">
        {entries.map(([gid, st]) => (
          <span
            key={gid}
            className={st === "owner" ? TAG.owner : BLOCKED.includes(st) ? TAG.blocked : TAG.member}
          >
            {groupName(gid)}
            {st === "owner" ? " (管理者)" : BLOCKED.includes(st) ? " (停止)" : ""}
          </span>
        ))}
      </div>
    );
  };

  const editPanel = (a: Account) => {
    const label = a.name ?? a.discordId ?? a.userId;
    return (
      <div className="rounded border border-slate-600 bg-slate-900/70 p-3">
        <div className="mb-2 text-xs text-slate-400">グループ割り当て</div>
        <div className="mb-3 flex flex-wrap gap-x-4 gap-y-2">
          {groups.map((g) => {
            const st = a.memberships[g.id];
            const isOwner = st === "owner";
            return (
              <label key={g.id} className="flex cursor-pointer items-center gap-1.5">
                <input
                  type="checkbox"
                  className="h-4 w-4 accent-teal-400"
                  checked={isOwner || checked.has(g.id)}
                  disabled={isOwner || busy}
                  onChange={() => toggle(g.id)}
                />
                <span>{g.name}</span>
                {isOwner && <span className="text-[11px] text-yellow-200">(管理者)</span>}
                {st && BLOCKED.includes(st) && <span className="text-[11px] text-rose-300">(停止中)</span>}
              </label>
            );
          })}
        </div>
        <div className="flex flex-wrap gap-1.5">
          <button
            className={btnPrimary}
            disabled={busy}
            onClick={async () => {
              const ids = Array.from(checked);
              const msg =
                ids.length === 0
                  ? `${label} をどのグループにも所属させません (承認待ちに戻ります)。よろしいですか？`
                  : undefined;
              const r = await act({ action: "assign", userId: a.userId, groupIds: ids }, msg);
              if (r) setEditing(null);
            }}
          >
            許可
          </button>
          <button
            className={btnNormal}
            disabled={busy}
            onClick={async () => {
              const r = await act(
                { action: "block", userId: a.userId },
                `${label} を停止します (全グループで閲覧・投稿できなくなります)。よろしいですか？`
              );
              if (r) setEditing(null);
            }}
          >
            停止
          </button>
          <button
            className={btnDanger}
            disabled={busy}
            onClick={async () => {
              const r = await act(
                { action: "remove", userId: a.userId },
                `${label} をユーザーデータごと削除します。\nログイン情報・プロフィール・拡張機能トークン・全グループの所属が消え、元に戻せません。\n(救援投稿とランキングの記録は残ります。同じ Discord で再ログインすると承認待ちに並びます)\nよろしいですか？`
              );
              if (r) setEditing(null);
            }}
          >
            削除
          </button>
          <button className={btnNormal} disabled={busy} onClick={() => setEditing(null)}>
            キャンセル
          </button>
        </div>
        <div className="mt-2 text-[11px] text-slate-400">
          許可: チェックしたグループに所属させ、外したグループからは外す / 停止: 全グループで停止 /
          削除: ユーザーデータごと消す
        </div>
      </div>
    );
  };

  const submitPre = async () => {
    const id = preId.trim();
    if (!/^\d{5,25}$/.test(id)) {
      setPreMsg("Discord ID は数字だけです");
      return;
    }
    setPreMsg("登録中…");
    const r = await act({ action: "preapprove", discordId: id, groupId: preGroup });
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
  const th = "border-b border-slate-700 px-1.5 py-2 font-normal";
  const td = "border-b border-slate-800 px-1.5 py-2";

  return (
    <div className="min-h-screen bg-slate-900 px-4 pb-16 pt-6 text-sm text-slate-100">
      <div className="mx-auto max-w-4xl">
        <h1 className="mb-1 text-lg font-bold">アカウント管理</h1>
        <div className="mb-4 text-xs text-slate-400">
          GBF Raid ID Relay —{" "}
          <a href="/extension-token" className="text-sky-400 hover:underline">
            マイページへ戻る
          </a>{" "}
          /{" "}
          <a href="/admin/masters" className="text-sky-400 hover:underline">
            マスタ設定 (ボス画像・ブロックリストなど)
          </a>
        </div>

        {error && <div className={`${sec} text-rose-300`}>{error}</div>}
        {loading && !error && <div className={sec}>読み込み中…</div>}

        {!loading && !error && (
          <>
            <div className={sec}>
              <div className="mb-2 flex flex-wrap items-center gap-2">
                <h2 className="font-semibold">ユーザー</h2>
                <span className="text-xs text-slate-400">({accounts.length}件)</span>
                {nWait > 0 && <span className={TAG.pending}>承認待ち {nWait}件</span>}
                <input
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                  placeholder="名前 / Discord ID で絞り込み"
                  className="ml-auto min-w-[180px] rounded border border-slate-600 bg-slate-900 px-2 py-1 text-xs"
                />
              </div>
              {shown.length === 0 ? (
                <div className="text-slate-400">該当するユーザーはいません。</div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full border-collapse text-sm">
                    <thead>
                      <tr className="text-left text-xs text-slate-400">
                        <th className={th}>アカウント</th>
                        <th className={th}>状態</th>
                        <th className={th}>初回ログイン</th>
                        <th className={th}></th>
                      </tr>
                    </thead>
                    <tbody>
                      {shown.map((a) => (
                        <React.Fragment key={a.userId}>
                          <tr className={editing === a.userId ? "bg-slate-700/30" : ""}>
                            <td className={td}>{who(a)}</td>
                            <td className={td}>{statusTags(a)}</td>
                            <td className={`${td} font-mono text-[11px] text-slate-400`}>{fmt(a.createdAt)}</td>
                            <td className={`${td} text-right`}>
                              {a.self ? (
                                <span className="text-xs text-slate-400">自分</span>
                              ) : (
                                <button
                                  className={editing === a.userId ? btnPrimary : btnNormal}
                                  disabled={busy}
                                  onClick={() => startEdit(a)}
                                >
                                  編集
                                </button>
                              )}
                            </td>
                          </tr>
                          {editing === a.userId && (
                            <tr>
                              <td colSpan={4} className={td}>
                                {editPanel(a)}
                              </td>
                            </tr>
                          )}
                        </React.Fragment>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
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
                <select
                  value={preGroup}
                  onChange={(e) => setPreGroup(e.target.value)}
                  className="rounded border border-slate-600 bg-slate-900 px-2 py-1.5"
                >
                  {groups.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.name}
                    </option>
                  ))}
                </select>
                <button className={btnPrimary} disabled={busy || !preGroup} onClick={submitPre}>
                  許可する
                </button>
                <span className="font-mono text-[11px] text-slate-400">{preMsg}</span>
              </div>
              <div className="mt-2 text-[11px] leading-relaxed text-slate-400">
                相手がまだ一度もログインしていなくても登録できます (相手が初めてログインしてマイページを開いた時に
                選んだグループへ所属します)。相手の Discord ID は、相手側で 設定 → 詳細設定 → 開発者モードをON →
                自分のアイコンを右クリック → 「ユーザーIDをコピー」で分かります。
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
              <h2 className="mb-1 font-semibold">状態の意味</h2>
              <div className="text-[11px] leading-loose text-slate-400">
                <b className="text-slate-200">許可</b>: チェックしたグループの救援一覧を見られ、拡張機能から投稿できる。
                <br />
                <b className="text-slate-200">承認待ち</b>: ログインはしたが、どのグループにも所属していない。
                <br />
                <b className="text-slate-200">停止</b>: どのグループにも入れず、投稿もできない (記録は残る)。
                <br />
                <b className="text-slate-200">削除</b>: ユーザーデータごと消す (ログイン情報・プロフィール・拡張機能トークン・所属)。元に戻せない。救援投稿とランキングの記録は残る。再ログインすると承認待ちに並ぶので、入れたくない人は停止にする。
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
