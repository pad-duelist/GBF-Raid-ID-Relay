// content-script.js (event-driven, 直接fetch + background fallback)
console.log("[GBF Raid] content script loaded");

// --- local config cache ---
const DEFAULT_CFG = {
  apiBaseUrl: "https://gbf-raid-id-relay.vercel.app",
  groupIds: [],
  groupId: "",
  userId: "",
  extensionToken: "",
};
let localCfg = null;
let relaySession = null; // background が用意した中継の送信トークン（relay.js）

function refreshCfg() {
  chrome.storage.sync.get(DEFAULT_CFG, (items) => { localCfg = items || DEFAULT_CFG; });
}
refreshCfg();
chrome.storage.local.get(RELAY_SESSION_KEY, (items) => { relaySession = items?.[RELAY_SESSION_KEY] || null; });
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "sync") refreshCfg();
  if (area === "local" && changes[RELAY_SESSION_KEY]) relaySession = changes[RELAY_SESSION_KEY].newValue || null;
});

// 送信トークンの期限が近ければ、参戦前に取り直しておいてもらう
function refreshRelay() {
  try { chrome.runtime.sendMessage({ type: "GBF_RELAY_REFRESH" }); } catch (_) {}
}
refreshRelay();

function normalizeGroupIds(input) {
  if (Array.isArray(input)) {
    return Array.from(new Set(input.map((s) => String(s ?? "").trim()).filter((s) => s.length > 0)));
  }
  const s = String(input ?? "").trim();
  if (!s) return [];
  return Array.from(new Set(s.split(/[\n,\t ]+/g).map((x) => x.trim()).filter((x) => x.length > 0)));
}

function resolveGroups(cfg) {
  const fromCfg = normalizeGroupIds(cfg.groupIds);
  if (fromCfg.length > 0) return fromCfg;
  const single = normalizeGroupIds(cfg.groupId);
  if (single.length > 0) return single;
  return ["friends1"];
}

// 直接fetch（CORSヘッダー対応済みAPIに送信）
function sendRaidDirect(url, body) {
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    credentials: "omit",
    cache: "no-store",
  }).then((res) => {
    if (!res.ok) {
      return res.text().then((t) => {
        console.error("[GBF Raid][cs] API error", res.status, body.groupId, t);
        throw new Error("api_error:" + res.status);
      });
    }
  });
}

// --- サポーター遷移用：#quest/supporter_raid/{内部ID}/{クエストID}/{末尾} を記憶 ---
// 末尾（例: 1/5/0/7）はクエスト種別ごとに違うため、通過時に覚えてクエストID単位で保存する
const SUPPORTER_RE = /^#quest\/supporter_raid\/(\d+)\/(\d+)\/(\d+(?:\/\d+)*)\/?$/;
const SUFFIX_STORE_KEY = "supporterSuffixByQuest";
let lastSupporter = null; // { raidInternalId, questId, suffix }
let suffixByQuest = {};
try {
  chrome.storage.local.get({ [SUFFIX_STORE_KEY]: {} }, (items) => {
    suffixByQuest = { ...(items?.[SUFFIX_STORE_KEY] || {}), ...suffixByQuest };
  });
} catch (_) {}

function trackSupporterHash() {
  const m = (location.hash || "").match(SUPPORTER_RE);
  if (!m) return;
  lastSupporter = { raidInternalId: m[1], questId: m[2], suffix: m[3] };
  if (suffixByQuest[m[2]] !== m[3]) {
    suffixByQuest[m[2]] = m[3];
    try { chrome.storage.local.set({ [SUFFIX_STORE_KEY]: suffixByQuest }); } catch (_) {}
  }
}

