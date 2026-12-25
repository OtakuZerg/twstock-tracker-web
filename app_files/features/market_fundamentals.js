"use strict";

/*
 * Market fundamentals (v24)
 * 公開資訊觀測站的「全市場」彙總表：一次請求就有所有公司一季的損益、資產負債、現金流量，或一個月的營收。
 * 歷史資料隨外掛附上，最新一期由證交所與櫃買中心開放資料補上；逐檔查詢只留給這些表沒有的科目。
 * 純函式，不抓資料。金額單位：千元（與原表相同），EPS 為元；損益與現金流量是年初累計。
 */
(function attachMarketFundamentals(globalScope) {
  const SCHEMA = 1;
  const INCOME = ["revenue", "gross", "operating", "preTax", "tax", "net", "eps"];
  const BALANCE = ["assets", "liabilities", "equity", "totalEquity", "currentAssets", "currentLiabilities"];
  const CASH = ["ocf", "investing", "financing"];
  const REVENUE = ["revenue", "lastYear", "cumulative", "lastCumulative"];
  // derived：哪幾期、哪幾家的損益是由 FinMind 的單季資料加總，不是直接來自彙總表；畫面要標不同來源
  const empty = () => ({ schema: SCHEMA, asOf: "", income: {}, balance: {}, cash: {}, revenue: {}, derived: {} });

  const num = (value) => {
    const text = String(value ?? "").replace(/[,\s]/g, "");
    const parsed = /^-?\d+(\.\d+)?$/.test(text) ? Number(text) : NaN;
    return Number.isFinite(parsed) ? parsed : null;
  };

  /* ---------- HTML tables 表格 ---------- */

  function tables(html) {
    const clean = (cell) => cell.replace(/<[^>]+>|&nbsp;|\s/g, "");
    return Array.from(String(html).matchAll(/<table[^>]*>([\s\S]*?)<\/table>/gi), ([, body]) => body.split(/<tr/i).slice(1)
      .map((row) => Array.from(row.matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi), (cell) => clean(cell[1]))).filter((row) => row.length));
  }

  const isBlocked = (html) => /FOR SECURITY REASONS|因為安全性考量/.test(html);

  // 各業別欄名不同，依序找第一個有數字的欄位
  const INCOME_NAMES = {
    revenue: [/^營業收入(合計)?$/, /^淨收益$/, /^收益(合計)?$/, /^收入(合計)?$/], gross: [/^營業毛利（毛損）淨額$/, /^營業毛利（毛損）$/],
    operating: [/^營業利益(（損失）)?$/], preTax: [/稅前(淨利|損益|純益)/], tax: [/^所得稅(費用|（費用）)/],
    net: [/^(淨利|純益).*歸屬於母公司業主$/, /^本期(稅後)?(淨利|純益)/, /^繼續營業單位本期(稅後)?(淨利|純益)/], eps: [/^基本每股盈餘/]
  };
  const BALANCE_NAMES = {
    assets: [/^資產(總計|總額|合計)$/], liabilities: [/^負債(總計|總額|合計)$/], equity: [/^歸屬於母公司業主(之)?權益(合計)?$/, /^權益(總計|總額|合計)$/],
    totalEquity: [/^權益(總計|總額|合計)$/], currentAssets: [/^流動資產(合計)?$/], currentLiabilities: [/^流動負債(合計)?$/]
  };
  const CASH_NAMES = { ocf: [/營業活動.*現金流[入量]/], investing: [/投資活動.*現金流[入量]/], financing: [/籌資活動.*現金流[入量]/] };

  const pickFrom = (header, cells, names) => {
    const item = Object.fromEntries(Object.entries(names).map(([key, patterns]) => [key, patterns.flatMap((pattern) => header.map((text, index) => (pattern.test(text) ? index : -1)).filter((index) => index >= 0)).map((index) => num(cells[index])).find((value) => value !== null) ?? null]));
    // 銀行沒有「營業收入」欄，用利息淨收益加利息以外淨收益
    if ("revenue" in item && item.revenue === null) {
      const interest = num(cells[header.indexOf("利息淨收益")]);
      const other = num(cells[header.findIndex((text) => /^利息以外淨/.test(text))]);
      if (interest !== null && other !== null) item.revenue = interest + other;
    }
    return item;
  };

  function readTables(html, names) {
    const found = {};
    tables(html).forEach(([header, ...rows]) => {
      if (!header || header[0] !== "公司代號") return;
      rows.forEach((row) => { if (/^\d{4}$/.test(row[0])) found[row[0]] = pickFrom(header, row, names); });
    });
    return found;
  }

  const pack = (items, keys) => Object.fromEntries(Object.entries(items).map(([code, item]) => [code, keys.map((key) => item[key] ?? null)]).filter(([, row]) => row.some((value) => value !== null)));
  const parseIncome = (html) => pack(readTables(html, INCOME_NAMES), INCOME);
  const parseBalance = (html) => pack(readTables(html, BALANCE_NAMES), BALANCE);
  const parseCash = (html) => pack(readTables(html, CASH_NAMES), CASH);

  /*
   * 證交所金控損益表（t187ap06_L_fh）的欄名和數字錯開一格：多了「其他收益及費損淨額」、少了所得稅。
   * 兩條算式都成立才搬回正確欄位：利息淨收益＋第二欄＝第三欄、「營業費用」－「稅前」＝本期淨利；官方改正後就不會再動。
   */
  function realign(row) {
    const [interest, other, total, expense, preTax, net] = ["利息淨收益", "其他收益及費損淨額", "利息以外淨收益", "營業費用", "繼續營業單位稅前損益", "繼續營業單位本期淨利（淨損）"].map((key) => num(row[key]));
    if ([interest, other, total, expense, preTax, net].some((value) => value === null) || Math.abs(interest + other - total) > 2 || Math.abs(expense - preTax - net) > 2) return row;
    return { ...row, 利息以外淨收益: other, 淨收益: total, 營業費用: null, 繼續營業單位稅前損益: expense, "所得稅費用（利益）": preTax };
  }

  // 開放資料的最新一期（欄名與彙總表相同），kind 是 income、balance 或 revenue
  function parseOpenData(rows, kind) {
    const store = empty();
    (Array.isArray(rows) ? rows : []).map(realign).forEach((row) => {
      const code = String(row["公司代號"] || row.SecuritiesCompanyCode || "").trim();
      if (!/^\d{4}$/.test(code)) return;
      let period = "";
      let values = null;
      if (kind === "revenue") {
        const at = String(row["資料年月"] || "");
        period = /^\d{5}$/.test(at) ? `${Number(at.slice(0, 3)) + 1911}-${at.slice(3)}` : "";
        values = ["營業收入-當月營收", "營業收入-去年當月營收", "累計營業收入-當月累計營收", "累計營業收入-去年累計營收"].map((name) => num(row[name]));
      } else {
        const [year, quarter] = [Number(row["年度"] || row.Year), Number(row["季別"] || row.Season)];
        period = year && quarter ? `${year + 1911}Q${quarter}` : "";
        const header = Object.keys(row).map((name) => name.trim());
        const item = pickFrom(header, Object.values(row), kind === "income" ? INCOME_NAMES : BALANCE_NAMES);
        values = (kind === "income" ? INCOME : BALANCE).map((key) => item[key]);
      }
      if (period && values.some((value) => value !== null)) (store[kind][period] ||= {})[code] = values;
    });
    return store;
  }

  // 月營收彙總表：代號、名稱、當月、上月、去年當月、月增、年增、累計、去年累計、累計年增、備註
  function parseRevenue(html) {
    const found = {};
    Array.from(String(html).matchAll(/<tr[^>]*>\s*<td[^>]*>\s*(\d{4})\s*<\/td>([\s\S]*?)<\/tr>/gi)).forEach(([, code, rest]) => {
      const cells = Array.from(rest.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi), (cell) => cell[1].replace(/<[^>]+>|&nbsp;/g, "").trim());
      if (cells.length >= 9 && num(cells[1]) !== null) found[code] = [num(cells[1]), num(cells[3]), num(cells[6]), num(cells[7])];
    });
    return found;
  }

  /* ---------- Download list 下載清單 ---------- */

  const HOST = "https://mopsov.twse.com.tw";
  const IDS = { income: "t163sb04", balance: "t163sb05", cash: "t163sb20" };
  const PARSERS = { income: (text) => parseIncome(text), balance: (text) => parseBalance(text), cash: (text) => parseCash(text), revenue: (text) => parseRevenue(text) };

  // 只列已過申報期限的季與月；重要的排前面：近九季損益和近五季現金流量夠算分類，更早的年報（第四季）用來看每年有沒有成長，再來是月營收，最後補滿五年。today 是台北日期
  function downloads(today, { quarters = 20, months = 25 } = {}) {
    const [year, month, day] = today.split("-").map(Number);
    const stamp = month * 100 + day;
    let at = stamp >= 1115 ? [year, 3] : stamp >= 815 ? [year, 2] : stamp >= 516 ? [year, 1] : stamp >= 401 ? [year - 1, 4] : [year - 1, 3];
    const seasons = Array.from({ length: quarters }, () => { const now = at; at = at[1] === 1 ? [at[0] - 1, 4] : [at[0], at[1] - 1]; return now; });
    const back = day > 10 ? 1 : 2;
    const times = Array.from({ length: months }, (_, index) => { const time = new Date(Date.UTC(year, month - 1 - back - index, 1)); return [time.getUTCFullYear(), time.getUTCMonth() + 1]; });
    const markets = ["sii", "otc"];
    const statement = (kind, list) => list.flatMap(([y, q]) => markets.map((market) => ({
      kind, market, period: `${y}Q${q}`, encoding: "utf-8", url: `${HOST}/mops/web/ajax_${IDS[kind]}`,
      body: `encodeURIComponent=1&step=1&firstin=1&off=1&isQuery=Y&TYPEK=${market}&year=${y - 1911}&season=0${q}`
    })));
    // 月營收分兩張表：_0 是國內公司，_1 是 -KY 等外國公司；後者只有一百多家，另訂最少筆數
    const revenue = (list) => list.flatMap(([y, m]) => [0, 1].flatMap((foreign) => markets.map((market) => ({ kind: "revenue", market, foreign: Boolean(foreign), least: foreign ? 10 : 300, period: `${y}-${String(m).padStart(2, "0")}`, encoding: "big5", url: `${HOST}/nas/t21/${market}/t21sc03_${y - 1911}_${m}_${foreign}.html` }))));
    // 月營收表附去年同月，所以 12 個月的表就有兩年
    const older = seasons.slice(9);
    return [
      ...statement("income", seasons.slice(0, 9)), ...statement("income", older.filter(([, q]) => q === 4)),
      ...statement("cash", seasons.slice(0, 5)),
      ...revenue(times.slice(0, 12)),
      ...statement("cash", seasons.slice(5, 8)), ...statement("balance", seasons.slice(0, 9)), ...revenue(times.slice(12)), ...statement("income", older.filter(([, q]) => q !== 4))
    ].map((job) => ({ ...job, least: job.least || 300, id: `${job.kind}_${job.period}_${job.market}${job.foreign ? "_ky" : ""}` }));
  }

  /* ---------- Store 合併與讀取 ---------- */

  // 後面的蓋前面的；同一期以公司為單位合併，官方更正時會更新。官方彙總表一律優先於 FinMind 加總的數字
  function merge(...stores) {
    const result = empty();
    stores.filter((store) => store?.schema === SCHEMA).forEach((store) => {
      if (store.asOf > result.asOf) result.asOf = store.asOf;
      ["income", "balance", "cash", "revenue"].forEach((kind) => Object.entries(store[kind] || {}).forEach(([period, rows]) => {
        if (kind !== "income") { result[kind][period] = { ...result[kind][period], ...rows }; return; }
        const own = result.income[period] || {};
        const soft = new Set(result.derived[period] || []);
        const incoming = new Set(store.derived?.[period] || []);
        const next = { ...own };
        Object.entries(rows).forEach(([code, row]) => {
          if (incoming.has(code) && own[code] && !soft.has(code)) return;
          next[code] = row;
          if (incoming.has(code)) soft.add(code); else soft.delete(code);
        });
        result.income[period] = next;
        if (soft.size) result.derived[period] = Array.from(soft).sort(); else delete result.derived[period];
      }));
    });
    return result;
  }

  // FinMind 的單季損益（元）轉成和彙總表一樣的年初累計（千元）。從第一季起連續才加，缺一季後面就不算
  function fromQuarterly(rows, code) {
    const TYPES = [["Revenue"], ["GrossProfit"], ["OperatingIncome"], ["PreTaxIncome"], ["TAX"], ["EquityAttributableToOwnersOfParent", "IncomeAfterTaxes"], ["EPS"]];
    const by = new Map((rows || []).map((row) => [`${row.date}|${row.type}`, Number(row.value)]));
    const store = empty();
    const years = Array.from(new Set((rows || []).map((row) => row.date.slice(0, 4))));
    years.forEach((year) => {
      // 整年用同一個欄位名稱，不把不同定義的淨利混著加
      const names = TYPES.map((list) => list.find((name) => by.has(`${year}-03-31|${name}`)));
      let total = names.map((name) => (name ? 0 : null));
      for (let quarter = 1; quarter <= 4; quarter += 1) {
        total = total.map((sum, at) => { const value = by.get(`${year}-${END[quarter]}|${names[at]}`); return sum === null || !Number.isFinite(value) ? null : sum + value; });
        if (total[5] === null) break;
        const period = `${year}Q${quarter}`;
        store.income[period] = { [code]: total.map((value, at) => (value === null ? null : at === 6 ? Number(value.toFixed(2)) : Math.round(value / 1000))) };
        store.derived[period] = [code];
      }
    });
    return store;
  }

  const END = { 1: "03-31", 2: "06-30", 3: "09-30", 4: "12-31" };
  const endOf = (period) => `${period.slice(0, 4)}-${END[period.slice(5)]}`;
  const before = (period) => (period.endsWith("Q1") ? "" : `${period.slice(0, 5)}${Number(period.slice(5)) - 1}`);
  const periods = (store, kind) => Object.keys(store?.[kind] || {}).sort();

  // 單季 EPS 平常直接相減。配股或分割後，前後兩期累計 EPS 的股數不同，相減會失真；
  // 和「單季淨利 ÷ 本期累計加權股數」差超過 5% 時改用後者。累計 EPS 太小時四捨五入誤差大，不換算
  function quarterEps(now, base) {
    if (!base) return now[6];
    const direct = now[6] - base[6];
    const shares = Math.abs(now[6]) >= 0.1 ? now[5] / now[6] : 0;
    if (!(shares > 0) || now[5] === null || base[5] === null) return direct;
    const scaled = (now[5] - base[5]) / shares;
    return Math.abs(scaled - direct) > Math.max(0.05 * Math.abs(scaled), 0.03) ? scaled : direct;
  }

  // 轉成既有分析程式使用的列（date, type, value；元），累計數還原成單季。缺前一季就不推算
  function financialRows(store, code) {
    const TYPES = ["Revenue", "GrossProfit", "OperatingIncome", "PreTaxIncome", "TAX", "EquityAttributableToOwnersOfParent", "EPS"];
    return periods(store, "income").flatMap((period) => {
      const now = store.income[period][code];
      const previous = before(period);
      const base = previous ? store.income[previous]?.[code] : null;
      if (!now || (previous && !base)) return [];
      return TYPES.map((type, index) => {
        if (now[index] === null || (base && base[index] === null)) return null;
        const value = type === "EPS" ? quarterEps(now, base) : now[index] - (base ? base[index] : 0);
        return { date: endOf(period), type, value: type === "EPS" ? Number(value.toFixed(2)) : value * 1000 };
      }).filter(Boolean);
    });
  }

  const cashRows = (store, code) => periods(store, "cash").flatMap((period) => {
    const ocf = store.cash[period][code]?.[0];
    return Number.isFinite(ocf) ? [{ date: endOf(period), type: "CashFlowsFromOperatingActivities", value: ocf * 1000 }] : [];
  });

  function balanceRows(store, code) {
    const TYPES = ["TotalAssets", "Liabilities", "EquityAttributableToOwnersOfParent", "Equity", "CurrentAssets", "CurrentLiabilities"];
    return periods(store, "balance").flatMap((period) => (store.balance[period][code] || []).map((value, index) => (value === null ? null : { date: endOf(period), type: TYPES[index], value: value * 1000 })).filter(Boolean));
  }

  function revenueRows(store, code) {
    const months = new Map();
    const put = (year, month, value, own) => {
      const key = `${year}-${String(month).padStart(2, "0")}`;
      // 公司當年自己申報的數字優先；去年同月欄只用來補沒有的月份
      if (Number.isFinite(value) && (own || !months.has(key))) months.set(key, { date: `${key}-01`, revenue: value * 1000, revenue_month: month, revenue_year: year });
    };
    periods(store, "revenue").forEach((period) => {
      const row = store.revenue[period][code];
      if (!row) return;
      const [year, month] = period.split("-").map(Number);
      put(year, month, row[0], true);
      put(year - 1, month, row[1], false);
    });
    return Array.from(months.values()).sort((a, b) => a.date.localeCompare(b.date));
  }

  // 由新到舊連續幾季都有，才算可以直接取代逐檔查詢
  function coverage(store, code) {
    const rows = financialRows(store, code);
    const dates = Array.from(new Set(rows.filter((row) => row.type === "EquityAttributableToOwnersOfParent").map((row) => row.date))).sort();
    let run = 0;
    for (let index = dates.length - 1; index >= 0; index -= 1) {
      const at = (date) => Number(date.slice(0, 4)) * 4 + Number(date.slice(5, 7)) / 3;
      if (index < dates.length - 1 && at(dates[index + 1]) - at(dates[index]) !== 1) break;
      run += 1;
    }
    return { quarters: run, last: dates[dates.length - 1] || "", months: revenueRows(store, code).length };
  }

  globalScope.TwStockMarketFundamentals = { SCHEMA, PARSERS, downloads, INCOME, BALANCE, CASH, REVENUE, empty, tables, isBlocked, parseIncome, parseBalance, parseCash, parseRevenue, parseOpenData, merge, fromQuarterly, financialRows, cashRows, balanceRows, revenueRows, coverage, endOf };
})(typeof globalThis !== "undefined" ? globalThis : self);
