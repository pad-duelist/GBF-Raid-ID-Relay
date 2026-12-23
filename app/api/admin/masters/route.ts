// app/api/admin/masters/route.ts
// 管理画面 (/admin/masters) の API。owner のグループを持つ人だけが使える。
//
//   GET             … 全マスタの内容。まだ保存していないものはスプレッドシートの内容を返す
//   GET ?sheet=KEY  … スプレッドシートの内容だけを返す (取り込み用。保存はしない)
//   POST            … { key, rows, version } 1つのマスタを丸ごと保存
//                     version は読み込んだ時の値 (未保存なら 0)。他の人が先に保存していたら 409
import { NextRequest, NextResponse } from "next/server";
import { authenticateAdmin } from "@/lib/adminAuth";
import {
  fallbackSource,
  fetchSheetRows,
  invalidateMasters,
  isMissingTable,
  readStoredMasters,
} from "@/lib/masters";
import { MASTER_KEYS, isMasterKey, sanitizeRows } from "@/lib/mastersShared";
import { syncRelayConfig } from "@/lib/relay";

export const dynamic = "force-dynamic";

const j = (body: unknown, status = 200) =>
  NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });

export async function GET(req: NextRequest) {
  const a = await authenticateAdmin(req);
  if (!a.ok) return j({ ok: false, error: a.error }, a.status);

  const sheetKey = req.nextUrl.searchParams.get("sheet");
  if (sheetKey !== null) {
    if (!isMasterKey(sheetKey)) return j({ ok: false, error: "bad_key" }, 400);
    try {
      return j({ ok: true, rows: await fetchSheetRows(sheetKey) });
    } catch (e) {
      console.error("[admin/masters sheet]", e);
      return j({ ok: false, error: "sheet_fetch_failed" }, 502);
    }
  }

  try {
    const stored = await readStoredMasters();
    const entries = await Promise.all(
      MASTER_KEYS.map(async (key) => {
        const s = stored?.[key];
        if (s) {
          return [key, { rows: s.rows, version: s.version, updatedAt: s.updated_at, source: "db" }];
        }
        let rows: unknown[] = [];
        let sheetError = false;
        try {
          rows = await fetchSheetRows(key);
        } catch (e) {
          console.error("[admin/masters sheet]", e);
          sheetError = true;
        }
        return [key, { rows, version: 0, updatedAt: null, source: fallbackSource(key), sheetError }];
      })
    );
    return j({ ok: true, tableMissing: stored === null, masters: Object.fromEntries(entries) });
  } catch (e) {
    console.error("[admin/masters GET]", e);
    return j({ ok: false, error: "db_error" }, 500);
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

  const key = body?.key;
  const version = Number(body?.version);
  if (!isMasterKey(key) || !Number.isInteger(version) || version < 0) {
    return j({ ok: false, error: "bad_payload" }, 400);
  }
  const { rows, errors } = sanitizeRows(key, body?.rows);
  if (errors.length) return j({ ok: false, error: "invalid_rows", details: errors }, 400);

  const next = {
    rows,
    version: version + 1,
    updated_at: new Date().toISOString(),
    updated_by: caller.userId,
  };
  const table = supabase.from("admin_masters");
  const { data, error } =
    version === 0
      ? await table.insert({ key, ...next }).select("version,updated_at")
      : await table.update(next).eq("key", key).eq("version", version).select("version,updated_at");

  if (error) {
    if (error.code === "23505") return j({ ok: false, error: "conflict" }, 409);
    if (isMissingTable(error)) return j({ ok: false, error: "table_missing" }, 500);
    console.error("[admin/masters POST]", error);
    return j({ ok: false, error: "db_error" }, 500);
  }
  if (!data?.length) return j({ ok: false, error: "conflict" }, 409);

  invalidateMasters();
  await syncRelayConfig({ force: true }); // 失敗しても保存は成功扱い（定期同期で追いつく）
  return j({ ok: true, rows, version: data[0].version, updatedAt: data[0].updated_at });
}
