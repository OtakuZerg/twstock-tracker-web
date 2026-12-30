"use strict";

/*
 * Yearly profits and stock groups (v26.10)
 * 年度獲利（2022 起）、是不是每年都成長，以及 AI、成長、防禦三種分組。純函式，不抓資料。
 * 每個數字都帶著來源與期別；缺一年就回答「資料不足」，不用估計值補。
 * 分組規則是本工具自己定的，寫在 RULES，畫面會一起顯示。
 */
(function attachStockGroups(globalScope) {
  const FIRST_YEAR = 2022;
  const ok = Number.isFinite;
  const KEYS = ["revenue", "gross", "operating", "preTax", "tax", "net", "eps"]; // 與 market_fundamentals.js 的 INCOME 同順序
  const MOPS = { id: "mops", name: "公開資訊觀測站 綜合損益表彙總", url: "https://mopsov.twse.com.tw/mops/web/t163sb04" };
  const OPEN = { id: "open", name: "證交所／櫃買中心 開放資料 綜合損益表", url: "https://openapi.twse.com.tw/" };
  const FINMIND = { id: "finmind", name: "FinMind 整理的財報（四季相加）", url: "https://finmindtrade.com/analysis/#/data/api" };

  const TWSE = { id: "twse", name: "證交所 個股本益比（收盤價除以本益比）", url: "https://www.twse.com.tw/zh/trading/historical/bwibbu-day.html" };

  /* ---------- EPS from official P/E tables 用官方本益比表換算每股盈餘 ---------- */

  /*
   * 證交所每天公布每檔上市股票的收盤價、本益比和所用的財報季別；本益比用近四季每股盈餘，
   * 所以收盤價除以本益比就是近四季每股盈餘，財報季別是第四季時就是全年。一張表涵蓋全部上市公司。
   * 公布「-」代表近四季沒有賺錢，這裡存 0。
   * 2026-12-25 用 2022、2023、2025 三個年度和損益表核對約 2,200 筆：九成一差距在 5% 以內（差距來自股數變動），
   * 賺賠沒有判斷錯，「有沒有比前一年多」和損益表的每股盈餘 99% 一致。
   */
  function parseEps(json, period) {
    const tag = `${Number(period.slice(0, 4)) - 1911}/${period.slice(5)}`;
    const at = (name) => (json?.fields || []).findIndex((field) => String(field).startsWith(name));
    const [code, close, pe, season] = ["證券代號", "收盤價", "本益比", "財報年"].map(at);
    if (Math.min(code, close, pe, season) < 0) return {};
    const number = (value) => Number(String(value).replace(/,/g, ""));
    return Object.fromEntries((json.data || []).filter((row) => row[season] === tag).map((row) => {
      if (String(row[pe]).trim() === "-") return [row[code], 0];
      const eps = number(row[close]) / number(row[pe]);
      return [row[code], ok(eps) && eps > 0 ? Number(eps.toFixed(3)) : null];
    }).filter(([, eps]) => eps !== null));
  }

  // 每一季報表公布期限過後的日期（年報 3/31、第一季 5/15、第二季 8/14、第三季 11/14）；遇到週末往後移
  const AFTER = { 1: "05-22", 2: "08-22", 3: "11-22", 4: "04-15" };
  function epsDate(period, today) {
    const quarter = Number(period.slice(5));
    const day = new Date(`${Number(period.slice(0, 4)) + (quarter === 4 ? 1 : 0)}-${AFTER[quarter]}T00:00:00Z`);
    while ([0, 6].includes(day.getUTCDay())) day.setUTCDate(day.getUTCDate() + 1);
    const text = day.toISOString().slice(0, 10);
    return text < today ? text : today;
  }

  // 需要哪幾張：每個完整年度，加上最新一季與去年同季；損益表已經齊的不用抓
  function epsPeriods(store) {
    const last = latestPeriod(store);
    if (!last) return [];
    const [year, quarter] = [Number(last.slice(0, 4)), Number(last.slice(5))];
    const full = quarter === 4 ? year : year - 1;
    const have = (period) => Object.keys(store.income?.[period] || {}).length > 1700;
    const years = Array.from({ length: full - FIRST_YEAR + 1 }, (_, at) => `${full - at}Q4`).filter((period) => !have(period));
    return [...(quarter === 4 || have(`${year - 1}Q${quarter}`) ? [] : [last, `${year - 1}Q${quarter}`]), ...years];
  }

  /* ---------- Yearly figures 年度數字 ---------- */

  // 公開資訊觀測站的損益是年初累計，第四季就是全年。單位：千元，EPS 為元
  function fromStore(store, code, period) {
    const row = store?.income?.[period]?.[code];
    if (!row || !ok(row[5])) return null;
    const derived = store.derived?.[period]?.includes(code);
    return { period, source: derived ? FINMIND : MOPS, ...Object.fromEntries(KEYS.map((key, at) => [key, ok(row[at]) ? row[at] : null])) };
  }

  // 最新一期：全市場至少 300 家已公布的那一季，避免少數早公布的公司讓年度提早換掉
  function latestPeriod(store) {
    return Object.entries(store?.income || {}).filter(([, rows]) => Object.keys(rows).length >= 300).map(([period]) => period).sort().pop() || "";
  }

  /*
   * years：2022 到最近一個完整年度；ytd：今年到最新一季和去年同一季。
   * 年度還沒走完時，只拿同樣長度的期間相比，不把前三季推算成全年。
   */
  function yearly(store, code, tables = {}) {
    const last = latestPeriod(store);
    if (!last) return { years: [], ytd: null, last: "" };
    const [year, quarter] = [Number(last.slice(0, 4)), Number(last.slice(5))];
    const read = (at, count) => fromStore(store, code, `${at}Q${count}`);
    const full = quarter === 4 ? year : year - 1;
    // 沒有損益表的年度，先放證交所本益比表換算的每股盈餘，其他欄位留空
    const table = (period) => { const eps = tables[period]?.rows?.[code]; return ok(eps) ? { period, source: TWSE, epsOnly: true, eps: eps || null, loss: eps === 0 } : null; };
    const years = Array.from({ length: full - FIRST_YEAR + 1 }, (_, at) => ({ year: FIRST_YEAR + at, ...(read(FIRST_YEAR + at, 4) || table(`${FIRST_YEAR + at}Q4`) || { missing: true }) }));
    const now = quarter === 4 ? null : read(year, quarter);
    const base = quarter === 4 ? null : read(year - 1, quarter);
    const trailing = quarter === 4 ? null : { now: table(last), base: table(`${year - 1}Q${quarter}`) }; // 近四季
    return { years, ytd: quarter === 4 ? null : { year, quarter, now, base }, trailing, last };
  }

  /* ---------- Growth every year 每年成長 ---------- */

  // 銀行、保險、金控沒有營業利益這一欄，本業改看稅前淨利
  const coreKey = (data) => (data.years.concat(data.ytd?.now || []).some((row) => ok(row.operating)) ? "operating" : "preTax");

  // 一段一段比：前一期虧損時不算成長率，只說轉盈或虧損縮小
  function steps(data, key) {
    const pairs = data.years.slice(1).map((row, at) => ({ label: `${row.year}`, from: data.years[at][key], to: row[key] }));
    if (data.ytd) pairs.push({ label: `${data.ytd.year} 前${["", "一", "二", "三"][data.ytd.quarter]}季`, from: data.ytd.base?.[key], to: data.ytd.now?.[key] });
    return pairs.map((item) => {
      if (!ok(item.from) || !ok(item.to)) return { ...item, from: item.from ?? null, to: item.to ?? null, up: null, pct: null };
      return { ...item, up: item.to > item.from && item.to > 0 && item.from > 0, pct: item.from > 0 ? (item.to / item.from - 1) * 100 : null };
    });
  }

  // 每股盈餘的每一段；最後一段優先用「今年前幾季比去年同期」，沒有才用「近四季比一年前的近四季」
  function epsSteps(data) {
    const point = (row) => (!row ? null : row.loss ? 0 : ok(row.eps) ? row.eps : null);
    const pairs = data.years.slice(1).map((row, at) => ({ label: `${row.year}`, from: point(data.years[at]), to: point(row) }));
    if (data.ytd?.now && data.ytd.base && ok(data.ytd.now.eps) && ok(data.ytd.base.eps)) pairs.push({ label: `${data.ytd.year} 前${["", "一", "二", "三"][data.ytd.quarter]}季`, from: data.ytd.base.eps, to: data.ytd.now.eps });
    else if (data.ytd) pairs.push({ label: "近四季", from: point(data.trailing?.base), to: point(data.trailing?.now) });
    // 本益比只有兩位小數，差距在千分之二以內當作持平
    return pairs.map((item) => (!ok(item.from) || !ok(item.to) ? { ...item, up: null, pct: null } : { ...item, up: item.from > 0 && item.to > item.from * 1.002, pct: item.from > 0 && item.to > 0 ? (item.to / item.from - 1) * 100 : null }));
  }

  function growth(data) {
    const judge = (key) => {
      const list = key === "eps" ? epsSteps(data) : steps(data, key);
      const known = list.filter((item) => item.up !== null);
      const rises = known.filter((item) => item.up).length;
      // 已經有一段沒成長就確定不是；全部成長還要每一段都有資料才算
      return { key, steps: list, known: known.length, total: list.length, rises, every: known.some((item) => !item.up) ? false : list.length > 0 && known.length === list.length ? true : null };
    };
    const core = coreKey(data);
    return { net: judge("net"), eps: judge("eps"), core: judge(core), coreName: core === "operating" ? "營業利益" : "稅前淨利" };
  }

  // 每一期都賺錢，以及獲利掉最多的一次
  function stability(data) {
    // 只有每股盈餘的年度，用每股盈餘的正負判斷有沒有賺錢
    const profit = (row) => (row?.epsOnly ? (row.loss ? 0 : row.eps) : row?.net);
    const values = [...data.years.map(profit), ...(data.ytd ? [data.ytd.now?.net] : [])];
    const known = values.filter(ok);
    const falls = steps(data, "net").filter((item) => ok(item.pct));
    const worst = falls.slice().sort((a, b) => a.pct - b.pct)[0] || null;
    return { profitable: known.some((value) => value <= 0) ? false : values.length > 0 && known.length === values.length ? true : null, worst };
  }

  /* ---------- Groups 分組 ---------- */

  const MSCI = { name: "MSCI 週期與防禦類股指數編製規則（2022 年 11 月）", url: "https://www.msci.com/eqb/methodology/meth_docs/MSCI_Cyclical_and_Defensive_Sectors_Indexes_Methodology_Nov22.pdf" };
  const INDUSTRY = { name: "公開資訊觀測站 公司產業別", url: "https://openapi.twse.com.tw/v1/opendata/t187ap05_L" };
  const CHAIN = { name: "櫃買中心產業價值鏈平台「人工智慧」", url: "https://ic.tpex.org.tw/introduce.php?ic=5300" };

  // 證交所產業別對應到 MSCI 的防禦類股
  const DEFENSIVE = { 食品工業: "必需消費", 油電燃氣業: "公用事業與能源", 生技醫療業: "醫療保健" };
  // 官方產業別把這幾家和其他公司放在一起，所以逐家列出並寫明理由
  const DEFENSIVE_CODES = {
    2412: "電信服務", 3045: "電信服務", 4904: "電信服務",
    2912: "超商，賣日常必需品", 5903: "超商，賣日常必需品", 2945: "超市，賣日常必需品"
  };

  const RULES = {
    ai: { name: "AI 股", rule: "櫃買中心產業價值鏈平台的「人工智慧」產業鏈有收錄這家公司。收錄只代表有相關產品或服務，不代表營收大多來自 AI；公司文件有寫 AI 營收占比時另外列出。", sources: [CHAIN] },
    growth: { name: "成長股", rule: "2022 年到現在，歸屬母公司淨利和營業利益（金融股用稅前淨利）每一年都比前一年多，今年用已公布的季數和去年同期比，而且每一期都賺錢。沒有完整損益表的上市公司，先只看每股盈餘是不是每年增加，並標示「只看 EPS」。少一期資料就不列入。", sources: [MOPS, TWSE] },
    defensive: { name: "防禦股", rule: "產業屬於防禦類股（食品、油電燃氣、生技醫療，加上電信三雄、超商超市），而且 2022 年到現在每一期都賺錢。類股參考 MSCI 的定義；電信在 MSCI 2018 年以後改列週期類股，這裡仍保留。", sources: [MSCI, INDUSTRY, MOPS] }
  };

  // ai：平台收錄的代號集合，還沒讀到時傳 null
  function classify({ code, industry = "", data, ai = null }) {
    const g = growth(data);
    const s = stability(data);
    const reason = DEFENSIVE_CODES[code] || DEFENSIVE[industry] || "";
    const full = g.net.every === false || g.core.every === false ? false : g.net.every && g.core.every ? true : null;
    const growing = full === null ? g.eps.every : full;
    // every：每年都成長嗎；basis 寫明用淨利還是只看每股盈餘
    const basis = g.net.every !== null ? "net" : g.eps.every !== null ? "eps" : "";
    return {
      growth: g, stability: s, basis, every: basis ? g[basis].every : null, epsOnly: full === null && growing !== null,
      groups: { ai: ai ? ai.has(String(code)) : null, growth: growing, defensive: !reason ? false : s.profitable },
      reasons: { defensive: reason }
    };
  }

  /* ---------- Curated lists 整理好的名單 ---------- */

  /*
   * 別人整理的名單，附出處。items：[代號, 名單上寫的項目]；代號與名稱在 checked 那天和證交所、櫃買中心基本資料核對過。
   * 圖上的市占含估計值、統計期間不同，不當成查證過的數字，所以這裡只留項目。
   */
  const LISTS = [{
    name: "全球市占第一", checked: "2026-12-30", source: "口袋證券「口袋產業觀察：全球市占第一名」圖表", column: "第一名的項目",
    note: "圖上的市占含估計值，各項統計期間也不同，還沒有逐項查證，所以這裡只列項目、不列數字。公司文件有寫市占的，在個股頁「客戶為什麼選它？」。",
    items: [
      ["5274", "伺服器管理晶片（BMC）"], ["2317", "GB200／GB300 機櫃出貨量"], ["2308", "資料中心電源"], ["2059", "AI 伺服器滑軌"],
      ["7795", "中高階真空壓膜機"], ["7769", "AI 晶片終測分選機"],
      ["2458", "筆電觸控板模組"], ["3362", "筆電鏡頭"], ["2385", "筆電鍵盤"], ["6679", "筆電 MEMS 麥克風"],
      ["2330", "晶圓代工營收"], ["3105", "砷化鎵晶圓代工"], ["3711", "半導體委外封測"], ["3680", "EUV 光罩盒"],
      ["2383", "高速無鹵銅箔基板"], ["2313", "高密度連接板（HDI）"], ["2356", "AI 伺服器 L6 主機板整合"], ["8255", "車用發電機整流二極體出貨量"],
      ["2395", "工業電腦"], ["2357", "OLED 電腦顯示器出貨量"], ["2454", "智慧型手機處理器出貨量"], ["2344", "512Mb 以上 NOR Flash"]
    ]
  }];

  globalScope.TwStockGroups = { FIRST_YEAR, LISTS, RULES, SOURCES: { MOPS, OPEN, FINMIND, TWSE }, DEFENSIVE, DEFENSIVE_CODES, latestPeriod, parseEps, epsDate, epsPeriods, yearly, steps, growth, stability, classify };
})(typeof globalThis !== "undefined" ? globalThis : self);
