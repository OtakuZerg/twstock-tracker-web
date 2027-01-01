#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import "../app_files/tw_market_core.js";
import "../app_files/source_adapters.js";
import "../app_files/sources/market_data_normalizers.js";
import "../app_files/sources/chip_data_normalizers.js";
import "../app_files/sources/fundamental_data_normalizers.js";
import "../app_files/core/source_catalog.js";
import "../app_files/core/kline_snapshot_codec.js";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
const DEFAULT_OUTPUT = path.join(REPO_ROOT, "data/live_market.json");
const DEPLOYED_SNAPSHOT_URL = "https://otakuzerg.github.io/twstock-tracker-web/data/live_market.json";
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 15000;
const SCHEDULE_MINUTES = 15;
const AFTER_CLOSE_HOUR = 15;
const AFTER_CLOSE_HISTORY_RANGE = "6mo";
const AFTER_CLOSE_CONCURRENCY = 4;
const AFTER_CLOSE_MAX_CODES = 1200; // Payload guard, not a trading threshold.
const AFTER_CLOSE_MAX_ATTEMPTS = 4;
const TAIPEI_TIME_ZONE = "Asia/Taipei";
const US_TIME_ZONE = "America/New_York";

const TAIWAN_INDEX = {
  key: "taiex",
  label: "台灣加權指數",
  symbol: "^TWII",
  timeZone: TAIPEI_TIME_ZONE,
  yahooUrl: "https://tw.stock.yahoo.com/quote/%5ETWII"
};

const GLOBAL_INDICES = [
  { key: "dow", label: "道瓊工業指數", symbol: "^DJI", timeZone: US_TIME_ZONE, yahooUrl: "https://finance.yahoo.com/quote/%5EDJI", cboeSymbol: "DJX", cboeScale: 100 },
  { key: "sp500", label: "S&P 500 指數", symbol: "^GSPC", timeZone: US_TIME_ZONE, yahooUrl: "https://finance.yahoo.com/quote/%5EGSPC", cboeSymbol: "SPX", cboeScale: 1 },
  { key: "nasdaq", label: "NASDAQ 指數", symbol: "^IXIC", timeZone: US_TIME_ZONE, yahooUrl: "https://finance.yahoo.com/quote/%5EIXIC", cboeSymbol: "NDX", cboeScale: 1 },
  { key: "sox", label: "費城半導體", symbol: "^SOX", timeZone: US_TIME_ZONE, yahooUrl: "https://finance.yahoo.com/quote/%5ESOX", cboeSymbol: "SOX", cboeScale: 1 }
];

const TAIFEX_SOURCE_LINKS = [
  { label: "TAIFEX 夜盤", url: "https://mis.taifex.com.tw/futures/AfterHoursSession/EquityIndices/FuturesDomestic/" },
  { label: "CMoney TXF1", url: "https://www.cmoney.tw/forum/futures/TXF1?s=p" },
  { label: "WantGoo WTXP", url: "https://www.wantgoo.com/futures/wtxp" }
];

const FIXED_FETCH_RULES = [
  { host: "query1.finance.yahoo.com", path: /^\/v8\/finance\/chart\/(?:%5E(?:TWII|DJI|GSPC|IXIC|SOX)|\d{4,6}[A-Z]?\.(?:TW|TWO))$/i },
  { host: "mis.twse.com.tw", path: /^\/stock\/api\/getStockInfo\.jsp$/ },
  { host: "www.twse.com.tw", path: /^\/rwd\/zh\/afterTrading\/MI_INDEX$/ },
  { host: "www.twse.com.tw", path: /^\/rwd\/zh\/fund\/T86$/ },
  { host: "www.twse.com.tw", path: /^\/exchangeReport\/BWIBBU_d$/ },
  { host: "www.tpex.org.tw", path: /^\/web\/stock\/aftertrading\/peratio_analysis\/pera_result\.php$/ },
  { host: "www.tpex.org.tw", path: /^\/www\/zh-tw\/(?:insti\/dailyTrade|margin\/balance)$/ },
  { host: "mopsfin.twse.com.tw", path: /^\/opendata\/t187ap05_[LO]\.csv$/ },
  { host: "openapi.twse.com.tw", path: /^\/v1\/opendata\/t187ap05_L$/ },
  { host: "openapi.twse.com.tw", path: /^\/v1\/exchangeReport\/(?:STOCK_DAY_ALL|MI_MARGN)$/ },
  { host: "www.tpex.org.tw", path: /^\/openapi\/v1\/(?:tpex_mainboard_quotes|tpex_3insti_daily_trading|tpex_mainboard_margin_balance|mopsfin_t187ap05_O)$/ },
  { host: "mis.taifex.com.tw", path: /^\/futures\/api\/getQuoteList$/ },
  { host: "www.cmoney.tw", path: /^\/forum\/futures\/TXF1$/ },
  { host: "cdn.cboe.com", path: /^\/api\/global\/delayed_quotes\/quotes\/(?:_DJX|_SPX|_NDX|_SOX)\.json$/ },
  { host: "otakuzerg.github.io", path: /^\/twstock-tracker-web\/data\/live_market\.json$/ }
];

function parseArgs(argv) {
  const args = { output: DEFAULT_OUTPUT, selfTest: false, remoteFallback: true, forceAfterClose: false };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--output") args.output = path.resolve(argv[++index]);
    else if (token === "--self-test") args.selfTest = true;
    else if (token === "--no-remote-fallback") args.remoteFallback = false;
    else if (token === "--force-after-close") args.forceAfterClose = true;
    else if (token === "--help" || token === "-h") args.help = true;
    else throw new Error(`Unknown argument: ${token}`);
  }
  return args;
}

