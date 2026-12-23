"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { getSupabaseBrowserClient } from "@/lib/supabaseClient";
import manifest from "@/extension/manifest.json";
import DownloadButton from "../extension/DownloadButton";
import InstallSteps, { EXTENSION_ZIP_PATH } from "../extension/InstallSteps";

// 導入方法を閉じたかどうか（localStorage）
const GUIDE_HIDDEN_KEY = "setupGuideHidden";

type GroupInfo = {
  id: string;
  name: string;
  status: string;
};

export default function ExtensionUserIdPage() {
  const router = useRouter();

  // singleton getter から取得（定数 supabaseBrowserClient は廃止）
  const supabase = useMemo(() => getSupabaseBrowserClient(), []);

  const [userId, setUserId] = useState<string | null>(null);
  const [userError, setUserError] = useState<string | null>(null);
  const [groups, setGroups] = useState<GroupInfo[]>([]);
  const [groupsLoading, setGroupsLoading] = useState<boolean>(false);
  const [groupsError, setGroupsError] = useState<string | null>(null);

  // サイト上で表示される名前
  const [displayName, setDisplayName] = useState<string>("");
  const [savedDisplayName, setSavedDisplayName] = useState<string | null>(null);
  const [nameMaxLength, setNameMaxLength] = useState<number>(32);
  const [nameLoading, setNameLoading] = useState<boolean>(false);
  const [nameSaving, setNameSaving] = useState<boolean>(false);
  const [nameMessage, setNameMessage] = useState<{ ok: boolean; text: string } | null>(null);

  // 導入方法の表示/非表示
  const [guideOpen, setGuideOpen] = useState<boolean>(true);
  useEffect(() => {
    try {
      if (localStorage.getItem(GUIDE_HIDDEN_KEY) === "1") setGuideOpen(false);
    } catch {}
  }, []);
  const toggleGuide = () => {
    setGuideOpen((prev) => {
      const next = !prev;
      try {
        if (next) localStorage.removeItem(GUIDE_HIDDEN_KEY);
        else localStorage.setItem(GUIDE_HIDDEN_KEY, "1");
      } catch {}
      return next;
    });
  };

  // ★ owner判定（groups から判定できるので追加問い合わせ不要）
  const isOwner = useMemo(
    () => groups.some((g) => g.status === "owner"),
    [groups]
  );

  // ログインユーザー取得
  useEffect(() => {
    if (!supabase) {
      setUserError(
        "Supabase の環境変数が不足しているためログイン状態を確認できません。"
      );
      setUserId(null);
      return;
    }

    const fetchUser = async () => {
      const {
        data: { user },
        error,
      } = await supabase.auth.getUser();

      if (error || !user) {
        setUserError("ログインが必要です。");
        setUserId(null);
        return;
      }

      setUserError(null);
      setUserId(user.id);

      // ★ 自分のユーザーIDを localStorage に保存（viewer で除外に使う）
      try {
        localStorage.setItem("extensionUserId", user.id);
      } catch (e) {
        console.error("failed to save extensionUserId", e);
      }
    };

    void fetchUser();
  }, [supabase]);

  // 所属グループ取得
  useEffect(() => {
    const fetchGroups = async () => {
      if (!userId) return;
      setGroupsLoading(true);
      setGroupsError(null);
      try {
        const res = await fetch("/api/profile/groups", {
          headers: {
            "X-User-Id": userId,
          },
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          throw new Error(data.error || "グループ情報の取得に失敗しました。");
        }
        const data = (await res.json()) as { groups: GroupInfo[] };
        setGroups(data.groups || []);
      } catch (e: any) {
        setGroupsError(e.message ?? "グループ情報の取得に失敗しました。");
      } finally {
        setGroupsLoading(false);
      }
    };

    void fetchGroups();
  }, [userId]);

  const authHeaders = async (): Promise<Record<string, string> | null> => {
    if (!supabase) return null;
    const { data } = await supabase.auth.getSession();
    const token = data.session?.access_token;
    return token ? { Authorization: `Bearer ${token}` } : null;
  };

  // 入力欄を編集中か（編集中はサーバーの値で上書きしない）
  const nameDirtyRef = useRef(false);

  // 表示名をサーバーから読み直す
  const loadDisplayName = async (opts: { initial?: boolean } = {}) => {
    if (opts.initial) setNameLoading(true);
    try {
      const headers = await authHeaders();
      if (!headers) return;
      const res = await fetch("/api/profile/display-name", { headers, cache: "no-store" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "表示名の取得に失敗しました。");
      const saved: string | null = data.displayName ?? null;
      setSavedDisplayName(saved);
      if (!nameDirtyRef.current) {
        setDisplayName(saved ?? data.suggestedName ?? "");
      }
      if (typeof data.maxLength === "number") setNameMaxLength(data.maxLength);
      if (data.supported === false) {
        setNameMessage({ ok: false, text: "サーバー側の準備ができていないため、まだ保存できません。" });
      } else {
        // 以前の「準備ができていない」表示が残らないようにする
        setNameMessage((m) => (m && !m.ok ? null : m));
      }
    } catch (e: any) {
      if (opts.initial) setNameMessage({ ok: false, text: e.message ?? "表示名の取得に失敗しました。" });
    } finally {
      if (opts.initial) setNameLoading(false);
    }
  };

  // 表示名取得（初回 + タブに戻ってきたとき）
  useEffect(() => {
    if (!userId) return;
    void loadDisplayName({ initial: true });
    const onVisible = () => {
      if (document.visibilityState === "visible") void loadDisplayName();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId]);

  const handleSaveName = async () => {
    const name = displayName.trim();
    if (!name) {
      setNameMessage({ ok: false, text: "表示名を入力してください。" });
      return;
    }
    setNameSaving(true);
    setNameMessage(null);
    try {
      const headers = await authHeaders();
      if (!headers) throw new Error("ログインが必要です。");
      const res = await fetch("/api/profile/display-name", {
        method: "PUT",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ displayName: name }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "保存に失敗しました。");
      // 保存できた名前を入力欄に残す
      const savedName = data.displayName ?? name;
      nameDirtyRef.current = false;
      setSavedDisplayName(savedName);
      setDisplayName(savedName);
      setNameMessage({ ok: true, text: "保存しました。" });
    } catch (e: any) {
      setNameMessage({ ok: false, text: e.message ?? "保存に失敗しました。" });
    } finally {
      setNameSaving(false);
    }
  };

  const handleCopy = async () => {
    if (!userId) return;
    try {
      await navigator.clipboard.writeText(userId);
      alert("クリップボードにコピーしました。");
    } catch {
      alert("コピーに失敗しました。手動で選択してコピーしてください。");
    }
  };

  const handleLogout = async () => {
    if (supabase) {
      await supabase.auth.signOut();
    }
    router.replace("/login");
  };

  // env不足などで supabase が作れない場合の表示（念のため）
  if (!supabase) {
    return (
      <div className="mx-auto max-w-xl px-4 py-8 space-y-4">
        <h1 className="text-2xl font-bold text-white">拡張機能用ユーザーID</h1>
        <p className="text-sm text-gray-300">
          Supabase の環境変数が不足しているため、このページを表示できません。
          <br />
          NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_ANON_KEY を確認してください。
        </p>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-xl px-4 py-8 space-y-8">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold text-white">拡張機能用ユーザーID</h1>
        <button
          type="button"
          onClick={handleLogout}
          className="rounded border border-gray-500 px-3 py-1 text-xs text-gray-200 hover:bg-gray-700"
        >
          ログアウト
        </button>
      </div>

      {!userError && userId && (
        <section className="rounded border border-blue-500/40 bg-blue-500/5 px-4 py-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-lg font-semibold text-white">導入方法</h2>
            <button
              type="button"
              onClick={toggleGuide}
              className="rounded border border-gray-500 px-2 py-0.5 text-xs text-gray-200 hover:bg-gray-700"
            >
              {guideOpen ? "閉じる" : "開く"}
            </button>
          </div>

          {guideOpen && (
            <ol className="mt-3 space-y-5">
              <li>
                <div className="flex items-center gap-2 font-semibold text-gray-100">
                  <span>1. 表示名を保存する</span>
                  {!nameLoading &&
                    (savedDisplayName ? (
                      <span className="rounded bg-emerald-600/30 px-1.5 py-0.5 text-[11px] text-emerald-200">
                        保存済み
                      </span>
                    ) : (
                      <span className="rounded bg-yellow-600/30 px-1.5 py-0.5 text-[11px] text-yellow-200">
                        未設定
                      </span>
                    ))}
                </div>
                <p className="mt-1 text-xs leading-relaxed text-gray-300">
                  救援一覧やランキングに表示される名前です。
                  <a href="#display-name" className="mx-1 underline text-blue-300 hover:text-blue-200">
                    下の「表示名」
                  </a>
                  に入力して「保存」を押してください。
                </p>
              </li>

              <li>
                <div className="font-semibold text-gray-100">2. 拡張機能をダウンロードする</div>
                <div className="mt-2">
                  <DownloadButton zipPath={EXTENSION_ZIP_PATH} version={manifest.version} />
                </div>
              </li>

              <li>
                <div className="font-semibold text-gray-100">3. 拡張機能をChromeに入れる</div>
                <div className="mt-2">
                  <InstallSteps />
                </div>
                <p className="mt-2 text-xs leading-relaxed text-gray-400">
                  ここでダウンロードしたzipにはユーザーIDと所属グループが入っているので、オプション画面での設定は不要です。
                  更新するときは新しいzipを同じフォルダに上書きし、
                  <code className="mx-1 rounded bg-gray-800 px-1">chrome://extensions</code>
                  で再読み込みボタンを押してください。
                </p>
              </li>

              <li>
                <div className="font-semibold text-gray-100">4. 完了</div>
                <p className="mt-1 text-xs leading-relaxed text-gray-300">
                  グラブルで救援を出すと、参戦IDが自動で送信されます。下の「所属グループへのリンク」から救援一覧を開けます。
                </p>
              </li>
            </ol>
          )}
        </section>
      )}

      <section>
        <p className="mb-4 text-sm text-gray-300">
          下記のユーザーIDを
          <strong>Chrome拡張のオプション画面</strong>
          に貼り付けることで、拡張機能から送信されたIDと、あなたのアカウントが紐づきます。
        </p>

        {userError && (
          <p className="text-sm text-red-400">
            {userError}{" "}
            <a
              href="/login"
              className="underline text-blue-300 hover:text-blue-200"
            >
              ログインページへ
            </a>
          </p>
        )}

        {!userError && (
          <div className="space-y-4">
            <div>
              <label className="mb-1 block text-sm font-medium text-gray-200">
                あなたのユーザーID
              </label>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  className="flex-1 rounded border border-gray-600 bg-gray-900 px-2 py-1 text-xs text-gray-100"
                  readOnly
                  value={userId ?? ""}
                />
                <button
                  type="button"
                  onClick={handleCopy}
                  className="rounded bg-blue-600 px-3 py-1 text-xs font-semibold text-white hover:bg-blue-700"
                  disabled={!userId}
                >
                  コピー
                </button>
              </div>
              <p className="mt-1 text-xs text-gray-400">
                拡張機能のオプション画面にある「ユーザーID」に、この値を貼り付けてください。
              </p>
            </div>
          </div>
        )}
      </section>

      {!userError && userId && (
        <section id="display-name" className="scroll-mt-4">
          <h2 className="mb-2 text-lg font-semibold text-white">表示名</h2>
          <p className="mb-3 text-sm text-gray-300">
            救援一覧やランキングで、あなたの投稿に表示される名前です。変更すると過去の投稿の表示にも反映されます。
          </p>
          <div className="flex items-center gap-2">
            <input
              type="text"
              className="flex-1 rounded border border-gray-600 bg-gray-900 px-2 py-1 text-sm text-gray-100"
              value={displayName}
              maxLength={nameMaxLength}
              disabled={nameLoading}
              placeholder={nameLoading ? "読み込み中…" : "表示名"}
              onChange={(e) => {
                nameDirtyRef.current = true;
                setDisplayName(e.target.value);
                setNameMessage(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) void handleSaveName();
              }}
            />
            <button
              type="button"
              onClick={handleSaveName}
              disabled={
                nameLoading ||
                nameSaving ||
                !displayName.trim() ||
                displayName.trim() === (savedDisplayName ?? "")
              }
              className="rounded bg-blue-600 px-3 py-1 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
            >
              {nameSaving ? "保存中…" : "保存"}
            </button>
          </div>
          {!nameLoading && !savedDisplayName && (
            <p className="mt-1 text-xs text-yellow-300">
              まだ表示名が設定されていません（未設定の間は Discord の名前が使われます）。
            </p>
          )}
          {nameMessage && (
            <p className={`mt-1 text-xs ${nameMessage.ok ? "text-emerald-300" : "text-red-400"}`}>
              {nameMessage.text}
            </p>
          )}
        </section>
      )}

      <section>
        <h2 className="mb-2 text-lg font-semibold text-white">所属グループへのリンク</h2>

        {groupsLoading && (
          <p className="text-sm text-gray-300">グループ情報を読み込み中です…</p>
        )}

        {!groupsLoading && groupsError && (
          <p className="text-sm text-red-400">{groupsError}</p>
        )}

        {!groupsLoading && !groupsError && groups.length === 0 && (
          <p className="text-sm text-gray-300">
            まだどのグループにも所属していません。管理者に参加設定を依頼してください。
          </p>
        )}

        {!groupsLoading && !groupsError && groups.length > 0 && (
          <ul className="space-y-2">
            {isOwner && (
              <li className="flex items-center justify-between rounded border border-yellow-500/40 bg-yellow-500/10 px-3 py-2 text-sm">
                <div>
                  <div className="font-semibold text-yellow-100">
                    Ownerまとめ（全グループ）
                  </div>
                  <div className="text-xs text-yellow-200/80">
                    status が「管理者」のグループ分をまとめて表示します
                  </div>
                </div>
                <div className="flex gap-2">
                  <a
                    href="/admin"
                    className="rounded border border-yellow-500/60 px-3 py-1 text-xs font-semibold text-yellow-100 hover:bg-yellow-500/20"
                  >
                    アカウント管理
                  </a>
                  <a
                    href="/admin/masters"
                    className="rounded border border-yellow-500/60 px-3 py-1 text-xs font-semibold text-yellow-100 hover:bg-yellow-500/20"
                  >
                    マスタ設定
                  </a>
                  <a
                    href="/owner/raids"
                    className="rounded bg-yellow-500/80 px-3 py-1 text-xs font-semibold text-black hover:bg-yellow-500"
                  >
                    まとめへ
                  </a>
                </div>
              </li>
            )}

            {groups.map((g) => (
              <li
                key={g.id}
                className="flex items-center justify-between rounded border border-gray-600 bg-gray-900 px-3 py-2 text-sm"
              >
                <div>
                  <div className="font-semibold text-gray-100">{g.name}</div>
                  <div className="text-xs text-gray-400">
                    ステータス:{g.status === "owner" ? " 管理者" : " メンバー"}
                  </div>
                </div>
                <a
                  href={`/g/${encodeURIComponent(g.name)}`}
                  className="rounded bg-blue-600 px-3 py-1 text-xs font-semibold text-white hover:bg-blue-700"
                >
                  このグループの救援一覧へ
                </a>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}