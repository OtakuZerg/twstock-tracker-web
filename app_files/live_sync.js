"use strict";

// ---------------------------------------------------------------------------
// v21 LiveSync：盤中自動報價 + 作戰首頁「速覽」資料模型（部署方式 B：GitHub Pages，無常駐伺服器）
//
// 1. 盤中（平日 08:30–13:45）每 60 秒自動直連證交所 MIS 抓持股、目前個股與加權 / 櫃買指數；
//    13:45–14:30 只在尚未取得 13:30 最終收盤時補抓；其餘時段不打 MIS，改用官方盤後資料。
//    - Extension：經背景 service worker（host permission）抓取。
//    - GitHub Pages Web：只允許 web_adapter.js 的 TwStockDirectQuoteFetch（MIS 單一端點、固定參數、不帶 cookie）。
//      手機瀏覽器能否直連受 MIS 的 CORS 政策影響，失敗時明示並退回 GitHub Actions 延遲快照，不假裝即時。
// 2. 開啟、回到前景、重新連線、視窗聚焦時補抓一次（iOS 背景不執行程式）。
// 3. 合併規則：只接受較新的報價；同日官方收盤（Tier 1 canonical）不被盤中價覆蓋；保留 source / asOf / marketAt。
// 4. 速覽模型：市場脈動、持股漲跌與提示、今日事件、風險雷達摘要、自選股強弱；由 trader_workspace_renderer 呈現。
// 依賴 main.js 的全域函式與 state（本檔在 main.js 之後載入）。所有內容為研究整理與風險提示，不是買賣建議。
// ---------------------------------------------------------------------------