function numberValue(value) {
  if (value === null || value === undefined || value === "") return null;
  const normalized = String(value).replace(/,/g, "").replace(/%/g, "").trim();
  if (!normalized || normalized === "--" || normalized === "-") return null;
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

function compactDate(value) {
  const digits = String(value || "").replace(/\D/g, "");
  if (digits.length < 8) return "";
  return `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}`;
}

function timestampLabel(timestamp, timeZone) {
  if (!Number.isFinite(Number(timestamp))) return "";
  return new Intl.DateTimeFormat("zh-TW", {
    timeZone,
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).format(new Date(Number(timestamp) * 1000));
}

function uniqueStrings(values) {
  return [...new Set(values.map((value) => String(value || "").trim()).filter(Boolean))];
}

function cleanError(error) {
  return String(error?.message || error || "unknown error").replace(/\s+/g, " ").slice(0, 240);
}

function assertFixedFetchUrl(value) {
  const parsed = new URL(String(value));
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) throw new Error("Only fixed HTTPS market sources are allowed");
  const allowed = FIXED_FETCH_RULES.some((rule) => parsed.hostname === rule.host && rule.path.test(parsed.pathname));
  if (!allowed) throw new Error(`Market snapshot source is not allowlisted: ${parsed.hostname}${parsed.pathname}`);
  return parsed;
}

async function readLimitedText(response) {
  const announced = Number(response.headers.get("content-length") || 0);
  if (announced > MAX_RESPONSE_BYTES) throw new Error(`Response exceeds ${MAX_RESPONSE_BYTES} bytes`);
  if (!response.body?.getReader) {
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > MAX_RESPONSE_BYTES) throw new Error(`Response exceeds ${MAX_RESPONSE_BYTES} bytes`);
    return new TextDecoder().decode(buffer);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > MAX_RESPONSE_BYTES) {
      await reader.cancel("response too large");
      throw new Error(`Response exceeds ${MAX_RESPONSE_BYTES} bytes`);
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

async function fetchFixedText(url, options, fetchLog) {
  const parsed = assertFixedFetchUrl(url);
  const method = String(options?.method || "GET").toUpperCase();
  if (!new Set(["GET", "POST"]).has(method)) throw new Error(`Method not allowed: ${method}`);
  const body = options?.body ? String(options.body) : undefined;
  if (body && Buffer.byteLength(body, "utf8") > 16384) throw new Error("Request body exceeds 16 KB");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const startedAt = Date.now();
  let status = 0;
  let bytes = 0;
  try {
    const response = await fetch(parsed, {
      method,
      body,
      redirect: "error",
      cache: "no-store",
      signal: controller.signal,
      headers: {
        Accept: options?.accept || "application/json,text/plain,text/html;q=0.9,*/*;q=0.5",
        "Accept-Language": "zh-TW,zh;q=0.9,en;q=0.7",
        "Accept-Encoding": "identity",
        "User-Agent": "Mozilla/5.0 (compatible; twstock-market-snapshot/1.0; +https://github.com/OtakuZerg/twstock-tracker-web)",
        ...(body ? { "Content-Type": options?.contentType || "application/json" } : {})
      }
    });
    status = response.status;
    const text = await readLimitedText(response);
    bytes = Buffer.byteLength(text, "utf8");
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${parsed.hostname}`);
    fetchLog.push({ source: options?.source || parsed.hostname, host: parsed.hostname, status, bytes, durationMs: Date.now() - startedAt, ok: true });
    return text;
  } catch (error) {
    const message = error?.name === "AbortError" ? `Timeout: ${parsed.hostname}` : `${cleanError(error)}${error?.cause?.message ? ` (${error.cause.message})` : ""}`;
    fetchLog.push({ source: options?.source || parsed.hostname, host: parsed.hostname, status, bytes, durationMs: Date.now() - startedAt, ok: false, error: message });
    // The static TPEx OpenAPI server can truncate large responses. A second,
    // bounded attempt uses its advertised byte ranges; never parse partial JSON.
    if (method === "GET" && parsed.hostname === "www.tpex.org.tw" && parsed.pathname.startsWith("/openapi/v1/") && !controller.signal.aborted) {
      try {
        const text = await fetchVerifiedRangeText(parsed, controller.signal);
        fetchLog.push({ source: `${options?.source || parsed.hostname} verified-range retry`, host: parsed.hostname, status: 206, bytes: Buffer.byteLength(text), durationMs: Date.now() - startedAt, ok: true });
        return text;
      } catch (rangeError) {
        fetchLog.push({ source: `${options?.source || parsed.hostname} verified-range retry`, host: parsed.hostname, status: 0, bytes: 0, durationMs: Date.now() - startedAt, ok: false, error: cleanError(rangeError) });
      }
    }
    throw new Error(message);
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchVerifiedRangeText(url, signal, fetcher = fetch) {
  const chunkBytes = 128 * 1024;
  let total = null, offset = 0, etag = null;
  const chunks = [];
  do {
    const end = total === null ? chunkBytes - 1 : Math.min(total - 1, offset + chunkBytes - 1);
    const response = await fetcher(url, { redirect: "error", cache: "no-store", signal, headers: {
      Range: `bytes=${offset}-${end}`, "Accept-Encoding": "identity", ...(etag ? { "If-Range": etag } : {})
    } });
    const match = response.headers.get("content-range")?.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
    const currentEtag = response.headers.get("etag");
    if (response.status !== 206 || !match || !currentEtag || currentEtag.startsWith("W/")) throw new Error("Invalid range response / strong ETag missing");
    const [start, last, size] = match.slice(1).map(Number);
    if (size < 1 || size > MAX_RESPONSE_BYTES || start !== offset || last !== Math.min(end, size - 1)
      || (total !== null && total !== size) || (etag !== null && etag !== currentEtag)) throw new Error("Range size / source revision mismatch");
    total = size; etag = currentEtag;
    const reader = response.body.getReader();
    let received = 0;
    const parts = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > last - start + 1) { await reader.cancel(); throw new Error("Range body too large"); }
      parts.push(Buffer.from(value));
    }
    if (received !== last - start + 1) throw new Error("Truncated range body");
    chunks.push(...parts);
    offset = last + 1;
  } while (offset < total);
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
}

function normalizeSeries(rows) {
  return (Array.isArray(rows) ? rows : [])
    .map((point, index) => ({
      ts: Number(point?.ts) || index,
      date: String(point?.date || point?.time || ""),
      time: String(point?.time || point?.date || ""),
      value: numberValue(point?.value)
    }))
    .filter((point) => point.value !== null)
    .sort((left, right) => left.ts - right.ts)
    .slice(-120);
}

function appendSeries(rows, point) {
  if (!point || numberValue(point.value) === null) return normalizeSeries(rows);
  const normalizedPoint = { ...point, value: numberValue(point.value) };
  const dayKey = String(normalizedPoint.date || "").slice(0, 5);
  const sameDay = dayKey ? normalizeSeries(rows).filter((row) => String(row.date || "").slice(0, 5) === dayKey) : normalizeSeries(rows);
  const withoutSameTimestamp = sameDay.filter((row) => row.ts !== normalizedPoint.ts);
  return normalizeSeries([...withoutSameTimestamp, normalizedPoint]);
}

function parseYahooChart(payload, config, generatedAt) {
  const result = payload?.chart?.result?.[0];
  if (!result) throw new Error(`Yahoo chart has no ${config.symbol} result`);
  const meta = result.meta || {};
  const quote = result.indicators?.quote?.[0] || {};
  const timestamps = Array.isArray(result.timestamp) ? result.timestamp : [];
  const closes = Array.isArray(quote.close) ? quote.close : [];
  const timeZone = meta.exchangeTimezoneName || config.timeZone;
  const series = timestamps.map((timestamp, index) => {
    const value = numberValue(closes[index]);
    if (value === null) return null;
    const label = timestampLabel(timestamp, timeZone);
    return { ts: Number(timestamp), date: label, time: label, value };
  }).filter(Boolean).slice(-120);
  const value = numberValue(meta.regularMarketPrice) ?? series.at(-1)?.value ?? null;
  const previousClose = numberValue(meta.chartPreviousClose) ?? numberValue(meta.previousClose);
  const change = value !== null && previousClose !== null ? value - previousClose : numberValue(meta.regularMarketChange);
  const pct = value !== null && previousClose ? change / previousClose * 100 : numberValue(meta.regularMarketChangePercent);
  return {
    key: config.key,
    label: config.label,
    symbol: config.symbol,
    value,
    previousClose,
    change,
    pct,
    open: numberValue(meta.regularMarketOpen) ?? numberValue(quote.open?.find((item) => numberValue(item) !== null)),
    high: numberValue(meta.regularMarketDayHigh),
    low: numberValue(meta.regularMarketDayLow),
    volume: numberValue(meta.regularMarketVolume),
    turnover100m: null,
    sourceDate: meta.regularMarketTime ? timestampLabel(meta.regularMarketTime, timeZone) : "",
    sourceTime: meta.regularMarketTime ? timestampLabel(meta.regularMarketTime, timeZone) : "",
    timeZone,
    fetchedAt: generatedAt,
    source: "Yahoo Finance chart API（GitHub Actions 快照）",
    sourceTier: "市場資料",
    fallbackUsed: true,
    confidence: "medium",
    url: config.yahooUrl,
    note: "GitHub Actions 定時抓取的延遲快照；交易判讀仍需與官方或第二來源交叉核對。",
    series
  };
}

async function fetchYahooIndex(config, generatedAt, fetchLog) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(config.symbol)}?interval=5m&range=1d`;
  const text = await fetchFixedText(url, { source: `Yahoo ${config.symbol}`, accept: "application/json" }, fetchLog);
  return parseYahooChart(JSON.parse(text), config, generatedAt);
}

function parseTwseMis(payload, previous, generatedAt) {
  const row = Array.isArray(payload?.msgArray) ? payload.msgArray.find((item) => item?.ch === "t00.tw" || item?.c === "t00") : null;
  if (!row) throw new Error("TWSE MIS has no TAIEX row");
  const value = numberValue(row.z);
  const previousClose = numberValue(row.y);
  if (value === null) throw new Error("TWSE MIS TAIEX value is missing");
  const change = previousClose !== null ? value - previousClose : null;
  const pct = change !== null && previousClose ? change / previousClose * 100 : null;
  const date = compactDate(row.d || row["^"]);
  const time = String(row.t || row["%"] || "");
  const timestamp = numberValue(row.tlong) ? Math.floor(numberValue(row.tlong) / 1000) : Math.floor(Date.parse(generatedAt) / 1000);
  const pointLabel = [date.slice(5).replace("-", "/"), time.slice(0, 5)].filter(Boolean).join(" ");
  return {
    key: TAIWAN_INDEX.key,
    label: TAIWAN_INDEX.label,
    symbol: TAIWAN_INDEX.symbol,
    value,
    previousClose,
    change,
    pct,
    open: numberValue(row.o),
    high: numberValue(row.h),
    low: numberValue(row.l),
    volume: numberValue(row.v) ?? numberValue(row.m),
    turnover100m: numberValue(previous?.turnover100m),
    sourceDate: [date, time].filter(Boolean).join(" "),
    sourceTime: time,
    timeZone: TAIPEI_TIME_ZONE,
    fetchedAt: generatedAt,
    source: "TWSE MIS（GitHub Actions 快照）",
    sourceTier: "官方",
    fallbackUsed: false,
    confidence: "high",
    url: "https://mis.twse.com.tw/stock/fibest.jsp?stock=t00&lang=zh_tw",
    note: "指數現值採 TWSE MIS 官方快照；成交金額與完整線圖另以 TWSE 收盤統計 / Yahoo 市場資料補充。",
    series: appendSeries(previous?.series, { ts: timestamp, date: pointLabel, time: pointLabel, value })
  };
}

function stripHtml(value) {
  return String(value ?? "").replace(/<[^>]*>/g, " ").replace(/&nbsp;|&#160;/gi, " ").replace(/\s+/g, " ").trim();
}

function marketNumber(value) {
  const text = stripHtml(value).replace(/[▲△＋+]/g, "").replace(/[▼▽−]/g, "-");
  return numberValue(text);
}

function officialAmount100m(value) {
  const amount = marketNumber(value);
  if (amount === null) return null;
  return amount > 1_000_000 ? amount / 100_000_000 : amount;
}

function parseTwseOfficial(payload, sourceType) {
  const tables = Array.isArray(payload?.tables) ? payload.tables : [];
  const rows = tables.flatMap((table) => Array.isArray(table?.data) ? table.data : []);
  const indexRow = rows.find((row) => stripHtml(row?.[0]).includes("發行量加權股價指數"));
  let turnover100m = null;
  for (const table of tables) {
    const fields = Array.isArray(table?.fields) ? table.fields.map(stripHtml) : [];
    const amountIndex = fields.findIndex((field) => /成交金額|成交值/.test(field));
    if (amountIndex < 0) continue;
    const dataRows = Array.isArray(table?.data) ? table.data : [];
    const totalRow = dataRows.find((row) => /總計|合計|集中市場|上市/.test(stripHtml(row?.[0]))) || dataRows[0];
    const amount = officialAmount100m(totalRow?.[amountIndex]);
    if (amount !== null) {
      turnover100m = amount;
      break;
    }
  }
  const close = marketNumber(indexRow?.[1]);
  const point = marketNumber(indexRow?.[3]);
  const pct = marketNumber(indexRow?.[4]);
  const signText = stripHtml(indexRow?.[2]);
  return {
    date: compactDate(payload?.date),
    close,
    change: signText.includes("-") && point !== null ? -Math.abs(point) : point,
    pct,
    turnover100m,
    source: `TWSE MI_INDEX ${sourceType}`,
    url: "https://www.twse.com.tw/zh/trading/historical/mi-index.html"
  };
}

async function fetchTwseMis(previous, generatedAt, fetchLog) {
  const url = "https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=tse_t00.tw&json=1&delay=0";
  const text = await fetchFixedText(url, { source: "TWSE MIS", accept: "application/json" }, fetchLog);
  return parseTwseMis(JSON.parse(text), previous, generatedAt);
}

async function fetchTwseOfficial(fetchLog) {
  let lastError = null;
  for (const type of ["MS", "IND"]) {
    try {
      const url = `https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX?response=json&type=${type}`;
      const text = await fetchFixedText(url, { source: `TWSE MI_INDEX ${type}`, accept: "application/json" }, fetchLog);
      const parsed = parseTwseOfficial(JSON.parse(text), type);
      if (parsed.close !== null || parsed.turnover100m !== null) return parsed;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error("TWSE MI_INDEX has no usable data");
}

function mergeTaiwanSources({ mis, yahoo, official, previous, generatedAt, errors }) {
  const primary = mis || yahoo || previous || null;
  if (!primary) return null;
  if (mis && yahoo && mis.value && yahoo.value && Math.abs(mis.value - yahoo.value) / Math.abs(mis.value) > 0.01) {
    errors.push(`台股指數待複核：TWSE ${mis.value} vs Yahoo ${yahoo.value}`);
  }
  const series = yahoo?.series?.length >= 2 ? yahoo.series : (mis?.series || primary.series || []);
  const usedOfficial = Boolean(mis || official);
  return {
    ...primary,
    key: TAIWAN_INDEX.key,
    label: TAIWAN_INDEX.label,
    symbol: TAIWAN_INDEX.symbol,
    turnover100m: official?.turnover100m ?? primary.turnover100m ?? null,
    sourceDate: mis?.sourceDate || yahoo?.sourceDate || official?.date || primary.sourceDate || "",
    sourceTime: mis?.sourceTime || yahoo?.sourceTime || primary.sourceTime || "",
    fetchedAt: mis || yahoo || official ? generatedAt : primary.fetchedAt,
    source: [mis ? "TWSE MIS" : "", yahoo ? "Yahoo Finance chart API" : "", official ? official.source : ""].filter(Boolean).join(" + ") || primary.source,
    sourceTier: usedOfficial ? (yahoo ? "官方 + 市場資料" : "官方") : (primary.sourceTier || "市場資料"),
    fallbackUsed: !mis,
    confidence: mis && official ? "high" : usedOfficial ? "medium-high" : "medium",
    url: official?.url || mis?.url || yahoo?.url || primary.url,
    note: series.length >= 2
      ? "GitHub Actions 定時產生的延遲快照；現值優先採 TWSE 官方，線圖以 Yahoo 或排程累積點補充。"
      : "GitHub Actions 定時產生的延遲快照；目前線圖點數不足，現值仍以 TWSE 官方為優先。",
    series: normalizeSeries(series)
  };
}

async function buildTaiwan(previous, generatedAt, fetchLog, errors, freshSources) {
  const [misResult, yahooResult, officialResult] = await Promise.allSettled([
    fetchTwseMis(previous, generatedAt, fetchLog),
    fetchYahooIndex(TAIWAN_INDEX, generatedAt, fetchLog),
    fetchTwseOfficial(fetchLog)
  ]);
  const mis = misResult.status === "fulfilled" ? misResult.value : null;
  const yahoo = yahooResult.status === "fulfilled" ? yahooResult.value : null;
  const official = officialResult.status === "fulfilled" ? officialResult.value : null;
  if (mis) freshSources.push("TWSE MIS"); else errors.push(`TWSE MIS：${cleanError(misResult.reason)}`);
  if (yahoo) freshSources.push("Yahoo ^TWII"); else errors.push(`Yahoo TWII：${cleanError(yahooResult.reason)}`);
  if (official) freshSources.push("TWSE MI_INDEX"); else errors.push(`TWSE MI_INDEX：${cleanError(officialResult.reason)}`);
  return { snapshot: mergeTaiwanSources({ mis, yahoo, official, previous, generatedAt, errors }), fresh: Boolean(mis || yahoo || official) };
}

function parseCboeQuote(payload, config, previous, generatedAt) {
  const row = payload?.data;
  if (!row || numberValue(row.current_price) === null) throw new Error(`Cboe ${config.cboeSymbol} has no quote`);
  const scale = Number(config.cboeScale) || 1;
  const scaled = (value) => {
    const number = numberValue(value);
    return number === null ? null : number * scale;
  };
  const value = scaled(row.current_price);
  const change = scaled(row.price_change);
  const previousClose = change !== null ? value - change : scaled(row.prev_day_close);
  const sourceDate = String(row.last_trade_time || payload.timestamp || "");
  const timestamp = Number.isFinite(Date.parse(sourceDate)) ? Math.floor(Date.parse(sourceDate) / 1000) : Math.floor(Date.parse(generatedAt) / 1000);
  const label = timestampLabel(timestamp, config.timeZone);
  const isNasdaqProxy = config.cboeSymbol === "NDX";
  return {
    key: config.key,
    label: isNasdaqProxy ? "NASDAQ 100（NDX 備援）" : config.label,
    symbol: isNasdaqProxy ? "^NDX" : config.symbol,
    value,
    previousClose,
    change,
    pct: numberValue(row.price_change_percent),
    open: scaled(row.open),
    high: scaled(row.high),
    low: scaled(row.low),
    volume: numberValue(row.volume),
    turnover100m: null,
    sourceDate,
    sourceTime: sourceDate,
    timeZone: config.timeZone,
    fetchedAt: generatedAt,
    source: `Cboe ${config.cboeSymbol} delayed quote（GitHub Actions 快照）`,
    sourceTier: "官方市場資料備援",
    fallbackUsed: true,
    confidence: isNasdaqProxy ? "low-medium" : "medium-high",
    url: `https://www.cboe.com/us/indices/dashboard/${config.cboeSymbol.toLowerCase()}/`,
    note: isNasdaqProxy
      ? "Yahoo NASDAQ Composite 失敗時暫以不同口徑的 Cboe NDX（NASDAQ 100）備援，已明確改名，不可視為同一指數。"
      : config.cboeSymbol === "DJX"
        ? "Yahoo 道瓊失敗時以 Cboe DJX × 100 備援；屬延遲快照，仍需回原站核對。"
        : "Yahoo 來源失敗時使用 Cboe 官方延遲指數快照。",
    series: appendSeries(previous?.series, { ts: timestamp, date: label, time: label, value })
  };
}

async function fetchCboeIndex(config, previous, generatedAt, fetchLog) {
  const url = `https://cdn.cboe.com/api/global/delayed_quotes/quotes/_${config.cboeSymbol}.json`;
  const text = await fetchFixedText(url, { source: `Cboe ${config.cboeSymbol}`, accept: "application/json" }, fetchLog);
  return parseCboeQuote(JSON.parse(text), config, previous, generatedAt);
}

async function buildGlobalIndex(config, previous, generatedAt, fetchLog, errors, freshSources) {
  try {
    const yahoo = await fetchYahooIndex(config, generatedAt, fetchLog);
    freshSources.push(`Yahoo ${config.symbol}`);
    return { snapshot: yahoo, fresh: true };
  } catch (yahooError) {
    errors.push(`${config.label} Yahoo：${cleanError(yahooError)}`);
    try {
      const cboe = await fetchCboeIndex(config, previous, generatedAt, fetchLog);
      freshSources.push(`Cboe ${config.cboeSymbol}`);
      return { snapshot: cboe, fresh: true };
    } catch (cboeError) {
      errors.push(`${config.label} Cboe：${cleanError(cboeError)}`);
      return { snapshot: previous || null, fresh: false };
    }
  }
}

function parseTaifexQuote(payload, generatedAt) {
  const rows = Array.isArray(payload?.RtData?.QuoteList) ? payload.RtData.QuoteList : [];
  const quotes = rows.filter((row) => String(row?.SymbolID || "").includes("-M"));
  const row = quotes.sort((left, right) => (numberValue(right.CTotalVolume) || 0) - (numberValue(left.CTotalVolume) || 0))[0];
  if (!row) throw new Error("TAIFEX night quote list is empty");
  const value = numberValue(row.CLastPrice);
  const previousClose = numberValue(row.CRefPrice);
  if (value === null) throw new Error("TAIFEX night quote has no last price");
  const change = numberValue(row.CDiff) ?? (previousClose !== null ? value - previousClose : null);
  const pct = numberValue(row.CDiffRate) ?? (change !== null && previousClose ? change / previousClose * 100 : null);
  const sourceDate = compactDate(row.CDate);
  const sourceTime = String(row.CTime || "").replace(/^(\d{2})(\d{2})(\d{2})$/, "$1:$2:$3");
  return {
    key: "taifex-night-txf",
    label: "台指期夜盤 TXF",
    symbol: String(row.SymbolID || "TXF"),
    value,
    previousClose,
    change,
    pct,
    open: numberValue(row.COpenPrice),
    high: numberValue(row.CHighPrice),
    low: numberValue(row.CLowPrice),
    volume: numberValue(row.CTotalVolume),
    turnover100m: null,
    sourceDate: [sourceDate, sourceTime].filter(Boolean).join(" "),
    sourceTime,
    timeZone: TAIPEI_TIME_ZONE,
    fetchedAt: generatedAt,
    source: "TAIFEX 盤後交易即時行情 API（GitHub Actions 快照）",
    sourceTier: "官方",
    fallbackUsed: false,
    confidence: "medium-high",
    url: TAIFEX_SOURCE_LINKS[0].url,
    sourceLinks: TAIFEX_SOURCE_LINKS,
    note: "GitHub Actions 定時抓取的延遲快照；請以 TAIFEX 官方行情頁核對。",
    series: [
      { ts: 1, date: "昨收", time: "昨收", value: previousClose },
      { ts: 2, date: "開", time: "開", value: numberValue(row.COpenPrice) },
      { ts: 3, date: "高", time: "高", value: numberValue(row.CHighPrice) },
      { ts: 4, date: "低", time: "低", value: numberValue(row.CLowPrice) },
      { ts: 5, date: "現", time: "現", value }
    ].filter((point) => point.value !== null)
  };
}

function jsonLdBlocks(html) {
  const blocks = [];
  const pattern = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = pattern.exec(String(html || "")))) {
    try {
      blocks.push(JSON.parse(match[1].trim()));
    } catch (_) {}
  }
  return blocks;
}

function walkJson(value, predicate) {
  const queue = Array.isArray(value) ? [...value] : [value];
  const seen = new Set();
  while (queue.length) {
    const item = queue.shift();
    if (!item || typeof item !== "object" || seen.has(item)) continue;
    seen.add(item);
    if (predicate(item)) return item;
    if (Array.isArray(item)) queue.push(...item);
    else queue.push(...Object.values(item).filter((child) => child && typeof child === "object"));
  }
  return null;
}

function cmoneyProperty(entity, name) {
  return entity?.additionalProperty?.find((item) => item?.name === name)?.value ?? null;
}

function parseCmoneyTxf(html, generatedAt) {
  const blocks = jsonLdBlocks(html);
  const entity = blocks.map((block) => walkJson(block, (item) => String(item.tickerSymbol || "").toUpperCase() === "TXF1" && Array.isArray(item.additionalProperty))).find(Boolean);
  if (!entity) throw new Error("CMoney TXF1 JSON-LD entity is missing");
  const webPage = blocks.map((block) => walkJson(block, (item) => String(item["@type"] || "") === "WebPage" && item.dateModified)).find(Boolean);
  const value = numberValue(cmoneyProperty(entity, "成交"));
  const previousClose = numberValue(cmoneyProperty(entity, "昨收"));
  if (value === null) throw new Error("CMoney TXF1 has no last price");
  const change = numberValue(cmoneyProperty(entity, "漲跌")) ?? (previousClose !== null ? value - previousClose : null);
  const pct = numberValue(cmoneyProperty(entity, "漲跌幅")) ?? (change !== null && previousClose ? change / previousClose * 100 : null);
  const open = numberValue(cmoneyProperty(entity, "開盤"));
  const high = numberValue(cmoneyProperty(entity, "最高"));
  const low = numberValue(cmoneyProperty(entity, "最低"));
  return {
    key: "cmoney-taifex-night-txf",
    label: "台指期夜盤 TXF",
    symbol: "TXF1",
    value,
    previousClose,
    change,
    pct,
    open,
    high,
    low,
    volume: numberValue(cmoneyProperty(entity, "總量")),
    turnover100m: numberValue(cmoneyProperty(entity, "金額(億)")),
    sourceDate: String(webPage?.dateModified || ""),
    sourceTime: "",
    timeZone: TAIPEI_TIME_ZONE,
    fetchedAt: generatedAt,
    source: "CMoney TXF1 JSON-LD（GitHub Actions 快照）",
    sourceTier: "市場資料備援",
    fallbackUsed: true,
    confidence: "medium",
    url: TAIFEX_SOURCE_LINKS[1].url,
    sourceLinks: TAIFEX_SOURCE_LINKS,
    note: "TAIFEX 官方夜盤未回可用資料時的定時備援快照；交易判讀仍以 TAIFEX 官方行情優先。",
    series: [
      { ts: 1, date: "昨收", time: "昨收", value: previousClose },
      { ts: 2, date: "開", time: "開", value: open },
      { ts: 3, date: "高", time: "高", value: high },
      { ts: 4, date: "低", time: "低", value: low },
      { ts: 5, date: "現", time: "現", value }
    ].filter((point) => point.value !== null)
  };
}

async function fetchTaifexOfficial(generatedAt, fetchLog) {
  const url = "https://mis.taifex.com.tw/futures/api/getQuoteList";
  const body = JSON.stringify({ MarketType: "1", SymbolType: "F", KindID: "1", CID: "TXF", ExpireMonth: "", RowSize: "全部", PageNo: "", SortColumn: "", AscDesc: "A" });
  const text = await fetchFixedText(url, { source: "TAIFEX night", method: "POST", body, contentType: "application/json", accept: "application/json" }, fetchLog);
  return parseTaifexQuote(JSON.parse(text), generatedAt);
}

async function fetchCmoneyTxf(generatedAt, fetchLog) {
  const url = TAIFEX_SOURCE_LINKS[1].url;
  const text = await fetchFixedText(url, { source: "CMoney TXF1", accept: "text/html" }, fetchLog);
  return parseCmoneyTxf(text, generatedAt);
}

async function buildTaifex(previous, generatedAt, fetchLog, errors, freshSources) {
  try {
    const official = await fetchTaifexOfficial(generatedAt, fetchLog);
    freshSources.push("TAIFEX night");
    return { snapshot: official, fresh: true };
  } catch (officialError) {
    errors.push(`TAIFEX 夜盤：${cleanError(officialError)}`);
    try {
      const cmoney = await fetchCmoneyTxf(generatedAt, fetchLog);
      freshSources.push("CMoney TXF1");
      return { snapshot: cmoney, fresh: true };
    } catch (cmoneyError) {
      errors.push(`CMoney TXF1：${cleanError(cmoneyError)}`);
      return { snapshot: previous || null, fresh: false };
    }
  }
}

function marketNormalizers() {
  const value = globalThis.TwStockMarketDataNormalizers;
  if (!value?.parseOfficialDailyQuoteRows || !value?.parseTwseMisBatchQuotes || !value?.parseYahooKlines) throw new Error("Market data normalizers are unavailable");
  return value;
}

function chipNormalizers() {
  const value = globalThis.TwStockChipDataNormalizers;
  if (!value?.parseAllInstitutionalTwse || !value?.parseMarginTwse) throw new Error("Chip data normalizers are unavailable");
  return value;
}

function sourceCatalog() {
  const value = globalThis.TwStockSourceCatalog;
  if (!value?.normalizeProvenance || value.schemaVersion !== 2) throw new Error("Source catalog v2 is unavailable");
  return value;
}

function taipeiClock(value = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TAIPEI_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
    hour: "2-digit",
    hourCycle: "h23"
  }).formatToParts(value).reduce((result, part) => {
    result[part.type] = part.value;
    return result;
  }, {});
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    weekday: parts.weekday,
    hour: Number(parts.hour)
  };
}

function trackedStocksFromStatePayload(payload) {
  if (!String(payload?.publicBuild?.profile || "").startsWith("public-pages")) return [];
  const seen = new Set();
  const universe = Array.isArray(payload?.publicResearchUniverse) ? payload.publicResearchUniverse : payload?.holdings;
  return (Array.isArray(universe) ? universe : [])
    .map((row) => ({
      code: String(row?.code || "").trim().toUpperCase(),
      name: String(row?.name || "").trim(),
      suffix: String(row?.suffix || "TW").toUpperCase() === "TWO" ? "TWO" : "TW"
    }))
    .filter((row) => /^\d{4,6}[A-Z]?$/.test(row.code) && !seen.has(row.code) && seen.add(row.code))
    .slice(0, AFTER_CLOSE_MAX_CODES);
}

function loadPublicTrackedStocks(stateCorePath) {
  const candidates = [
    stateCorePath,
    path.join(REPO_ROOT, "data/state_core.json")
  ].filter(Boolean);
  for (const candidate of candidates) {
    const tracked = trackedStocksFromStatePayload(readJsonIfPresent(candidate));
    if (tracked.length) return tracked;
  }
  return [];
}

function afterCloseSnapshotComplete(previous, date, targetCount) {
  if (!previous || previous.asOf !== date || (Array.isArray(previous.errors) && previous.errors.length)) return false;
  return ["quotes", "klines", "institutional", "margin"].every((id) => {
    const domain = previous?.domains?.[id];
    return domain?.asOf === date && Number(domain?.freshCount) >= targetCount;
  });
}

function afterCloseRefreshDue(previous, generatedAt, trackedStocks) {
  if (!trackedStocks.length) return { due: false, reason: "no-public-tracked-universe" };
  const clock = taipeiClock(new Date(generatedAt));
  if (["Sat", "Sun"].includes(clock.weekday)) return { due: false, reason: "weekend", date: clock.date };
  if (clock.hour < AFTER_CLOSE_HOUR) return { due: false, reason: "before-after-close-window", date: clock.date };
  const sameUniverse = previous?.targetCount == null || previous.targetCount === trackedStocks.length;
  const sameDayAttempt = sameUniverse && previous?.attemptedDate === clock.date;
  const previousAttempts = sameDayAttempt ? Math.max(1, Number(previous?.attemptCount) || 1) : 0;
  if (sameDayAttempt && afterCloseSnapshotComplete(previous, clock.date, trackedStocks.length)) {
    return { due: false, reason: "already-complete-today", date: clock.date, attemptCount: previousAttempts };
  }
  if (sameDayAttempt && previousAttempts >= AFTER_CLOSE_MAX_ATTEMPTS) {
    return { due: false, reason: "partial-retry-limit", date: clock.date, attemptCount: previousAttempts };
  }
  return {
    due: true,
    reason: sameDayAttempt ? "partial-after-close-retry" : "after-close-refresh",
    date: clock.date,
    attemptCount: previousAttempts + 1
  };
}

async function mapConcurrent(rows, limit, mapper) {
  const input = Array.isArray(rows) ? rows : [];
  const results = new Array(input.length);
  let cursor = 0;
  async function worker() {
    while (cursor < input.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await mapper(input[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), input.length) }, () => worker()));
  return results;
}

