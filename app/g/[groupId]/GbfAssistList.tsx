"use client";

// 救援検索画面（#quest/assist）風の一覧表示。見た目だけを担当し、データ取得や
// クリック時の処理は呼び出し側（GroupPageClient）から渡す。
import React, { useEffect, useState } from "react";
import { formatTimeAgo } from "@/lib/timeAgo";
import "./gbf-assist.css";

export type AssistTabMode = "copy" | "supporter";

export type AssistCardItem = {
  key: string;
  imageUrl?: string;
  name: string;
  raidId: string | null; // null = 早期送信（ID待ち）
  hpPercent: number | null; // 0〜100
  hpValueText: string | null; // 例: "12,345,678"
  memberCurrent: number | null;
  memberMax: number | null;
  createdAt: string;
  userName: string;
  isCopied: boolean;
  isAutoCopied: boolean;
  // サポーター遷移モードのときだけ出すバッジ
  modeBadge?: { text: string; disabled: boolean } | null;
  title?: string;
  onClick: () => void;
};

type Props = {
  tabMode: AssistTabMode;
  // false のときは「サポーター遷移」タブを出さない（一時停止用）
  supporterEnabled?: boolean;
  onTabChange: (mode: AssistTabMode) => void;
  onRefresh: () => void;
  refreshing?: boolean;
  loading: boolean;
  emptyText: string;
  items: AssistCardItem[];
};

const TABS: ReadonlyArray<readonly [AssistTabMode, string]> = [
  ["copy", "IDコピー"],
  ["supporter", "サポーター遷移"],
];

export default function GbfAssistList({
  tabMode,
  supporterEnabled = true,
  onTabChange,
  onRefresh,
  refreshing,
  loading,
  emptyText,
  items,
}: Props) {
  return (
    <div className="gbf-assist">
      <div className="prt-2tabs" role="tablist" aria-label="クリック時の動作">
        {TABS.filter(([mode]) => supporterEnabled || mode !== "supporter").map(([mode, label]) => (
          <button
            key={mode}
            type="button"
            role="tab"
            aria-selected={tabMode === mode}
            className={"btn-tabs" + (tabMode === mode ? " active" : "")}
            onClick={() => onTabChange(mode)}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="prt-assist-frame">
        <button
          type="button"
          className="btn-search-refresh"
          title="更新"
          aria-label="更新"
          disabled={refreshing}
          onClick={onRefresh}
        />
        <div className="txt-multi-title">バトル一覧</div>

        <div className="prt-raid-list">
          {loading ? (
            <div className="txt-no-multi">読み込み中...</div>
          ) : items.length === 0 ? (
            <div className="txt-no-multi">{emptyText}</div>
          ) : (
            items.map((item) => <AssistCard key={item.key} item={item} />)
          )}
        </div>
      </div>
      <div className="prt-assist-frame-bottom" />
    </div>
  );
}

// 経過時間。一覧全体を再描画せず、この部分だけ毎秒更新する
function TimeAgo({ createdAt }: { createdAt: string }) {
  const [, setTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, []);
  return <>{formatTimeAgo(new Date(createdAt))}</>;
}

function AssistCard({ item }: { item: AssistCardItem }) {
  const pending = !item.raidId;
  const gaugeWidth =
    item.hpPercent == null ? 100 : Math.max(0, Math.min(100, item.hpPercent));
  const memberText =
    item.memberCurrent != null && item.memberMax != null
      ? `${item.memberCurrent}/${item.memberMax}`
      : "-/-";
  const few = item.memberCurrent != null && item.memberCurrent <= 2;

  return (
    <div
      className={
        "lis-raid" +
        (pending ? " is-pending" : "") +
        (item.isCopied ? " is-copied" : "") +
        (item.isAutoCopied ? " is-auto-copied" : "")
      }
      title={item.title}
      // 元の一覧と同じく、押下時のフォーカス移動を止める
      onPointerDown={(e) => e.preventDefault()}
      onClick={item.onClick}
    >
      <div className="prt-raid-thumbnail">
        {item.imageUrl ? (
          <img className="img-raid-thumbnail" src={item.imageUrl} alt={item.name} />
        ) : (
          <div className="img-raid-thumbnail is-empty" />
        )}
      </div>

      <div className="prt-raid-info">
        <div className={"txt-raid-name" + (item.name.length > 15 ? " is-long" : "")}>
          {item.name}
        </div>

        {item.modeBadge && (
          <div className="prt-item-effect">
            <span className={"prt-mode-badge" + (item.modeBadge.disabled ? " is-disabled" : "")}>
              {item.modeBadge.text}
            </span>
          </div>
        )}

        <div className="prt-raid-status">
          <div className="prt-raid-gauge">
            <div className="prt-raid-gauge-inner" style={{ width: `${gaugeWidth}%` }} />
          </div>
          <div
            className={"prt-use-ap" + (pending ? " decreased" : "")}
            title={
              pending
                ? "送信者がサポーター選択画面に入った時点の速報です。参戦するとIDとHPが表示されます"
                : undefined
            }
          >
            {pending ? "ID待ち" : item.raidId}
          </div>
        </div>

        <div className="prt-raid-subinfo">
          <div className={"prt-flees-in" + (few ? " is-few" : "")}>{memberText}</div>
          <div className="prt-remaining-time">
            <TimeAgo createdAt={item.createdAt} />
          </div>
        </div>

        {item.hpPercent != null && (
          <div className="txt-half-campaign">{item.hpPercent.toFixed(1)}%</div>
        )}

        <div className="prt-request-info">
          <div className="txt-request">
            <span className="txt-request-name">{item.userName}</span>からの救援依頼
          </div>
          {item.hpValueText && <div className="txt-hp-value">{item.hpValueText}</div>}
        </div>
      </div>
    </div>
  );
}
