// app/api/display-names/route.ts
// 投稿者IDから、いまの表示名を引く（DO中継で届いた行の名前を最新にするため）。
//   { userIds } + Authorization: Bearer <Supabase の access_token> → { names: { [userId]: name } }
// 返すのは、呼び出した人と同じグループに所属している人の名前だけ。
import { NextRequest, NextResponse } from "next/server";
import { getServiceClient } from "@/lib/adminAuth";
import { getDisplayNames } from "@/lib/displayNames";

export const dynamic = "force-dynamic";

const MAX_IDS = 100;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BLOCKED = ["removed", "banned", "disabled", "inactive"];

const j = (body: unknown, status = 200) =>
  NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });

export async function POST(req: NextRequest) {
  const sb = getServiceClient();
  if (!sb) return j({ error: "server_not_configured" }, 500);

  const auth = req.headers.get("authorization") ?? "";
  const token = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
  if (!token) return j({ error: "login_required" }, 401);
  const { data: u, error: uErr } = await sb.auth.getUser(token);
  if (uErr || !u?.user) return j({ error: "login_required" }, 401);

  const body = await req.json().catch(() => null);
  const userIds: string[] = Array.isArray(body?.userIds)
    ? Array.from(new Set<string>(body.userIds.map((v: unknown) => String(v ?? "").trim())))
    : [];
  if (userIds.length === 0 || userIds.length > MAX_IDS || !userIds.every((id) => UUID_RE.test(id))) {
    return j({ error: "bad_payload" }, 400);
  }

  const { data: mine, error: mErr } = await sb
    .from("group_memberships")
    .select("group_id,status")
    .eq("user_id", u.user.id);
  if (mErr) return j({ error: "db_error" }, 500);
  const groupIds = (mine ?? [])
    .filter((m: any) => !BLOCKED.includes(m.status))
    .map((m: any) => m.group_id);
  if (groupIds.length === 0) return j({ names: {} });

  const { data: shared, error: sErr } = await sb
    .from("group_memberships")
    .select("user_id")
    .in("group_id", groupIds)
    .in("user_id", userIds);
  if (sErr) return j({ error: "db_error" }, 500);

  const names = await getDisplayNames(sb, (shared ?? []).map((m: any) => String(m.user_id)));
  return j({ names: Object.fromEntries(Array.from(names.entries())) });
}