function normalizedProvenance(record, defaults) {
  return sourceCatalog().normalizeProvenance(record, defaults);
}

function officialQuoteCode(row, market) {
  return String(String(market).toUpperCase() === "TPEX" ? row?.SecuritiesCompanyCode : row?.Code || "").trim().toUpperCase();
}

async function fetchOfficialTrackedQuotes(stocks, market, generatedAt, fetchLog) {
  const isTpex = String(market).toUpperCase() === "TPEX";
  // Official membership is authoritative even if a catalogue market tag drifted.
  const marketStocks = stocks;
  if (!marketStocks.length) return {};
  const url = isTpex
    ? "https://www.tpex.org.tw/openapi/v1/tpex_mainboard_quotes"
    : "https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL";
  const label = isTpex ? "TPEx mainboard quotes" : "TWSE STOCK_DAY_ALL";
  const text = await fetchFixedText(url, { source: label, accept: "application/json" }, fetchLog);
  const rows = marketNormalizers().parseOfficialDailyQuoteRows(text, isTpex ? "TPEX" : "TWSE");
  const byCode = new Map(rows.map((row) => [officialQuoteCode(row, isTpex ? "TPEX" : "TWSE"), row]));
  const records = {};
  for (const stock of marketStocks) {
    const row = byCode.get(stock.code);
    if (!row) continue;
    const parsed = marketNormalizers().parseOfficialDailyQuoteRow(row, { ...stock, suffix: isTpex ? "TWO" : "TW" }, isTpex ? "TPEX" : "TWSE", { capturedAt: generatedAt });
    if (!parsed) continue;
    records[stock.code] = normalizedProvenance({
      ...parsed,
      marketSuffix: isTpex ? "TWO" : "TW",
      source: label,
      sourceKind: "official",
      fallbackUsed: false
    }, { sourceTier: "Tier 1", fetchedAt: generatedAt, confidence: "high" });
  }
  if (!Object.keys(records).length) throw new Error(`${label} has no tracked records`);
  return records;
}

