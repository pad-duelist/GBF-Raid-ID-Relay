// app/api/masters/battles/route.ts
// ボス名 → 画像・シリーズ の一覧 (救援一覧の表示用)
import { NextResponse } from "next/server";
import { getMasterRows } from "@/lib/masters";

export const dynamic = "force-dynamic";

export async function GET() {
  const battles = await getMasterRows("battles");
  return NextResponse.json(
    { battles },
    { headers: { "Cache-Control": battles.length ? "public, s-maxage=30" : "no-store" } }
  );
}
