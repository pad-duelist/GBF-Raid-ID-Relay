// lib/groupMembership.ts (サーバー専用)
// グループ指定（UUID / slug / 名前）の解決と所属確認。/api/raids と /api/relay/token で使う。

// ===== groupId 解決（Apoklisi -> UUID） =====
function isUuidLike(s: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    s
  );
}

async function resolveGroupUuidCandidates(sb: any, groupIdParam: string): Promise<string[]> {
  const candidates = new Set<string>();

  if (isUuidLike(groupIdParam)) {
    candidates.add(groupIdParam);
    return Array.from(candidates);
  }

  try {
    const r = await sb.from("groups").select("id").eq("slug", groupIdParam).limit(10);
    if (!r.error && r.data?.length) {
      for (const row of r.data) {
        const id = String(row?.id ?? "");
        if (id && isUuidLike(id)) candidates.add(id);
      }
    }
  } catch {}

  try {
    const r = await sb.from("groups").select("id").eq("name", groupIdParam).limit(10);
    if (!r.error && r.data?.length) {
      for (const row of r.data) {
        const id = String(row?.id ?? "");
        if (id && isUuidLike(id)) candidates.add(id);
      }
    }
  } catch {}

  try {
    const r = await sb.from("groups").select("id").eq("group_name", groupIdParam).limit(10);
    if (!r.error && r.data?.length) {
      for (const row of r.data) {
        const id = String(row?.id ?? "");
        if (id && isUuidLike(id)) candidates.add(id);
      }
    }
  } catch {}

  return Array.from(candidates);
}

export async function findMembershipMatchedGroupId(sb: any, opts: {
  groupIdParam: string;
  userId: string;
}): Promise<
  | { ok: true; matchedGroupId: string; status: string | null }
  | { ok: false; statusCode: number; reason: string; resolvedGroupIds?: string[] }
> {
  const { groupIdParam, userId } = opts;

  const resolvedGroupIds = await resolveGroupUuidCandidates(sb, groupIdParam);
  if (resolvedGroupIds.length === 0) {
    return { ok: false, statusCode: 404, reason: "group_not_found", resolvedGroupIds };
  }

  for (const gid of resolvedGroupIds) {
    const { data, error } = await sb
      .from("group_memberships")
      .select("id,status,group_id,user_id")
      .eq("group_id", gid)
      .eq("user_id", userId)
      .maybeSingle();

    if (error) {
      console.error("membership check error:", error);
      return { ok: false, statusCode: 500, reason: "membership_check_failed", resolvedGroupIds };
    }

    if (!data) continue;

    const status = ((data as any)?.status as string | null | undefined) ?? null;
    if (status && ["removed", "banned", "disabled", "inactive"].includes(status)) {
      return { ok: false, statusCode: 403, reason: "status_blocked", resolvedGroupIds };
    }

    return { ok: true, matchedGroupId: gid, status };
  }

  return { ok: false, statusCode: 403, reason: "not_member", resolvedGroupIds };
}