async function fetchMisTrackedQuotes(stocks, generatedAt, fetchLog) {
  if (stocks.length > 40) {
    const batches = Array.from({ length: Math.ceil(stocks.length / 40) }, (_, index) => stocks.slice(index * 40, (index + 1) * 40));
    const results = await mapConcurrent(batches, 2, (batch) => fetchMisTrackedQuotes(batch, generatedAt, fetchLog));
    return Object.assign({}, ...results);
  }
  const channels = stocks.map((stock) => `${stock.suffix === "TWO" ? "otc" : "tse"}_${stock.code}.tw`).join("|");
  if (!channels) return {};
  const url = `https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=${channels}&json=1&delay=0&_=${Date.now()}`;
  const text = await fetchFixedText(url, { source: "TWSE MIS tracked batch", accept: "application/json" }, fetchLog);
  const parsed = marketNormalizers().parseTwseMisBatchQuotes(text, stocks, { capturedAt: generatedAt });
  const records = {};
  for (const [code, row] of parsed.entries()) {
    records[code] = normalizedProvenance({
      ...row,
      source: "TWSE MIS tracked batch",
      sourceKind: "official",
      fallbackUsed: false
    }, { sourceTier: "Tier 1", fetchedAt: generatedAt, confidence: "high" });
  }
  if (!Object.keys(records).length) throw new Error("TWSE MIS tracked batch has no tracked records");
  return records;
}