(function initTwStockLiveSync(root) {
  if (typeof window === "undefined" || typeof document === "undefined") return;

  const VERSION = "live-sync-v21.0";
  const CONFIG = Object.freeze({
    intervalMs: 60 * 1000,              // 盤中輪詢間隔（Extension 與 Web 相同）
    resumeMinGapMs: 15 * 1000,          // 回到前景時，距上次成功超過 15 秒才補抓
    minAttemptGapMs: 4 * 1000,
    idleCheckMs: 5 * 60 * 1000,         // 非輪詢時段只重新評估排程，不打網路
    watchEveryMs: 10 * 60 * 1000,       // 自選股池每 10 分鐘補一輪（速覽「自選股強弱」用）
    watchLimit: 90,                     // 最多 3 批，避免手機一次送出大量請求
    batchSize: 30,                      // 與既有 QUOTE_BATCH_SIZE 相同；加上 2 個指數仍在 40 個代號上限內
    batchGapMs: 1200,
    requestTimeoutMs: 12 * 1000,
    persistEveryMs: 3 * 60 * 1000,
    marketRenderEveryMs: 5 * 60 * 1000,
    attemptLogLimit: 12,
    riskMemoMs: 60 * 1000
  });
  const BACKOFF_MS = Object.freeze({
    "cors-or-network": 10 * 60 * 1000,
    "rate-limit": 5 * 60 * 1000,
    empty: 5 * 60 * 1000,
    schema: 5 * 60 * 1000,
    http: 2 * 60 * 1000,
    timeout: 2 * 60 * 1000,
    "circuit-open": 5 * 60 * 1000,
    unavailable: 30 * 60 * 1000
  });
  const DIRECT_PREF_KEY = "twStockLiveDirectQuotes";

  const LIVE = {
    started: false,
    timer: null,
    nextAt: 0,
    inFlight: null,
    lastAttemptAt: 0,
    lastSuccessAt: 0,
    lastReason: "",
    lastError: "",
    lastErrorCategory: "",
    consecutiveFailures: 0,
    backoffUntil: 0,
    lastWatchAt: 0,
    lastPersistAt: 0,
    lastMarketRenderAt: 0,
    lastMisDateKey: "",
    lastMisTimeKey: "",
    indices: { taiex: null, otc: null },
    indicesObservedAt: "",
    attempts: [],
    updatedCount: 0,
    lastPlan: null
  };
  const riskMemo = { at: 0, model: null };
  const VIEW = { moversOpen: false }; // 使用者展開「自選股強弱」後，自動更新重畫時維持展開

  function core() {
    return root.TwMarketCore || null;
  }

  function isWeb() {
    return typeof isPublishedWebRuntime === "function" && isPublishedWebRuntime();
  }

  function directEnabled() {
    if (!isWeb()) return true;
    try {
      return window.localStorage?.getItem(DIRECT_PREF_KEY) !== "off";
    } catch (_) {
      return true;
    }
  }

  function setDirectEnabled(enabled) {
    try {
      if (enabled) window.localStorage?.removeItem(DIRECT_PREF_KEY);
      else window.localStorage?.setItem(DIRECT_PREF_KEY, "off");
    } catch (_) {}
    LIVE.backoffUntil = 0;
    LIVE.consecutiveFailures = 0;
    if (!enabled) {
      LIVE.lastError = "";
      LIVE.lastErrorCategory = "";
    }
  }

  function hhmm(value) {
    const ms = typeof value === "number" ? value : Date.parse(value || "");
    if (!Number.isFinite(ms) || !ms) return "";
    const c = core();
    return c ? c.timeKeyInTaipei(new Date(ms)).slice(0, 5) : new Date(ms).toISOString().slice(11, 16);
  }

  function dateKeyOf(value) {
    const c = core();
    return c ? c.normalizeDateKey(value) : String(value || "").slice(0, 10);
  }

  // ── Targets ───────────────────────────────────────────────────────────────
  function stockRef(entry) {
    if (!entry?.code) return null;
    const known = STOCK_MAP.get(entry.code);
    const stock = known ? { ...known, suffix: known.suffix || entry.suffix || "TW" } : { code: entry.code, suffix: entry.suffix || "TW", name: entry.name || entry.code };
    if (typeof quoteDisabledReason === "function" && quoteDisabledReason(stock)) return null;
    return stock;
  }

  function holdingEntries() {
    return (Array.isArray(state.holdings) ? state.holdings : []).filter((entry) => entry && entry.code);
  }

  function holdingCodeSet() {
    return new Set(holdingEntries().map((entry) => entry.code));
  }

  function priorityStocks() {
    const seen = new Set();
    const list = [];
    for (const entry of [...holdingEntries(), { code: state.selectedCode }]) {
      const stock = stockRef(entry);
      if (!stock || seen.has(stock.code)) continue;
      seen.add(stock.code);
      list.push(stock);
    }
    return list;
  }

  function watchStocks(excluded) {
    const pool = typeof quoteTrackableStocks === "function" ? quoteTrackableStocks(WATCHLIST) : WATCHLIST;
    return (pool || [])
      .filter((stock) => stock?.code && !excluded.has(stock.code))
      .map(stockRef)
      .filter(Boolean)
      .slice(0, CONFIG.watchLimit);
  }

  // ── Policy ────────────────────────────────────────────────────────────────
  function tradingInfo(now = new Date()) {
    return typeof expectedLatestTradingInfo === "function"
      ? expectedLatestTradingInfo(now)
      : { dateKey: core()?.twSession(now).latestSessionDateKey || "", holiday: false };
  }

  function pollPlan(now = new Date()) {
    const c = core();
    if (!c) return { poll: false, intervalMs: null, reason: "缺少行情核心模組" };
    const info = tradingInfo(now);
    const plan = c.quotePollPlan(now, {
      intervalMs: CONFIG.intervalMs,
      holiday: info.holiday,
      lastMisDateKey: LIVE.lastMisDateKey,
      lastMisTimeKey: LIVE.lastMisTimeKey
    });
    LIVE.lastPlan = plan;
    return plan;
  }

  function tradingDayEvidence() {
    const taiex = LIVE.indices.taiex;
    if (!taiex || !LIVE.indicesObservedAt) return null;
    return { indexDateKey: dateKeyOf(taiex.sourceDate), observedAt: LIVE.indicesObservedAt };
  }

  // ── Fetch ─────────────────────────────────────────────────────────────────
  function classifiedError(message, category, detail = {}) {
    const error = new Error(message);
    error.category = category;
    error.status = detail.status ?? null;
    error.bytes = detail.bytes ?? 0;
    error.durationMs = detail.durationMs ?? 0;
    return error;
  }

  async function fetchMisText(url) {
    const startedAt = Date.now();
    if (isWeb()) {
      const direct = root.TwStockDirectQuoteFetch;
      if (typeof direct !== "function") throw classifiedError("瀏覽器直連模組未載入", "unavailable");
      const result = await direct(url, { timeoutMs: CONFIG.requestTimeoutMs });
      if (!result?.ok) throw classifiedError(result?.error || "直連失敗", result?.category || "cors-or-network", result || {});
      return result;
    }
    try {
      const options = typeof providerRequestOptions === "function"
        ? providerRequestOptions("twse", { timeoutMs: CONFIG.requestTimeoutMs, retryLimit: 0, taskKey: "live-sync" })
        : { timeoutMs: CONFIG.requestTimeoutMs };
      const text = await fetchText(url, options);
      return { ok: true, status: 200, text, bytes: String(text || "").length, durationMs: Date.now() - startedAt };
    } catch (error) {
      const status = Number(error?.status) || null;
      const category = error?.code === "SOURCE_CIRCUIT_OPEN" || /暫停|circuit/i.test(String(error?.message || ""))
        ? "circuit-open"
        : status === 403 || status === 429 ? "rate-limit"
          : status ? "http"
            : /逾時|timeout/i.test(String(error?.message || "")) ? "timeout" : "cors-or-network";
      throw classifiedError(error?.message || String(error), category, { status, durationMs: Date.now() - startedAt });
    }
  }

  // 錯誤文字不寫固定分鐘數：連續失敗時退避會加倍，實際重試時間由 retryText() 依 backoffUntil 顯示
  function errorMessageFor(category, fallback) {
    if (category === "cors-or-network") {
      if (typeof navigator !== "undefined" && navigator.onLine === false) return "目前離線，恢復連線後會自動補抓";
      return isWeb()
        ? "瀏覽器直連證交所 MIS 失敗（可能是 CORS 限制或網路），改用 GitHub Actions 延遲快照"
        : `證交所 MIS 連線失敗：${fallback}`;
    }
    if (category === "rate-limit") return "證交所 MIS 暫時拒絕（HTTP 403 / 429）";
    if (category === "empty") return "證交所 MIS 回傳 0 筆（可能需要 session 或暫無資料）";
    if (category === "schema") return "證交所 MIS 回應格式無法解析";
    if (category === "timeout") return "證交所 MIS 逾時";
    if (category === "circuit-open") return "證交所來源暫停中（連續失敗保護）";
    if (category === "unavailable") return fallback || "直連模組未載入";
    return `證交所 MIS 回應異常：${fallback}`;
  }

  // 只有在會自動輪詢的時段才顯示重試時間（週末 / 盤後不會自動重試，避免誤導）
  function retryText() {
    const plan = LIVE.lastPlan || pollPlan(new Date());
    return LIVE.backoffUntil > Date.now() && plan.poll ? `${hhmm(LIVE.backoffUntil)} 後自動重試` : "";
  }

  function errorWithRetry() {
    if (!LIVE.lastError) return "";
    const retry = retryText();
    return retry ? `${LIVE.lastError}；${retry}` : LIVE.lastError;
  }

  function recordAttempt(entry) {
    LIVE.attempts.unshift(entry);
    if (LIVE.attempts.length > CONFIG.attemptLogLimit) LIVE.attempts.length = CONFIG.attemptLogLimit;
  }

  // ── Merge ─────────────────────────────────────────────────────────────────
  function officialClose(quote) {
    return typeof isOfficialCloseQuote === "function" ? isOfficialCloseQuote(quote) : quote?.priceBasis === "close";
  }

  function quoteIsNewer(incoming, existing) {
    if (!incoming) return false;
    if (!existing) return true;
    const c = core();
    const incomingDate = dateKeyOf(incoming.sourceDate || incoming.asOf);
    const existingDate = dateKeyOf(existing.sourceDate || existing.asOf);
    if (incomingDate !== existingDate) return incomingDate > existingDate;
    if (officialClose(existing)) return false; // 同日官方收盤是 canonical，盤中價不覆蓋
    const incomingMs = c ? c.quoteMarketAtMs(incoming) : 0;
    const existingMs = c ? c.quoteMarketAtMs(existing) : 0;
    if (incomingMs && existingMs) {
      if (incomingMs !== existingMs) return incomingMs > existingMs;
      return toNumber(incoming.price) !== toNumber(existing.price) || Boolean(existing.trial) !== Boolean(incoming.trial);
    }
    return Boolean(incomingMs);
  }

  function normalizeRecord(quote) {
    const catalog = root.TwStockSourceCatalog;
    return catalog?.normalizeProvenance
      ? catalog.normalizeProvenance(quote, { fetchedAt: quote.fetchedAt || quote.capturedAt })
      : quote;
  }

  function applyQuotes(quotes) {
    const holdings = holdingCodeSet();
    const updated = [];
    for (const quote of quotes) {
      if (!quote?.code || (!STOCK_MAP.has(quote.code) && !holdings.has(quote.code))) continue;
      const existing = state.quotes[quote.code];
      if (!quoteIsNewer(quote, existing)) continue;
      const record = normalizeRecord(quote);
      const priceChanged = !existing || toNumber(existing.price) !== toNumber(record.price);
      state.quotes[quote.code] = record;
      if (state.errors) delete state.errors[quote.code];
      updated.push({ record, priceChanged });
    }
    if (!updated.length) return 0;
    if (typeof storeSnapshotsBatch === "function") storeSnapshotsBatch(updated.map((item) => item.record));
    for (const { record, priceChanged } of updated) {
      const stock = STOCK_MAP.get(record.code);
      if (stock && typeof injectQuoteAsKline === "function") injectQuoteAsKline(stock, record);
      if (priceChanged && Number.isFinite(record.price) && typeof checkPriceAlerts === "function") checkPriceAlerts(record.code, record.price);
    }
    LIVE.updatedCount += updated.length;
    state.lastUpdated = new Date().toISOString();
    return updated.length;
  }

  function appendIndexPoint(series, snapshot) {
    const c = core();
    const ms = Date.parse(snapshot?.marketAt || "") || (c ? c.quoteMarketAtMs(snapshot) : 0);
    const value = toNumber(snapshot?.value);
    const rows = Array.isArray(series) ? series.filter((point) => toNumber(point?.value) !== null) : [];
    if (!ms || value === null) return rows.slice(-120);
    const ts = Math.floor(ms / 1000);
    const dateKey = dateKeyOf(snapshot.sourceDate);
    const label = `${dateKey.slice(5).replace("-", "/")} ${hhmm(ms)}`;
    return [...rows.filter((point) => Number(point.ts) !== ts), { ts, date: label, time: label, value }]
      .sort((left, right) => Number(left.ts) - Number(right.ts))
      .slice(-120);
  }

  // 大盤卡片：直連 MIS（Tier 1）加權指數較新時覆蓋快照值；成交金額只在同一交易日沿用
  function overlayMarketDashboard(cacheInput) {
    const taiex = LIVE.indices.taiex;
    if (!taiex || taiex.value === null || taiex.value === undefined || typeof normalizeMarketDashboardCache !== "function") return cacheInput;
    const cache = normalizeMarketDashboardCache(cacheInput);
    const existing = cache.taiwan;
    const c = core();
    const momentOf = (snapshot) => Date.parse(snapshot?.marketAt || "")
      || (c ? c.quoteMarketAtMs({ sourceDate: dateKeyOf(snapshot?.sourceDate), sourceTime: String(snapshot?.sourceTime || snapshot?.sourceDate || "").match(/\d{1,2}:\d{2}(:\d{2})?/)?.[0] || "" }) : 0);
    const existingDate = dateKeyOf(existing?.sourceDate);
    const incomingDate = dateKeyOf(taiex.sourceDate);
    if (existing && existingDate && (existingDate > incomingDate || (existingDate === incomingDate && momentOf(existing) >= momentOf(taiex)))) return cache;
    const sameDay = Boolean(existing && existingDate === incomingDate);
    cache.taiwan = normalizeMarketIndexSnapshot({
      ...taiex,
      key: TAIWAN_MARKET_INDEX.key,
      label: TAIWAN_MARKET_INDEX.label,
      symbol: TAIWAN_MARKET_INDEX.symbol,
      turnover100m: sameDay ? existing.turnover100m : null,
      series: appendIndexPoint(sameDay ? existing.series : [], taiex),
      sourceLinks: existing?.sourceLinks || [],
      source: isWeb() ? "證交所 MIS 即時指數（瀏覽器直連）" : "證交所 MIS 即時指數（Extension 直連）",
      note: "盤中每分鐘由裝置直連證交所 MIS；成交金額只沿用同日官方統計，收盤後以 TWSE 官方收盤資料核對。"
    });
    return cache;
  }

  // 解析一段 MIS 回應並合併（網路層與 smoke fixture 共用）
  function ingestMisText(text, stocks, capturedAt = new Date().toISOString(), options = {}) {
    const c = core();
    if (!c) throw classifiedError("缺少行情核心模組", "unavailable");
    let payload;
    try {
      payload = c.parseMisPayload(text);
    } catch (error) {
      throw classifiedError(`MIS JSON 解析失敗：${error?.message || error}`, "schema");
    }
    if (!payload.rows.length) throw classifiedError("MIS 回傳 0 筆", "empty");
    const quotes = [...c.parseMisBatch(text, stocks, capturedAt).values()];
    let indices = {};
    if (options.includeIndices) {
      indices = c.parseMisIndices(text, capturedAt);
      if (indices.taiex) {
        LIVE.indices.taiex = indices.taiex;
        LIVE.indicesObservedAt = capturedAt;
      }
      if (indices.otc) LIVE.indices.otc = indices.otc;
    }
    const latest = [...quotes, ...Object.values(indices)]
      .filter((row) => row?.sourceDate)
      .sort((left, right) => (c.quoteMarketAtMs(right) || 0) - (c.quoteMarketAtMs(left) || 0))[0];
    if (latest) {
      LIVE.lastMisDateKey = dateKeyOf(latest.sourceDate);
      LIVE.lastMisTimeKey = String(latest.sourceTime || "");
    }
    const merged = applyQuotes(quotes);
    if (indices.taiex && typeof normalizeMarketDashboardCache === "function") {
      state.marketDashboardCache = overlayMarketDashboard(state.marketDashboardCache);
    }
    return { rows: payload.rows.length, parsed: quotes.length, merged, indices: Object.keys(indices) };
  }

  // ── Sync cycle ────────────────────────────────────────────────────────────
  async function runSync(reason) {
    const c = core();
    const priority = priorityStocks();
    const now = Date.now();
    const includeWatch = now - LIVE.lastWatchAt > CONFIG.watchEveryMs;
    const excluded = new Set(priority.map((stock) => stock.code));
    const list = includeWatch ? [...priority, ...watchStocks(excluded)] : priority;
    const batches = [];
    for (let index = 0; index < list.length; index += CONFIG.batchSize) batches.push(list.slice(index, index + CONFIG.batchSize));
    if (!batches.length) batches.push([]);
    let merged = 0;
    let parsed = 0;
    let indicesUpdated = false;
    let lastError = null;
    for (let index = 0; index < batches.length; index += 1) {
      const batch = batches[index];
      const keys = batch.map((stock) => c.misExchangeKey(stock)).filter(Boolean);
      if (index === 0) keys.unshift(...c.MIS_INDEX_KEYS.map((item) => item.misKey));
      if (!keys.length) continue;
      const capturedAt = new Date().toISOString();
      const startedAt = Date.now();
      const entry = { at: capturedAt, reason, channels: keys.length, status: null, bytes: 0, durationMs: 0, parsed: 0, merged: 0, error: "", category: "" };
      try {
        const response = await fetchMisText(c.misBatchUrl(keys));
        entry.status = response.status ?? 200;
        entry.bytes = response.bytes || String(response.text || "").length;
        entry.durationMs = response.durationMs || Date.now() - startedAt;
        const result = ingestMisText(response.text, batch, capturedAt, { includeIndices: index === 0 });
        entry.parsed = result.parsed;
        entry.merged = result.merged;
        parsed += result.parsed;
        merged += result.merged;
        if (result.indices.length) indicesUpdated = true;
      } catch (error) {
        entry.status = entry.status ?? error?.status ?? null;
        entry.bytes = entry.bytes || error?.bytes || 0;
        entry.durationMs = entry.durationMs || error?.durationMs || Date.now() - startedAt;
        entry.category = error?.category || "http";
        entry.error = String(error?.message || error).slice(0, 200);
        lastError = error;
      }
      recordAttempt(entry);
      // 第一批就是網路 / CORS / 限流失敗時，其餘批次也會失敗：直接停止，避免手機連續送出請求
      if (entry.error && index === 0 && ["cors-or-network", "rate-limit", "unavailable", "circuit-open", "timeout"].includes(entry.category)) break;
      if (index < batches.length - 1) await wait(CONFIG.batchGapMs);
    }
    if (includeWatch && !lastError) LIVE.lastWatchAt = now;
    return { ok: parsed > 0 || Boolean(LIVE.indices.taiex && !lastError), merged, parsed, indicesUpdated, error: lastError };
  }

  async function refresh(reason = "manual", options = {}) {
    if (LIVE.inFlight) return LIVE.inFlight;
    const c = core();
    if (!c) return false;
    const now = Date.now();
    const plan = pollPlan(new Date(now));
    if (!options.force) {
      if (!plan.poll) return false;
      if (isWeb() && !directEnabled()) return false;
      if (now < LIVE.backoffUntil) return false;
      if (now - LIVE.lastAttemptAt < CONFIG.minAttemptGapMs) return false;
    } else if (isWeb() && !directEnabled()) {
      return false;
    }
    LIVE.lastAttemptAt = now;
    LIVE.lastReason = reason;
    renderFreshnessBanner();
    LIVE.inFlight = (async () => {
      let ok = false;
      let dataChanged = false;
      try {
        const result = await runSync(reason);
        dataChanged = result.merged > 0 || result.indicesUpdated;
        ok = result.ok;
        if (ok) {
          LIVE.lastSuccessAt = Date.now();
          LIVE.consecutiveFailures = 0;
          LIVE.backoffUntil = 0;
          LIVE.lastError = result.error ? errorMessageFor(result.error.category, result.error.message) : "";
          LIVE.lastErrorCategory = result.error?.category || "";
          afterSuccess(result);
        } else if (result.error) {
          const category = result.error.category || "http";
          LIVE.consecutiveFailures += 1;
          LIVE.lastErrorCategory = category;
          LIVE.lastError = errorMessageFor(category, result.error.message);
          const offline = category === "cors-or-network" && typeof navigator !== "undefined" && navigator.onLine === false;
          const base = BACKOFF_MS[category] || BACKOFF_MS.http;
          LIVE.backoffUntil = offline ? 0 : Date.now() + Math.min(base * Math.pow(2, LIVE.consecutiveFailures - 1), 30 * 60 * 1000);
        }
      } catch (error) {
        LIVE.consecutiveFailures += 1;
        LIVE.lastErrorCategory = "internal";
        LIVE.lastError = `即時報價同步失敗：${error?.message || error}`;
        LIVE.backoffUntil = Date.now() + BACKOFF_MS.http;
      } finally {
        LIVE.inFlight = null;
        renderLiveViews({ dataChanged });
      }
      return ok;
    })();
    return LIVE.inFlight;
  }

  function afterSuccess(result) {
    const now = Date.now();
    if (now - LIVE.lastPersistAt > CONFIG.persistEveryMs && typeof persistStateSilently === "function") {
      LIVE.lastPersistAt = now;
      persistStateSilently("盤中即時報價");
    }
    const statusLine = document.getElementById("statusLine");
    if (statusLine && typeof setStatus === "function" && result.merged) {
      setStatus(`盤中報價 ${hhmm(now)} 已更新 ${result.merged} 檔（${isWeb() ? "瀏覽器直連證交所 MIS" : "Extension 直連證交所 MIS"}）`, "good");
    }
  }

  // 使用者正在操作作戰首頁的選單 / 輸入框時不整塊重畫（避免下拉選單被關閉），留待下一輪
  function deskInteractionActive() {
    const active = document.activeElement;
    const mount = document.getElementById("traderDeskContent");
    return Boolean(active && mount && mount.contains(active) && /^(SELECT|INPUT|TEXTAREA)$/.test(active.tagName));
  }

  // 只替換速覽區塊（狀態列、指數、持股漲跌），不動個股計畫與選單
  function refreshQuickLookOnly() {
    const node = document.querySelector("#traderDeskContent [data-trader-quicklook]");
    const renderer = root.TwStockTraderWorkspaceRenderer;
    if (!node || typeof renderer?.renderQuickLook !== "function") return false;
    const holder = document.createElement("div");
    holder.innerHTML = renderer.renderQuickLook(buildQuickLookModel());
    const next = holder.querySelector("[data-trader-quicklook]");
    if (!next) return false;
    node.replaceWith(next);
    return true;
  }

  // 同步後只重畫受影響的區塊：作戰首頁（報價有變才整塊重畫，否則只換速覽）、Hero、資料健康；
  // 大盤大面板（分段渲染、較重）只在指數資料真的變了且距上次至少 5 分鐘才重畫
  function renderLiveViews(options = {}) {
    try {
      if (typeof renderHero === "function") renderHero();
    } catch (_) {}
    renderFreshnessBanner();
    const tab = state.activeTab;
    if (tab === "market" && typeof renderSection === "function") {
      const interacting = deskInteractionActive();
      const quickOnly = interacting || options.dataChanged !== true;
      if ((!quickOnly || !refreshQuickLookOnly()) && !interacting) {
        renderSection("操盤首頁", renderTraderDesk, "traderDeskContent");
      }
      const now = Date.now();
      if (options.dataChanged === true && now - LIVE.lastMarketRenderAt > CONFIG.marketRenderEveryMs && typeof renderMarketDashboardTab === "function") {
        LIVE.lastMarketRenderAt = now;
        try {
          renderMarketDashboardTab({ preserveViewport: true });
        } catch (_) {}
      }
    } else if (tab === "help" && typeof renderSection === "function") {
      renderSection("即時報價同步", renderStatusPanel, "liveSyncStatusPanel");
    }
  }

  function schedule() {
    if (LIVE.timer) clearTimeout(LIVE.timer);
    const plan = pollPlan(new Date());
    const waitMs = plan.poll ? plan.intervalMs : CONFIG.idleCheckMs;
    LIVE.nextAt = Date.now() + waitMs;
    LIVE.timer = setTimeout(() => {
      if (document.visibilityState !== "hidden") refresh("排程");
      schedule();
    }, waitMs);
  }

  function onResume(reason) {
    if (Date.now() - LIVE.lastSuccessAt < CONFIG.resumeMinGapMs) return;
    if (reason === "網路恢復") LIVE.backoffUntil = 0;
    refresh(reason);
    schedule();
  }

  function start() {
    if (LIVE.started) return;
    LIVE.started = true;
    LIVE.lastMarketRenderAt = Date.now(); // 開啟時大盤已渲染一次，不在第一次同步後立刻重畫
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") onResume("回到前景");
    });
    window.addEventListener("pageshow", (event) => {
      if (event.persisted) onResume("重新顯示");
    });
    window.addEventListener("online", () => onResume("網路恢復"));
    window.addEventListener("focus", () => onResume("視窗聚焦"));
    refresh("開啟 App");
    schedule();
    renderFreshnessBanner();
  }

  // ── 速覽模型（純資料；trader_workspace_renderer 負責 escape 與版面）─────────────
  function toneOf(pct) {
    const value = toNumber(pct);
    if (value === null || value === 0) return "flat";
    return value > 0 ? "up" : "down";
  }

  function statusModel(now) {
    const c = core();
    const session = c ? c.twSession(now) : { label: "" };
    const info = tradingInfo(now);
    const plan = pollPlan(now);
    const web = isWeb();
    const enabled = directEnabled();
    const blocked = web && enabled && ["cors-or-network", "unavailable"].includes(LIVE.lastErrorCategory) && !LIVE.lastSuccessAt;
    const modeLabel = web
      ? (!enabled ? "盤中直連已關閉 · 使用 GitHub 延遲快照" : blocked ? "瀏覽器直連受阻 · 使用 GitHub 延遲快照" : "瀏覽器直連證交所 MIS")
      : "Extension 直連證交所 MIS";
    const backoff = LIVE.backoffUntil > Date.now();
    const scheduleText = plan.poll
      ? (web && !enabled ? "盤中直連已關閉" : backoff ? `自動更新暫停至 ${hhmm(LIVE.backoffUntil)}` : `每 ${Math.round(plan.intervalMs / 60000) >= 1 ? `${Math.round(plan.intervalMs / 60000)} 分鐘` : `${Math.round(plan.intervalMs / 1000)} 秒`}自動更新`)
      : plan.reason === session.label || plan.phase === "weekend" ? "平日 08:30 起盤中自動更新" : plan.reason;
    const delivery = state.marketDashboardCache?.delivery || null;
    const snapshotText = web
      ? `GitHub 快照 ${delivery?.generatedAt ? hhmm(delivery.generatedAt) : "待讀取"} · 盤後資料日 ${state.afterCloseSnapshotMeta?.asOf || "待補"}`
      : "";
    return {
      tone: LIVE.inFlight ? "busy" : LIVE.lastError && !LIVE.lastSuccessAt ? "error" : plan.poll && (!web || enabled) ? "live" : "idle",
      sessionLabel: `${session.label || ""}${info.holiday ? " · 今日推定休市" : ""}`,
      modeLabel,
      lastText: LIVE.lastSuccessAt ? `最後更新 ${hhmm(LIVE.lastSuccessAt)}` : "本次開啟尚未取得盤中報價",
      scheduleText,
      snapshotText,
      errorText: errorWithRetry(),
      canToggleDirect: web,
      directEnabled: enabled
    };
  }

  function tileModel(snapshot, options, expectedDate) {
    if (!snapshot || snapshot.value === null || snapshot.value === undefined) {
      return { key: options.key, label: options.label, valueText: "—", changeText: "", pctText: "", tone: "flat", metaText: options.missingText || "尚無資料", stale: false, missing: true, badge: null, title: "" };
    }
    const dateKey = dateKeyOf(snapshot.sourceDate || snapshot.asOf);
    const lag = options.staleCheck === false || !dateKey || !core() ? 0 : core().weekdaysBetween(dateKey, expectedDate) || 0;
    const digits = options.digits ?? 2;
    const tier = String(snapshot.sourceTier || "").match(/Tier\s*(\d)/)?.[1];
    const timeText = String(snapshot.sourceDate || "").replace(/^\d{4}-/, "").slice(0, 11) || hhmm(snapshot.fetchedAt);
    const cross = snapshot.crossCheck;
    const badge = cross?.status === "mismatch" || options.pendingReview
      ? { tone: "warn", label: "待複核", title: cross ? `${cross.source || "第二來源"} ${formatNumber(cross.otherValue, digits)}，差 ${cross.diffPct}%` : "來源數值不一致" }
      : cross?.status === "match"
        ? { tone: "good", label: "已核對", title: `${cross.source || "第二來源"} ${formatNumber(cross.otherValue, digits)}，差 ${cross.diffPct}%` }
        : null;
    return {
      key: options.key,
      label: options.label,
      valueText: formatNumber(snapshot.value, digits),
      changeText: formatSignedMetric(snapshot.change, digits),
      pctText: formatPct(snapshot.pct),
      tone: toneOf(snapshot.pct),
      metaText: `${timeText}${lag >= 1 ? " · 舊" : ""}${tier ? ` · T${tier}` : ""}`,
      stale: lag >= 1,
      missing: false,
      badge,
      title: [snapshot.source, snapshot.sourceTier, snapshot.note].filter(Boolean).join("｜")
    };
  }

  function marketTiles(now) {
    const cache = typeof normalizeMarketDashboardCache === "function" ? normalizeMarketDashboardCache(state.marketDashboardCache) : {};
    const expectedDate = tradingInfo(now).dateKey;
    const globalByKey = new Map((cache.global || []).map((item) => [item.key, item]));
    const taiexPending = (cache.errors || []).some((message) => /台股指數待複核/.test(String(message)));
    const futures = cache.taifexNight;
    return [
      tileModel(cache.taiwan, { key: "taiex", label: "加權指數", pendingReview: taiexPending }, expectedDate),
      tileModel(LIVE.indices.otc, { key: "otc", label: "櫃買指數", missingText: "盤中直連才有" }, expectedDate),
      tileModel(futures, { key: "txf", label: futures?.label?.includes("夜盤") || futures?.key?.includes("night") ? "台指期夜盤" : "台指期", digits: 0 }, expectedDate),
      tileModel(globalByKey.get("sox"), { key: "sox", label: "費城半導體", staleCheck: false }, expectedDate),
      tileModel(globalByKey.get("nasdaq"), { key: "nasdaq", label: "NASDAQ", staleCheck: false }, expectedDate),
      tileModel(globalByKey.get("sp500"), { key: "sp500", label: "S&P 500", staleCheck: false }, expectedDate)
    ];
  }

  function exDividendUpcoming(code, today, horizonDays = 10) {
    if (typeof normalizeExDividendCalendarState !== "function") return null;
    const rows = normalizeExDividendCalendarState(state.exDividendCalendar).rows || [];
    const limit = core()?.shiftDateKey(today, horizonDays) || today;
    return rows.filter((row) => row.code === code && row.date >= today && row.date <= limit).sort((a, b) => a.date.localeCompare(b.date))[0] || null;
  }

  function dispositionChip(code) {
    if (typeof dispositionRiskSignal !== "function") return null;
    try {
      const signal = dispositionRiskSignal(code);
      if (signal?.available && ["active", "officialCumulative", "attention"].includes(signal.level)) {
        return { tone: "warn", label: signal.shortLabel || signal.label, title: [signal.label, signal.source, signal.asOf].filter(Boolean).join("｜") };
      }
    } catch (_) {}
    return null;
  }

  function holdingChips(code, quote, info, today) {
    const chips = [];
    const price = toNumber(quote?.price);
    if (quote && price !== null && Number.isFinite(quote.limitUpPrice) && price >= quote.limitUpPrice) chips.push({ tone: "up", label: "漲停", title: `漲停價 ${quote.limitUpPrice}` });
    if (quote && price !== null && Number.isFinite(quote.limitDownPrice) && price <= quote.limitDownPrice) chips.push({ tone: "down", label: "跌停", title: `跌停價 ${quote.limitDownPrice}` });
    if (quote?.trial) chips.push({ tone: "warn", label: "試撮", title: "盤前試撮或收盤集合競價期間擷取，不是最終成交價" });
    if (quote?.priceBasis && !["trade", "close"].includes(quote.priceBasis)) {
      chips.push({ tone: "flat", label: quote.priceBasis === "ask" ? "委賣" : quote.priceBasis === "bid" ? "委買" : "昨收", title: quote.priceBasisLabel || "非成交價" });
    }
    if (quote && (quote.sourceConflict === true || quote.closeCheck?.status === "mismatch")) {
      const detail = quote.closeCheck ? `MIS ${quote.closeCheck.misPrice} ／ 官方收盤 ${quote.closeCheck.officialClose}` : "來源數值不一致";
      chips.push({ tone: "warn", label: "待複核", title: detail });
    }
    if (info.level === "prev-close") chips.push({ tone: "old", label: "前一交易日", title: info.detail || "" });
    else if (info.level === "stale") chips.push({ tone: "old", label: info.label, title: info.detail || "" });
    else if (info.level === "missing") chips.push({ tone: "old", label: "無報價", title: "" });
    const disposition = dispositionChip(code);
    if (disposition) chips.push(disposition);
    const exDiv = exDividendUpcoming(code, today);
    if (exDiv) {
      chips.push({ tone: "ex", label: `${exDiv.type || "除權息"} ${exDiv.date === today ? "今日" : exDiv.date.slice(5)}`, title: `${exDiv.type} ${exDiv.date}｜${exDiv.source || ""}` });
    }
    return chips;
  }

  const TODAY_LEVELS = new Set(["fresh", "fallback", "trial"]);

  function holdingsModel(now) {
    const today = dateKeyInTaipei(now);
    const entries = holdingEntries();
    if (!entries.length) return { summary: null, rows: [], emptyText: "尚未設定持股；可在「☰ 主題 / 股池」的目前持股加入。" };
    const rows = entries.map((entry) => {
      const stock = STOCK_MAP.get(entry.code) || entry;
      const quote = state.quotes?.[entry.code] || null;
      const info = quoteFreshnessInfo(quote, now);
      const pct = quote ? toNumber(quote.pct) : null;
      return { stock, quote, info, pct, today: Boolean(quote) && TODAY_LEVELS.has(info.level) };
    });
    const todayRows = rows.filter((row) => row.today && row.pct !== null);
    const up = todayRows.filter((row) => row.pct > 0).length;
    const down = todayRows.filter((row) => row.pct < 0).length;
    const avg = todayRows.length ? todayRows.reduce((sum, row) => sum + row.pct, 0) / todayRows.length : null;
    const latestMs = todayRows.map((row) => core()?.quoteMarketAtMs(row.quote) || 0).sort((a, b) => b - a)[0] || 0;
    rows.sort((left, right) => (Number(right.today) - Number(left.today)) || ((right.pct ?? -Infinity) - (left.pct ?? -Infinity)));
    return {
      summary: {
        up,
        down,
        flat: todayRows.length - up - down,
        avgText: avg === null ? "" : formatPct(avg),
        avgTone: toneOf(avg),
        freshText: `${todayRows.length}/${rows.length} 檔為今日報價${latestMs ? `，至 ${hhmm(latestMs)}` : ""}`
      },
      rows: rows.map(({ stock, quote, info, pct, today: isToday }) => ({
        code: stock.code,
        name: stock.name || "",
        priceText: quote ? formatNumber(quote.price, 2) : "—",
        pctText: pct === null ? "—" : formatPct(pct),
        changeText: pct === null ? "" : formatChangeValue(quoteChangeValue(quote)),
        tone: isToday ? toneOf(pct) : "flat",
        stale: !isToday,
        chips: holdingChips(stock.code, quote, info, today)
      })),
      emptyText: ""
    };
  }

  function eventsModel(now) {
    const today = dateKeyInTaipei(now);
    const items = [];
    try {
      const settlement = taiexFuturesSettlementInfo(now);
      if (settlement.daysUntil !== null && settlement.daysUntil <= 5) {
        items.push({ tone: settlement.daysUntil <= 1 ? "warn" : "flat", text: `${settlement.title}：${settlement.dateKey}`, source: settlement.source });
      }
    } catch (_) {}
    const holdings = holdingCodeSet();
    const exState = typeof normalizeExDividendCalendarState === "function" ? normalizeExDividendCalendarState(state.exDividendCalendar) : { rows: [], fetchedAt: null };
    const limit = core()?.shiftDateKey(today, 10) || today;
    exState.rows
      .filter((row) => row.date >= today && row.date <= limit && (holdings.has(row.code) || row.tracked))
      .sort((a, b) => a.date.localeCompare(b.date) || Number(holdings.has(b.code)) - Number(holdings.has(a.code)))
      .slice(0, 6)
      .forEach((row) => items.push({
        tone: holdings.has(row.code) ? "warn" : "flat",
        text: `${row.date.slice(5)} ${row.code} ${row.name} ${row.type}${row.cashDividend ? ` 現金 ${formatNumber(row.cashDividend, 2)}` : ""}${holdings.has(row.code) ? "（持股）" : ""}`,
        source: row.source
      }));
    holdingEntries().forEach((entry) => {
      const chip = dispositionChip(entry.code);
      if (chip) items.push({ tone: "warn", text: `${entry.code} ${entry.name || ""}：${chip.label}`, source: chip.title });
    });
    if (Number(today.slice(8, 10)) <= 10) items.push({ tone: "flat", text: "月營收公告期（每月 10 日前）：持股最新月營收可到「個股營收」核對", source: "MOPS 公告規則" });
    return {
      items,
      note: exState.fetchedAt ? `除權息資料 ${formatDateTime(exState.fetchedAt)}` : "除權息日曆尚未更新",
      emptyText: "近 10 日沒有持股 / 追蹤股的除權息、處置或結算事件。"
    };
  }

  function riskModel() {
    if (riskMemo.model && Date.now() - riskMemo.at < CONFIG.riskMemoMs) return riskMemo.model;
    let model;
    try {
      const risk = buildMarketCrashRiskScore();
      const freshness = marketCrashRiskFreshness(risk);
      const decision = marketCrashRiskDecisionState(risk, freshness);
      // 覆蓋率不足時分數沒有意義（例如只剩兩個因子卻算出高分）：只顯示「資料不足」，不顯示數字
      const scoreAllowed = !["不採信", "不採信舊快取"].includes(decision.label) && (Boolean(risk.override) || Number(risk.coverage) >= 45);
      model = {
        tone: scoreAllowed ? (risk.level?.tone === "danger" ? "danger" : risk.level?.tone === "warn" ? "warn" : "flat") : "flat",
        label: scoreAllowed ? (risk.level?.label || "") : "資料不足",
        scoreText: scoreAllowed ? formatNumber(risk.score, 0) : "",
        headline: scoreAllowed ? (risk.level?.headline || "") : (decision.headline || "先補齊雷達資料再判讀"),
        coverageText: `資料覆蓋 ${formatNumber(risk.coverage, 0)}%`,
        freshnessText: `${freshness.label} · 採信：${decision.label}`
      };
    } catch (error) {
      model = { tone: "flat", label: "暫無法計算", scoreText: "", headline: String(error?.message || error).slice(0, 120), coverageText: "", freshnessText: "" };
    }
    riskMemo.at = Date.now();
    riskMemo.model = model;
    return model;
  }

  function moversModel(now) {
    const c = core();
    if (!c) return { up: [], down: [], note: "", emptyText: "缺少行情核心模組" };
    const holdings = holdingCodeSet();
    const session = c.twSession(now);
    const tradingDateKey = tradingInfo(now).dateKey;
    const rows = Object.values(state.quotes || {}).filter((quote) => {
      if (!quote?.code || !STOCK_MAP.has(quote.code) || holdings.has(quote.code)) return false;
      if (typeof isEtfCode === "function" && isEtfCode(quote.code)) return false;
      if (toNumber(quote.pct) === null || quote.trial) return false;
      const level = c.quoteFreshness(quote, now, { session, tradingDateKey }).level;
      return level === "live" || level === "today";
    });
    if (rows.length < 6) {
      return { up: [], down: [], note: "", emptyText: `自選股池今日報價不足（${rows.length} 檔）；盤中直連每 10 分鐘補一輪，盤後以官方收盤快照更新。` };
    }
    const sorted = [...rows].sort((a, b) => toNumber(b.pct) - toNumber(a.pct));
    const item = (quote) => ({ code: quote.code, name: STOCK_MAP.get(quote.code)?.name || quote.name || "", pctText: formatQuoteMove(quote), tone: toneOf(quote.pct) });
    return {
      up: sorted.slice(0, 5).map(item),
      down: sorted.slice(-5).reverse().map(item),
      note: `範圍：研究股池今日有報價的 ${rows.length} 檔（不含持股與 ETF）。`,
      emptyText: ""
    };
  }

  function futuresBasisText() {
    const cache = typeof normalizeMarketDashboardCache === "function" ? normalizeMarketDashboardCache(state.marketDashboardCache) : {};
    const taiex = cache.taiwan;
    const futures = cache.taifexNight;
    if (!taiex || !futures || String(futures.key || "").includes("night")) return "";
    if (dateKeyOf(taiex.sourceDate) !== dateKeyOf(futures.sourceDate)) return "";
    const basis = toNumber(futures.value) - toNumber(taiex.value);
    return Number.isFinite(basis) ? `期現價差 ${formatSignedMetric(basis, 0)} 點（${basis >= 0 ? "正價差" : "逆價差"}）` : "";
  }

  function buildQuickLookModel() {
    const now = new Date();
    return {
      status: statusModel(now),
      tiles: marketTiles(now),
      basisText: futuresBasisText(),
      holdings: holdingsModel(now),
      events: eventsModel(now),
      risk: riskModel(),
      movers: { ...moversModel(now), open: VIEW.moversOpen },
      disclaimer: isWeb()
        ? "盤中報價由這台裝置直連證交所 MIS（Tier 1）；大盤 / 夜盤 / 美股與盤後六域資料來自 GitHub Actions 延遲快照。滑過數字可看來源與時間；內容為研究整理與風險提示，不是買賣建議。"
        : "盤中報價由 Extension 直連證交所 MIS（Tier 1）；美股與夜盤依既有來源更新。滑過數字可看來源與時間；內容為研究整理與風險提示，不是買賣建議。"
    };
  }

  // ── 全頁資料新鮮度提示 ─────────────────────────────────────────────────────
  function freshnessSummary(now = new Date()) {
    let stale = 0;
    let prevClose = 0;
    let missing = 0;
    let oldest = null;
    const entries = holdingEntries();
    for (const entry of entries) {
      const quote = state.quotes?.[entry.code];
      const info = quoteFreshnessInfo(quote, now);
      if (info.level === "missing") missing += 1;
      else if (info.level === "prev-close") prevClose += 1;
      else if (info.level === "stale") {
        stale += 1;
        if (!oldest || String(info.sourceDate || "") < String(oldest.sourceDate || "")) oldest = info;
      }
    }
    return { total: entries.length, stale, prevClose, missing, oldest };
  }

  function renderFreshnessBanner() {
    const mount = document.getElementById("freshnessBanner");
    if (!mount) return;
    const summary = freshnessSummary();
    const plan = LIVE.lastPlan || pollPlan(new Date());
    const parts = [];
    if (summary.stale || summary.missing) {
      parts.push(summary.stale
        ? `⚠ ${summary.stale}/${summary.total} 檔持股報價落後（最舊 ${summary.oldest?.sourceDate || "?"}，${summary.oldest?.label || "日期待核對"}）`
        : `⚠ ${summary.missing} 檔持股尚無報價`);
    } else if (summary.prevClose && plan.poll) {
      parts.push(`盤中尚無今日報價：${summary.prevClose}/${summary.total} 檔仍是前一交易日收盤`);
    }
    if (parts.length) {
      parts.push(LIVE.inFlight ? "正在自動更新…" : errorWithRetry() || (isWeb() && !directEnabled() ? "盤中直連已關閉，等待 GitHub 延遲快照" : "等待自動更新"));
    }
    if (!parts.length) {
      mount.hidden = true;
      mount.textContent = "";
      return;
    }
    mount.hidden = false;
    mount.className = "freshness-banner warn";
    const text = document.createElement("span");
    text.textContent = parts.join(" · ");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "ghost-btn";
    button.dataset.liveRefresh = "banner";
    button.textContent = "立即更新";
    mount.replaceChildren(text, button);
  }

  // ── 資料健康頁「即時報價同步」──────────────────────────────────────────────
  function renderStatusPanel() {
    const mount = document.getElementById("liveSyncStatusPanel");
    if (!mount) return;
    const now = new Date();
    const status = statusModel(now);
    const plan = LIVE.lastPlan || pollPlan(now);
    const info = tradingInfo(now);
    const web = isWeb();
    const holdings = holdingEntries();
    const closeChecks = holdings.map((entry) => state.quotes?.[entry.code]?.closeCheck).filter(Boolean);
    const mismatches = closeChecks.filter((check) => check.status === "mismatch");
    const integrity = typeof _publishedSnapshotIntegrity !== "undefined" ? _publishedSnapshotIntegrity : null;
    const attemptRows = LIVE.attempts.map((row) => `
      <tr>
        <td>${escapeHtml(hhmm(row.at))}</td>
        <td>${escapeHtml(row.reason)}</td>
        <td>${escapeHtml(String(row.channels))}</td>
        <td>${escapeHtml(row.status === null || row.status === undefined ? "—" : String(row.status))}</td>
        <td>${escapeHtml(formatNumber(row.bytes || 0, 0))}</td>
        <td>${escapeHtml(formatNumber(row.durationMs || 0, 0))}</td>
        <td>${escapeHtml(`${row.parsed}/${row.merged}`)}</td>
        <td class="${row.error ? "status-bad" : "status-good"}">${escapeHtml(row.error || "成功")}</td>
      </tr>`).join("");
    mount.innerHTML = `
      <section class="panel-lite live-sync-panel" data-live-sync-panel>
        <div class="section-head">
          <div>
            <h3>即時報價同步（盤中直連證交所 MIS）</h3>
            <p>${escapeHtml(status.modeLabel)}｜${escapeHtml(status.sessionLabel)}｜${escapeHtml(status.lastText)}｜${escapeHtml(plan.poll ? status.scheduleText : `目前不輪詢：${plan.reason}`)}</p>
          </div>
          <div class="link-row" style="margin-top:0;">
            <button type="button" class="secondary-btn" data-live-refresh="status">立即更新</button>
            ${web ? `<button type="button" class="ghost-btn" data-live-direct-toggle="${status.directEnabled ? "off" : "on"}">${status.directEnabled ? "關閉盤中直連" : "開啟盤中直連"}</button>` : ""}
          </div>
        </div>
        ${status.errorText ? `<div class="note-box live-sync-error">${escapeHtml(status.errorText)}</div>` : ""}
        <div class="kv-row"><span>最新交易日推定</span><strong>${escapeHtml(info.dateKey || "—")}${info.holiday ? `（今日推定休市：${escapeHtml(info.evidence || "")}）` : ""}</strong></div>
        <div class="kv-row"><span>最後一筆 MIS 時間</span><strong>${escapeHtml([LIVE.lastMisDateKey, LIVE.lastMisTimeKey].filter(Boolean).join(" ") || "尚無")}</strong></div>
        <div class="kv-row"><span>收盤核對（持股）</span><strong>${closeChecks.length ? `一致 ${closeChecks.length - mismatches.length}、待複核 ${mismatches.length}` : "收盤後官方快照送達時逐檔核對"}${mismatches.length ? `（${escapeHtml(mismatches.slice(0, 4).map((check) => `MIS ${check.misPrice} / 官方 ${check.officialClose}`).join("、"))}）` : ""}</strong></div>
        ${web ? `<div class="kv-row"><span>GitHub Actions 快照</span><strong>${escapeHtml(status.snapshotText)}${integrity?.status && integrity.status !== "not-checked" ? ` · 完整性 ${escapeHtml(integrity.status === "match" ? "sha256 相符" : integrity.status === "mismatch" ? "sha256 不符（下次重新下載）" : integrity.status === "not-provided" ? "未提供 sha256" : "未驗證")}` : ""}</strong></div>` : ""}
        ${attemptRows ? `
          <div class="table-wrap"><table class="live-sync-attempts">
            <thead><tr><th>時間</th><th>觸發</th><th>代號數</th><th>HTTP</th><th>位元組</th><th>毫秒</th><th>解析 / 合併</th><th>結果</th></tr></thead>
            <tbody>${attemptRows}</tbody>
          </table></div>` : `<p class="live-sync-muted">本次開啟尚未送出 MIS 請求（盤中 08:30–13:45 自動輪詢）。</p>`}
        <p class="live-sync-muted">${web
          ? "隱私：盤中直連只把持股、目前查看與自選股池的股號送到證交所 MIS 查價（不含成本、張數、筆記，不帶 cookie）；可隨時關閉。手機瀏覽器能否直連取決於 MIS 的 CORS 政策，失敗時會明示並改用 GitHub Actions 延遲快照。"
          : "Extension 經背景 service worker 直連（host permission），盤後資料仍由「收盤後同步」更新。"}</p>
      </section>
    `;
  }

  function heroChipHtml() {
    const status = statusModel(new Date());
    const tone = status.tone === "live" ? "good" : status.tone === "error" ? "warn" : "flat";
    const label = status.tone === "live"
      ? `盤中直連${LIVE.lastSuccessAt ? ` · ${hhmm(LIVE.lastSuccessAt)}` : ""}`
      : status.tone === "busy" ? "更新中…" : isWeb() ? "GitHub 延遲快照" : "收盤後研究";
    return `<span class="chip ${tone}" title="${escapeHtml([status.modeLabel, status.scheduleText, status.errorText].filter(Boolean).join("｜"))}">${escapeHtml(label)}</span>`;
  }

  // ── Events ────────────────────────────────────────────────────────────────
  function selectQuickLookStock(code) {
    if (!STOCK_MAP.has(code)) return;
    state.selectedCode = code;
    if (typeof persistStateSilently === "function") persistStateSilently("速覽選擇個股");
    if (typeof render === "function") render({ scope: "active" });
    window.requestAnimationFrame?.(() => {
      document.querySelector(".trader-desk-head")?.scrollIntoView({ block: "start", behavior: "smooth" });
    });
  }

  document.addEventListener("toggle", (event) => {
    if (event.target?.matches?.("details.quicklook-movers-block")) VIEW.moversOpen = event.target.open === true;
  }, true);

  document.addEventListener("click", (event) => {
    const refreshButton = event.target.closest("[data-live-refresh]");
    if (refreshButton) {
      riskMemo.at = 0;
      const plan = pollPlan(new Date());
      if (plan.poll || !isWeb()) refresh("手動", { force: true });
      if (isWeb() && typeof updateMarketDashboard === "function") {
        updateMarketDashboard(true).catch(() => {}).finally(() => renderLiveViews({ dataChanged: false }));
      }
      return;
    }
    const toggle = event.target.closest("[data-live-direct-toggle]");
    if (toggle) {
      setDirectEnabled(toggle.dataset.liveDirectToggle === "on");
      if (directEnabled()) refresh("開啟直連", { force: true });
      renderLiveViews({ dataChanged: false });
      return;
    }
    const row = event.target.closest("[data-quicklook-code]");
    if (row) {
      selectQuickLookStock(row.dataset.quicklookCode);
    }
  });

  root.TwStockLiveSync = Object.freeze({
    version: VERSION,
    config: CONFIG,
    start,
    refresh,
    pollPlan,
    directEnabled,
    setDirectEnabled,
    ingestMisText,
    quoteIsNewer,
    overlayMarketDashboard,
    tradingDayEvidence,
    buildQuickLookModel,
    renderFreshnessBanner,
    renderStatusPanel,
    heroChipHtml,
    snapshot() {
      return {
        started: LIVE.started,
        inFlight: Boolean(LIVE.inFlight),
        lastSuccessAt: LIVE.lastSuccessAt,
        lastError: LIVE.lastError,
        lastErrorCategory: LIVE.lastErrorCategory,
        backoffUntil: LIVE.backoffUntil,
        nextAt: LIVE.nextAt,
        lastMisDateKey: LIVE.lastMisDateKey,
        lastMisTimeKey: LIVE.lastMisTimeKey,
        indices: { taiex: LIVE.indices.taiex?.value ?? null, otc: LIVE.indices.otc?.value ?? null },
        attempts: LIVE.attempts.map((row) => ({ ...row })),
        updatedCount: LIVE.updatedCount,
        directEnabled: directEnabled()
      };
    },
    resetForTest() {
      LIVE.backoffUntil = 0;
      LIVE.consecutiveFailures = 0;
      LIVE.lastAttemptAt = 0;
      LIVE.lastError = "";
      LIVE.lastErrorCategory = "";
      LIVE.attempts = [];
      riskMemo.at = 0;
    }
  });

  const startWhenReady = () => {
    start();
  };
  if (window.__twstockReady) startWhenReady();
  else window.addEventListener("twstock:ready", startWhenReady, { once: true });
})(globalThis);
