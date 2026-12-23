// relay.js — DO中継への送信（background と content script の共用）
//
// 送信方法はサーバーの設定（/api/relay/token の mode）で決まる:
//   legacy … 従来どおり /api/raids へグループごとに送る
//   dual   … 両方へ送る（移行期間の照合用。結果は従来側で判断する）
//   relay  … 中継へ1回だけ送る。失敗したら従来側へ送り直す
// セッション（送信トークン）が無い間は legacy として動くので、中継が使えなくても投稿は失われない。

const RELAY_SESSION_KEY = "relaySession";
const RELAY_REFRESH_BEFORE_SEC = 20 * 60; // 期限（1時間）のこれだけ前から取り直す
const RELAY_LEGACY_RECHECK_SEC = 10 * 60; // legacy・取得失敗のときに確認し直す間隔
const RELAY_TIMEOUT_MS = 4000;

function relayConfigKey(cfg) {
  const groups = [].concat(cfg.groupIds || [], cfg.groupId || []).map(String).sort();
  return JSON.stringify([cfg.apiBaseUrl, cfg.userId, cfg.extensionToken, groups]);
}

// 使えるセッションだけを返す（設定変更後・期限切れは null）
function usableRelaySession(session, cfg) {
  if (!session || !session.token || session.key !== relayConfigKey(cfg)) return null;
  return session.exp > Date.now() / 1000 + 5 ? session : null;
}

// 中継へ送る。受け付けられなければ例外（抑制・重複で配信されなかった場合は成功扱い）
async function sendViaRelay(session, body) {
  const res = await fetch(`${session.url}/raid`, {
    method: "POST",
    // JSON の Content-Type にすると CORS の事前確認で1往復増える
    headers: { "Content-Type": "text/plain" },
    body: JSON.stringify({ ...body, token: session.token }),
    credentials: "omit",
    cache: "no-store",
    signal: AbortSignal.timeout(RELAY_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`relay_error:${res.status}`);
}

// mode に従って送る。sendLegacy は従来の送信処理（失敗時は例外）
async function deliverRaid(session, body, sendLegacy) {
  if (!session) return sendLegacy();
  const viaRelay = sendViaRelay(session, body);
  if (session.mode === "dual") {
    viaRelay.catch((e) => console.warn("[GBF Raid] relay send failed (dual)", e));
    return sendLegacy();
  }
  try {
    await viaRelay;
  } catch (e) {
    console.warn("[GBF Raid] relay send failed, using legacy", e);
    await sendLegacy();
  }
}
