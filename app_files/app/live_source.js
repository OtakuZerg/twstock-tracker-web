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
  const T = globalThis.TwStockFlowTrend;
  const G = globalThis.TwStockGroups;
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
  let againCount = 0;
  let events = {};
  let eventsAt = 0;
  let holders = null;
  let grades = {};
  let gradeJob = null;

  const tell = () => { clearTimeout(timer); timer = setTimeout(() => { save(); notify(); }, 250); };
  const note = (id, error = "") => { log[id] = error ? { ...log[id], error } : { at: Date.now(), error: "" }; };
  const notify = () => listeners.forEach((listener) => listener());
  const taipeiDate = (time) => new Date(time + 8 * 3600000).toISOString().slice(0, 10);
  const taipeiKey = (time) => new Date(time + 8 * 3600000).toISOString().slice(0, 10).replace(/-/g, "");

  /* ---------- Whole market 全市場 ---------- */

  function dayRecord(key) {
    const day = days.get(key) || {};
    const gaps = [day.twseInst ? "" : "上市", day.tpexInst ? "" : "上櫃"].filter(Boolean);
    return { date: key, gaps, quotes: { ...day.twseQuotes?.rows, ...day.tpexQuotes?.rows }, institutional: { ...day.twseInst?.rows, ...day.tpexInst?.rows }, margins: { ...day.twseMargin?.rows, ...day.tpexMargin?.rows }, sectors: day.twseQuotes?.sectors, totals: day.totals?.rows, otc: day.tpexTotals?.rows, marginTotal: day.twseMargin?.total };
  }

  // 法人資料約下午四點後公布；公布前先用前一個完整交易日，並把日期標在畫面上
  // 第一次打開時證交所可能擋下法人表：一天完整的都沒有，就先用只有行情的那一天，法人欄位留空，不讓整頁空等
  function usableKeys() {
    const keys = Array.from(days.keys()).sort().filter((key) => days.get(key).twseQuotes);
    const whole = keys.filter((key) => days.get(key).twseInst && days.get(key).totals);
    return whole.length ? whole.slice(-DAYS) : keys.slice(-1);
  }

  /* ---------- Risk reminders 風險提醒 ---------- */

  let riskInputs = {};
  // 六小時查一次：VIX、十年週線（Yahoo）、全市場融資餘額（FinMind，一次請求）
  async function loadRiskInputs({ force = false } = {}) {
    const saved = filled(riskInputs) ? riskInputs : (await C.cacheGet("flow:risk")) || {};
    if (saved !== riskInputs) { riskInputs = saved; tell(); }
    if (!force && Date.now() - (saved.at || 0) < 6 * 60 * MINUTE) return;
    const chart = (symbol, range, interval) => C.getText(`https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?range=${range}&interval=${interval}`, "yahoo", { expectedType: "json" }).then(K.parseCloses);
    const since = new Date(Date.now() - 60 * 24 * 60 * MINUTE).toISOString().slice(0, 10);
    let [vix, weeks, margins] = await Promise.all([
      chart("%5EVIX", "5d", "1d").then((list) => list[list.length - 1]).catch(() => null),
      chart("%5ETWII", "10y", "1wk").catch(() => []),
      C.getText(`https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockTotalMarginPurchaseShortSale&start_date=${since}`, "finmind", { expectedType: "json" }).then((text) => K.parseMargins(JSON.parse(text).data)).catch(() => [])
    ]);
    // 手機讀不到 Yahoo：VIX 改用 FinMind；十年線一次要讀十年日線，每週更新一次就夠
    const day = (row) => ({ date: row.date, close: Number(row.close ?? row.Close) });
    if (!vix) vix = await finmind("USStockPrice", "^VIX", taipeiDate(Date.now() - 10 * 24 * 60 * MINUTE)).then((list) => list.map(day).filter((row) => row.close > 0).pop() || null).catch(() => null);
    let tenYear = weeks.length >= 500 ? weeks.reduce((sum, row) => sum + row.close, 0) / weeks.length : saved.tenYear;
    let tenYearAt = weeks.length >= 500 ? Date.now() : saved.tenYearAt || 0;
    if (weeks.length < 500 && Date.now() - tenYearAt > 7 * 24 * 60 * MINUTE) {
      const list = (await finmind("TaiwanStockPrice", "TAIEX", taipeiDate(Date.now() - 3653 * 24 * 60 * MINUTE)).catch(() => [])).map(day).filter((row) => row.close > 0);
      if (list.length > 2300) { tenYear = list.reduce((sum, row) => sum + row.close, 0) / list.length; tenYearAt = Date.now(); }
    }
    const missed = !vix || !tenYear || !margins.length;
    riskInputs = {
      at: missed ? Date.now() - 5 * 60 * MINUTE : Date.now(), // 有缺就一小時後再試
      vix: vix ? { date: vix.date, close: vix.close } : saved.vix, margins: margins.length ? margins : saved.margins,
      tenYear, tenYearAt
    };
    note("risk", [vix ? "" : "VIX", tenYear ? "" : "十年線", margins.length ? "" : "全市場融資"].filter(Boolean).join("、"));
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
    // 還沒有資料的先讀，額度用完時每次都能多補幾檔
    const order = F.US.slice().sort((a, b) => String(world.us?.[a[0]]?.date || "").localeCompare(String(world.us?.[b[0]]?.date || "")));
    await runQueue(order.map(([symbol]) => async () => {
      if (stop) return;
      const row = await finmind("USStockPrice", symbol, since).then(F.parseUsRows).catch(() => { stop = true; return null; });
      if (row && !(world.us?.[symbol]?.date > row.date)) closes[symbol] = row;
    }), 4, 100);
    if (stop) world.usTried = Date.now() - 2 * 60 * MINUTE; // 額度用完：一小時後接著補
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

  function risksOf(line, date, stocks) {
    const moved = stocks.filter((row) => Number.isFinite(row.pct5));
    return K.evaluate({
      index: line, vix: riskInputs.vix, tenYear: riskInputs.tenYear, margins: (riskInputs.margins || []).filter((row) => row.date <= date),
      breadth: moved.length > 500 ? moved.filter((row) => row.pct5 > 0).length / moved.length * 100 : null,
      limitDown: stocks.length ? stocks.filter((row) => row.pct <= -9.5).length : null
    });
  }

  function build() {
    const keys = usableKeys();
    if (!keys.length || !index.length) return null;
    const lastKey = keys[keys.length - 1];
    const expected = index.map((row) => row[0].replace(/-/g, "")).filter((key) => key <= lastKey).slice(-DAYS);
    const complete = expected.length === DAYS && expected.every((key) => keys.includes(key)); // 中間缺一天，近 5 日就不完整
    // 中間少一天時仍用正確的起算日算漲跌；缺的那天法人留空，不當成 0
    const records = expected.map(dayRecord);
    // 上市法人表還沒讀到：上櫃的也先不加總，不把一小部分說成整個產業
    const flowless = !days.get(lastKey).twseInst || !days.get(lastKey).totals;
    if (flowless) records.forEach((record) => { record.institutional = {}; record.gaps = ["上市", "上櫃"]; });
    const read = records.filter((record) => keys.includes(record.date));
    const last = records[records.length - 1];
    const revenues = C.view.market?.revenues || {};
    const industries = Object.fromEntries(Object.values(revenues).map((row) => [row.code, row.industry]));
    // 櫃買收盤還沒到時沿用前一天的股票清單會混淆日期，所以只列已到的市場
    rows = F.buildStocks(records, industries, { funds: true });
    const stocks = rows.filter((row) => row.industry !== "ETF");
    const date = `${last.date.slice(0, 4)}-${last.date.slice(4, 6)}-${last.date.slice(6)}`;
    const line = index.filter((row) => row[0] <= date);
    const technical = I.buildTechnical(line.map(([day, open, high, low, close]) => ({ date: day, open, high, low, close, volume: 0 })));
    const by = new Map(rows.map((row) => [row.code, row]));
    let margin = null;
    const totals = read.map((record) => { margin = record.marginTotal || margin; return { date: record.date, ...record.totals, otc: record.otc || null, margin }; });
    // 手機沒接中繼時，上櫃只有網站開始整理那天以後的資料
    const otcDays = read.filter((record) => !record.gaps.includes("上櫃")).length;
    const growing = Boolean(globalThis.TwStockWebEnv && !globalThis.TwStockWebEnv.hasRelay() && otcDays && otcDays < read.length && days.get(last.date).tpexQuotes && !last.gaps.length);
    const late = [!flowless && !growing && otcDays < read.length || !days.get(last.date).tpexQuotes ? "上櫃股票" : "", flowless ? "三大法人買賣超" : "", complete ? "" : "近 5 日的部分日期", filled(industries) ? "" : "產業分類", last.marginTotal ? "" : "當日融資"].filter(Boolean);
    return {
      date, index: line, technical, totals, complete, flowless, futures: Object.entries(futures.days || {}).sort().slice(-2).map(([day, net]) => ({ date: day, ...net })), marginDate: last.marginTotal ? date : "", daysRead: read.slice(-5).length, industries: F.buildIndustries(stocks, last.sectors, records[0].sectors || {}, records[records.length - 2]?.sectors || {}),
      up: stocks.filter((row) => row.pct > 0).length, down: stocks.filter((row) => row.pct < 0).length,
      risks: risksOf(line, date, stocks),
      note: [late.length ? `資料日期 ${date}。${late.join("、")}${pending ? "還在讀取，目前數字先不含這部分。" : "這次沒抓到，稍後會再試。"}` : "", growing ? `上櫃行情與法人從 12/22 起每天累積，目前 ${otcDays} 天；滿 6 天後才有上櫃的近 5 日漲跌。` : ""].join(""),
      themes: THEMES.filter(([id]) => themes.has(id)).map(([id, name]) => { const codes = themes.get(id).filter((code) => by.has(code)); return { id, name, codes, ...F.summarize(name, codes.map((code) => by.get(code))) }; }),
      ...mine()
    };
  }

  // 「持股及觀察名單」是一份：舊版設定裡的持股，加上在這裡貼的（存在 personal.groups）
  const ownCodes = () => Array.from(new Set([...holdings, ...C.personal().groups.filter((group) => globalThis.TwStockOwnLists.isMine(group.name)).flatMap((group) => group.stocks.map((stock) => stock.code))]));

  function mine() {
    const { MINE, isMine } = globalThis.TwStockOwnLists;
    // 這一份固定排在最前面，空的也列出來，點進去就能貼上代號
    return {
      mine: [{ name: MINE, codes: ownCodes() }, ...C.personal().groups.filter((group) => !isMine(group.name)).map((group) => ({ name: group.name, codes: group.stocks.map((stock) => stock.code), removable: true }))],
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

  async function loadIndex(most = 12) {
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
      for (let back = 1; back <= most; back += 1) {
        const day = new Date(Date.UTC(Number(taipeiKey(Date.now()).slice(0, 4)), Number(taipeiKey(Date.now()).slice(4, 6)) - 1 - back, 1)).toISOString().slice(0, 10).replace(/-/g, "");
        if (Array.from(merged.keys()).some((date) => date.startsWith(`${day.slice(0, 4)}-${day.slice(4, 6)}`))) continue;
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
      if (force || !index.length || Date.now() - (log.index?.at || 0) > 30 * MINUTE || log.index?.error) await loadIndex(index.length ? 12 : 4); // 第一次先要四個月，畫面早點出來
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
        jobs[market].push(Object.assign(() => load(market === "tpex"), { table: id }));
      }));
      pending = jobs.twse.length + jobs.tpex.length;
      const names = C.loadMarket({ force }).then(tell);
      const official = C.loadOfficial({ force }).then(tell, () => null); // 同業毛利率與股數，在背景備好
      // 證交所連續請求太快會回 307 拒絕，所以一次一張、中間停頓，失敗的最後再試一次；櫃買很慢，兩邊互不等待
      const twse = async () => {
        // 手機由 web_env.js 控制速度，四種表各排一列：一種被擋時不耽誤其他三種
        if (globalThis.TwStockWebEnv) await Promise.all(TABLES.filter((table) => table[1] === "twse").map(([id]) => runQueue(jobs.twse.filter((job) => job.table === id), 1, 0)));
        else await runQueue(jobs.twse, 1, 700);
        if (index.length < 240) await loadIndex();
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
    })().finally(() => {
      running = null; pending = 0;
      // 官方網站偶爾拒絕其中一天：兩分鐘後再補，連續五次仍不行就回到平常的十分鐘
      againCount = failed.size ? againCount + 1 : 0;
      if (failed.size && againCount <= 5) checkedAt = Math.min(checkedAt, Date.now() - 8 * MINUTE);
      tell();
    });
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

  const watched = () => Array.from(new Set([...ownCodes(), ...Object.keys(plans)]));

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
  function gradeOne(code, industry) {
    const shared = C.sharedRows(code, 1);
    if (!shared) return null;
    const model = I.buildModel({ code, name: "", industry, financials: shared.financials, cashflows: shared.cashflows, balances: shared.balances, revenues: shared.revenues, officialRevenue: C.view.market?.revenues?.[code] || null, today: Q.dateKeyInTaipei() });
    const { grade, growth } = W.quick(model);
    if (grade.id === "unknown") return null;
    const noCash = !Number.isFinite(model.cashflow?.ttm?.ocf);
    return { id: grade.id, label: grade.label, text: grade.text, met: growth.met, known: growth.known, next: `${factsText(code)}${noCash && grade.id === "AB" ? "。還沒看現金流量，若為負會改列 C；打開個股會補上" : ""}` };
  }

  // 還不能分類的股票，也先寫出官方已公布的數字和不能分類的原因，不留空白
  const percent = (value) => `${value > 0 ? "+" : ""}${value.toFixed(1)}%`;
  function factsText(code) {
    const period = G.latestPeriod(C.view.fundamentals);
    const income = C.view.fundamentals?.income || {};
    const now = income[period]?.[code];
    const before = income[`${Number(period.slice(0, 4)) - 1}${period.slice(4)}`]?.[code];
    const cum = C.view.market?.revenues?.[code]?.cumYoy;
    const span = period ? `今年到第${"一二三四"[Number(period.slice(5)) - 1]}季` : "";
    const net = !now || !Number.isFinite(now[5]) ? "" : now[5] <= 0 ? `${span}虧損` : before?.[5] > 0 ? `${span}淨利年增 ${percent((now[5] / before[5] - 1) * 100)}` : before ? `${span}轉虧為盈` : `${span}有賺錢`;
    // 去年同期的損益表還沒有時，用近四季每股盈餘和一年前比
    const eps = before ? null : epsYear(code);
    return [Number.isFinite(cum) ? `累計營收年增 ${percent(cum)}` : "", eps?.text && !/虧損/.test(net) ? eps.text : net].filter(Boolean).join("，");
  }
  function epsYear(code) {
    const { trailing } = G.yearly(C.view.fundamentals, code, epsTables);
    if (!trailing?.now || !trailing.base) return null;
    const [now, base] = [trailing.now, trailing.base];
    const up = now.loss ? -1 : base.loss || now.eps > base.eps ? 1 : -1;
    return { up, loss: now.loss, text: now.loss ? "近四季合計虧損" : base.loss ? `近四季轉虧為盈，每股盈餘約 ${now.eps.toFixed(2)} 元` : `近四季每股盈餘約 ${now.eps.toFixed(2)} 元，比一年前 ${percent((now.eps / base.eps - 1) * 100)}` };
  }

  function basicOne(code) {
    const facts = factsText(code);
    const { quarters } = globalThis.TwStockMarketFundamentals.coverage(C.view.fundamentals, code);
    const why = quarters >= 8 ? "缺月營收，還不能分 A–D" : triedIncome.get(code)?.short ? `連續財報只有 ${triedIncome.get(code).short} 季，滿 8 季才能分 A–D` : Date.now() < fillPause ? "FinMind 每小時額度用完，約一小時後接著補去年的財報" : "正在補去年的財報，補到就分 A–D";
    const cum = C.view.market?.revenues?.[code]?.cumYoy;
    const eps = epsYear(code);
    const sign = !eps || !Number.isFinite(cum) ? "" : eps.loss ? "：近一年虧損" : eps.up > 0 && cum > 0 ? "：營收獲利都增" : eps.up < 0 && cum < 0 ? "：營收獲利都減" : cum > 0 ? "：營收增、獲利減" : "：營收減、獲利增";
    return { id: "basic", label: `初看${sign}`, text: facts || "這一季的財報還沒有資料", next: why };
  }

  let basics = {};
  async function gradeMarket() {
    if (gradeJob) return gradeJob;
    gradeJob = (async () => {
      const store = await C.loadFundamentals();
      if (!store) return;
      const result = {};
      const rest = {};
      const list = rows.filter((row) => row.industry !== "ETF");
      for (let start = 0; start < list.length; start += 40) {
        list.slice(start, start + 40).forEach((row) => {
          const found = gradeOne(row.code, row.industry);
          if (found) result[row.code] = found; else rest[row.code] = basicOne(row.code);
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      grades = result;
      basics = rest;
      stampFacts += 1;
      notify();
      fillGrades();
    })().catch((error) => console.warn("market classes failed", error)).finally(() => { gradeJob = null; });
    return gradeJob;
  }

  // 正在看的清單還缺去年財報的，一檔一個請求慢慢補（FinMind，每小時有次數上限）；補過的存在本機
  const triedIncome = new Map();
  let fillPause = 0;
  let fillJob = null;
  async function fillGrades() {
    if (fillJob || Date.now() < fillPause || !Object.keys(basics).length || document.hidden) return;
    const wanted = Array.from(new Set([...watched(), ...C.personal().groups.flatMap((group) => group.stocks.map((stock) => stock.code)), ...focus])).filter((code) => basics[code] && !triedIncome.has(code)).slice(0, 80);
    if (!wanted.length) return;
    fillJob = (async () => {
      const industries = new Map(rows.map((row) => [row.code, row.industry]));
      let done = 0;
      for (const code of wanted) {
        try {
          await C.loadIncome(code);
          const found = gradeOne(code, industries.get(code) || "");
          triedIncome.set(code, { short: found ? 0 : globalThis.TwStockMarketFundamentals.coverage(C.view.fundamentals, code).quarters });
          if (found) { grades = { ...grades, [code]: found }; delete basics[code]; } else basics[code] = basicOne(code);
        } catch (error) {
          if (error?.limited) { fillPause = Date.now() + 60 * MINUTE; wanted.forEach((item) => { if (basics[item]) basics[item] = basicOne(item); }); break; }
          triedIncome.set(code, { short: 0 });
          console.info("income history unavailable", code, error?.message);
        }
        done += 1;
        if (done % 5 === 0) { stampFacts += 1; notify(); }
        await new Promise((resolve) => setTimeout(resolve, 350));
      }
    })().finally(() => { fillJob = null; stampFacts += 1; notify(); });
    await fillJob;
  }

  // 清單都用同一套分類；開過個股、資料較細的以個股頁結果為準
  function verdictsNow() {
    const own = C.view.verdicts;
    const wrap = (list) => Object.entries(list).map(([code, grade]) => [code, { grade }]);
    const merged = Object.fromEntries([...wrap(basics), ...wrap(grades)]);
    rows.forEach((row) => { if (row.industry === "ETF") merged[row.code] = { grade: { id: "etf", label: "ETF", text: "ETF 是一籃子股票，不分 A–D", next: "" } }; });
    Object.entries(own).forEach(([code, item]) => { if (item.grade && item.grade.id !== "unknown") merged[code] = item; });
    return merged;
  }

  /* ---------- Yearly EPS 每年每股盈餘 ---------- */

  // 證交所個股本益比表，一張涵蓋全部上市公司；過去的年度抓一次就永久留著，最新一季每週更新
  let epsTables = {};
  let epsLeft = 0;
  let epsJob = null;
  let epsTried = false;
  function loadEps() {
    return (epsJob ||= (async () => {
      epsTables = (await C.cacheGet("flow:eps"))?.tables || {};
      const store = await C.loadFundamentals();
      const last = G.latestPeriod(store);
      for (let turn = 0; !snapshot && turn < 60; turn += 1) await new Promise((resolve) => setTimeout(resolve, 1000)); // 要先知道最近的交易日
      const wanted = G.epsPeriods(store).filter((period) => !epsTables[period] || (period === last && Date.now() - epsTables[period].at > 7 * 24 * 60 * MINUTE));
      if (Object.keys(epsTables).length) { stampFacts += 1; notify(); }
      epsLeft = wanted.length;
      let error = "";
      let refused = 0;
      const waitFor = (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));
      const queue = wanted.slice();
      while (queue.length) {
        const period = queue[0];
        const date = period === last ? snapshot?.date || Q.dateKeyInTaipei() : G.epsDate(period, snapshot?.date || Q.dateKeyInTaipei());
        try {
          const url = `https://www.twse.com.tw/rwd/zh/afterTrading/BWIBBU_d?date=${date.replace(/-/g, "")}&selectType=ALL&response=json`;
          const found = G.parseEps(JSON.parse(await C.getText(url, "www.twse.com.tw", { timeoutMs: 25000 })), period);
          if (Object.keys(found).length < 300) throw new Error("空表");
          epsTables = { ...epsTables, [period]: { at: Date.now(), date, rows: found } };
          queue.shift();
          epsLeft = queue.length;
          error = "";
          await C.cacheSet("flow:eps", { fetchedAt: Date.now(), tables: epsTables });
          stampFacts += 1;
          Object.keys(basics).forEach((code) => { basics[code] = basicOne(code); });
          notify();
        } catch (problem) { error = "證交所這次沒有回應，下一輪接著補"; console.info("yearly EPS paused", period, problem?.message);
          // 證交所會擋短時間內太多次的查詢：停一分鐘再問，第六次還是不行就等下一輪
          refused += 1;
          note("eps", error);
          if (refused >= 6) break;
          await waitFor(60);
          continue;
        }
        if (queue.length) await waitFor(4);
      }
      note("eps", error);
    })().finally(() => { epsJob = null; epsTried = true; notify(); }));
  }

  /* ---------- Institutional history 外資與投信的長短期買賣超 ---------- */

  // 證交所 T86 與櫃買三大法人日報，一天一張表；只留外資、投信的淨買賣張數，存 62 個交易日
  const TREND_DAYS = 62;
  let trend = null;
  let trendLeft = 0;
  let stampFacts = 0; // 財報或法人歷史有變就加一，讓整理好的結果重算
  const marketsOf = [["twse", "twseInst"], ["tpex", "tpexInst"]];
  const canReadOtc = () => !globalThis.TwStockWebEnv || globalThis.TwStockWebEnv.hasRelay();

  // 每日表會在傍晚修正，已經在手上的一律用最新的版本
  function copyDays() {
    let changed = false;
    days.forEach((day, key) => marketsOf.forEach(([part, id]) => {
      const table = day[id];
      if (!table || trend.days[key]?.[`${part}At`] === table.at) return;
      trend.days[key] = { ...trend.days[key], [part]: T.compact(table.rows), [`${part}At`]: table.at };
      changed = true;
    }));
    return changed;
  }

  async function saveTrend() {
    const keys = Object.keys(trend.days).sort().slice(-TREND_DAYS);
    // 另一個分頁可能也在補，先併再寫
    const other = (await C.cacheGet("flow:trend"))?.days || {};
    trend = { fetchedAt: Date.now(), days: Object.fromEntries(Array.from(new Set([...keys, ...Object.keys(other)])).sort().slice(-TREND_DAYS).map((key) => [key, { ...other[key], ...trend.days[key] }])) };
    await C.cacheSet("flow:trend", trend);
    stampFacts += 1;
    notify();
  }

  // 大盤頁已經抓到的那幾天先拿來用，選股頁不必等每股盈餘讀完
  async function useLoadedDays() {
    trend ||= (await C.cacheGet("flow:trend")) || { fetchedAt: 0, days: {} };
    if (copyDays()) await saveTrend();
  }

  async function loadTrend() {
    if (running) await running; // 先讓眼前要用的表抓完
    await useLoadedDays();
    const newest = Object.keys(trend.days).sort().pop() || "";
    const keys = index.map((row) => row[0].replace(/-/g, "")).filter((key) => key <= newest).slice(-TREND_DAYS).reverse();
    const jobs = keys.flatMap((key) => marketsOf.filter(([part]) => !trend.days[key]?.[part] && (part === "twse" || canReadOtc())).map(([part, id]) => ({ key, part, table: TABLES.find((item) => item[0] === id) })));
    trendLeft = jobs.length;
    let error = "";
    const run = async (part, name) => {
      let since = 0;
      for (const job of jobs.filter((item) => item.part === part)) {
        if (document.hidden) return;
        try {
          const url = job.table[2](job.key);
          const value = job.table[3](JSON.parse(await C.getText(url, new URL(url).hostname, { timeoutMs: part === "tpex" ? 90000 : 25000 })));
          if (!filled(value.rows)) throw new Error("空表");
          trend.days[job.key] = { ...trend.days[job.key], [part]: T.compact(value.rows), [`${part}At`]: Date.now() };
          trendLeft -= 1;
          since += 1;
          if (since % 5 === 0) await saveTrend();
        } catch (problem) { error = `${name}這次沒有回應，下一輪接著補`; console.info("institutional history paused", job.key, part, problem?.message); break; } // 被拒絕就停，不連續重試
        await new Promise((resolve) => setTimeout(resolve, 3000));
      }
      if (since) await saveTrend();
    };
    await Promise.all([run("twse", "證交所"), run("tpex", "櫃買中心")]);
    note("trend", error);
  }

  function flowDays(code, market) {
    if (!trend) return [];
    const part = market === "上櫃" ? "tpex" : "twse";
    const line = index.map((row) => row[0].replace(/-/g, ""));
    const newest = Object.keys(trend.days).filter((key) => trend.days[key][part]).sort().pop() || "";
    return T.series(trend.days, line.filter((key) => key <= newest).slice(-TREND_DAYS), code, market);
  }

  /*
   * 一檔的長期判斷用這個：{ yearly, kind, flow }
   * yearly：TwStockGroups.yearly；kind：TwStockGroups.classify；flow：TwStockFlowTrend.describe
   */
  function factsOf(code) {
    const row = rows.find((item) => item.code === code);
    const yearly = G.yearly(C.view.fundamentals, code, epsTables);
    const ai = themes.has("5300") ? new Set(themes.get("5300")) : null;
    const chips = T.fromChips(C.view.bundles.get(code)?.parts?.institutional?.rows?.length ? I.buildChips(C.view.bundles.get(code).parts.institutional.rows, []).days : []);
    const own = flowDays(code, row?.market || "上市");
    return { yearly, kind: G.classify({ code, industry: row?.industry || C.view.market?.revenues?.[code]?.industry || "", data: yearly, ai }), flow: T.describe(chips.length > own.length ? chips : own, C.view.official?.shares?.[code]) };
  }

  // 選股頁：全市場一次算好，資料沒變就沿用
  let picked = { stamp: "", list: [] };
  function pickList() {
    const stamp = [stampFacts, Boolean(epsJob), epsTried, snapshot?.date, rows.length, themes.get("5300")?.length, C.view.official?.fetchedAt].join();
    if (picked.stamp === stamp) return picked;
    const ai = themes.has("5300") ? new Set(themes.get("5300")) : null;
    const line = index.map((row) => row[0].replace(/-/g, ""));
    const keysFor = Object.fromEntries(marketsOf.map(([part]) => { const newest = Object.keys(trend?.days || {}).filter((key) => trend.days[key][part]).sort().pop() || ""; return [part, line.filter((key) => key <= newest).slice(-TREND_DAYS)]; }));
    const list = rows.filter((row) => row.industry !== "ETF").map((row) => {
      const yearly = G.yearly(C.view.fundamentals, row.code, epsTables);
      return { code: row.code, name: row.name, market: row.market, industry: row.industry, value: row.value, yearly, kind: G.classify({ code: row.code, industry: row.industry, data: yearly, ai }),
        flow: T.describe(T.series(trend?.days || {}, keysFor[row.market === "上櫃" ? "tpex" : "twse"], row.code, row.market), C.view.official?.shares?.[row.code]) };
    });
    const daysOf = (market) => Math.max(0, ...list.filter((item) => item.market === market).map((item) => item.flow.count));
    picked = { stamp, list, aiReady: Boolean(ai), days: { listed: daysOf("上市"), otc: daysOf("上櫃") }, left: trendLeft, reading: Boolean(epsJob) || !epsTried || !G.latestPeriod(C.view.fundamentals), fundamentals: Object.keys(C.view.fundamentals?.income || {}).length, phone: Boolean(globalThis.TwStockWebEnv) };
    return picked;
  }

  function overlay() {
    const calls = Object.fromEntries(Object.entries(C.view.verdicts).map(([code, item]) => [code, item.grade?.call]));
    const live = P.withQuotes(rows, quotes);
    const own = new Set(watched());
    const mineRows = live.filter((row) => own.has(row.code));
    const growth = live.filter((row) => grades[row.code]?.known === 4 && grades[row.code].met === 4);
    const liveNow = Object.fromEntries(Object.entries(liveIndex).filter(([, item]) => item.sourceDate.slice(0, 10) > (snapshot?.date || "")));
    return { rows: live, plans, quoteNote, live: liveNow, strength: strengthNow(live), verdicts: verdictsNow(), events, screens: Object.keys(grades).length ? [{ name: "25% 成長四項全過", codes: growth.map((row) => row.code) }, { name: "營收與本業都成長", codes: live.filter((row) => grades[row.code]?.id === "AB").map((row) => row.code) }] : [], attention: P.attention(mineRows, { plans, levels, calls, events, today: Q.dateKeyInTaipei(), date: snapshot?.date }), watchedCount: mineRows.length, watched: mineRows.map((row) => ({ code: row.code, ready: levels[row.code]?.date === snapshot?.date })) };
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
    polling = setTimeout(tick, offline ? MINUTE : plan.poll ? plan.intervalMs : againCount && againCount <= 5 ? 2 * MINUTE : 10 * MINUTE);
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
    const jobs = [start("market", refresh), start("trend", async () => { if (running) await Promise.race([running, new Promise((resolve) => setTimeout(resolve, 12000))]); await useLoadedDays(); running?.then(useLoadedDays, () => {}); await loadEps(); await loadTrend(); }), start("events", loadEvents), start("holders", loadHolders), start("risk", loadRiskInputs), start("futures", loadFutures), start("world", loadWorld)];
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
      { name: "上市公司每年每股盈餘", rule: "由證交所本益比表換算；過去的年度讀一次就留著，最新一季每週更新", date: Object.keys(epsTables).length ? `${Object.keys(epsTables).sort().join("、")}${epsLeft ? `，還差 ${epsLeft} 張表` : ""}` : epsLeft ? "" : "損益表已經齊了，不需要", ...of("eps") },
      { name: "外資、投信 60 日買賣超歷史", rule: "每個交易日補一天；第一次約需十分鐘，在背景慢慢讀", date: (() => { const key = Object.keys(trend?.days || {}).sort().pop(); return key ? `${text(key)}（${Object.keys(trend.days).length} 天${trendLeft ? `，還差 ${trendLeft} 張表` : ""}）` : ""; })(), ...of("trend") },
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
    fillGrades();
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
    const shape = (row) => ({ code: row.code, name: row.name, pe: row.pe, pb: row.pb, yoy: row.yoy, cum: row.cumYoy, gm: grossMargin(row.code), change5: by.get(row.code)?.change5, pct5: by.get(row.code)?.pct5, foreign5: by.get(row.code)?.inst5 === null ? null : by.get(row.code)?.foreign5, trust5: by.get(row.code)?.inst5 === null ? null : by.get(row.code)?.trust5 });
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
      model, framework, facts: factsOf(code), officialReady: Boolean(C.view.official), line: C.personal().abLine || "", live: true, profile: chain?.profile || {}, chains, peers, notes: C.personal().notes[code], plan: plans[code], quote: quotes.get(code), intro: introRows[code], introsReady: Object.keys(introRows).length > 0, events: events[code] || [], eventsMissing: eventsMissing.filter(([market]) => market === (row?.market || market)).map(([, kind]) => kind), holders: holdersOf(code), sources: C.sourceRows(code, model),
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
    const { MINE, isMine } = globalThis.TwStockOwnLists;
    if (isMine(title)) { await saveOwn(MINE, parsed.stocks.map((stock) => stock.code)); return { name: MINE, count: parsed.stocks.length }; }
    const at = own.groups.findIndex((group) => group.name === title);
    if (at >= 0) own.groups[at] = { name: title, stocks: parsed.stocks };
    else own.groups.push({ name: title, stocks: parsed.stocks });
    await C.savePersonal();
    tell();
    return { name: title, count: parsed.stocks.length };
  }

  // 直接改名單，清空就拿掉那份。「持股及觀察名單」裡原本的持股留在舊版設定，其餘存在這裡；
  // 電腦外掛的持股由舊版工具維護（那裡還有別的欄位），不從這裡拿掉，回傳沒能拿掉的代號
  async function saveOwn(name, codes) {
    const { MINE, isMine } = globalThis.TwStockOwnLists;
    const own = C.personal();
    const by = new Map(rows.map((row) => [row.code, row]));
    const whole = isMine(name);
    const same = (group) => (whole ? isMine(group.name) : group.name === name);
    const dropped = whole ? holdings.filter((code) => !codes.includes(code)) : [];
    if (dropped.length && globalThis.TwStockWebEnv) {
      holdings = holdings.filter((code) => codes.includes(code));
      await chrome.storage.local.set({ tsmcTerafabStockRadarV1: { holdings: holdings.map((code) => ({ code })) } });
      await C.cacheSet("flow:holdings", holdings);
    }
    const known = new Map(own.groups.filter(same).flatMap((group) => group.stocks.map((stock) => [stock.code, stock])));
    const stocks = codes.filter((code) => !whole || !holdings.includes(code)).map((code) => known.get(code) || { code, name: by.get(code)?.name || "" });
    const at = own.groups.findIndex(same);
    const groups = own.groups.filter((group) => !same(group));
    if (stocks.length) groups.splice(at < 0 ? groups.length : at, 0, { name: whole ? MINE : name, stocks });
    own.groups = groups;
    await C.savePersonal();
    loadLevels();
    tell();
    return globalThis.TwStockWebEnv ? [] : dropped;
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
    world: worldView, watchWorld, picks: pickList, facts: factsOf,
    live: true, status, sync, market, stock, compare, importList, saveOwn, removeList, analyze, setLine, savePlan, watch, themeCodes, item: (code) => itemFor(code, false), stocks: async () => rows,
    current: () => { const { rows: live, ...extra } = overlay(); return { data: snapshot && { ...snapshot, ...mine(), ...extra }, rows: live }; }, subscribe: (listener) => listeners.add(listener), refresh
  };
}
