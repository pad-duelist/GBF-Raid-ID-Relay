// app/api/relay/sync/route.ts
// 判定用マスタを今すぐ中継へ送る（初回セットアップ・手動確認・外部cron用）。
// 普段は管理画面の保存時と、投稿の保存・橋渡しのついで（5分おき）に自動で送られる。
import { NextRequest, NextResponse } from "next/server";
import { sameSecret, syncRelayConfig } from "@/lib/relay";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  if (!sameSecret(req.headers.get("x-admin-secret"), process.env.ADMIN_SECRET)) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  const ok = await syncRelayConfig({ force: true });
  return NextResponse.json({ ok }, { status: ok ? 200 : 502 });
}
