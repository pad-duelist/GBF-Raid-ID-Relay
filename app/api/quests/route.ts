// app/api/quests/route.ts
// クエストID → サポーターURL末尾・ボス名 の記録を返す（ビューアのURL補完用）
import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

export const dynamic = "force-dynamic";

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!,
  { auth: { persistSession: false } }
);

export async function GET() {
  try {
    const { data, error } = await (supabase as any)
      .from("quest_supporter_map")
      .select("quest_id,supporter_suffix,boss_name")
      .limit(2000);

    if (error) {
      // テーブル未作成でもビューアが壊れないよう空で返す
      return NextResponse.json({ quests: {} }, { status: 200 });
    }

    const quests: Record<string, { supporter_suffix: string | null; boss_name: string | null }> = {};
    for (const r of data ?? []) {
      const qid = String(r?.quest_id ?? "");
      if (!qid) continue;
      quests[qid] = {
        supporter_suffix: r?.supporter_suffix ?? null,
        boss_name: r?.boss_name ?? null,
      };
    }

    return NextResponse.json(
      { quests },
      { status: 200, headers: { "Cache-Control": "public, s-maxage=60, stale-while-revalidate=300" } }
    );
  } catch {
    return NextResponse.json({ quests: {} }, { status: 200 });
  }
}
