// app/api/admin/accounts/route.ts
// 管理画面 (/admin) の API。owner のグループを持つ人だけが使える。
//
//   GET  … 自分が owner のグループ、全登録ユーザーとその所属、先行許可の一覧
//   POST … { action:"assign", userId, groupIds:[...] }  チェックしたグループに許可、外したグループからは外す
//          { action:"block", userId }                   全グループで停止
//          { action:"remove", userId }                  ユーザーをデータごと削除
//          { action:"set", userId, groupId, status:"member"|"banned" }  1グループだけ許可 / 停止
//          { action:"delete", userId, groupId }                          所属を外す
//          { action:"preapprove", discordId, groupId }                   Discord ID で先に許可
//          { action:"unpreapprove", discordId, groupId }                 先行許可の取り消し
//
// 「承認待ち」= ログインしたが、自分のどのグループにも所属行が無い人。
// 停止は status="banned" (group-access / raids / post-raid が既に弾く値)。
import { NextRequest, NextResponse } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { authenticateAdmin, discordIdOf } from "@/lib/adminAuth";

export const dynamic = "force-dynamic";

const j = (body: unknown, status = 200) =>
  NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });

async function listAllAuthUsers(supabase: SupabaseClient) {
  const out: any[] = [];
  for (let page = 1; page <= 50; page++) {
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw error;
    const users = data?.users ?? [];
    out.push(...users);
    if (users.length < 1000) break;
  }
  return out;
}

export async function GET(req: NextRequest) {
  const a = await authenticateAdmin(req);
  if (!a.ok) return j({ ok: false, error: a.error }, a.status);
  const { supabase, caller } = a;

  try {
    const [groupsRes, membersRes, profilesRes, users, preRes] = await Promise.all([
      supabase.from("groups").select("id,name").in("id", caller.ownedGroupIds),
      supabase
        .from("group_memberships")
        .select("group_id,user_id,status,created_at")
        .in("group_id", caller.ownedGroupIds),
      supabase.from("profiles").select("user_id,discord_id,discord_name,created_at"),
      listAllAuthUsers(supabase),
      supabase
        .from("discord_pre_approvals")
        .select("discord_id,group_id,created_at")
        .in("group_id", caller.ownedGroupIds),
    ]);
    if (groupsRes.error || membersRes.error || profilesRes.error) {
      return j({ ok: false, error: "db_error" }, 500);
    }

    const profiles = new Map<string, any>();
    for (const p of profilesRes.data ?? []) profiles.set(String(p.user_id), p);

    const memberships = new Map<string, Record<string, string>>();
    for (const m of membersRes.data ?? []) {
      const uid = String(m.user_id);
      if (!memberships.has(uid)) memberships.set(uid, {});
      memberships.get(uid)![String(m.group_id)] = String(m.status ?? "member");
    }

    const accounts = users.map((u: any) => {
      const meta = u.user_metadata ?? {};
      const p = profiles.get(u.id);
      return {
        userId: u.id as string,
        discordId: discordIdOf(u) ?? p?.discord_id ?? null,
        name:
          meta.custom_claims?.global_name ??
          meta.full_name ??
          meta.name ??
          p?.discord_name ??
          null,
        username: p?.discord_name ?? meta.name ?? null,
        avatar: meta.avatar_url ?? meta.picture ?? null,
        createdAt: u.created_at ?? null,
        lastSignInAt: u.last_sign_in_at ?? null,
        memberships: memberships.get(u.id) ?? {},
        self: u.id === caller.userId,
      };
    });
    accounts.sort((x, y) => String(y.createdAt ?? "").localeCompare(String(x.createdAt ?? "")));

    return j({
      ok: true,
      groups: (groupsRes.data ?? []).map((g: any) => ({ id: String(g.id), name: String(g.name ?? g.id) })),
      accounts,
      // テーブル未作成なら null (画面側で案内を出す)
      preApprovals: preRes.error ? null : preRes.data ?? [],
    });
  } catch (e) {
    console.error("[admin/accounts GET]", e);
    return j({ ok: false, error: "server_error" }, 500);
  }
}

