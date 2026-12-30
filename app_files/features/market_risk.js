// Market risk reminders 大盤風險提醒：條件來自使用者的操盤筆記，附上自己回測的結果。
// 只描述目前狀態與過去的統計，不是買賣建議。
(function attachMarketRisk(globalScope) {
  const ok = Number.isFinite;
  const mean = (list) => (list.length ? list.reduce((sum, value) => sum + value, 0) / list.length : null);
  const fmt = (value, digits = 1) => (ok(value) ? value.toFixed(digits) : "—");
  const signed = (value, digits = 1) => (ok(value) ? `${value > 0 ? "+" : ""}${value.toFixed(digits)}%` : "—");

  // 回測：加權指數 2001-01 至 2026-12，訊號隔天收盤起算；同一規則 20 個交易日內只算一次
  const BASE = "一般日子：之後 20 日平均 +0.8%，有 14% 的機會再跌 8% 以上";
  const VERDICT = { yes: "回測支持", mixed: "回測不穩定", no: "回測不支持", none: "還沒回測" };

  // index: [date, open, high, low, close][]（舊到新）；vix: { date, close }；margins: { date, balance }[]；tenYear: 十年均線
  function evaluate({ index = [], vix = null, margins = [], tenYear = null, breadth = null, limitDown = null } = {}) {
    const closes = index.map((row) => row[4]).filter((value) => value > 0);
    if (closes.length < 61) return [];
    const now = closes[closes.length - 1];
    const back = (days) => (now / closes[closes.length - 1 - days] - 1) * 100;
    const ma20 = mean(closes.slice(-20));
    const ma10 = mean(closes.slice(-10));
    const day = (at) => (closes[closes.length - at] / closes[closes.length - at - 1] - 1) * 100;
    const points = (at) => { const value = closes[closes.length - at] - closes[closes.length - at - 1]; return `${value > 0 ? "+" : ""}${value.toFixed(0)} 點（${signed(day(at))}）`; };
    const high60 = Math.max(...closes.slice(-60));
    const nearHigh = now >= high60 * 0.98;
    const lastMargin = margins[margins.length - 1];
    const margin20 = margins.length > 20 ? (lastMargin.balance / margins[margins.length - 21].balance - 1) * 100 : null;
    const panic = ok(vix?.close) && ok(margin20) ? vix.close > 40 && margin20 <= -10 : null;
    const gap = tenYear > 0 ? (now / tenYear - 1) * 100 : null;
    const row = (id, side, name, on, current, meaning, verdict, tested) => ({ id, side, name, on, current, meaning, verdict, verdictText: VERDICT[verdict], tested });
    return [
      row("month-line", "down", "加權跌破月線", now < ma20, `離月線 ${signed((now / ma20 - 1) * 100)}，離 10 日線 ${signed((now / ma10 - 1) * 100)}`,
        "有槓桿的部位先檢查；現股不一定要動", "yes", "在月線下的日子，之後 20 日再跌 8% 以上的機會是 20%，在月線上是 10%。平均報酬差不多，差別在風險"),
      row("weak-breadth", "down", "指數近高點，但多數股票沒跟上", ok(breadth) ? nearHigh && breadth < 50 : null, `離 60 日高點 ${signed((now / high60 - 1) * 100)}，近 5 日上漲的股票占 ${fmt(breadth, 0)}%`,
        "檢查弱勢股和槓桿", "none", "缺少全市場個股的長期歷史，還不能驗證"),
      row("double-drop", "down", "單日跌 3% 後，隔天再破低", day(2) <= -3 && day(1) < 0, `最近兩日 ${points(2)}、${points(1)}`,
        "先降槓桿，不急著接", "mixed", "39 次：之後 20 日再跌 8% 以上的有 11 次（28%），但平均是 +2.8%，26 次收高"),
      row("overheated", "down", "20 日漲超過 10%", back(20) > 10, `近 20 日 ${signed(back(20))}`,
        "筆記建議不追高", "no", "46 次：之後 20 日平均 +2.2%，32 次收高，沒有比較差"),
      row("panic", "up", "恐慌：VIX 超過 40，而且融資 20 日減 10%", panic, `VIX ${fmt(vix?.close)}，融資 20 日 ${signed(margin20)}${ok(limitDown) ? `，今天跌停 ${limitDown} 檔` : ""}`,
        "筆記建議分批，先用指數", "mixed", "只有 9 次：之後 20 日 4 次收高，5 次中途再跌 8% 以上，2008 年最多再跌 29%；60 日平均 +5.9%"),
      row("ten-year", "up", "加權接近十年線", ok(gap) ? gap <= 5 : null, `離十年線 ${signed(gap, 0)}`,
        "長線位置偏低，仍可能再跌", "mixed", "28 次：之後 60 日平均 +6.9%，22 次收高；但 2008 年 7 月起接近後又跌三成以上")
    ];
  }

  // FinMind 全市場融資餘額（金額）
  const parseMargins = (rows) => (rows || []).filter((row) => row.name === "MarginPurchaseMoney" && row.TodayBalance > 0).map((row) => ({ date: row.date, balance: Number(row.TodayBalance) })).sort((a, b) => a.date.localeCompare(b.date));

  // 指數沒有成交量（VIX 為 0，早年的加權週線是空值），所以只看收盤價
  function parseCloses(text) {
    const result = (typeof text === "string" ? JSON.parse(text) : text)?.chart?.result?.[0];
    const closes = result?.indicators?.quote?.[0]?.close || [];
    return (result?.timestamp || []).map((stamp, at) => ({ date: new Date(stamp * 1000 + 8 * 3600000).toISOString().slice(0, 10), close: closes[at] })).filter((row) => row.close > 0);
  }

  globalScope.TwStockMarketRisk = { evaluate, parseMargins, parseCloses, BASE, VERDICT };
})(typeof globalThis !== "undefined" ? globalThis : self);
