"use strict";

/*
 * Live source (v23)
 * 新畫面的資料來源：先交出本機快取，再於背景補資料；每補到一張表就通知畫面更新。
 * 全市場表以「天」為單位永久保存，隔天只要抓新的一天。
 */
{
  const F = globalThis.TwStockMarketFlow;
  const I = globalThis.TwStockInsight;
  const C = globalThis.TwStockInsightController;
  const W = globalThis.TwStockFramework;
  const P = globalThis.TwStockTradePlan;
  const K = globalThis.TwStockMarketRisk;
  const Q = globalThis.TwMarketCore;
  const E = globalThis.TwStockMarketEvents;
  const D = globalThis.TwStockFreshness;
  const OPEN = "https://openapi.twse.com.tw/v1";
  const OPEN_OTC = "https://www.tpex.org.tw/openapi/v1";
  const PLAN_KEY = "twStockTradePlansV1"; // 交易計畫另外存，不會被還開著的舊分頁覆蓋
  const MINUTE = 60 * 1000;
  const DAYS = 6; // 近 5 日變化需要多一天當基準
  const THEMES = [["4100", "太空衛星科技"], ["5500", "資通訊安全"], ["U000", "金融"], ["D000", "半導體"], ["L000", "印刷電路板"], ["J000", "被動元件"], ["5300", "人工智慧"], ["A300", "電動車輛"], ["AD10", "智慧電網"]];
  const TWSE = "https://www.twse.com.tw/rwd/zh";
  const TPEX = "https://www.tpex.org.tw/www/zh-tw";
  const slash = (key) => `${key.slice(0, 4)}/${key.slice(4, 6)}/${key.slice(6)}`;
  const filled = (value) => Object.keys(value || {}).length > 0;

  // 每張表：代號、網址、解析後要放進當天資料的欄位；空表視為還沒公布，不寫入
  const TABLES = [
    ["twseQuotes", "twse", (key) => `${TWSE}/afterTrading/MI_INDEX?date=${key}&type=ALLBUT0999&response=json`, (json) => ({ rows: F.parseTwseQuotes(json), sectors: F.parseSectorIndices(json) })],
    ["twseInst", "twse", (key) => `${TWSE}/fund/T86?date=${key}&selectType=ALLBUT0999&response=json`, (json) => ({ rows: F.parseTwseInstitutional(json) })],
    ["totals", "twse", (key) => `${TWSE}/fund/BFI82U?type=day&dayDate=${key}&response=json`, (json) => ({ rows: json?.data?.length ? F.parseMarketTotals(json, null) : {} })],
    ["twseMargin", "twse", (key) => `${TWSE}/marginTrading/MI_MARGN?date=${key}&selectType=ALL&response=json`, (json) => ({ rows: F.parseTwseMargin(json), total: F.parseMarketTotals(null, json).margin })],
    ["tpexInst", "tpex", (key) => `${TPEX}/insti/dailyTrade?type=Daily&sect=EW&date=${slash(key)}&response=json`, (json) => ({ rows: F.parseTpexInstitutional(json) })],
    ["tpexTotals", "tpex", (key) => `${TPEX}/insti/summary?type=Daily&date=${slash(key)}&response=json`, (json) => ({ rows: F.parseOtcTotals(json) })],
    ["tpexQuotes", "tpex", (key) => `${TPEX}/afterTrading/dailyQuotes?type=EW&date=${slash(key)}&response=json`, (json) => ({ rows: F.parseTpexQuotes(json) })],
    ["tpexMargin", "tpex", (key) => `${TPEX}/margin/balance?date=${slash(key)}&response=json`, (json) => ({ rows: F.parseTpexMargin(json) })]
  ];

  const days = new Map();
  const themes = new Map();
  const anchors = new Map();
  const listeners = new Set();
  let index = [];
  let holdings = [];
  let rows = [];
  let pending = 0;
  let failed = new Set();
  let log = {}; // 每種資料上次成功的時間與這次的錯誤
  let checkedAt = 0;
  let forcedAt = 0;
  let offline = false; // 這台電腦沒有網路
  const recovery = new Map(); // 斷線後排定的補抓
  const inflight = new Map(); // 各來源各跑各的，一個慢不拖住其他
  let liveIndex = {};
  let running = null;
  let timer = 0;
  let analyzing = false;
  let analysis = "";
  let plans = {};
  let levels = {};
  let levelJob = null;
  let quotes = new Map();
  let quoteNote = "";
  let focus = []; // 目前畫面上的股票，盤中價優先更新這些
  let polling = 0;
  let closedToday = "";
  let events = {};
  let eventsAt = 0;
  let holders = null;
  let grades = {};
  let gradeJob = null;

  const tell = () => { clearTimeout(timer); timer = setTimeout(() => { save(); notify(); }, 250); };
  const note = (id, error = "") => { log[id] = error ? { ...log[id], error } : { at: Date.now(), error: "" }; };
  const notify = () => listeners.forEach((listener) => listener());
  const taipeiKey = (time) => new Date(time + 8 * 3600000).toISOString().slice(0, 10).replace(/-/g, "");

  /* ---------- Whole market 全市場 ---------- */

  function dayRecord(key) {
    const day = days.get(key) || {};
    const gaps = [day.twseInst ? "" : "上市", day.tpexInst ? "" : "上櫃"].filter(Boolean);
    return { date: key, gaps, quotes: { ...day.twseQuotes?.rows, ...day.tpexQuotes?.rows }, institutional: { ...day.twseInst?.rows, ...day.tpexInst?.rows }, margins: { ...day.twseMargin?.rows, ...day.tpexMargin?.rows }, sectors: day.twseQuotes?.sectors, totals: day.totals?.rows, otc: day.tpexTotals?.rows, marginTotal: day.twseMargin?.total };
  }

  // 法人資料約下午四點後公布；公布前先用前一個完整交易日，並把日期標在畫面上
  const usableKeys = () => Array.from(days.keys()).sort().filter((key) => days.get(key).twseQuotes && days.get(key).twseInst && days.get(key).totals).slice(-DAYS);

  /* ---------- Risk reminders 風險提醒 ---------- */

  let riskInputs = {};
  // 六小時查一次：VIX、十年週線（Yahoo）、全市場融資餘額（FinMind，一次請求）
  async function loadRiskInputs({ force = false } = {}) {
    const saved = filled(riskInputs) ? riskInputs : (await C.cacheGet("flow:risk")) || {};
    if (saved !== riskInputs) { riskInputs = saved; tell(); }
    if (!force && Date.now() - (saved.at || 0) < 6 * 60 * MINUTE) return;
    const chart = (symbol, range, interval) => C.getText(`https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?range=${range}&interval=${interval}`, "yahoo", { expectedType: "json" }).then(K.parseCloses);
    const since = new Date(Date.now() - 60 * 24 * 60 * MINUTE).toISOString().slice(0, 10);
    const [vix, weeks, margins] = await Promise.all([
      chart("%5EVIX", "5d", "1d").then((list) => list[list.length - 1]).catch(() => null),
      chart("%5ETWII", "10y", "1wk").catch(() => []),
      C.getText(`https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockTotalMarginPurchaseShortSale&start_date=${since}`, "finmind", { expectedType: "json" }).then((text) => K.parseMargins(JSON.parse(text).data)).catch(() => [])
    ]);
    const missed = !vix || weeks.length < 500 || !margins.length;
    riskInputs = {
      at: missed ? Date.now() - 5 * 60 * MINUTE : Date.now(), // 有缺就一小時後再試
      vix: vix ? { date: vix.date, close: vix.close } : saved.vix, margins: margins.length ? margins : saved.margins,
      tenYear: weeks.length >= 500 ? weeks.reduce((sum, row) => sum + row.close, 0) / weeks.length : saved.tenYear
    };
    note("risk", [vix ? "" : "VIX", weeks.length < 500 ? "十年線" : "", margins.length ? "" : "全市場融資"].filter(Boolean).join("、"));
    await C.cacheSet("flow:risk", riskInputs);
    tell();
  }

  /* ---------- Index futures 台指期法人未平倉 ---------- */

  let futures = {};
  // 外掛先讀期交所，沒有當天資料或讀不到再用 FinMind；手機只能讀 FinMind。一次請求拿兩週
  async function loadFutures({ force = false } = {}) {
    if (!futures.days) { futures = (await C.cacheGet("flow:futures")) || { days: {} }; tell(); }
    const session = Q.twSession();
    const today = session.dateKey;
    const weekday = ![0, 6].includes(new Date(`${today}T00:00:00Z`).getUTCDay());
    const have = Object.keys(futures.days).sort().pop() || "";
    const due = have < (index[index.length - 1]?.[0] || "") || (weekday && have < today);
    if (!force && have && (!due || !D.isPublished("futures", today.replace(/-/g, ""), session) && have >= (index[index.length - 1]?.[0] || ""))) return;
    if (!force && Date.now() - (futures.triedAt || 0) < 25 * MINUTE) return;
    const since = new Date(Date.parse(`${today}T00:00:00Z`) - 14 * 24 * 60 * MINUTE).toISOString().slice(0, 10);
    const day = (text) => encodeURIComponent(text.replace(/-/g, "/"));
    const attempts = [
      ...(globalThis.TwStockWebEnv ? [] : [["期交所", () => C.getText(`https://www.taifex.com.tw/cht/3/futContractsDateDown?queryStartDate=${day(since)}&queryEndDate=${day(today)}&commodityId=TXF`, "www.taifex.com.tw", { encoding: "big5", timeoutMs: 15000 }).then(F.parseFuturesCsv)]]),
      ["FinMind", () => C.getText(`https://api.finmindtrade.com/api/v4/data?dataset=TaiwanFuturesInstitutionalInvestors&data_id=TX&start_date=${since}`, "finmind", { expectedType: "json" }).then((text) => F.parseFuturesRows(JSON.parse(text).data))]
    ];
    let got = false;
    for (const [source, load] of attempts) {
      const found = await load().catch((error) => { console.info("index futures unavailable", source, error?.message); return {}; });
      if (!filled(found)) continue;
      got = true;
      futures = { ...futures, source, days: Object.fromEntries(Object.entries({ ...futures.days, ...found }).sort().slice(-10)) };
      if (Object.keys(futures.days).pop() >= (index[index.length - 1]?.[0] || "")) break;
    }
    // 選擇權和期貨同一時間公布；少了它不影響期貨
    const options = await C.getText(`https://api.finmindtrade.com/api/v4/data?dataset=TaiwanOptionInstitutionalInvestors&data_id=TXO&start_date=${since}`, "finmind", { expectedType: "json" }).then((text) => F.parseOptionRows(JSON.parse(text).data)).catch(() => ({}));
    if (filled(options)) futures.options = Object.fromEntries(Object.entries(options).sort().slice(-2));
    futures.triedAt = got ? Date.now() : 0; // 沒讀到就下一輪再試
    note("futures", got ? "" : globalThis.TwStockWebEnv ? "FinMind 沒有回應" : "期交所與 FinMind 都沒有回應");
    await C.cacheSet("flow:futures", futures);
    tell();
  }

  /* ---------- Night session and US stocks 夜盤與美股 ---------- */

  let world = {};
  let worldTimer = 0;
  const finmind = (dataset, id, since) => C.getText(`https://api.finmindtrade.com/api/v4/data?dataset=${dataset}&data_id=${encodeURIComponent(id)}&start_date=${since}`, "finmind", { expectedType: "json" }).then((text) => JSON.parse(text).data || []);

  async function loadNight(since, force) {
    let error = "";
    if (!globalThis.TwStockWebEnv) {
      try {
        const text = await C.getText("https://mis.taifex.com.tw/futures/api/getQuoteList", "mis.taifex.com.tw", { method: "POST", body: JSON.stringify(Q.taifexQuoteListPayload("TXF", "1")), contentType: "application/json", expectedType: "json", timeoutMs: 10000 });
        const quote = Q.parseTaifexQuoteList(text, { commodityId: "TXF" }, "1");
        if (quote?.last > 0) world.night = { live: true, last: quote.last, change: quote.change, pct: quote.pct, high: quote.high, low: quote.low, volume: quote.volume, date: quote.sourceDate, time: quote.sourceTime, contract: quote.symbolId || "" };
        else error = "期交所沒有夜盤報價";
      } catch (problem) { error = "期交所沒有回應"; console.info("night session unavailable", problem?.message); }
      if (!error) return "";
    }
    // 手機讀不到期交所：用 FinMind 的上一個夜盤收盤
    if (force || Date.now() - (world.nightTried || 0) > 60 * MINUTE) {
      world.nightTried = Date.now();
      const saved = await finmind("TaiwanFuturesDaily", "TX", since).then(F.parseNightRows).catch(() => null);
      if (saved) { world.lastNight = saved; if (!world.night || world.night.date < saved.date) world.night = null; }
    }
    return world.night || world.lastNight ? "" : error || "FinMind 沒有回應";
  }

  async function loadUs(since, force) {
    const symbols = [...F.US.map((item) => item[0]), "TWD=X"];
    const found = await C.getText(`https://query1.finance.yahoo.com/v8/finance/spark?symbols=${symbols.map(encodeURIComponent).join(",")}&range=5d&interval=1d`, "yahoo", { expectedType: "json", timeoutMs: 12000 }).then(F.parseUsSpark).catch((problem) => { console.info("US quotes unavailable", problem?.message); return {}; });
    const { "TWD=X": rate, ...us } = found;
    if (rate) world.rate = rate.price;
    if (filled(us)) { world.us = { ...world.us, ...us }; world.usSource = "Yahoo"; world.usAt = Date.now(); return ""; }
    // Yahoo 讀不到時用 FinMind 的收盤價；逐檔要，所以三小時最多一次
    if (!force && Date.now() - (world.usTried || 0) < 3 * 60 * MINUTE) return filled(world.us) ? "" : "Yahoo 與 FinMind 都沒有回應";
    world.usTried = Date.now();
    const closes = {};
    let stop = false;
    await runQueue(F.US.map(([symbol]) => async () => {
      if (stop) return;
      const row = await finmind("USStockPrice", symbol, since).then(F.parseUsRows).catch(() => { stop = true; return null; });
      if (row && !(world.us?.[symbol]?.date > row.date)) closes[symbol] = row;
    }), 4, 100);
    const rates = await finmind("TaiwanExchangeRate", "USD", since).catch(() => []);
    const last = rates[rates.length - 1];
    if (last?.spot_buy > 0) world.rate = (last.spot_buy + last.spot_sell) / 2;
    if (filled(closes)) { world.us = { ...world.us, ...closes }; world.usSource = "FinMind 收盤價"; world.usAt = Date.now(); }
    return filled(closes) ? "" : "Yahoo 與 FinMind 都沒有回應";
  }

  async function loadWorld({ force = false } = {}) {
    if (!world.loaded) { world = { ...(await C.cacheGet("flow:world")), ...world, loaded: true }; tell(); }
    const since = new Date(Date.now() - 10 * 24 * 60 * MINUTE).toISOString().slice(0, 10);
    const [night, us] = await Promise.all([loadNight(since, force), loadUs(since, force)]);
    note("night", night);
    note("us", us);
    await C.cacheSet("flow:world", world);
    notify();
  }

  // 停在這一頁而且有市場在交易時，每分鐘更新；離開或都收盤就停
  function watchWorld(on) {
    clearInterval(worldTimer);
    if (on) worldTimer = setInterval(() => { if (!document.hidden && !inflight.has("world") && navigator.onLine && (Q.taifexSession().phase === "night" && !globalThis.TwStockWebEnv || Q.usSession().isOpen)) { const job = loadWorld().catch(() => null).finally(() => inflight.delete("world")); inflight.set("world", job); } }, MINUTE);
  }

  const worldView = () => ({ ...world, us: world.us || {}, session: Q.taifexSession(), usSession: Q.usSession(), options: Object.entries(futures.options || {}).sort().map(([date, row]) => ({ date, ...row })), futuresSource: futures.source || "", errors: { night: log.night?.error, us: log.us?.error, futures: log.futures?.error }, phone: Boolean(globalThis.TwStockWebEnv) });

  function risksOf(line, date, stocks, complete) {
    const moved = complete ? stocks.filter((row) => Number.isFinite(row.pct5)) : [];
    return K.evaluate({
      index: line, vix: riskInputs.vix, tenYear: riskInputs.tenYear, margins: (riskInputs.margins || []).filter((row) => row.date <= date),
      breadth: moved.length > 500 ? moved.filter((row) => row.pct5 > 0).length / moved.length * 100 : null,
      limitDown: stocks.length ? stocks.filter((row) => row.pct <= -9.5).length : null
    });
  }

  function build() {
    const keys = usableKeys();
    if (!keys.length || !index.length) return null;
    const records = keys.map(dayRecord);
    const last = records[records.length - 1];
    const revenues = C.view.market?.revenues || {};
    const industries = Object.fromEntries(Object.values(revenues).map((row) => [row.code, row.industry]));
    // 櫃買收盤還沒到時沿用前一天的股票清單會混淆日期，所以只列已到的市場
    rows = F.buildStocks(records, industries, { funds: true });
    const stocks = rows.filter((row) => row.industry !== "ETF");
    const lastKey = keys[keys.length - 1];
    const expected = index.map((row) => row[0].replace(/-/g, "")).filter((key) => key <= lastKey).slice(-DAYS);
    const complete = expected.length === DAYS && expected.every((key) => keys.includes(key)); // 中間缺一天，近 5 日就不完整
    const date = `${last.date.slice(0, 4)}-${last.date.slice(4, 6)}-${last.date.slice(6)}`;
    const line = index.filter((row) => row[0] <= date);
    const technical = I.buildTechnical(line.map(([day, open, high, low, close]) => ({ date: day, open, high, low, close, volume: 0 })));
    const by = new Map(rows.map((row) => [row.code, row]));
    let margin = null;
    const totals = records.map((record) => { margin = record.marginTotal || margin; return { date: record.date, ...record.totals, otc: record.otc || null, margin }; });
    // 手機沒接中繼時，上櫃只有網站開始整理那天以後的資料
    const otcDays = records.filter((record) => !record.gaps.includes("上櫃")).length;
    const growing = Boolean(globalThis.TwStockWebEnv && !globalThis.TwStockWebEnv.hasRelay() && otcDays && otcDays < records.length && days.get(last.date).tpexQuotes && !last.gaps.length);
    const late = [!growing && otcDays < records.length || !days.get(last.date).tpexQuotes ? "上櫃股票" : "", complete ? "" : "近 5 日的部分日期", filled(industries) ? "" : "產業分類", last.marginTotal ? "" : "當日融資"].filter(Boolean);
    return {
      date, index: line, technical, totals, complete, futures: Object.entries(futures.days || {}).sort().slice(-2).map(([day, net]) => ({ date: day, ...net })), marginDate: last.marginTotal ? date : "", daysRead: records.slice(-5).length, industries: F.buildIndustries(stocks, last.sectors, complete ? records[0].sectors : {}),
      up: stocks.filter((row) => row.pct > 0).length, down: stocks.filter((row) => row.pct < 0).length,
      risks: risksOf(line, date, stocks, complete),
      note: [late.length ? `資料日期 ${date}。${late.join("、")}${pending ? "還在讀取，目前數字先不含這部分。" : "這次沒抓到，稍後會再試。"}` : "", growing ? `上櫃法人目前只有 ${otcDays} 天，近 5 日數字會每天補上。` : ""].join(""),
      themes: THEMES.filter(([id]) => themes.has(id)).map(([id, name]) => { const codes = themes.get(id).filter((code) => by.has(code)); return { id, name, codes, ...F.summarize(name, codes.map((code) => by.get(code))) }; }),
      ...mine()
    };
  }

  function mine() {
    const groups = C.personal().groups.map((group) => ({ name: group.name, codes: group.stocks.map((stock) => stock.code), removable: true }));
    return {
      mine: [...(holdings.length ? [{ name: "目前持股", codes: holdings }] : []), ...groups.filter((group) => group.name !== "目前持股")],
      verdicts: C.view.verdicts, editable: true, analyzing, analysis, backfillLeft: C.view.backfillLeft || 0
    };
  }

  let snapshot = null;
  function save() {
    const next = build();
    if (!next) return;
    snapshot = next;
    loadLevels();
    const { mine: _mine, verdicts, editable, analyzing: _busy, analysis: _text, backfillLeft: _left, ...shared } = next;
    C.cacheSet("flow:view", { data: shared, rows });
  }

  async function loadIndex() {
    const [history, month] = await Promise.all([
      C.getText("https://query1.finance.yahoo.com/v8/finance/chart/%5ETWII?range=2y&interval=1d", "yahoo", { expectedType: "json" }).then((text) => I.parseYahooChart(text)).catch(() => null),
      C.getText(`${TWSE}/TAIEX/MI_5MINS_HIST?date=${taipeiKey(Date.now())}&response=json`, "www.twse.com.tw", {}).then((text) => JSON.parse(text)).catch(() => null)
    ]);
    const merged = new Map(index.map((row) => [row[0], row]));
    // 手機讀不到 Yahoo 時用 FinMind 一次讀完，不必向證交所逐月要十二次
    const backup = !history?.rows?.length && globalThis.TwStockWebEnv ? await C.finmindPrices("TAIEX").catch((error) => { console.warn("index history unavailable", error?.message); return null; }) : null;
    (history?.rows?.length ? history.rows : backup?.rows || []).forEach((row) => merged.set(row.date, [row.date, row.open, row.high, row.low, row.close]));
    // 證交所官方四價優先於 Yahoo
    const months = [month];
    if (merged.size < 240) {
      // Yahoo 沒回應又沒有存檔時，用證交所逐月補滿一年，均線才算得出來
      for (let back = 1; back <= 12; back += 1) {
        const day = new Date(Date.UTC(Number(taipeiKey(Date.now()).slice(0, 4)), Number(taipeiKey(Date.now()).slice(4, 6)) - 1 - back, 1)).toISOString().slice(0, 10).replace(/-/g, "");
        months.push(await C.getText(`${TWSE}/TAIEX/MI_5MINS_HIST?date=${day}&response=json`, "www.twse.com.tw", {}).then((text) => JSON.parse(text)).catch(() => null));
      }
    }
    months.flatMap((item) => item?.data || []).forEach((row) => {
      const [year, rest] = [row[0].slice(0, 3), row[0].slice(4).replace("/", "-")];
      merged.set(`${Number(year) + 1911}-${rest}`, [`${Number(year) + 1911}-${rest}`, ...row.slice(1, 5).map(I.num)]);
    });
    index = Array.from(merged.values()).sort((a, b) => a[0].localeCompare(b[0])).slice(-520);
    note("index", history?.rows?.length || backup?.rows?.length || month?.data?.length ? "" : "Yahoo 與證交所都沒有回應");
    if (index.length) await C.cacheSet("flow:index", index);
  }

  async function runQueue(jobs, size, pause) {
    const queue = jobs.slice();
    await Promise.all(Array.from({ length: size }, async () => {
      while (queue.length) {
        await queue.shift()();
        if (pause) await new Promise((resolve) => setTimeout(resolve, pause));
      }
    }));
  }

  // 只補手上還沒有的表；官方還沒公布的不去問，沒抓到的下一輪再試
  async function refresh({ force = false } = {}) {
    if (running) return running;
    running = (async () => {
      failed = new Set();
      const session = Q.twSession();
      let fresh = !filled(grades);
      const before = [C.view.market?.fetchedAt, C.view.official?.fetchedAt].join();
      if (force || !index.length || Date.now() - (log.index?.at || 0) > 30 * MINUTE || log.index?.error) await loadIndex();
      const keys = index.slice(-DAYS - 1).map((row) => row[0].replace(/-/g, ""));
      await Promise.all(keys.filter((key) => !days.has(key)).map(async (key) => { const saved = await C.cacheGet(`flow:day:${key}`); if (saved) days.set(key, saved); }));
      Array.from(days.keys()).filter((key) => !keys.includes(key)).forEach((key) => days.delete(key));
      const jobs = { twse: [], tpex: [] };
      const retries = [];
      let refused = 0; // 櫃買連續三次沒回應，這一輪先停，十分鐘後再試
      keys.slice().reverse().forEach((key) => TABLES.forEach(([id, market, url, parse]) => {
        const saved = days.get(key)?.[id];
        if ((saved && !D.needsRecheck(id, key, saved.at)) || !D.isPublished(id, key, session)) return;
        const load = async (last) => {
          try {
            if (market === "tpex" && refused >= 3) throw new Error("skipped this round");
            const text = await C.getText(url(key), new URL(url(key)).hostname, { timeoutMs: market === "tpex" ? 90000 : 25000, concurrency: 3 });
            const value = parse(JSON.parse(text));
            if (market === "tpex") refused = 0;
            if (filled(value.rows)) {
              days.set(key, { ...days.get(key), [id]: { ...value, at: Date.now() } });
              fresh = true;
              await C.cacheSet(`flow:day:${key}`, days.get(key));
            }
            // 有當日行情就先分類，不等其他二十幾張表；抓完後會再算一次
            if (/Quotes$/.test(id)) { tell(); gradeMarket(); }
          } catch (error) {
            if (!last) { retries.push(() => load(true)); return; }
            if (market === "tpex" && id !== "tpexTotals") refused += 1;
            failed.add(id);
            console.info("market table unavailable", id, key, error?.message);
          }
          pending -= 1;
          tell();
        };
        jobs[market].push(() => load(market === "tpex"));
      }));
      pending = jobs.twse.length + jobs.tpex.length;
      const names = C.loadMarket({ force }).then(tell);
      const official = C.loadOfficial({ force }).then(tell, () => null); // 同業毛利率與股數，在背景備好
      // 證交所連續請求太快會回 307 拒絕，所以一次一張、中間停頓，失敗的最後再試一次；櫃買很慢，兩邊互不等待
      const twse = async () => {
        await runQueue(jobs.twse, 1, 700);
        if (retries.length) await new Promise((resolve) => setTimeout(resolve, 8000));
        await runQueue(retries, 1, 2500);
      };
      const extra = async () => {
        for (const anchor of anchorDates()) {
          const key = anchor.date.replace(/-/g, "");
          if (filled(anchors.get(key))) continue;
          let closes = await C.cacheGet(`flow:anchor:${key}`);
          if (!closes) {
            const text = await C.getText(TABLES[0][2](key), "www.twse.com.tw", { timeoutMs: 30000 }).catch(() => "");
            const over = await C.getText(TABLES[5][2](key), "www.tpex.org.tw", { timeoutMs: 90000 }).catch(() => "");
            const read = (body, parse) => { try { return parse(JSON.parse(body)); } catch (_) { return {}; } };
            const quotes = { ...read(text, F.parseTwseQuotes), ...read(over, F.parseTpexQuotes) };
            closes = Object.fromEntries(Object.entries(quotes).map(([code, row]) => [code, row.close]));
            if (text && over && filled(closes)) await C.cacheSet(`flow:anchor:${key}`, closes);
          }
          anchors.set(key, closes);
        }
      };
      await Promise.all([twse().then(extra), runQueue(jobs.tpex, 2, 0), names,
        runQueue(THEMES.map(([id, name]) => async () => {
          const nodes = await C.loadIndustry(id);
          const codes = nodes.length ? Array.from(new Set(nodes.flatMap((node) => node.companies.map((company) => company.code)))) : (await C.cacheGet("flow:themes"))?.[id] || []; // 手機讀不到產業鏈平台時，用從電腦帶來的成員
          if (codes.length) { themes.set(id, codes); tell(); }
          note("themes", codes.length || themes.has(id) ? "" : name);
        }), 3, 0)]);
      // 有新資料才重算全市場分類
      const regrade = () => { if (fresh || before !== [C.view.market?.fetchedAt, C.view.official?.fetchedAt].join()) gradeMarket(); };
      regrade();
      official.then(regrade);
      let filledIn = false;
      // 全市場表都抓完才開始補歷史財報，不和眼前的資料搶
      C.backfillFundamentals((left) => { filledIn = true; if (left % 4 === 0) gradeMarket(); }).then(() => { if (filledIn) gradeMarket(); }, () => null);
    })().finally(() => { running = null; pending = 0; tell(); });
    return running;
  }

  /* ---------- Trade plans and what to look at 交易計畫與今天先看 ---------- */

  const localStore = globalThis.chrome?.storage?.local;

  async function loadPlans() {
    const saved = localStore ? (await localStore.get(PLAN_KEY))[PLAN_KEY] : null;
    plans = Object.fromEntries(Object.entries(saved || {}).map(([code, plan]) => [code, { ...P.normalize(plan), at: plan.at }]));
  }

  async function savePlan(code, raw) {
    // 先讀最新的一份再改，兩個分頁同時開也不會互相蓋掉
    await loadPlans();
    const plan = P.normalize(raw);
    const next = { ...plans };
    if (P.isEmpty(plan)) delete next[code];
    else next[code] = { ...plan, at: new Date().toISOString() };
    if (localStore) await localStore.set({ [PLAN_KEY]: next });
    plans = next;
    loadLevels();
    notify();
    return plan;
  }

  const watched = () => Array.from(new Set([...holdings, ...Object.keys(plans)]));

  // Yahoo 的最新一天有時晚幾個小時才出現；剛好只差這一天時，用交易所公布的四價補上
  function withClose(code, list) {
    const last = list[list.length - 1];
    const at = index.findIndex((row) => row[0] === snapshot?.date);
    const quote = days.get(String(snapshot?.date).replace(/-/g, "")) || {};
    const row = quote.twseQuotes?.rows?.[code] || quote.tpexQuotes?.rows?.[code];
    if (!last || at < 1 || last.date !== index[at - 1][0] || !(row?.high > 0)) return list;
    return [...list, { date: snapshot.date, open: row.open, high: row.high, low: row.low, close: row.close, volume: row.volume || 0 }];
  }

  // 持股與有計畫的股票，每個交易日抓一次一年日線（Yahoo，不占 FinMind 額度）
  async function loadLevels() {
    if (levelJob) return levelJob;
    levelJob = (async () => {
      if (!filled(levels)) levels = (await C.cacheGet("flow:levels")) || {};
      const date = snapshot?.date || "";
      const by = new Map(rows.map((row) => [row.code, row]));
      const missing = watched().filter((code) => by.has(code) && !(levels[code]?.date >= date) && !(Date.now() - (levels[code]?.tried || 0) < 30 * MINUTE));
      if (!date || !missing.length) return;
      let useBackup = Boolean(globalThis.TwStockWebEnv); // 手機讀不到 Yahoo 時改用 FinMind；額度用完就停，不逐檔再試
      await runQueue(missing.map((code) => async () => {
        const suffix = by.get(code).market === "上櫃" ? "TWO" : "TW";
        const text = await C.getText(`https://query1.finance.yahoo.com/v8/finance/chart/${code}.${suffix}?range=2y&interval=1d&events=div%2Csplit`, "yahoo", { expectedType: "json" }).catch((error) => { console.info("daily prices unavailable", code, error?.message); return ""; });
        const parsed = text ? I.parseYahooChart(text) : { rows: useBackup ? await C.finmindPrices(code).then((saved) => saved.rows, (error) => { useBackup = !error.limited; return []; }) : [] };
        // 盤中 Yahoo 會附上今天還沒收完的一筆，這裡只留到收盤資料那天
        const found = P.levelsFrom(withClose(code, parsed.rows.filter((row) => row.date <= date)));
        levels[code] = { ...(found || levels[code]), tried: Date.now() };
      }), 4, 0);
      await C.cacheSet("flow:levels", levels);
      notify();
    })().catch((error) => console.warn("moving average load failed", error?.message)).finally(() => { levelJob = null; });
    return levelJob;
  }

  /* ---------- Announcements and shareholding 公告與集保 ---------- */

  // 八張小表涵蓋所有公司；公告只公布最近一天，所以每次讀到都累積在本機兩週
  // 這次沒讀到的表 [市場, 種類]；沒讀到不能說成「沒有」
  let eventsMissing = [];
  async function loadEvents({ force = false } = {}) {
    if (!force && Date.now() - eventsAt < 30 * MINUTE) return;
    eventsAt = Date.now();
    const saved = (await C.cacheGet("flow:events")) || { at: 0, items: [] };
    const today = Q.dateKeyInTaipei();
    const use = (items) => { events = E.byCode(E.current(items, today)); notify(); };
    eventsMissing = saved.missing || [];
    use(saved.items);
    if (!force && Date.now() - saved.at < 30 * MINUTE) return;
    const sources = [
      ["punish", `${OPEN}/announcement/punish`, E.parsePunish], ["punish", `${OPEN_OTC}/tpex_disposal_information`, E.parsePunish],
      ["notice", `${OPEN}/announcement/notice`, E.parseNotice], ["notice", `${OPEN_OTC}/tpex_trading_warning_information`, E.parseNotice],
      ["exright", `${OPEN}/exchangeReport/TWT48U_ALL`, E.parseExRights], ["exright", `${OPEN_OTC}/tpex_exright_prepost`, E.parseExRights],
      ["news", `${OPEN}/opendata/t187ap04_L`, E.parseNews], ["news", `${OPEN_OTC}/mopsfin_t187ap04_O`, E.parseNews]
    ];
    let items = saved.items;
    const missing = [];
    const label = { punish: "處置", notice: "注意", exright: "除權息", news: "重大訊息" };
    await Promise.all(sources.map(async ([kind, url, parse]) => {
      try { items = [...parse(await C.getText(url, new URL(url).hostname, { expectedType: "json", timeoutMs: 60000 })), ...items]; } catch (error) { missing.push([url.startsWith(OPEN_OTC) ? "上櫃" : "上市", label[kind]]); console.info("announcement table unavailable", url, error?.message); }
    }));
    items = E.current(items, today);
    eventsMissing = missing;
    note("events", missing.map((pair) => pair.join("")).join("、"));
    if (missing.length) eventsAt = Date.now() - 20 * MINUTE; // 有缺就十分鐘後再試
    use(items);
    await C.cacheSet("flow:events", { at: missing.length ? Date.now() - 20 * MINUTE : Date.now(), items, missing });
  }

  let holdersTried = 0;
  // 每週一次、全市場一張表；本機留最近 12 週，才看得出大戶增減
  async function loadHolders({ force = false } = {}) {
    if (!holders) { holders = (await C.cacheGet("flow:holders")) || { at: 0, weeks: [] }; notify(); }
    if (!force && (Date.now() - holders.at < 12 * 60 * MINUTE || Date.now() - holdersTried < 60 * MINUTE)) return;
    holdersTried = Date.now();
    try {
      const week = E.parseShareholding(await C.getText("https://opendata.tdcc.com.tw/getOD.ashx?id=1-5", "opendata.tdcc.com.tw", { expectedType: "csv", timeoutMs: 60000 }));
      note("holders", week.date ? "" : "表格沒有日期");
      if (week.date) holders = { at: Date.now(), weeks: [...holders.weeks.filter((item) => item.date !== week.date), week].sort((a, b) => a.date.localeCompare(b.date)).slice(-12) };
      await C.cacheSet("flow:holders", holders);
    } catch (error) { note("holders", "集保網站沒有回應"); console.info("shareholding table unavailable", error?.message); }
    notify();
  }

  const holdersOf = (code) => (holders?.weeks || []).filter((week) => week.rows[code]).map((week) => ({ date: week.date, big: week.rows[code][0], huge: week.rows[code][1], people: week.rows[code][2] }));

  /* ---------- Whole-market classes 全市場分類 ---------- */

  // 只用全市場財報表就能分 A–D 與 25% 成長，不逐檔抓資料；分批算，不卡住畫面
  async function gradeMarket() {
    if (gradeJob) return gradeJob;
    gradeJob = (async () => {
      const store = await C.loadFundamentals();
      if (!store) return;
      const result = {};
      const industries = new Map(rows.map((row) => [row.code, row.industry]));
      const codes = rows.filter((row) => row.industry !== "ETF").map((row) => row.code);
      for (let start = 0; start < codes.length; start += 40) {
        codes.slice(start, start + 40).forEach((code) => {
          const shared = C.sharedRows(code, 1);
          if (!shared) return;
          const model = I.buildModel({ code, name: "", industry: industries.get(code) || "", financials: shared.financials, cashflows: shared.cashflows, balances: shared.balances, revenues: shared.revenues, officialRevenue: C.view.market?.revenues?.[code] || null, today: Q.dateKeyInTaipei() });
          const { grade, growth } = W.quick(model);
          const noCash = !Number.isFinite(model.cashflow?.ttm?.ocf);
          result[code] = { id: grade.id, label: grade.label, text: grade.text, met: growth.met, known: growth.known, next: noCash && grade.id === "AB" ? "還沒看現金流量，若為負會改列 C；打開個股會補上" : "" };
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      grades = result;
      notify();
    })().catch((error) => console.warn("market classes failed", error)).finally(() => { gradeJob = null; });
    return gradeJob;
  }

  // 清單都用同一套分類；開過個股、資料較細的以個股頁結果為準
  function verdictsNow() {
    const own = C.view.verdicts;
    const merged = Object.fromEntries(Object.entries(grades).map(([code, grade]) => [code, { grade }]));
    Object.entries(own).forEach(([code, item]) => { if (item.grade && item.grade.id !== "unknown") merged[code] = item; });
    return merged;
  }

  function overlay() {
    const calls = Object.fromEntries(Object.entries(C.view.verdicts).map(([code, item]) => [code, item.grade?.call]));
    const live = P.withQuotes(rows, quotes);
    const own = new Set(watched());
    const mineRows = live.filter((row) => own.has(row.code));
    const growth = live.filter((row) => grades[row.code]?.known === 4 && grades[row.code].met === 4);
    const liveNow = Object.fromEntries(Object.entries(liveIndex).filter(([, item]) => item.sourceDate.slice(0, 10) > (snapshot?.date || "")));
    return { rows: live, plans, quoteNote, live: liveNow, strength: strengthNow(live), verdicts: verdictsNow(), events, screens: Object.keys(grades).length ? [{ name: "25% 成長四項全過", codes: growth.map((row) => row.code) }, { name: "營收與本業都成長", codes: live.filter((row) => grades[row.code]?.id === "AB").map((row) => row.code) }] : [], attention: P.attention(mineRows, { plans, levels, calls, events, today: Q.dateKeyInTaipei(), date: snapshot?.date }), watchedCount: mineRows.length, levelsReady: mineRows.filter((row) => levels[row.code]?.date === snapshot?.date).length };
  }

  /* ---------- Intraday quotes 盤中價 ---------- */

  // Yahoo 批次報價，約晚 20 分鐘，一次 20 檔；網站說太頻繁（429）先停一分鐘，再發生就停十分鐘
  let sparkPause = 0;
  let sparkRefused = 0;
  async function sparkQuotes(stocks) {
    const found = new Map();
    const symbol = (stock) => `${stock.code}.${stock.suffix}`;
    const batches = Array.from({ length: Math.ceil(stocks.length / 20) }, (_, at) => stocks.slice(at * 20, at * 20 + 20));
    let lost = 0;
    await runQueue(batches.map((batch) => async () => {
      if (lost >= 3 || Date.now() < sparkPause) return;
      try {
        const quoted = F.parseSpark(await C.getText(`https://query1.finance.yahoo.com/v8/finance/spark?symbols=${batch.map(symbol).join(",")}&range=1d&interval=1d`, "yahoo", { expectedType: "json", timeoutMs: 8000 }));
        batch.forEach((stock) => { const quote = quoted.get(symbol(stock)); if (quote) found.set(stock.code, { ...quote, code: stock.code }); });
      } catch (error) { lost += 1; if (error?.status === 429) { sparkRefused += 1; lost = 3; sparkPause = Date.now() + (sparkRefused > 1 ? 10 : 0.9) * MINUTE; } console.info("batch quotes unavailable", error?.message); }
    }), 1, 200);
    if (found.size) sparkRefused = 0;
    return found;
  }

  /* ---------- Strength today 今天族群強弱 ---------- */

  let strengthAt = 0;
  let misPause = 0; // 證交所拒絕整批查詢後，十分鐘內不再整批問
  // 開盤日每三分鐘抓一次成交最大的約四百檔；收盤後、官方還沒公布前也抓一次
  async function updateStrength({ force = false } = {}) {
    const session = Q.twSession();
    const wanted = session.isWeekday && session.minutes >= 9 * 60 && session.dateKey > snapshot.date && closedToday !== session.dateKey;
    if (!wanted || (!force && Date.now() - strengthAt < (session.isTradingHours ? 3 : 10) * MINUTE)) return;
    strengthAt = Date.now();
    const picked = F.leadersOf(rows, themeList());
    const stocks = rows.filter((row) => picked.has(row.code)).map((row) => ({ code: row.code, suffix: row.market === "上櫃" ? "TWO" : "TW" }));
    const found = new Map();
    const take = (more) => { more.forEach((quote, code) => found.set(code, quote)); quotes = P.mergeQuotes(quotes, more, snapshot.date); notify(); };
    // 第一次先用 Yahoo（快，但約晚 20 分鐘）讓畫面有東西，再用證交所即時價蓋掉；每批隔兩秒，不密集查詢
    const first = !stocks.some((stock) => quotes.has(stock.code));
    if (first || Date.now() < misPause) take(await sparkQuotes(stocks));
    if (Date.now() >= misPause) {
      const direct = await misQuotes(stocks, 2000);
      if (direct.broken) misPause = Date.now() + 10 * MINUTE;
      take(direct.found);
      if (direct.broken && !first) take(await sparkQuotes(stocks.filter((stock) => !direct.found.has(stock.code))));
    }
    note("strength", found.size > stocks.length / 2 ? "" : "Yahoo 與證交所的即時報價都沒有回應");
    if (found.size <= stocks.length / 2) strengthAt = Date.now() - 2.5 * MINUTE; // 沒抓齊，下一分鐘再試
    // 整批都是舊日期，代表今天休市
    if (found.size > 100 && session.minutes > 550 && !Array.from(found.values()).some((quote) => quote.sourceDate === session.dateKey)) closedToday = session.dateKey;
  }

  const themeList = () => THEMES.filter(([id]) => themes.has(id)).map(([id, name]) => ({ name, codes: themes.get(id) }));
  const themeCodes = () => Object.fromEntries(themes);

  // 盤中看即時報價；沒有開盤就用最近一個交易日的收盤，同一套算法
  function strengthNow(live) {
    const session = Q.twSession();
    const picked = F.leadersOf(rows, themeList());
    const today = live.filter((row) => row.live && picked.has(row.code));
    const fresh = today.length > 200;
    const result = F.strength(fresh ? today : live.filter((row) => picked.has(row.code) && !row.live), themeList());
    // 冷門股最後成交較早，取中間那一檔的時間代表這批報價
    const times = today.map((row) => `${row.liveDate} ${row.live}`).sort();
    const time = fresh ? times[Math.floor(times.length / 2)] : "";
    const late = fresh && session.isTradingHours && session.minutes - (Number(time.slice(11, 13)) * 60 + Number(time.slice(14, 16))) > 10;
    return { ...result, live: fresh, late, trading: fresh && session.isTradingHours, date: fresh ? time.slice(0, 10) : snapshot?.date || "", time: time.slice(11, 16), index: fresh ? liveIndex.taiex?.pct ?? null : null };
  }

  // 證交所即時報價，一次 40 檔、一次一批；第一批就被拒絕便停
  async function misQuotes(stocks, pause = 300) {
    const found = new Map();
    const size = Q.DIRECT_QUOTE_MAX_CHANNELS;
    let broken = false;
    for (let at = 0; at < stocks.length && !broken; at += size) {
      const batch = stocks.slice(at, at + size);
      try {
        const text = await C.getText(Q.misBatchUrl(batch.map(Q.misExchangeKey)), Q.DIRECT_QUOTE_HOST, { expectedType: "json", timeoutMs: 8000 });
        Q.parseMisBatch(text, batch).forEach((quote, code) => found.set(code, quote));
        await new Promise((resolve) => setTimeout(resolve, pause));
      } catch (error) { broken = true; console.info("intraday quotes unavailable", error?.message); }
    }
    return { found, broken };
  }

  async function fetchQuotes(codes) {
    const by = new Map(rows.map((row) => [row.code, row]));
    const stocks = codes.filter((code) => by.has(code)).map((code) => ({ code, name: by.get(code).name, suffix: by.get(code).market === "上櫃" ? "TWO" : "TW" }));
    const { found, broken } = await misQuotes(stocks);
    let source = globalThis.TwStockWebEnv?.quoteSource() || "證交所"; // 手機的即時價可能來自 Yahoo 股市
    if (broken && found.size < stocks.length) {
      // 證交所即時報價連不上時，沒拿到的改用 Yahoo
      source = found.size ? "證交所，部分用 Yahoo、約晚 20 分鐘" : "Yahoo，約晚 20 分鐘";
      (await sparkQuotes(stocks.filter((stock) => !found.has(stock.code)))).forEach((quote, code) => found.set(code, quote));
    }
    return { found, source };
  }

  // 盤中的加權與櫃買指數；和個股分開問，其中一個失敗不影響另一個
  async function fetchLiveIndex() {
    try {
      const text = await C.getText(Q.misBatchUrl(Q.MIS_INDEX_KEYS.map((item) => item.misKey)), Q.DIRECT_QUOTE_HOST, { expectedType: "json", timeoutMs: 8000 });
      const found = Q.parseMisIndices(text);
      if (filled(found)) { liveIndex = { ...liveIndex, ...found }; note("liveIndex"); }
    } catch (error) {
      console.info("intraday index unavailable", error?.message);
      // 證交所沒回應時，加權指數改用 Yahoo；櫃買指數 Yahoo 沒有批次報價，先保留上次的
      const text = await C.getText("https://query1.finance.yahoo.com/v8/finance/spark?symbols=%5ETWII&range=1d&interval=1d", "yahoo", { expectedType: "json", timeoutMs: 8000 }).catch(() => "{}");
      const quote = F.parseSpark(text).get("^TWII");
      if (quote) { liveIndex = { ...liveIndex, taiex: { ...quote, label: "加權指數", value: quote.price } }; note("liveIndex"); } else note("liveIndex", "即時指數沒有回應");
    }
  }

  async function updateQuotes() {
    if (!snapshot) return;
    // 正在看的那一檔、持股與有計畫的排前面，其餘清單排後面
    const codes = Array.from(new Set([...(focus.length === 1 ? focus : []), ...watched(), ...focus])).slice(0, 200);
    await fetchLiveIndex();
    updateStrength().catch((error) => console.warn("group strength failed", error?.message)); // 要二十秒左右，不擋持股報價
    if (!codes.length) { notify(); return; }
    const { found, source } = await fetchQuotes(codes);
    note("quotes", found.size ? "" : "即時報價沒有回應"); // 沒抓到的下一分鐘再試
    // 開盤後還全部是舊日期，代表今天休市
    closedToday = found.size > 0 && Q.twSession().minutes > 545 && !Array.from(found.values()).some((quote) => quote.sourceDate === Q.twSession().dateKey) ? Q.twSession().dateKey : "";
    quotes = P.mergeQuotes(quotes, found, snapshot.date);
    const latest = Array.from(quotes.values()).map((quote) => `${quote.sourceDate} ${quote.sourceTime}`).sort().pop();
    quoteNote = latest ? `${Q.twSession().isTradingHours ? "盤中價" : "今天最後成交價"}到 ${latest.slice(5, 16).replace("-", "/")}（${source}）；法人與融資是 ${snapshot.date.slice(5).replace("-", "/")} 收盤後的數字。` : "";
    notify();
  }

  // 只在畫面看得到、而且是交易時段才查價；收盤後改等官方收盤資料
  async function tick() {
    clearTimeout(polling);
    if (document.hidden) return;
    const plan = Q.quotePollPlan(new Date(), { intervalMs: MINUTE, holiday: closedToday === Q.twSession().dateKey });
    if (!snapshot) { polling = setTimeout(tick, 3000); return; }
    const session = Q.twSession();
    // 收盤後到官方公布之間，最後成交價也要補一次，不能停在昨天
    const gap = !plan.poll && session.isWeekday && session.minutes >= 9 * 60 && session.dateKey > snapshot.date && closedToday !== session.dateKey;
    if (plan.poll || gap) await updateQuotes().catch((error) => console.warn("quote update failed", error?.message));
    else if (quotes.size) {
      quotes = P.mergeQuotes(quotes, new Map(), snapshot.date);
      if (!quotes.size) { quoteNote = ""; notify(); }
    }
    if (Date.now() - checkedAt >= 10 * MINUTE) sync();
    clearTimeout(polling);
    polling = setTimeout(tick, offline ? MINUTE : plan.poll ? plan.intervalMs : 10 * MINUTE);
  }

  /* ---------- Keeping everything current 自動更新 ---------- */

  // 分頁看得到時每十分鐘檢查一次，各來源依自己的更新頻率決定要不要真的去抓；按「立即更新」則全部重新查
  function sync({ force = false, code = "" } = {}) {
    if (force && Date.now() - forcedAt < MINUTE) return Promise.resolve("剛剛更新過，請隔一分鐘再按。");
    if (navigator.onLine === false) { offline = true; notify(); return Promise.resolve("沒有網路，連上後會自動更新。"); }
    if (force) forcedAt = Date.now();
    checkedAt = Date.now();
    offline = false;
    const start = (id, run, forced = force) => {
      if (inflight.has(id)) return inflight.get(id);
      const net = globalThis.TwStockNet;
      const before = net?.gaps || 0;
      const job = run({ force: forced }).catch((error) => console.warn("update failed", id, error)).finally(() => {
        inflight.delete(id);
        // 這一輪有缺是因為斷線，一分鐘後就補，不等平常的間隔；仍斷線就下一分鐘再試
        if (net && net.gaps > before) {
          offline = net.down();
          clearTimeout(recovery.get(id));
          recovery.set(id, setTimeout(() => { if (!document.hidden && navigator.onLine) start(id, run, true); else checkedAt = 0; }, MINUTE));
        }
        C.cacheSet("flow:sync", { log });
        notify();
      });
      inflight.set(id, job);
      return job;
    };
    const jobs = [start("market", refresh), start("events", loadEvents), start("holders", loadHolders), start("risk", loadRiskInputs), start("futures", loadFutures), start("world", loadWorld)];
    const first = [];
    if (force) first.push(start("quotes", updateQuotes));
    if (force && code) first.push(start("stock", () => C.loadBundle(code, { force: true })));
    notify();
    // 個股頁只等報價和那一檔，不等全市場
    return Promise.all(code ? first : jobs.concat(first)).then(() => "");
  }

  // 給畫面看的更新狀態：每種資料的日期、上次成功時間、這次有沒有失敗
  function status() {
    const session = Q.twSession();
    const keys = index.slice(-DAYS - 1).map((row) => row[0].replace(/-/g, ""));
    const text = (key) => (key ? `${key.slice(0, 4)}-${key.slice(4, 6)}-${key.slice(6)}` : "");
    const daily = (name, ids, rule) => {
      const found = D.dailyState(ids, keys, (id, key) => Boolean(days.get(key)?.[id]), session);
      const at = Math.max(0, ...ids.map((id) => days.get(found.date)?.[id]?.at || 0));
      return { name, rule, ...found, date: text(found.date), at, loading: inflight.has("market") && found.late, error: found.late && ids.some((id) => failed.has(id)) ? "官方網站沒有回應" : "" };
    };
    const market = C.view.market;
    const official = C.view.official;
    const store = C.view.fundamentals;
    const newest = (list) => Object.values(list || {}).map((row) => row.date || "").sort().pop() || "";
    const newestPeriod = (kind) => Object.entries(store?.[kind] || {}).filter(([, list]) => Object.keys(list).length > 300).map(([period]) => period).sort().pop() || "";
    const lost = (word) => (market?.failures || []).filter((line) => line.includes(word)).map((line) => line.split("：")[0]).join("、");
    const latest = Array.from(quotes.values()).map((quote) => `${quote.sourceDate} ${quote.sourceTime}`).sort().pop();
    const of = (id) => ({ at: log[id]?.at || 0, error: log[id]?.error || "", loading: inflight.has(id) && !log[id]?.at });
    const phone = globalThis.TwStockWebEnv;
    const alone = Boolean(phone && !phone.hasRelay());
    const items = [
      { off: Boolean(phone && !phone.canQuote()), name: "盤中價、大盤指數、族群強弱", rule: "交易時段：持股與指數每分鐘，族群每三分鐘", date: latest || liveIndex.taiex?.sourceDate || (session.isQuoteWindow ? "" : "收盤後改用官方收盤價"), at: Math.max(of("quotes").at, of("strength").at, of("liveIndex").at), error: session.isQuoteWindow ? of("strength").error || of("quotes").error || of("liveIndex").error : "" },
      { name: "加權指數日線", rule: "每 30 分鐘檢查", date: index[index.length - 1]?.[0] || "", ...of("index") },
      daily("每日收盤行情", ["twseQuotes", "tpexQuotes"], "每個交易日約 15:00 後"),
      daily("三大法人買賣超", ["totals", "twseInst", "tpexInst"], "每個交易日約 15:30 後，18:00 後再核對一次"),
      { name: "台指期法人未平倉", rule: "每個交易日約 15:00 後", date: Object.keys(futures.days || {}).sort().pop() || "", ...of("futures") },
      { name: "台指期夜盤", rule: globalThis.TwStockWebEnv ? "手機只有上一個夜盤的收盤，每小時檢查" : "每 10 分鐘；停在籌碼夜盤頁時每分鐘", date: world.night?.date || world.lastNight?.date || "", ...of("night") },
      { name: "美股權值股", rule: "每 10 分鐘；美股盤中停在籌碼夜盤頁時每分鐘", date: Object.values(world.us || {}).map((row) => row.date).sort().pop() || "", ...of("us") },
      daily("融資融券", ["twseMargin", "tpexMargin"], "每個交易日約 20:30 後"),
      { name: "本益比、淨值比、殖利率", rule: "每 4 小時檢查", date: newest(market?.valuations), at: market?.fetchedAt || 0, error: lost("本益比") },
      { name: "月營收", rule: "每 4 小時檢查，公司每月 10 日前公布", date: newestPeriod("revenue"), at: market?.fetchedAt || 0, error: lost("月營收") },
      { name: "季財報", rule: "每天檢查，公司每季公布一次", date: newestPeriod("income"), at: official?.fetchedAt || 0, error: official?.failures?.length ? `${official.failures.length} 張表沒有回應` : "" },
      { name: "重大訊息、處置、注意、除權息", rule: "每 30 分鐘檢查", ...of("events") },
      { name: "大戶持股（集保）", rule: "每 12 小時檢查，每週公布一次", date: holders?.weeks?.[holders.weeks.length - 1]?.date || "", at: holders?.at || 0, error: of("holders").error },
      { off: alone && !riskInputs.vix, name: "VIX、全市場融資、十年線", rule: "每 6 小時檢查", date: riskInputs.vix?.date || "", ...of("risk"), ...(of("risk").at ? {} : { at: riskInputs.at || 0 }) },
      { off: alone && !themes.size, name: "產業與題材分類", rule: "每 30 天檢查，很少變動", ...of("themes") },
      { name: "公司 5+5 介紹", rule: "查證後人工整理，隨外掛改版更新", manual: true }
    ];
    return { ...D.summarize(items), checkedAt, busy: inflight.size > 0, offline, blocked: Date.now() - forcedAt < MINUTE, close: snapshot?.date || "", quoteTime: latest || "" };
  }

  function watch(codes) {
    const added = codes.some((code) => !focus.includes(code) && !quotes.has(code));
    focus = codes.slice(0, 120);
    if (added) { clearTimeout(polling); polling = setTimeout(tick, 200); }
  }

  async function market() {
    await C.ready;
    await loadPlans();
    document.addEventListener("visibilitychange", () => { if (!document.hidden) tick(); });
    addEventListener("online", () => { offline = false; checkedAt = 0; tick(); });
    addEventListener("offline", () => { offline = true; notify(); });
    const past = await C.cacheGet("flow:sync");
    if (past) log = past.log || {};
    const [saved, line, own] = await Promise.all([C.cacheGet("flow:view"), C.cacheGet("flow:index"), C.cacheGet("flow:holdings")]);
    index = line || [];
    holdings = own || [];
    rows = saved?.rows || [];
    // 目前持股沿用舊版設定；整包狀態很大，讀完只留代號
    globalThis.chrome?.storage?.local?.get("tsmcTerafabStockRadarV1", (result) => {
      const own = result?.tsmcTerafabStockRadarV1?.holdings;
      if (!Array.isArray(own)) return; // 讀不到設定時沿用上次的；讀到空清單就是使用者清空了
      const codes = own.map((item) => item.code).filter(Boolean);
      if (codes.join() !== holdings.join()) { holdings = codes; C.cacheSet("flow:holdings", codes); tell(); loadLevels(); }
    });
    sync();
    setTimeout(tick, 1500);
    if (!saved) return new Promise((resolve) => { const first = () => { if (!snapshot) return; listeners.delete(first); resolve(snapshot); }; listeners.add(first); });
    gradeMarket();
    snapshot = { ...saved.data, note: `先顯示上次的資料（${saved.data.date}），正在檢查有沒有新的。`, ...mine() };
    return snapshot;
  }

  /* ---------- One stock 個股 ---------- */

  const grossMargin = (code) => { const row = C.view.official?.rows?.[code]; return row?.revenue > 0 && Number.isFinite(row.grossProfit) ? row.grossProfit / row.revenue * 100 : null; };

  function peersOf(code) {
    const group = C.peerGroup(code);
    if (!group) return null;
    const by = new Map(rows.map((row) => [row.code, row]));
    const shape = (row) => ({ code: row.code, name: row.name, pe: row.pe, pb: row.pb, yoy: row.yoy, cum: row.cumYoy, gm: grossMargin(row.code), pct5: by.get(row.code)?.pct5, inst5: by.get(row.code)?.inst5 });
    const node = C.view.chains.get(code).groups[group.options.find((item) => item.selected)?.index ?? 0];
    const margins = node.companies.map((company) => grossMargin(company.code)).filter(Number.isFinite);
    const me = group.rows.find((row) => row.code === code) || { code, name: by.get(code)?.name || code };
    return { all: group.total, node, options: group.options, peMed: group.median.pe, me: shape(me), rows: group.rows.filter((row) => row.code !== code).slice(0, 7).map(shape), gmMed: I.median(margins), gmN: margins.length };
  }

  // FinMind 的法人資料通常晚一天，用已抓到的全市場表補上最新幾天
  function addFlows(code) {
    const part = C.view.bundles.get(code)?.parts?.institutional;
    if (!part?.rows?.length) return;
    const last = part.rows[part.rows.length - 1].date;
    usableKeys().forEach((key) => {
      const date = `${key.slice(0, 4)}-${key.slice(4, 6)}-${key.slice(6)}`;
      const record = dayRecord(key);
      const item = record.institutional[code];
      if (date <= last || !item) return;
      [["Foreign_Investor", item.foreign], ["Investment_Trust", item.trust], ["Dealer_self", item.dealer]].forEach(([name, value]) => part.rows.push({ date, name, buy: Math.max(0, value || 0), sell: Math.max(0, -(value || 0)) }));
    });
  }

  // 相對強弱的起算日固定在月底，一個月才換一次，全市場表不用每天重抓
  function anchorDates() {
    const last = index[index.length - 1]?.[0];
    if (!last) return [];
    return [3, 6, 12].map((months) => {
      const at = new Date(Date.UTC(Number(last.slice(0, 4)), Number(last.slice(5, 7)) - months, 0)).toISOString().slice(0, 10);
      return { months, date: index.filter((row) => row[0] <= at).pop()?.[0] };
    }).filter((item) => item.date);
  }

  function anchorsFor(code) {
    const now = new Map(rows.map((row) => [row.code, row.close]));
    const node = peersOf(code)?.node;
    return anchorDates().map((anchor) => {
      const closes = anchors.get(anchor.date.replace(/-/g, "")) || {};
      // 分割會讓漲跌幅失真，明顯不合理的比值不列入同業中位數
      const moves = (node?.companies || []).filter((company) => company.code !== code).map((company) => now.get(company.code) / closes[company.code]).filter((value) => value > 0.2 && value < 8).map((value) => (value - 1) * 100);
      return { ...anchor, peers: moves.length >= 3 ? I.median(moves) : null };
    });
  }

  function analyse(code) {
    const model = C.modelFor(code);
    const parts = C.view.bundles.get(code)?.parts || {};
    const own = C.personal();
    const framework = W.build(model, {
      balances: parts.balances?.rows, margins: parts.margins?.rows, prices: parts.prices?.rows, issued: C.view.official?.shares?.[code],
      forwardEps: own.notes[code]?.forwardEps, line: own.abLine, index, anchors: anchorsFor(code)
    });
    return { model, framework };
  }

  const remember = (model, framework) => C.rememberVerdict(model, { id: framework.grade.id, label: framework.grade.label, text: framework.grade.text, next: framework.next[0] || "", call: framework.margin?.estimate?.calls.find((row) => row.line === 120)?.price || null });

  function itemFor(code, waiting) {
    addFlows(code);
    const daily = C.view.bundles.get(code)?.parts?.prices;
    if (daily?.rows?.length) daily.rows = withClose(code, daily.rows);
    const { model, framework } = analyse(code);
    const parts = C.view.bundles.get(code)?.parts || {};
    const row = rows.find((item) => item.code === code);
    const chain = C.view.chains.get(code);
    const peers = peersOf(code);
    const nodes = chain?.groups?.length ? chain.groups : chain?.chains || [];
    const chosen = peers?.node;
    const chains = nodes.map((node) => ({ industry: node.industry, node: node.name || node.node, stage: node.stage, id: node.industryId ? node.id : "", industryId: node.industryId })).sort((a, b) => (b.node === chosen?.name && b.industry === chosen?.industry) - (a.node === chosen?.name && a.industry === chosen?.industry));
    const limited = Object.values(parts).some((part) => part.limited);
    if (!waiting && model.technical.ready) remember(model, framework);
    return {
      model, framework, officialReady: Boolean(C.view.official), line: C.personal().abLine || "", live: true, profile: chain?.profile || {}, chains, peers, notes: C.personal().notes[code], plan: plans[code], quote: quotes.get(code), intro: introRows[code], introsReady: Object.keys(introRows).length > 0, events: events[code] || [], eventsMissing: eventsMissing.filter(([market]) => market === (row?.market || market)).map(([, kind]) => kind), holders: holdersOf(code), sources: C.sourceRows(code, model),
      chainNote: chain ? chain.error : "產業資料讀取中。",
      rows: (parts.prices?.rows || []).slice(-490).map((row) => [row.date, row.open, row.high, row.low, row.close, Math.round((row.volume || 0) / 1000)]),
      marginDays: (parts.margins?.rows || []).slice(-40).map((row) => [row.date, row.MarginPurchaseTodayBalance]),
      limited,
      pending: waiting ? "正在更新這檔的資料，先顯示已有的部分。" : limited ? "FinMind 每小時免費額度用完了，缺的部分約一小時後再打開就會補上。" : ""
    };
  }

  // 查證過的公司介紹，隨外掛附上；第一次打開個股時才讀
  let intros = null;
  async function loadIntros() {
    // 手機版的公司介紹由使用者自己帶進來，公開網站上沒有這個檔案
    intros ||= (globalThis.TwStockWebEnv ? TwStockCacheRepository.get("phone:profiles") : fetch("data/company_profiles.json").then((response) => (response.ok ? response.json() : null))).then((file) => (file?.schema === 1 ? file.profiles : {})).catch(() => ({}));
    introRows = await intros;
  }
  let introRows = {};

  async function stock(code, onUpdate = () => {}) {
    await loadIntros();
    C.view.code = code; // 筆記與「複製提問」沿用個股透視的程式，靠這個欄位知道是哪一檔
    let waiting = true;
    const update = () => onUpdate(itemFor(code, waiting));
    const saved = C.view.bundles.get(code) || (await C.cacheGet(`stock:${code}`));
    if (saved) C.view.bundles.set(code, saved);
    const jobs = [C.loadChain(code).then(update, () => null), C.loadMarket().then(update, () => null), C.loadOfficial().then(update, () => null)];
    const bundle = C.loadBundle(code, { onUpdate: update }).then(() => { waiting = false; update(); }, () => { waiting = false; update(); });
    Promise.all([...jobs, bundle]).catch(() => null);
    return itemFor(code, true);
  }

  async function compare(a, b) {
    await Promise.all([a, b].map((code) => C.loadBundle(code)));
    return [a, b].map((code) => { const { model, framework } = analyse(code); return { ...model, framework }; });
  }

  /* ---------- Lists 清單 ---------- */

  async function importList(name, text) {
    const parsed = I.parseWatchlistPaste(text);
    if (!parsed.stocks.length) throw new Error("沒有認出股票代號。");
    const own = C.personal();
    const title = name || parsed.suggestedName || `清單 ${own.groups.length + 1}`;
    const at = own.groups.findIndex((group) => group.name === title);
    if (at >= 0) own.groups[at] = { name: title, stocks: parsed.stocks };
    else own.groups.push({ name: title, stocks: parsed.stocks });
    await C.savePersonal();
    tell();
    return { name: title, count: parsed.stocks.length };
  }

  async function removeList(name) {
    const own = C.personal();
    own.groups = own.groups.filter((group) => group.name !== name);
    await C.savePersonal();
    tell();
  }

  async function analyze() {
    if (analyzing) { analyzing = false; return; }
    analyzing = true;
    const codes = Array.from(new Set(mine().mine.flatMap((group) => group.codes))).sort((a, b) => (C.view.verdicts[a]?.at || 0) - (C.view.verdicts[b]?.at || 0));
    let done = 0;
    let limited = false;
    await C.loadMarket();
    await runQueue(codes.map((code) => async () => {
      if (!analyzing || limited) return;
      const bundle = await C.loadBundle(code, { light: true });
      if (Object.values(bundle.parts).some((part) => part.limited)) { limited = true; return; }
      const { model, framework } = analyse(code);
      remember(model, framework);
      done += 1;
      analysis = `已分析 ${done}／${codes.length} 檔`;
      tell();
    }), 2, 0);
    analysis = limited ? `已分析 ${done}／${codes.length} 檔，FinMind 每小時免費額度用完了，約一小時後再按會接著做。` : analyzing ? `${done} 檔都分析完了。` : `已停止，完成 ${done}／${codes.length} 檔。`;
    analyzing = false;
    tell();
  }

  // A／B 分界只是呈現選項，存下來後把清單裡已分析的重新標一次
  async function setLine(value) {
    C.personal().abLine = value;
    await C.savePersonal();
    for (const code of Object.keys(C.view.verdicts)) {
      const saved = C.view.bundles.get(code) || (await C.cacheGet(`stock:${code}`));
      if (!saved) continue;
      C.view.bundles.set(code, saved);
      const { model, framework } = analyse(code);
      remember(model, framework);
    }
    tell();
  }

  globalThis.TwStockAppSource = {
    // 產業鏈地圖要的原料：環節名單、月營收、本益比、3／6／12 個月前的收盤價
    chain: (id) => C.loadIndustry(id),
    chainFacts: () => ({ revenues: C.view.market?.revenues || {}, valuations: C.view.market?.valuations || {}, anchors: anchorDates().map((anchor) => ({ ...anchor, closes: anchors.get(anchor.date.replace(/-/g, "")) || null })) }),
    world: worldView, watchWorld,
    live: true, status, sync, market, stock, compare, importList, removeList, analyze, setLine, savePlan, watch, themeCodes, item: (code) => itemFor(code, false), stocks: async () => rows,
    current: () => { const { rows: live, ...extra } = overlay(); return { data: snapshot && { ...snapshot, ...mine(), ...extra }, rows: live }; }, subscribe: (listener) => listeners.add(listener), refresh
  };
}