function quoteDate(record) {
  return String(record?.asOf || record?.sourceDate || "").slice(0, 10);
}

function positiveQuotePrice(record) {
  const value = numberValue(record?.price);
  return value !== null && value > 0 ? value : null;
}

function misQuoteCanRepresentClose(record) {
  if (positiveQuotePrice(record) === null) return false;
  const basis = String(record?.priceBasis || "").toLowerCase();
  return basis !== "ask" && basis !== "bid";
}

function mergeOfficialCloseWithMis(table, mis) {
  const selected = {
    ...(mis || {}),
    ...table,
    source: table.source,
    sourceKind: table.sourceKind || "official",
    sourceTier: table.sourceTier || "Tier 1",
    sourceDate: table.sourceDate || table.asOf,
    asOf: table.asOf || table.sourceDate,
    fetchedAt: table.fetchedAt,
    capturedAt: table.capturedAt || table.fetchedAt,
    fallbackUsed: false,
    confidence: table.confidence || "high",
    priceBasis: "official-close",
    priceBasisLabel: "官方日表收盤價",
    intradayCrossCheck: mis ? {
      source: mis.source || "TWSE MIS tracked batch",
      asOf: mis.asOf || mis.sourceDate || null,
      sourceTime: mis.sourceTime || null,
      price: numberValue(mis.price),
      priceBasis: mis.priceBasis || null
    } : null
  };
  delete selected.sourceConflict;
  delete selected.crossCheck;
  return selected;
}

export function selectLatestTrackedQuotes(tableQuotes, misQuotes, errors = []) {
  const selected = {};
  const codes = new Set([...Object.keys(tableQuotes || {}), ...Object.keys(misQuotes || {})]);
  for (const code of codes) {
    const table = tableQuotes?.[code] || null;
    const mis = misQuotes?.[code] || null;
    const tablePrice = positiveQuotePrice(table);
    const misPriceRaw = numberValue(mis?.price);
    const tableUsable = Boolean(table && tablePrice !== null);
    const misUsableAsClose = Boolean(mis && misQuoteCanRepresentClose(mis));
    const tableAsOf = quoteDate(table);
    const misAsOf = quoteDate(mis);
    let conflict = null;
    if (table && mis && tableAsOf && tableAsOf === misAsOf && tablePrice !== null && misPriceRaw !== null) {
      if (Math.abs(tablePrice - misPriceRaw) / Math.max(1, Math.abs(tablePrice)) > 0.01) {
        errors.push(`${code} 收盤待複核：官方日表 ${tablePrice} vs MIS ${misPriceRaw}`);
        conflict = { tablePrice, misPrice: misPriceRaw, asOf: tableAsOf, sources: [table.source, mis.source], selected: "official-close" };
      }
    }

    if (tableUsable && (!mis || tableAsOf >= misAsOf || !misUsableAsClose)) {
      selected[code] = mergeOfficialCloseWithMis(table, mis);
    } else if (misUsableAsClose && (!tableUsable || misAsOf > tableAsOf)) {
      selected[code] = {
        ...mis,
        fallbackUsed: true,
        confidence: mis.confidence === "low" ? "low" : "medium",
        verificationStatus: "awaiting-official-close",
        verificationNote: table ? `官方日表 ${tableAsOf || "日期待補"} 落後 MIS ${misAsOf || "日期待補"}` : "官方日表缺值；暫用 MIS 成交價"
      };
    } else if (tableUsable) {
      selected[code] = mergeOfficialCloseWithMis(table, mis);
    } else {
      const reason = mis
        ? `MIS 僅有${mis.priceBasisLabel || mis.priceBasis || "非成交"} ${misPriceRaw ?? "缺值"}`
        : "官方日表與 MIS 均缺值";
      errors.push(`${code} 收盤缺口：${reason}，未寫入正式 close`);
      continue;
    }

    if (selected[code] && table?.marketSuffix) selected[code] = { ...selected[code], marketSuffix: table.marketSuffix };
    if (conflict) selected[code] = { ...selected[code], sourceConflict: true, crossCheck: conflict, confidence: "low" };
  }
  return selected;
}

function mergeKlineRows(previousRows, incomingRows, limit = 140) {
  const byDate = new Map();
  for (const row of [...(Array.isArray(previousRows) ? previousRows : []), ...(Array.isArray(incomingRows) ? incomingRows : [])]) {
    if (!row?.date || numberValue(row.close) === null) continue;
    byDate.set(String(row.date), row);
  }
  return [...byDate.values()].sort((left, right) => String(left.date).localeCompare(String(right.date))).slice(-limit);
}

export function officialQuoteAsKline(quote, generatedAt) {
  const close = positiveQuotePrice(quote);
  const basis = String(quote?.priceBasis || "").toLowerCase();
  if (!quote?.asOf || close === null || basis === "ask" || basis === "bid") return null;
  return normalizedProvenance({
    date: quote.asOf,
    open: numberValue(quote.open) ?? close,
    high: numberValue(quote.high) ?? close,
    low: numberValue(quote.low) ?? close,
    close,
    volume: numberValue(quote.volume) ?? 0,
    turnover: numberValue(quote.turnover),
    source: quote.source,
    sourceTier: quote.sourceTier,
    asOf: quote.asOf,
    fetchedAt: generatedAt,
    fallbackUsed: quote.fallbackUsed === true,
    confidence: quote.confidence || "high",
    sourceConflict: quote.sourceConflict === true
  }, {});
}

async function fetchTrackedKlines(stock, officialQuote, previousRows, generatedAt, fetchLog, errors) {
  previousRows = globalThis.TwStockKlineSnapshotCodec.decode(previousRows);
  // Keep the full history. Reuse recent history and append official bars; backfill gaps.
  const lastDate = previousRows.at(-1)?.date;
  const gapDays = (Date.parse(officialQuote?.asOf || "") - Date.parse(lastDate || "")) / 86400000;
  if (previousRows.length >= 100 && gapDays >= 0 && gapDays <= 4) {
    const officialBar = officialQuoteAsKline(officialQuote, generatedAt);
    return { rows: mergeKlineRows(previousRows, officialBar ? [officialBar] : []), fresh: Boolean(officialBar) };
  }
  let rows = [];
  let fetched = false;
  try {
    const symbol = `${stock.code}.${stock.suffix}`;
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=${AFTER_CLOSE_HISTORY_RANGE}`;
    const text = await fetchFixedText(url, { source: `Yahoo history ${symbol}`, accept: "application/json" }, fetchLog);
    rows = marketNormalizers().parseYahooKlines(text, stock).map((row) => normalizedProvenance(row, {
      sourceTier: "Tier 2",
      fetchedAt: generatedAt,
      fallbackUsed: true,
      confidence: "medium"
    }));
    fetched = rows.length > 0;
    if (officialQuote?.asOf) rows = rows.filter((row) => String(row.date || "") <= String(officialQuote.asOf));
  } catch (error) {
    errors.push(`${stock.code} 日線：${cleanError(error)}`);
    rows = Array.isArray(previousRows) ? previousRows : [];
  }
  const officialBar = officialQuoteAsKline(officialQuote, generatedAt);
  if (officialBar) {
    const sameDay = rows.find((row) => row.date === officialBar.date);
    const yahooClose = numberValue(sameDay?.close);
    if (yahooClose !== null && Math.abs(yahooClose - officialBar.close) / Math.max(1, Math.abs(officialBar.close)) > 0.01) {
      errors.push(`${stock.code} 收盤待複核：官方 ${officialBar.close} vs Yahoo ${yahooClose}`);
    }
    rows = mergeKlineRows(rows.filter((row) => row.date !== officialBar.date), [officialBar]);
  }
  return { rows, fresh: fetched || Boolean(officialBar) };
}

function trackedRecordMap(rows, trackedCodes, generatedAt, defaults = {}) {
  const records = {};
  for (const row of Array.isArray(rows) ? rows : []) {
    const code = String(row?.code || "").trim().toUpperCase();
    if (!trackedCodes.has(code)) continue;
    records[code] = normalizedProvenance(row, { fetchedAt: generatedAt, ...defaults });
  }
  return records;
}

async function fetchTrackedInstitutional(stocks, date, generatedAt, fetchLog, errors) {
  const trackedCodes = new Set(stocks.map((row) => row.code));
  const dateCompact = date.replaceAll("-", "");
  const hasTwse = stocks.some((row) => row.suffix === "TW");
  const hasTpex = stocks.some((row) => row.suffix === "TWO");
  const [twse, tpex] = await Promise.allSettled([
    hasTwse
      ? fetchFixedText(`https://www.twse.com.tw/rwd/zh/fund/T86?response=json&date=${dateCompact}&selectType=ALLBUT0999`, { source: "TWSE T86", accept: "application/json" }, fetchLog)
        .then((text) => chipNormalizers().parseAllInstitutionalTwse(text))
      : Promise.resolve([]),
    hasTpex
      ? fetchFixedText("https://www.tpex.org.tw/openapi/v1/tpex_3insti_daily_trading", { source: "TPEx institutional", accept: "application/json" }, fetchLog)
        .then((text) => chipNormalizers().parseAllInstitutionalTpex(text))
        .catch(async () => {
          const text = await fetchFixedText("https://www.tpex.org.tw/www/zh-tw/insti/dailyTrade", {
            source: "TPEx institutional official report fallback", method: "POST", contentType: "application/x-www-form-urlencoded",
            body: new URLSearchParams({ response: "json", type: "Daily", sect: "EW", date: date.replaceAll("-", "/") }).toString()
          }, fetchLog);
          return chipNormalizers().parseAllInstitutionalTpex(text).map((row) => ({ ...row, fallbackUsed: true }));
        })
      : Promise.resolve([])
  ]);
  if (twse.status === "rejected") errors.push(`TWSE T86：${cleanError(twse.reason)}`);
  if (tpex.status === "rejected") errors.push(`TPEx 法人：${cleanError(tpex.reason)}`);
  return trackedRecordMap([
    ...(twse.status === "fulfilled" ? twse.value : []),
    ...(tpex.status === "fulfilled" ? tpex.value : [])
  ], trackedCodes, generatedAt, { sourceTier: "Tier 1", fallbackUsed: false, confidence: "high" });
}

