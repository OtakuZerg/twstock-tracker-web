"use strict";

/*
 * Stock framework (v23)
 * 個股分析架構：5 個問題 → 5 大量化檢查 → 財務驗證 → 估值 → 技術與籌碼 → A–D 分類。
 * 純函式，只整理數字；沒有約定及格線的比率只列數字和方向，不自行訂門檻。
 */
(function attachStockFramework(globalScope) {
  const I = globalScope.TwStockInsight;
  const { num, pct, fmt, signed, median, trailing } = I;
  const YI = 1e8;
  const GROWTH_LINE = 25; // 使用者訂的成長股篩選門檻（%）
  const LOAN_RATIO = 0.6; // 上市與上櫃的最高融資比率都是六成；個股可能被調降
  const CALL_LINES = [120, 130]; // 2026-11-24 起整戶追繳標準為 120%，之前為 130%

  const ok = Number.isFinite;
  const share = (part, whole) => (ok(part) && ok(whole) && whole > 0 ? part / whole * 100 : null);
  const yiText = (value, digits = 1) => (ok(value) ? `${fmt(value / YI, digits)} 億` : "缺資料");
  const pctText = (value) => (ok(value) ? `${fmt(value)}%` : "缺資料");
  const growText = (value) => (ok(value) ? signed(value) : "無法計算");

  // 基期為負時年增率沒有意義，方向改用金額大小判斷
  const direction = (now, before) => (!ok(now) || !ok(before) ? null : Math.sign(now - before));

  function byDate(rows) {
    const map = new Map();
    (rows || []).forEach((row) => map.set(row.date, { ...map.get(row.date), [row.type]: num(row.value) }));
    return new Map(Array.from(map).sort(([a], [b]) => a.localeCompare(b)));
  }

  /* ---------- Trailing four quarters 近四季 ---------- */

  function trailingPair(quarters, key) {
    const now = trailing(quarters, key);
    const before = trailing(quarters, key, 4);
    return { now, before, yoy: pct(now, before), dir: direction(now, before) };
  }

  /* ---------- EPS growth sources EPS 成長來源 ---------- */

  // 依序替換每個因素，各項相加剛好等於 EPS 差額
  function epsBridge(now, before) {
    const fields = ["revenue", "operatingIncome", "preTaxIncome", "tax", "netIncome", "eps"];
    if (!now || !before || fields.some((key) => !ok(now[key]) || !ok(before[key]))) return null;
    if (before.preTaxIncome <= 0 || now.preTaxIncome <= 0 || before.revenue <= 0 || now.revenue <= 0 || before.eps <= 0 || now.eps <= 0 || before.netIncome <= 0 || now.netIncome <= 0) return null;
    const shares = [before.netIncome / before.eps, now.netIncome / now.eps];
    const rate = [before.tax / before.preTaxIncome, now.tax / now.preTaxIncome];
    const margin = [before.operatingIncome / before.revenue, now.operatingIncome / now.revenue];
    const other = (row, tax) => row.netIncome - row.preTaxIncome * (1 - tax);
    const each = (value) => value / shares[0];
    const items = [
      ["revenue", "營收成長（營益率不變）", each((now.revenue - before.revenue) * margin[0] * (1 - rate[0]))],
      ["margin", "營益率變動", each((margin[1] - margin[0]) * now.revenue * (1 - rate[0]))],
      ["nonOperating", "業外收支（含匯兌、處分利益）", each(((now.preTaxIncome - now.operatingIncome) - (before.preTaxIncome - before.operatingIncome)) * (1 - rate[0]))],
      ["tax", "稅率變動", each(-(rate[1] - rate[0]) * now.preTaxIncome)],
      ["minority", "非控制權益與其他", each(other(now, rate[1]) - other(before, rate[0]))],
      ["shares", "股數變動", now.netIncome / shares[1] - now.netIncome / shares[0]]
    ].map(([id, label, value]) => ({ id, label, value }));
    const change = now.eps - before.eps;
    const core = items[0].value + items[1].value;
    return { from: before.eps, to: now.eps, change, items, core, coreShare: change > 0 ? core / change * 100 : null, operatingYoy: pct(now.operatingIncome, before.operatingIncome), epsYoy: pct(now.eps, before.eps) };
  }

  function epsSources(quarters) {
    const last = quarters[quarters.length - 1];
    const yearAgo = last && quarters.find((row) => row.date === `${Number(last.date.slice(0, 4)) - 1}${last.date.slice(4)}`);
    const pick = (offset) => Object.fromEntries(["revenue", "operatingIncome", "preTaxIncome", "tax", "netIncome", "eps"].map((key) => [key, trailing(quarters, key, offset)]));
    return { quarter: epsBridge(last, yearAgo), year: epsBridge(pick(0), pick(4)), period: last?.period || "" };
  }

  function epsReading(bridge) {
    if (!bridge) return "前後期有虧損或缺科目，EPS 成長來源無法拆解。";
    const direct = bridge.items.slice().sort((a, b) => (bridge.change >= 0 ? b.value - a.value : a.value - b.value))[0];
    const base = `EPS 從 ${fmt(bridge.from, 2)} 變成 ${fmt(bridge.to, 2)} 元，影響最大的是${direct.label}（${signed(direct.value, 2, " 元")}）。`;
    if (bridge.change > 0 && bridge.operatingYoy < 0) return `${base}營業利益反而年減 ${fmt(Math.abs(bridge.operatingYoy))}%，不能當成基本面改善。`;
    if (bridge.change > 0 && bridge.coreShare < 50) return `${base}本業貢獻不到一半。`;
    return base;
  }

  /* ---------- Balance history 資產負債與資本報酬 ---------- */

  function balanceSeries(rows, quarters) {
    const list = Array.from(byDate(rows), ([date, item]) => {
      const debtParts = ["ShorttermBorrowings", "ShortTermNotesAndBillsPayable", "LongtermBorrowings", "BondsPayable", "LongtermLiabilitiesCurrentPortion"].map((key) => item[key]).filter(ok);
      const debt = debtParts.length ? debtParts.reduce((a, b) => a + b, 0) : 0;
      const equity = item.EquityAttributableToOwnersOfParent ?? item.Equity ?? null;
      const total = item.Equity ?? equity;
      const until = quarters.filter((row) => row.date <= date);
      const same = until[until.length - 1]?.date === date;
      const sums = Object.fromEntries(["netIncome", "operatingIncome", "preTaxIncome", "tax", "revenue"].map((key) => [key, same ? trailing(until, key) : null]));
      const rate = sums.preTaxIncome > 0 && ok(sums.tax) ? Math.min(0.35, Math.max(0, sums.tax / sums.preTaxIncome)) : 0.2;
      const invested = ok(total) ? total + debt - (item.CashAndCashEquivalents || 0) : null;
      return {
        date, cash: item.CashAndCashEquivalents ?? null, debt, equity, minority: ok(total) && ok(equity) ? total - equity : 0,
        netDebt: ok(item.CashAndCashEquivalents) ? debt - item.CashAndCashEquivalents : null,
        debtRatio: share(item.Liabilities, item.TotalAssets), currentRatio: share(item.CurrentAssets, item.CurrentLiabilities),
        inventories: item.Inventories ?? null, receivables: item.AccountsReceivableNet ?? null, contract: item.CurrentContractLiabilities ?? null,
        ordinaryShares: ok(item.OrdinaryShare) ? item.OrdinaryShare / 10 : null,
        roe: share(sums.netIncome, equity), roic: invested > 0 && ok(sums.operatingIncome) ? sums.operatingIncome * (1 - rate) / invested * 100 : null,
        turnover: ok(sums.revenue) && item.TotalAssets > 0 ? sums.revenue / item.TotalAssets : null
      };
    });
    const last = list[list.length - 1] || null;
    const lastYear = last ? list.find((row) => row.date === `${Number(last.date.slice(0, 4)) - 1}${last.date.slice(4)}`) || null : null;
    return { list, last, lastYear, annual: list.filter((row) => row.date.endsWith("12-31") && ok(row.roe)) };
  }

  /* ---------- Overhead supply 上方套牢量 ---------- */

  // 用近一年每天的成交量，估算有多少成交在現價之上；這是真實成交，不是畫線
  function overheadSupply(prices) {
    const rows = (prices || []).slice(-240);
    if (rows.length < 60) return null;
    const close = rows[rows.length - 1].close;
    const middle = (row) => (row.high + row.low + row.close) / 3;
    const total = rows.reduce((sum, row) => sum + row.volume, 0);
    const above = rows.filter((row) => middle(row) > close);
    const top = Math.max(...rows.map((row) => row.high));
    const volume = above.reduce((sum, row) => sum + row.volume, 0);
    const width = close * 0.04; // 每 4% 一格
    const bins = new Map();
    above.forEach((row) => { const at = Math.floor((middle(row) - close) / width); bins.set(at, (bins.get(at) || 0) + row.volume); });
    const zones = Array.from(bins, ([at, value]) => ({ low: close + at * width, high: close + (at + 1) * width, share: value / total * 100 }))
      .sort((a, b) => b.share - a.share).slice(0, 3).sort((a, b) => a.low - b.low)
      .map((zone) => ({ ...zone, distance: pct(zone.low, close) }));
    return { days: rows.length, share: total > 0 ? volume / total * 100 : null, zones, high: top, highDistance: pct(top, close) };
  }

  function overheadReading(overhead) {
    if (!overhead) return "交易日不足，無法估算上方賣壓。";
    if (!overhead.zones.length) return "近一年幾乎沒有成交在現價之上，上方沒有明顯的套牢賣壓。";
    const heavy = overhead.zones.slice().sort((a, b) => b.share - a.share)[0];
    return `近一年有 ${fmt(overhead.share, 0)}% 的成交量在現價之上，最密集在 ${I.priceText(heavy.low)}～${I.priceText(heavy.high)}（占 ${fmt(heavy.share, 0)}%）。`;
  }

  /* ---------- Margin risk 融資追繳風險 ---------- */

  function marginRisk(marginRows, prices, splits = []) {
    const bars = new Map((prices || []).map((row) => [row.date, row]));
    const since = splits.reduce((latest, item) => (item.date > latest ? item.date : latest), "");
    // 股數基準改變後，張數與價格對不起來，只用最後一次分割或配股之後的資料
    const rows = (marginRows || []).map((row) => ({
      date: row.date, balance: num(row.MarginPurchaseTodayBalance), before: num(row.MarginPurchaseYesterdayBalance), buy: num(row.MarginPurchaseBuy) || 0,
      limit: num(row.MarginPurchaseLimit), bar: bars.get(row.date)
    })).filter((row) => ok(row.balance) && row.date >= since);
    const last = rows[rows.length - 1];
    if (!last) return null;
    const change = (count) => (rows.length > count ? last.balance - rows[rows.length - 1 - count].balance : null);
    const actual = { date: last.date, balance: last.balance, usage: share(last.balance, last.limit), changes: [1, 5, 20].map((days) => ({ days, change: change(days), rate: rows.length > days ? pct(last.balance, rows[rows.length - 1 - days].balance) : null })) };
    const priced = rows.filter((row) => row.bar);
    if (priced.length < 20 || last.balance <= 0) return { actual, estimate: null };
    let cost = null;
    let old = 1; // 期初就存在、成本不明的比重
    priced.forEach((row) => {
      const middle = (row.bar.high + row.bar.low + row.bar.close) / 3;
      if (cost === null) { cost = middle; return; }
      if (row.balance <= 0) { cost = middle; old = 0; return; }
      // 償還假設依原有成本比例減少，當天新借的用當天均價
      const added = Math.min(row.buy, row.balance);
      cost = (cost * (row.balance - added) + middle * added) / row.balance;
      old *= (row.balance - added) / row.balance;
    });
    const close = prices[prices.length - 1].close;
    const loan = cost * LOAN_RATIO;
    return {
      actual,
      estimate: {
        cost, since: priced[0].date, unknown: old * 100, close, maintenance: close / loan * 100, profit: pct(close, cost),
        calls: CALL_LINES.map((line) => ({ line, price: loan * line / 100, buffer: (close - loan * line / 100) / close * 100 }))
      }
    };
  }

  /* ---------- Relative strength 相對強弱 ---------- */

  function relativeStrength(prices, indexRows, anchors = []) {
    const at = (rows, date, read) => { let found = null; for (const row of rows) { if (read(row).date > date) break; found = read(row).close; } return found; };
    const stock = (row) => row;
    const market = (row) => ({ date: row[0], close: row[4] });
    const lastStock = prices?.[prices.length - 1]?.close;
    const lastIndex = indexRows?.[indexRows.length - 1]?.[4];
    return anchors.map((anchor) => {
      const own = pct(lastStock, prices?.[0]?.date <= anchor.date ? at(prices, anchor.date, stock) : null);
      const index = pct(lastIndex, indexRows?.[0]?.[0] <= anchor.date ? at(indexRows, anchor.date, market) : null);
      return { months: anchor.months, date: anchor.date, own, index, peers: anchor.peers ?? null, excess: ok(own) && ok(index) ? own - index : null };
    });
  }

  /* ---------- Valuation 估值 ---------- */

  function valuationSet(model, balance, issued, forwardEps) {
    const { valuation: v, dividends, cashflow, quarters, price } = model;
    const shares = issued > 0 ? issued : balance.last?.ordinaryShares;
    const cap = shares > 0 && price > 0 ? shares * price : null;
    const eps = trailingPair(quarters, "eps");
    const operating = trailing(quarters, "operatingIncome");
    const ebitda = ok(operating) && ok(cashflow?.ttm?.depreciation) ? operating + cashflow.ttm.depreciation + (cashflow.ttm.amortization || 0) : null;
    const ev = ok(cap) && ok(balance.last?.netDebt) ? cap + balance.last.netDebt + (balance.last.minority || 0) : null;
    return {
      cap, shares, pe: v.pe, pePercentile: v.peInfo.percentile, peMedian: v.peInfo.median, pb: v.pb, pbPercentile: v.pbInfo.percentile, pbMedian: v.pbInfo.median, years: v.years,
      forwardPe: forwardEps > 0 && price > 0 ? price / forwardEps : null, forwardEps: forwardEps > 0 ? forwardEps : null,
      peg: v.pe > 0 && eps.yoy > 0 ? v.pe / eps.yoy : null, epsYoy: eps.yoy,
      evEbitda: model.kind === "general" && ev > 0 && ebitda > 0 ? ev / ebitda : null,
      fcfYield: model.kind === "general" && ok(cashflow?.ttm?.fcf) && cap > 0 ? cashflow.ttm.fcf / cap * 100 : null,
      dividendYield: dividends.yield, payout: dividends.payout
    };
  }

  /* ---------- Five checks 5 大量化檢查 ---------- */

  function fiveChecks(model, balance) {
    const { quarters, cashflow, revenue: month } = model;
    const financial = model.kind === "financial";
    const last = quarters[quarters.length - 1] || {};
    const revenue = trailingPair(quarters, "revenue");
    const core = trailingPair(quarters, financial ? "preTaxIncome" : "operatingIncome");
    const eps = trailingPair(quarters, "eps");
    const net = trailingPair(quarters, "netIncome");
    const coreName = financial ? "稅前淨利" : "營業利益";
    const words = (dirs, up, down) => { const known = dirs.filter((item) => item !== null); if (!known.length) return "缺資料"; return known.every((item) => item > 0) ? up : known.every((item) => item < 0) ? down : "有好有壞"; };
    const b = balance.last;
    const y = balance.lastYear;
    const ttm = cashflow?.ttm || {};
    const annualRevenue = quarters.filter((row) => row.date.endsWith("12-31")).map((row) => ({ year: Number(row.date.slice(0, 4)), value: trailing(quarters.filter((item) => item.date <= row.date), "revenue") })).filter((row) => row.value > 0);
    const first = annualRevenue[Math.max(0, annualRevenue.length - 4)];
    const end = annualRevenue[annualRevenue.length - 1];
    const years = end && first ? end.year - first.year : 0;
    const cagr = years >= 2 ? ((end.value / first.value) ** (1 / years) - 1) * 100 : null;
    const conversion = net.now > 0 ? share(ttm.ocf, net.now) : null;
    const nonOperating = ok(net.now) && ok(trailing(quarters, "preTaxIncome")) && trailing(quarters, "preTaxIncome") > 0 ? share(trailing(quarters, "preTaxIncome") - (trailing(quarters, "operatingIncome") ?? NaN), trailing(quarters, "preTaxIncome")) : null;
    const interest = ttm.interest > 0 && ok(trailing(quarters, "preTaxIncome")) ? (trailing(quarters, "preTaxIncome") + ttm.interest) / ttm.interest : null;
    const item = (id, label, state, line, facts) => ({ id, label, state, line, facts });
    return [
      item("growth", "成長性", words([revenue.dir, core.dir, eps.dir], "成長", "衰退"),
        `近四季營收 ${growText(revenue.yoy)}、${coreName} ${growText(core.yoy)}、EPS ${growText(eps.yoy)}`,
        [["最新月營收年增", growText(month?.yoy)], ["累計營收年增", growText(month?.cumYoy)], [`${last.period || "最新季"} ${financial ? "淨利" : "營業利益"}年增`, growText(financial ? last.netIncomeYoy : last.operatingYoy)], [`${last.period || "最新季"} EPS 年增`, growText(last.epsYoy)], [`營收 ${years || "多"} 年複合成長`, growText(cagr)]]),
      financial
        ? item("profit", "獲利能力", words([direction(b?.roe, y?.roe)], "提高", "下降"), `ROE ${pctText(b?.roe)}，一年前 ${pctText(y?.roe)}`, [["ROE（近四季）", pctText(b?.roe)], ["淨利率", pctText(last.netMargin)]])
        : item("profit", "獲利能力", words([last.grossMarginYoy, last.operatingMarginYoy, last.netMarginYoy].map((value) => (ok(value) ? Math.sign(value) : null)), "三率都升", "三率都降"),
          `${last.period || "最新季"} 毛利率 ${pctText(last.grossMargin)}、營益率 ${pctText(last.operatingMargin)}、淨利率 ${pctText(last.netMargin)}`,
          [["毛利率年變動", ok(last.grossMarginYoy) ? signed(last.grossMarginYoy, 1, " 個百分點") : "缺資料"], ["營益率年變動", ok(last.operatingMarginYoy) ? signed(last.operatingMarginYoy, 1, " 個百分點") : "缺資料"], ["ROE（近四季）", pctText(b?.roe)], ["ROIC（估算）", pctText(b?.roic)]]),
      financial
        ? item("quality", "獲利品質", "不適用", "金融業的營業現金流受存放款影響，不拿來判斷獲利品質", [])
        : item("quality", "獲利品質", !ok(ttm.ocf) ? "缺資料" : ttm.ocf <= 0 ? "現金流出" : net.now <= 0 ? "公司虧損" : ttm.ocf >= net.now ? "現金跟得上" : "現金低於獲利",
`近四季營業現金流 ${yiText(ttm.ocf)}、自由現金流 ${yiText(ttm.fcf)}；營業現金流是淨利的 ${ok(conversion) ? `${fmt(conversion, 0)}%` : "（無法計算）"}`,
          [["本業占稅前淨利", ok(nonOperating) ? `${fmt(100 - nonOperating, 0)}%` : "缺資料"], ["業外占稅前淨利", ok(nonOperating) ? `${fmt(nonOperating, 0)}%` : "缺資料"]]),
      financial
        ? item("health", "財務體質", "待查", "資本適足率、逾放比沒有接到免費的自動來源，要看公司財報", [["負債比（金融業本來就高）", pctText(b?.debtRatio)]])
        : item("health", "財務體質", words([y ? -Math.sign(b.debtRatio - y.debtRatio) : null, y ? direction(b.currentRatio, y.currentRatio) : null], "比去年穩", "比去年弱"),
          `負債比 ${pctText(b?.debtRatio)}、流動比 ${pctText(b?.currentRatio)}，${!ok(b?.netDebt) ? "淨負債缺資料" : b.netDebt > 0 ? `淨負債 ${yiText(b.netDebt)}` : `淨現金 ${yiText(-b.netDebt)}`}`,
          [["利息保障倍數", ok(interest) ? `${fmt(interest)} 倍` : "缺資料"], ["存貨年增", growText(pct(b?.inventories, y?.inventories))], ["應收帳款年增", growText(pct(b?.receivables, y?.receivables))], ["負債比年變動", y ? signed(b.debtRatio - y.debtRatio, 1, " 個百分點") : "缺資料"]]),
      financial
        ? item("durability", "成長持續性", "待查", "放款成長、利差與信用成本要看法說會", [])
        : item("durability", "成長持續性", "待查", `合約負債 ${ok(b?.contract) ? `${yiText(b.contract)}（年增 ${growText(pct(b.contract, y?.contract))}）` : "沒有揭露"}；訂單、產能利用率要自己查`,
          [["近四季資本支出", yiText(ttm.capex)], ["資本支出是折舊的", ttm.depreciation > 0 && ok(ttm.capex) ? `${fmt(ttm.capex / ttm.depreciation, 1)} 倍` : "缺資料"]])
    ];
  }

  function growthFilter(model) {
    const last = model.quarters[model.quarters.length - 1] || {};
    const items = [["營收年增（最新月）", model.revenue?.yoy], ["累計營收年增", model.revenue?.cumYoy], [model.kind === "financial" ? "淨利年增（最新季）" : "本業獲利年增（最新季）", model.kind === "financial" ? last.netIncomeYoy : last.operatingYoy], ["EPS 年增（最新季）", last.epsYoy]]
      .map(([label, value]) => ({ label, value, met: ok(value) ? value >= GROWTH_LINE : null }));
    return { line: GROWTH_LINE, items, met: items.filter((item) => item.met).length, known: items.filter((item) => item.met !== null).length };
  }

  /* ---------- A–D class 綜合分類 ---------- */

  const GRADES = {
    A: "基本面成長、估值合理", B: "基本面成長、股價偏貴", AB: "基本面成長，A 或 B 還沒定", C: "營收成長，但獲利品質不佳", D: "營收與本業獲利都衰退",
    other: "營收下降、本業獲利上升，不在 A–D 的定義裡", unknown: "財報不足八季，還不能分類", etf: "ETF 不用公司標準分類"
  };

  function classify(model, valuation, line = "") {
    const make = (id, reasons, extra = {}) => ({ id, label: { AB: "A／B", other: "未歸類", unknown: "資料不足", etf: "ETF" }[id] || id, text: GRADES[id], reasons, provisional: false, ...extra });
    if (model.kind === "etf") return make("etf", []);
    const financial = model.kind === "financial";
    const { quarters, cashflow } = model;
    const revenue = trailingPair(quarters, "revenue");
    const core = trailingPair(quarters, financial ? "preTaxIncome" : "operatingIncome");
    const name = financial ? "稅前淨利" : "營業利益";
    if (revenue.dir === null || core.dir === null) return make("unknown", ["需要連續八季的營收和本業獲利才能比較近四季與前四季。"]);
    const say = (label, item) => (item.yoy === null ? `近四季${label}${item.now <= 0 ? `虧損 ${yiText(-item.now)}` : `由虧轉盈，賺 ${yiText(item.now)}`}` : `近四季${label}年增 ${signed(item.yoy)}`);
    const reasons = [say("營收", revenue), say(name, core)];
    if (revenue.dir <= 0 && core.dir <= 0) return make("D", reasons);
    if (revenue.dir <= 0) return make("other", reasons);
    const margin = { now: core.now / revenue.now * 100, before: core.before / revenue.before * 100 };
    const ocf = cashflow?.ttm?.ocf;
    const weak = [];
    if (core.dir <= 0) weak.push(`${name}沒有跟著營收成長`);
    if (core.now <= 0) weak.push("本業還在虧損");
    if (!financial && ok(ocf) && ocf <= 0) weak.push(`近四季營業現金流 ${yiText(ocf)}`);
    if (weak.length) return make("C", [...reasons, ...weak]);
    if (margin.now < margin.before) reasons.push(`${financial ? "稅前利益率" : "營益率"}從 ${fmt(margin.before)}% 降到 ${fmt(margin.now)}%，獲利成長比營收慢，要留意`);
    const pe = valuation.pePercentile;
    const read = ok(pe) ? `本益比 ${fmt(valuation.pe)} 倍，在自己近 ${fmt(valuation.years, 0)} 年的第 ${fmt(pe, 0)} 百分位` : "本益比歷史不足";
    reasons.push(read);
    // A、B 的分界由使用者決定；沒有選之前不替他分
    const cheap = line === "pe50" && ok(pe) ? pe <= 50 : line === "peg1" && ok(valuation.peg) ? valuation.peg <= 1 : null;
    return cheap === null ? make("AB", reasons, { provisional: true }) : make(cheap ? "A" : "B", reasons, { provisional: true });
  }

  function mainRisk(model, parts) {
    const { grade, balance, eps, overhead, margin } = parts;
    const last = model.quarters[model.quarters.length - 1];
    const risks = [];
    if (grade.id === "D" || grade.id === "C") risks.push(grade.reasons[grade.reasons.length - 1]);
    if (last?.netIncome <= 0) risks.push(`${last.period} 單季虧損`);
    if (model.kind === "general") {
      const ttm = model.cashflow?.ttm || {};
      if (ttm.ocf > 0 && ttm.fcf < 0) risks.push(`近四季自由現金流 ${yiText(ttm.fcf)}，資本支出大於營業現金流`);
      if (last?.operatingYoy < 0 && grade.id !== "D") risks.push(`${last.period} 營業利益年減 ${fmt(Math.abs(last.operatingYoy))}%`);
      if (eps.quarter?.change > 0 && eps.quarter.coreShare < 50) risks.push(`${eps.period} EPS 成長有一半以上不是來自本業`);
      const stock = pct(balance.last?.inventories, balance.lastYear?.inventories);
      if (ok(stock) && ok(last?.revenueYoy) && stock > 0 && stock > last.revenueYoy) risks.push(`存貨年增 ${signed(stock)}，比單季營收年增 ${signed(last.revenueYoy)} 快`);
    }
    if (overhead?.zones.length) risks.push(overheadReading(overhead).replace(/。$/, ""));
    const call = margin?.estimate?.calls[0];
    if (call) risks.push(`推估融資追繳價 ${I.priceText(call.price)}，離現價 ${fmt(call.buffer)}%`);
    return Array.from(new Set(risks));
  }

  function nextStep(model, overhead) {
    const t = model.technical;
    const steps = [];
    if (t.ready) {
      const zone = overhead?.zones[0];
      const wall = t.resistances?.[0];
      if (wall) steps.push(`上方第一道壓力 ${I.priceText(wall.price)}（${wall.reason}，${signed(wall.distancePct)}）`);
      else if (zone) steps.push(`上方賣壓從 ${I.priceText(zone.low)} 開始`);
      else steps.push("股價在近一年高點附近，上方沒有明顯賣壓");
    }
    if (model.kind !== "etf") {
      const dates = I.nextReportDates(model.today || "2000-01-01");
      steps.push(`下一次月營收 ${dates.revenue.slice(5).replace("-", "/")} 前公布，${dates.report.label}最晚 ${dates.report.date.slice(5).replace("-", "/")}`);
    }
    return steps;
  }

  function build(model, input = {}) {
    const balance = balanceSeries(input.balances, model.quarters);
    const valuation = valuationSet(model, balance, input.issued, num(input.forwardEps));
    const eps = epsSources(model.quarters);
    const overhead = overheadSupply(input.prices);
    const margin = marginRisk(input.margins, input.prices, model.splits);
    const grade = classify(model, valuation, input.line);
    const parts = { grade, balance, valuation, eps, overhead, margin };
    const fcfYears = (model.cashflow?.annual || []).filter((row) => ok(row.fcf));
    return {
      ...parts, checks: model.kind === "etf" ? [] : fiveChecks(model, balance), growth: growthFilter(model), fcfYears,
      strength: relativeStrength(input.prices, input.index, input.anchors), risks: mainRisk(model, parts), next: nextStep(model, overhead)
    };
  }

  // 全市場清單用：只有損益、現金流量與月營收，不需要股價
  const quick = (model) => ({ grade: classify(model, {}, ""), growth: growthFilter(model) });

  globalScope.TwStockFramework = { build, quick, classify, epsBridge, epsReading, balanceSeries, overheadSupply, overheadReading, marginRisk, relativeStrength, growthFilter, GRADES, GROWTH_LINE, LOAN_RATIO, CALL_LINES, median };
})(typeof globalThis !== "undefined" ? globalThis : self);
