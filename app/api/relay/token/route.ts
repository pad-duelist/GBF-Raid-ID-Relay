// app/api/relay/token/route.ts
// 中継（DO）に接続するためのトークンを発行する。
//
//   画面     … { role:"viewer", groupIds } + Authorization: Bearer <Supabase の access_token>
//   拡張機能 … { role:"sender", userId, extensionToken, groupIds }
//
// トークンに入るのは、実際に所属しているグループだけ。
import { NextRequest, NextResponse } from "next/server";
import { getServiceClient } from "@/lib/adminAuth";
import { getDisplayNames } from "@/lib/displayNames";
import { findMembershipMatchedGroupId } from "@/lib/groupMembership";
import { relayUrl, sameSecret, senderMode, signRelayToken } from "@/lib/relay";

export const dynamic = "force-dynamic";

// 所属の変更はトークンの再発行で反映される
const VIEWER_TTL_SEC = 30 * 60;
const SENDER_TTL_SEC = 60 * 60;
const MAX_GROUPS = 50;

const j = (body: unknown, status = 200) =>
  NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const role = body?.role;
  const groupIds: string[] = Array.isArray(body?.groupIds)
    ? body.groupIds.map((g: unknown) => String(g ?? "").trim()).filter(Boolean)
    : [];
  if ((role !== "viewer" && role !== "sender") || !groupIds.length || groupIds.length > MAX_GROUPS) {
    return j({ error: "bad_payload" }, 400);
  }

  const url = relayUrl();
  const mode = senderMode();
  if (!url) return j(role === "viewer" ? { enabled: false } : { mode: "legacy" });
  if (role === "sender" && mode === "legacy") return j({ mode });

  const sb = getServiceClient();
  if (!sb) return j({ error: "server_not_configured" }, 500);

  try {
    let userId = "";
    if (role === "viewer") {
      const auth = req.headers.get("authorization") ?? "";
      const accessToken = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
      const { data, error } = accessToken
        ? await sb.auth.getUser(accessToken)
        : { data: null, error: null };
      if (error || !data?.user) return j({ error: "login_required" }, 401);
      userId = data.user.id;
    } else {
      userId = String(body.userId ?? "").trim();
      if (!/^[0-9a-f-]{36}$/i.test(userId)) return j({ error: "invalid_extension_token" }, 401);
      const { data, error } = await sb
        .from("profiles")
        .select("extension_token")
        .eq("user_id", userId)
        .maybeSingle();
      if (error) throw new Error(error.message);
      if (!sameSecret(String(body.extensionToken ?? ""), (data as any)?.extension_token)) {
        return j({ error: "invalid_extension_token" }, 401);
      }
    }

    const checks = await Promise.all(
      groupIds.map((groupIdParam) => findMembershipMatchedGroupId(sb, { groupIdParam, userId }))
    );
    if (checks.some((c) => !c.ok && c.statusCode === 500)) throw new Error("membership check failed");
    const groups = Array.from(new Set(checks.flatMap((c) => (c.ok ? [c.matchedGroupId] : []))));
    if (groups.length === 0) return j({ error: "not_member" }, 403);

    const exp = Math.floor(Date.now() / 1000) + (role === "viewer" ? VIEWER_TTL_SEC : SENDER_TTL_SEC);
    if (role === "viewer") {
      const token = signRelayToken({ sub: userId, role, groups, exp });
      return j({ enabled: process.env.RELAY_VIEWER === "1", url, token, exp });
    }
    const name = (await getDisplayNames(sb, [userId])).get(userId) ?? null;
    const persist = mode === "dual" ? "shadow" : "live";
    return j({ mode, url, token: signRelayToken({ sub: userId, role: "sender", groups, exp, name, persist }), exp });
  } catch (e) {
    console.error("[relay/token]", e);
    return j({ error: "server_error" }, 500);
  }
}
