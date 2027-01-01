// Long-term method applied to one stock 把長線心法套到一檔股票
// 公司夠不夠格長抱看基本面分類；價位分區只用回測過的條件。這是整理規則與風險提醒，不是買賣建議。
(function attachLongMethod(globalScope) {
  const ok = Number.isFinite;
  const mean = (list) => (list.length ? list.reduce((sum, value) => sum + value, 0) / list.length : null);
  const pct = (value, base) => (ok(value) && base > 0 ? (value / base - 1) * 100 : null);
  const fmt = (value, digits = 1) => (ok(value) ? value.toFixed(digits) : "—");
  const signed = (value) => (ok(value) ? `${value > 0 ? "+" : ""}${value.toFixed(1)}` : "—");

  const HOT_MONTH = 15; // 月線乖離 %
  const HOT_YEAR = 50; // 年線乖離 %
  const FALLEN = 30; // 離一年高點跌幅 %

  // 數字來自 scripts/backtest_long_method.py，季線往上和往下分開算的來自 backtest_gooaye_rules.py（說明見 docs/long_term_method.md）。上市普通股 2001-01 至 2026-12，近 60 日平均日成交 5,000 萬元以上；隔天收盤買進、抱 240 個交易日。
  // edge＝比同一天所有股票的平均多幾個百分點，range＝95% 信賴區間；drop＝一年內曾比買進價低三成以上的比例。
  const BASE = { mean: 14.5, win: 53, drop: 30 };
  const ZONES = {
    high: { name: "強勢：收盤創一年新高", edge: 4.8, range: [1.9, 7.7], win: 60, drop: 18 },
    trend: { name: "季線之上", edge: 1.5, range: [-0.4, 3.2], win: 54, drop: 26 },
    quarter: { name: "回到季線附近或以下，季線往上", edge: -0.7, range: [-2.9, 1.2], win: 52, drop: 26 },
    sink: { name: "回到季線附近或以下，季線往下", edge: -3.4, range: [-5.8, -1.4], win: 48, drop: 30 },
    year: { name: "回到年線附近", edge: -1.1, range: [-2.9, 0.7], win: 56, drop: 23 },
    hot: { name: "漲得太急", edge: -0.2, range: [-6.3, 5.2], win: 44, drop: 44 },
    weak: { name: "股價弱勢", edge: -2.5, range: [-4.6, -0.3], win: 56, drop: 32 }
  };

  /* ---------- Position 現在的位置 ---------- */

  // rows: [日期, 開, 高, 低, 收, 量][]，舊到新。年線和一年新高從收盤價算，和回測用同一個定義
  // 手機改讀交易所的 13 個月日線時只有 240 到 265 天，所以滿 240 天就判斷；年線方向要 260 天，不夠時是 null
  function position(rows, price = null) {
    const closes = rows.map((row) => row[4]).filter((value) => value > 0);
    if (closes.length < 240) return { id: "", days: closes.length };
    const close = closes[closes.length - 1];
    const line = (days, skip = 0) => mean(closes.slice(closes.length - days - skip, closes.length - skip));
    const [month, quarter, year] = [20, 60, 240].map((days) => line(days));
    const top = Math.max(...closes.slice(-240));
    const falling = closes.length >= 260 ? year <= line(240, 20) : null;
    const sinking = quarter <= line(60, 20);
    const id = close < year || close <= top * (1 - FALLEN / 100) ? "weak"
      : pct(close, month) >= HOT_MONTH || pct(close, year) >= HOT_YEAR ? "hot"
        : close >= top ? "high"
          : pct(close, year) <= 3 ? "year"
            : pct(close, quarter) <= 2 ? (sinking ? "sink" : "quarter") : "trend";
    return { id, close, price: price > 0 ? price : close, month, quarter, year, top, falling, sinking, fallen: top * (1 - FALLEN / 100), hot: Math.min(month * (1 + HOT_MONTH / 100), year * (1 + HOT_YEAR / 100)), days: closes.length };
  }

  /* ---------- Company 能不能長抱 ---------- */

  function company(model, grade) {
    if (model.kind === "etf") return { id: "etf", name: "ETF", text: "追蹤大盤的 ETF 適合定期定額長抱；主題型、高股息和槓桿 ETF 不在這條心法裡。" };
    if (/^(A|B|AB)$/.test(grade.id)) return { id: "good", name: "符合長抱的基本條件", text: "近四季營收和本業獲利都在成長。" };
    if (grade.id === "D") return { id: "bad", name: "不符合長抱條件", text: "近四季營收和本業獲利都在衰退。" };
    if (grade.id === "C") return { id: "watch", name: "先觀察，不當核心", text: "營收在成長，但獲利品質還不夠好。" };
    if (grade.id === "other") return { id: "watch", name: "先觀察，不當核心", text: "獲利在成長，但營收在下降。" };
    return { id: "unknown", name: "還不能判斷", text: "財報資料不足，無法確認長期持有條件。" };
  }

  const PLACE = {
    high: "股價創一年新高、還沒過熱，是回測裡表現最好的位置，可以分批，不必等拉回。",
    trend: "股價在季線之上，照原本的步調分批就好。",
    quarter: "股價回到季線附近，季線還在往上。和平常差不多，不算便宜，可以當分批的其中一次。",
    sink: "股價回到季線附近或以下，季線也在往下。過去買在這裡，一年後平均落後同期股票，先不急著加碼。",
    year: "股價回到年線附近。這裡不是便宜的保證，先確認基本面沒變，再決定要不要分批。",
    hot: "股價漲得太急。平均報酬沒有比較差，但一年內曾跌三成以上的占 44%，一次只適合小量。",
    weak: "股價弱勢，先不往下攤平，等站回年線再看。"
  };

  function headline(who, place) {
    if (!place.days) return "日線還沒讀到，先不判斷位置。";
    if (!place.id) return `日線只有 ${place.days} 天，滿 240 天才能判斷位置。`;
    if (who.id === "bad") return `基本面在衰退，先不新增長期部位。${place.id === "weak" ? "手上有的話，先檢查當初買進的理由還在不在。" : ""}`;
    if (who.id === "unknown") return `收盤位置｜${ZONES[place.id].name}。先核對近四季營收與獲利。`;
    if (who.id === "watch") return `基本面還要觀察，部位先控制在小量。${PLACE[place.id]}`;
    if (who.id === "etf") return `追蹤大盤的 ETF 照原本的定期定額就好，不用看價位。${place.id === "weak" ? "大跌時也繼續扣款。" : ""}`;
    return PLACE[place.id];
  }

  /* ---------- Prices 價位 ---------- */

  // ETF 與財報不足的公司只列價位
  function prices(place, levelsOnly) {
    if (!place.id) return [];
    const rows = [
      ["hot", "過熱價", place.hot, "高於這裡只適合小量，不一次買滿"],
      ["top", "一年最高收盤", place.top, place.top > place.hot ? "目前比過熱價還高，站上時也算漲得太急" : "收盤站上而且沒過熱，是回測最好的位置"],
      ["quarter", "季線", place.quarter, place.sinking ? "季線還在往下，回到這裡先不急著買" : "季線還在往上，回到這裡可以當分批的其中一次"],
      ["year", "年線", place.year, place.price < place.year ? "已經跌破，先不加碼，回頭檢查買進理由；站回來再看" : place.falling ? "年線還在往下，還沒確認轉強" : "跌破時先停止加碼，回頭檢查買進理由"],
      ["fallen", "一年高點跌三成", place.fallen, "低於這裡算弱勢，不往下攤平"]
    ].map(([id, name, price, meaning]) => ({ id, name, price, meaning: levelsOnly ? "" : meaning, distance: pct(price, place.price) }));
    rows.push({ id: "now", name: "現價", price: place.price, meaning: ZONES[place.id].name, distance: 0 });
    return rows.sort((a, b) => b.price - a.price);
  }

  /* ---------- When to review 什麼時候該檢討 ---------- */

  // on：true 出現、false 沒有、null 資料不足
  function reviews(model, grade, place) {
    const list = [];
    if (model.kind === "etf") return list;
    const add = (name, value, on, text) => list.push({ name, on: value === null ? null : on, text: value === null ? "資料不足" : text });
    const last = model.quarters?.[model.quarters.length - 1] || {};
    const financial = model.kind === "financial";
    const core = financial ? last.netIncomeYoy : last.operatingYoy;
    const cum = ok(model.revenue?.cumYoy) ? model.revenue.cumYoy : null;
    add("今年累計營收衰退", cum, cum < 0, `累計年增 ${signed(cum)}%`);
    add(`最新一季${financial ? "獲利" : "本業獲利"}衰退`, ok(core) ? core : null, core < 0, `${last.period || ""} 年增 ${signed(core)}%`);
    add("近四季營收和本業獲利都衰退", grade.id === "unknown" ? null : 1, grade.id === "D", grade.id === "D" ? "分類是 D" : `分類是 ${grade.label}`);
    const cash = model.cashflow?.ttm?.ocf;
    if (!financial) add("近四季營業現金流是負的", ok(cash) ? cash : null, cash < 0, `${fmt(cash / 1e8)} 億元`);
    add("股價弱勢", place.id ? 1 : null, place.id === "weak", place.id ? `離年線 ${signed(pct(place.close, place.year))}%，離一年高點 ${signed(pct(place.close, place.top))}%` : "");
    return list;
  }

  function read({ model, framework, rows = [], price = null }) {
    const grade = framework.grade;
    const who = company(model, grade);
    const place = position(rows, price);
    return { company: who, place, zone: ZONES[place.id] || null, headline: headline(who, place), prices: prices(place, who.id === "etf" || who.id === "unknown"), reviews: reviews(model, grade, place) };
  }

  globalScope.TwStockLongMethod = { read, position, company, ZONES, BASE };
})(typeof globalThis !== "undefined" ? globalThis : self);
