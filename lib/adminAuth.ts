// lib/adminAuth.ts
// 管理画面 (/admin) 用の本人確認と、サービスロールの Supabase クライアント。
//
// ブラウザ側の Supabase セッションは localStorage にあり Cookie には乗らないので、
// 画面は `Authorization: Bearer <access_token>` を付けて API を呼ぶ。
// ここでそのトークンを Supabase に検証させ、group_memberships で owner の
// グループを持つ人だけを管理者として通す (x-user-id のような自己申告は信じない)。
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { NextRequest } from "next/server";

let admin: SupabaseClient | null = null;

export function getServiceClient(): SupabaseClient | null {
  if (admin) return admin;
  const url = process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
  if (!url || !key) return null;
  admin = createClient(url, key, { auth: { persistSession: false } });
  return admin;
}

export type AdminCaller = {
  userId: string;
  ownedGroupIds: string[];
};

export type AdminAuthResult =
  | { ok: true; caller: AdminCaller; supabase: SupabaseClient }
  | { ok: false; status: number; error: string };

export async function authenticateAdmin(req: NextRequest): Promise<AdminAuthResult> {
  const supabase = getServiceClient();
  if (!supabase) return { ok: false, status: 500, error: "server_not_configured" };

  const auth = req.headers.get("authorization") ?? "";
  const token = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
  if (!token) return { ok: false, status: 401, error: "login_required" };

  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data?.user) return { ok: false, status: 401, error: "login_required" };

  const { data: owned, error: oErr } = await supabase
    .from("group_memberships")
    .select("group_id")
    .eq("user_id", data.user.id)
    .eq("status", "owner");
  if (oErr) return { ok: false, status: 500, error: "db_error" };

  const ownedGroupIds = (owned ?? []).map((r: any) => String(r.group_id)).filter(Boolean);
  if (ownedGroupIds.length === 0) return { ok: false, status: 403, error: "forbidden" };

  return { ok: true, caller: { userId: data.user.id, ownedGroupIds }, supabase };
}

/** Supabase の auth ユーザーから Discord の ID を取り出す */
export function discordIdOf(user: any): string | null {
  const ident = (user?.identities ?? []).find((i: any) => i?.provider === "discord");
  const meta = user?.user_metadata ?? {};
  const id = ident?.id ?? ident?.identity_data?.sub ?? meta.provider_id ?? meta.sub ?? null;
  return id ? String(id) : null;
}

/**
 * 先行許可 (discord_pre_approvals) を、その Discord ID のユーザーの所属に変える。
 * 相手が初めてログインした後に呼ばれる (/api/profile/groups)。
 * テーブルが未作成なら何もしない。
 */
export async function claimPreApprovals(supabase: SupabaseClient, userId: string): Promise<void> {
  try {
    const { data: u } = await supabase.auth.admin.getUserById(userId);
    const discordId = discordIdOf(u?.user);
    if (!discordId) return;

    const { data: pre, error } = await supabase
      .from("discord_pre_approvals")
      .select("group_id")
      .eq("discord_id", discordId);
    if (error || !pre || pre.length === 0) return;

    const meta: any = u?.user?.user_metadata ?? {};
    const discordName: string | null = meta.name ?? meta.full_name ?? meta.username ?? null;

    for (const row of pre) {
      const gid = String((row as any).group_id);
      const { data: existing } = await supabase
        .from("group_memberships")
        .select("id")
        .eq("group_id", gid)
        .eq("user_id", userId)
        .maybeSingle();
      // 既に行があるとき (停止中を含む) は触らない
      if (!existing) {
        await supabase
          .from("group_memberships")
          .insert({ group_id: gid, user_id: userId, status: "member", discord_name: discordName });
      }
    }
    await supabase.from("discord_pre_approvals").delete().eq("discord_id", discordId);
  } catch (e) {
    console.error("[claimPreApprovals]", e);
  }
}
