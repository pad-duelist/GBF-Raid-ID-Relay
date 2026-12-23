// lib/userDamageOverrides.ts
// アルバハ200のHP抑制しきい値 (ユーザーごと)。管理画面のマスタ「アルバハ設定」から読む
import { getMasterRows } from "@/lib/masters";

export async function getUserDamageOverrideMap(): Promise<Map<string, number>> {
  const rows = await getMasterRows("damage");
  return new Map(rows.map((r) => [r.user_id, r.damage]));
}
