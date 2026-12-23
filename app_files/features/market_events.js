"use strict";

/*
 * Market events (v24)
 * 全市場公告：重大訊息、處置、注意、除權息預告，以及每週集保股權分散。
 * 都是證交所、櫃買中心、集保結算所的開放資料，一張表涵蓋所有公司。純函式，不抓資料。
 */
(function attachMarketEvents(globalScope) {
  const list = (text) => { const data = typeof text === "string" ? JSON.parse(text) : text; return Array.isArray(data) ? data : []; };
  const first = (row, ...keys) => String(keys.map((key) => row[key]).find((value) => value !== undefined && value !== null) ?? "").trim();
  const tidy = (text) => String(text || "").replace(/\s*\r?\n\s*/g, "").trim();

  // 民國日期：1151222、115/12/22、1151223~1151230
  function rocDate(text) {
    const match = String(text || "").match(/(\d{3})\/?(\d{2})\/?(\d{2})/);
    return match ? `${Number(match[1]) + 1911}-${match[2]}-${match[3]}` : "";
  }

  const range = (text) => { const parts = String(text || "").match(/\d{3}\/?\d{2}\/?\d{2}/g) || []; return { from: rocDate(parts[0]), to: rocDate(parts[1] || parts[0]) }; };
  const code = (row) => first(row, "公司代號", "SecuritiesCompanyCode", "Code");
  const wanted = (item) => /^(\d{4}|00\d{2,4}[A-Z]?)$/.test(item.code);

  const parseNews = (text) => list(text).map((row) => {
    const title = tidy(first(row, "主旨", "主旨 "));
    return { kind: "news", code: code(row), date: rocDate(first(row, "發言日期")), time: first(row, "發言時間").padStart(6, "0").slice(0, 4).replace(/(..)(..)/, "$1:$2"), title, detail: first(row, "說明").slice(0, 4000), selfReported: /自結/.test(title + first(row, "說明").slice(0, 600)) };
  }).filter(wanted);

  const parsePunish = (text) => list(text).map((row) => {
    const period = range(first(row, "DispositionPeriod"));
    return { kind: "punish", code: code(row), date: rocDate(first(row, "Date")), ...period, title: `處置到 ${period.to.slice(5).replace("-", "/")}`, detail: first(row, "Detail", "DisposalCondition").slice(0, 1500) };
  }).filter((item) => wanted(item) && item.to);

  const parseNotice = (text) => list(text).map((row) => ({ kind: "notice", code: code(row), date: rocDate(first(row, "Date")), title: "列為注意股票", detail: tidy(first(row, "TradingInfoForAttention", "TradingInformation")).slice(0, 600) })).filter(wanted);

  const parseExRights = (text) => list(text).map((row) => {
    const type = first(row, "Exdividend", "ExRrightsExDividend").replace(/^除/, "");
    const cash = Number(first(row, "CashDividend"));
    const date = rocDate(first(row, "Date", "ExRrightsExDividendDate"));
    return { kind: "exright", code: code(row), date, title: `${date.slice(5).replace("-", "/")} 除${type}${cash > 0 ? `，現金 ${Number(cash.toFixed(4))} 元` : ""}`, detail: "" };
  }).filter((item) => wanted(item) && item.date);

  function byCode(items) {
    const result = {};
    items.forEach((item) => { (result[item.code] ||= []).push(item); });
    Object.values(result).forEach((rows) => rows.sort((a, b) => `${b.date} ${b.time || ""}`.localeCompare(`${a.date} ${a.time || ""}`)));
    return result;
  }

  // 只留還有用的：處置還沒結束、除權息還沒過、公告與注意在兩週內
  function current(items, today) {
    const old = new Date(Date.parse(today) - 14 * 86400000).toISOString().slice(0, 10);
    const seen = new Set();
    return items.filter((item) => {
      const key = [item.kind, item.code, item.date, item.time, item.title].join("|");
      if (seen.has(key)) return false;
      seen.add(key);
      return item.kind === "punish" ? item.to >= today : item.kind === "exright" ? item.date >= today : item.date >= old;
    });
  }

  /* ---------- Shareholding 集保股權分散 ---------- */

  // 持股分級 12～15 是 400 張以上，15 是 1,000 張以上，17 是合計
  function parseShareholding(csv) {
    const rows = {};
    let date = "";
    String(csv || "").split(/\r?\n/).slice(1).forEach((line) => {
      const [day, id, level, people, , share] = line.split(",").map((cell) => cell.trim());
      if (!/^([1-9]\d{3}|00\d{2,4}[A-Z]?)$/.test(id || "")) return;
      date = `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6)}`;
      const row = rows[id] || (rows[id] = [0, 0, 0]); // 400 張以上、1,000 張以上、股東人數
      const step = Number(level);
      if (step >= 12 && step <= 15) row[0] = Number((row[0] + Number(share)).toFixed(2));
      if (step === 15) row[1] = Number(share);
      if (step === 17) row[2] = Number(people);
    });
    return { date, rows };
  }

  globalScope.TwStockMarketEvents = { parseNews, parsePunish, parseNotice, parseExRights, parseShareholding, byCode, current, rocDate };
})(typeof globalThis !== "undefined" ? globalThis : self);
