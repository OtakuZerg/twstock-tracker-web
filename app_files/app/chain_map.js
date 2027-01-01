"use strict";

/*
 * Industry chain map (v26)
 * 產業鏈地圖：把產業價值鏈平台的每個環節，配上法人買賣、股價與月營收。
 * 前半是純函式（不抓資料、不碰畫面），後半是畫面。環節名單由使用者的瀏覽器直接讀平台，只快取在本機，
 * 不隨程式散布（平台使用條款第七條）。
 */
(function attachChainMap(globalScope) {
  const I = globalScope.TwStockInsight;

  // 平台上的產業鏈代號；順序只影響還沒讀到資料時的排列
  const CHAINS = [
    ["D000", "半導體"], ["L000", "印刷電路板"], ["4100", "太空衛星科技"], ["5500", "資通訊安全"], ["U000", "金融"], ["5300", "人工智慧"], ["J000", "被動元件"], ["K000", "連接器"],
    ["I000", "通信網路"], ["F000", "電腦週邊"], ["G000", "平面顯示器"], ["H000", "觸控面板"], ["5400", "雲端運算"], ["5600", "大數據"], ["AD10", "智慧電網"], ["A300", "電動車輛"],
    ["6000", "自動化"], ["P000", "電機機械"], ["R000", "軟體服務"], ["R300", "電子商務"], ["5100", "區塊鏈"], ["5200", "金融科技"], ["5700", "體驗科技"], ["5800", "運動科技"],
    ["C100", "製藥"], ["C200", "醫療器材"], ["C300", "食品生技"], ["C400", "再生醫療"], ["3000", "汽車"], ["Q000", "鋼鐵"], ["N000", "石化及塑橡膠"], ["O000", "紡織"],
    ["1000", "水泥"], ["2000", "造紙"], ["M000", "食品"], ["S000", "建材營造"], ["T000", "交通運輸及航運"], ["V000", "貿易百貨"], ["W000", "油電燃氣"], ["B000", "休閒娛樂"],
    ["Y000", "文化創意"], ["X000", "其他"]
  ];
  const nameOf = (id) => CHAINS.find((chain) => chain[0] === id)?.[1] || "";
  const sum = (list) => list.reduce((total, value) => total + value, 0);
  const middle = (values) => { const list = values.filter(Number.isFinite); return list.length ? I.median(list) : null; };

  /* ---------- Share resets 面額變更與減資 ---------- */

  // 變更面額與減資會讓股價跳一段，拿來比三個月漲跌前要先換算；四張官方表的前五欄順序相同
  function parseResets(json) {
    const rows = json?.tables ? json.tables.flatMap((table) => table.data || []) : json?.data || [];
    return rows.map((row) => {
      const date = String(row[0]).replace(/\D/g, "");
      const [before, after] = [I.num(row[3]), I.num(row[4])];
      return { code: String(row[1]).trim(), date: `${Number(date.slice(0, -4)) + 1911}-${date.slice(-4, -2)}-${date.slice(-2)}`, ratio: before > 0 && after > 0 ? after / before : null };
    }).filter((row) => row.code && row.ratio);
  }

  const adjusted = (code, close, date, resets) => resets.filter((item) => item.code === code && item.date > date).reduce((price, item) => price * item.ratio, close);

  /* ---------- Segments 環節 ---------- */

  // facts：{ revenues, valuations, anchors: [{ months, date, closes }], resets }
  function member(row, facts) {
    const revenue = facts.revenues?.[row.code] || {};
    const moves = Object.fromEntries((facts.anchors || []).map((anchor) => {
      const close = anchor.closes?.[row.code];
      return [`m${anchor.months}`, close > 0 ? (row.close / adjusted(row.code, close, anchor.date, facts.resets || []) - 1) * 100 : null];
    }));
    return { ...row, ...moves, yoy: revenue.yoy ?? null, cumYoy: revenue.cumYoy ?? null, pe: facts.valuations?.[row.code]?.pe ?? null };
  }

  function segment(node, stocks, facts, mine = new Set()) {
    const rows = node.companies.map((company) => stocks.get(company.code)).filter(Boolean).map((row) => member(row, facts));
    const known = rows.filter((row) => Number.isFinite(row.inst5));
    // 資料到不到六成就不給中位數，免得只到一個市場時看起來像完整的數字
    const by = (key) => { const list = rows.map((row) => row[key]).filter(Number.isFinite); return list.length && list.length >= rows.length * 0.6 ? middle(list) : null; };
    const total = known.length ? sum(known.map((row) => row.inst5)) : null;
    const roleSum = (key) => (known.length ? sum(known.map((row) => row[key] || 0)) : null);
    // 影響合計最大的公司：和合計同方向、金額最大的兩家
    const same = known.filter((row) => row.inst5 * total > 0).sort((a, b) => Math.abs(b.inst5) - Math.abs(a.inst5));
    const weight = Math.abs(sum(same.map((row) => row.inst5)));
    return {
      id: node.id, name: node.name, parent: node.parent && node.parent !== node.name ? node.parent : "", stage: node.stage || "", rows, count: rows.length, unlisted: node.companies.length - rows.length,
      value: sum(rows.map((row) => row.value || 0)), inst5: total, foreign5: roleSum("foreign5"), trust5: roleSum("trust5"), dealer5: roleSum("dealer5"), buying: known.filter((row) => row.inst5 > 0).length, selling: known.filter((row) => row.inst5 < 0).length, known: known.length,
      margin5: sum(rows.map((row) => row.margin5 || 0)), pct: by("pct"), pct5: by("pct5"), m3: by("m3"), yoy: by("yoy"), cumYoy: by("cumYoy"),
      leaders: same.slice(0, 2), share: weight ? Math.abs(sum(same.slice(0, 2).map((row) => row.inst5))) / weight : 0, mine: rows.filter((row) => mine.has(row.code))
    };
  }

  // 合計常由一兩家大公司決定，所以先說是普遍還是集中，再說是誰
  function reading(item) {
    if (!item.known) return item.count ? "法人資料還沒到" : "沒有上市櫃公司";
    if (Math.abs(item.inst5) < item.value * 0.01) return "法人進出不明顯";
    const buy = item.inst5 > 0;
    const names = item.leaders.map((row) => row.name).join("、");
    if ((buy ? item.buying : item.selling) / item.known > 0.6 && item.known > 2) return `多數公司${buy ? "被買" : "被賣"}，最多是${item.leaders[0].name}`;
    return item.share >= 0.5 ? `${buy ? "買超" : "賣超"}主要來自${names}` : `${buy ? "買超" : "賣超"}分散，最多是${names}`;
  }

  // 有上中下游就照流程分段；沒有的用平台的大項，兩者都沒有就放在同一段
  function bands(segments) {
    const staged = segments.some((item) => item.stage);
    const result = new Map();
    segments.forEach((item) => {
      const key = staged ? item.stage || "其他" : item.parent;
      if (!result.has(key)) result.set(key, []);
      result.get(key).push(item);
    });
    const list = Array.from(result, ([name, items]) => ({ name, items }));
    return { list, flow: list.length > 1 && list.filter((band) => band.name !== "其他").every((band) => /^[上中下]游$/.test(band.name)), staged };
  }

  function build(id, nodes, stocks, facts, mine) {
    const segments = nodes.map((node) => segment(node, stocks, facts, mine));
    // 同一家公司會掛在好幾個環節，整條鏈的數字以公司為單位只算一次
    const rows = Array.from(new Map(segments.flatMap((item) => item.rows).map((row) => [row.code, row])).values());
    const known = rows.filter((row) => Number.isFinite(row.inst5));
    const roleSum = (key) => (known.length ? sum(known.map((row) => row[key] || 0)) : null);
    const ranked = segments.filter((item) => item.known && Math.abs(item.inst5) >= item.value * 0.01).sort((a, b) => b.inst5 - a.inst5);
    return {
      id, name: nameOf(id), segments, ...bands(segments), count: rows.length, inst5: known.length ? sum(known.map((row) => row.inst5)) : null, foreign5: roleSum("foreign5"), trust5: roleSum("trust5"), dealer5: roleSum("dealer5"), value: sum(rows.map((row) => row.value || 0)),
      pct: middle(rows.map((row) => row.pct)), pct5: middle(rows.map((row) => row.pct5)), m3: middle(rows.map((row) => row.m3)), yoy: middle(rows.map((row) => row.yoy)), mine: rows.filter((row) => mine?.has(row.code)),
      most: ranked[0]?.inst5 > 0 ? ranked[0] : null, least: ranked[ranked.length - 1]?.inst5 < 0 ? ranked[ranked.length - 1] : null
    };
  }

  // 跨產業鏈排名。大公司會同時撐起好幾個環節，同一家領頭的只留金額最大的一個，免得整排都在講同一家
  function rank(chains, direction, size = 6) {
    const seen = new Set();
    return chains.flatMap((chain) => chain.segments.map((item) => ({ ...item, chain })))
      .filter((item) => item.known > 2 && item.inst5 * direction > 0 && Math.abs(item.inst5) >= item.value * 0.01).sort((a, b) => (b.inst5 - a.inst5) * direction)
      .filter((item) => { const lead = item.leaders[0]?.code; if (seen.has(lead)) return false; seen.add(lead); return true; }).slice(0, size);
  }

  /* ---------- View 畫面 ---------- */

  const R = () => globalScope.TwStockInsightRenderer;
  const esc = (value) => R().esc(value);
  const percent = (value, digits = 1) => (Number.isFinite(value) ? I.signed(value, digits) : "-");
  const yi = (value) => (Number.isFinite(value) ? I.signed(Math.abs(value) < 5e6 ? 0 : value / 1e8, Math.abs(value) < 1e10 ? 1 : 0, " 億") : "-");
  const colored = (value, text) => (Number.isFinite(value) ? R().move(value, text) : "-");
  const METRICS = {
    foreign5: { label: "外資近 5 日", scale: (item) => item.foreign5 / (item.value || 1) / 0.4, text: (item) => yi(item.foreign5) },
    trust5: { label: "投信近 5 日", scale: (item) => item.trust5 / (item.value || 1) / 0.12, text: (item) => yi(item.trust5) },
    inst5: { label: "三大法人合計", scale: (item) => item.inst5 / (item.value || 1) / 0.4, text: (item) => yi(item.inst5) },
    pct5: { label: "股價近 5 日", scale: (item) => item.pct5 / 14, text: (item) => percent(item.pct5) },
    m3: { label: "股價近 3 個月", scale: (item) => item.m3 / 40, text: (item) => percent(item.m3, 0) },
    yoy: { label: "營收年增", scale: (item) => item.yoy / 80, text: (item) => percent(item.yoy, 0) }
  };
  const ui = { metric: "inst5", sort: "inst5", chainSort: "inst5" };
  const linkTo = (id, node = "") => `#chain-${id}${node ? `-${node}` : ""}`;
  const short = (name) => name.replace(/\s*[（(].*$/, "") || name; // 平台有些環節名稱後面帶一長串舉例
  const names = (rows) => rows.map((row) => short(row.name)).join("、");
  const revenueMonth = (facts) => { const months = Object.values(facts.revenues || {}).map((row) => row.yearMonth).filter(Boolean).sort(); return months.length ? `${Number(months[months.length - 1].slice(5))} 月` : ""; };
  const notes = (data) => [data.quoteNote, data.note].filter(Boolean).map((text) => `<p class="note" role="status">${esc(text)}</p>`).join("");
  const span = (data) => (data.complete === false ? `目前讀到的 ${data.daysRead} 天` : "近 5 日"); // 和大盤頁同一個說法
  const sortHead = (columns, sort, attribute, up = false) => `<thead><tr>${columns.map(([key, label, text]) => `<th${key === sort ? ` aria-sort="${up ? "ascending" : "descending"}"` : ""}${text ? ' class="text"' : ""}>${key ? `<button type="button" ${attribute}="${key}">${label}${key === sort ? (up ? " ↑" : " ↓") : ""}</button>` : label}</th>`).join("")}</tr></thead>`;
  const sorted = (rows, key) => rows.slice().sort((a, b) => (key === "name" ? a.name.localeCompare(b.name, "zh-Hant") : (b[key] ?? -Infinity) - (a[key] ?? -Infinity)));

  // 選營收時說快慢，其他時候說買賣集中在誰
  const pace = (item) => (Number.isFinite(item.yoy) && Number.isFinite(item.cumYoy) ? `今年累計 ${percent(item.cumYoy, 0)}，最近較${item.yoy > item.cumYoy ? "快" : "慢"}` : "累計營收還沒到齊");

  function card(chain, item, metric, current) {
    const info = METRICS[metric];
    const scale = info.scale(item);
    const strength = Number.isFinite(scale) ? Math.round(5 + Math.min(1, Math.abs(scale)) * 27) : 0;
    return `<a class="cm-card" href="${linkTo(chain.id, item.id)}"${item.id === current ? ' aria-current="true"' : ""} style="background:color-mix(in srgb,var(${scale < 0 ? "--down" : "--up"}) ${strength}%,var(--bg))">
      <span class="cm-name">${chain.staged && item.parent ? `<small>${esc(item.parent)}</small>` : ""}${esc(short(item.name))}</span><b>${esc(info.text(item))}</b>
      <span class="cm-read">${esc(metric === "yoy" ? pace(item) : reading(item))}</span>
      <span class="cm-facts">${item.buying}／${item.known} 檔買超　股價 ${percent(item.pct5)}　營收 ${percent(item.yoy, 0)}</span>
      ${item.mine.length ? `<span class="cm-mine">你的名單：${esc(names(item.mine))}</span>` : ""}</a>`;
  }

  function map(chain, metric, current) {
    return `<div class="cm-map${chain.flow ? " cm-flow" : ""}">${chain.list.map((band) => {
      const shown = band.items.filter((item) => item.count);
      const empty = band.items.filter((item) => !item.count);
      return `<div class="cm-band">${band.name ? `<h3>${esc(band.name)}</h3>` : ""}<div class="cm-grid">${shown.map((item) => card(chain, item, metric, current)).join("")}</div>
        ${empty.length ? `<p class="note">沒有上市櫃公司的環節：${esc(names(empty))}</p>` : ""}</div>`;
    }).join("")}</div>`;
  }

  const STOCK_COLUMNS = [["name", "股票"], ["pct", "今日"], ["pct5", "近 5 日"], ["m3", "近 3 個月"], ["foreign5", "外資 5 日"], ["trust5", "投信 5 日"], ["inst5", "合計 5 日"], ["margin5", "融資 5 日"], ["yoy", "營收年增"], ["cumYoy", "累計年增"], ["pe", "本益比"], ["", "分類", true]];

  function detail(item, data, facts) {
    const grade = globalScope.TwStockFrameworkView?.grade || (() => "");
    const own = new Set(item.mine.map((row) => row.code));
    const up = ui.sort === "inst5" && item.inst5 < 0; // 合計是賣超時，先列賣最多的
    const rows = up ? sorted(item.rows, "inst5").reverse() : sorted(item.rows, ui.sort);
    const since = facts.anchors?.find((anchor) => anchor.months === 3)?.date;
    return `<section id="segment"><div class="bar"><h2>${esc(item.name)}：${item.count} 檔</h2><a href="#cm-map" data-jump>回到地圖</a></div>
      <p>${esc(reading(item))}。${span(data)}外資 ${colored(item.foreign5, yi(item.foreign5))}、投信 ${colored(item.trust5, yi(item.trust5))}，三大法人合計 ${colored(item.inst5, yi(item.inst5))}，${item.buying} 檔買超、${item.selling} 檔賣超；${esc(revenueMonth(facts))}營收年增中位數 ${colored(item.yoy, percent(item.yoy, 0))}，${esc(pace(item))}。</p>
      <div class="scroll"><table>${sortHead(STOCK_COLUMNS, ui.sort, "data-chain-sort", up)}<tbody>${rows.map((row) => `<tr><th><a href="#stock-${esc(row.code)}">${esc(row.name)}</a><small>${esc(row.code)}${own.has(row.code) ? "　持股" : ""}</small></th>
        <td>${R().dayCell(row)}</td><td>${R().changeCell(row.change5, row.pct5)}</td><td>${colored(row.m3, percent(row.m3, 0))}</td><td>${colored(row.foreign5, yi(row.foreign5))}</td><td>${colored(row.trust5, yi(row.trust5))}</td><td>${colored(row.inst5, yi(row.inst5))}</td><td>${colored(row.margin5, yi(row.margin5))}</td><td>${colored(row.yoy, percent(row.yoy))}</td><td>${colored(row.cumYoy, percent(row.cumYoy))}</td><td>${Number.isFinite(row.pe) ? I.fmt(row.pe) : "-"}</td><td class="text">${grade(data.verdicts?.[row.code]?.grade)}</td></tr>`).join("")}</tbody></table></div>
      <p class="note">${since ? `近 3 個月從 ${esc(since)} 收盤算起，${facts.resetGaps?.length ? `${facts.resetGaps.join("、")}公司的面額變更與減資還沒讀到，漲跌可能失真；除權息沒有換算。` : "面額變更與減資已換算，除權息沒有。"}` : ""}${item.unlisted ? `另有 ${item.unlisted} 家興櫃、創櫃或當天沒有行情的公司沒有列入。` : ""}同一環節代表做的事情類似，不代表彼此有生意往來。</p></section>`;
  }

  function chainPage(chain, data, facts, metric, current) {
    const selected = chain.segments.find((item) => item.id === current && item.count);
    const bit = (item, word) => (item ? `${word}<a href="${linkTo(chain.id, item.id)}">${esc(short(item.name))}</a>（${colored(item.inst5, yi(item.inst5))}，${esc(reading(item))}）` : "");
    const line = [bit(chain.most, `法人${span(data)}買最多的是`), bit(chain.least, `${chain.most ? "賣最多的是" : `法人${span(data)}賣最多的是`}`)].filter(Boolean).join("；");
    return `<section class="lead"><p><a href="#chains">全部產業鏈</a></p><h1>${esc(chain.name)}產業鏈</h1>${notes(data)}<p>${line || `法人${span(data)}在這條鏈的進出不明顯`}。</p>
        ${chain.mine.length ? `<p>你的名單有 ${chain.mine.length} 檔在這條鏈：${esc(names(chain.mine))}。</p>` : ""}</section>
      <section id="cm-map"><div class="bar"><div class="seg" role="group" aria-label="顏色代表">${Object.entries(METRICS).map(([id, item]) => `<button type="button" data-chain-metric="${id}" aria-pressed="${metric === id}">${item.label}</button>`).join("")}</div>
          <label class="inline">換一條 <select data-chain-pick>${CHAINS.map(([id, name]) => `<option value="${id}"${id === chain.id ? " selected" : ""}>${esc(name)}</option>`).join("")}</select></label></div>
        ${map(chain, metric, selected?.id)}
        <p class="note cm-note">紅色是買超、上漲或成長，綠色相反，顏色越深幅度越大。股價與營收是環節內公司的中位數。同一家公司可能出現在好幾格，各格金額不能相加。點一格比較裡面的股票。</p></section>
      ${selected ? detail(selected, data, facts) : ""}`;
  }

  // 手機還讀不到產業鏈平台時，先用官方產業分類，每一格都是當天的官方數字
  function industryPage(data) {
    const list = sorted(data.industries.filter((group) => group.value > 0), ui.chainSort);
    return `<section class="lead"><h1>產業地圖</h1>${notes(data)}<p>這裡先列官方產業分類。點產業看裡面的股票。</p>
        <p class="note">上中下游的產業鏈來自櫃買中心的產業價值鏈平台，平台不允許公開轉載，手機要自己帶入：在電腦外掛的「手機」頁按「存成檔案」，再到<a href="#device">設定</a>選檔案。</p></section>
      <section><h2>各產業</h2><div class="scroll"><table>${sortHead([["name", "產業"], ["pct", "今日"], ["pct5", "近 5 日"], ["foreign5", "外資 5 日"], ["trust5", "投信 5 日"], ["inst5", "合計 5 日"], ["", "買賣狀況", true]], ui.chainSort, "data-chain-order")}<tbody>${list.map((group) => `<tr><th><a href="#group-industry-${encodeURIComponent(group.name)}">${esc(group.name)}</a><small>${group.count} 檔</small></th>
        <td>${R().changeCell(group.change, group.pct, "點")}</td><td>${R().changeCell(group.change5, group.pct5, "點")}</td><td>${colored(group.foreign5, yi(group.foreign5))}</td><td>${colored(group.trust5, yi(group.trust5))}</td><td>${colored(group.inst5, yi(group.inst5))}</td><td class="text">${esc(group.state)}</td></tr>`).join("")}</tbody></table></div>
        <p class="note cm-note">來源：證交所與櫃買中心三大法人買賣超日報、每日收盤行情。金額是每天買賣超股數乘當天收盤價。</p></section>`;
  }

  const CHAIN_COLUMNS = [["name", "產業鏈"], ["pct5", "近 5 日"], ["foreign5", "外資 5 日"], ["trust5", "投信 5 日"], ["inst5", "合計 5 日"], ["yoy", "營收年增"], ["own", "你的名單"], ["", "買最多的環節", true], ["", "賣最多的環節", true]];

  function overview(chains, data, facts, failed) {
    if (!chains.length && needsRelay()) return industryPage(data);
    const waiting = CHAINS.length - chains.length - failed;
    const list = (title, items) => `<div><h2>${title}</h2>${items.length ? `<ul class="cm-list">${items.map((item) => `<li><a href="${linkTo(item.chain.id, item.id)}"><b>${esc(short(item.name))}</b><small>${esc(item.chain.name)}</small></a><b>${colored(item.inst5, yi(item.inst5))}</b><span>${esc(reading(item))}</span></li>`).join("")}</ul>` : `<p class="muted">${waiting > 0 ? "還在讀取。" : "目前沒有。"}</p>`}</div>`;
    const ready = new Map(chains.map((chain) => [chain.id, chain]));
    const rows = sorted(CHAINS.map(([id, name]) => ({ id, name, own: ready.get(id)?.mine.length, ...ready.get(id) })), ui.chainSort);
    const cell = (item, id) => (item ? `<a href="${linkTo(id, item.id)}">${esc(short(item.name))}</a> ${colored(item.inst5, yi(item.inst5))}` : "-");
    const quoted = (items) => items.slice(0, 3).map((item) => `「${short(item.name)}」`).join(""); // 環節名稱本身常有頓號，用引號隔開
    const [into, out] = [rank(chains, 1), rank(chains, -1)];
    const lead = [into.length ? `法人${span(data)}買最多的是${quoted(into)}` : "", out.length ? `賣最多的是${quoted(out)}` : ""].filter(Boolean).join("；");
    return `<section class="lead"><h1>產業地圖</h1>${notes(data)}<p>${lead ? `${esc(lead)}。` : ""}點產業鏈看上中下游，再點環節比較裡面的股票。</p>
        ${waiting > 0 ? `<p class="note" role="status">已讀 ${chains.length}／${CHAINS.length} 條產業鏈，其餘在背景讀取；讀過的存在這個瀏覽器，一個月更新一次。</p>` : failed ? `<p class="note" role="status">有 ${failed} 條沒讀到。${unavailable()}</p>` : ""}</section>
      <section class="two">${list("法人買最多的環節", into)}${list("法人賣最多的環節", out)}</section>
      <section><h2>全部產業鏈</h2><div class="scroll"><table>${sortHead(CHAIN_COLUMNS, ui.chainSort, "data-chain-order")}<tbody>${rows.map((row) => `<tr><th><a href="${linkTo(row.id)}">${esc(row.name)}</a><small>${row.segments ? `${row.count} 檔` : "還沒讀取"}</small></th>
        <td>${colored(row.pct5, percent(row.pct5))}</td><td>${colored(row.foreign5, yi(row.foreign5))}</td><td>${colored(row.trust5, yi(row.trust5))}</td><td>${colored(row.inst5, yi(row.inst5))}</td><td>${colored(row.yoy, percent(row.yoy, 0))}</td><td>${row.own ? `${row.own} 檔` : "-"}</td><td class="text wrap">${cell(row.most, row.id)}</td><td class="text wrap">${cell(row.least, row.id)}</td></tr>`).join("")}</tbody></table></div>
        <p class="note cm-note">近 5 日與營收年增（${esc(revenueMonth(facts))}）是成員中位數。大公司會同時屬於好幾條鏈，各列金額不能相加；排行裡同一家公司領頭的環節只列一次。分類來自<a href="https://ic.tpex.org.tw/" target="_blank" rel="noopener">產業價值鏈資訊平台</a>。這是整理好的數字，不是買賣建議。</p></section>`;
  }

  /* ---------- Page 頁面流程 ---------- */

  const RESET_TABLES = [
    (from, to) => `https://www.twse.com.tw/rwd/zh/change/TWTB8U?startDate=${from}&endDate=${to}&response=json`, (from, to) => `https://www.twse.com.tw/rwd/zh/reducation/TWTAUU?startDate=${from}&endDate=${to}&response=json`,
    (from, to) => `https://www.tpex.org.tw/www/zh-tw/bulletin/pvChgRslt?startDate=${slash(from)}&endDate=${slash(to)}&response=json`, (from, to) => `https://www.tpex.org.tw/www/zh-tw/bulletin/revivt?startDate=${slash(from)}&endDate=${slash(to)}&response=json`
  ];
  const slash = (key) => `${key.slice(0, 4)}/${key.slice(4, 6)}/${key.slice(6)}`;
  const DAY = 24 * 3600 * 1000;
  const loaded = new Map();
  const missed = new Map(); // 沒讀到的產業鏈與時間，一分鐘內不重複要求
  let resets = [];
  let resetGaps = ["上市", "上櫃"]; // 哪個市場的面額變更與減資還沒讀到；手機要接上中繼才讀得到櫃買這兩張表
  let resetJob = null;
  let context = null;
  let queue = [];
  let working = 0;
  let timer = 0;
  let last = "";

  // 手機網頁版要先接上使用者自己的中繼才讀得到平台；外掛則是平台暫時沒有回應
  const needsRelay = () => Boolean(globalScope.TwStockWebEnv && !globalScope.TwStockWebEnv.hasRelay?.());
  const unavailable = () => (needsRelay() ? '到<a href="#device">設定</a>接上即時價中繼後就能看這一頁。' : "產業價值鏈平台這次沒有回應，一分鐘後重開這頁會再試。");

  const redraw = () => { clearTimeout(timer); timer = setTimeout(() => context?.redraw(), 300); };

  function loadResets(date) {
    const C = globalScope.TwStockInsightController;
    if (resetJob || !C || !date) return;
    resetJob = (async () => {
      const saved = await C.cacheGet("chain:resets");
      resets = saved?.rows || [];
      if (saved) { resetGaps = saved.gaps || []; redraw(); }
      if (saved && Date.now() - saved.at < DAY) return;
      const to = date.replace(/-/g, "");
      const from = `${Number(to.slice(0, 4)) - 1}${to.slice(4, 6)}01`;
      const lists = await Promise.all(RESET_TABLES.map(async (url) => {
        try { return parseResets(JSON.parse(await C.getText(url(from, to), new URL(url(from, to)).hostname, { timeoutMs: 60000 }))); } catch (error) { console.info("share reset table unavailable", error?.message); return null; }
      }));
      resetGaps = [["上市", lists.slice(0, 2)], ["上櫃", lists.slice(2)]].filter(([, pair]) => pair.some((rows) => !rows)).map(([name]) => name);
      if (lists.every((rows) => !rows)) return;
      resets = Array.from(new Map([...resets, ...lists.flatMap((rows) => rows || [])].map((row) => [`${row.code}|${row.date}`, row])).values());
      await C.cacheSet("chain:resets", { at: resetGaps.length ? Date.now() - DAY + 1800000 : Date.now(), rows: resets, gaps: resetGaps });
      redraw();
    })().catch((error) => console.warn("share resets failed", error?.message));
  }

  // 一次讀兩條，正在看的排最前面；離開這一頁就停
  function load(ids, first = false) {
    const due = ids.filter((id) => !loaded.has(id) && !queue.includes(id) && !(Date.now() - (missed.get(id) || 0) < 60000));
    queue = first ? [...due, ...queue] : [...queue, ...due];
    const next = async () => {
      const id = queue.shift();
      if (!id) return;
      working += 1;
      const nodes = await context.source.chain(id).catch(() => []);
      working -= 1;
      if (nodes.length) { loaded.set(id, nodes); missed.delete(id); } else missed.set(id, Date.now());
      redraw();
      if (/^#chains?\b/.test(globalScope.location.hash)) next(); else queue = [];
    };
    while (working < 2 && queue.length) next();
  }

  function show(host, input) {
    context = { ...input, host };
    const { id, segment: current, data, stocks, source } = input;
    if (!source.chain) { host.innerHTML = '<section class="lead"><h1>產業地圖</h1><p>這個版本讀不到產業價值鏈平台，請用 Chrome 外掛開這一頁。</p></section>'; return; }
    loadResets(data.date);
    const facts = { ...source.chainFacts(), resets, resetGaps };
    const mine = new Set(data.mine.filter((item) => !item.removable).flatMap((item) => item.codes));
    const make = (key) => build(key, loaded.get(key), stocks, facts, mine);
    if (!id) {
      load(CHAINS.map((chain) => chain[0]));
      host.innerHTML = overview(CHAINS.filter((chain) => loaded.has(chain[0])).map((chain) => make(chain[0])), data, facts, missed.size);
      last = "";
      return;
    }
    load([id], true);
    if (!loaded.has(id)) {
      host.innerHTML = `<section class="lead"><p><a href="#chains">全部產業鏈</a></p><h1>${esc(nameOf(id) || "產業鏈")}</h1><p role="status">${missed.has(id) ? unavailable() : "正在讀取這條產業鏈，第一次約需幾秒。"}</p></section>`;
      return;
    }
    const chain = make(id);
    // 重畫後把鍵盤焦點放回同一個按鈕或格子
    const active = host.contains(document.activeElement) ? document.activeElement : null;
    const focus = active?.dataset.chainMetric ? `[data-chain-metric="${active.dataset.chainMetric}"]` : active?.dataset.chainSort ? `[data-chain-sort="${active.dataset.chainSort}"]` : active?.classList.contains("cm-card") ? `.cm-card[href="${active.getAttribute("href")}"]` : "";
    host.innerHTML = chainPage(chain, data, facts, ui.metric, current);
    if (focus) host.querySelector(focus)?.focus({ preventScroll: true });
    const selected = chain.segments.find((item) => item.id === current);
    if (selected) source.watch?.(selected.rows.map((row) => row.code));
    // 剛點進一個環節才捲到比較表；資料更新造成的重畫和按「返回」維持原位置
    const key = `${id}-${current}`;
    if (selected && key !== last && !input.returning) requestAnimationFrame(() => document.getElementById("segment")?.scrollIntoView({ block: "start" }));
    last = key;
  }

  globalScope.document?.addEventListener("click", (event) => {
    const button = event.target.closest?.("[data-chain-metric],[data-chain-sort],[data-chain-order]");
    if (!button || !context) return;
    if (button.dataset.chainMetric) ui.metric = button.dataset.chainMetric;
    if (button.dataset.chainSort) ui.sort = button.dataset.chainSort;
    if (button.dataset.chainOrder) ui.chainSort = button.dataset.chainOrder;
    context.redraw();
    if (button.dataset.chainOrder) document.querySelector(`[data-chain-order="${button.dataset.chainOrder}"]`)?.focus({ preventScroll: true });
  });
  globalScope.document?.addEventListener("change", (event) => { if (event.target.matches?.("[data-chain-pick]")) globalScope.location.hash = linkTo(event.target.value).slice(1); });

  globalScope.TwStockChainMap = { CHAINS, parseResets, adjusted, segment, reading, bands, build, rank, linkTo, show };
})(typeof globalThis !== "undefined" ? globalThis : self);