function resolveSupporterInfo(info) {
  const hashMatch = (location.hash || "").match(/^#raid_multi\/(\d+)/);
  const raidInternalId = (hashMatch ? hashMatch[1] : null) || info.raidInternalId || null;
  let questId = info.questId || null;
  let supporterSuffix = null;
  if (lastSupporter && raidInternalId && lastSupporter.raidInternalId === raidInternalId) {
    questId = lastSupporter.questId || questId;
    supporterSuffix = lastSupporter.suffix;
  }
  if (!supporterSuffix && questId) supporterSuffix = suffixByQuest[questId] || null;
  return { raidInternalId, questId, supporterSuffix };
}

// --- サポーター選択画面に入った時点で流す（早期送信） ---
// この時点ではバトルID・HP・参戦者数は無い。ボス名はサーバー側でクエストIDから判別する。
// DBには保存されず、参戦（start.json）時の送信で正式な行に置き換わる。
const earlySentIds = new Set(); // 内部ID
let earlyFallbackTimer = null;

function sendEarly(detail) {
  const raidInternalId = detail?.raidInternalId;
  if (!raidInternalId || earlySentIds.has(raidInternalId)) return;

  // 同じ内部IDのURL情報（クエストID・末尾）で補う
  const fromHash =
    lastSupporter && lastSupporter.raidInternalId === raidInternalId ? lastSupporter : null;
  const questId = fromHash?.questId || detail.questId || null;
  if (!questId) return;

  earlySentIds.add(raidInternalId);
  if (earlyFallbackTimer) { clearTimeout(earlyFallbackTimer); earlyFallbackTimer = null; }

  // API は CORS 非対応の時期があるため background 経由で送る
  try {
    chrome.runtime.sendMessage({
      type: "GBF_SEND_EARLY",
      payload: {
        stage: "supporter",
        raidInternalId,
        questId,
        supporterSuffix: fromHash?.suffix || suffixByQuest[questId] || null,
        hpPercent: detail.hpPercent ?? null,
        memberCurrent: detail.memberCurrent ?? null,
        memberMax: detail.memberMax ?? null,
        raidName: detail.raidName ?? null,
      },
    });
  } catch (_) {}
}

// 画面のレスポンス（HP・人数入り）が届いたら即送信
window.addEventListener("message", (ev) => {
  const data = ev?.data;
  if (!data || data.__GBF_SUPPORTER_EVENT__ !== true) return;
  sendEarly(data.payload);
});

// レスポンスを拾えなかったときの保険：URLだけで送る
function sendEarlyOnSupporter() {
  const m = (location.hash || "").match(SUPPORTER_RE);
  if (!m) return;
  const [, raidInternalId, questId] = m;
  if (earlySentIds.has(raidInternalId)) return;
  if (earlyFallbackTimer) clearTimeout(earlyFallbackTimer);
  earlyFallbackTimer = setTimeout(() => {
    earlyFallbackTimer = null;
    sendEarly({ raidInternalId, questId });
  }, 1500);
}

// --- dedup ---
const sentIds = new Set();

// --- start.json イベント受信 → 直接fetch（失敗時はbackground fallback） ---
window.addEventListener("message", (ev) => {
  const data = ev?.data;
  if (!data || data.__GBF_START_EVENT__ !== true) return;

  const info = data.payload;
  if (!info?.raidId) return;

  const raidId = String(info.raidId);
  if (sentIds.has(raidId)) return;
  sentIds.add(raidId);

  const tReceived = performance.now();
  const tStart = typeof data.tStart === "number" ? data.tStart : null;
  const dt = tStart != null ? Math.round((tReceived - tStart) * 10) / 10 : null;
  console.log("[GBF Raid][cs] start.json event raidId=", raidId, "dt(ms)=", dt);

  const cfg = localCfg || DEFAULT_CFG;
  const apiBaseUrl = cfg.apiBaseUrl || "https://gbf-raid-id-relay.vercel.app";
  const groups = resolveGroups(cfg);
  const senderUserId = (cfg.userId || "").trim() || null;

  const supporterInfo = resolveSupporterInfo(info);

  const baseBody = {
    raidId,
    raidInternalId: supporterInfo.raidInternalId,
    questId: supporterInfo.questId,
    supporterSuffix: supporterInfo.supporterSuffix,
    // 早期送信済みなら、サーバーで抑制・ブロックされたときに打ち消してもらう
    earlySent: !!(supporterInfo.raidInternalId && earlySentIds.has(supporterInfo.raidInternalId)),
    bossName: info.bossName || null,
    battleName: null,
    hpPercent: info.hpPercent ?? null,
    hpValue: info.hpValue ?? null,
    senderUserId,
    memberCurrent: info.memberCurrent ?? null,
    memberMax: info.memberMax ?? null,
    member_current: info.memberCurrent ?? null,
    member_max: info.memberMax ?? null,
  };

  const endpoint = `${apiBaseUrl}/api/raids`;
  let allOk = true;
  let needRetry = false;
  const sendLegacy = () => Promise.all(groups.map((groupId) =>
    sendRaidDirect(endpoint, { groupId, ...baseBody }).catch((e) => {
      allOk = false;
      // 4xx（グループ不存在・非メンバー等）はリトライしても同じ結果なので再送しない
      const m = /^api_error:(\d+)$/.exec(String(e?.message || ""));
      const status = m ? Number(m[1]) : 0;
      if (!(status >= 400 && status < 500)) needRetry = true;
    })
  ));

  deliverRaid(usableRelaySession(relaySession, cfg), baseBody, sendLegacy).then(() => {
    if (!allOk && !needRetry) {
      console.warn("[GBF Raid][cs] 送信先グループの設定を確認してください（存在しない／参加していないグループがあります）");
      return;
    }
    if (allOk) {
      // burst poll 重複防止通知
      try { chrome.runtime.sendMessage({ type: "GBF_MARK_SENT", raidId }); } catch (_) {}
    } else {
      // 直接fetch失敗 → background経由でリトライ
      console.warn("[GBF Raid][cs] direct fetch failed, retrying via background");
      try {
        chrome.runtime.sendMessage({
          type: "GBF_SEND_RAID",
          payload: { ...info, ...supporterInfo, earlySent: baseBody.earlySent },
        });
      } catch (_) {}
    }
  });
});

// --- #quest/supporter_raid/ 到達時にAPIをプレウォーム（Vercelコールドスタート対策） ---
function preWarmApi() {
  const h = location.hash || "";
  if (!h.startsWith("#quest/supporter_raid/")) return;
  try {
    chrome.runtime.sendMessage({ type: "GBF_PREWARM" });
  } catch (e) {}
}

// --- hash change 時のバーストポール（フォールバック、イベント失敗時保険） ---
function burstPollOnRaidMulti() {
  const h = location.hash || "";
  if (!h.startsWith("#raid_multi/")) return;

  let tries = 0;
  const maxTries = 20; // 20 * 50ms = 1.0s

  const tick = () => {
    tries++;
    try {
      chrome.runtime.sendMessage({ type: "GBF_POLL_RAID" }, (res) => {
        if (chrome.runtime.lastError) return;
        if (res?.ok && !res?.skipped) return;
        if (tries < maxTries) setTimeout(tick, 50);
      });
    } catch (e) {}
  };
  tick();
}

window.addEventListener("hashchange", () => {
  refreshRelay();
  trackSupporterHash();
  sendEarlyOnSupporter();
  preWarmApi();
  burstPollOnRaidMulti();
});
trackSupporterHash();
// 初回ロード時は設定の読み込みを待ってから
setTimeout(sendEarlyOnSupporter, 300);
preWarmApi();
burstPollOnRaidMulti();

// injected.js は manifest の world:"MAIN" コンテンツスクリプトとして登録済み（CSP 回避・確実）
