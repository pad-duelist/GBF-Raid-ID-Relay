(() => {
  "use strict";

  if (window.__GBF_HOOK_V3__) return;
  window.__GBF_HOOK_V3__ = true;

  function isStartJsonUrl(url) {
    if (!url) return false;
    const s = String(url);
    return s.includes("/rest/raid/start.json") || s.includes("/rest/multiraid/start.json");
  }

  function extractPayload(obj) {
    if (!obj) return null;
    const raidId = obj.twitter?.battle_id ? String(obj.twitter.battle_id) : "";
    if (!raidId) return null;

    const p0 = obj.boss?.param?.[0] || null;
    let bossName = null, hpPercent = null, hpValue = null;

    if (p0) {
      const hp = Number(p0.hp);
      const hpmax = Number(p0.hpmax);
      if (hpmax > 0 && !isNaN(hp) && !isNaN(hpmax)) {
        hpValue = hp;
        hpPercent = Math.round((hp / hpmax * 100) * 10) / 10;
      }
      bossName = p0.name?.ja || p0.name?.en || null;
    }

    const memberCurrent = obj.fellow != null ? Number(obj.fellow) : null;
    const memberMax = obj.limit_number != null ? Number(obj.limit_number) : null;

    // サポーター遷移用：内部レイドID / クエストID
    const raidInternalId = obj.raid_id != null ? String(obj.raid_id) : null;
    const questId = obj.quest_id != null ? String(obj.quest_id) : null;

    return { raidId, bossName, hpPercent, hpValue, memberCurrent, memberMax,
             member_current: memberCurrent, member_max: memberMax,
             raidInternalId, questId };
  }

  function emit(payload) {
    window.postMessage({ __GBF_START_EVENT__: true, tStart: performance.now(), payload }, "*");
  }

  // --- サポーター選択画面（/quest/content/supporter_raid/{内部ID}/...） ---
  // バトルIDは含まれないが、クエストID・HPゲージ・参戦人数が取れる
  function isSupporterContentUrl(url) {
    return !!url && String(url).includes("/quest/content/supporter_raid/");
  }

  function extractSupporter(url, obj) {
    const m = String(url).match(/\/quest\/content\/supporter_raid\/(\d+)/);
    if (!m || !obj || typeof obj.data !== "string") return null;
    let html = "";
    try { html = decodeURIComponent(obj.data); } catch (_) { return null; }

    const pick = (re) => { const r = html.match(re); return r ? r : null; };
    const q = pick(/data-quest-id="(\d+)"/);
    const hp = pick(/prt-raid-gauge-inner"\s+style="width:\s*(\d+(?:\.\d+)?)%/);
    const mem = pick(/prt-flees-in">\s*(\d+)\s*\/\s*(\d+)\s*</);
    const name = pick(/txt-raid-name">([^<]*)</);
    const enemy = pick(/class="img-enemy"[^>]*alt="(\d+)"/);

    return {
      raidInternalId: m[1],
      questId: q ? q[1] : null,
      hpPercent: hp ? Number(hp[1]) : null,
      memberCurrent: mem ? Number(mem[1]) : null,
      memberMax: mem ? Number(mem[2]) : null,
      raidName: name ? name[1].trim() : null,
      enemyId: enemy ? enemy[1] : null,
    };
  }

  function emitSupporter(url, obj) {
    const payload = extractSupporter(url, obj);
    if (payload) window.postMessage({ __GBF_SUPPORTER_EVENT__: true, payload }, "*");
  }

  // fetch hook
  const origFetch = window.fetch;
  window.fetch = function patchedFetch(input, init) {
    const url = typeof input === "string" ? input : (input?.url ?? "");
    const p = origFetch.apply(this, arguments);
    if (isStartJsonUrl(url)) {
      p.then((res) => {
        res.clone().json().then((j) => {
          const payload = extractPayload(j);
          if (payload) emit(payload);
        }).catch(() => {});
      }).catch(() => {});
    } else if (isSupporterContentUrl(url)) {
      p.then((res) => {
        res.clone().json().then((j) => emitSupporter(url, j)).catch(() => {});
      }).catch(() => {});
    }
    return p;
  };

  // XHR hook
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function patchedOpen(method, url) {
    this.__gbf_url__ = url;
    return origOpen.apply(this, arguments);
  };

  XMLHttpRequest.prototype.send = function patchedSend() {
    if (isStartJsonUrl(this.__gbf_url__)) {
      this.addEventListener("load", () => {
        try {
          const j = JSON.parse(this.responseText);
          const payload = extractPayload(j);
          if (payload) emit(payload);
        } catch (_) {}
      }, { once: true });
    } else if (isSupporterContentUrl(this.__gbf_url__)) {
      const url = this.__gbf_url__;
      this.addEventListener("load", () => {
        try { emitSupporter(url, JSON.parse(this.responseText)); } catch (_) {}
      }, { once: true });
    }
    return origSend.apply(this, arguments);
  };
})();