export async function POST(req: NextRequest) {
  const a = await authenticateAdmin(req);
  if (!a.ok) return j({ ok: false, error: a.error }, a.status);
  const { supabase, caller } = a;

  let body: any;
  try {
    body = await req.json();
  } catch {
    return j({ ok: false, error: "bad_json" }, 400);
  }

  const action = String(body?.action ?? "");

  // ── ユーザー削除 (データごと) ──
  //   Supabase の auth ユーザーを消す。profiles / group_memberships / extension_tokens は
  //   auth.users への ON DELETE CASCADE で一緒に消える。先行許可も Discord ID で消す。
  //   救援投稿 (raids) とランキング集計は auth.users を参照しておらず、そのまま残る。
  //   同じ Discord で再ログインすると、新しいユーザーとして承認待ちに並ぶ。
  if (action === "remove") {
    const userId = String(body?.userId ?? "");
    if (!userId) return j({ ok: false, error: "bad_payload" }, 400);
    if (userId === caller.userId) return j({ ok: false, error: "cannot_change_self" }, 400);

    // 管理者や、自分が owner でないグループに所属している人は消せない
    const { data: rows, error: rErr } = await supabase
      .from("group_memberships")
      .select("group_id,status")
      .eq("user_id", userId);
    if (rErr) return j({ ok: false, error: "db_error" }, 500);
    for (const r of rows ?? []) {
      if (r.status === "owner") return j({ ok: false, error: "cannot_change_owner" }, 400);
      if (!caller.ownedGroupIds.includes(String(r.group_id)))
        return j({ ok: false, error: "member_of_other_group" }, 403);
    }
    const { count: ownsGroup } = await supabase
      .from("groups")
      .select("id", { count: "exact", head: true })
      .eq("owner_user_id", userId);
    if (ownsGroup) return j({ ok: false, error: "cannot_change_owner" }, 400);

    const { data: u, error: uErr } = await supabase.auth.admin.getUserById(userId);
    if (uErr || !u?.user) return j({ ok: false, error: "user_not_found" }, 404);
    const discordId = discordIdOf(u.user);

    const { error: dErr } = await supabase.auth.admin.deleteUser(userId);
    if (dErr) {
      console.error("[admin/accounts remove]", dErr);
      return j({ ok: false, error: "delete_failed" }, 500);
    }
    // CASCADE が無い環境でも残らないように念のため消す (既に消えていれば 0 件)
    await supabase.from("group_memberships").delete().eq("user_id", userId);
    await supabase.from("extension_tokens").delete().eq("user_id", userId);
    await supabase.from("profiles").delete().eq("user_id", userId);
    if (discordId) await supabase.from("discord_pre_approvals").delete().eq("discord_id", discordId);
    return j({ ok: true });
  }

  // ── アカウント単位の操作 (自分が owner の全グループに対して) ──
  //   assign: groupIds に入っているグループは member、入っていないグループからは外す
  //   block : 全グループで banned (所属が無いグループにも停止の行を作る)
  if (action === "assign" || action === "block") {
    const userId = String(body?.userId ?? "");
    if (!userId) return j({ ok: false, error: "bad_payload" }, 400);
    if (userId === caller.userId) return j({ ok: false, error: "cannot_change_self" }, 400);

    const want = new Set<string>(
      Array.isArray(body?.groupIds) ? body.groupIds.map((x: unknown) => String(x)) : []
    );
    for (const gid of Array.from(want)) {
      if (!caller.ownedGroupIds.includes(gid)) return j({ ok: false, error: "forbidden_group" }, 403);
    }

    const { data: rows, error: rErr } = await supabase
      .from("group_memberships")
      .select("id,group_id,status")
      .eq("user_id", userId)
      .in("group_id", caller.ownedGroupIds);
    if (rErr) return j({ ok: false, error: "db_error" }, 500);
    const byGroup = new Map<string, { id: number; status: string }>();
    for (const r of rows ?? []) byGroup.set(String(r.group_id), { id: r.id, status: String(r.status) });

    let discordName: string | null | undefined;
    const nameOf = async () => {
      if (discordName !== undefined) return discordName;
      const { data: prof } = await supabase
        .from("profiles")
        .select("discord_name")
        .eq("user_id", userId)
        .maybeSingle();
      discordName = prof?.discord_name ?? null;
      if (!discordName) {
        const { data: u } = await supabase.auth.admin.getUserById(userId);
        const meta: any = u?.user?.user_metadata ?? {};
        discordName = meta.name ?? meta.full_name ?? null;
      }
      return discordName;
    };

    for (const gid of caller.ownedGroupIds) {
      const cur = byGroup.get(gid);
      if (cur?.status === "owner") continue; // 管理者の行には触らない

      let target: "member" | "banned" | null;
      if (action === "assign") target = want.has(gid) ? "member" : null;
      else if (action === "block") target = "banned";
      else target = null;

      let error: any = null;
      if (target === null) {
        if (cur) ({ error } = await supabase.from("group_memberships").delete().eq("id", cur.id));
      } else if (cur) {
        if (cur.status !== target)
          ({ error } = await supabase.from("group_memberships").update({ status: target }).eq("id", cur.id));
      } else {
        ({ error } = await supabase
          .from("group_memberships")
          .insert({ group_id: gid, user_id: userId, status: target, discord_name: await nameOf() }));
      }
      if (error) {
        console.error("[admin/accounts]", action, error);
        return j({ ok: false, error: "db_error" }, 500);
      }
    }
    return j({ ok: true });
  }

  const groupId = String(body?.groupId ?? "");
  if (!caller.ownedGroupIds.includes(groupId)) return j({ ok: false, error: "forbidden_group" }, 403);

  // ── 許可 / 停止 ──
  if (action === "set" || action === "delete") {
    const userId = String(body?.userId ?? "");
    if (!userId) return j({ ok: false, error: "bad_payload" }, 400);
    if (userId === caller.userId) return j({ ok: false, error: "cannot_change_self" }, 400);

    const { data: existing, error: exErr } = await supabase
      .from("group_memberships")
      .select("id,status")
      .eq("group_id", groupId)
      .eq("user_id", userId)
      .maybeSingle();
    if (exErr) return j({ ok: false, error: "db_error" }, 500);
    if (existing?.status === "owner") return j({ ok: false, error: "cannot_change_owner" }, 400);

    if (action === "delete") {
      if (!existing) return j({ ok: true });
      const { error } = await supabase.from("group_memberships").delete().eq("id", existing.id);
      return error ? j({ ok: false, error: "db_error" }, 500) : j({ ok: true });
    }

    const status = String(body?.status ?? "");
    if (!["member", "banned"].includes(status)) return j({ ok: false, error: "bad_status" }, 400);

    if (existing) {
      const { error } = await supabase
        .from("group_memberships")
        .update({ status })
        .eq("id", existing.id);
      return error ? j({ ok: false, error: "db_error" }, 500) : j({ ok: true });
    }

    const { data: prof } = await supabase
      .from("profiles")
      .select("discord_name")
      .eq("user_id", userId)
      .maybeSingle();
    let discordName: string | null = prof?.discord_name ?? null;
    if (!discordName) {
      const { data: u } = await supabase.auth.admin.getUserById(userId);
      if (!u?.user) return j({ ok: false, error: "user_not_found" }, 404);
      const meta: any = u.user.user_metadata ?? {};
      discordName = meta.name ?? meta.full_name ?? null;
    }
    const { error } = await supabase
      .from("group_memberships")
      .insert({ group_id: groupId, user_id: userId, status, discord_name: discordName });
    return error ? j({ ok: false, error: "db_error" }, 500) : j({ ok: true });
  }

  // ── Discord ID で先に許可 ──
  if (action === "preapprove" || action === "unpreapprove") {
    const discordId = String(body?.discordId ?? "").trim();
    if (!/^\d{5,25}$/.test(discordId)) return j({ ok: false, error: "bad_discord_id" }, 400);

    if (action === "unpreapprove") {
      const { error } = await supabase
        .from("discord_pre_approvals")
        .delete()
        .eq("discord_id", discordId)
        .eq("group_id", groupId);
      return error ? j({ ok: false, error: "db_error" }, 500) : j({ ok: true });
    }

    // 既にログイン済みのユーザーなら、その場で所属を作る
    const users = await listAllAuthUsers(supabase);
    const hit = users.find((u: any) => discordIdOf(u) === discordId);
    if (hit) {
      const { data: existing } = await supabase
        .from("group_memberships")
        .select("id,status")
        .eq("group_id", groupId)
        .eq("user_id", hit.id)
        .maybeSingle();
      if (existing?.status === "owner") return j({ ok: true, applied: "already_owner" });
      const meta: any = hit.user_metadata ?? {};
      const { error } = existing
        ? await supabase.from("group_memberships").update({ status: "member" }).eq("id", existing.id)
        : await supabase.from("group_memberships").insert({
            group_id: groupId,
            user_id: hit.id,
            status: "member",
            discord_name: meta.name ?? meta.full_name ?? null,
          });
      return error ? j({ ok: false, error: "db_error" }, 500) : j({ ok: true, applied: "member" });
    }

    const { error } = await supabase
      .from("discord_pre_approvals")
      .upsert(
        { discord_id: discordId, group_id: groupId, created_by: caller.userId },
        { onConflict: "discord_id,group_id" }
      );
    if (error) {
      console.error("[admin/accounts preapprove]", error);
      return j({ ok: false, error: "pre_approvals_table_missing_or_db_error" }, 500);
    }
    return j({ ok: true, applied: "pre_approved" });
  }

  return j({ ok: false, error: "bad_action" }, 400);
}
