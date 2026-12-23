// Data freshness 資料更新狀態：把每種資料的日期、上次更新時間和結果整理成同一種格式。
// 只做判斷與文字，不抓資料；時間一律用台北時間。
(function attachFreshness(globalScope) {
  // 官方大約幾點公布（台北時間，分鐘）；還沒到就不去問，也不算落後
  const PUBLISHED = { twseQuotes: 14 * 60, tpexQuotes: 15 * 60, totals: 15 * 60, twseInst: 15 * 60 + 30, tpexInst: 15 * 60 + 30, twseMargin: 20 * 60 + 30, tpexMargin: 20 * 60 + 30 };
  const clock = (minutes) => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

  // key: YYYYMMDD；session: TwMarketCore.twSession()
  const isPublished = (id, key, session) => {
    const today = session.dateKey.replace(/-/g, "");
    return key < today || (key === today && session.minutes >= (PUBLISHED[id] ?? 0));
  };

  // keys: 近幾個交易日（舊到新）；has(id, key)：手上有沒有這張表
  function dailyState(ids, keys, has, session) {
    const due = keys.filter((key) => ids.every((id) => isPublished(id, key, session)));
    const expected = due[due.length - 1] || "";
    const latest = keys.filter((key) => ids.every((id) => has(id, key))).pop() || "";
    const today = session.dateKey.replace(/-/g, "");
    const waiting = keys.includes(today) && !due.includes(today);
    return { date: latest, expected, late: Boolean(expected) && latest < expected, wait: waiting ? clock(Math.max(...ids.map((id) => PUBLISHED[id] ?? 0))) : "" };
  }

  const STATES = { ok: "最新", wait: "等官方公布", late: "還沒更新到", loading: "更新中", none: "還沒抓過", manual: "不會自動更新", off: "接上即時價後才有" };

  // item: { name, date, at, error, late, wait, loading, manual, off, rule }；off：手機沒接私人中繼時本來就讀不到，不算抓取失敗
  function describe(item) {
    const state = item.manual ? "manual" : item.off ? "off" : item.loading ? "loading" : item.error || item.late ? "late" : !item.date && !item.at ? "none" : item.wait ? "wait" : "ok";
    const text = state === "late" ? (item.error ? "這次沒抓到，先沿用舊資料" : "官方應該已公布，還沒抓到") : state === "wait" ? `今天的約 ${item.wait} 公布` : STATES[state];
    return { ...item, state, label: text };
  }

  function summarize(items) {
    const list = items.map(describe);
    return { items: list, late: list.filter((item) => item.state === "late"), loading: list.some((item) => item.state === "loading") };
  }

  globalScope.TwStockFreshness = { PUBLISHED, isPublished, dailyState, describe, summarize };
})(typeof globalThis !== "undefined" ? globalThis : self);
