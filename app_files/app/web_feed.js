"use strict";

/*
 * Web feed (v25)
 * 手機瀏覽器讀不到櫃買中心、公開資訊與集保的網站（對方沒有開放跨站讀取），由 GitHub 排程先抓好放在網站上。
 * 公開網站只轉放「政府資料開放授權條款」可以再利用的資料：證交所與櫃買 OpenAPI、公開資訊觀測站開放資料、集保股權分散表。
 * 即時報價、Yahoo、產業價值鏈平台不能公開轉載，不放這裡；使用者設定私人中繼後，由自己的帳號讀給自己看。
 * 發布程式與網頁共用這一份。純函式，不抓資料。
 */
(function attachWebFeed(globalScope) {
  const OPEN = "https://openapi.twse.com.tw/v1";
  const OPEN_OTC = "https://www.tpex.org.tw/openapi/v1";
  const TPEX = "https://www.tpex.org.tw/www/zh-tw";
  const HOLDERS_URL = "https://opendata.tdcc.com.tw/getOD.ashx?id=1-5";
  const KINDS = ["ci", "fh", "basi", "bd", "ins"];
  const slash = (key) => `${key.slice(0, 4)}/${key.slice(4, 6)}/${key.slice(6)}`;
  const isListed = (code) => /^([1-9]\d{3}|00\d{2,4}[A-Z]?)$/.test(String(code || "").trim()); // 股票與 ETF；權證、債券用不到

  /* ---------- Packs 網址與分包 ---------- */

  const PACKS = {
    market: [`${OPEN}/exchangeReport/BWIBBU_ALL`, `${OPEN_OTC}/tpex_mainboard_peratio_analysis`, `${OPEN}/exchangeReport/STOCK_DAY_ALL`, `${OPEN_OTC}/tpex_mainboard_quotes`, `${OPEN}/opendata/t187ap05_L`, "https://mopsfin.twse.com.tw/opendata/t187ap05_O.csv"],
    official: [
      ...["06", "07"].flatMap((table) => KINDS.flatMap((kind) => [`${OPEN}/opendata/t187ap${table}_L_${kind}`, `${OPEN_OTC}/mopsfin_t187ap${table}_O_${kind}`])),
      `${OPEN}/opendata/t187ap03_L`, `${OPEN_OTC}/mopsfin_t187ap03_O`
    ],
    events: [`${OPEN}/announcement/punish`, `${OPEN_OTC}/tpex_disposal_information`, `${OPEN}/announcement/notice`, `${OPEN_OTC}/tpex_trading_warning_information`, `${OPEN}/exchangeReport/TWT48U_ALL`, `${OPEN_OTC}/tpex_exright_prepost`, `${OPEN}/opendata/t187ap04_L`, `${OPEN_OTC}/mopsfin_t187ap04_O`],
    holders: [HOLDERS_URL]
  };

  // 開放資料常是整張大表，只拿掉畫面用不到的列與欄；數字不動，解析程式也不用改
  function trim(url, text) {
    if (url === HOLDERS_URL) {
      const [head, ...lines] = text.split(/\r?\n/);
      const kept = lines.map((line) => line.split(",").map((cell) => cell.trim())).filter((cells) => isListed(cells[1]) && [12, 13, 14, 15, 17].includes(Number(cells[2])));
      return [head, ...kept.map((cells) => cells.join(","))].join("\n");
    }
    if (/\.csv$/.test(url)) return text;
    const rows = JSON.parse(text);
    if (!Array.isArray(rows)) throw new Error("不是資料列");
    if (/t187ap03/.test(url)) {
      const names = ["公司代號", "已發行普通股數或TDR原股發行股數", "SecuritiesCompanyCode", "IssueShares"];
      return rows.map((row) => Object.fromEntries(names.filter((name) => name in row).map((name) => [name, row[name]])));
    }
    return /tpex_mainboard|tpex_3insti_daily/.test(url) ? rows.filter((row) => isListed(row.SecuritiesCompanyCode)) : rows;
  }

  // 當天沒有處置股時，空表就是答案；其他表是空的代表還沒公布
  const hasRows = (url, body) => (typeof body === "string" ? body.length > 500 : body.length > 0 || PACKS.events.includes(url));

  /* ---------- OTC days 上櫃每日表 ---------- */

  // 櫃買 OpenAPI 每次只給最近一天，由排程一天一天累積；存成跟官網同樣的網址與欄位順序，既有解析程式直接讀
  const OTC = {
    quotes: { from: `${OPEN_OTC}/tpex_mainboard_quotes`, to: (key) => `${TPEX}/afterTrading/dailyQuotes?type=EW&date=${slash(key)}&response=json`, title: "上櫃股票行情", width: 10, cells: { 0: "SecuritiesCompanyCode", 1: "CompanyName", 2: "Close", 3: "Change", 4: "Open", 5: "High", 6: "Low", 8: "TradingShares", 9: "TransactionAmount" } },
    flows: { from: `${OPEN_OTC}/tpex_3insti_daily_trading`, to: (key) => `${TPEX}/insti/dailyTrade?type=Daily&sect=EW&date=${slash(key)}&response=json`, title: "三大法人買賣明細資訊", width: 24, cells: { 0: "SecuritiesCompanyCode", 1: "CompanyName", 10: "ForeignInvestorsInclude MainlandAreaInvestors-Difference", 13: "SecuritiesInvestmentTrustCompanies-Difference", 22: "Dealers-Difference" } },
    margin: { from: `${OPEN_OTC}/tpex_mainboard_margin_balance`, to: (key) => `${TPEX}/margin/balance?date=${slash(key)}&response=json`, title: "融資融券餘額", width: 20, cells: { 0: "SecuritiesCompanyCode", 1: "CompanyName", 6: "MarginPurchaseBalance" } }
  };

  OTC.totals = { from: `${OPEN_OTC}/tpex_3insti_summary`, to: (key) => `${TPEX}/insti/summary?type=Daily&date=${slash(key)}&response=json`, title: "三大法人買賣金額彙總表", width: 4, cells: { 0: "Investor", 3: "Net" } };

  function otcTable(kind, rows) {
    const { title, width, cells } = OTC[kind];
    const names = Object.entries(cells);
    const missing = names.filter(([, name]) => rows.length && !(name in rows[0])).map(([, name]) => name);
    if (missing.length) throw new Error(`櫃買欄位改了：${missing.join("、")}`);
    const data = rows.map((row) => { const out = Array(width).fill(""); names.forEach(([at, name]) => { out[at] = row[name]; }); return out; });
    return { stat: "ok", tables: [{ title, data }] };
  }

  const rocKey = (text) => String(text || "").replace(/^(\d{3})(\d{2})(\d{2})$/, (_, year, month, day) => `${Number(year) + 1911}${month}${day}`);

  /* ---------- Quotes 盤中價（只給私人中繼用） ---------- */

  // Yahoo 股市的一列換成證交所即時報價的欄位，讓既有解析程式直接讀
  const INDEX_SYMBOLS = { t00: "^TWII", o00: "^TWOII" };
  const INDEX_CODES = { "^TWII": "t00", "^TWOII": "o00" };
  function yahooToMis(row) {
    const raw = (value) => (value && typeof value === "object" ? value.raw : value) ?? "-";
    const time = Date.parse(row.regularMarketTime || "");
    if (!Number.isFinite(time)) return null;
    const local = new Date(time + 8 * 3600000).toISOString();
    const volume = Number(raw(row.volume));
    const code = INDEX_CODES[row.symbol] || String(row.symbol || "").split(".")[0];
    return {
      c: code, n: row.symbolName || "", ex: row.exchange === "TWO" ? "otc" : "tse",
      z: raw(row.price), y: raw(row.regularMarketPreviousClose), o: raw(row.regularMarketOpen), h: raw(row.regularMarketDayHigh), l: raw(row.regularMarketDayLow),
      v: volume > 0 ? String(Math.round(volume / 1000)) : "-", d: local.slice(0, 10).replace(/-/g, ""), t: local.slice(11, 19), tlong: String(time)
    };
  }
  const misFromYahoo = (rows) => ({ msgArray: rows.map(yahooToMis).filter(Boolean), rtcode: "0000", rtmessage: "OK" });
  const yahooListUrl = (symbols) => `https://tw.stock.yahoo.com/_td-stock/api/resource/StockServices.stockList;symbols=${symbols.map(encodeURIComponent).join(",")}`;
  const channelsOf = (url) => String(new URL(url).searchParams.get("ex_ch") || "").split("|").filter(Boolean);
  // tse_2330.tw → 2330.TW；tse_t00.tw → ^TWII
  function channelSymbol(channel) {
    const [, market, code] = channel.match(/^(tse|otc)_(\w+)\.tw$/) || [];
    return code ? INDEX_SYMBOLS[code] || `${code.toUpperCase()}.${market === "otc" ? "TWO" : "TW"}` : "";
  }

  /* ---------- Routes 每個請求走哪條路 ---------- */

  // 這兩個網站的回應允許任何網頁直接讀（2026-12-23 實測回應標頭為 Access-Control-Allow-Origin: *）
  const DIRECT = [/^https:\/\/www\.twse\.com\.tw\/rwd\/zh\//, /^https:\/\/api\.finmindtrade\.com\/api\/v4\/data\?/];
  // 私人中繼只准讀這些網址；relay_script.txt 有同一份清單，測試會核對兩邊一致
  const RELAY = [
    /^https:\/\/mis\.twse\.com\.tw\/stock\/api\/getStockInfo\.jsp\?/,
    /^https:\/\/tw\.stock\.yahoo\.com\/_td-stock\/api\/resource\/StockServices\.stockList;symbols=/,
    /^https:\/\/tw\.stock\.yahoo\.com\/quote\/[0-9A-Z]+\/profile$/,
    /^https:\/\/query1\.finance\.yahoo\.com\/v8\/finance\/(chart\/|spark\?)/,
    /^https:\/\/ic\.tpex\.org\.tw\/(company_chain\.php\?stk_code|introduce\.php\?ic)=[0-9A-Z]+$/,
    /^https:\/\/www\.tpex\.org\.tw\/www\/zh-tw\/(afterTrading\/(dailyQuotes|tradingStock)|insti\/dailyTrade|margin\/balance|bulletin\/(pvChgRslt|revivt))\?/
  ];
  const isQuote = (url) => RELAY[0].test(url);

  function route(url, { feed = false, relay = false } = {}) {
    if (isQuote(url)) return "quote";
    if (feed) return "feed";
    if (DIRECT.some((pattern) => pattern.test(url))) return "direct";
    return relay && RELAY.some((pattern) => pattern.test(url)) ? "relay" : "none";
  }

  const api = { PACKS, OTC, trim, hasRows, otcTable, rocKey, isListed, misFromYahoo, yahooListUrl, channelSymbol, channelsOf, route, RELAY, DIRECT };
  globalScope.TwStockWebFeed = api;
  if (typeof module === "object" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : self);