async function fetchTrackedMargin(stocks, officialQuotes, generatedAt, fetchLog, errors) {
  const hasTwse = stocks.some((row) => row.suffix === "TW");
  const hasTpex = stocks.some((row) => row.suffix === "TWO");
  let tpexFallbackUsed = false;
  const [twse, tpex] = await Promise.allSettled([
    hasTwse
      ? fetchFixedText("https://openapi.twse.com.tw/v1/exchangeReport/MI_MARGN", { source: "TWSE MI_MARGN", accept: "application/json" }, fetchLog).then(JSON.parse)
      : Promise.resolve([]),
    hasTpex
      ? fetchFixedText("https://www.tpex.org.tw/openapi/v1/tpex_mainboard_margin_balance", { source: "TPEx margin balance", accept: "application/json" }, fetchLog).then(JSON.parse)
        .catch(async () => {
          const date = Object.values(officialQuotes).map((row) => row.asOf).filter(Boolean).sort().at(-1);
          if (!date) throw new Error("TPEx margin fallback requires an official trading date");
          const text = await fetchFixedText("https://www.tpex.org.tw/www/zh-tw/margin/balance", {
            source: "TPEx margin official report fallback", method: "POST", contentType: "application/x-www-form-urlencoded",
            body: new URLSearchParams({ response: "json", date: date.replaceAll("-", "") }).toString()
          }, fetchLog);
          tpexFallbackUsed = true;
          return JSON.parse(text);
        })
      : Promise.resolve([])
  ]);
  if (twse.status === "rejected") errors.push(`TWSE 資券：${cleanError(twse.reason)}`);
  if (tpex.status === "rejected") errors.push(`TPEx 資券：${cleanError(tpex.reason)}`);
  const records = {};
  for (const stock of stocks) {
    try {
      const payload = stock.suffix === "TWO"
        ? (tpex.status === "fulfilled" ? tpex.value : null)
        : (twse.status === "fulfilled" ? twse.value : null);
      if (!payload) continue;
      const parsed = stock.suffix === "TWO"
        ? chipNormalizers().parseMarginTpex(payload, stock.code)
        : chipNormalizers().parseMarginTwse(payload, stock.code);
      if (parsed) records[stock.code] = normalizedProvenance({ ...parsed, fallbackUsed: stock.suffix === "TWO" && tpexFallbackUsed }, {
        sourceTier: "Tier 1",
        asOf: officialQuotes?.[stock.code]?.asOf || null,
        fetchedAt: generatedAt,
        fallbackUsed: false,
        confidence: "high"
      });
    } catch (error) {
      errors.push(`${stock.code} 資券：${cleanError(error)}`);
    }
  }
  return records;
}

function domainPayload(id, records, generatedAt, defaults = {}) {
  const values = Object.values(records || {}).flatMap((row) => Array.isArray(row) ? row : [row]);
  const dates = values.map((row) => normalizedProvenance(row, {}).asOf).filter(Boolean).sort();
  return {
    schemaVersion: 2,
    id,
    asOf: dates.at(-1) || defaults.asOf || null,
    fetchedAt: generatedAt,
    source: defaults.source || "",
    sourceTier: defaults.sourceTier || "",
    fallbackUsed: defaults.fallbackUsed ?? false,
    confidence: defaults.confidence || (values.length ? "medium-high" : "low"),
    freshCount: Math.max(0, Number(defaults.freshCount) || 0),
    count: Object.keys(records || {}).length,
    records: records || {}
  };
}

function domainRecordDate(record) {
  const row = Array.isArray(record) ? record.at(-1) : record;
  return String(row?.asOf || row?.sourceDate || row?.date || "").slice(0, 10);
}

export function marketCoverageForDomain(records, stocks, expectedAsOf, options = {}) {
  const sourceRecords = records && typeof records === "object" && !Array.isArray(records) ? records : {};
  const eligibleStocks = (Array.isArray(stocks) ? stocks : []).filter((stock) => {
    if (options.fourDigitOnly === true && !/^\d{4}$/.test(String(stock?.code || ""))) return false;
    return Boolean(stock?.code);
  });
  return Object.fromEntries([
    ["TW", "TWSE"],
    ["TWO", "TPEx"]
  ].map(([suffix, label]) => {
    const targets = eligibleStocks.filter((stock) => (stock.suffix === "TWO" ? "TWO" : "TW") === suffix);
    const rows = targets.map((stock) => sourceRecords[stock.code]).filter(Boolean);
    const dates = rows.map(domainRecordDate).filter(Boolean).sort();
    const freshCount = rows.filter((record) => domainRecordDate(record) === expectedAsOf).length;
    return [suffix, {
      id: suffix,
      label,
      asOf: dates.at(-1) || null,
      expectedAsOf: expectedAsOf || null,
      count: rows.length,
      freshCount,
      targetCount: targets.length,
      missingCount: Math.max(0, targets.length - rows.length),
      staleCount: Math.max(0, rows.length - freshCount)
    }];
  }));
}

