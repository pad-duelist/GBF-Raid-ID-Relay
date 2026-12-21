// app/api/profile/display-name/route.ts
// サイト上で表示される名前の取得・変更。
// 画面は `Authorization: Bearer <access_token>` を付けて呼ぶ（自己申告の userId は信じない）。
import { NextRequest, NextResponse } from "next/server";
import { getServiceClient } from "@/lib/adminAuth";
import { DISPLAY_NAME_MAX, forgetDisplayName, normalizeDisplayName } from "@/lib/displayNames";

export const dynamic = "force-dynamic";

async function authenticate(req: NextRequest) {
  const supabase = getServiceClient();
  if (!supabase) return { ok: false as const, status: 500, error: "server_not_configured" };

  const auth = req.headers.get("authorization") ?? "";
  const token = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
  if (!token) return { ok: false as const, status: 401, error: "login_required" };

  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data?.user) return { ok: false as const, status: 401, error: "login_required" };

  return { ok: true as const, supabase, user: data.user };
}

function discordGlobalName(user: any): string | null {
  const meta = user?.user_metadata ?? {};
  const v = meta.custom_claims?.global_name ?? meta.full_name ?? meta.name ?? null;
  return v ? String(v).trim() || null : null;
}

export async function GET(req: NextRequest) {
  const a = await authenticate(req);
  if (!a.ok) return NextResponse.json({ error: a.error }, { status: a.status });

  const { data, error } = await a.supabase
    .from("profiles")
    .select("*")
    .eq("user_id", a.user.id)
    .maybeSingle();
  if (error) return NextResponse.json({ error: "db_error" }, { status: 500 });

  const displayName = (data as any)?.display_name ?? null;
  return NextResponse.json({
    displayName: displayName ? String(displayName) : null,
    suggestedName: discordGlobalName(a.user),
    maxLength: DISPLAY_NAME_MAX,
    // マイグレーション未実行だと display_name 列が無い
    supported: !data || Object.prototype.hasOwnProperty.call(data, "display_name"),
  });
}

export async function PUT(req: NextRequest) {
  const a = await authenticate(req);
  if (!a.ok) return NextResponse.json({ error: a.error }, { status: a.status });

  const body = await req.json().catch(() => ({}));
  const name = normalizeDisplayName(body?.displayName);
  if (!name) {
    return NextResponse.json(
      { error: `表示名は1〜${DISPLAY_NAME_MAX}文字で入力してください。` },
      { status: 400 }
    );
  }

  const { error } = await a.supabase
    .from("profiles")
    .upsert({ user_id: a.user.id, display_name: name }, { onConflict: "user_id" });
  if (error) {
    console.error("[display-name] upsert error", error);
    return NextResponse.json({ error: "保存に失敗しました。" }, { status: 500 });
  }

  forgetDisplayName(a.user.id);
  return NextResponse.json({ ok: true, displayName: name });
}
