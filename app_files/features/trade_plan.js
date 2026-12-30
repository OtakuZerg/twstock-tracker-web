"use strict";

/*
 * Trade plan (v24)
 * 使用者自己的交易計畫：進場價、失效價、目標價 → 風險、股數、損益；以及「今天先看哪幾檔」。
 * 純函式，不抓資料。只整理使用者設的價格與公開數字，不產生買賣訊號。
 */
(function attachTradePlan(globalScope) {
  const FEE = 0.001425; // 券商手續費公定上限，買賣各一次；實際折扣依券商
  const TAX = { stock: 0.003, etf: 0.001 }; // 賣出證券交易稅；當沖減半與債券 ETF 免稅不在這裡處理
  const NEAR = 3; // 離使用者設定的價格 3% 以內就先提醒
  const BIG_MOVE = 5;
  const CALL_NEAR = 10;
  const ok = Number.isFinite;
  const FIELDS = ["entry", "stop", "target", "shares", "maxLoss"];

  function number(value) {
    const text = String(value ?? "").replace(/[,\s]/g, "");
    const parsed = text ? Number(text) : NaN;
    return ok(parsed) && parsed > 0 ? parsed : null;
  }

  function normalize(raw = {}) {
    const plan = Object.fromEntries(FIELDS.map((key) => [key, number(raw[key])]));
    plan.reason = String(raw.reason || "").trim().slice(0, 500);
    return plan;
  }

  const isEmpty = (plan) => !plan || (!plan.reason && FIELDS.every((key) => !plan[key]));

  // 每股從 from 買、to 賣的淨損益，含手續費與交易稅
  const netPerShare = (from, to, tax) => to * (1 - FEE - tax) - from * (1 + FEE);
  const distance = (price, level) => (price > 0 && level > 0 ? (level / price - 1) * 100 : null);

  function evaluate(plan, price, { etf = false } = {}) {
    const tax = etf ? TAX.etf : TAX.stock;
    const { entry, stop, target, shares, maxLoss } = plan;
    const owned = shares > 0;
    const problems = [];
    // 已持有時，失效價可以高於成本（保住獲利）；還沒買就一定要低於進場價
    if (entry && stop && stop >= entry && !owned) problems.push("失效價要低於買進價");
    if (entry && target && target <= entry && !owned) problems.push("目標價要高於買進價");
    if (stop && target && stop >= target) problems.push("失效價要低於目標價");
    const loss = entry && stop ? netPerShare(entry, stop, tax) : null;
    const gain = entry && target ? netPerShare(entry, target, tax) : null;
    const valid = !problems.length;
    return {
      owned, problems, loss, gain,
      ratio: valid && loss < 0 && gain > 0 ? gain / -loss : null,
      size: valid && loss < 0 && maxLoss ? Math.floor(maxLoss / -loss) : null,
      pnl: owned && entry && price ? netPerShare(entry, price, tax) * shares : null,
      pnlPct: owned && entry && price ? netPerShare(entry, price, tax) / (entry * (1 + FEE)) * 100 : null,
      atStop: owned && loss !== null ? loss * shares : null,
      toStop: distance(price, stop), toTarget: distance(price, target), toEntry: distance(price, entry)
    };
  }

  /* ---------- Moving averages 均線 ---------- */

  // 只留一年收盤價；盤中價一來就能重算今天的均線
  function levelsFrom(rows) {
    const list = rows.filter((row) => ok(row.close));
    return list.length < 61 ? null : { date: list[list.length - 1].date, closes: list.slice(-241).map((row) => row.close) };
  }

  const LINE_NAMES = { 10: "10 日線", 20: "月線", 60: "季線", 240: "年線" };
  const mean = (list, days) => (list.length >= days ? list.slice(-days).reduce((sum, value) => sum + value, 0) / days : null);

  // 日線要剛好接得上報價那天（同一天，或前一個交易日），否則不判斷，避免拿舊資料說「今天跌破」
  function crossings(levels, price, date, previousDate = "", spans = [20, 60, 240]) {
    if (!levels || !(price > 0)) return [];
    const before = levels.date === date ? levels.closes.slice(0, -1) : levels.date === previousDate && previousDate < date ? levels.closes : null;
    if (!before) return [];
    const previous = before[before.length - 1];
    return spans.map((days) => {
      const last = mean(before, days);
      const now = mean([...before, price], days);
      if (last === null) return null;
      if (previous >= last && price < now) return { days, name: LINE_NAMES[days], dir: -1, price: now };
      if (previous < last && price > now) return { days, name: LINE_NAMES[days], dir: 1, price: now };
      return null;
    }).filter(Boolean);
  }

  /* ---------- What to look at first 今天先看 ---------- */

  function reasonsFor(row, { plan, levels, call, date, previousDate, events = [], today = "" } = {}) {
    const price = row.close;
    const list = [];
    const add = (weight, kind, text) => list.push({ weight, kind, text });
    const show = (value) => globalScope.TwStockInsight.priceText(value);
    const away = (value) => `${Math.abs(value).toFixed(1)}%`;
    if (plan && !isEmpty(plan)) {
      const { owned, toStop, toTarget, toEntry, problems } = evaluate(plan, price);
      if (!problems.length) {
        if (owned && plan.stop && toStop >= 0) add(100, "plan", `已到你設的失效價 ${show(plan.stop)}`);
        else if (owned && plan.stop && -toStop <= NEAR) add(80, "plan", `離失效價 ${show(plan.stop)} 剩 ${away(toStop)}`);
        if (!owned && plan.stop && toStop >= 0) add(85, "plan", `還沒買就跌破失效價 ${show(plan.stop)}，計畫要重想`);
        else if (!owned && plan.entry && toEntry >= 0) add(90, "plan", `已到你想買的價格 ${show(plan.entry)}`);
        else if (!owned && plan.entry && -toEntry <= NEAR) add(70, "plan", `離想買的價格 ${show(plan.entry)} 剩 ${away(toEntry)}`);
        if (plan.target && toTarget <= 0) add(owned ? 95 : 60, "plan", `已到你設的目標價 ${show(plan.target)}`);
        else if (owned && plan.target && toTarget <= NEAR) add(65, "plan", `離目標價 ${show(plan.target)} 剩 ${away(toTarget)}`);
      }
    }
    if (call > 0 && price > 0) {
      const buffer = (1 - call / price) * 100;
      if (buffer <= 0) add(62, "risk", `低於推估融資追繳價 ${show(call)}`);
      else if (buffer <= CALL_NEAR) add(58, "risk", `再跌 ${away(buffer)} 會到推估融資追繳價 ${show(call)}`);
    }
    const found = crossings(levels, price, date, previousDate);
    [-1, 1].forEach((dir) => {
      const lines = found.filter((item) => item.dir === dir);
      if (lines.length) add((dir < 0 ? 50 : 40) + lines.length, "trend", `今天${dir < 0 ? "跌破" : "站回"}${lines.map((item) => `${item.name} ${show(item.price)}`).join("、")}`);
    });
    // 槓桿型 ETF（代號結尾 L）跌得快，另外看 10 日線
    if (/^00\d+L$/.test(row.code || "") && crossings(levels, price, date, previousDate, [10]).some((item) => item.dir < 0)) add(64, "risk", "槓桿 ETF 今天跌破 10 日線，先檢查部位");
    // 公告：處置、自結、今天或下一個交易日的除權息，以及最近一天的重大訊息
    const punish = events.find((item) => item.kind === "punish");
    if (punish) add(57, "event", `${punish.from > today ? "即將" : ""}${punish.title}，撮合變慢`);
    const soon = events.find((item) => item.kind === "exright" && item.date >= today && (Date.parse(item.date) - Date.parse(today)) / 86400000 <= 4);
    if (soon) add(48, "event", soon.title);
    const news = events.filter((item) => item.kind === "news" && (Date.parse(date || today) - Date.parse(item.date)) / 86400000 <= 1);
    if (news.length) add(news.some((item) => item.selfReported) ? 56 : 42, "event", `重大訊息：${news[0].title.slice(0, 40)}${news.length > 1 ? `（共 ${news.length} 則）` : ""}`);
    if (events.some((item) => item.kind === "notice" && item.date >= (date || today))) add(47, "event", "被列為注意股票");
    if (Math.abs(row.pct) >= BIG_MOVE) add(45, "move", `今天${row.pct > 0 ? "漲" : "跌"} ${ok(row.change) ? `${Number(Math.abs(row.change).toFixed(2))} 元（${away(row.pct)}）` : away(row.pct)}`);
    if (row.inst5 < 0 && row.margin5 > 0 && row.pct5 < 0 && -row.inst5 >= (row.value || 0) * 0.2) add(35, "flow", `近 5 日法人賣（${[["foreign5", "外資"], ["trust5", "投信"], ["dealer5", "自營商"]].filter(([key]) => row[key] < 0).sort((a, b) => row[a[0]] - row[b[0]]).map(([key, name]) => `${name} ${Math.abs(row[key] / 1e8).toFixed(1)} 億`).join("、") || "三大法人"}）、融資增加、股價跌`);
    return list.sort((a, b) => b.weight - a.weight);
  }

  function attention(rows, context = {}) {
    return rows.map((row) => ({ row, reasons: reasonsFor(row, { plan: context.plans?.[row.code], levels: context.levels?.[row.code], call: context.calls?.[row.code], events: context.events?.[row.code], today: context.today,
      // 有盤中價的股票用盤中日期，其餘用收盤資料日期
      ...(row.live ? { date: row.liveDate, previousDate: context.date } : { date: context.date }) }) }))
      .filter((item) => item.reasons.length)
      .sort((a, b) => b.reasons[0].weight - a.reasons[0].weight || a.row.code.localeCompare(b.row.code));
  }

  /* ---------- Intraday quotes 盤中價 ---------- */

  // 只採用比收盤資料更新的成交價；試撮、昨收、委買委賣價都不當成交價
  function mergeQuotes(known, incoming, dataDate) {
    const next = new Map(Array.from(known).filter(([, quote]) => quote.sourceDate > dataDate));
    incoming.forEach((quote, code) => {
      if (!quote || quote.trial || !(quote.price > 0) || !(quote.sourceDate > dataDate)) return;
      if (quote.priceBasis && quote.priceBasis !== "trade") return;
      const before = next.get(code);
      if (before && `${before.sourceDate} ${before.sourceTime}` > `${quote.sourceDate} ${quote.sourceTime}`) return;
      next.set(code, quote);
    });
    return next;
  }

  const withQuotes = (rows, quotes) => (quotes.size ? rows.map((row) => { const quote = quotes.get(row.code); return quote ? { ...row, close: quote.price, change: quote.change ?? null, pct: quote.pct, live: quote.sourceTime, liveDate: quote.sourceDate } : row; }) : rows);

  globalScope.TwStockTradePlan = { normalize, isEmpty, evaluate, levelsFrom, crossings, reasonsFor, attention, mergeQuotes, withQuotes, FEE, TAX, NEAR };
})(typeof globalThis !== "undefined" ? globalThis : self);