function previousDomainRecords(previous, id) {
  const value = previous?.domains?.[id]?.records;
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

async function fetchTrackedFundamentals(stocks, date, generatedAt, fetchLog, errors) {
  const trackedCodes = stocks.map((stock) => stock.code);
  const valuations = {}, revenue = {};
  const rocDate = `${Number(date.slice(0, 4)) - 1911}/${date.slice(5, 7)}/${date.slice(8, 10)}`;
  const valuationsSources = [
    { url: `https://www.twse.com.tw/exchangeReport/BWIBBU_d?response=json&date=${date.replaceAll("-", "")}&selectType=ALL`, label: "TWSE 官方估值", parse: marketNormalizers().parseTwseValuations },
    { url: `https://www.tpex.org.tw/web/stock/aftertrading/peratio_analysis/pera_result.php?l=zh-tw&o=json&d=${encodeURIComponent(rocDate)}`, label: "TPEx 官方估值", parse: marketNormalizers().parseTpexValuations }
  ];
  await Promise.all(valuationsSources.map(async (source) => {
    try {
      const text = await fetchFixedText(source.url, { source: source.label, accept: "application/json" }, fetchLog);
      const parsed = source.parse(text, { trackedCodes, fetchedAt: generatedAt });
      for (const [code, row] of Object.entries(parsed.records)) valuations[code] = normalizedProvenance({ ...row, source: source.label, sourceUrl: source.url }, { sourceTier: "Tier 1", fallbackUsed: false, confidence: "high" });
    } catch (error) { errors.push(`${source.label}：${cleanError(error)}`); }
  }));
  const sources = [
    { market: "listed", label: "MOPS t187ap05_L 月營收 CSV", url: "https://mopsfin.twse.com.tw/opendata/t187ap05_L.csv" },
    { market: "otc", label: "MOPS t187ap05_O 月營收 CSV", url: "https://mopsfin.twse.com.tw/opendata/t187ap05_O.csv" }
  ];
  const tracked = new Set(trackedCodes);
  await Promise.all(sources.map(async (source) => {
    try {
      const text = await fetchFixedText(source.url, { source: source.label, accept: "text/csv" }, fetchLog);
      const parsed = globalThis.TwStockFundamentalDataNormalizers.parseMonthlyRevenueCsv(text, source, generatedAt);
      for (const item of parsed) if (tracked.has(item.code)) revenue[item.code] = normalizedProvenance(item.row, { asOf: item.row.sourceDate || null, sourceTier: "Tier 1", confidence: "high" });
    } catch (error) { errors.push(`${source.label}：${cleanError(error)}`); }
  }));
  return { valuations, revenue };
}

function latestDomainAsOf(domains, previousAsOf = null) {
  return Object.values(domains || {})
    .map((domain) => String(domain?.asOf || "").trim())
    .filter(Boolean)
    .sort()
    .at(-1) || previousAsOf || null;
}

async function buildAfterCloseSnapshot(previous, generatedAt, fetchLog, options = {}) {
  let stocks = loadPublicTrackedStocks(options.stateCorePath);
  const scheduled = afterCloseRefreshDue(previous, generatedAt, stocks);
  const due = options.force === true && stocks.length
    ? {
      due: true,
      reason: "forced-after-close-validation",
      date: taipeiClock(new Date(generatedAt)).date,
      attemptCount: previous?.attemptedDate === taipeiClock(new Date(generatedAt)).date
        ? Math.max(1, Number(previous?.attemptCount) || 1) + 1
        : 1
    }
    : scheduled;
  if (!due.due) return { snapshot: previous || null, fresh: false, reason: due.reason, errors: [] };

  const errors = [];
  const [twseQuotes, tpexQuotes, misQuotes] = await Promise.allSettled([
    fetchOfficialTrackedQuotes(stocks, "TWSE", generatedAt, fetchLog),
    fetchOfficialTrackedQuotes(stocks, "TPEX", generatedAt, fetchLog),
    fetchMisTrackedQuotes(stocks, generatedAt, fetchLog)
  ]);
  if (twseQuotes.status === "rejected") errors.push(`TWSE 收盤：${cleanError(twseQuotes.reason)}`);
  if (tpexQuotes.status === "rejected") errors.push(`TPEx 收盤：${cleanError(tpexQuotes.reason)}`);
  if (misQuotes.status === "rejected") errors.push(`TWSE MIS 批次：${cleanError(misQuotes.reason)}`);
  const tableQuotes = {
    ...(twseQuotes.status === "fulfilled" ? twseQuotes.value : {}),
    ...(tpexQuotes.status === "fulfilled" ? tpexQuotes.value : {})
  };
  const freshQuotes = selectLatestTrackedQuotes(
    tableQuotes,
    misQuotes.status === "fulfilled" ? misQuotes.value : {},
    errors
  );
  stocks = stocks.map((stock) => ({ ...stock, suffix: tableQuotes[stock.code]?.marketSuffix || stock.suffix }));
  const quotes = { ...previousDomainRecords(previous, "quotes"), ...freshQuotes };
  const previousKlines = previousDomainRecords(previous, "klines");
  const klineRows = await mapConcurrent(stocks, AFTER_CLOSE_CONCURRENCY, async (stock) => {
    const result = await fetchTrackedKlines(stock, freshQuotes[stock.code] || quotes[stock.code], previousKlines[stock.code], generatedAt, fetchLog, errors);
    return [stock.code, result];
  });
  const freshKlineCount = klineRows.filter(([, result]) => result.fresh).length;
  const klines = {
    ...previousKlines,
    ...Object.fromEntries(klineRows.filter(([, result]) => result.rows.length).map(([code, result]) => [code, result.rows]))
  };
  const quoteDates = Object.values(freshQuotes).map((row) => row?.asOf).filter(Boolean).sort();
  const institutionalDate = quoteDates.at(-1) || due.date;
  const [institutionalResult, marginResult, fundamentalResult] = await Promise.allSettled([
    fetchTrackedInstitutional(stocks, institutionalDate, generatedAt, fetchLog, errors),
    fetchTrackedMargin(stocks, freshQuotes, generatedAt, fetchLog, errors),
    fetchTrackedFundamentals(stocks, institutionalDate, generatedAt, fetchLog, errors)
  ]);
  if (institutionalResult.status === "rejected") errors.push(`法人摘要：${cleanError(institutionalResult.reason)}`);
  if (marginResult.status === "rejected") errors.push(`資券摘要：${cleanError(marginResult.reason)}`);
  const institutional = {
    ...previousDomainRecords(previous, "institutional"),
    ...(institutionalResult.status === "fulfilled" ? institutionalResult.value : {})
  };
  const margin = {
    ...previousDomainRecords(previous, "margin"),
    ...(marginResult.status === "fulfilled" ? marginResult.value : {})
  };
  const freshQuoteCount = Object.keys(freshQuotes).length;
  const freshInstitutionalCount = institutionalResult.status === "fulfilled" ? Object.keys(institutionalResult.value).length : 0;
  const freshMarginCount = marginResult.status === "fulfilled" ? Object.keys(marginResult.value).length : 0;
  const fundamental = fundamentalResult.status === "fulfilled" ? fundamentalResult.value : { valuations: {}, revenue: {} };
  if (fundamentalResult.status === "rejected") errors.push(`基本面：${cleanError(fundamentalResult.reason)}`);
  const domains = {
    quotes: domainPayload("quotes", quotes, generatedAt, {
      source: "TWSE / TPEx official close tables + TWSE MIS tracked batch",
      sourceTier: "Tier 1",
      fallbackUsed: freshQuoteCount < stocks.length,
      confidence: freshQuoteCount === stocks.length ? "high" : "low",
      freshCount: freshQuoteCount
    }),
    klines: domainPayload("klines", klines, generatedAt, { source: "TWSE / TPEx official close + Yahoo 6mo history", sourceTier: "Tier 1 + Tier 2", fallbackUsed: true, confidence: freshKlineCount === stocks.length ? "medium-high" : "low", freshCount: freshKlineCount }),
    institutional: domainPayload("institutional", institutional, generatedAt, { source: "TWSE T86 + TPEx institutional", sourceTier: "Tier 1", fallbackUsed: freshInstitutionalCount < stocks.length, confidence: freshInstitutionalCount === stocks.length ? "high" : "low", freshCount: freshInstitutionalCount }),
    margin: domainPayload("margin", margin, generatedAt, { source: "TWSE MI_MARGN + TPEx margin balance", sourceTier: "Tier 1", fallbackUsed: freshMarginCount < stocks.length, confidence: freshMarginCount === stocks.length ? "high" : "low", freshCount: freshMarginCount })
  };
  for (const id of ["valuations", "revenue"]) {
    const records = { ...previousDomainRecords(previous, id), ...fundamental[id] };
    domains[id] = domainPayload(id, records, generatedAt, { source: id === "revenue" ? "MOPS monthly revenue" : "TWSE / TPEx official valuation", sourceTier: "Tier 1", fallbackUsed: !Object.keys(fundamental[id]).length, freshCount: Object.keys(fundamental[id]).length });
  }
  // Count dates, not successful HTTP fetches. A source may still serve yesterday's table.
  for (const id of ["quotes", "klines", "institutional", "margin", "valuations"]) {
    const domain = domains[id];
    domain.freshCount = Object.values(domain.records).filter((record) => {
      return domainRecordDate(record) === institutionalDate;
    }).length;
    domain.expectedAsOf = institutionalDate;
    domain.targetCount = id === "valuations" ? stocks.filter((stock) => /^\d{4}$/.test(stock.code)).length : stocks.length;
    domain.marketCoverage = marketCoverageForDomain(domain.records, stocks, institutionalDate, { fourDigitOnly: id === "valuations" });
    domain.fallbackUsed = domain.fallbackUsed || domain.freshCount < domain.targetCount;
  }
  domains.revenue.targetCount = stocks.filter((stock) => /^\d{4}$/.test(stock.code)).length;
  domains.revenue.period = Object.values(domains.revenue.records).map((row) => row.yearMonth).filter(Boolean).sort().at(-1) || null;
  domains.klines.records = Object.fromEntries(Object.entries(klines).map(([code, rows]) => [code, globalThis.TwStockKlineSnapshotCodec.encode(globalThis.TwStockKlineSnapshotCodec.decode(rows))]));
  const fresh = [freshQuoteCount, freshKlineCount, freshInstitutionalCount, freshMarginCount].some((count) => count > 0);
  const asOf = latestDomainAsOf(Object.fromEntries(["quotes", "klines", "institutional", "margin"].map((key) => [key, domains[key]])), previous?.asOf);
  return {
    fresh,
    reason: due.reason,
    errors,
    snapshot: {
      schemaVersion: 2,
      generatedAt,
      attemptedDate: due.date,
      attemptCount: due.attemptCount || 1,
      asOf,
      targetCount: stocks.length,
      universe: stocks,
      delivery: {
        mode: "github-actions-sanitized-after-close",
        generatedAt,
        schedule: "weekdays after 15:00 Asia/Taipei; retry partial domains up to four attempts",
        privacy: "public research catalogue; no private membership, cost basis, alerts, or private research"
      },
      domains,
      errors: uniqueStrings(errors).slice(-24)
    }
  };
}

function readJsonIfPresent(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (_) {
    return null;
  }
}

function snapshotTimestamp(payload) {
  return Date.parse(payload?.delivery?.generatedAt || payload?.marketDashboardCache?.fetchedAt || "") || 0;
}

function validSnapshotPayload(payload) {
  const cache = payload?.marketDashboardCache;
  return Boolean(payload && typeof payload === "object" && cache && typeof cache === "object");
}

function validAfterCloseSnapshot(snapshot) {
  return Boolean(snapshot && typeof snapshot === "object" && snapshot.schemaVersion === 2 && snapshot.domains && typeof snapshot.domains === "object");
}

function afterCloseSnapshotCoverage(snapshot) {
  return ["quotes", "klines", "institutional", "margin"].reduce((sum, id) => {
    const domain = snapshot?.domains?.[id];
    const count = Number(domain?.count);
    return sum + (Number.isFinite(count) ? count : Object.keys(domain?.records || {}).length);
  }, 0);
}

function selectBestAfterCloseSnapshot(candidates) {
  return candidates
    .map((payload) => payload?.afterCloseSnapshot)
    .filter(validAfterCloseSnapshot)
    .sort((left, right) => {
      const dateDifference = (Date.parse(`${right.asOf || ""}T00:00:00Z`) || 0) - (Date.parse(`${left.asOf || ""}T00:00:00Z`) || 0);
      if (dateDifference) return dateDifference;
      const coverageDifference = afterCloseSnapshotCoverage(right) - afterCloseSnapshotCoverage(left);
      if (coverageDifference) return coverageDifference;
      return (Date.parse(right.generatedAt || right.delivery?.generatedAt || "") || 0) - (Date.parse(left.generatedAt || left.delivery?.generatedAt || "") || 0);
    })[0] || null;
}

async function loadPreviousSnapshot(outputPath, remoteFallback, fetchLog) {
  const candidates = [
    readJsonIfPresent(outputPath),
    readJsonIfPresent(path.join(REPO_ROOT, "data/live_market.json"))
  ].filter(validSnapshotPayload);
  const state = readJsonIfPresent(path.join(REPO_ROOT, "data/state_core.json"));
  if (state?.marketDashboardCache) {
    candidates.push({ schemaVersion: 1, delivery: { mode: "bundled-fallback", generatedAt: state.marketDashboardCache.fetchedAt || state.savedAt || null }, marketDashboardCache: state.marketDashboardCache });
  }
  if (remoteFallback) {
    try {
      const text = await fetchFixedText(DEPLOYED_SNAPSHOT_URL, { source: "deployed snapshot", accept: "application/json" }, fetchLog);
      const remote = JSON.parse(text);
      if (validSnapshotPayload(remote)) candidates.push(remote);
    } catch (_) {}
  }
  const marketPayload = candidates.sort((left, right) => snapshotTimestamp(right) - snapshotTimestamp(left))[0]
    || { schemaVersion: 1, delivery: {}, marketDashboardCache: {} };
  const afterCloseSnapshot = selectBestAfterCloseSnapshot(candidates);
  return afterCloseSnapshot ? { ...marketPayload, afterCloseSnapshot } : marketPayload;
}

function previousGlobal(cache, key) {
  return Array.isArray(cache?.global) ? cache.global.find((item) => item?.key === key) || null : null;
}

function writeJsonAtomic(filePath, payload) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tempPath, `${JSON.stringify(payload)}\n`, { encoding: "utf8", mode: 0o644, flag: "wx" });
  fs.renameSync(tempPath, filePath);
}

