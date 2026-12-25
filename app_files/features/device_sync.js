"use strict";

/*
 * Device sync (v25)
 * 把持股、清單、交易計畫、筆記從電腦帶到手機（或帶回來）。資料只經過使用者自己的剪貼簿、檔案或私人中繼，不經過公開網站。
 * 打包、合併都是純函式；讀寫儲存由呼叫端負責。
 */
(function attachDeviceSync(globalScope) {
  const MARK = "TWSTOCK1.";
  const LEGACY_KEY = "tsmcTerafabStockRadarV1"; // 持股沿用舊版的儲存位置
  const PRIVATE_KEY = "twStockInsightPrivateV1";
  const PLAN_KEY = "twStockTradePlansV1";
  const isCode = (code) => /^\d{4,6}[A-Z]?$/.test(String(code || ""));
  const text = (value, limit) => String(value ?? "").slice(0, limit);

  /* ---------- Pack 打包 ---------- */

  // themes：題材成員，手機讀不到產業價值鏈平台時用。profiles、fundamentals、cache 比較大，只放進檔案
  function pack({ holdings = [], personal = {}, plans = {}, relay = null, themes = {}, profiles = null, fundamentals = null, cache = null }, now = new Date()) {
    return {
      v: 1, at: now.toISOString(), holdings: holdings.filter(isCode),
      groups: (personal.groups || []).map((group) => ({ name: group.name, stocks: (group.stocks || []).filter((stock) => isCode(stock.code)).map((stock) => [stock.code, stock.name || ""]) })),
      notes: personal.notes || {}, abLine: personal.abLine || "", plans,
      ...(relay?.url ? { relay: { url: relay.url, key: relay.key } } : {}), ...(Object.keys(themes).length ? { themes } : {}),
      ...(profiles ? { profiles } : {}), ...(fundamentals ? { fundamentals } : {}), ...(cache ? { cache } : {})
    };
  }

  // 貼進來的內容可能是別的東西，也可能被改過：逐欄檢查，只收認得的
  function clean(raw) {
    if (!raw || raw.v !== 1) throw new Error("這不是台股追蹤匯出的資料。");
    const record = (value) => (value && typeof value === "object" && !Array.isArray(value) ? value : {});
    const byCode = (value, shape) => Object.fromEntries(Object.entries(record(value)).filter(([code, item]) => isCode(code) && item && typeof item === "object").map(([code, item]) => [code, shape(item)]));
    const strings = (item, limit) => Object.fromEntries(Object.entries(item).filter(([key, value]) => /^\w{1,30}$/.test(key) && ["string", "number"].includes(typeof value)).map(([key, value]) => [key, typeof value === "number" ? value : text(value, limit)]));
    const relayUrl = /^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(raw.relay?.url || "") ? raw.relay.url : "";
    return {
      at: text(raw.at, 30), holdings: (Array.isArray(raw.holdings) ? raw.holdings : []).filter(isCode).slice(0, 500),
      groups: (Array.isArray(raw.groups) ? raw.groups : []).filter((group) => group?.name && Array.isArray(group.stocks)).slice(0, 60)
        .map((group) => ({ name: text(group.name, 20), stocks: group.stocks.filter((stock) => isCode(stock?.[0])).slice(0, 500).map(([code, name]) => ({ code, name: text(name, 20) })) })),
      notes: byCode(raw.notes, (item) => strings(item, 4000)), abLine: /^\w{0,20}$/.test(raw.abLine || "") ? raw.abLine || "" : "", plans: byCode(raw.plans, (item) => strings(item, 4000)),
      relay: relayUrl && raw.relay.key ? { url: relayUrl, key: text(raw.relay.key, 80) } : null,
      themes: Object.fromEntries(Object.entries(record(raw.themes)).filter(([id, codes]) => /^[0-9A-Z]{4}$/.test(id) && Array.isArray(codes)).map(([id, codes]) => [id, codes.filter(isCode).slice(0, 600)])),
      profiles: raw.profiles?.schema === 1 && raw.profiles.profiles ? raw.profiles : null,
      fundamentals: raw.fundamentals?.schema && raw.fundamentals.income ? raw.fundamentals : null,
      cache: Object.fromEntries(Object.entries(record(raw.cache)).filter(([key, value]) => (/^(industry|chain):[0-9A-Z]{4,7}$/.test(key) || (key === "flow:trend" && value?.days && typeof value.days === "object")) && Number.isFinite(value?.fetchedAt)))
    };
  }

  /* ---------- Merge 合併 ---------- */

  // 只增加或更新，不刪除：同名清單換成新的，同一檔的計畫留較新的那份，本機獨有的都保留
  function merge(local, incoming) {
    const groups = (local.personal?.groups || []).slice();
    incoming.groups.forEach((group) => {
      const at = groups.findIndex((item) => item.name === group.name);
      if (at >= 0) groups[at] = group;
      else groups.push(group);
    });
    const plans = { ...local.plans };
    let plansKept = 0;
    Object.entries(incoming.plans).forEach(([code, plan]) => {
      if (plans[code] && String(plans[code].at || "") > String(plan.at || "")) { plansKept += 1; return; }
      plans[code] = plan;
    });
    const notes = { ...local.personal?.notes };
    Object.entries(incoming.notes).forEach(([code, note]) => { notes[code] = { ...notes[code], ...Object.fromEntries(Object.entries(note).filter(([, value]) => value !== "")) }; });
    return {
      holdings: incoming.holdings.length ? incoming.holdings : local.holdings || [], personal: { ...local.personal, groups, notes, abLine: incoming.abLine || local.personal?.abLine || "" },
      plans, plansKept, relay: incoming.relay || local.relay || null
    };
  }

  const summary = (data) => [
    data.holdings.length ? `持股 ${data.holdings.length} 檔` : "", data.groups.length ? `清單 ${data.groups.length} 組` : "", Object.keys(data.plans).length ? `交易計畫 ${Object.keys(data.plans).length} 筆` : "",
    Object.keys(data.notes).length ? `筆記 ${Object.keys(data.notes).length} 檔` : "", data.relay ? "即時價中繼設定" : "", data.profiles ? `公司介紹 ${Object.keys(data.profiles.profiles).length} 家` : "", data.fundamentals ? "全市場歷史財報" : "", Object.keys(data.cache || {}).length ? "產業鏈" : ""
  ].filter(Boolean).join("、");

  /* ---------- Text code 可複製的文字 ---------- */

  const toBase64 = (bytes) => { let out = ""; bytes.forEach((byte) => { out += String.fromCharCode(byte); }); return btoa(out).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
  const fromBase64 = (value) => Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0));
  const through = async (bytes, stream) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());

  async function encode(data) {
    return MARK + toBase64(await through(new TextEncoder().encode(JSON.stringify(data)), new CompressionStream("deflate-raw")));
  }

  async function decode(value) {
    const trimmed = String(value || "").replace(/\s+/g, "");
    if (!trimmed) throw new Error("還沒有貼上內容。");
    if (trimmed.startsWith("{")) { try { return clean(JSON.parse(value)); } catch (error) { throw error instanceof SyntaxError ? new Error("內容不完整，請重新複製或重新存檔。") : error; } }
    if (!trimmed.startsWith(MARK)) throw new Error("這不是台股追蹤匯出的資料。");
    let raw;
    try { raw = JSON.parse(new TextDecoder().decode(await through(fromBase64(trimmed.slice(MARK.length)), new DecompressionStream("deflate-raw")))); } catch (_) { throw new Error("內容不完整，請重新複製一次。"); }
    return clean(raw);
  }

  globalScope.TwStockDeviceSync = { pack, clean, merge, summary, encode, decode, LEGACY_KEY, PRIVATE_KEY, PLAN_KEY };
})(typeof globalThis !== "undefined" ? globalThis : self);
