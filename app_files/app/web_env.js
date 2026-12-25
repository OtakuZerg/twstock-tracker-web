"use strict";

/*
 * Web environment (v25)
 * 讓 app.html 不靠 Chrome 外掛也能跑：用網頁版的實作補上外掛的「抓資料」和「存資料」兩個功能，其他程式完全共用。
 * 在外掛裡（有 chrome.runtime.id）這支程式什麼都不做。
 * 資料路線：網站上的官方開放資料 → 對方允許時直接讀 → 使用者自己的私人中繼（有設定才用）。
 */
(() => {
  if (globalThis.chrome?.runtime?.id) return;
  const Feed = globalThis.TwStockWebFeed;
  const Relay = globalThis.TwStockRelay;
  const BASE = "data/app/";
  const PREFIX = "twstock-phone:";
  const PROBE_KEY = "mis-probe";
  const MINUTE = 60 * 1000;
  const DAY = 24 * 60 * MINUTE;
  const seen = { manifest: null, manifestAt: 0, urls: new Map(), quoteFrom: "", relayYahooUntil: 0, relayError: "" };

  /* ---------- Storage 儲存（取代 chrome.storage.local） ---------- */

  const read = (key) => { try { return JSON.parse(localStorage.getItem(PREFIX + key) ?? "null") ?? undefined; } catch (_) { return undefined; } };
  const write = (key, value) => localStorage.setItem(PREFIX + key, JSON.stringify(value));
  const store = {
    get(keys, callback) {
      const names = typeof keys === "string" ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys || {});
      const found = Object.fromEntries(names.map((name) => [name, read(name)]).filter(([, value]) => value !== undefined));
      if (callback) { queueMicrotask(() => callback(found)); return undefined; }
      return Promise.resolve(found);
    },
    set(values, callback) {
      // 存不進去（例如空間滿了）要讓呼叫端知道，不能當成已存
      const job = new Promise((resolve) => { Object.entries(values).forEach(([key, value]) => write(key, value)); resolve(); });
      if (!callback) return job;
      job.then(() => callback(), (error) => console.warn("storage write failed", error));
      return undefined;
    }
  };

  /* ---------- Published feed 網站上的資料檔 ---------- */

  async function getJson(name, options = {}) {
    const response = await fetch(BASE + name, options);
    if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
    return response.json();
  }

  let manifestJob = null;
  async function manifest() {
    if (Date.now() - seen.manifestAt < (seen.manifest ? 5 : 1) * MINUTE) return seen.manifest;
    manifestJob ||= getJson("manifest.json", { cache: "no-store" }).then((value) => {
      seen.urls = new Map(Object.values(value.packs || {}).flatMap((pack) => pack.urls.map((url) => [url, pack.file])));
      seen.manifest = value;
    }, (error) => { console.warn("feed manifest unavailable", error?.message); }).finally(() => { seen.manifestAt = Date.now(); manifestJob = null; });
    await manifestJob;
    return seen.manifest;
  }

  // 同一包裡的表會接連被問到，先留一分鐘；之後放掉，手機記憶體才不會一直佔著
  const packs = new Map();
  function pack(file) {
    if (!packs.has(file)) {
      packs.set(file, getJson(file).catch((error) => { packs.delete(file); throw error; }));
      setTimeout(() => packs.delete(file), MINUTE);
    }
    return packs.get(file);
  }

  const asText = (body) => (typeof body === "string" ? body : JSON.stringify(body));

  const fromFeed = async (url) => asText((await pack(seen.urls.get(url))).items[url].body);

  /* ---------- Network 直接讀與私人中繼 ---------- */

  /*
   * 證交所會擋短時間內太多次的查詢，而且是一種表一種表地擋。
   * 全部請求排成一列：可以連續 5 次，之後每 2.5 秒一次；某一種表被擋時只有那一種停 40 秒，不一直重敲。
   */
  const PACE = 2500;
  const PAUSE = 40000;
  const twse = { tokens: 5, at: Date.now(), queue: [], busy: false, until: new Map() };
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  // 正在看的個股和大盤指數先問，全市場的表排後面；眼前要用的只算半次
  const URGENT = /\/(STOCK_DAY|MI_5MINS_HIST)$/;
  const twseTurn = (pathname) => new Promise((resolve) => {
    twse.queue.push({ resolve, urgent: URGENT.test(pathname) });
    runTwse();
  });
  async function runTwse() {
    if (twse.busy) return;
    twse.busy = true;
    while (twse.queue.length) {
      const cost = twse.queue.some((item) => item.urgent) ? 0.5 : 1;
      twse.tokens = Math.min(5, twse.tokens + (Date.now() - twse.at) / PACE);
      twse.at = Date.now();
      if (twse.tokens < cost) { await wait(Math.min(250, (cost - twse.tokens) * PACE + 5)); continue; } // 等的時候可能有更急的進來
      twse.tokens -= cost;
      const first = twse.queue.findIndex((item) => item.urgent);
      twse.queue.splice(Math.max(0, first), 1)[0].resolve();
    }
    twse.busy = false;
  }

  async function direct(url, options, timeoutMs) {
    if (!url.startsWith("https://www.twse.com.tw/")) return readOnce(url, options, timeoutMs);
    const { pathname } = new URL(url);
    while (Date.now() < (twse.until.get(pathname) || 0)) await wait(twse.until.get(pathname) - Date.now());
    await twseTurn(pathname);
    try {
      const text = await readOnce(url, options, timeoutMs);
      if (/^\s*</.test(text)) throw new TypeError("證交所暫時不回應");
      return text;
    } catch (error) {
      if (error instanceof TypeError && navigator.onLine) twse.until.set(pathname, Date.now() + PAUSE);
      throw error;
    }
  }

  async function readOnce(url, options, timeoutMs) {
    const response = await fetch(url, { credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store", signal: AbortSignal.timeout(timeoutMs), ...(options.method === "POST" ? { method: "POST", body: options.body } : {}) });
    const text = await response.text();
    if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
    return text;
  }

  const relay = () => read(Relay.KEY) || null;

  async function viaRelay(url, timeoutMs) {
    const result = await Relay.ask(relay(), { action: "fetch", url }, timeoutMs);
    if (result.status !== 200) throw Object.assign(new Error(`HTTP ${result.status}`), { status: result.status });
    return result.text;
  }

  /* ---------- Quotes 盤中價 ---------- */

  const isMis = (text) => { try { return Array.isArray(JSON.parse(text).msgArray); } catch (_) { return false; } };

  async function quoteByRelay(url) {
    if (Date.now() > seen.relayYahooUntil) {
      const text = await viaRelay(url, 12000).catch((error) => { seen.relayError = error?.message || String(error); return ""; });
      if (isMis(text)) { seen.quoteFrom = "證交所"; seen.relayError = ""; return text; }
      seen.relayYahooUntil = Date.now() + 30 * MINUTE; // 證交所不讓雲端讀時，半小時內直接用 Yahoo 股市
    }
    const rows = JSON.parse(await viaRelay(Feed.yahooListUrl(Feed.channelsOf(url).map(Feed.channelSymbol)), 12000));
    seen.quoteFrom = "Yahoo 股市";
    seen.relayError = "";
    return JSON.stringify(Feed.misFromYahoo(rows));
  }

  // 證交所沒有公開說明能不能從網頁直接讀；一天試一次，成功就一直用，失敗就不再打擾
  async function quoteDirect(url) {
    const probe = read(PROBE_KEY);
    if (probe && !probe.ok && Date.now() - probe.at < DAY) return "";
    try {
      const text = await direct(url, {}, 8000);
      if (!isMis(text)) throw new Error("沒有報價");
      write(PROBE_KEY, { ok: true, at: Date.now() });
      seen.quoteFrom = "證交所";
      return text;
    } catch (_) { write(PROBE_KEY, { ok: false, at: Date.now() }); return ""; }
  }

  async function quotes(url) {
    if (relay()) {
      try { return await quoteByRelay(url); } catch (error) { seen.relayError = error?.message || String(error); }
    }
    const text = await quoteDirect(url);
    if (text) return text;
    throw new Error(relay() ? seen.relayError : "手機上要看盤中價，請到「設定」接上即時價");
  }

  /* ---------- One entry 統一入口（取代外掛背景程式） ---------- */

  async function fetchText(message) {
    const url = String(message.url || "");
    const timeoutMs = Math.max(5000, Number(message.timeoutMs) || 25000);
    if (Feed.route(url) === "quote") return quotes(url);
    await manifest();
    const way = Feed.route(url, { feed: seen.urls.has(url), relay: Boolean(relay()) });
    if (way === "feed") return fromFeed(url);
    if (way === "direct") return direct(url, message, timeoutMs);
    if (way === "relay") return viaRelay(url, timeoutMs);
    throw new Error(Feed.RELAY.some((pattern) => pattern.test(url)) ? "手機瀏覽器讀不到這個網站，接上即時價中繼後就能讀" : "網站上的資料檔現在讀不到");
  }

  const chrome = globalThis.chrome || {};
  chrome.storage = { local: store };
  chrome.runtime = {
    getURL: (path) => path,
    sendMessage(message, callback = () => {}) {
      if (message?.type !== "fetch-text") { queueMicrotask(() => callback({ ok: true })); return; }
      fetchText(message).then((text) => callback({ ok: true, text }), (error) => callback({ ok: false, error: error?.name === "TimeoutError" ? "請求逾時" : error?.message || String(error), status: error?.status || null }));
    }
  };
  globalThis.chrome = chrome;

  globalThis.TwStockWebEnv = {
    quoteSource: () => seen.quoteFrom,
    canQuote: () => Boolean(relay() || read(PROBE_KEY)?.ok),
    hasRelay: () => Boolean(relay()),
    feed: manifest,
    status: () => ({ quoteFrom: seen.quoteFrom, relayError: seen.relayError, direct: read(PROBE_KEY) || null })
  };

  // 手機瀏覽器空間不足時會清資料，先請它保留；加入主畫面後通常會同意
  navigator.storage?.persist?.().catch(() => false);
  if ("serviceWorker" in navigator && /^https?:$/.test(location.protocol)) navigator.serviceWorker.register("service-worker.js").catch((error) => console.warn("offline mode unavailable", error?.message));
})();
