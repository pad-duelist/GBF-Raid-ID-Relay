// lib/mastersShared.ts
// 管理画面で編集するマスタの型と入力チェック (サーバー・ブラウザ共用)

export const MASTER_KEYS = ["battles", "blocklist", "name_map", "series_max", "damage"] as const;
export type MasterKey = (typeof MASTER_KEYS)[number];

export type BattleRow = {
  boss_name: string;
  image: string;
  series: string;
  quest_id?: string;
  supporter_suffix?: string;
};
export type BlockRow = { boss_name: string };
export type NameMapRow = { before: string; after: string };
export type SeriesMaxRow = { series: string; max: number | null };
export type DamageRow = { name: string; user_id: string; damage: number };

export type MasterRows = {
  battles: BattleRow[];
  blocklist: BlockRow[];
  name_map: NameMapRow[];
  series_max: SeriesMaxRow[];
  damage: DamageRow[];
};

/** db: 管理画面の保存内容 / sheet: スプレッドシート / unset: どちらも無い (機能オフ) */
export type MasterSource = "db" | "sheet" | "unset";

export function isMasterKey(v: unknown): v is MasterKey {
  return typeof v === "string" && (MASTER_KEYS as readonly string[]).includes(v);
}

export function cleanText(v: unknown): string {
  return String(v ?? "")
    .replace(/[\u00A0\u3000]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** "90,000,000.00" も受け付ける。空は null、数値でなければ NaN */
export function parseAmount(v: unknown): number | null {
  const s = String(v ?? "").replace(/[,\s]/g, "");
  return s === "" ? null : Math.trunc(Number(s));
}

const MAX_ROWS = 2000;
const MAX_TEXT = 500;

/**
 * 行を整形して検査する。全部空の行は黙って捨て、途中まで埋まった行・重複はエラーにする。
 */
export function sanitizeRows<K extends MasterKey>(
  key: K,
  input: unknown
): { rows: MasterRows[K]; errors: string[] } {
  const errors: string[] = [];
  const out: any[] = [];
  const seen = new Set<string>();
  const list = Array.isArray(input) ? input : [];
  if (!Array.isArray(input)) errors.push("データの形式が正しくありません");
  if (list.length > MAX_ROWS) errors.push(`行数が多すぎます (最大 ${MAX_ROWS} 行)`);

  const push = (id: string, row: any) => {
    if (seen.has(id)) {
      errors.push(`「${id}」が重複しています`);
      return;
    }
    if (Object.values(row).some((v) => typeof v === "string" && v.length > MAX_TEXT)) {
      errors.push(`「${id.slice(0, 30)}…」の文字数が長すぎます`);
      return;
    }
    seen.add(id);
    out.push(row);
  };

  for (const r of list.slice(0, MAX_ROWS) as any[]) {
    if (key === "battles") {
      const boss_name = cleanText(r?.boss_name);
      const image = cleanText(r?.image);
      const series = cleanText(r?.series);
      if (!boss_name && !image && !series) continue;
      if (!boss_name) {
        errors.push(`ボス名が空の行があります (${image || series})`);
        continue;
      }
      if (image && !/^https:\/\/\S+$/.test(image)) {
        errors.push(`「${boss_name}」の画像は https:// で始まるURLにしてください`);
        continue;
      }
      const row: BattleRow = { boss_name, image, series };
      const quest_id = cleanText(r?.quest_id);
      const suffix = cleanText(r?.supporter_suffix).replace(/^\/+|\/+$/g, "");
      if (/^\d+$/.test(quest_id)) row.quest_id = quest_id;
      if (/^\d+(\/\d+)*$/.test(suffix)) row.supporter_suffix = suffix;
      push(boss_name, row);
    } else if (key === "blocklist") {
      const boss_name = cleanText(r?.boss_name);
      if (boss_name) push(boss_name, { boss_name });
    } else if (key === "name_map") {
      const before = cleanText(r?.before);
      const after = cleanText(r?.after);
      if (!before && !after) continue;
      if (!before || !after) {
        errors.push(`「${before || after}」の変換前・変換後の両方を入力してください`);
        continue;
      }
      push(before, { before, after });
    } else if (key === "series_max") {
      const series = cleanText(r?.series);
      const max = parseAmount(r?.max);
      if (!series && max === null) continue;
      if (!series) {
        errors.push("シリーズ名が空の行があります");
        continue;
      }
      if (max !== null && !(max >= 1 && max <= 100)) {
        errors.push(`「${series}」の人数は 1〜100 の数字か空欄にしてください`);
        continue;
      }
      push(series, { series, max });
    } else {
      const name = cleanText(r?.name);
      const user_id = cleanText(r?.user_id);
      const damage = parseAmount(r?.damage);
      if (!name && !user_id && damage === null) continue;
      if (!user_id) {
        errors.push(`「${name || damage}」のユーザーIDが空です`);
        continue;
      }
      if (damage === null || !(damage > 0 && Number.isSafeInteger(damage))) {
        errors.push(`「${name || user_id}」のダメージは 1 以上の数字にしてください`);
        continue;
      }
      push(user_id, { name, user_id, damage });
    }
  }
  return { rows: out as MasterRows[K], errors };
}
