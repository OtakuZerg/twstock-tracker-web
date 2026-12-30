"use strict";

/*
 * Stock insight controller (v22)
 * 個股透視與「我的追蹤」的資料抓取、快取與事件。只抓目前要看的股票，不再為了看一檔去更新整個清單。
 * 依賴 main.js 的 fetchText、state、STOCK_MAP 等全域名稱，因此在 main.js 之後載入。
 */
(function initStockInsightController(globalScope) {
  if (typeof document === "undefined") return;
  const I = globalScope.TwStockInsight;
  const R = globalScope.TwStockInsightRenderer;
  const cache = globalScope.TwStockCacheRepository;
  if (!I || !R) return;

  const HOUR = 3600 * 1000;
  const DAY = 24 * HOUR;
  const PREFIX = "insight:v1:";
  const PRIVATE_KEY = "twStockInsightPrivateV1"; // 自選群組與筆記：獨立保存，不進 state，也不會同步到 data/
  const FINMIND = "https://api.finmindtrade.com/api/v4/data";
  const isWeb = () => typeof isPublishedWebRuntime === "function" && isPublishedWebRuntime();

  const view = {
    code: "", compare: "", lens: {}, nodes: {}, bundles: new Map(), jobs: new Map(), market: null, marketJob: null, official: null, officialJob: null,
    chains: new Map(), open: new Set(), drawn: "", message: "",
    watchMode: "mine", watchClosed: new Set(), verdicts: {}, analyzing: false, stopRequested: false, watchProgress: ""
  };
  let personal = { groups: [], notes: {} };

  /* ---------- Storage 儲存 ---------- */

  async function cacheGet(key) {
    try { return await cache?.get(PREFIX + key); } catch (_) { return null; }
  }

  async function cacheSet(key, value) {
    try { await cache?.set(PREFIX + key, value); } catch (error) { console.warn("insight cache write failed", error); }
  }

  async function loadPersonal() {
    try {
      const stored = globalScope.chrome?.storage?.local
        ? (await chrome.storage.local.get(PRIVATE_KEY))[PRIVATE_KEY]
        : JSON.parse(localStorage.getItem(PRIVATE_KEY) || "null");
      if (stored) personal = { groups: Array.isArray(stored.groups) ? stored.groups : [], notes: stored.notes || {}, abLine: stored.abLine || "" };
    } catch (error) {
      console.warn("insight personal data read failed", error);
    }
  }

  async function savePersonal() {
    if (globalScope.chrome?.storage?.local) await chrome.storage.local.set({ [PRIVATE_KEY]: personal });
    else localStorage.setItem(PRIVATE_KEY, JSON.stringify(personal));
  }

  /* ---------- Dates 日期 ---------- */

  const taipei = (time = Date.now()) => new Date(time + 8 * HOUR).toISOString();
  const todayText = () => taipei().slice(0, 10);
  const stampText = (time) => (time ? taipei(time).slice(5, 16).replace("-", "/").replace("T", " ") : "");

  function yearsAgo(years, firstDay = false) {
    const today = todayText();
    return `${Number(today.slice(0, 4)) - years}${firstDay ? "-01-01" : today.slice(4)}`;
  }

  /* ---------- Data domains 資料種類 ---------- */

  const BALANCE_TYPES = new Set(["CashAndCashEquivalents", "Inventories", "AccountsReceivableNet", "TotalAssets", "Liabilities", "Equity", "EquityAttributableToOwnersOfParent",
    "ShorttermBorrowings", "ShortTermNotesAndBillsPayable", "LongtermBorrowings", "BondsPayable", "LongtermLiabilitiesCurrentPortion", "CurrentAssets", "CurrentLiabilities", "CurrentContractLiabilities", "OrdinaryShare"]);
  const CASH_TYPES = new Set(["CashFlowsFromOperatingActivities", "NetCashInflowFromOperatingActivities", "PropertyAndPlantAndEquipment", "Depreciation", "AmortizationExpense", "InterestExpense", "InventoryIncrease", "ReceivableIncrease"]);
  const FINANCIAL_TYPES = new Set(["Revenue", "GrossProfit", "OperatingIncome", "EquityAttributableToOwnersOfParent", "IncomeAfterTaxes", "IncomeAfterTax", "PreTaxIncome", "TAX", "NetInterestIncome", "EPS"]);
  const keep = (types) => (rows) => rows.filter((row) => types.has(row.type)).map(({ date, type, value }) => ({ date, type, value }));

  // 下一季還沒結束前，季報不會有新的一期，不必每天重抓；結束後才改成每天檢查
  function statementTtl(rows) {
    const last = rows[rows.length - 1]?.date;
    if (!last) return 12 * HOUR;
    return Date.now() - Date.parse(last) > 91 * DAY ? DAY : 14 * DAY;
  }

  const SCHEMA = { financials: 23, cashflows: 23, balances: 23, margins: 23, institutional: 26 }; // 26：法人從 60 天加長到一年，才看得出每月趨勢

  const DOMAINS = [
    { id: "financials", label: "季報損益", dataset: "TaiwanStockFinancialStatements", since: () => yearsAgo(5, true), trim: keep(FINANCIAL_TYPES), ttl: statementTtl, company: true },
    { id: "cashflows", label: "現金流量表", dataset: "TaiwanStockCashFlowsStatement", since: () => yearsAgo(4, true), trim: keep(CASH_TYPES), ttl: statementTtl, company: true },
    { id: "balances", label: "資產負債表", dataset: "TaiwanStockBalanceSheet", since: () => yearsAgo(4), trim: keep(BALANCE_TYPES), ttl: statementTtl, company: true },
    { id: "revenues", label: "月營收", dataset: "TaiwanStockMonthRevenue", since: () => yearsAgo(3, true), trim: (rows) => rows.map(({ date, revenue, revenue_month, revenue_year }) => ({ date, revenue, revenue_month, revenue_year })), ttl: () => 12 * HOUR, company: true },
    { id: "valuations", label: "本益比歷史", dataset: "TaiwanStockPER", since: () => yearsAgo(5), trim: (rows) => rows.map(({ date, PER, PBR }) => ({ date, PER, PBR })), ttl: () => 7 * DAY, company: true },
    { id: "dividends", label: "股利", dataset: "TaiwanStockDividend", since: () => yearsAgo(7), trim: (rows) => rows, ttl: () => 7 * DAY },
    { id: "institutional", label: "三大法人", dataset: "TaiwanStockInstitutionalInvestorsBuySell", since: () => yearsAgo(1), trim: (rows) => rows.filter((row) => row.buy || row.sell).map(({ date, name, buy, sell }) => ({ date, name, buy, sell })), ttl: () => 4 * HOUR, optional: true },
    { id: "margins", label: "融資融券", dataset: "TaiwanStockMarginPurchaseShortSale", since: () => yearsAgo(1), trim: (rows) => rows, ttl: () => 4 * HOUR, optional: true }
  ];

  async function getText(url, sourceKey, options = {}) {
    return fetchText(url, { sourceKey, timeoutMs: 25000, retryLimit: 0, bypassCircuit: true, concurrency: 6, maxResponseBytes: 8 * 1024 * 1024, taskKey: "stock-insight", ...options });
  }

  async function fetchFinMind(domain, code) {
    const params = new URLSearchParams({ dataset: domain.dataset, data_id: code, start_date: domain.since() });
    let text;
    try {
      text = await getText(`${FINMIND}?${params}`, "finmind", { expectedType: "json" });
    } catch (error) {
      const limited = Number(error?.status) === 402 || /\b402\b|upper limit/i.test(String(error?.message || ""));
      throw Object.assign(new Error(limited ? "FinMind 每小時免費額度已用完，約一小時後恢復" : `FinMind：${error?.message || error}`), { limited });
    }
    const parsed = I.parseFinMind(text);
    if (!parsed.ok) throw Object.assign(new Error(parsed.error), { limited: parsed.limited });
    return domain.trim(parsed.rows);
  }

  // 最後一道備援：交易所網站一次給一個月，13 個月才夠算年線；一次一張、中間停頓
  async function exchangePrices(code, market) {
    const [year, month] = todayText().split("-").map(Number);
    const texts = [];
    for (let back = 0; back < 13; back += 1) {
      const time = new Date(Date.UTC(year, month - 1 - back, 1));
      const y = time.getUTCFullYear();
      const m = String(time.getUTCMonth() + 1).padStart(2, "0");
      const url = market === "上櫃" ? `https://www.tpex.org.tw/www/zh-tw/afterTrading/tradingStock?code=${code}&date=${y}/${m}/01&response=json` : `https://www.twse.com.tw/rwd/zh/afterTrading/STOCK_DAY?date=${y}${m}01&stockNo=${code}&response=json`;
      try { texts.push(await getText(url, new URL(url).hostname, { expectedType: "json", timeoutMs: 40000 })); } catch (error) { if (!texts.length) throw error; break; }
      await new Promise((resolve) => setTimeout(resolve, 700));
    }
    const rows = I.parseExchangeDaily(texts, market);
    if (!rows.length) throw new Error("Yahoo、FinMind 與交易所都沒有日線");
    return rows;
  }

  // Fallback 備援：FinMind 未還原股價，再用分割表與股利表換算
  async function finmindPrices(code) {
    const load = (dataset, since) => fetchFinMind({ dataset, since: () => since, trim: (rows) => rows }, code);
    const [raw, splits, dividends] = await Promise.all([load("TaiwanStockPrice", yearsAgo(2)), load("TaiwanStockSplitPrice", yearsAgo(4)), load("TaiwanStockDividend", yearsAgo(4))]);
    const adjustments = [...I.parseSplits(splits), ...I.stockDividendAdjustments(dividends)];
    return { rows: I.parsePriceRows(raw, adjustments), adjustments };
  }

  async function fetchPrices(code) {
    const market = view.market?.closes?.[code]?.market || view.market?.revenues?.[code]?.market || STOCK_MAP.get(code)?.market || "";
    const suffixes = /上櫃/.test(market) || STOCK_MAP.get(code)?.suffix === "TWO" ? ["TWO", "TW"] : ["TW", "TWO"];
    let lastError = "";
    for (const suffix of suffixes) {
      try {
        const text = await getText(`https://query1.finance.yahoo.com/v8/finance/chart/${code}.${suffix}?range=2y&interval=1d&events=div%2Csplit`, "yahoo", { expectedType: "json" });
        const parsed = I.parseYahooChart(text);
        if (parsed.ok) return { rows: parsed.rows, adjustments: parsed.splits, source: "Yahoo Finance", fallback: false };
        lastError = parsed.error;
      } catch (error) { lastError = error?.message || String(error); }
    }
    const saved = await finmindPrices(code).catch(() => null);
    if (!saved) {
      const rows = await exchangePrices(code, /上櫃/.test(market) ? "上櫃" : "上市");
      return { rows, adjustments: [], source: /上櫃/.test(market) ? "櫃買中心個股日成交" : "證交所個股日成交", fallback: true, note: `${lastError}；價格未還原` };
    }
    if (!saved.rows.length) throw new Error(`Yahoo：${lastError}；FinMind 也沒有日線`);
    return { ...saved, source: "FinMind（Yahoo 失敗改用）", fallback: true, note: lastError };
  }

  /* ---------- Whole-market tables 全市場表 ---------- */

  async function loadMarket({ force = false } = {}) {
    if (view.marketJob) return view.marketJob;
    // 有幾張表沒抓到時，五分鐘後就再試，不必等滿四小時
    if (!force && view.market && Date.now() - view.market.fetchedAt < (view.market.failures.length ? HOUR / 12 : 4 * HOUR)) return view.market;
    view.marketJob = (async () => {
      const cached = await cacheGet("market");
      if (!force && cached && Date.now() - cached.fetchedAt < 4 * HOUR && !cached.failures?.length) { view.market = cached; return cached; }
      if (isWeb()) return null;
      const tables = [
        ["valuations", "證交所本益比", "https://openapi.twse.com.tw/v1/exchangeReport/BWIBBU_ALL", (text) => JSON.parse(text).map((row) => ({ code: row.Code, name: row.Name, date: "", pe: I.num(row.PEratio), pb: I.num(row.PBratio), dividendYield: I.num(row.DividendYield), rocDate: row.Date }))],
        ["valuations", "櫃買本益比", "https://www.tpex.org.tw/openapi/v1/tpex_mainboard_peratio_analysis", (text) => I.parseTpexValuationTable(text)],
        ["closes", "證交所收盤", "https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL", (text) => I.parseCloseTable(text, "上市")],
        ["closes", "櫃買收盤", "https://www.tpex.org.tw/openapi/v1/tpex_mainboard_quotes", (text) => I.parseCloseTable(text, "上櫃")],
        ["revenues", "上市月營收", "https://openapi.twse.com.tw/v1/opendata/t187ap05_L", (text) => { addFundamentals(JSON.parse(text), "revenue"); return I.parseRevenueJson(text, "上市"); }],
        ["revenues", "上櫃月營收", "https://mopsfin.twse.com.tw/opendata/t187ap05_O.csv", (text) => { addFundamentals(objects(I.parseCsv(text)), "revenue"); return I.parseRevenueCsv(text, "上櫃"); },
          ["https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap05_O", (text) => { addFundamentals(JSON.parse(text), "revenue"); return I.parseRevenueJson(text, "上櫃"); }]]
      ];
      const market = { fetchedAt: Date.now(), valuations: { ...cached?.valuations }, closes: { ...cached?.closes }, revenues: { ...cached?.revenues }, failures: [] };
      view.market = market; // 先到先用，慢的那幾張表不擋畫面
      const read = async (url, parse, timeoutMs) => {
        const rows = parse(await getText(url, new URL(url).hostname, { timeoutMs }));
        if (!rows.length) throw new Error("沒有資料列");
        return rows;
      };
      await Promise.all(tables.map(async ([kind, label, url, parse, backup]) => {
        try {
          const rows = await read(url, parse, 25000).catch((error) => { if (!backup) throw error; return read(backup[0], backup[1], 90000); });
          rows.forEach((row) => {
            if (row.rocDate) row.date = row.rocDate.replace(/^(\d{3})(\d{2})(\d{2})$/, (_, y, m, d) => `${Number(y) + 1911}-${m}-${d}`);
            market[kind][row.code] = row;
          });
        } catch (error) {
          market.failures.push(`${label}：${error?.message || error}`);
        }
      }));
      if (Object.keys(market.closes).length) await cacheSet("market", market);
      return market;
    })();
    try { return await view.marketJob; } finally { view.marketJob = null; }
  }

  /* ---------- Whole-market fundamentals 全市場財報 ---------- */

  const M = globalScope.TwStockMarketFundamentals;

  // 歷史隨外掛附上，之後每次讀到的最新一期都累積在本機；不逐檔查詢，也就沒有每小時次數上限
  async function loadFundamentals() {
    if (!M || isWeb()) return null;
    if (view.fundamentals) return view.fundamentals;
    view.fundamentalsJob ||= (async () => {
      const [bundled, recent] = await Promise.all([
        // 手機版的歷史財報由使用者自己帶進來，公開網站上沒有這個檔案
        (globalScope.TwStockWebEnv ? globalScope.TwStockCacheRepository.get("phone:fundamentals") : fetch("data/market_fundamentals.json").then((response) => (response.ok ? response.json() : null))).catch(() => null),
        cacheGet("fundamentals:recent")
      ]);
      view.recentFundamentals = M.merge(recent, view.recentFundamentals);
      view.fundamentals = M.merge(bundled, view.recentFundamentals);
      return view.fundamentals;
    })();
    return view.fundamentalsJob;
  }

  // 先併入另一個分頁剛存的再寫回，兩邊補到的都不會不見
  async function saveRecent() {
    view.recentFundamentals = M.merge((await cacheGet("fundamentals:recent")) || M.empty(), view.recentFundamentals);
    await cacheSet("fundamentals:recent", view.recentFundamentals);
  }

  async function addFundamentals(rows, kind) {
    if (!M || isWeb()) return;
    const store = M.parseOpenData(rows, kind);
    if (!Object.keys(store[kind]).length) return;
    await loadFundamentals();
    view.recentFundamentals = M.merge(view.recentFundamentals, store);
    view.fundamentals = M.merge(view.fundamentals, store);
    clearTimeout(view.fundamentalsTimer);
    view.fundamentalsTimer = setTimeout(saveRecent, 2000);
  }

  // 全市場表還沒有的公司或年度，用 FinMind 的單季資料加總補進同一份，並記下來源；官方表到了會蓋掉
  async function addQuarterly(code, rows) {
    const store = M?.fromQuarterly(rows, code);
    if (!store || isWeb() || !Object.keys(store.income).length) return;
    await loadFundamentals();
    view.recentFundamentals = M.merge(view.recentFundamentals, store);
    view.fundamentals = M.merge(view.fundamentals, store);
    clearTimeout(view.fundamentalsTimer);
    view.fundamentalsTimer = setTimeout(saveRecent, 2000);
  }

  // 清單只差財報就能分類時用：一檔一個請求，不抓其他七種資料
  async function loadIncome(code) {
    const domain = DOMAINS[0];
    const saved = view.bundles.get(code)?.parts?.financials;
    const rows = saved?.rows?.length && !saved.error ? saved.rows : await fetchFinMind(domain, code);
    await addQuarterly(code, rows);
    return rows.length;
  }

  // 隨附的歷史不完整時，在背景慢慢補：一張表涵蓋一個市場的所有公司，90 秒一張。
  // 網站回應阻擋頁就先停 10 分鐘，連續第二次就停一小時，不重試硬闖；補過的永久留在本機，下次接著做
  const BACKFILL_PAUSE = 90 * 1000;
  // 同時開兩個分頁時只有一個在補
  const backfillFundamentals = (onProgress = () => {}) => navigator.locks.request("twstock-fundamentals-backfill", { ifAvailable: true }, (lock) => (lock ? runBackfill(onProgress) : null));

  async function runBackfill(onProgress) {
    // 手機版的財報跟著網站更新，不自己去補歷史
    if (!M || isWeb() || globalScope.TwStockWebEnv || view.backfilling) return;
    view.backfilling = true;
    try {
      await loadFundamentals();
      const state = (await cacheGet("fundamentals:jobs")) || { done: [], pausedAt: 0 };
      const covered = (job) => state.done.includes(job.id) || (!job.foreign && Object.keys(view.fundamentals[job.kind][job.period] || {}).length > 1700); // 國內公司上市加上櫃約 1,750 家；-KY 是另一張表
      const jobs = M.downloads(todayText()).filter((job) => !covered(job));
      view.backfillLeft = jobs.length;
      if (Date.now() - state.pausedAt < HOUR) return;
      const wait = (time) => new Promise((resolve) => setTimeout(resolve, time));
      let refused = 0;
      while (jobs.length) {
        const job = jobs[0];
        try {
          const text = await getText(job.url, "mopsov.twse.com.tw", { encoding: job.encoding, expectedType: "html", timeoutMs: 60000, ...(job.body ? { method: "POST", body: job.body } : {}) });
          const rows = M.PARSERS[job.kind](text);
          if (Object.keys(rows).length < job.least) throw new Error("表格不完整");
          const store = { ...M.empty(), [job.kind]: { [job.period]: rows } };
          // 本機已有的（含較新的更正）優先
          view.recentFundamentals = M.merge(store, view.recentFundamentals);
          view.fundamentals = M.merge(store, view.fundamentals);
          state.done.push(job.id);
          await saveRecent();
          await cacheSet("fundamentals:jobs", state);
          jobs.shift();
          refused = 0;
          view.backfillLeft = jobs.length;
          onProgress(jobs.length);
          await wait(BACKFILL_PAUSE);
        } catch (error) {
          console.info("fundamentals backfill paused", job.id, error?.message);
          // 自己斷線不算被網站拒絕，一分鐘後從同一張表接著做
          if (error?.network && globalScope.TwStockNet?.down()) { await wait(60 * 1000); continue; }
          refused += 1;
          if (refused > 1) {
            state.pausedAt = Date.now();
            await cacheSet("fundamentals:jobs", state);
            return;
          }
          await wait(10 * 60 * 1000);
        }
      }
    } finally { view.backfilling = false; }
  }

  const objects = (rows) => { const [header, ...body] = rows; return header ? body.map((row) => Object.fromEntries(header.map((name, index) => [name, row[index]]))) : []; };

  // 分類只看近八季損益和最新一個月營收，個股頁的圖表才需要兩年月營收
  function sharedRows(code, wantMonths = 24) {
    const store = view.fundamentals;
    if (!store) return null;
    const { quarters, months, last } = M.coverage(store, code);
    if (quarters < 8 || months < wantMonths) return null;
    return { financials: M.financialRows(store, code), revenues: M.revenueRows(store, code), cashflows: M.cashRows(store, code), balances: M.balanceRows(store, code), last };
  }

  // Tier 1 cross-check 官方最新一季累計損益，用來核對 FinMind
  async function loadOfficial({ force = false } = {}) {
    if (view.officialJob) return view.officialJob;
    // 分頁開著好幾天也要換新：完整的隔天再查，有缺的一小時後再試
    const usable = (item) => !force && item?.shares && Date.now() - item.fetchedAt < (item.failures?.length ? HOUR : DAY);
    if (usable(view.official)) return view.official;
    view.officialJob = (async () => {
      const cached = await cacheGet("official");
      if (usable(cached)) { view.official = cached; return cached; }
      if (isWeb()) return null;
      const urls = [
        ...["ci", "fh", "basi", "bd", "ins"].map((kind) => `https://openapi.twse.com.tw/v1/opendata/t187ap06_L_${kind}`),
        ...["ci", "fh", "basi", "bd", "ins"].map((kind) => `https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap06_O_${kind}`)
      ];
      const result = { fetchedAt: Date.now(), rows: { ...cached?.rows }, shares: { ...cached?.shares }, failures: [] };
      await Promise.all(urls.map(async (url) => {
        try {
          const text = await getText(url, new URL(url).hostname, { timeoutMs: 60000 });
          I.parseOfficialIncome(text).forEach((row) => { result.rows[row.code] = row; });
          await addFundamentals(JSON.parse(text), "income");
        } catch (error) { result.failures.push(url); console.info("official income statement unavailable", url, error?.message); }
      }));
      await Promise.all(urls.map(async (url) => {
        const from = url.replace("t187ap06", "t187ap07");
        try { await addFundamentals(JSON.parse(await getText(from, new URL(from).hostname, { timeoutMs: 60000 })), "balance"); } catch (error) { result.failures.push(from); console.info("official balance sheet unavailable", from, error?.message); }
      }));
      // 已發行股數：算市值、企業價值與自由現金流殖利率
      await Promise.all(["https://openapi.twse.com.tw/v1/opendata/t187ap03_L", "https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap03_O"].map(async (url) => {
        try {
          JSON.parse(await getText(url, new URL(url).hostname, { timeoutMs: 60000 })).forEach((row) => {
            const shares = I.num(row["已發行普通股數或TDR原股發行股數"] ?? row.IssueShares);
            if (shares > 0) result.shares[row["公司代號"] || row.SecuritiesCompanyCode] = shares;
          });
        } catch (error) { result.failures.push(url); console.info("issued shares unavailable", url, error?.message); }
      }));
      view.official = result;
      if (Object.keys(result.rows).length) await cacheSet("official", result);
      return result;
    })();
    try { return await view.officialJob; } finally { view.officialJob = null; }
  }

  /* ---------- Company chain 產業價值鏈 ---------- */

  async function loadChain(code, { deep = true } = {}) {
    const memo = view.chains.get(code);
    if (memo && (memo.deep || !deep)) return memo;
    const key = `chain:${code}`;
    let base = await cacheGet(key);
    // 主要業務上次沒讀到的，隔天就再試；不讓一次斷線空白 30 天
    const age = base ? Date.now() - base.fetchedAt : Infinity;
    if (age > 30 * DAY || (!base.profile?.business && age > DAY)) {
      if (isWeb()) return base || null;
      const [chainHtml, profileHtml] = await Promise.all([
        getText(`https://ic.tpex.org.tw/company_chain.php?stk_code=${code}`, "ic.tpex.org.tw", { expectedType: "html" }).catch((error) => ({ error: error?.message || String(error) })),
        getText(`https://tw.stock.yahoo.com/quote/${code}/profile`, "yahoo-profile", { expectedType: "html" }).catch(() => "")
      ]);
      const profile = I.parseYahooProfile(profileHtml);
      base = {
        fetchedAt: Date.now(), chains: typeof chainHtml === "string" ? I.parseCompanyChain(chainHtml) : base?.chains || [],
        error: chainHtml?.error ? `產業價值鏈平台暫時連不上（${chainHtml.error}）` : "", profile: profile.business ? profile : base?.profile || profile
      };
      if (!base.error) await cacheSet(key, base);
    }
    const result = { ...base, deep, groups: [] };
    if (deep) {
      const industries = Array.from(new Set(base.chains.map((item) => item.id)));
      const nodesById = new Map(await Promise.all(industries.map(async (id) => [id, await loadIndustry(id)])));
      const nodes = industries.flatMap((id) => (nodesById.get(id) || []).filter((node) => node.companies.some((company) => company.code === code))
        .map((node) => ({ ...node, industryId: id, industry: base.chains.find((item) => item.id === id).industry })));
      result.groups = nodes;
      if (nodes.length) result.chains = nodes.map((node) => ({ id: node.industryId, industry: node.industry, node: node.name, stage: node.stage }));
    }
    view.chains.set(code, result);
    return result;
  }

  const industryJobs = new Map();
  async function loadIndustry(id) {
    if (!industryJobs.has(id)) {
      industryJobs.set(id, (async () => {
        const cached = await cacheGet(`industry:${id}`);
        if (cached && Date.now() - cached.fetchedAt < 30 * DAY) return cached.nodes;
        try {
          const nodes = I.parseIndustryChain(await getText(`https://ic.tpex.org.tw/introduce.php?ic=${id}`, "ic.tpex.org.tw", { expectedType: "html" }));
          if (nodes.length) await cacheSet(`industry:${id}`, { fetchedAt: Date.now(), nodes });
          return nodes.length ? nodes : cached?.nodes || [];
        } catch (_) {
          industryJobs.delete(id);
          return cached?.nodes || [];
        }
      })());
    }
    return industryJobs.get(id);
  }

  // 大公司會掛在幾十個環節，預設挑名稱最接近公司主要業務、成員又多半同產業的那一個，其餘讓使用者自己切換
  function peerGroup(code) {
    const groups = view.chains.get(code)?.groups || [];
    const market = view.market;
    if (!groups.length || !market) return null;
    const own = market.revenues[code];
    const business = view.chains.get(code)?.profile?.business || "";
    // 環節名稱與公司主要業務的文字重疊度，例如「電源供應器」對「電源供應系統」
    const overlap = (name) => {
      const text = name.replace(/\(.*$/, "").replace(/[^\u4e00-\u9fffA-Za-z]/g, "");
      const pairs = Array.from({ length: Math.max(0, text.length - 1) }, (_, index) => text.slice(index, index + 2));
      return pairs.length ? pairs.filter((pair) => business.includes(pair)).length / pairs.length : 0;
    };
    const relevance = (group) => overlap(group.name) + sameIndustry(group) / 2;
    const sameIndustry = (group) => {
      const known = group.companies.filter((company) => company.code !== code && market.revenues[company.code]);
      if (known.length < 3) return known.length / 100;
      return known.filter((company) => market.revenues[company.code].industry === own?.industry).length / known.length;
    };
    const ranked = groups.map((group, index) => ({ index, score: relevance(group) })).sort((a, b) => b.score - a.score || a.index - b.index);
    const selected = view.nodes[code] ?? ranked[0].index;
    const group = groups[selected] || groups[0];
    const rows = group.companies.map((company) => {
      const value = market.valuations[company.code] || {};
      const revenue = market.revenues[company.code] || {};
      return { code: company.code, name: company.name, pe: value.pe, pb: value.pb, dividendYield: value.dividendYield, revenue: revenue.revenue, yoy: revenue.yoy, cumYoy: revenue.cumYoy };
    }).filter((row) => Number.isFinite(row.pb) || Number.isFinite(row.revenue));
    const middle = (key) => I.median(rows.map((row) => row[key]));
    const distance = (row) => (row.code === code ? -1 : row.revenue > 0 && own?.revenue > 0 ? Math.abs(Math.log(row.revenue / own.revenue)) : 99);
    return {
      options: ranked.map(({ index }) => ({ index, label: `${groups[index].industry}／${groups[index].name}`, selected: groups[index] === group })), total: rows.length,
      median: { pe: middle("pe"), pb: middle("pb"), yoy: middle("yoy"), cumYoy: middle("cumYoy"), dividendYield: middle("dividendYield") },
      rows: rows.slice().sort((a, b) => distance(a) - distance(b)).slice(0, 9)
    };
  }

  /* ---------- Per-stock bundle 單檔資料 ---------- */

  async function loadBundle(code, { force = false, light = false, onUpdate = null } = {}) {
    const jobKey = `${code}:${light}`;
    if (view.jobs.has(jobKey)) return view.jobs.get(jobKey);
    const job = (async () => {
      const bundle = view.bundles.get(code) || (await cacheGet(`stock:${code}`)) || { code, parts: {} };
      view.bundles.set(code, bundle);
      onUpdate?.();
      if (isWeb()) return bundle;
      const etf = /^00/.test(code);
      // v23 要更長的歷史與更多科目，舊版存的那份重抓一次
      const stale = (part, ttl, schema) => force || !part || part.error || (schema && part.schema !== schema) || Date.now() - part.fetchedAt > ttl;
      const store = async (id, run) => {
        const previous = bundle.parts[id];
        try {
          const value = await run();
          bundle.parts[id] = { fetchedAt: Date.now(), ...value };
        } catch (error) {
          // 失敗時保留上一次成功的資料，但標出錯誤，不讓舊資料看起來像新的
          bundle.parts[id] = { ...previous, rows: previous?.rows || [], fetchedAt: previous?.fetchedAt || 0, error: error?.message || String(error), limited: Boolean(error?.limited) };
        }
      };
      const jobs = [];
      await Promise.race([loadMarket(), new Promise((resolve) => setTimeout(resolve, view.market ? 0 : 1500))]);
      if (stale(bundle.parts.prices, 15 * 60 * 1000)) jobs.push(store("prices", () => fetchPrices(code)).then(() => onUpdate?.()));
      await loadFundamentals();
      const shared = etf ? null : sharedRows(code);
      if (shared) {
        // 損益與月營收直接用全市場表；資產負債與現金流量的彙總表只有大項，逐檔細項還沒到之前先頂著
        ["financials", "revenues"].forEach((id) => { bundle.parts[id] = { fetchedAt: Date.now(), schema: SCHEMA[id], rows: shared[id], source: "公開資訊觀測站彙總表" }; });
        ["cashflows", "balances"].forEach((id) => { if (!bundle.parts[id]?.rows?.length && shared[id].length) bundle.parts[id] = { fetchedAt: 0, rows: shared[id], source: "公開資訊觀測站彙總表（大項）" }; });
        onUpdate?.();
      }
      DOMAINS.forEach((domain) => {
        if ((etf && domain.company) || (light && domain.optional)) return;
        if (shared && (light || domain.id === "financials" || domain.id === "revenues")) return;
        const part = bundle.parts[domain.id];
        if (stale(part, domain.ttl(part?.rows || []), SCHEMA[domain.id])) jobs.push(store(domain.id, async () => ({ schema: SCHEMA[domain.id], rows: await fetchFinMind(domain, code) })).then(() => { const own = bundle.parts[domain.id]; return domain.id === "financials" && !own.error ? addQuarterly(code, own.rows) : null; }));
      });
      const changed = jobs.length > 0;
      await Promise.all(jobs);
      if (changed) await cacheSet(`stock:${code}`, bundle);
      shareWithOtherTabs(code, bundle);
      return bundle;
    })();
    view.jobs.set(jobKey, job);
    try { return await job; } finally { view.jobs.delete(jobKey); }
  }

  // 日線補給既有「技術籌碼」等分頁；只在原本不足時補，不覆蓋官方資料
  function shareWithOtherTabs(code, bundle) {
    const stock = STOCK_MAP.get(code);
    const rows = bundle.parts.prices?.rows || [];
    if (!stock || rows.length < 60 || (state.klines[code] || []).length >= 60) return;
    const known = new Set((state.klines[code] || []).map((row) => row.date));
    storeKlines(stock, { source: bundle.parts.prices.source, rows: rows.filter((row) => !known.has(row.date)) });
  }

  /* ---------- Model 組合模型 ---------- */

  function snapshotBundle(code) {
    // Web 版不能跨站抓資料，只用隨網站發布的快照
    const chips = state.institutional?.[code]?.history || [];
    const lots = [["Foreign_Investor", "foreignNet"], ["Investment_Trust", "trustNet"], ["Dealer_self", "dealerNet"]];
    return {
      prices: (state.klines?.[code] || []).map((row) => ({ ...row, date: String(row.date).replace(/\//g, "-") })),
      institutional: chips.flatMap((row) => lots.map(([name, key]) => ({ date: String(row.date).replace(/\//g, "-"), name, buy: (Number(row[key]) || 0) * 1000, sell: 0 })))
    };
  }

  function modelFor(code) {
    const bundle = view.bundles.get(code);
    const parts = bundle?.parts || {};
    const rows = (id) => parts[id]?.rows || [];
    const market = view.market || { valuations: {}, closes: {}, revenues: {} };
    const known = STOCK_MAP.get(code);
    const web = isWeb() ? snapshotBundle(code) : null;
    const webValue = web ? state.valuations?.[code] : null;
    const model = I.buildModel({
      code, name: market.closes[code]?.name || market.revenues[code]?.name || known?.name || personalName(code) || globalThis.TwStockTags?.NAMES[code] || code, // 興櫃不在每日行情表，名稱用標籤清單的
      industry: market.revenues[code]?.industry || known?.officialIndustry || "", market: market.closes[code]?.market || market.revenues[code]?.market || known?.market || "",
      prices: web ? web.prices : rows("prices"), adjustments: parts.prices?.adjustments,
      financials: rows("financials"), cashflows: rows("cashflows"), balances: rows("balances"), revenues: rows("revenues"),
      valuations: rows("valuations"), dividends: rows("dividends"), institutional: web ? web.institutional : rows("institutional"), margins: rows("margins"),
      officialValuation: market.valuations[code] || (webValue ? { date: webValue.sourceDate || "", pe: I.num(webValue.pe), pb: I.num(webValue.pbr) } : null),
      officialRevenue: market.revenues[code] || null, officialClose: market.closes[code] || null, officialIncome: view.official?.rows?.[code] || null,
      today: todayText(), lens: view.lens[code] || defaultLens(code)
    });
    return model;
  }

  function defaultLens(code) {
    const groups = personal.groups.filter((group) => group.stocks.some((stock) => stock.code === code));
    return groups.length && groups.every((group) => group.name.includes("存股")) ? "income" : "growth";
  }

  function personalName(code) {
    for (const group of personal.groups) {
      const found = group.stocks.find((stock) => stock.code === code);
      if (found?.name) return found.name;
    }
    return "";
  }

  function sourceRows(code, model) {
    const parts = view.bundles.get(code)?.parts || {};
    const etf = model.kind === "etf";
    const rows = [];
    const lastDate = (list) => list?.[list.length - 1]?.date || "";
    const push = (label, source, tier, part, na, asOf) => rows.push({
      label, source, tier, asOf: asOf ?? lastDate(part?.rows), fetchedAt: stampText(part?.fetchedAt), na, ok: !na && Boolean(part?.rows?.length) && !part.error,
      status: na ? "不適用" : part?.error ? (part.rows?.length ? `沿用舊資料：${part.error}` : part.error) : part?.rows?.length ? "正常" : "來源沒有這檔的資料"
    });
    if (isWeb()) return [{ label: "全部", source: "網站發布時的快照", tier: null, asOf: model.technical.date || "", fetchedAt: "", ok: false, na: true, status: "網頁版不能即時抓取" }];
    push("日線", parts.prices?.source || "Yahoo Finance", 2, parts.prices);
    DOMAINS.forEach((domain) => push(domain.label, parts[domain.id]?.source || "FinMind", parts[domain.id]?.source ? 1 : 2, parts[domain.id], etf && domain.company));
    const market = view.market;
    const table = (label, source, item) => rows.push({ label, source, tier: 1, asOf: item?.date || item?.yearMonth || item?.period || "", fetchedAt: stampText(market?.fetchedAt), ok: Boolean(item), na: !item, status: item ? "正常" : "沒有這檔或暫時抓不到" });
    table("官方收盤價（核對）", "證交所／櫃買中心", market?.closes?.[code]);
    if (!etf) {
      table("官方本益比、淨值比", "證交所／櫃買中心", market?.valuations?.[code]);
      table("官方月營收（同業）", "公開資訊觀測站", market?.revenues?.[code]);
      table("官方季報（核對）", "證交所／櫃買中心", view.official?.rows?.[code]);
      const chain = view.chains.get(code);
      rows.push({ label: "產業鏈與同業", source: "櫃買中心產業價值鏈平台", tier: 1, asOf: "", fetchedAt: stampText(chain?.fetchedAt), ok: Boolean(chain?.chains?.length), na: !chain?.chains?.length, status: chain?.chains?.length ? "正常" : chain?.error || "沒有收錄" });
    }
    return rows;
  }

  /* ---------- Rendering 畫面 ---------- */

  const $id = (id) => document.getElementById(id);

  function shell() {
    const root = $id("stockInsight");
    if (!root || root.dataset.ready) return root;
    root.dataset.ready = "1";
    root.innerHTML = `
      <form class="si-search" data-insight-search>
        <label><span>股票代號或名稱</span><input name="code" list="insightCodes" autocomplete="off" inputmode="search"></label>
        <label><span>跟誰比（可不填）</span><input name="compare" list="insightCodes" autocomplete="off" inputmode="search"></label>
        <button class="si-button" type="submit">看這檔</button>
        <button class="si-button si-button-quiet" type="button" data-insight-refresh>重新抓資料</button>
        <button class="si-button si-button-quiet" type="button" data-insight-prompt>複製提問給 AI</button>
      </form>
      <datalist id="insightCodes"></datalist>
      <p class="si-note" data-insight-message role="status"></p>
      <div data-insight-verdict></div><div data-insight-compare></div><div data-insight-details></div>`;
    return root;
  }

  function say(message) {
    view.message = message;
    const node = document.querySelector("[data-insight-message]");
    if (node) node.textContent = message;
  }

  function fillCodeList() {
    const list = $id("insightCodes");
    if (!list) return;
    const names = new Map(Array.from(STOCK_MAP.values(), (stock) => [stock.code, stock.name]));
    Object.values(view.market?.closes || {}).forEach((row) => { if (/^(\d{4}|00\d+[A-Z]?)$/.test(row.code)) names.set(row.code, row.name); });
    if (Number(list.dataset.size) === names.size) return;
    list.dataset.size = String(names.size);
    list.innerHTML = Array.from(names).sort(([a], [b]) => a.localeCompare(b)).map(([code, name]) => `<option value="${R.esc(code)}">${R.esc(name)}</option>`).join("");
  }

  function resolveCode(text) {
    const value = String(text || "").trim().toUpperCase();
    if (!value) return "";
    const direct = value.match(/^(\d{4,6}[A-Z]?)(?:\.TWO?)?(?:\s|$)/);
    if (direct) return direct[1];
    const all = [...Object.values(view.market?.closes || {}), ...STOCK_MAP.values()];
    return (all.find((row) => row.name === value) || all.find((row) => String(row.name).startsWith(value)))?.code || "";
  }

  function rememberOpenSections() {
    document.querySelectorAll("#stockInsight [data-insight-section]").forEach((node) => {
      if (node.open) view.open.add(node.dataset.insightSection);
      else view.open.delete(node.dataset.insightSection);
    });
  }

  function draw(loading) {
    const root = shell();
    if (!root || !view.code) return;
    // 正在打筆記時不重畫，避免打到一半的字消失
    if (document.activeElement?.matches?.("[data-insight-note]") && root.contains(document.activeElement) && view.drawn === view.code) return;
    if (view.drawn === view.code) rememberOpenSections();
    const model = modelFor(view.code);
    const chain = view.chains.get(view.code);
    const missing = model.decision.checks.filter((item) => item.status === "missing").length;
    const showLoading = loading && missing > 0;
    root.querySelector("[data-insight-verdict]").innerHTML = R.renderVerdict(model, { loading: showLoading, pending: "季報、營收與股價" });
    root.querySelector("[data-insight-details]").innerHTML = R.renderDetails(model, {
      prices: isWeb() ? snapshotBundle(view.code).prices : view.bundles.get(view.code)?.parts.prices?.rows || [], openSections: view.open,
      chains: chain?.chains, chainError: chain ? chain.error : "讀取中", profile: chain?.profile, peerGroup: peerGroup(view.code),
      notes: personal.notes[view.code], sources: sourceRows(view.code, model)
    });
    const rules = root.querySelector("[data-insight-section=rules]");
    if (rules) rules.open = view.open.has("rules");
    const compareReady = view.compare && view.bundles.has(view.compare);
    root.querySelector("[data-insight-compare]").innerHTML = compareReady ? R.renderComparison(model, modelFor(view.compare)) : "";
    view.drawn = view.code;
    if (!loading) rememberVerdict(model);
    fillCodeList();
  }

  function rememberVerdict(model, grade) {
    if (isWeb()) return;
    const { verdict, label } = model.decision;
    view.verdicts[model.code] = { ...(grade ? { grade } : view.verdicts[model.code]?.grade && { grade: view.verdicts[model.code].grade }), verdict, label, next: model.decision.watch[0] || "", at: Date.now(), close: model.technical.close, change: model.technical.change, changePct: model.technical.changePct, pe: model.valuation.pe, dividendYield: model.dividends.yield };
    cacheSet("verdicts", view.verdicts);
  }

  async function open(code, { compare = view.compare, force = false } = {}) {
    if (!code) return;
    if (view.code !== code) view.compare = compare === code ? "" : compare;
    else view.compare = compare;
    view.code = code;
    const token = `${code}:${view.compare}:${Date.now()}`;
    view.token = token;
    const current = () => view.token === token;
    const root = shell();
    const form = root.querySelector("form");
    form.elements.code.value = code;
    form.elements.compare.value = view.compare;
    updateLegacy(code);
    say(isWeb() ? "網頁版只能看隨網站發布的股價與籌碼快照。季報、現金流、股利和同業比較請用 Chrome 外掛。" : "");
    const codes = [code, view.compare].filter(Boolean);
    const redraw = (loading) => { if (current()) draw(loading); };
    const chainJob = loadChain(code).catch(() => null);
    await Promise.all(codes.map((item) => loadBundle(item, { force, onUpdate: () => redraw(true) })));
    redraw(false);
    const parts = codes.flatMap((item) => Object.values(view.bundles.get(item)?.parts || {}));
    if (current() && !isWeb()) {
      if (parts.some((part) => part.limited)) say("FinMind 每小時免費額度用完了，缺的部分約一小時後再按「重新抓資料」。");
      else if (parts.some((part) => part.error)) say("有些資料沒抓到，原因列在最下面的「資料來源與日期」。");
    }
    // 其餘核對用資料各自到位就更新畫面，不互相等待
    await Promise.all([chainJob, loadMarket(), loadOfficial()].map((job) => Promise.resolve(job).then(() => redraw(false), () => null)));
  }

  function updateLegacy(code) {
    const details = $id("legacyReport");
    if (!details) return;
    const known = STOCK_MAP.has(code);
    details.hidden = !known;
    if (known && state.selectedCode !== code) {
      state.selectedCode = code;
      persistStateSilently("個股透視選股");
    }
    if (known && details.open) renderReport();
  }

  // 由 renderActiveTab 呼叫：其他頁面點股票進來時會改 state.selectedCode
  function renderTab() {
    shell();
    const target = STOCK_MAP.has(view.code) || !view.code ? state.selectedCode : view.followed === state.selectedCode ? view.code : state.selectedCode;
    view.followed = state.selectedCode;
    if (target !== view.code || !view.drawn) open(target, { compare: "" }).catch((error) => say(`載入失敗：${error?.message || error}`));
    else updateLegacy(view.code);
  }

  /* ---------- Watchlist 我的追蹤 ---------- */

  function etfType(code) {
    if (/L$/.test(code)) return "ETF：槓桿型";
    if (/R$/.test(code)) return "ETF：反向型";
    if (/A$/.test(code)) return "ETF：主動式";
    if (/B$/.test(code)) return "ETF：債券";
    return "ETF：股票指數";
  }

  function watchStocks() {
    const all = new Map();
    personal.groups.forEach((group) => group.stocks.forEach((stock) => { if (!all.has(stock.code)) all.set(stock.code, stock); }));
    return Array.from(all.values());
  }

  function watchRow(stock) {
    const market = view.market || { closes: {}, valuations: {}, revenues: {} };
    const close = market.closes[stock.code] || {};
    const value = market.valuations[stock.code] || {};
    const revenue = market.revenues[stock.code] || {};
    const own = view.verdicts[stock.code]; // 官方表暫時抓不到時，用分析當時的數字
    return { code: stock.code, name: close.name || revenue.name || stock.name || STOCK_MAP.get(stock.code)?.name || stock.code, ...(Number.isFinite(close.close) ? { close: close.close, change: close.change, changePct: close.changePct } : { close: own?.close, change: own?.change, changePct: own?.changePct }), pe: value.pe ?? own?.pe, dividendYield: value.dividendYield ?? own?.dividendYield, yoy: revenue.yoy, industry: revenue.industry, verdict: own };
  }

  function watchSections() {
    const order = { research: 0, wait: 1, etf: 2, unknown: 3, avoid: 4 };
    const rowsOf = (stocks) => stocks.map(watchRow).sort((a, b) => (order[a.verdict?.verdict] ?? 5) - (order[b.verdict?.verdict] ?? 5) || a.code.localeCompare(b.code));
    if (view.watchMode === "mine") return personal.groups.map((group) => ({ id: `mine:${group.name}`, name: group.name, rows: rowsOf(group.stocks), removable: true }));
    const buckets = new Map();
    const add = (name, stock) => { if (!buckets.has(name)) buckets.set(name, new Map()); buckets.get(name).set(stock.code, stock); };
    watchStocks().forEach((stock) => {
      if (/^00/.test(stock.code)) { add(etfType(stock.code), stock); return; }
      if (view.watchMode === "industry") { add(view.market?.revenues?.[stock.code]?.industry || STOCK_MAP.get(stock.code)?.officialIndustry || "未分類", stock); return; }
      const chains = view.chains.get(stock.code)?.chains || [];
      if (!chains.length) add("平台沒有收錄", stock);
      new Set(chains.map((item) => item.industry)).forEach((name) => add(name, stock));
    });
    const mode = view.watchMode;
    return Array.from(buckets, ([name, stocks]) => {
      const nodes = mode === "chain" ? Array.from(stocks.values()).map((stock) => {
        const own = (view.chains.get(stock.code)?.chains || []).filter((item) => item.industry === name).map((item) => item.node.replace(/\(.*$/, ""));
        return own.length ? `${watchRow(stock).name}：${Array.from(new Set(own)).join("、")}` : "";
      }).filter(Boolean).join("；") : "";
      return { id: `${mode}:${name}`, name, rows: rowsOf(Array.from(stocks.values())), note: nodes };
    }).sort((a, b) => a.name.startsWith("ETF") - b.name.startsWith("ETF") || b.rows.length - a.rows.length);
  }

  function drawWatch({ clearForm = false } = {}) {
    const root = $id("stockWatch");
    if (!root) return;
    if (root.contains(document.activeElement) && document.activeElement.matches("input, textarea")) return;
    root.querySelectorAll("[data-watch-section]").forEach((node) => {
      if (node.open) view.watchClosed.delete(node.dataset.watchSection);
      else view.watchClosed.add(node.dataset.watchSection);
    });
    const stocks = watchStocks();
    const counts = new Map();
    stocks.forEach((stock) => {
      const item = view.verdicts[stock.code];
      if (item) counts.set(item.label, { ...item, count: (counts.get(item.label)?.count || 0) + 1 });
    });
    const form = ["[data-watch-name]", "[data-watch-paste]"].map((selector) => [selector, root.querySelector(selector)?.value || ""]);
    root.innerHTML = R.renderWatchlist({
      groupings: [{ id: "mine", label: "我的群組" }, { id: "industry", label: "依產業" }, { id: "chain", label: "依供應鏈" }],
      mode: view.watchMode, sections: watchSections(), closed: view.watchClosed, total: stocks.length, busy: view.analyzing,
      progress: view.watchProgress, counts: Array.from(counts.values()), webNote: isWeb() ? "網頁版不能即時抓資料，分析與自動分類請用 Chrome 外掛。" : ""
    });
    // 分析進度會一直重畫，貼到一半的內容要留著
    if (!clearForm) form.forEach(([selector, value]) => { if (value) root.querySelector(selector).value = value; });
  }

  async function renderWatchTab() {
    drawWatch();
    const market = loadMarket();
    await Promise.race([market, new Promise((resolve) => setTimeout(resolve, 4000))]);
    drawWatch();
    market.then(drawWatch);
    if (view.watchMode === "chain") await loadWatchChains();
  }

  async function pool(items, size, run) {
    const queue = items.slice();
    await Promise.all(Array.from({ length: size }, async () => { while (queue.length) await run(queue.shift()); }));
  }

  async function loadWatchChains() {
    const missing = watchStocks().filter((stock) => !/^00/.test(stock.code) && !view.chains.has(stock.code));
    if (!missing.length) return;
    let done = 0;
    await pool(missing, 4, async (stock) => {
      await loadChain(stock.code, { deep: false }).catch(() => null);
      done += 1;
      if (!view.analyzing) view.watchProgress = done < missing.length ? `正在查供應鏈位置 ${done}／${missing.length}` : "";
      if (done % 8 === 0 || done === missing.length) drawWatch();
    });
  }

  async function analyzeAll() {
    if (isWeb()) return;
    if (view.analyzing) { view.analyzeAgain = true; return; } // 分析途中又加了群組，做完再接著跑
    view.analyzing = true;
    view.stopRequested = false;
    const stocks = watchStocks();
    // 沒分析過或最舊的先做，額度用完後再按一次就會接著跑
    stocks.sort((a, b) => (view.verdicts[a.code]?.at || 0) - (view.verdicts[b.code]?.at || 0));
    let done = 0;
    let limited = false;
    await loadMarket();
    try {
      await pool(stocks, 2, async (stock) => {
        if (limited || view.stopRequested) return;
        const bundle = await loadBundle(stock.code, { light: true });
        if (Object.values(bundle.parts).some((part) => part.limited)) { limited = true; return; }
        rememberVerdict(modelFor(stock.code));
        done += 1;
        view.watchProgress = `已分析 ${done}／${stocks.length} 檔`;
        drawWatch();
      });
    } finally {
      view.analyzing = false;
      view.watchProgress = limited ? `已分析 ${done}／${stocks.length} 檔，FinMind 每小時免費額度用完了，約一小時後再按「分析全部」會從還沒做的接著跑。`
        : view.stopRequested ? `已停止，完成 ${done}／${stocks.length} 檔。` : `${stocks.length} 檔都分析完了。`;
      drawWatch();
    }
    const again = view.analyzeAgain && !limited && !view.stopRequested;
    view.analyzeAgain = false;
    if (again) await analyzeAll();
  }

  /* ---------- Events 事件 ---------- */

  async function copyPrompt() {
    if (!view.code) return;
    const chain = view.chains.get(view.code);
    const peers = (chain?.groups || []).flatMap((group) => group.companies).filter((item) => item.code !== view.code);
    const text = I.buildAiPrompt(modelFor(view.code), { chains: chain?.chains, peers });
    try {
      await navigator.clipboard.writeText(text);
      say("已複製。貼到 ChatGPT、Claude 或 Codex 就能接著問，內容只有公開市場資料。");
    } catch (_) {
      say("瀏覽器不允許複製，請再按一次。");
    }
  }

  function bind() {
    document.addEventListener("submit", (event) => {
      if (!event.target.matches("[data-insight-search]")) return;
      event.preventDefault();
      const code = resolveCode(event.target.elements.code.value);
      const compareText = event.target.elements.compare.value;
      const compare = resolveCode(compareText);
      if (!code || (compareText.trim() && !compare)) { say("找不到這檔，請輸入代號，例如 2330。"); return; }
      open(code, { compare }).catch((error) => say(`載入失敗：${error?.message || error}`));
    });
    document.addEventListener("click", (event) => {
      const button = event.target.closest?.("button");
      if (!button) return;
      const data = button.dataset;
      if (data.insightOpen) {
        if (STOCK_MAP.has(data.insightOpen)) state.selectedCode = data.insightOpen;
        view.followed = state.selectedCode;
        view.code = data.insightOpen;
        view.drawn = "";
        switchTab("report", { render: false });
        open(data.insightOpen, { compare: "" });
        $id("tab-report")?.scrollIntoView({ block: "start" });
      } else if ("insightRefresh" in data) open(view.code, { force: true });
      else if ("insightPrompt" in data) copyPrompt();
      else if (data.insightLens) { view.lens[view.code] = data.insightLens; draw(false); }
      else if (data.watchMode) { view.watchMode = data.watchMode; view.watchClosed.clear(); renderWatchTab(); }
      else if ("watchAnalyze" in data) analyzeAll();
      else if ("watchStop" in data) { view.stopRequested = true; }
      else if ("watchImport" in data) importWatch();
      else if (data.watchRemove) removeGroup(data.watchRemove);
    });
    document.addEventListener("change", (event) => {
      if (event.target.matches?.("[data-insight-node]")) { view.nodes[view.code] = Number(event.target.value); draw(false); return; }
      const key = event.target.dataset?.insightNote;
      if (!key || !view.code) return;
      personal.notes[view.code] = { ...personal.notes[view.code], [key]: event.target.value };
      savePersonal().then(() => say("筆記已存在這個瀏覽器。"), (error) => say(`筆記沒存成功：${error?.message || error}`));
    });
    $id("legacyReport")?.addEventListener("toggle", (event) => { if (event.target.open) renderReport(); });
  }

  async function importWatch() {
    const root = $id("stockWatch");
    const note = root.querySelector("[data-watch-message]");
    const parsed = I.parseWatchlistPaste(root.querySelector("[data-watch-paste]").value);
    const name = root.querySelector("[data-watch-name]").value.trim() || parsed.suggestedName || `清單 ${personal.groups.length + 1}`;
    if (!parsed.stocks.length) { note.textContent = "沒有認出股票代號。"; return; }
    const group = { name, stocks: parsed.stocks };
    const index = personal.groups.findIndex((item) => item.name === name);
    if (index >= 0) personal.groups[index] = group;
    else personal.groups.push(group);
    try { await savePersonal(); } catch (error) { note.textContent = `沒存成功：${error?.message || error}`; return; }
    document.activeElement?.blur?.();
    view.watchMode = "mine";
    view.watchProgress = `「${name}」加入 ${parsed.stocks.length} 檔。`;
    drawWatch({ clearForm: true });
    await renderWatchTab();
    analyzeAll();
  }

  async function removeGroup(name) {
    const removed = personal.groups.find((group) => group.name === name);
    if (!removed) return;
    personal.groups = personal.groups.filter((group) => group !== removed);
    await savePersonal();
    view.watchProgress = `已移除「${name}」，筆記還在。`;
    drawWatch();
  }

  const ready = (async () => {
    await loadPersonal();
    view.verdicts = (await cacheGet("verdicts")) || {};
    if (state.activeTab === "watch") renderWatchTab();
  })();
  bind();

  globalScope.TwStockInsightController = {
    renderTab, renderWatchTab, open, modelFor, ready, view,
    // v23 新畫面共用同一套抓取、快取與個人資料
    loadBundle, loadChain, loadIndustry, loadMarket, loadOfficial, loadFundamentals, loadIncome, backfillFundamentals, sharedRows, peerGroup, sourceRows, rememberVerdict, cacheGet, cacheSet, getText, finmindPrices,
    personal: () => personal, savePersonal
  };
})(typeof globalThis !== "undefined" ? globalThis : self);