function sha256Json(value) {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

// 超過網頁讀取上限時，先從最舊的日線刪起，不讓舊版工具的行情檔擋住整個網站部署
function fitSnapshot(payload, limit) {
  const fits = () => Buffer.byteLength(JSON.stringify(payload), "utf8") <= limit;
  const records = payload.afterCloseSnapshot?.domains?.klines?.records || {};
  for (const keep of [100, 80, 60]) {
    if (fits()) return true;
    for (const record of Object.values(records)) if (Array.isArray(record?.rows)) record.rows = record.rows.slice(-keep);
  }
  return fits();
}

async function buildSnapshot(args) {
  const generatedAt = new Date().toISOString();
  const fetchLog = [];
  const errors = [];
  const freshSources = [];
  const previousPayload = await loadPreviousSnapshot(args.output, args.remoteFallback, fetchLog);
  const previous = previousPayload.marketDashboardCache || {};

  const [marketResults, afterCloseResult] = await Promise.all([
    Promise.all([
      buildTaiwan(previous.taiwan, generatedAt, fetchLog, errors, freshSources),
      buildTaifex(previous.taifexNight, generatedAt, fetchLog, errors, freshSources),
      ...GLOBAL_INDICES.map((config) => buildGlobalIndex(config, previousGlobal(previous, config.key), generatedAt, fetchLog, errors, freshSources))
    ]),
    buildAfterCloseSnapshot(previousPayload.afterCloseSnapshot, generatedAt, fetchLog, {
      force: args.forceAfterClose,
      stateCorePath: path.join(path.dirname(args.output), "state_core.json")
    })
  ]);
  const [taiwanResult, taifexResult, ...globalResults] = marketResults;
  if (afterCloseResult.fresh) freshSources.push("sanitized after-close");
  if (afterCloseResult.errors.length) errors.push(`盤後個股快照：${afterCloseResult.errors.length} 項待複核`);

  const global = globalResults.map((result) => result.snapshot).filter(Boolean);
  const fresh = [taiwanResult, taifexResult, ...globalResults].some((result) => result.fresh);
  const hasData = Boolean(taiwanResult.snapshot || taifexResult.snapshot || global.length);
  if (!hasData) throw new Error("No fresh or previous market snapshot is available");
  const marketDashboardCache = {
    ts: fresh ? Date.now() : Number(previous.ts) || 0,
    fetchedAt: fresh ? generatedAt : previous.fetchedAt || null,
    taiwan: taiwanResult.snapshot || null,
    taifexNight: taifexResult.snapshot || null,
    global,
    errors: uniqueStrings(errors).slice(-8),
    delivery: {
      mode: "github-actions-delayed-snapshot",
      generatedAt,
      scheduleMinutes: SCHEDULE_MINUTES,
      freshSources: uniqueStrings(freshSources),
      note: "公開網站使用 GitHub Actions 定時快照；排程與上游來源可能延遲，非逐筆即時行情。"
    }
  };
  const payload = {
    schemaVersion: 2,
    delivery: marketDashboardCache.delivery,
    marketDashboardCache,
    afterCloseSnapshot: afterCloseResult.snapshot,
    fetchLog
  };
  if (!fitSnapshot(payload, MAX_RESPONSE_BYTES)) {
    throw new Error("Published snapshot exceeds the Web client's 8 MiB limit; previous artifact preserved");
  }
  writeJsonAtomic(args.output, payload);
  const relativeSnapshot = `data/${path.basename(args.output)}`;
  writeJsonAtomic(path.join(path.dirname(args.output), "snapshot-manifest.json"), {
    schemaVersion: 2,
    generatedAt,
    asOf: marketDashboardCache.fetchedAt || null,
    mode: marketDashboardCache.delivery.mode,
    stale: !fresh,
    fallback: Boolean(marketDashboardCache.delivery.freshSources.length === 0 || errors.length),
    parts: [
      {
        id: "market",
        path: relativeSnapshot,
        sha256: sha256Json(payload),
        generatedAt,
        asOf: marketDashboardCache.fetchedAt || null,
        stale: !fresh,
        fallback: Boolean(errors.length || !fresh)
      },
      {
        id: "after-close",
        path: relativeSnapshot,
        sha256: sha256Json(afterCloseResult.snapshot || null),
        generatedAt,
        asOf: afterCloseResult.snapshot?.asOf || null,
        stale: !afterCloseResult.fresh,
        fallback: !afterCloseResult.fresh || afterCloseResult.errors.length > 0
      }
    ],
    errors: uniqueStrings([...errors, ...afterCloseResult.errors]).slice(-24),
    note: "generatedAt 是快照產生時間；asOf 是資料時間，兩者不可混用。"
  });
  return {
    ok: true,
    output: args.output,
    generatedAt,
    fresh,
    freshSources: marketDashboardCache.delivery.freshSources,
    afterClose: {
      fresh: afterCloseResult.fresh,
      reason: afterCloseResult.reason,
      asOf: afterCloseResult.snapshot?.asOf || null,
      targetCount: afterCloseResult.snapshot?.targetCount || 0,
      counts: Object.fromEntries(Object.entries(afterCloseResult.snapshot?.domains || {}).map(([id, domain]) => [id, domain.count || 0]))
    },
    errors: marketDashboardCache.errors,
    fetches: fetchLog.map(({ source, host, status, bytes, durationMs, ok }) => ({ source, host, status, bytes, durationMs, ok }))
  };
}

function selfTest() {
  const generatedAt = "2026-07-13T13:30:00.000Z";
  const yahoo = parseYahooChart({ chart: { result: [{ meta: { regularMarketPrice: 100, chartPreviousClose: 98, regularMarketTime: 1783949400, exchangeTimezoneName: US_TIME_ZONE }, timestamp: [1783949400], indicators: { quote: [{ close: [100], open: [99] }] } }] } }, GLOBAL_INDICES[0], generatedAt);
  const twse = parseTwseMis({ msgArray: [{ ch: "t00.tw", z: "45380.52", y: "45354.61", o: "45500.32", h: "46330.91", l: "45272.90", d: "20260713", t: "13:33:00", tlong: "1783920780000" }] }, null, generatedAt);
  const cmoney = parseCmoneyTxf(`<script type="application/ld+json">[{"@graph":[{"@type":"WebPage","dateModified":"2026-07-13T05:00:00Z"},{"@type":"Corporation","tickerSymbol":"TXF1","additionalProperty":[{"name":"成交","value":"45659.00"},{"name":"昨收","value":45565},{"name":"漲跌","value":"94.00"},{"name":"漲跌幅","value":"0.21"},{"name":"總量","value":"12855.00"}]}]}]</script>`, generatedAt);
  const cboe = parseCboeQuote({ data: { current_price: 526.37, price_change: 1.5, price_change_percent: 0.285, last_trade_time: "2026-07-13T09:30:00" } }, GLOBAL_INDICES[0], null, generatedAt);
  const publicStocks = trackedStocksFromStatePayload({
    publicBuild: { profile: "public-pages-hardened-v3" },
    holdings: [{ code: "2330", suffix: "TW", name: "台積電" }, { code: "6640", suffix: "TWO", name: "均華" }]
  });
  const afterCloseDue = afterCloseRefreshDue(null, "2026-08-21T07:10:00.000Z", publicStocks);
  const completeDomains = Object.fromEntries(["quotes", "klines", "institutional", "margin"].map((id) => [id, { asOf: "2026-08-21", freshCount: 2 }]));
  const afterCloseDone = afterCloseRefreshDue({ attemptedDate: "2026-08-21", attemptCount: 1, asOf: "2026-08-21", domains: completeDomains, errors: [] }, "2026-08-21T07:22:00.000Z", publicStocks);
  const afterClosePartialRetry = afterCloseRefreshDue({ attemptedDate: "2026-08-21", attemptCount: 1, asOf: "2026-08-21", domains: { ...completeDomains, institutional: { asOf: "2026-08-20", freshCount: 0 } }, errors: ["T86 pending"] }, "2026-08-21T07:22:00.000Z", publicStocks);
  const afterCloseRetryLimit = afterCloseRefreshDue({ attemptedDate: "2026-08-21", attemptCount: 4, asOf: "2026-08-20", domains: {}, errors: ["pending"] }, "2026-08-21T07:22:00.000Z", publicStocks);
  const afterCloseAsOf = latestDomainAsOf({ quotes: { asOf: "2026-05-12" }, klines: { asOf: "2026-08-21" } });
  const selectedQuote = selectLatestTrackedQuotes(
    { "2330": { code: "2330", price: 100, asOf: "2026-08-20" } },
    { "2330": { code: "2330", price: 105, asOf: "2026-08-21" } }
  )["2330"];
  const selectedAfterClose = selectBestAfterCloseSnapshot([
    {
      delivery: { generatedAt: "2026-08-21T07:20:00.000Z" },
      afterCloseSnapshot: { schemaVersion: 2, generatedAt: "2026-08-21T07:20:00.000Z", asOf: "2026-05-12", domains: { quotes: { count: 2, records: {} } } }
    },
    {
      delivery: { generatedAt: "2026-08-20T07:20:00.000Z" },
      afterCloseSnapshot: { schemaVersion: 2, generatedAt: "2026-08-20T07:20:00.000Z", asOf: "2026-08-20", domains: { quotes: { count: 16, records: {} }, klines: { count: 16, records: {} }, institutional: { count: 16, records: {} }, margin: { count: 16, records: {} } } }
    }
  ]);
  const large = { afterCloseSnapshot: { domains: { klines: { records: { 2330: { rows: Array.from({ length: 130 }, (_, index) => [index]) } } } } } };
  const fitted = fitSnapshot(large, 520) && large.afterCloseSnapshot.domains.klines.records[2330].rows;
  const provenance = normalizedProvenance({ source: "TWSE STOCK_DAY_ALL", sourceKind: "official", sourceDate: "2026-08-21" }, { fetchedAt: "2026-08-21T07:10:00.000Z" });
  const checks = {
    yahoo: yahoo.value === 100 && Math.round(yahoo.pct * 100) === 204,
    twse: twse.value === 45380.52 && twse.series.length === 1,
    cmoney: cmoney.value === 45659 && cmoney.change === 94,
    cboe: cboe.value === 52637 && cboe.change === 150,
    publicUniverse: publicStocks.length === 2 && publicStocks[1].suffix === "TWO",
    afterCloseSchedule: afterCloseDue.due === true
      && afterCloseDue.attemptCount === 1
      && afterCloseDone.due === false
      && afterCloseDone.reason === "already-complete-today"
      && afterClosePartialRetry.due === true
      && afterClosePartialRetry.attemptCount === 2
      && afterCloseRetryLimit.due === false,
    afterCloseAsOf: afterCloseAsOf === "2026-08-21",
    misBatchFreshness: selectedQuote?.asOf === "2026-08-21" && selectedQuote?.price === 105,
    afterCloseFallbackSelection: selectedAfterClose?.asOf === "2026-08-20" && afterCloseSnapshotCoverage(selectedAfterClose) === 64,
    sizeLimitTrimsOldest: fitted?.length === 80 && fitted.at(-1)[0] === 129 && fitSnapshot({ note: "x".repeat(99) }, 50) === false,
    provenanceV2: sourceCatalog().schemaVersion === 2 && sourceCatalog().validateProvenance(provenance).ok,
    fixedUrlRejects: false
  };
  try {
    assertFixedFetchUrl("https://example.com/?url=http://127.0.0.1");
  } catch (_) {
    checks.fixedUrlRejects = true;
  }
  if (Object.values(checks).some((value) => value !== true)) throw new Error(`Market snapshot self-test failed: ${JSON.stringify(checks)}`);
  return { ok: true, checks };
}

if (path.resolve(process.argv[1] || "") === fileURLToPath(import.meta.url)) {
const args = parseArgs(process.argv.slice(2));
if (args.help) {
  process.stdout.write("Usage: node scripts/build_market_snapshot.mjs [--output PATH] [--no-remote-fallback] [--force-after-close] [--self-test]\n");
} else if (args.selfTest) {
  process.stdout.write(`${JSON.stringify(selfTest(), null, 2)}\n`);
} else {
  buildSnapshot(args)
    .then((result) => process.stdout.write(`${JSON.stringify(result, null, 2)}\n`))
    .catch((error) => {
      process.stderr.write(`${cleanError(error)}\n`);
      process.exitCode = 1;
    });
}
}
