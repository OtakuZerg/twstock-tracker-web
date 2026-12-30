"use strict";

/*
 * Market flow (v23 preview)
 * 全市場籌碼：把證交所與櫃買中心每天公布的整張表，整理成「產業資金流向」。純函式，不抓資料、不碰畫面。
 */
(function attachMarketFlow(globalScope) {
  const num = (value) => {
    const parsed = Number(String(value ?? "").replace(/[,\s+]/g, ""));
    return String(value ?? "").trim() && Number.isFinite(parsed) ? parsed : null;
  };
  const isStock = (code) => /^[1-9]\d{3}$/.test(code); // 只算普通股，ETF 與權證不混進產業
  const tables = (json) => json?.tables || [json || {}];
  const pick = (json, title) => tables(json).find((table) => title.test(table.title || "") && table.data?.length);

  /* ---------- Parsers 解析（法人單位：股；融資單位：張） ---------- */

  function parseTwseInstitutional(json) {
    return Object.fromEntries((json?.data || []).map((row) => [row[0].trim(), { foreign: num(row[4]) + num(row[7]), trust: num(row[10]), dealer: num(row[11]) }]));
  }

  function parseTpexInstitutional(json) {
    return Object.fromEntries((pick(json, /三大法人/)?.data || []).map((row) => [row[0].trim(), { foreign: num(row[10]), trust: num(row[13]), dealer: num(row[22]) }]));
  }

  function parseTwseQuotes(json) {
    return Object.fromEntries((pick(json, /每日收盤行情/)?.data || []).map((row) => {
      const sign = /green|-/.test(row[9]) ? -1 : 1;
      // 「X」是不比價：除權息當天，或前一天沒有成交。欄位雖然寫 0.00，不能當成平盤
      const change = /X/.test(row[9]) || num(row[10]) === null ? null : sign * num(row[10]);
      return [row[0].trim(), { name: row[1].trim(), market: "上市", volume: num(row[2]), open: num(row[5]), high: num(row[6]), low: num(row[7]), value: num(row[4]), close: num(row[8]), change }];
    }));
  }

  function parseTpexQuotes(json) {
    return Object.fromEntries((pick(json, /上櫃股票行情/)?.data || []).filter((row) => row[0].trim().length <= 6)
      .map((row) => [row[0].trim(), { name: row[1].trim(), market: "上櫃", volume: num(row[8]), open: num(row[4]), high: num(row[5]), low: num(row[6]), value: num(row[9]), close: num(row[2]), change: num(row[3]) }]));
  }

  const parseTwseMargin = (json) => Object.fromEntries((pick(json, /融資融券彙總/)?.data || []).map((row) => [row[0].trim(), num(row[6])]));
  const parseTpexMargin = (json) => Object.fromEntries((pick(json, /融資融券餘額/)?.data || []).map((row) => [row[0].trim(), num(row[6])]));

  function parseMarketTotals(institutional, margin) {
    const by = (pattern) => (institutional?.data || []).filter((row) => pattern.test(row[0])).reduce((sum, row) => sum + num(row[3]), 0);
    const credit = pick(margin, /信用交易統計/)?.data || [];
    const financing = credit.find((row) => /融資金額/.test(row[0]));
    const shorts = credit.find((row) => /^融券/.test(row[0]));
    return {
      foreign: by(/^外資/), trust: by(/^投信/), dealer: by(/^自營商/),
      margin: financing ? { balance: num(financing[5]) * 1000, change: (num(financing[5]) - num(financing[4])) * 1000, ...(shorts ? { shorts: num(shorts[5]), shortsChange: num(shorts[5]) - num(shorts[4]) } : {}) } : null
    };
  }

  // Options 臺指選擇權：各身分買權、賣權的未平倉淨口數
  function parseOptionRows(rows) {
    const days = {};
    (rows || []).forEach((row) => {
      const role = roleOf(row.institutional_investors || "");
      const side = /買/.test(row.call_put) ? "call" : /賣/.test(row.call_put) ? "put" : "";
      if (!role || !side) return;
      const day = days[row.date] ||= {};
      day[role] = { ...day[role], [side]: row.long_open_interest_balance_volume - row.short_open_interest_balance_volume };
    });
    return Object.fromEntries(Object.entries(days).filter(([, day]) => ["foreign", "trust", "dealer"].every((role) => Number.isFinite(day[role]?.call) && Number.isFinite(day[role]?.put))));
  }

  // Night session 夜盤：同一天取成交量最大的合約（近月）。日期是歸屬的交易日，實際是前一晚 15:00 到當天 05:00
  function parseNightRows(rows) {
    const night = (rows || []).filter((row) => row.trading_session === "after_market" && row.volume > 0 && row.close > 0 && !String(row.contract_date).includes("/"));
    const date = night.map((row) => row.date).sort().pop();
    const row = night.filter((item) => item.date === date).sort((a, b) => b.volume - a.volume)[0];
    return row ? { date, contract: String(row.contract_date), last: row.close, change: row.spread, pct: row.spread_per, high: row.max, low: row.min, volume: row.volume } : null;
  }

  // US stocks 對台股影響大的美股；備註只寫和台股的關係，不是推薦
  const US = [
    ["^SOX", "費城半導體指數", ""], ["^IXIC", "那斯達克指數", ""], ["^GSPC", "標普 500 指數", ""],
    ["TSM", "台積電 ADR", "1 張 ADR 等於 5 股台積電"], ["NVDA", "輝達", "AI 晶片與伺服器供應鏈"], ["AVGO", "博通", "網通與客製化 AI 晶片"], ["AMD", "超微", "處理器與 AI 晶片"], ["MU", "美光", "記憶體"], ["ASML", "艾司摩爾", "晶圓廠設備"], ["QCOM", "高通", "手機晶片"], ["INTC", "英特爾", "處理器與晶圓代工"], ["UMC", "聯電 ADR", "1 張 ADR 等於 5 股聯電"],
    ["AAPL", "蘋果", "手機與組裝供應鏈"], ["MSFT", "微軟", "雲端資本支出"], ["GOOGL", "Alphabet", "雲端資本支出"], ["AMZN", "亞馬遜", "雲端資本支出"], ["META", "Meta", "AI 資本支出"], ["ORCL", "甲骨文", "雲端資本支出"], ["TSLA", "特斯拉", "電動車供應鏈"]
  ];

  // 時間換成紐約日期。漲跌用最近兩個交易日的收盤自己算：Yahoo 附的「前收盤」2026-12-23 實測標普 500 會差一天
  function parseUsSpark(text) {
    const zone = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" });
    const found = {};
    Object.values(JSON.parse(text) || {}).forEach((item) => {
      const closes = new Map();
      (item?.timestamp || []).forEach((stamp, at) => { if (item.close?.[at] > 0) closes.set(zone.format(new Date(stamp * 1000)), item.close[at]); });
      const [before, last] = Array.from(closes).slice(-2);
      if (last) found[item.symbol] = { price: last[1], change: last[1] - before[1], pct: (last[1] / before[1] - 1) * 100, date: last[0] };
    });
    return found;
  }

  function parseUsRows(rows) {
    const list = (rows || []).filter((row) => row.Close > 0).sort((a, b) => a.date.localeCompare(b.date));
    const [before, last] = list.slice(-2);
    return last ? { price: last.Close, change: last.Close - before.Close, pct: (last.Close / before.Close - 1) * 100, date: last.date } : null;
  }

  // ADR 換算成台股一股的價格，和台股收盤比
  const adrGap = (adr, rate, close) => (adr > 0 && rate > 0 && close > 0 ? { value: adr * rate / 5, pct: (adr * rate / 5 / close - 1) * 100 } : null);

  // Market-wide OTC totals 上櫃三大法人買賣金額（元）：只取三個小計，不把細項重複加進去
  function parseOtcTotals(json) {
    const list = (pick(json, /三大法人買賣金額彙總/)?.data || []).map((row) => [String(row[0]).trim(), num(row[3])]);
    const of = (name) => list.find(([label]) => label === name)?.[1] ?? null;
    const found = { foreign: of("外資及陸資合計"), trust: of("投信"), dealer: of("自營商合計") };
    return Object.values(found).every(Number.isFinite) ? found : {};
  }

  const roleOf = (name) => (/外資/.test(name) ? "foreign" : /投信/.test(name) ? "trust" : /自營/.test(name) ? "dealer" : "");
  const onlyFull = (days) => Object.fromEntries(Object.entries(days).filter(([, row]) => ["foreign", "trust", "dealer"].every((role) => Number.isFinite(row[role]))));

  // Index futures 台指期（大台）三大法人未平倉淨口數，依日期整理；欄位照表頭找，期交所改版就當作沒有資料
  function parseFuturesCsv(text) {
    const lines = String(text || "").split(/\r?\n/).filter((line) => line.trim()).map((line) => (line.match(/("[^"]*"|[^,]*)(,|$)/g) || []).map((cell) => cell.replace(/,$/, "").replace(/^"|"$/g, "").trim()));
    const head = lines.findIndex((cells) => cells.some((cell) => /身[份分]別/.test(cell)));
    if (head < 0) return {};
    const at = (pattern) => lines[head].findIndex((cell) => pattern.test(cell.replace(/\s/g, "")));
    const [day, who, long, short] = [at(/日期/), at(/身[份分]別/), at(/^多方未平倉口數/), at(/^空方未平倉口數/)];
    if ([day, who, long, short].some((index) => index < 0)) return {};
    const days = {};
    lines.slice(head + 1).forEach((cells) => {
      const date = String(cells[day] || "").replace(/\//g, "-");
      const role = roleOf(cells[who] || "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !role || num(cells[long]) === null || num(cells[short]) === null) return;
      days[date] = { ...days[date], [role]: num(cells[long]) - num(cells[short]) };
    });
    return onlyFull(days);
  }

  function parseFuturesRows(rows) {
    const days = {};
    (rows || []).forEach((row) => {
      const role = roleOf(row.institutional_investors || "");
      if (role) days[row.date] = { ...days[row.date], [role]: row.long_open_interest_balance_volume - row.short_open_interest_balance_volume };
    });
    return onlyFull(days);
  }

  // Official sector indices 證交所類股指數：依市值加權，比自己平均個股更能代表產業走勢（只含上市）
  function parseSectorIndices(json) {
    return Object.fromEntries((pick(json, /價格指數\(臺灣證券交易所\)/)?.data || []).filter((row) => /類指數$/.test(row[0]))
      .map((row) => { const sign = /green/.test(row[2]) ? -1 : 1; return [row[0].replace(/類指數$/, ""), { close: num(row[1]), change: num(row[3]) === null ? null : sign * Math.abs(num(row[3])), pct: sign * Math.abs(num(row[4]) || 0) }]; }));
  }

  const sectorKey = (industry) => industry.replace(/(工業|業)$/, "");
  const SKIPPED = new Set(["未分類", "存託憑證"]);

  /* ---------- Per stock 個股 ---------- */

  // days 由舊到新：{ date, quotes, institutional, margins }。金額＝每天買賣超股數 × 當天收盤價；缺收盤價時用最近一天的
  // funds：清單裡的 ETF 也要有價格與法人數字，標成 ETF，不併入產業
  function buildStocks(days, industries, { funds = false } = {}) {
    const last = days[days.length - 1];
    const window = days.slice(-5);
    const base = days.length > 5 ? days[days.length - 6] : null;
    const stocks = [];
    Object.entries(last.quotes).forEach(([code, quote]) => {
      const fund = funds && /^00\d{2,4}[A-Z]?$/.test(code);
      if ((!isStock(code) && !fund) || !Number.isFinite(quote.close)) return;
      const previous = quote.close - (quote.change || 0);
      const flows = window.map((day) => {
        const item = day.institutional[code];
        const close = day.quotes[code]?.close ?? quote.close;
        const scale = (value) => (value || 0) * close;
        // 公布表只列有進出的股票，沒列到代表當天沒有買賣；整張表缺漏才算沒有資料
        if (!Object.keys(day.institutional).length || day.gaps?.includes(quote.market)) return null;
        return { foreign: scale(item?.foreign), trust: scale(item?.trust), dealer: scale(item?.dealer) };
      });
      const total = (row) => (row ? row.foreign + row.trust + row.dealer : null);
      const sum = (key) => flows.reduce((acc, row) => acc + (row ? (key ? row[key] : total(row)) : 0), 0);
      const marginDays = days.filter((day) => Number.isFinite(day.margins[code]));
      const marginLast = marginDays[marginDays.length - 1];
      const marginBase = marginDays.length > 5 ? marginDays[marginDays.length - 6] : marginDays[0];
      const lots = marginLast && marginBase !== marginLast ? marginLast.margins[code] - marginBase.margins[code] : null;
      stocks.push({
        code, name: quote.name, market: quote.market, industry: fund ? "ETF" : (industries[code] || "未分類").replace(/^金融業$/, "金融保險業"), close: quote.close, value: quote.value || 0,
        change: quote.change, pct: previous > 0 && quote.change !== null ? quote.change / previous * 100 : null,
        change5: base?.quotes[code]?.close > 0 ? quote.close - base.quotes[code].close : null, pct5: base?.quotes[code]?.close > 0 ? (quote.close / base.quotes[code].close - 1) * 100 : null,
        inst1: total(flows[flows.length - 1]), foreign1: flows[flows.length - 1]?.foreign ?? null, trust1: flows[flows.length - 1]?.trust ?? null, dealer1: flows[flows.length - 1]?.dealer ?? null, inst5: flows.some(Boolean) ? sum() : null, ...Object.fromEntries(["foreign", "trust", "dealer"].map((role) => [`${role}5`, flows.some(Boolean) ? sum(role) : null])),
        margin5: lots === null ? null : lots * 1000 * quote.close
      });
    });
    return stocks;
  }

  /* ---------- Groups 產業與族群 ---------- */

  function describe(group) {
    // 外資和投信分開說；金額不到近一日成交的 1% 就算沒有明顯方向
    const roles = [["foreign5", "外資"], ["trust5", "投信"]].filter(([key]) => Math.abs(group[key] || 0) >= group.value * 0.01).map(([key, name]) => `${name}${group[key] > 0 ? "買" : "賣"}`);
    if (group.foreign5 === null) roles.push("法人還在讀取");
    const price = Number.isFinite(group.pct5) ? `股價${group.pct5 > 0 ? "漲" : "跌"}` : "";
    return [...(roles.length ? roles : ["外資與投信進出不明顯"]), price].filter(Boolean).join("、");
  }

  const middle = (values) => {
    const list = values.filter(Number.isFinite).sort((x, y) => x - y);
    return list.length ? (list[Math.floor((list.length - 1) / 2)] + list[Math.ceil((list.length - 1) / 2)]) / 2 : null;
  };

  // 沒有官方指數的族群用成員漲跌幅的中位數，不讓一兩檔飆股代表整個產業
  function summarize(name, stocks, index = null) {
    // 全部都沒有資料就留空，不寫成 0
    const sum = (key) => (stocks.length && stocks.every((stock) => stock[key] === null) ? null : stocks.reduce((total, stock) => total + (stock[key] || 0), 0));
    const group = {
      name, count: stocks.length, value: sum("value"), basis: index ? "證交所類股指數" : "成員中位數",
      change: index?.change ?? null, change5: index?.change5 ?? null, // 中位數沒有對應的點數，只有指數才有
      pct: index ? index.pct : middle(stocks.map((stock) => stock.pct)), pct5: index ? index.pct5 : middle(stocks.map((stock) => stock.pct5)),
      up: stocks.filter((stock) => stock.pct > 0).length, down: stocks.filter((stock) => stock.pct < 0).length,
      inst1: sum("inst1"), foreign1: sum("foreign1"), trust1: sum("trust1"), dealer1: sum("dealer1"), inst5: sum("inst5"), foreign5: sum("foreign5"), trust5: sum("trust5"), dealer5: sum("dealer5"), margin5: sum("margin5")
    };
    return { ...group, state: describe(group) };
  }

  // sectorsBefore：前一個交易日的指數；舊存檔沒有漲跌點數時，用兩天的收盤指數相減
  function buildIndustries(stocks, sectorsNow = {}, sectorsBase = {}, sectorsBefore = {}) {
    const groups = new Map();
    stocks.filter((stock) => !SKIPPED.has(stock.industry)).forEach((stock) => {
      if (!groups.has(stock.industry)) groups.set(stock.industry, []);
      groups.get(stock.industry).push(stock);
    });
    return Array.from(groups, ([name, members]) => {
      const now = sectorsNow[sectorKey(name)];
      const base = sectorsBase[sectorKey(name)];
      const before = sectorsBefore[sectorKey(name)];
      return summarize(name, members, now && base ? { change: now.change ?? (before ? now.close - before.close : null), change5: now.close - base.close, pct: now.pct, pct5: (now.close / base.close - 1) * 100 } : null);
    }).sort((x, y) => y.value - x.value);
  }

  // Squarified treemap 版面：面積等於成交金額，盡量接近正方形
  function treemap(items, width, height) {
    const total = items.reduce((sum, item) => sum + item.value, 0);
    if (!total || !width || !height) return [];
    const queue = items.filter((item) => item.value > 0).map((item) => ({ item, area: item.value / total * width * height }));
    const boxes = [];
    let area = { x: 0, y: 0, w: width, h: height };
    while (queue.length) {
      const side = Math.min(area.w, area.h);
      const row = [];
      const worst = (list) => {
        const sum = list.reduce((acc, cell) => acc + cell.area, 0);
        return Math.max(...list.map((cell) => Math.max(side ** 2 * cell.area / sum ** 2, sum ** 2 / (side ** 2 * cell.area))));
      };
      while (queue.length && (!row.length || worst([...row, queue[0]]) <= worst(row))) row.push(queue.shift());
      const depth = row.reduce((sum, cell) => sum + cell.area, 0) / side;
      let offset = 0;
      row.forEach((cell) => {
        const length = cell.area / depth;
        boxes.push(area.w >= area.h ? { item: cell.item, x: area.x, y: area.y + offset, w: depth, h: length } : { item: cell.item, x: area.x + offset, y: area.y, w: length, h: depth });
        offset += length;
      });
      area = area.w >= area.h ? { x: area.x + depth, y: area.y, w: area.w - depth, h: area.h } : { x: area.x, y: area.y + depth, w: area.w, h: area.h - depth };
    }
    return boxes;
  }

  /* ---------- Strength today 今天族群強弱 ---------- */

  // Yahoo 批次報價：一次最多 20 檔；時間換成台北
  function parseSpark(text) {
    const found = new Map();
    Object.values(JSON.parse(text) || {}).forEach((item) => {
      const stamp = item?.timestamp?.[item.timestamp.length - 1];
      const price = item?.fulldayPrice ?? item?.close?.[item.close.length - 1];
      const before = item?.chartPreviousClose ?? item?.previousClose;
      if (!stamp || !(price > 0) || !(before > 0)) return;
      const time = new Date(stamp * 1000 + 8 * 3600000).toISOString();
      found.set(item.symbol, { price, previousClose: before, change: Number((price - before).toFixed(2)), pct: Number(((price / before - 1) * 100).toFixed(2)), sourceDate: time.slice(0, 10), sourceTime: time.slice(11, 19) });
    });
    return found;
  }

  // 成交金額最大的股票，加上每個題材最大的幾檔；約四百檔占全市場成交金額九成七
  function leadersOf(rows, themes = [], size = 380, each = 6) {
    const sorted = rows.filter((row) => row.industry !== "ETF" && row.value > 0).sort((a, b) => b.value - a.value);
    const picked = new Set(sorted.slice(0, size).map((row) => row.code));
    themes.forEach((theme) => { const members = new Set(theme.codes); sorted.filter((row) => members.has(row.code)).slice(0, each).forEach((row) => picked.add(row.code)); });
    return picked;
  }

  // 以成員漲跌幅中位數排序，少於三檔的族群不列，免得一檔股票代表整個族群
  function strength(rows, themes = []) {
    const usable = rows.filter((row) => Number.isFinite(row.pct) && row.industry !== "ETF");
    const make = (kind, name, members) => {
      const sorted = members.slice().sort((a, b) => b.pct - a.pct);
      return { kind, name, count: members.length, pct: middle(members.map((row) => row.pct)), up: members.filter((row) => row.pct > 0).length, best: sorted[0], worst: sorted[sorted.length - 1] };
    };
    const groups = new Map();
    usable.filter((row) => !SKIPPED.has(row.industry)).forEach((row) => groups.set(row.industry, [...(groups.get(row.industry) || []), row]));
    const order = (list) => list.filter((group) => group.count >= 3).sort((a, b) => b.pct - a.pct);
    return {
      all: usable.length ? middle(usable.map((row) => row.pct)) : null, count: usable.length, up: usable.filter((row) => row.pct > 0).length,
      industries: order(Array.from(groups, ([name, members]) => make("industry", name, members))),
      themes: order(themes.map((theme) => { const codes = new Set(theme.codes); return make("theme", theme.name, usable.filter((row) => codes.has(row.code))); }))
    };
  }

  globalScope.TwStockMarketFlow = {
    parseSpark, leadersOf, strength,
    parseTwseInstitutional, parseTpexInstitutional, parseTwseQuotes, parseTpexQuotes, parseTwseMargin, parseTpexMargin, parseMarketTotals, parseOtcTotals, parseFuturesCsv, parseFuturesRows, parseOptionRows, parseNightRows, parseUsSpark, parseUsRows, adrGap, US, parseSectorIndices,
    buildStocks, summarize, buildIndustries, treemap
  };
})(typeof globalThis !== "undefined" ? globalThis : self);
