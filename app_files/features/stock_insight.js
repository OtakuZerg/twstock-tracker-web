"use strict";

/*
 * Stock insight model (v22)
 * 個股透視：純函式模組，只負責解析來源與計算，不碰 DOM、不發網路請求，方便單元測試。
 */
(function attachStockInsight(globalScope) {
  const VERSION = "stock-insight-v1";
  const YI = 1e8; // 億元

  /* ---------- Generic helpers 共用小工具 ---------- */

  function num(value) {
    if (value === null || value === undefined) return null;
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    const text = String(value).replace(/,/g, "").trim();
    if (!text || text === "-" || text === "--" || text === "N/A") return null;
    const parsed = Number(text);
    return Number.isFinite(parsed) ? parsed : null;
  }

  function pct(current, base) {
    // 基期 <= 0 時成長率沒有意義，回傳 null 而不是誤導的數字
    if (!Number.isFinite(current) || !Number.isFinite(base) || base <= 0) return null;
    return (current - base) / base * 100;
  }

  function ratio(part, whole) {
    if (!Number.isFinite(part) || !Number.isFinite(whole) || whole === 0) return null;
    return part / whole * 100;
  }

  function sum(values) {
    if (!values.length || values.some((value) => !Number.isFinite(value))) return null;
    return values.reduce((total, value) => total + value, 0);
  }

  function average(values) {
    const total = sum(values);
    return total === null ? null : total / values.length;
  }

  function median(values) {
    const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
    if (!sorted.length) return null;
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  function fmt(value, digits = 1) {
    if (!Number.isFinite(value)) return "-";
    return value.toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: digits });
  }

  function signed(value, digits = 1, suffix = "%") {
    if (!Number.isFinite(value)) return "-";
    return `${value > 0 ? "+" : ""}${fmt(value, digits)}${suffix}`;
  }

  function priceText(value) {
    if (!Number.isFinite(value)) return "-";
    return fmt(value, value >= 1000 ? 0 : value >= 100 ? 1 : 2);
  }

  function periodOf(date) {
    const [year, month] = String(date).split("-").map(Number);
    return `${year}Q${Math.ceil(month / 3)}`;
  }

  function decodeEntities(text) {
    return String(text || "")
      .replace(/<br\s*\/?>/gi, " ")
      .replace(/<[^>]+>/g, "")
      .replace(/&nbsp;/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, "\"")
      .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
      .replace(/\s+/g, " ")
      .trim();
  }

  /* ---------- Source parsers 來源解析 ---------- */

  function parseFinMind(text) {
    let payload;
    try {
      payload = typeof text === "string" ? JSON.parse(text) : text;
    } catch (_) {
      return { ok: false, rows: [], limited: false, error: "FinMind 回傳格式無法解析" };
    }
    const status = Number(payload?.status);
    const message = String(payload?.msg || "");
    if (status && status !== 200) {
      const limited = status === 402 || /limit|level/i.test(message);
      return { ok: false, rows: [], limited, error: limited ? "FinMind 每小時免費額度已用完" : message || `HTTP ${status}` };
    }
    if (!Array.isArray(payload?.data)) return { ok: false, rows: [], limited: false, error: message || "FinMind 沒有資料欄位" };
    return { ok: true, rows: payload.data, limited: false, error: "" };
  }

  function taipeiDate(epochSeconds) {
    return new Date((epochSeconds + 8 * 3600) * 1000).toISOString().slice(0, 10);
  }

  function parseYahooChart(text) {
    let payload;
    try {
      payload = typeof text === "string" ? JSON.parse(text) : text;
    } catch (_) {
      return { ok: false, rows: [], splits: [], error: "Yahoo 日線格式無法解析" };
    }
    const result = payload?.chart?.result?.[0];
    const quote = result?.indicators?.quote?.[0];
    const stamps = result?.timestamp;
    if (!quote || !Array.isArray(stamps)) {
      return { ok: false, rows: [], splits: [], error: payload?.chart?.error?.description || "Yahoo 沒有日線" };
    }
    const rows = [];
    stamps.forEach((stamp, index) => {
      const close = num(quote.close?.[index]);
      // 停牌日 Yahoo 會補一筆零成交的平盤價，不能算進均線
      if (!(close > 0) || !(num(quote.volume?.[index]) > 0)) return;
      const date = taipeiDate(stamp);
      const row = {
        date,
        open: num(quote.open?.[index]) || close,
        high: num(quote.high?.[index]) || close,
        low: num(quote.low?.[index]) || close,
        close,
        volume: num(quote.volume?.[index]) || 0
      };
      // 盤中 Yahoo 會多給一筆即時列，同日只留最後一筆
      if (rows.length && rows[rows.length - 1].date === date) rows[rows.length - 1] = row;
      else rows.push(row);
    });
    const splits = Object.values(result?.events?.splits || {})
      .map((item) => ({ date: taipeiDate(item.date), factor: num(item.denominator) / num(item.numerator) }))
      .filter((item) => Number.isFinite(item.factor) && item.factor > 0);
    return { ok: rows.length > 0, rows, splits, error: rows.length ? "" : "Yahoo 沒有有效收盤價" };
  }

  function parseSplits(rows) {
    // 面額變更、分割與反分割：factor 用來把舊股數基準換成目前基準
    return (rows || [])
      .map((row) => ({ date: row.date, type: row.type || "股票分割", factor: num(row.after_price) / num(row.before_price) }))
      .filter((row) => Number.isFinite(row.factor) && row.factor > 0 && Math.abs(row.factor - 1) > 0.02);
  }

  function stockDividendAdjustments(rows) {
    // 股票股利 1 元 = 每千股配 100 股；配發後每股盈餘與股價都要換到新股數
    return (rows || []).map((row) => {
      const stock = (num(row.StockEarningsDistribution) || 0) + (num(row.StockStatutorySurplus) || 0);
      return { date: row.StockExDividendTradingDate || "", type: "股票股利", factor: 1 / (1 + stock / 10) };
    }).filter((row) => row.date && row.factor < 1);
  }

  function splitFactor(splits, date) {
    return (splits || []).filter((item) => item.date > date).reduce((factor, item) => factor * item.factor, 1);
  }

  // Exchange daily table 證交所與櫃買「個股日成交」：一次一個月，未還原。
  // 櫃買的成交量單位是仟股；除權或分割會讓前後價格不能比，所以遇到超過漲跌幅限制的跳動，只留跳動之後的資料
  function parseExchangeDaily(texts, market) {
    const rows = texts.flatMap((text) => {
      const body = JSON.parse(text);
      return (body.tables?.[0]?.data || body.data || []).map((cells) => ({
        date: `${Number(cells[0].slice(0, 3)) + 1911}-${cells[0].slice(4, 6)}-${cells[0].slice(7, 9)}`,
        open: num(cells[3]), high: num(cells[4]), low: num(cells[5]), close: num(cells[6]), volume: num(cells[1]) * (market === "上櫃" ? 1000 : 1)
      }));
    }).filter((row) => row.open > 0 && row.high > 0 && row.low > 0 && row.close > 0).sort((a, b) => a.date.localeCompare(b.date));
    let from = 0;
    rows.forEach((row, at) => { if (at && Math.abs(row.close / rows[at - 1].close - 1) > 0.115) from = at; });
    return rows.slice(from);
  }

  function parsePriceRows(rows, splits = []) {
    return (rows || []).map((row) => {
      const factor = splitFactor(splits, row.date);
      return {
        date: row.date,
        open: num(row.open) * factor,
        high: num(row.max) * factor,
        low: num(row.min) * factor,
        close: num(row.close) * factor,
        volume: (num(row.Trading_Volume) || 0) / factor
      };
    }).filter((row) => row.close > 0 && row.high > 0 && row.low > 0);
  }

  function parseCompanyChain(html) {
    const chains = [];
    const pattern = /introduce\.php\?ic=([A-Z0-9]+)"[^>]*>([^<]+)<\/a>((?:(?!<\/h4>)[\s\S])*)<\/h4>/g;
    const start = String(html || "").indexOf("所屬產業鏈如下");
    if (start < 0) return chains;
    const body = String(html).slice(start);
    let match;
    while ((match = pattern.exec(body))) {
      const nodes = decodeEntities(match[3]).split(">").map((part) => part.trim()).filter(Boolean);
      chains.push({ id: match[1], industry: decodeEntities(match[2]), node: nodes[nodes.length - 1] || "" });
    }
    return chains;
  }

  function parseIndustryChain(html) {
    const text = String(html || "");
    const main = text.split("<noscript>")[0];
    // Stage 上中下游：依標題出現順序，把後面的節點歸到該段
    const stageOf = new Map();
    const stagePattern = /chain-title-panel[^>]*>\s*([^<]+)|id="ic_link_(\w+)"/g;
    let stage = "";
    let token;
    while ((token = stagePattern.exec(main))) {
      if (token[1]) stage = decodeEntities(token[1]);
      else if (!stageOf.has(token[2])) stageOf.set(token[2], stage);
    }
    const companiesIn = (segment) => {
      const found = new Map();
      for (const item of segment.matchAll(/stk_code=(\w+)"[^>]*class="company-text-over"[^>]*>([^<]*)</g)) {
        if (!found.has(item[1])) found.set(item[1], decodeEntities(item[2]));
      }
      return Array.from(found, ([code, name]) => ({ code, name }));
    };
    const nodes = [];
    const blocks = main.split(/(?=<div id="companyList_)/).slice(1);
    blocks.forEach((block) => {
      const head = block.match(/^<div id="companyList_(\w+)" title="([^"]*)"/);
      if (!head) return;
      const parentStage = stageOf.get(head[1]) || "";
      const subNames = new Map(Array.from(
        block.matchAll(/id="sc_link_(\w+)"[^>]*>([\s\S]*?)<\/div>/g),
        (item) => [item[1], decodeEntities(item[2]).replace(/^[►\s]+/, "").replace(/\s*\(\d+家\)\s*$/, "")]
      ));
      const subTables = block.split(/(?=<table id="sc_company_)/).slice(1);
      if (subNames.size && subTables.length) {
        subTables.forEach((table) => {
          const id = table.match(/id="sc_company_(\w+)"/)?.[1];
          nodes.push({ id, name: subNames.get(id) || decodeEntities(head[2]), parent: decodeEntities(head[2]), stage: parentStage, companies: companiesIn(table) });
        });
      } else {
        nodes.push({ id: head[1], name: decodeEntities(head[2]), parent: "", stage: parentStage, companies: companiesIn(block) });
      }
    });
    return nodes.filter((node) => node.companies.length);
  }

  function parseYahooProfile(html) {
    const read = (label) => {
      const match = String(html || "").match(new RegExp(`<span>${label}</span></span><div[^>]*>([\\s\\S]*?)</div>`));
      return match ? decodeEntities(match[1].replace(/\n/g, "；")).replace(/；\s*$/, "") : "";
    };
    return { business: read("主要經營業務"), chairman: read("董事長"), founded: read("成立時間"), group: read("所屬集團") };
  }

  function parseCsv(text) {
    const rows = [];
    let row = [];
    let cell = "";
    let quoted = false;
    const input = String(text || "").replace(/^\uFEFF/, "");
    for (let index = 0; index < input.length; index += 1) {
      const char = input[index];
      if (quoted) {
        if (char === "\"" && input[index + 1] === "\"") { cell += "\""; index += 1; }
        else if (char === "\"") quoted = false;
        else cell += char;
      } else if (char === "\"") quoted = true;
      else if (char === ",") { row.push(cell); cell = ""; }
      else if (char === "\n") { row.push(cell.replace(/\r$/, "")); rows.push(row); row = []; cell = ""; }
      else cell += char;
    }
    if (cell || row.length) { row.push(cell); rows.push(row); }
    return rows;
  }

  function parseRevenueCsv(text, market) {
    const [header, ...rows] = parseCsv(text);
    if (!header) return [];
    const at = (name) => header.indexOf(name);
    const idx = {
      month: at("資料年月"), code: at("公司代號"), name: at("公司名稱"), industry: at("產業別"),
      current: at("營業收入-當月營收"), mom: at("營業收入-上月比較增減(%)"), yoy: at("營業收入-去年同月增減(%)"),
      cumYoy: at("累計營業收入-前期比較增減(%)")
    };
    if (idx.code < 0 || idx.current < 0) return [];
    return rows.filter((row) => row[idx.code]).map((row) => ({
      code: row[idx.code], name: row[idx.name], industry: row[idx.industry], market,
      yearMonth: `${Number(row[idx.month].slice(0, -2)) + 1911}-${row[idx.month].slice(-2)}`,
      revenue: num(row[idx.current]) === null ? null : num(row[idx.current]) * 1000,
      mom: num(row[idx.mom]), yoy: num(row[idx.yoy]), cumYoy: num(row[idx.cumYoy])
    }));
  }

  function parseRevenueJson(payload, market) {
    const data = typeof payload === "string" ? JSON.parse(payload) : payload;
    return (Array.isArray(data) ? data : []).filter((row) => row["公司代號"]).map((row) => ({
      code: row["公司代號"], name: row["公司名稱"], industry: row["產業別"], market,
      yearMonth: `${Number(String(row["資料年月"]).slice(0, -2)) + 1911}-${String(row["資料年月"]).slice(-2)}`,
      revenue: num(row["營業收入-當月營收"]) === null ? null : num(row["營業收入-當月營收"]) * 1000,
      mom: num(row["營業收入-上月比較增減(%)"]), yoy: num(row["營業收入-去年同月增減(%)"]), cumYoy: num(row["累計營業收入-前期比較增減(%)"])
    }));
  }

  function parseTwseValuationTable(payload) {
    const data = typeof payload === "string" ? JSON.parse(payload) : payload;
    const at = (name) => (data?.fields || []).findIndex((field) => field.startsWith(name));
    const idx = { code: at("證券代號"), name: at("證券名稱"), close: at("收盤價"), yield: at("殖利率"), pe: at("本益比"), pb: at("股價淨值比") };
    const date = String(data?.date || "").replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3");
    return (data?.data || []).map((row) => ({
      code: String(row[idx.code]).trim(), name: String(row[idx.name]).trim(), market: "上市", date,
      close: num(row[idx.close]), pe: num(row[idx.pe]), pb: num(row[idx.pb]), dividendYield: num(row[idx.yield])
    }));
  }

  function rocDate(text) {
    const match = String(text || "").match(/^(\d{3})(\d{2})(\d{2})$/);
    return match ? `${Number(match[1]) + 1911}-${match[2]}-${match[3]}` : "";
  }

  function parseTpexValuationTable(payload) {
    const data = typeof payload === "string" ? JSON.parse(payload) : payload;
    return (Array.isArray(data) ? data : []).map((row) => ({
      code: row.SecuritiesCompanyCode, name: row.CompanyName, market: "上櫃", date: rocDate(row.Date),
      close: null, pe: num(row.PriceEarningRatio), pb: num(row.PriceBookRatio), dividendYield: num(row.YieldRatio)
    }));
  }

  function parseCloseTable(payload, market) {
    const data = typeof payload === "string" ? JSON.parse(payload) : payload;
    return (Array.isArray(data) ? data : []).map((row) => {
      const close = num(row.ClosingPrice ?? row.Close);
      const change = num(row.Change);
      return {
        code: row.Code || row.SecuritiesCompanyCode, name: row.Name || row.CompanyName, market, date: rocDate(row.Date),
        close, change, changePct: Number.isFinite(close) && Number.isFinite(change) ? pct(close, close - change) : null
      };
    }).filter((row) => row.code);
  }

  function parseOfficialIncome(payload) {
    // 官方彙總損益表：最近一季的年初累計數，單位千元；一般業、金控、銀行等欄名略有不同
    const data = typeof payload === "string" ? JSON.parse(payload) : payload;
    return (Array.isArray(data) ? data : []).map((row) => {
      const keys = Object.keys(row);
      const read = (...patterns) => {
        for (const pattern of patterns) {
          const key = keys.find((item) => pattern.test(item) && num(row[item]) !== null);
          if (key) return num(row[key]);
        }
        return null;
      };
      const thousand = (value) => (value === null ? null : value * 1000);
      const quarter = Number(row["季別"] || row.Season);
      return {
        code: String(row["公司代號"] || row.SecuritiesCompanyCode || "").trim(), period: `${Number(row["年度"] || row.Year) + 1911}Q${quarter}`,
        revenue: thousand(read(/^營業收入$/)), grossProfit: thousand(read(/^營業毛利（毛損）淨額$/, /^營業毛利（毛損）$/)),
        netIncome: thousand(read(/^淨利（淨損）歸屬於母公司業主$/, /^淨利（損）歸屬於母公司業主$/, /歸屬於母公司業主$/, /^本期(稅後)?淨利（淨損）$/)),
        eps: read(/^基本每股盈餘/)
      };
    }).filter((row) => row.code);
  }

  /* ---------- Watchlist import 貼上自選股 ---------- */

  function parseWatchlistPaste(text) {
    const lines = String(text || "").split(/\r?\n/).map((line) => line.trim());
    const stocks = [];
    const seen = new Set();
    const add = (code, name) => {
      if (seen.has(code)) return;
      seen.add(code);
      stocks.push({ code, name: name.replace(/\*$/, "").trim() });
    };
    lines.forEach((line, index) => {
      const yahoo = line.match(/^(\d{4,6}[A-Z]?)\.(TWO?)$/);
      if (!yahoo) return;
      const previous = lines.slice(0, index).reverse().find(Boolean) || "";
      add(yahoo[1], previous);
    });
    if (!stocks.length) {
      // 沒有 Yahoo 格式時，接受「2330 台積電, 2317」這種純代號清單；新聞內文的四位數字不會走到這裡
      const tokens = String(text || "").split(/[\s,，、;；]+/).filter(Boolean);
      tokens.forEach((token) => {
        if (/^(\d{4}|00\d{2,4}[A-Z]?)$/.test(token)) add(token, "");
      });
    }
    const headerIndex = lines.findIndex((line) => line.startsWith("股名/股號"));
    const heading = lines.slice(0, Math.max(headerIndex, 0)).filter(Boolean);
    const suggestedName = heading.length === 1 && heading[0].length <= 20 ? heading[0] : "";
    return { stocks, suggestedName };
  }

  /* ---------- Financial statements 財報 ---------- */

  const NET_INCOME_TYPES = ["EquityAttributableToOwnersOfParent", "IncomeAfterTaxes", "IncomeAfterTax"];

  function groupByDate(rows) {
    const grouped = new Map();
    (rows || []).forEach((row) => {
      if (!grouped.has(row.date)) grouped.set(row.date, {});
      grouped.get(row.date)[row.type] = num(row.value);
    });
    return new Map(Array.from(grouped).sort(([a], [b]) => a.localeCompare(b)));
  }

  function buildQuarters(rows, splits = []) {
    const quarters = Array.from(groupByDate(rows), ([date, item]) => {
      const pick = (...names) => names.map((name) => item[name]).find(Number.isFinite) ?? null;
      const revenue = pick("Revenue");
      const grossProfit = pick("GrossProfit");
      const operatingIncome = pick("OperatingIncome");
      const netIncome = pick(...NET_INCOME_TYPES);
      return {
        date, period: periodOf(date), revenue, grossProfit, operatingIncome, netIncome,
        preTaxIncome: pick("PreTaxIncome"), tax: pick("TAX"),
        netInterestIncome: pick("NetInterestIncome"),
        epsRaw: pick("EPS"), eps: null, epsNote: "",
        grossMargin: ratio(grossProfit, revenue),
        operatingMargin: ratio(operatingIncome, revenue),
        netMargin: ratio(netIncome, revenue)
      };
    });
    const byDate = new Map(quarters.map((row) => [row.date, row]));
    quarters.forEach((row) => {
      if (!Number.isFinite(row.epsRaw)) return;
      const year = row.date.slice(0, 4);
      const own = splitFactor(splits, row.date);
      const priors = [`${year}-03-31`, `${year}-06-30`, `${year}-09-30`].map((date) => byDate.get(date));
      const splitThisYear = splits.some((item) => item.date > `${year}-03-31` && item.date <= row.date);
      if (row.date.endsWith("12-31") && splitThisYear) {
        // 第四季 EPS 由「全年 − 前三季」推得；年中有面額變更或配股時兩者基準不同，要還原後再相減
        if (priors.every((item) => Number.isFinite(item?.epsRaw))) {
          const annual = row.epsRaw + priors.reduce((total, item) => total + item.epsRaw, 0);
          const adjusted = priors.reduce((total, item) => total + item.epsRaw * splitFactor(splits, item.date), 0);
          row.eps = annual * own - adjusted;
          row.epsNote = "已還原成目前股數";
        }
        return;
      }
      row.eps = row.epsRaw * own;
      if (own !== 1) row.epsNote = "已還原成目前股數";
    });
    return quarters.map((row, index) => {
      const previous = quarters[index - 1];
      const lastYear = byDate.get(`${Number(row.date.slice(0, 4)) - 1}${row.date.slice(4)}`);
      const point = (key) => (Number.isFinite(row[key]) && Number.isFinite(lastYear?.[key]) ? row[key] - lastYear[key] : null);
      return {
        ...row,
        grossQoq: pct(row.grossProfit, previous?.grossProfit), grossYoy: pct(row.grossProfit, lastYear?.grossProfit),
        operatingQoq: pct(row.operatingIncome, previous?.operatingIncome), epsQoq: pct(row.eps, previous?.eps),
        revenueQoq: pct(row.revenue, previous?.revenue), revenueYoy: pct(row.revenue, lastYear?.revenue),
        operatingYoy: pct(row.operatingIncome, lastYear?.operatingIncome),
        netIncomeQoq: pct(row.netIncome, previous?.netIncome), netIncomeYoy: pct(row.netIncome, lastYear?.netIncome),
        epsYoy: pct(row.eps, lastYear?.eps),
        grossMarginYoy: point("grossMargin"), operatingMarginYoy: point("operatingMargin"), netMarginYoy: point("netMargin")
      };
    });
  }

  function trailing(quarters, key, offset = 0) {
    const end = quarters.length - offset;
    const rows = quarters.slice(Math.max(0, end - 4), end);
    if (rows.length < 4) return null;
    const months = rows.map((row) => Number(row.date.slice(0, 4)) * 12 + Number(row.date.slice(5, 7)));
    if (months[3] - months[0] !== 9) return null; // 中間缺季就不湊數
    return sum(rows.map((row) => row[key]));
  }

  function marginVerdict(quarters) {
    const last = quarters[quarters.length - 1];
    const changes = [last?.grossMarginYoy, last?.operatingMarginYoy, last?.netMarginYoy];
    if (!last || changes.some((value) => !Number.isFinite(value))) return { label: "資料不足", up: null };
    const up = changes.filter((value) => value > 0).length;
    return { label: up === 3 ? "三率三升" : up === 0 ? "三率三降" : `三率 ${up} 升 ${3 - up} 降`, up };
  }

  function buildCashflow(rows, quarters = []) {
    const revenueByDate = new Map(quarters.map((row) => [row.date, row.revenue]));
    const cumulative = Array.from(groupByDate(rows), ([date, item]) => {
      const ocf = item.CashFlowsFromOperatingActivities ?? item.NetCashInflowFromOperatingActivities ?? null;
      const capex = Number.isFinite(item.PropertyAndPlantAndEquipment) ? -item.PropertyAndPlantAndEquipment : null;
      return {
        date, period: periodOf(date), ocf, capex, depreciation: item.Depreciation ?? null,
        amortization: item.AmortizationExpense ?? null, interest: item.InterestExpense ?? null,
        fcf: Number.isFinite(ocf) && Number.isFinite(capex) ? ocf - capex : null,
        inventoryChange: item.InventoryIncrease ?? null, receivableChange: item.ReceivableIncrease ?? null
      };
    });
    const byDate = new Map(cumulative.map((row) => [row.date, row]));
    const keys = ["ocf", "capex", "depreciation", "amortization", "interest", "fcf"];
    const quarterly = cumulative.map((row) => {
      const year = row.date.slice(0, 4);
      const priorDate = { "06-30": "03-31", "09-30": "06-30", "12-31": "09-30" }[row.date.slice(5)];
      const prior = priorDate ? byDate.get(`${year}-${priorDate}`) : null;
      const single = { date: row.date, period: row.period, revenue: revenueByDate.get(row.date) ?? null };
      keys.forEach((key) => {
        // 現金流量表是年初累計數，單季要用相鄰兩期相減；缺前一期就留空
        if (!priorDate) single[key] = row[key];
        else single[key] = Number.isFinite(row[key]) && Number.isFinite(prior?.[key]) ? row[key] - prior[key] : null;
      });
      single.capexToRevenue = ratio(single.capex, single.revenue);
      return single;
    });
    const annual = cumulative.filter((row) => row.date.endsWith("12-31")).map((row) => {
      const year = row.date.slice(0, 4);
      const revenue = sum(["03-31", "06-30", "09-30", "12-31"].map((tail) => revenueByDate.get(`${year}-${tail}`) ?? null));
      const last = byDate.get(`${Number(year) - 1}-12-31`);
      return {
        ...row, year, revenue, capexYoy: pct(row.capex, last?.capex),
        capexToRevenue: ratio(row.capex, revenue),
        capexToDepreciation: row.depreciation > 0 && Number.isFinite(row.capex) ? row.capex / row.depreciation : null
      };
    });
    const latest = cumulative[cumulative.length - 1] || null;
    const samePeriod = latest ? byDate.get(`${Number(latest.date.slice(0, 4)) - 1}${latest.date.slice(4)}`) || null : null;
    return {
      quarterly, annual: annual.slice(-3), latestCumulative: latest, samePeriodLastYear: samePeriod,
      ttm: { ocf: trailing(quarterly, "ocf"), capex: trailing(quarterly, "capex"), fcf: trailing(quarterly, "fcf"), depreciation: trailing(quarterly, "depreciation"), amortization: trailing(quarterly, "amortization"), interest: trailing(quarterly, "interest") }
    };
  }

  function buildBalance(rows, quarters = []) {
    const dates = Array.from(groupByDate(rows));
    if (!dates.length) return null;
    const [date, item] = dates[dates.length - 1];
    const last = new Map(dates).get(`${Number(date.slice(0, 4)) - 1}${date.slice(4)}`);
    const debtParts = ["ShorttermBorrowings", "ShortTermNotesAndBillsPayable", "LongtermBorrowings", "BondsPayable", "LongtermLiabilitiesCurrentPortion"]
      .map((key) => item[key]).filter(Number.isFinite);
    const debt = debtParts.length ? debtParts.reduce((a, b) => a + b, 0) : null;
    const equity = item.EquityAttributableToOwnersOfParent ?? item.Equity ?? null;
    const operating = trailing(quarters, "operatingIncome");
    const preTax = trailing(quarters, "preTaxIncome");
    const tax = trailing(quarters, "tax");
    const taxRate = preTax > 0 && Number.isFinite(tax) ? Math.min(0.35, Math.max(0, tax / preTax)) : 0.2;
    const totalEquity = item.Equity ?? equity;
    const invested = Number.isFinite(totalEquity) ? totalEquity + (debt || 0) - (item.CashAndCashEquivalents || 0) : null;
    const netIncome = trailing(quarters, "netIncome");
    return {
      date, cash: item.CashAndCashEquivalents ?? null, inventories: item.Inventories ?? null,
      inventoriesYoy: pct(item.Inventories, last?.Inventories),
      receivables: item.AccountsReceivableNet ?? null, receivablesYoy: pct(item.AccountsReceivableNet, last?.AccountsReceivableNet),
      totalAssets: item.TotalAssets ?? null, liabilities: item.Liabilities ?? null, equity, debt,
      debtRatio: ratio(item.Liabilities, item.TotalAssets),
      roe: equity > 0 ? ratio(netIncome, equity) : null,
      roic: invested > 0 && Number.isFinite(operating) ? operating * (1 - taxRate) / invested * 100 : null
    };
  }

  function buildMonthlyRevenue(rows) {
    const list = (rows || []).map((row) => ({
      yearMonth: `${row.revenue_year}-${String(row.revenue_month).padStart(2, "0")}`,
      year: Number(row.revenue_year), month: Number(row.revenue_month), revenue: num(row.revenue)
    })).filter((row) => Number.isFinite(row.revenue)).sort((a, b) => a.yearMonth.localeCompare(b.yearMonth));
    const byMonth = new Map(list.map((row) => [row.yearMonth, row.revenue]));
    const cumulative = (year, month) => sum(Array.from({ length: month }, (_, index) => byMonth.get(`${year}-${String(index + 1).padStart(2, "0")}`) ?? null));
    return list.map((row) => {
      const previousKey = row.month === 1 ? `${row.year - 1}-12` : `${row.year}-${String(row.month - 1).padStart(2, "0")}`;
      const cum = cumulative(row.year, row.month);
      return {
        ...row, mom: pct(row.revenue, byMonth.get(previousKey)),
        yoy: pct(row.revenue, byMonth.get(`${row.year - 1}-${String(row.month).padStart(2, "0")}`)),
        cumulative: cum, cumYoy: pct(cum, cumulative(row.year - 1, row.month))
      };
    });
  }

  // 會計準則變動（例如保險業 2026 年改用 IFRS 17）會重編去年數字；最新一月的年增以公司申報的比較基期為準
  function applyOfficialRevenue(monthly, official) {
    const last = monthly[monthly.length - 1];
    if (!last || !official || official.yearMonth !== last.yearMonth || !(Math.abs(official.revenue / last.revenue - 1) < 0.005)) return monthly;
    const differs = (ours, theirs) => Number.isFinite(theirs) && (!Number.isFinite(ours) || Math.abs(ours - theirs) > 0.5);
    if (!differs(last.yoy, official.yoy) && !differs(last.cumYoy, official.cumYoy)) return monthly;
    return [...monthly.slice(0, -1), { ...last, yoy: official.yoy ?? last.yoy, cumYoy: official.cumYoy ?? last.cumYoy, restated: { yoy: last.yoy, cumYoy: last.cumYoy } }];
  }

  function revenueSummary(monthly) {
    const last = monthly[monthly.length - 1];
    if (!last) return null;
    const recent = monthly.slice(-3);
    const base = recent.map((row) => monthly.find((item) => item.year === row.year - 1 && item.month === row.month)?.revenue ?? null);
    const best = monthly.length >= 13 && monthly.slice(0, -1).every((row) => row.revenue < last.revenue);
    return { ...last, threeMonthYoy: recent.length === 3 ? pct(sum(recent.map((row) => row.revenue)), sum(base)) : null, isHigh: best, months: monthly.length };
  }

  /* ---------- Valuation and dividends 估值與股利 ---------- */

  function cleanSeries(values, limit = 2.5) {
    // 面額變更前後，官方本益比會有幾天用錯基準；與前後 21 日中位數差太多的點剔除
    return values.filter((value, index) => {
      if (!(value > 0)) return false;
      const local = median(values.slice(Math.max(0, index - 10), index + 11).filter((item) => item > 0));
      return value / local < limit && local / value < limit;
    });
  }

  function percentileInfo(values, current) {
    const clean = cleanSeries(values);
    if (clean.length < 120 || !(current > 0)) {
      return { percentile: null, median: median(clean), low: null, high: null, samples: clean.length };
    }
    const below = clean.filter((value) => value < current).length;
    const equal = clean.filter((value) => value === current).length;
    return {
      percentile: (below + equal / 2) / clean.length * 100,
      median: median(clean), low: Math.min(...clean), high: Math.max(...clean), samples: clean.length
    };
  }

  function buildValuation({ perRows = [], splits = [], quarters = [], price = null, priceOnOfficialDate = null, official = null }) {
    const lastRow = perRows[perRows.length - 1] || null;
    const epsTtm = trailing(quarters, "eps");
    const latest = {
      date: official?.date || lastRow?.date || "",
      pe: official ? official.pe : num(lastRow?.PER) || null,
      pb: official ? official.pb : num(lastRow?.PBR) || null
    };
    const derivedPe = epsTtm > 0 && price > 0 ? price / epsTtm : null;
    // 官方本益比是前一交易日的，核對時要用同一天收盤價，否則會把當天漲跌誤認成資料不符
    const samePrice = priceOnOfficialDate > 0 ? priceOnOfficialDate : price;
    const pe = derivedPe ?? (epsTtm === null ? latest.pe : null);
    // PE 不受面額變更影響，歷史值直接沿用；只剔除轉換期的錯誤點
    const peInfo = percentileInfo(perRows.map((row) => num(row.PER)), pe);
    const pbInfo = percentileInfo(perRows.map((row) => num(row.PBR)), latest.pb);
    const gap = derivedPe && latest.pe ? Math.abs(samePrice / epsTtm / latest.pe - 1) * 100 : null;
    const sensitivity = epsTtm > 0 && peInfo.samples >= 120
      ? [["歷史低檔（第 10 百分位）", 0.1], ["歷史中位數", 0.5], ["歷史高檔（第 90 百分位）", 0.9]].map(([label, point]) => {
        const sorted = cleanSeries(perRows.map((row) => num(row.PER))).sort((a, b) => a - b);
        const multiple = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * point))];
        return { label, multiple, price: multiple * epsTtm, gapPct: pct(multiple * epsTtm, price) };
      }) : [];
    return {
      date: latest.date, epsTtm, pe, officialPe: latest.pe, pb: latest.pb,
      peInfo, pbInfo, sensitivity, mismatchPct: gap, needsReview: gap !== null && gap > 10,
      years: perRows.length ? Math.round(perRows.length / 245 * 10) / 10 : 0, splitAdjusted: splits.length > 0
    };
  }

  function buildDividends(rows, { splits = [], quarters = [], price = null, today = "" } = {}) {
    const events = (rows || []).map((row) => {
      const exDate = row.CashExDividendTradingDate || row.StockExDividendTradingDate || row.date;
      const factor = splitFactor(splits, exDate);
      return {
        year: Number(String(row.year || "").match(/^(\d+)/)?.[1] || 0) + 1911, exDate,
        cash: ((num(row.CashEarningsDistribution) || 0) + (num(row.CashStatutorySurplus) || 0)) * factor,
        cashPaid: (num(row.CashEarningsDistribution) || 0) + (num(row.CashStatutorySurplus) || 0),
        stock: (num(row.StockEarningsDistribution) || 0) + (num(row.StockStatutorySurplus) || 0)
      };
    }).filter((row) => row.year > 1911 && (row.cash > 0 || row.stock > 0));
    const years = new Map();
    events.forEach((row) => {
      const item = years.get(row.year) || { year: row.year, cash: 0, cashPaid: 0, stock: 0, payments: 0 };
      item.cash += row.cash;
      item.cashPaid += row.cashPaid;
      item.stock += row.stock;
      item.payments += 1;
      years.set(row.year, item);
    });
    const list = Array.from(years.values()).sort((a, b) => a.year - b.year).map((item) => {
      const eps = sum(["03-31", "06-30", "09-30", "12-31"].map((tail) => quarters.find((row) => row.date === `${item.year}-${tail}`)?.eps ?? null));
      return { ...item, eps, payout: eps > 0 ? item.cash / eps * 100 : null };
    });
    const since = today ? `${Number(today.slice(0, 4)) - 1}${today.slice(4)}` : "";
    const last12 = events.filter((row) => row.exDate > since && (!today || row.exDate <= today)).reduce((total, row) => total + row.cash, 0);
    // Consecutive years 連續配息年數：從最近一個有配息的年度往回數
    let streak = 0;
    for (let index = list.length - 1; index >= 0; index -= 1) {
      if (!(list[index].cash > 0)) break;
      if (streak && list[index + 1].year - list[index].year !== 1) break;
      streak += 1;
    }
    const latestYear = list[list.length - 1]?.year || null;
    if (latestYear && today && latestYear < Number(today.slice(0, 4)) - 2) streak = 0;
    return {
      years: list, last12Cash: last12, yield: price > 0 ? last12 / price * 100 : null, streak,
      payout: list.slice().reverse().find((row) => Number.isFinite(row.payout))?.payout ?? null
    };
  }

  /* ---------- Chips 籌碼 ---------- */

  function buildChips(instRows, marginRows) {
    const byDate = new Map();
    (instRows || []).forEach((row) => {
      const item = byDate.get(row.date) || { date: row.date, foreign: 0, trust: 0, dealer: 0 };
      const net = ((num(row.buy) || 0) - (num(row.sell) || 0)) / 1000;
      if (/^Foreign/.test(row.name)) item.foreign += net;
      else if (row.name === "Investment_Trust") item.trust += net;
      else if (/^Dealer/.test(row.name)) item.dealer += net;
      byDate.set(row.date, item);
    });
    const days = Array.from(byDate.values()).sort((a, b) => a.date.localeCompare(b.date));
    const over = (count) => {
      if (days.length < count) return null;
      const rows = days.slice(-count);
      const item = { days: count, foreign: sum(rows.map((row) => row.foreign)), trust: sum(rows.map((row) => row.trust)), dealer: sum(rows.map((row) => row.dealer)) };
      return { ...item, total: item.foreign + item.trust + item.dealer };
    };
    const margin = (marginRows || []).map((row) => ({
      date: row.date, balance: num(row.MarginPurchaseTodayBalance), limit: num(row.MarginPurchaseLimit), short: num(row.ShortSaleTodayBalance)
    })).filter((row) => Number.isFinite(row.balance));
    const last = margin[margin.length - 1];
    const change = (count) => (margin.length > count ? last.balance - margin[margin.length - 1 - count].balance : null);
    return {
      date: days[days.length - 1]?.date || "", windows: [1, 5, 20].map(over).filter(Boolean), days,
      margin: last ? {
        ...last, change5: change(5), change20: change(20),
        change20Pct: margin.length > 20 ? pct(last.balance, margin[margin.length - 21].balance) : null,
        usage: ratio(last.balance, last.limit), shortRatio: ratio(last.short, last.balance)
      } : null
    };
  }

  /* ---------- Technicals 技術面 ---------- */

  function movingAverage(rows, length, offset = 0) {
    const end = rows.length - offset;
    if (end < length) return null;
    return average(rows.slice(end - length, end).map((row) => row.close));
  }

  function rsi14(rows) {
    if (rows.length < 60) return null;
    let gain = 0;
    let loss = 0;
    for (let index = 1; index < rows.length; index += 1) {
      const diff = rows[index].close - rows[index - 1].close;
      const up = Math.max(diff, 0);
      const down = Math.max(-diff, 0);
      if (index <= 14) { gain += up / 14; loss += down / 14; }
      else { gain = (gain * 13 + up) / 14; loss = (loss * 13 + down) / 14; }
    }
    if (gain + loss === 0) return 50;
    return gain / (gain + loss) * 100;
  }

  function priceLevels(rows, averages, close) {
    const candidates = [];
    const recent = rows.slice(-120);
    for (let index = 5; index < recent.length - 5; index += 1) {
      const span = recent.slice(index - 5, index + 6);
      if (recent[index].high === Math.max(...span.map((row) => row.high))) candidates.push({ price: recent[index].high, reason: `${recent[index].date.slice(5).replace("-", "/")} 前波高點` });
      if (recent[index].low === Math.min(...span.map((row) => row.low))) candidates.push({ price: recent[index].low, reason: `${recent[index].date.slice(5).replace("-", "/")} 前波低點` });
    }
    const year = rows.slice(-252);
    if (year.length >= 200) {
      candidates.push({ price: Math.max(...year.map((row) => row.high)), reason: "52 週高點" });
      candidates.push({ price: Math.min(...year.map((row) => row.low)), reason: "52 週低點" });
    }
    [["月線", averages.ma20], ["季線", averages.ma60], ["半年線", averages.ma120], ["年線", averages.ma240]].forEach(([label, value]) => {
      if (Number.isFinite(value)) candidates.push({ price: value, reason: label });
    });
    const pick = (side) => {
      const sorted = candidates
        .filter((item) => (side === "support" ? item.price < close * 0.995 : item.price > close * 1.005))
        .sort((a, b) => (side === "support" ? b.price - a.price : a.price - b.price));
      const zones = [];
      sorted.forEach((item) => {
        const near = zones.find((zone) => Math.abs(zone.price / item.price - 1) < 0.02);
        if (near) { if (!near.reasons.includes(item.reason)) near.reasons.push(item.reason); }
        else if (zones.length < 3) zones.push({ price: item.price, reasons: [item.reason] });
      });
      return zones.map((zone) => ({ price: zone.price, reason: zone.reasons.slice(0, 3).join("、"), distancePct: pct(zone.price, close) }));
    };
    return { supports: pick("support"), resistances: pick("resistance") };
  }

  function buildTechnical(rows) {
    if (!rows || rows.length < 20) return { ready: false, count: rows?.length || 0 };
    const last = rows[rows.length - 1];
    const close = last.close;
    const averages = {};
    const bias = {};
    [5, 20, 60, 120, 240].forEach((length) => {
      averages[`ma${length}`] = movingAverage(rows, length);
      bias[`bias${length}`] = pct(close, averages[`ma${length}`]);
    });
    const slope60 = pct(averages.ma60, movingAverage(rows, 60, 10));
    const slope20 = pct(averages.ma20, movingAverage(rows, 20, 5));
    const year = rows.slice(-252);
    const high52 = Math.max(...year.map((row) => row.high));
    const low52 = Math.min(...year.map((row) => row.low));
    const averageVolume20 = average(rows.slice(-21, -1).map((row) => row.volume));
    const volumeRatio = averageVolume20 > 0 ? last.volume / averageVolume20 : null;
    const changePct = rows.length > 1 ? pct(close, rows[rows.length - 2].close) : null;
    const change = rows.length > 1 ? close - rows[rows.length - 2].close : null;
    const { ma20, ma60, ma240 } = averages;
    const longLine = Number.isFinite(ma240) ? ma240 : ma60;
    const longName = Number.isFinite(ma240) ? "年線" : "季線";
    let stage;
    if (!Number.isFinite(ma60)) stage = "unknown";
    else if (close > ma20 && ma20 > ma60 && close > longLine && slope60 >= 0) stage = "uptrend";
    else if (close > ma60 && close > longLine && close <= ma20) stage = "pullback";
    else if (close < ma60 && close > ma20) stage = "rebound";
    else if (close < ma20 && close < ma60) stage = close < longLine ? "downtrend" : "correction";
    else stage = "range";
    const labels = {
      uptrend: "上升趨勢", pullback: "多頭中的拉回", rebound: "反彈，還沒確認轉多",
      correction: "跌破月線與季線的修正", downtrend: "下跌趨勢", range: "整理，方向未定", unknown: "上市時間短，均線資料不足"
    };
    const p = priceText;
    const readings = {
      uptrend: `站上月線${longName === "年線" ? "、季線與年線" : "與季線"}，季線向上。`,
      pullback: `仍在季線 ${p(ma60)} 之上，但跌破月線 ${p(ma20)}，短線轉弱、中期架構還在。`,
      rebound: `已站回月線 ${p(ma20)}，但還在季線 ${p(ma60)} 之下，只能算反彈。`,
      correction: `月線 ${p(ma20)}、季線 ${p(ma60)} 都跌破，只剩${longName} ${p(longLine)} 撐住。`,
      downtrend: `在月線${longName === "年線" ? "、季線與年線" : "與季線"}之下，賣壓還沒結束。`,
      range: `均線糾結，月線 ${p(ma20)}、季線 ${p(ma60)}，還沒走出方向。`,
      unknown: `只有 ${rows.length} 個交易日，季線以上的判斷先不做。`
    };
    const volumeText = !Number.isFinite(volumeRatio) ? "量能資料不足"
      : volumeRatio >= 2 ? `量增到 20 日均量的 ${fmt(volumeRatio)} 倍${changePct < 0 ? "而且收跌，留意賣壓" : ""}`
        : volumeRatio <= 0.6 ? `量縮，只有 20 日均量的 ${fmt(volumeRatio * 100, 0)}%`
          : `量能接近平常（20 日均量的 ${fmt(volumeRatio * 100, 0)}%）`;
    return {
      ready: true, count: rows.length, date: last.date, close, change, changePct, ...averages, ...bias, slope20, slope60,
      rsi: rsi14(rows), high52, low52, fromHighPct: pct(close, high52), fromLowPct: pct(close, low52), fullYear: rows.length >= 252,
      volume: last.volume / 1000, averageVolume20: averageVolume20 === null ? null : averageVolume20 / 1000, volumeRatio, volumeText,
      turnover20: average(rows.slice(-20).map((row) => row.close * row.volume)),
      stage, stageLabel: labels[stage], reading: readings[stage], longName, longLine, ...priceLevels(rows, averages, close)
    };
  }

  /* ---------- Decision rules 判斷規則 ---------- */

  function securityKind(code, quarters = [], industry = "") {
    if (/^00/.test(code)) return "etf";
    if (/金融|保險|銀行|證券/.test(industry)) return "financial";
    const last = quarters[quarters.length - 1];
    if (last && Number.isFinite(last.netInterestIncome) && !Number.isFinite(last.grossProfit)) return "financial";
    return "general";
  }

  function check(id, label, status, text, rule) {
    return { id, label, status, text, rule };
  }

  function growthChecks(ctx) {
    const { revenue, quarters, cashflow, valuation } = ctx;
    const checks = [];
    const rule1 = "近 3 個月合計與今年累計營收年增都 ≥ 10% 為符合；都衰退為不符；其餘觀察。";
    if (!revenue || !Number.isFinite(revenue.threeMonthYoy) || !Number.isFinite(revenue.cumYoy)) checks.push(check("growth", "營收成長", "missing", "沒有足夠的月營收可比較", rule1));
    else {
      const { threeMonthYoy: recent, cumYoy } = revenue;
      const status = recent >= 10 && cumYoy >= 10 ? "pass" : recent < 0 && cumYoy < 0 ? "fail" : "watch";
      checks.push(check("growth", "營收成長", status, `近 3 個月營收年增 ${signed(recent)}，今年累計 ${signed(cumYoy)}${recent >= 25 ? "，屬高成長" : ""}`, rule1));
    }

    const last = quarters[quarters.length - 1];
    const netIncome = trailing(quarters, "netIncome");
    const netIncomeYoy = pct(netIncome, trailing(quarters, "netIncome", 4));
    const rule2 = "近四季稅後淨利為正且年增、最新一季營益率年減不超過 1 個百分點為符合；虧損或年減逾 20% 為不符。";
    if (!last || netIncome === null) checks.push(check("profit", "獲利品質", "missing", "季報不足四季", rule2));
    else {
      const margin = last.operatingMarginYoy;
      const status = netIncome <= 0 || last.netIncome <= 0 || (netIncomeYoy !== null && netIncomeYoy < -20) ? "fail"
        : netIncomeYoy > 0 && margin !== null && margin >= -1 ? "pass" : "watch";
      const profitText = netIncome <= 0 ? `近四季虧損 ${fmt(Math.abs(netIncome) / YI)} 億元`
        : last.netIncome <= 0 ? `${last.period} 單季虧損`
          : netIncomeYoy === null ? "前一年同期虧損或缺資料，無法算年增" : `近四季淨利年增 ${signed(netIncomeYoy)}`;
      checks.push(check("profit", "獲利品質", status, `${profitText}，${last.period} 營益率 ${fmt(last.operatingMargin)}%${margin === null ? "" : `（年增減 ${signed(margin, 1, " 個百分點")}）`}`, rule2));
    }

    const rule3 = "近四季營業現金流與自由現金流都為正為符合；營業現金流為負為不符；營業現金流為正但自由現金流為負為觀察。";
    const { ocf, fcf } = cashflow?.ttm || {};
    if (!Number.isFinite(ocf)) checks.push(check("cash", "現金流", "missing", "現金流量表不足四季", rule3));
    else {
      const status = ocf <= 0 ? "fail" : !Number.isFinite(fcf) || fcf < 0 ? "watch" : "pass";
      checks.push(check("cash", "現金流", status, `近四季營業現金流 ${signed(ocf / YI, 1, " 億")}，自由現金流 ${Number.isFinite(fcf) ? signed(fcf / YI, 1, " 億") : "待核"}`, rule3));
    }

    const rule4 = "本益比落在自己近五年的第 50 百分位以下為符合；50–80 為觀察；80 以上或虧損為不符。";
    const { pe, peInfo, epsTtm } = valuation || {};
    if (epsTtm !== null && epsTtm <= 0) checks.push(check("value", "估值", "fail", "近四季 EPS 為負，本益比不適用", rule4));
    else if (!(pe > 0) || !Number.isFinite(peInfo?.percentile)) checks.push(check("value", "估值", "missing", pe > 0 ? `本益比 ${fmt(pe)} 倍，歷史資料不到半年，無法比高低` : "沒有本益比資料", rule4));
    else {
      const status = peInfo.percentile <= 50 ? "pass" : peInfo.percentile <= 80 ? "watch" : "fail";
      checks.push(check("value", "估值", status, `本益比 ${fmt(pe)} 倍，比自己近 ${fmt(valuation.years, 0)} 年 ${fmt(peInfo.percentile, 0)}% 的時間貴（中位數 ${fmt(peInfo.median)} 倍）`, rule4));
    }
    return checks;
  }

  function financialChecks(ctx) {
    const { quarters, balance, valuation, dividends } = ctx;
    const checks = [];
    const netIncome = trailing(quarters, "netIncome");
    const yoy = pct(netIncome, trailing(quarters, "netIncome", 4));
    const rule1 = "近四季淨利年增 ≥ 0 為符合；年減 20% 內為觀察；更差或虧損為不符。";
    checks.push(netIncome === null ? check("profit", "獲利", "missing", "季報不足四季", rule1)
      : check("profit", "獲利", netIncome <= 0 || (yoy !== null && yoy < -20) ? "fail" : yoy !== null && yoy >= 0 ? "pass" : "watch",
        `近四季淨利 ${fmt(netIncome / YI, 0)} 億元，年增 ${signed(yoy)}`, rule1));
    const rule2 = "股東權益報酬率（ROE）≥ 10% 為符合；7–10% 為觀察；低於 7% 為不符。";
    const roe = balance?.roe;
    checks.push(!Number.isFinite(roe) ? check("roe", "ROE", "missing", "缺資產負債表", rule2)
      : check("roe", "ROE", roe >= 10 ? "pass" : roe >= 7 ? "watch" : "fail", `近四季 ROE 約 ${fmt(roe)}%`, rule2));
    checks.push(dividendCheck(dividends));
    const rule4 = "股價淨值比落在自己近五年的第 50 百分位以下為符合；50–80 為觀察；80 以上為不符。";
    const { pb, pbInfo } = valuation || {};
    checks.push(!(pb > 0) || !Number.isFinite(pbInfo?.percentile) ? check("value", "估值（PB）", "missing", "股價淨值比歷史不足", rule4)
      : check("value", "估值（PB）", pbInfo.percentile <= 50 ? "pass" : pbInfo.percentile <= 80 ? "watch" : "fail",
        `股價淨值比 ${fmt(pb, 2)} 倍，比自己近 ${fmt(valuation.years, 0)} 年 ${fmt(pbInfo.percentile, 0)}% 的時間貴`, rule4));
    return checks;
  }

  function dividendCheck(dividends) {
    const rule = "連續配現金 ≥ 5 年且近一年現金殖利率 ≥ 4% 為符合；殖利率低於 2.5% 或近兩年沒配息為不符；其餘觀察。";
    if (!dividends || !dividends.years.length) return check("dividend", "股利", "missing", "查不到配息紀錄", rule);
    const { yield: rate, streak } = dividends;
    const status = streak === 0 || !(rate >= 2.5) ? "fail" : streak >= 5 && rate >= 4 ? "pass" : "watch";
    return check("dividend", "股利", status, `近一年現金殖利率 ${fmt(rate)}%，${streak >= 6 ? "至少" : ""}連續配息 ${streak} 年`, rule);
  }

  function incomeChecks(ctx) {
    const { quarters, cashflow, dividends } = ctx;
    const checks = [dividendCheck(dividends)];
    const rule2 = "最近年度現金配發率 30–90% 為符合；90–100% 或低於 30% 為觀察；超過 100% 為不符（拿老本配息）。";
    const payout = dividends?.payout;
    checks.push(!Number.isFinite(payout) ? check("payout", "配發率", "missing", "缺完整年度 EPS 或配息", rule2)
      : check("payout", "配發率", payout > 100 ? "fail" : payout > 90 || payout < 30 ? "watch" : "pass", `最近年度現金配發率 ${fmt(payout, 0)}%`, rule2));
    const netIncome = trailing(quarters, "netIncome");
    const yoy = pct(netIncome, trailing(quarters, "netIncome", 4));
    const rule3 = "近四季淨利年減不超過 10% 為符合；年減 10–25% 為觀察；更差或虧損為不符。";
    checks.push(netIncome === null ? check("profit", "獲利穩定", "missing", "季報不足四季", rule3)
      : check("profit", "獲利穩定", netIncome <= 0 || (yoy !== null && yoy < -25) ? "fail" : yoy !== null && yoy >= -10 ? "pass" : "watch",
        `近四季淨利 ${fmt(netIncome / YI)} 億元，年增 ${signed(yoy)}`, rule3));
    const rule4 = "近四季自由現金流為正為符合；只有營業現金流為正為觀察；營業現金流為負為不符。";
    const { ocf, fcf } = cashflow?.ttm || {};
    checks.push(!Number.isFinite(ocf) ? check("cash", "現金流", "missing", "現金流量表不足四季", rule4)
      : check("cash", "現金流", ocf <= 0 ? "fail" : fcf > 0 ? "pass" : "watch",
        `近四季營業現金流 ${signed(ocf / YI, 1, " 億")}，自由現金流 ${Number.isFinite(fcf) ? signed(fcf / YI, 1, " 億") : "待核"}`, rule4));
    return checks;
  }

  function trendCheck(technical) {
    const rule = "上升趨勢或季線之上的拉回為符合；反彈、整理、修正為觀察；月線、季線、年線都跌破為不符。";
    if (!technical?.ready || technical.stage === "unknown") return check("trend", "股價趨勢", "missing", technical?.reading || "日線不足", rule);
    const status = ["uptrend", "pullback"].includes(technical.stage) ? "pass" : technical.stage === "downtrend" ? "fail" : "watch";
    return check("trend", "股價趨勢", status, `${technical.stageLabel}。${technical.reading}`, rule);
  }

  function nextReportDates(today) {
    const year = Number(today.slice(0, 4));
    const day = today.slice(5);
    const monthly = Number(today.slice(8)) <= 10 ? today.slice(0, 7) : (() => {
      const month = Number(today.slice(5, 7));
      return month === 12 ? `${year + 1}-01` : `${year}-${String(month + 1).padStart(2, "0")}`;
    })();
    const deadlines = [["03-31", "去年年報"], ["05-15", "第一季季報"], ["08-14", "第二季季報"], ["11-14", "第三季季報"]];
    const next = deadlines.find(([date]) => date >= day);
    return {
      revenue: `${monthly}-10`,
      report: next ? { date: `${year}-${next[0]}`, label: next[1] } : { date: `${year + 1}-03-31`, label: "今年年報" }
    };
  }

  function buildWatchPoints(technical, verdict, today) {
    const points = [];
    if (technical?.ready) {
      const support = technical.supports[0];
      const p = priceText;
      if (technical.stage === "uptrend") points.push(`跌破月線 ${p(technical.ma20)} 就要重新評估，轉弱的底線看季線 ${p(technical.ma60)}。`);
      else if (technical.stage === "pullback") points.push(`收盤站回月線 ${p(technical.ma20)} 代表拉回結束；跌破季線 ${p(technical.ma60)} 就不再是單純拉回。`);
      else if (technical.stage === "rebound") points.push(`收盤站上季線 ${p(technical.ma60)}、而且季線不再下彎，才算確認轉多。`);
      else if (technical.stage === "correction") points.push(`先看${technical.longName} ${p(technical.longLine)} 能不能守住，再看能不能站回月線 ${p(technical.ma20)}。`);
      else if (technical.stage === "downtrend") points.push(`先等收盤站回月線 ${p(technical.ma20)}${support ? `；下方支撐看 ${p(support.price)}（${support.reason}）` : ""}。`);
      else if (technical.stage === "range") points.push(`看哪一邊先突破：上方 ${p(technical.resistances[0]?.price)}，下方 ${p(support?.price)}。`);
    }
    const dates = nextReportDates(today);
    points.push(`下一次月營收 ${dates.revenue.slice(5).replace("-", "/")} 前公布，${dates.report.label}最晚 ${dates.report.date.slice(5).replace("-", "/")}。`);
    return points;
  }

  function riskCandidates(ctx, checks) {
    const { technical, balance, cashflow, chips, valuation, quarters, kind } = ctx;
    const risks = checks.filter((item) => item.status === "fail").map((item) => ({ weight: { cash: 90, profit: 95, growth: 80, value: 70, dividend: 75, payout: 85, roe: 75, trend: 65 }[item.id] || 50, text: item.text }));
    if (kind !== "financial") {
      const revenueYoy = quarters[quarters.length - 1]?.revenueYoy;
      if (balance?.inventoriesYoy > 30 && Number.isFinite(revenueYoy) && balance.inventoriesYoy > revenueYoy + 20) {
        risks.push({ weight: 60, text: `存貨年增 ${signed(balance.inventoriesYoy)}，比營收年增 ${signed(revenueYoy)} 快很多，留意去化` });
      }
      if (cashflow?.ttm?.ocf > 0 && cashflow.ttm.fcf < 0) risks.push({ weight: 55, text: `資本支出大於本業賺進的現金，近四季自由現金流 ${signed(cashflow.ttm.fcf / YI, 1, " 億")}` });
      if (balance?.debtRatio > 65) risks.push({ weight: 45, text: `負債比 ${fmt(balance.debtRatio, 0)}%，偏高` });
    }
    if (technical?.bias20 > 15) risks.push({ weight: 62, text: `股價比月線高 ${fmt(technical.bias20)}%，短線過熱` });
    if (chips?.margin?.change20Pct > 20) risks.push({ weight: 40, text: `融資 20 日增加 ${fmt(chips.margin.change20Pct, 0)}%，散戶槓桿升溫` });
    if (technical?.turnover20 < 2e7) risks.push({ weight: 50, text: `近 20 日平均成交只有 ${fmt(technical.turnover20 / 1e4, 0)} 萬元，不容易進出` });
    if (technical?.ready && !technical.fullYear) risks.push({ weight: 58, text: `上市櫃交易只有 ${technical.count} 天，長期表現無從比較` });
    if (valuation?.peInfo?.percentile > 50 && valuation.peInfo.percentile <= 80) risks.push({ weight: 30, text: `估值在自己歷史的中高位，第 ${fmt(valuation.peInfo.percentile, 0)} 百分位` });
    return risks.sort((a, b) => b.weight - a.weight);
  }

  const VERDICTS = {
    research: { label: "值得研究", hint: "基本面沒有不符，股價趨勢也配合" },
    wait: { label: "先等等", hint: "有一部分條件還沒到位" },
    avoid: { label: "暫時避開", hint: "多項條件不符" },
    unknown: { label: "資料不足", hint: "缺的資料太多，先不下結論" },
    etf: { label: "ETF", hint: "一籃子股票，不用個別公司的標準判斷" }
  };

  function assess(ctx, lens = "auto", today = "") {
    const kind = ctx.kind;
    if (kind === "etf") {
      const code = ctx.code;
      const leveraged = /L$/.test(code);
      const inverse = /R$/.test(code);
      const watch = buildWatchPoints(ctx.technical, "etf", today || "2000-01-01").slice(0, 1);
      return {
        verdict: "etf", ...VERDICTS.etf, lens: "etf", checks: [trendCheck(ctx.technical)],
        reasons: ctx.technical?.ready ? [`${ctx.technical.stageLabel}：${ctx.technical.reading}`] : [],
        risk: leveraged || inverse ? `${inverse ? "反向" : "槓桿"}型 ETF 每天重設倍數，震盪時會耗損，不適合長期放著` : "看的是追蹤指數或經理人選股，不看單一公司財報",
        otherRisks: [], watch, summary: ctx.technical?.stageLabel || "日線不足"
      };
    }
    const activeLens = kind === "financial" ? "financial" : lens === "income" ? "income" : "growth";
    const fundamental = activeLens === "financial" ? financialChecks(ctx) : activeLens === "income" ? incomeChecks(ctx) : growthChecks(ctx);
    const trend = trendCheck(ctx.technical);
    const checks = [...fundamental, trend];
    const count = (list, status) => list.filter((item) => item.status === status).length;
    const businessFails = fundamental.filter((item) => item.status === "fail" && item.id !== "value").length;
    const overheated = ctx.technical?.bias20 > 15;
    let verdict;
    if (count(checks, "missing") >= 2) verdict = "unknown";
    else if (businessFails >= 2 || (businessFails >= 1 && trend.status === "fail")) verdict = "avoid";
    else if (count(fundamental, "fail") === 0 && count(fundamental, "pass") >= 2 && trend.status === "pass" && !overheated) verdict = "research";
    else verdict = "wait";
    // 「先等等」再細分成到底在等什麼，否則看完仍不知道下一步
    let display = VERDICTS[verdict];
    if (verdict === "wait") {
      const solid = businessFails === 0 && count(fundamental.filter((item) => item.id !== "value"), "pass") >= 2;
      const expensive = overheated || fundamental.some((item) => item.id === "value" && item.status === "fail");
      if (solid && expensive && trend.status !== "fail") display = { label: "等拉回", hint: "公司數字過關，但價格偏高" };
      else if (solid && !expensive && trend.status !== "pass") display = { label: "等轉強", hint: "公司數字過關，等股價趨勢配合" };
      else display = { label: "先觀察", hint: solid ? "公司數字過關，但價格偏高、股價也還弱" : "公司數字還有疑慮，先看下一次營收和季報" };
    }
    const byStatus = (status) => checks.filter((item) => item.status === status);
    const ordered = verdict === "research" ? [...byStatus("pass"), ...byStatus("watch")]
      : verdict === "avoid" ? [...byStatus("fail"), ...byStatus("watch")]
        : verdict === "unknown" ? [...byStatus("missing"), ...byStatus("fail")]
          : [...byStatus("fail"), ...byStatus("watch"), ...byStatus("pass")];
    const reasons = ordered.slice(0, 3);
    if (verdict === "wait" && overheated && !byStatus("fail").length) reasons.unshift(check("heat", "短線位置", "watch", `股價比月線高 ${fmt(ctx.technical.bias20)}%，追高風險大`, ""));
    if (verdict === "wait" && byStatus("pass").length && !reasons.some((item) => item.status === "pass")) reasons[Math.min(2, reasons.length)] = byStatus("pass")[0];
    const risks = riskCandidates(ctx, checks);
    const used = new Set(reasons.slice(0, 3).map((item) => item.text));
    const mainRisk = risks.find((item) => !used.has(item.text)) || risks[0];
    return {
      verdict, ...display, lens: activeLens, checks,
      reasons: reasons.slice(0, 3).map((item) => `${item.label}：${item.text}`),
      risk: mainRisk?.text || "目前的公開數字沒有明顯警訊；客戶集中、訂單與產業變化仍要看法說會",
      otherRisks: risks.filter((item) => item !== mainRisk).slice(0, 3).map((item) => item.text),
      watch: buildWatchPoints(ctx.technical, verdict, today || "2000-01-01"),
      summary: `${count(checks, "pass")} 項符合、${count(checks, "watch")} 項觀察、${count(checks, "fail")} 項不符${count(checks, "missing") ? `、${count(checks, "missing")} 項缺資料` : ""}`
    };
  }

  /* ---------- Whole model 組合 ---------- */

  function buildModel(input) {
    const code = String(input.code);
    // Share-basis adjustments 優先用日線來源附帶的分割／配股事件；沒有才由 FinMind 分割表與股利表推回
    const splits = input.adjustments || [...parseSplits(input.splits || []), ...stockDividendAdjustments(input.dividends || [])];
    const prices = input.prices || [];
    const price = prices[prices.length - 1]?.close ?? null;
    const quarters = buildQuarters(input.financials || [], splits);
    const kind = securityKind(code, quarters, input.industry || "");
    const cashflow = buildCashflow(input.cashflows || [], quarters);
    const balance = buildBalance(input.balances || [], quarters);
    const monthly = applyOfficialRevenue(buildMonthlyRevenue(input.revenues || []), input.officialRevenue);
    const valuation = buildValuation({ perRows: input.valuations || [], splits, quarters, price, priceOnOfficialDate: prices.find((row) => row.date === input.officialValuation?.date)?.close ?? null, official: input.officialValuation || null });
    const dividends = buildDividends(input.dividends || [], { splits, quarters, price, today: input.today });
    const technical = buildTechnical(prices);
    const chips = buildChips(input.institutional || [], input.margins || []);
    const reviews = [];
    const officialClose = input.officialClose;
    if (officialClose?.close > 0 && prices.length) {
      const sameDay = prices.find((row) => row.date === officialClose.date);
      if (sameDay && Math.abs(sameDay.close / officialClose.close - 1) > 0.005) {
        reviews.push(`${officialClose.date} 收盤價：Yahoo ${priceText(sameDay.close)}，官方 ${priceText(officialClose.close)}，兩邊不同`);
      }
    }
    if (valuation.needsReview) reviews.push(`本益比：用近四季 EPS 算是 ${fmt(valuation.pe)} 倍，官方公布 ${fmt(valuation.officialPe)} 倍，差超過 10%`);
    const official = input.officialIncome;
    const lastQuarter = quarters[quarters.length - 1];
    let officialCheck = "";
    if (official && lastQuarter?.period === official.period) {
      const year = lastQuarter.date.slice(0, 4);
      const count = Number(official.period.slice(-1));
      const total = (key) => {
        const rows = quarters.filter((row) => row.date.startsWith(year));
        return rows.length === count ? sum(rows.map((row) => row[key])) : null;
      };
      const compare = [["營收", total("revenue"), official.revenue], ["稅後淨利", total("netIncome"), official.netIncome]].filter(([, ours, theirs]) => Number.isFinite(ours) && Number.isFinite(theirs));
      // 金融業「營收」口徑不同，只核對淨利
      const used = kind === "financial" ? compare.filter(([label]) => label === "稅後淨利") : compare;
      const wrong = used.filter(([, ours, theirs]) => Math.abs(ours - theirs) > Math.max(Math.abs(theirs) * 0.005, 2e6));
      wrong.forEach(([label, ours, theirs]) => reviews.push(`${official.period} 累計${label}：FinMind ${fmt(ours / YI, 2)} 億，官方 ${fmt(theirs / YI, 2)} 億`));
      if (used.length && !wrong.length) officialCheck = `${official.period} 累計${used.map(([label]) => label).join("、")}和官方一致`;
    }
    const model = {
      version: VERSION, code, name: input.name || code, industry: input.industry || "", market: input.market || "", kind, price,
      quarters, margins: marginVerdict(quarters), cashflow, balance, monthly, revenue: revenueSummary(monthly),
      valuation, dividends, technical, chips, splits, reviews, officialCheck, today: input.today || ""
    };
    return { ...model, decision: assess(model, input.lens || "auto", input.today || "") };
  }

  function buildAiPrompt(model, extras = {}) {
    // 只放公開市場資料，不放持股、成本或筆記
    const lines = [`請分析台股 ${model.code} ${model.name}。以下是我從公開資料整理的數字，請先核對再使用，查不到的請直接說查不到。`, ""];
    const { technical: t, valuation: v, revenue: r, balance: b, cashflow: c } = model;
    if (t.ready) lines.push(`股價（${t.date}）：${priceText(t.close)}，月線 ${priceText(t.ma20)}（乖離 ${signed(t.bias20)}）、季線 ${priceText(t.ma60)}（${signed(t.bias60)}）、年線 ${priceText(t.ma240)}（${signed(t.bias240)}），距 52 週高點 ${signed(t.fromHighPct)}，RSI14 ${fmt(t.rsi, 0)}`);
    if (r) lines.push(`月營收（${r.yearMonth}）：${fmt(r.revenue / YI, 2)} 億元，月增 ${signed(r.mom)}、年增 ${signed(r.yoy)}、累計年增 ${signed(r.cumYoy)}`);
    model.quarters.slice(-4).forEach((q) => lines.push(`${q.period}：營收 ${fmt(q.revenue / YI)} 億、毛利率 ${fmt(q.grossMargin)}%、營益率 ${fmt(q.operatingMargin)}%、稅後淨利 ${fmt(q.netIncome / YI)} 億、EPS ${fmt(q.eps, 2)}`));
    if (model.kind === "general" && Number.isFinite(c.ttm.ocf)) lines.push(`近四季：營業現金流 ${fmt(c.ttm.ocf / YI)} 億、資本支出 ${fmt(c.ttm.capex / YI)} 億、自由現金流 ${fmt(c.ttm.fcf / YI)} 億`);
    if (v.pe) lines.push(`估值：近四季 EPS ${fmt(v.epsTtm, 2)}、本益比 ${fmt(v.pe)} 倍（近五年第 ${fmt(v.peInfo.percentile, 0)} 百分位）、股價淨值比 ${fmt(v.pb, 2)}`);
    if (Number.isFinite(b?.roe)) lines.push(`ROE（近四季）${fmt(b.roe)}%、負債比 ${fmt(b.debtRatio, 0)}%`);
    if (extras.chains?.length) lines.push(`產業價值鏈：${extras.chains.map((item) => `${item.industry}／${item.node}`).join("；")}`);
    if (extras.peers?.length) lines.push(`同一環節的公司：${extras.peers.slice(0, 8).map((item) => `${item.code} ${item.name}`).join("、")}`);
    lines.push("", "請依序回答，每個數字附期間、來源與計算口徑，查不到就寫查不到，事實與推論分開：",
      "1. 賣什麼？產品與服務、營收組成、各事業部門的獲利貢獻。", "2. 賣給誰？主要客戶、終端市場、地區分布、客戶集中度。",
      "3. 跟誰競爭？台灣與全球對手、市占率、同業獲利能力。",
      "4. 客戶為什麼選它？護城河要量化：市占、認證時間、合格供應商數、續約率、3–5 年毛利率與同業差距、ROIC 減 WACC、經常性收入占比。",
      "5. 未來靠什麼成長？訂單、產能利用率、新產品（送樣、認證、量產分開寫）、擴產、有機與併購成長。",
      "6. EPS 成長來自本業、毛利率、業外、匯兌、一次性利益、稅率還是股本變動？", "7. 最新法說會重點與公司展望，以及預估 EPS 的來源。",
      "8. 什麼情況代表原本的投資假設錯了？", "", "不要只憑單月營收下結論，也不要把歷史支撐價位當成一定有效的底部。");
    return lines.join("\n");
  }

  // 個股標題與長線價位表共用同一個報價基準。
  function currentQuote(item) {
    const q = item.quote;
    const date = item.model.technical.date;
    return Number.isFinite(q?.price) && q.price > 0 && typeof q.sourceDate === "string" &&
      /^\d{4}-\d{2}-\d{2}$/.test(q.sourceDate) && (!date || q.sourceDate >= date) ? q : null;
  }

  globalScope.TwStockInsight = {
    currentQuote,
    version: VERSION, YI, num, pct, fmt, signed, priceText, median,
    parseFinMind, parseYahooChart, parseSplits, stockDividendAdjustments, parsePriceRows, parseExchangeDaily, parseCompanyChain, parseIndustryChain, parseYahooProfile,
    parseCsv, parseRevenueCsv, parseRevenueJson, parseTwseValuationTable, parseTpexValuationTable, parseCloseTable, parseOfficialIncome, parseWatchlistPaste,
    buildQuarters, trailing, marginVerdict, buildCashflow, buildBalance, buildMonthlyRevenue, revenueSummary, buildValuation, buildDividends,
    buildChips, buildTechnical, assess, buildModel, buildAiPrompt, securityKind, nextReportDates
  };
})(typeof globalThis !== "undefined" ? globalThis : self);
