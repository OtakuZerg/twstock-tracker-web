"use strict";

// ---------------------------------------------------------------------------
// TwMarketCore：Extension、GitHub Pages Web App 與 Node 工具（GitHub Actions 快照、來源自檢、node:test）
// 共用的行情解析與交易時段核心。
// Shared market-data core for the extension page, the GitHub Pages web app and
// Node tooling. Ported from the v18 fork and adapted to the v20 provenance model.
//
// - 只放純函式：不碰 DOM、不讀寫 state，輸入同樣的原始回應就得到同樣的結果。
// - 報價 / 指數 / 期貨解析只在這裡實作一次；sources/market_data_normalizers.js 做 schema 驗證後委派到這裡。
// - 每筆輸出都帶 provenance：source、sourceTier、asOf、fetchedAt、fallbackUsed、confidence。
//   asOf 沿用 v20 慣例為「資料日期」（YYYY-MM-DD，source catalog 載入時也會正規化成日期）；
//   盤中精確時間另存 marketAt（ISO），避免同一欄位混用日期與時間而讓官方收盤無法覆蓋盤中價。
// ---------------------------------------------------------------------------

(function attachTwMarketCore(root) {
  const VERSION = "tw-market-core-v21.0";
  const TAIPEI_TIME_ZONE = "Asia/Taipei";
  const NEW_YORK_TIME_ZONE = "America/New_York";
  const WEEKDAY_INDEX = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const TIER_OFFICIAL = "Tier 1 官方";
  const TIER_MARKET = "Tier 2 市場資料";

  // 瀏覽器直連報價只允許證交所 MIS 單一端點（GET、固定參數、最多 40 個代號）
  const DIRECT_QUOTE_HOST = "mis.twse.com.tw";
  const DIRECT_QUOTE_PATH = "/stock/api/getStockInfo.jsp";
  const DIRECT_QUOTE_MAX_CHANNELS = 40;
  const DIRECT_QUOTE_PARAMS = new Set(["ex_ch", "json", "delay", "_"]);
  const DIRECT_QUOTE_CHANNEL = /^(tse|otc)_[0-9A-Za-z]{2,8}\.tw$/;

  // ── Numbers ─────────────────────────────────────────────────────────────
  function toNumber(value) {
    if (value === null || value === undefined) return null;
    const text = String(value).replace(/,/g, "").trim();
    if (!text || text === "-" || text.toLowerCase() === "null") return null;
    const number = Number(text);
    return Number.isFinite(number) ? number : null;
  }

  // MIS 五檔欄位用底線分隔（例："1015.0000_1010.0000_"），取第一個有效數字
  function firstNumeric(value) {
    if (value === null || value === undefined) return null;
    for (const part of String(value).split("_")) {
      const number = toNumber(part);
      if (number !== null) return number;
    }
    return null;
  }

  function numericList(value, options = {}) {
    if (value === null || value === undefined) return [];
    const min = options.min ?? null;
    return String(value)
      .split("_")
      .map(toNumber)
      .filter((number) => number !== null && (min === null || number >= min));
  }

  function round(value, digits = 2) {
    if (value === null || value === undefined || !Number.isFinite(value)) return null;
    return Number(value.toFixed(digits));
  }

  function pad2(value) {
    return String(value).padStart(2, "0");
  }

  // ── Time (DST-safe via Intl) ────────────────────────────────────────────
  const _zonedFormatters = new Map();

  function zonedFormatter(timeZone) {
    if (!_zonedFormatters.has(timeZone)) {
      _zonedFormatters.set(timeZone, new Intl.DateTimeFormat("en-US", {
        timeZone,
        hourCycle: "h23",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        weekday: "short"
      }));
    }
    return _zonedFormatters.get(timeZone);
  }

  function zonedParts(date = new Date(), timeZone = TAIPEI_TIME_ZONE) {
    const parts = {};
    for (const part of zonedFormatter(timeZone).formatToParts(date)) parts[part.type] = part.value;
    const hour = Number(parts.hour) % 24;
    const minute = Number(parts.minute);
    return {
      year: Number(parts.year),
      month: Number(parts.month),
      day: Number(parts.day),
      hour,
      minute,
      second: Number(parts.second),
      weekday: WEEKDAY_INDEX[parts.weekday] ?? 0,
      minutes: hour * 60 + minute,
      dateKey: `${parts.year}-${parts.month}-${parts.day}`,
      timeKey: `${pad2(hour)}:${parts.minute}:${parts.second}`
    };
  }

  function dateKeyInTaipei(date = new Date()) {
    return zonedParts(date, TAIPEI_TIME_ZONE).dateKey;
  }

  function timeKeyInTaipei(date = new Date()) {
    return zonedParts(date, TAIPEI_TIME_ZONE).timeKey;
  }

  function dateKeyToUtcNoon(dateKey) {
    const match = String(dateKey || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!match) return null;
    return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12);
  }

  function shiftDateKey(dateKey, days) {
    const base = dateKeyToUtcNoon(dateKey);
    if (base === null) return "";
    const shifted = new Date(base + days * 86400000);
    return `${shifted.getUTCFullYear()}-${pad2(shifted.getUTCMonth() + 1)}-${pad2(shifted.getUTCDate())}`;
  }

  function weekdayOfDateKey(dateKey) {
    const base = dateKeyToUtcNoon(dateKey);
    return base === null ? null : new Date(base).getUTCDay();
  }

  function previousWeekdayKey(dateKey) {
    let key = shiftDateKey(dateKey, -1);
    while (key && [0, 6].includes(weekdayOfDateKey(key))) key = shiftDateKey(key, -1);
    return key;
  }

  // fromKey 之後到 toKey（含）之間有幾個平日；用來估算「落後幾個交易日」（未扣國定假日）
  function weekdaysBetween(fromKey, toKey) {
    const from = dateKeyToUtcNoon(fromKey);
    const to = dateKeyToUtcNoon(toKey);
    if (from === null || to === null) return null;
    if (to <= from) return 0;
    let count = 0;
    for (let ts = from + 86400000; ts <= to; ts += 86400000) {
      const weekday = new Date(ts).getUTCDay();
      if (weekday !== 0 && weekday !== 6) count += 1;
    }
    return count;
  }

  // 接受 YYYY-MM-DD（可帶時間）、YYYY/MM/DD、YYYYMMDD；其他格式回傳空字串
  function normalizeDateKey(value) {
    const text = String(value || "").trim();
    const dashed = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
    if (dashed) return `${dashed[1]}-${pad2(dashed[2])}-${pad2(dashed[3])}`;
    if (/^\d{8}$/.test(text)) return `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}`;
    return "";
  }

  function timeKeySeconds(timeKey) {
    const match = String(timeKey || "").match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?/);
    if (!match) return null;
    return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3] || 0);
  }

  function normalizedTimeKey(timeKey) {
    const seconds = timeKeySeconds(timeKey);
    if (seconds === null) return "";
    return `${pad2(Math.floor(seconds / 3600))}:${pad2(Math.floor(seconds / 60) % 60)}:${pad2(seconds % 60)}`;
  }

  function taipeiIso(dateKey, timeKey) {
    const time = normalizedTimeKey(timeKey);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateKey || "")) || !time) return "";
    const parsed = Date.parse(`${dateKey}T${time}+08:00`);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : "";
  }

  // 盤前試撮 08:30–09:00、收盤集合競價 13:25–13:30：MIS 揭示的是試算 / 競價價格，不是最終成交價
  function isTrialMatchTime(timeKey) {
    const seconds = timeKeySeconds(timeKey);
    if (seconds === null) return false;
    return (seconds >= 8 * 3600 + 30 * 60 && seconds < 9 * 3600)
      || (seconds >= 13 * 3600 + 25 * 60 && seconds < 13 * 3600 + 30 * 60);
  }

  // 台股現貨時段（台北時間）：08:30 試撮、09:00 開盤、13:25 收盤集合競價、13:30 收盤、14:30 盤後零股結束
  function twSession(date = new Date()) {
    const now = zonedParts(date, TAIPEI_TIME_ZONE);
    const weekend = now.weekday === 0 || now.weekday === 6;
    let phase = "after-hours";
    let label = "盤後";
    if (weekend) {
      phase = "weekend";
      label = "週末休市";
    } else if (now.minutes < 8 * 60 + 30) {
      phase = "pre-open";
      label = "開盤前";
    } else if (now.minutes < 9 * 60) {
      phase = "pre-auction";
      label = "盤前試撮";
    } else if (now.minutes < 13 * 60 + 25) {
      phase = "open";
      label = "盤中";
    } else if (now.minutes < 13 * 60 + 30) {
      phase = "closing-auction";
      label = "收盤集合競價";
    } else if (now.minutes < 14 * 60 + 30) {
      phase = "post-close";
      label = "收盤後（盤後交易）";
    }
    const latestSessionDateKey = !weekend && now.minutes >= 9 * 60 ? now.dateKey : previousWeekdayKey(now.dateKey);
    return {
      phase,
      label,
      dateKey: now.dateKey,
      timeKey: now.timeKey,
      minutes: now.minutes,
      weekday: now.weekday,
      isWeekday: !weekend,
      isTradingHours: !weekend && now.minutes >= 9 * 60 && now.minutes < 13 * 60 + 30,
      isQuoteWindow: !weekend && now.minutes >= 8 * 60 + 30 && now.minutes < 13 * 60 + 45,
      latestSessionDateKey,
      holidayAware: false
    };
  }

  // 美股時段以紐約時間判斷，Intl 會自動處理夏令 / 冬令時間（未扣美國國定假日）
  function usSession(date = new Date()) {
    const ny = zonedParts(date, NEW_YORK_TIME_ZONE);
    const weekend = ny.weekday === 0 || ny.weekday === 6;
    let phase = "closed";
    let label = "美股收盤";
    if (!weekend) {
      if (ny.minutes >= 4 * 60 && ny.minutes < 9 * 60 + 30) {
        phase = "pre";
        label = "美股盤前";
      } else if (ny.minutes >= 9 * 60 + 30 && ny.minutes < 16 * 60) {
        phase = "open";
        label = "美股盤中";
      } else if (ny.minutes >= 16 * 60 && ny.minutes < 20 * 60) {
        phase = "post";
        label = "美股盤後";
      }
    }
    return { phase, label, dateKey: ny.dateKey, timeKey: ny.timeKey, isOpen: phase === "open", holidayAware: false };
  }

  // 台指期：一般交易 08:45–13:45；盤後交易 15:00–次日 05:00（週一至週五開盤，週六 05:00 收）
  function taifexSession(date = new Date()) {
    const now = zonedParts(date, TAIPEI_TIME_ZONE);
    const { weekday, minutes } = now;
    const isWeekday = weekday >= 1 && weekday <= 5;
    if (isWeekday && minutes >= 8 * 60 + 45 && minutes < 13 * 60 + 45) {
      return { phase: "day", label: "期貨日盤", marketType: "0" };
    }
    const nightEvening = isWeekday && minutes >= 15 * 60;
    const nightMorning = weekday >= 2 && weekday <= 6 && minutes < 5 * 60;
    if (nightEvening || nightMorning) return { phase: "night", label: "期貨夜盤", marketType: "1" };
    return { phase: "closed", label: "期貨休市", marketType: "" };
  }

  // 以 MIS 加權指數日期推定今日是否開市（尚無官方休市行事曆時使用）：
  // 平日 09:05 後指數日期仍不是今天 → 休市。假設 taiexSourceDate 是「剛剛」抓到的。
  function inferTradingDay(date = new Date(), taiexSourceDate = "") {
    const session = twSession(date);
    const indexDate = String(taiexSourceDate || "").slice(0, 10);
    if (!session.isWeekday) return { dateKey: session.dateKey, status: "closed", evidence: "週末" };
    if (session.minutes < 9 * 60 + 5 || !indexDate) {
      return { dateKey: session.dateKey, status: "unknown", evidence: "開盤前或尚無加權指數資料，暫以平日推定" };
    }
    if (indexDate === session.dateKey) {
      return { dateKey: session.dateKey, status: "trading", evidence: `MIS 加權指數日期 ${indexDate}` };
    }
    return {
      dateKey: session.dateKey,
      status: "holiday",
      evidence: `09:05 後 MIS 加權指數仍為 ${indexDate}，研判今日休市`,
      lastTradingDateKey: indexDate
    };
  }

  // 「現在應該要有」的最新交易日：平日 09:00 起是今天、之前是前一個平日；
  // 若有「今天 09:05 之後」觀測到的官方 MIS 加權指數且日期仍舊 → 今日休市，以指數日期為準。
  // evidence：{ indexDateKey, observedAt }；觀測時間不是今天 09:05 後就不採用，避免用舊快照誤判休市。
  function expectedTradingDateKey(date = new Date(), evidence = null) {
    const session = twSession(date);
    const base = { dateKey: session.latestSessionDateKey, holiday: false, basis: "weekday-rule", session };
    if (!evidence || !session.isWeekday || session.minutes < 9 * 60 + 5) return base;
    const indexDate = String(evidence.indexDateKey || "").slice(0, 10);
    const observedMs = Date.parse(evidence.observedAt || "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(indexDate) || !Number.isFinite(observedMs)) return base;
    const observed = zonedParts(new Date(observedMs), TAIPEI_TIME_ZONE);
    if (observed.dateKey !== session.dateKey || observed.minutes < 9 * 60 + 5) return base;
    if (indexDate >= session.dateKey) return { ...base, dateKey: session.dateKey, basis: "mis-index-today" };
    return {
      ...base,
      dateKey: indexDate,
      holiday: true,
      basis: "mis-index-stale-after-0905",
      evidence: `今日 ${observed.timeKey.slice(0, 5)} 取得的 MIS 加權指數仍為 ${indexDate}，研判今日休市`
    };
  }

  // ── Freshness ───────────────────────────────────────────────────────────
  // 報價的市場時間（毫秒）：marketAt → 資料日期 + 時間（台北）→ 舊版 ISO asOf
  function quoteMarketAtMs(quote) {
    if (!quote) return 0;
    const direct = Date.parse(quote.marketAt || "");
    if (Number.isFinite(direct)) return direct;
    const composed = taipeiIso(normalizeDateKey(quote.sourceDate), quote.sourceTime);
    if (composed) return Date.parse(composed);
    const asOf = String(quote.asOf || "");
    if (/T\d{2}:\d{2}/.test(asOf)) {
      const parsed = Date.parse(asOf);
      if (Number.isFinite(parsed)) return parsed;
    }
    return 0;
  }

  // level：
  //   live          盤中且 3 分鐘內的最新交易日資料
  //   today         最新交易日資料（含收盤後、週末看週五收盤）
  //   prev-session  今日已開盤但報價仍是前一交易日（例如盤中直連失敗、只有盤後快照）
  //   stale         落後 1–2 個交易日
  //   old           更舊或日期無法判讀
  function quoteFreshness(quote, now = new Date(), options = {}) {
    const session = options.session || twSession(now);
    const expected = options.tradingDateKey || session.latestSessionDateKey;
    if (!quote) return { level: "old", lagDays: null, label: "無報價", expected };
    const sourceDate = normalizeDateKey(quote.sourceDate) || normalizeDateKey(quote.asOf);
    if (!sourceDate) return { level: "old", lagDays: null, label: "無日期", expected };
    const lagDays = weekdaysBetween(sourceDate, expected);
    if (lagDays === null) return { level: "old", lagDays: null, label: "日期無法判讀", expected };
    if (lagDays === 0) {
      const marketMs = quoteMarketAtMs(quote);
      const ageMinutes = marketMs ? (now.getTime() - marketMs) / 60000 : null;
      if (session.isTradingHours && sourceDate === session.dateKey && ageMinutes !== null && ageMinutes <= 3) {
        return { level: "live", lagDays: 0, label: "即時", expected, ageMinutes };
      }
      return { level: "today", lagDays: 0, label: sourceDate === session.dateKey ? "今日" : "最新交易日", expected, ageMinutes };
    }
    if (lagDays === 1 && expected === session.dateKey && session.isWeekday && session.minutes >= 9 * 60) {
      return { level: "prev-session", lagDays: 1, label: "前一交易日收盤", expected };
    }
    if (lagDays <= 2) return { level: "stale", lagDays, label: `落後 ${lagDays} 個交易日`, expected };
    return { level: "old", lagDays, label: `落後 ${lagDays} 個交易日`, expected };
  }

  function crossCheckValues(primary, secondary, tolerancePct = 0.5) {
    const a = toNumber(primary);
    const b = toNumber(secondary);
    if (a === null || b === null || b === 0) return { status: "unavailable", diffPct: null };
    const diffPct = round(Math.abs(a - b) / Math.abs(b) * 100, 3);
    return { status: diffPct <= tolerancePct ? "match" : "mismatch", diffPct, tolerancePct };
  }

  // ── Direct quote polling policy（Extension / Web 共用，純函式）─────────────
  // 平日 08:30–13:45 依 intervalMs 輪詢；13:45–14:30 只在尚未拿到 13:30 最終收盤時每 5 分鐘補抓；
  // 其餘時段（開盤前、盤後、週末、推定休市）不打 MIS，改用官方盤後資料。
  function quotePollPlan(date = new Date(), options = {}) {
    const session = twSession(date);
    const intervalMs = Math.max(30 * 1000, Number(options.intervalMs) || 60 * 1000);
    if (!session.isWeekday) return { poll: false, intervalMs: null, phase: session.phase, reason: "週末休市" };
    if (options.holiday) return { poll: false, intervalMs: null, phase: "holiday", reason: "今日推定休市（MIS 加權指數日期未更新）" };
    if (session.minutes < 8 * 60 + 30) return { poll: false, intervalMs: null, phase: session.phase, reason: "開盤前（08:30 起盤前試撮）" };
    if (session.minutes < 13 * 60 + 45) return { poll: true, intervalMs, phase: session.phase, reason: session.label };
    if (session.minutes < 14 * 60 + 30) {
      const lastDate = String(options.lastMisDateKey || "");
      const lastTime = normalizedTimeKey(options.lastMisTimeKey);
      const needsFinal = lastDate !== session.dateKey || !lastTime || lastTime < "13:30:00";
      return needsFinal
        ? { poll: true, intervalMs: 5 * 60 * 1000, phase: "final-close", reason: "補抓 13:30 最終收盤" }
        : { poll: false, intervalMs: null, phase: "final-close", reason: "今日收盤價已取得" };
    }
    return { poll: false, intervalMs: null, phase: session.phase, reason: "盤後改用官方收盤資料" };
  }

  // ── TWSE MIS 即時報價（Tier 1）────────────────────────────────────────
  function misExchangeKey(stock) {
    const code = String(stock?.code || "").trim();
    if (!code) return "";
    if (stock?.misKey) return stock.misKey;
    return `${stock.suffix === "TWO" ? "otc" : "tse"}_${code}.tw`;
  }

  function misBatchUrl(keys, nowMs = Date.now()) {
    return `https://${DIRECT_QUOTE_HOST}${DIRECT_QUOTE_PATH}?ex_ch=${keys.join("|")}&json=1&delay=0&_=${nowMs}`;
  }

  // 瀏覽器直連允許清單：只允許 https://mis.twse.com.tw/stock/api/getStockInfo.jsp 的固定參數查價
  function directQuoteUrlAllowed(value) {
    let parsed;
    try {
      parsed = new URL(String(value || ""));
    } catch (_) {
      return { ok: false, reason: "invalid-url" };
    }
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port || parsed.hash) {
      return { ok: false, reason: "scheme-or-credentials" };
    }
    if (parsed.hostname !== DIRECT_QUOTE_HOST || parsed.pathname !== DIRECT_QUOTE_PATH) {
      return { ok: false, reason: "endpoint-not-allowlisted" };
    }
    for (const key of parsed.searchParams.keys()) {
      if (!DIRECT_QUOTE_PARAMS.has(key)) return { ok: false, reason: `param-not-allowed:${key}` };
    }
    if (parsed.searchParams.get("json") !== "1") return { ok: false, reason: "json-flag-required" };
    const channels = String(parsed.searchParams.get("ex_ch") || "").split("|").filter(Boolean);
    if (!channels.length || channels.length > DIRECT_QUOTE_MAX_CHANNELS) return { ok: false, reason: "channel-count" };
    if (!channels.every((channel) => DIRECT_QUOTE_CHANNEL.test(channel))) return { ok: false, reason: "channel-format" };
    return { ok: true, channels: channels.length, host: parsed.hostname, path: parsed.pathname };
  }

  const MIS_INDEX_KEYS = [
    { key: "taiex", code: "t00", misKey: "tse_t00.tw", label: "台灣加權指數", symbol: "^TWII" },
    { key: "otc", code: "o00", misKey: "otc_o00.tw", label: "櫃買指數", symbol: "^TWOII" }
  ];

  function misOrderBookFields(row) {
    const bidPrices = numericList(row?.b, { min: 0.0001 });
    const askPrices = numericList(row?.a, { min: 0.0001 });
    const bidVols = numericList(row?.g, { min: 0.0001 });
    const askVols = numericList(row?.f, { min: 0.0001 });
    const totalBid = bidVols.reduce((sum, value) => sum + value, 0);
    const totalAsk = askVols.reduce((sum, value) => sum + value, 0);
    const bidAskRatio = (totalBid + totalAsk) > 0 ? totalBid / (totalBid + totalAsk) : null;
    return {
      bidPrices,
      askPrices,
      bidVols,
      askVols,
      bestBid: bidPrices[0] ?? null,
      bestAsk: askPrices[0] ?? null,
      bestBidVol: bidVols[0] ?? null,
      bestAskVol: askVols[0] ?? null,
      totalBid,
      totalAsk,
      bidAskRatio,
      limitUpPrice: firstNumeric(row?.u),
      limitDownPrice: firstNumeric(row?.w)
    };
  }

  // 價格取值順序與 v17.1 / v20 相同：成交價 z → 委賣 a → 委買 b → 昨收 y；
  // 另外回傳 priceBasis，讓畫面能標示「這不是成交價」。
  function misPriceWithBasis(row) {
    const trade = firstNumeric(row?.z);
    if (trade !== null) return { price: trade, priceBasis: "trade" };
    const ask = firstNumeric(row?.a);
    if (ask !== null) return { price: ask, priceBasis: "ask" };
    const bid = firstNumeric(row?.b);
    if (bid !== null) return { price: bid, priceBasis: "bid" };
    const previousClose = toNumber(row?.y);
    if (previousClose !== null) return { price: previousClose, priceBasis: "prevClose" };
    return { price: null, priceBasis: "none" };
  }

  const PRICE_BASIS_LABELS = {
    trade: "成交價",
    ask: "委賣價（無成交）",
    bid: "委買價（無成交）",
    prevClose: "昨收（無成交 / 無委託）",
    close: "收盤價",
    none: "無價格"
  };

  function misDateKey(value) {
    const text = String(value || "");
    return text.length === 8 ? `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}` : "";
  }

  function misMarketAt(row, dateKey) {
    const tlong = toNumber(row?.tlong);
    if (tlong && tlong > 1e12) return new Date(tlong).toISOString();
    return taipeiIso(dateKey, row?.t);
  }

  function parseMisPayload(text) {
    const json = JSON.parse(String(text).trim());
    return {
      rows: Array.isArray(json?.msgArray) ? json.msgArray : [],
      rtcode: json?.rtcode || "",
      rtmessage: json?.rtmessage || "",
      sysDate: misDateKey(json?.queryTime?.sysDate),
      sysTime: json?.queryTime?.sysTime || "",
      userDelay: toNumber(json?.userDelay)
    };
  }

  // 解析單一 MIS row；欄位與 v17.1 / v20 parseTwseBatchQuotes 相同，另加 provenance、priceBasis 與試撮旗標。
  // options.fallbackDate：row 沒有日期時使用的資料日期（預設為擷取時間的台北日期）。
  function parseMisRow(row, stock = {}, capturedAt = new Date().toISOString(), options = {}) {
    if (!row) return null;
    const { price, priceBasis } = misPriceWithBasis(row);
    const previousClose = toNumber(row.y);
    if (price === null || previousClose === null) return null;
    const change = +(price - previousClose).toFixed(2);
    const pct = previousClose ? +(change / previousClose * 100).toFixed(2) : null;
    const date = misDateKey(row.d) || options.fallbackDate || dateKeyInTaipei(new Date(capturedAt));
    const code = String(row.c || stock.code || "").trim();
    const sourceTime = row.t || "";
    const trial = sourceTime ? isTrialMatchTime(sourceTime) : isTrialMatchTime(timeKeyInTaipei(new Date(capturedAt)));
    return {
      code: stock.code || code,
      name: row.n || stock.name || code,
      price,
      change,
      pct,
      previousClose,
      open: firstNumeric(row.o),
      high: firstNumeric(row.h),
      low: firstNumeric(row.l),
      volume: toNumber(row.v),
      averagePrice: firstNumeric(row.p),
      turnover: toNumber(row.m),
      ...misOrderBookFields(row),
      source: "證交所 MIS",
      sourceKind: "official",
      sourceTier: TIER_OFFICIAL,
      sourceDate: date,
      sourceTime,
      fallbackUsed: false,
      marketTime: sourceTime ? `${date} ${sourceTime}` : date,
      asOf: date,
      marketAt: misMarketAt(row, date),
      capturedAt,
      fetchedAt: capturedAt,
      priceBasis,
      priceBasisLabel: PRICE_BASIS_LABELS[priceBasis] || "",
      trial,
      confidence: priceBasis === "trade" && !trial ? "high" : "medium"
    };
  }

  // 批次解析：只收 stocks 名單內的代號；回傳 Map<code, quote>
  function parseMisBatch(text, stocks = [], capturedAt = new Date().toISOString(), options = {}) {
    const stockMap = new Map((stocks || []).map((stock) => [String(stock.code), stock]));
    const results = new Map();
    const payload = parseMisPayload(text);
    for (const row of payload.rows) {
      const code = String(row.c || "").trim();
      const stock = stockMap.get(code);
      if (!stock) continue;
      const quote = parseMisRow(row, stock, capturedAt, options);
      if (quote) results.set(stock.code, quote);
    }
    return results;
  }

  // 指數 row（t00 加權、o00 櫃買）→ 大盤卡片共用的 index snapshot 形狀
  function parseMisIndexRow(row, config, capturedAt = new Date().toISOString()) {
    const quote = parseMisRow(row, { code: config.code, name: config.label }, capturedAt);
    if (!quote) return null;
    return {
      key: config.key,
      label: config.label,
      symbol: config.symbol,
      value: quote.price,
      previousClose: quote.previousClose,
      change: quote.change,
      pct: quote.pct,
      open: quote.open,
      high: quote.high,
      low: quote.low,
      volume: quote.volume,
      turnover100m: null,
      sourceDate: quote.sourceTime ? `${quote.sourceDate} ${quote.sourceTime}` : quote.sourceDate,
      sourceTime: quote.sourceTime,
      timeZone: TAIPEI_TIME_ZONE,
      asOf: quote.asOf,
      marketAt: quote.marketAt,
      fetchedAt: capturedAt,
      source: "證交所 MIS 即時指數",
      sourceTier: TIER_OFFICIAL,
      fallbackUsed: false,
      confidence: quote.priceBasis === "trade" && !quote.trial ? "high" : "medium",
      priceBasis: quote.priceBasis,
      trial: quote.trial,
      url: "https://mis.twse.com.tw/stock/index.jsp",
      note: "盤中指數採證交所 MIS（官方即時揭示）；收盤後以 TWSE MI_INDEX 官方收盤統計核對。",
      series: []
    };
  }

  function parseMisIndices(text, capturedAt = new Date().toISOString()) {
    const payload = parseMisPayload(text);
    const out = {};
    for (const config of MIS_INDEX_KEYS) {
      const row = payload.rows.find((item) => String(item?.c || "").trim() === config.code);
      const snapshot = row ? parseMisIndexRow(row, config, capturedAt) : null;
      if (snapshot) out[config.key] = snapshot;
    }
    return out;
  }

  // ── Yahoo chart（Tier 2 備援）──────────────────────────────────────────
  // 與 v17.1 / v20 parseYahooQuote 相同欄位，但不寫入任何快取（navPrice 交給呼叫端處理）
  function parseYahooChartQuote(text, stock, capturedAt = new Date().toISOString()) {
    const json = JSON.parse(String(text).trim());
    const result = json && json.chart && Array.isArray(json.chart.result) ? json.chart.result[0] : null;
    const meta = result && result.meta ? result.meta : null;
    if (!meta) throw new Error("Yahoo 無報價資料");
    const price = toNumber(meta.regularMarketPrice);
    const previousClose = toNumber(meta.chartPreviousClose) ?? toNumber(meta.previousClose);
    if (price === null || previousClose === null) throw new Error("Yahoo 報價缺價格或昨收");
    const change = +(price - previousClose).toFixed(2);
    const pct = previousClose ? +(change / previousClose * 100).toFixed(2) : null;
    const timestamps = Array.isArray(result.timestamp) ? result.timestamp : [];
    const marketTimestamp = toNumber(meta.regularMarketTime) || toNumber(timestamps[timestamps.length - 1]);
    const marketDate = marketTimestamp ? new Date(marketTimestamp * 1000) : null;
    const validDate = marketDate && !Number.isNaN(marketDate.getTime());
    const sourceDate = validDate ? dateKeyInTaipei(marketDate) : dateKeyInTaipei(new Date(capturedAt));
    return {
      code: stock.code,
      name: stock.name,
      price,
      change,
      pct,
      previousClose,
      open: toNumber(meta.regularMarketOpen),
      high: toNumber(meta.regularMarketDayHigh),
      low: toNumber(meta.regularMarketDayLow),
      volume: toNumber(meta.regularMarketVolume),
      averagePrice: null,
      turnover: null,
      navPrice: toNumber(meta.navPrice),
      source: "Yahoo Finance fallback",
      sourceKind: "fallback",
      sourceTier: TIER_MARKET,
      fallbackUsed: true,
      sourceDate,
      sourceTime: validDate ? timeKeyInTaipei(marketDate) : "",
      marketTime: validDate ? marketDate.toISOString() : "",
      asOf: sourceDate,
      marketAt: validDate ? marketDate.toISOString() : "",
      exchangeTimezoneName: meta.exchangeTimezoneName || meta.timezone || "",
      capturedAt,
      fetchedAt: capturedAt,
      priceBasis: "trade",
      priceBasisLabel: PRICE_BASIS_LABELS.trade,
      trial: false,
      confidence: "medium"
    };
  }

  function formatZonedMinute(epochSeconds, timeZone) {
    if (!Number.isFinite(epochSeconds)) return "";
    const parts = zonedParts(new Date(epochSeconds * 1000), timeZone);
    return `${parts.dateKey} ${parts.timeKey.slice(0, 5)}`;
  }

  function seriesFromPairs(timestamps, closes, timeZone, limit = 96) {
    const rows = (timestamps || [])
      .map((ts, index) => {
        const value = toNumber(closes?.[index]);
        const seconds = Number(ts);
        if (value === null || !Number.isFinite(seconds)) return null;
        const label = formatZonedMinute(seconds, timeZone);
        return { ts: seconds, date: label, time: label, value };
      })
      .filter(Boolean)
      .sort((a, b) => a.ts - b.ts);
    return rows.slice(-limit);
  }

  function parseYahooIndexChart(text, config, fetchedAt = new Date().toISOString()) {
    const data = JSON.parse(String(text).trim());
    const result = data?.chart?.result?.[0];
    if (!result) throw new Error(`Yahoo chart 無 ${config.symbol} 資料`);
    const meta = result.meta || {};
    const timeZone = meta.exchangeTimezoneName || config.timeZone || NEW_YORK_TIME_ZONE;
    const quote = result.indicators?.quote?.[0] || {};
    const series = seriesFromPairs(result.timestamp, quote.close, timeZone);
    const previousClose = toNumber(meta.chartPreviousClose) ?? toNumber(meta.previousClose);
    const value = toNumber(meta.regularMarketPrice) ?? series[series.length - 1]?.value ?? null;
    const change = value !== null && previousClose !== null ? round(value - previousClose, 2) : toNumber(meta.regularMarketChange);
    const pct = value !== null && previousClose ? round((value - previousClose) / previousClose * 100, 2) : toNumber(meta.regularMarketChangePercent);
    const marketSeconds = toNumber(meta.regularMarketTime);
    const stamp = marketSeconds ? formatZonedMinute(marketSeconds, timeZone) : "";
    return {
      key: config.key,
      label: config.label,
      symbol: config.symbol,
      value,
      previousClose,
      change,
      pct,
      open: toNumber(meta.regularMarketOpen),
      high: toNumber(meta.regularMarketDayHigh),
      low: toNumber(meta.regularMarketDayLow),
      volume: toNumber(meta.regularMarketVolume),
      turnover100m: null,
      sourceDate: stamp,
      sourceTime: stamp,
      timeZone,
      asOf: stamp.slice(0, 10),
      marketAt: marketSeconds ? new Date(marketSeconds * 1000).toISOString() : "",
      fetchedAt,
      source: "Yahoo Finance chart API",
      sourceTier: TIER_MARKET,
      fallbackUsed: true,
      confidence: "medium",
      url: config.yahooUrl || "",
      note: "Yahoo chart API（Tier 2）；交易結論需與官方收盤資料交叉核對。",
      series
    };
  }

  // ── 鉅亨 cnyes 指數（Tier 2）───────────────────────────────────────────
  // 報價欄位代碼（沿用既有 main.js 已實測的對照）：6=最新價、11=漲跌、56=漲跌幅%、12=最高、13=最低、21=昨收
  // 資料時間取 5 分線序列最後一點；不使用未驗證的欄位推算時間。
  function parseCnyesIndexPayload(text, config, fetchedAt = new Date().toISOString()) {
    const payload = JSON.parse(String(text).trim());
    const data = payload?.data;
    const quote = data?.quote;
    if (!quote || typeof quote !== "object") throw new Error(`鉅亨無 ${config.symbol} 報價`);
    const timeZone = config.timeZone || NEW_YORK_TIME_ZONE;
    const value = toNumber(quote["6"]);
    const change = toNumber(quote["11"]);
    const previousClose = toNumber(quote["21"]);
    const pct = toNumber(quote["56"]) ?? (change !== null && previousClose ? round(change / previousClose * 100, 2) : null);
    const series = seriesFromPairs(data?.t, data?.c, timeZone);
    const latest = series[series.length - 1] || null;
    const asOfSeconds = latest?.ts ?? null;
    const stamp = asOfSeconds ? formatZonedMinute(asOfSeconds, timeZone) : "";
    if (value === null) throw new Error(`鉅亨 ${config.symbol} 無最新價`);
    return {
      key: config.key,
      label: config.label,
      symbol: config.symbol,
      value,
      previousClose,
      change,
      pct,
      open: null,
      high: toNumber(quote["12"]),
      low: toNumber(quote["13"]),
      volume: null,
      turnover100m: null,
      sourceDate: stamp,
      sourceTime: stamp,
      timeZone,
      asOf: stamp.slice(0, 10),
      marketAt: asOfSeconds ? new Date(asOfSeconds * 1000).toISOString() : "",
      fetchedAt,
      source: "鉅亨 cnyes 指數 API",
      sourceTier: TIER_MARKET,
      fallbackUsed: true,
      confidence: "medium",
      url: config.yahooUrl || "",
      note: "鉅亨指數 API（Tier 2）；交易結論需與官方收盤資料交叉核對。",
      series
    };
  }

  // ── 官方日收盤表（STOCK_DAY_ALL / TPEx mainboard quotes）────────────────
  function parseRocCompactDate(value) {
    const digits = String(value || "").replace(/\D/g, "");
    if (!digits) return "";
    if (digits.length === 8 && Number(digits.slice(0, 4)) >= 1900) return `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}`;
    if (digits.length === 7) return `${Number(digits.slice(0, 3)) + 1911}-${digits.slice(3, 5)}-${digits.slice(5, 7)}`;
    if (digits.length === 6) return `${Number(digits.slice(0, 2)) + 1911}-${digits.slice(2, 4)}-${digits.slice(4, 6)}`;
    return String(value || "").trim();
  }

  // 修正：漲跌欄缺值時，漲跌 / 昨收 / 漲跌幅都維持 null（v17.1 會把未知算成 0%，v20 仍把昨收當成收盤價）
  function parseOfficialDailyQuoteRow(row, stock, market, capturedAt = new Date().toISOString()) {
    if (!row || !stock) return null;
    const isTpex = String(market || "").toUpperCase() === "TPEX";
    const price = toNumber(isTpex ? row.Close : row.ClosingPrice);
    if (price === null) return null;
    const change = toNumber(row.Change);
    const previousClose = change !== null ? +(price - change).toFixed(2) : null;
    const pct = change !== null && previousClose ? +(change / previousClose * 100).toFixed(2) : null;
    const code = String(isTpex ? row.SecuritiesCompanyCode : row.Code || stock.code).trim();
    const name = String(isTpex ? row.CompanyName : row.Name || stock.name).trim();
    const sourceDate = parseRocCompactDate(row.Date);
    return {
      code: stock.code || code,
      name: name || stock.name,
      price,
      change,
      pct,
      previousClose,
      open: toNumber(isTpex ? row.Open : row.OpeningPrice),
      high: toNumber(isTpex ? row.High : row.HighestPrice),
      low: toNumber(isTpex ? row.Low : row.LowestPrice),
      volume: toNumber(isTpex ? row.TradingShares : row.TradeVolume),
      averagePrice: null,
      turnover: toNumber(isTpex ? row.TransactionAmount : row.TradeValue),
      source: isTpex ? "TPEx 官方即時行情備援" : "TWSE 官方收盤表備援",
      sourceKind: "official",
      sourceTier: TIER_OFFICIAL,
      sourceDate,
      sourceTime: "",
      fallbackUsed: true,
      marketTime: sourceDate,
      asOf: sourceDate,
      marketAt: taipeiIso(sourceDate, "13:30:00"),
      capturedAt,
      fetchedAt: capturedAt,
      priceBasis: "close",
      priceBasisLabel: PRICE_BASIS_LABELS.close,
      trial: false,
      confidence: change === null ? "medium" : "high"
    };
  }

  // ── TAIFEX 期貨即時行情（Tier 1）────────────────────────────────────────
  function parseCompactDay(value) {
    const digits = String(value || "").replace(/\D/g, "");
    return digits.length === 8 ? `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}` : "";
  }

  function normalizeTaifexQuoteRow(row, product = {}, marketType = "0") {
    if (!row || typeof row !== "object") return null;
    const symbolId = String(row.SymbolID || "");
    const expectedSuffix = marketType === "1" ? "-M" : "-F";
    if (!symbolId.includes(expectedSuffix)) return null;
    const volume = toNumber(row.CTotalVolume) || 0;
    return {
      symbolId,
      name: String(row.DispCName || product?.label || "").trim(),
      last: toNumber(row.CLastPrice),
      change: toNumber(row.CDiff),
      pct: toNumber(row.CDiffRate),
      open: toNumber(row.COpenPrice),
      high: toNumber(row.CHighPrice),
      low: toNumber(row.CLowPrice),
      ref: toNumber(row.CRefPrice),
      volume,
      openInterest: toNumber(row.OpenInterest),
      bid: toNumber(row.CBestBidPrice || row.CBidPrice1),
      ask: toNumber(row.CBestAskPrice || row.CAskPrice1),
      sourceDate: parseCompactDay(row.CDate),
      sourceTime: String(row.CTime || "").replace(/^(\d{2})(\d{2})(\d{2})$/, "$1:$2:$3"),
      session: marketType === "1" ? "盤後交易" : "一般交易",
      source: marketType === "1" ? "TAIFEX 盤後交易即時行情 API" : "TAIFEX 即時行情 API"
    };
  }

  function taifexQuoteListPayload(commodityId, marketType = "0") {
    return {
      MarketType: marketType,
      SymbolType: "F",
      KindID: "1",
      CID: commodityId,
      ExpireMonth: "",
      RowSize: "全部",
      PageNo: "",
      SortColumn: "",
      AscDesc: "A"
    };
  }

  // 取成交量最大的合約（通常是近月）；與既有 fetchTaifexQuote 相同邏輯
  function parseTaifexQuoteList(text, product = {}, marketType = "0") {
    const data = JSON.parse(String(text).trim());
    const rows = data?.RtData?.QuoteList || [];
    const quotes = rows.map((row) => normalizeTaifexQuoteRow(row, product, marketType)).filter(Boolean);
    if (!quotes.length) return null;
    return quotes.sort((a, b) => (b.volume || 0) - (a.volume || 0))[0];
  }

  function taifexQuoteToSnapshot(quote, product = {}, marketType = "0", fetchedAt = new Date().toISOString()) {
    if (!quote) return null;
    const value = toNumber(quote.last);
    const previousClose = toNumber(quote.ref);
    const change = toNumber(quote.change) ?? (value !== null && previousClose !== null ? round(value - previousClose, 2) : null);
    const pct = toNumber(quote.pct) ?? (change !== null && previousClose ? round(change / previousClose * 100, 2) : null);
    const isNight = marketType === "1";
    return {
      key: isNight ? "taifex-night-txf" : "taifex-day-txf",
      label: isNight ? "台指期夜盤 TXF" : "台指期日盤 TXF",
      symbol: quote.symbolId || product.commodityId || "TXF",
      value,
      previousClose,
      change,
      pct,
      open: quote.open,
      high: quote.high,
      low: quote.low,
      volume: quote.volume,
      openInterest: quote.openInterest,
      turnover100m: null,
      sourceDate: [quote.sourceDate, quote.sourceTime].filter(Boolean).join(" "),
      sourceTime: quote.sourceTime || "",
      timeZone: TAIPEI_TIME_ZONE,
      asOf: quote.sourceDate || "",
      marketAt: taipeiIso(quote.sourceDate, quote.sourceTime),
      fetchedAt,
      source: quote.source,
      sourceTier: TIER_OFFICIAL,
      fallbackUsed: false,
      confidence: value !== null ? "high" : "low",
      url: isNight
        ? "https://mis.taifex.com.tw/futures/AfterHoursSession/EquityIndices/FuturesDomestic/"
        : "https://mis.taifex.com.tw/futures/RegularSession/EquityIndices/FuturesDomestic/",
      note: isNight
        ? "TAIFEX 盤後交易（夜盤）即時行情；取成交量最大的合約。"
        : "TAIFEX 一般交易（日盤）即時行情；取成交量最大的合約。",
      series: []
    };
  }

  const api = {
    version: VERSION,
    TAIPEI_TIME_ZONE,
    NEW_YORK_TIME_ZONE,
    TIER_OFFICIAL,
    TIER_MARKET,
    MIS_INDEX_KEYS,
    PRICE_BASIS_LABELS,
    DIRECT_QUOTE_HOST,
    DIRECT_QUOTE_PATH,
    DIRECT_QUOTE_MAX_CHANNELS,
    toNumber,
    firstNumeric,
    numericList,
    round,
    zonedParts,
    dateKeyInTaipei,
    timeKeyInTaipei,
    shiftDateKey,
    previousWeekdayKey,
    weekdaysBetween,
    normalizeDateKey,
    taipeiIso,
    isTrialMatchTime,
    twSession,
    usSession,
    taifexSession,
    inferTradingDay,
    expectedTradingDateKey,
    quoteMarketAtMs,
    quoteFreshness,
    crossCheckValues,
    quotePollPlan,
    misExchangeKey,
    misBatchUrl,
    directQuoteUrlAllowed,
    misOrderBookFields,
    misPriceWithBasis,
    parseMisPayload,
    parseMisRow,
    parseMisBatch,
    parseMisIndexRow,
    parseMisIndices,
    parseYahooChartQuote,
    parseYahooIndexChart,
    parseCnyesIndexPayload,
    parseRocCompactDate,
    parseOfficialDailyQuoteRow,
    normalizeTaifexQuoteRow,
    taifexQuoteListPayload,
    parseTaifexQuoteList,
    taifexQuoteToSnapshot
  };

  const frozen = Object.freeze(api);
  root.TwMarketCore = frozen;
  if (typeof module !== "undefined" && module.exports) module.exports = frozen;
})(typeof globalThis !== "undefined" ? globalThis : this);
