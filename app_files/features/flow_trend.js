"use strict";

/*
 * Institutional trends (v26.10)
 * 外資（看長）與投信（看短）分開算：連買天數、累積張數、每月合計。純函式，不抓資料。
 * days：由舊到新的交易日 [{ date: "2026-12-24", foreign, trust }]，單位張；沒有資料的那天不放進來。
 */
(function attachFlowTrend(globalScope) {
  const ok = Number.isFinite;

  // 從最近一天往回數同方向的天數：正數是連買，負數是連賣，當天沒有買賣就是 0
  function streak(values) {
    const sign = Math.sign(values[values.length - 1] || 0);
    if (!sign) return 0;
    let run = 0;
    for (let at = values.length - 1; at >= 0 && Math.sign(values[at]) === sign; at -= 1) run += 1;
    return run * sign;
  }

  // 剛轉向：這一波只有 1 到 3 天，而前一波反方向連續 3 天以上。to 是現在的方向，before 是前一波連續幾天
  function turn(values) {
    const now = streak(values);
    if (!now || Math.abs(now) > 3) return null;
    const before = streak(values.slice(0, values.length - Math.abs(now)));
    return Math.abs(before) >= 3 && Math.sign(before) === -Math.sign(now) ? { to: now > 0 ? "buy" : "sell", days: Math.abs(now), before: Math.abs(before), atLeast: Math.abs(before) + Math.abs(now) === values.length } : null;
  }
  const turnText = (item) => (item ? `先前連${item.to === "buy" ? "賣" : "買"}${item.atLeast ? "至少" : ""} ${item.before} 天` : "");

  // 天數不夠就回傳 null，不拿 12 天的合計說成 20 天
  function window(values, count) {
    if (values.length < count) return null;
    const list = values.slice(-count);
    return { days: count, sum: list.reduce((total, value) => total + value, 0), buys: list.filter((value) => value > 0).length };
  }

  function months(days) {
    const found = new Map();
    days.forEach((day) => {
      const key = day.date.slice(0, 7);
      const row = found.get(key) || { month: key, foreign: 0, trust: 0, days: 0 };
      row.foreign += day.foreign; row.trust += day.trust; row.days += 1;
      found.set(key, row);
    });
    return Array.from(found.values());
  }

  /*
   * 外資看 5、20、60 日三段累積的方向，不設張數門檻：
   * 三段都買＝一路在買；短的轉向時另外說明。投信只看連買與 5、10 日。
   */
  function foreignState(five, twenty, sixty) {
    if (!twenty) return { id: "unknown", text: "資料不足" };
    const [a, b, c] = [five.sum, twenty.sum, sixty?.sum];
    if (!sixty) return b > 0 ? { id: "buy20", text: "近 20 日買超，60 日資料還沒齊" } : { id: "sell20", text: "近 20 日賣超，60 日資料還沒齊" };
    if (a > 0 && b > 0 && c > 0) return { id: "long", text: "5、20、60 日都是買超" };
    if (a < 0 && b < 0 && c < 0) return { id: "out", text: "5、20、60 日都是賣超" };
    if (c > 0) return b > 0 ? { id: "pause", text: "20、60 日買超，最近 5 日沒有續買" } : { id: "cooling", text: "60 日買超，近 20 日轉賣" };
    return b > 0 ? { id: "turning", text: "60 日賣超，近 20 日轉買" } : { id: "weak", text: a > 0 ? "20、60 日賣超，最近 5 日買超" : "20、60 日沒有買超" };
  }

  // issued：已發行股數（股），用來把張數換成占股本的比例，大公司小公司才能比
  function describe(days, issued = null) {
    const foreign = days.map((day) => day.foreign);
    const trust = days.map((day) => day.trust);
    const share = (item) => (item && issued > 0 ? item.sum * 1000 / issued * 100 : null);
    const f = { streak: streak(foreign), turn: turn(foreign), five: window(foreign, 5), ten: window(foreign, 10), twenty: window(foreign, 20), sixty: window(foreign, 60) };
    const t = { streak: streak(trust), turn: turn(trust), five: window(trust, 5), ten: window(trust, 10), twenty: window(trust, 20), sixty: window(trust, 60) };
    return {
      date: days[days.length - 1]?.date || "", count: days.length, days,
      foreign: { ...f, today: foreign[foreign.length - 1] ?? null, share20: share(f.twenty), share60: share(f.sixty), state: foreignState(f.five, f.twenty, f.sixty) },
      trust: { ...t, today: trust[trust.length - 1] ?? null, share5: share(t.five), share20: share(t.twenty) },
      months: months(days)
    };
  }

  // count：手上有幾天。連續天數等於全部天數時，更早的不知道，只能說「至少」
  const runText = (run, count = Infinity) => (run ? `連${run > 0 ? "買" : "賣"}${Math.abs(run) >= count ? "至少" : ""} ${Math.abs(run)} 天` : "最近一天沒有買賣");

  /* ---------- Compact store 精簡存檔 ---------- */

  // 一天一筆：{ 代號: [外資, 投信] }，單位張、四捨五入到小數一位；兩個都是 0 的不存
  function compact(rows) {
    const lots = (value) => Math.round((value || 0) / 100) / 10;
    return Object.fromEntries(Object.entries(rows).map(([code, row]) => [code, [lots(row.foreign), lots(row.trust)]]).filter(([code, row]) => /^([1-9]\d{3}|00\d{2,4}[A-Z]?)$/.test(code) && (row[0] || row[1])));
  }

  // history: { "20261224": { twse: {...}, tpex: {...} } }。那個市場的表沒抓到，那天就跳過，不當成 0
  function series(history, keys, code, market) {
    const part = market === "上櫃" ? "tpex" : "twse";
    const out = [];
    for (let at = keys.length - 1; at >= 0; at -= 1) {
      const table = history[keys[at]]?.[part];
      if (!table) break; // 中間斷掉就停：連買天數不能跨過缺的日子
      const row = table[code] || [0, 0];
      out.push({ date: `${keys[at].slice(0, 4)}-${keys[at].slice(4, 6)}-${keys[at].slice(6)}`, foreign: row[0], trust: row[1] });
    }
    return out.reverse();
  }

  // 個股頁的來源（FinMind 逐日明細）轉成同一種格式；chips.days 已是張
  const fromChips = (days) => (days || []).filter((day) => ok(day.foreign) && ok(day.trust)).map(({ date, foreign, trust }) => ({ date, foreign, trust }));

  // 數字來自 scripts/backtest_flow_streaks.py（方法與全部結果見 docs/flow_streak_test.md）。只驗過上櫃股票。
  const TESTED = {
    short: "過去五年上櫃股票的檢驗：外資或投信連買幾天，之後 20、60 個交易日沒有明顯比較好；外資 60 日累積買超多的，之後 60 個交易日平均只多約 1.7 個百分點。連賣幾天或剛轉向，也看不出穩定的差別。上市股票還沒驗。",
    rows: [
      ["外資連買 3 或 5 天", "沒有明顯比較好", "之後 20、60 個交易日和同一天其他股票差不多。"],
      ["外資 60 日累積買超多", "略好", "累積買超占成交量前兩成的股票，之後 60 個交易日平均多 1.7 個百分點（95% 信賴區間 0.7 到 2.8），但只有 42% 贏過平均。"],
      ["投信連買 3 或 5 天", "看不出來", "2024 年 6 月以前比平均差、以後比平均好，前後不一致。"],
      ["外資連賣 3 或 5 天", "差別很小", "之後 20 個交易日和同一天其他股票差不多；60 個交易日平均差不到 1 個百分點。"],
      ["外資 60 日累積賣超多", "可能略差，不穩定", "全部上櫃股票裡，之後 60 個交易日平均少 1.6 個百分點（95% 信賴區間少 0.6 到 2.8）；只看成交夠多的股票就不明確（少 4.5 到多 0.6）。"],
      ["投信連賣 3 或 5 天", "看不出來", "校正多重檢驗後，和同一天其他股票沒有明確差別。"],
      ["由買轉賣、由賣轉買", "看不出來", "外資和投信剛轉向之後，校正多重檢驗後都沒有明確差別。這裡只用來看籌碼變化，不是買進或賣出訊號。"]
    ],
    note: "檢驗範圍：749 檔目前還在上櫃的股票，2021-12 到 2026-12，沒有特別寫的只算平均每天成交 2,000 萬元以上的日子，隔天收盤買進，和同一天的其他股票比，沒有扣交易成本。已下櫃的股票不在內，上市股票還沒驗，過去的結果不代表以後。"
  };

  globalScope.TwStockFlowTrend = { streak, turn, turnText, window, months, describe, runText, compact, series, fromChips, TESTED };
})(typeof globalThis !== "undefined" ? globalThis : self);
