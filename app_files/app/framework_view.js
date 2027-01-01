"use strict";

/*
 * Framework view (v23)
 * 個股頁：最上面是分類與一句話，其餘依「公司 → 基本面 → 財務驗證 → 估值 → 技術與籌碼」排列，細節收合。
 */
{
  const I = globalThis.TwStockInsight;
  const R = globalThis.TwStockInsightRenderer;
  const F = globalThis.TwStockFramework;
  const { esc, change, changes, changeCell, move, table } = R;
  const { fmt, signed, priceText } = I;
  const L = globalThis.TwStockMethodView;
  const ok = Number.isFinite;
  const yi = (value, digits = 1) => (ok(value) ? fmt(value / 1e8, digits) : "缺");
  const pct = (value, digits = 1) => (ok(value) ? `${fmt(value, digits)}%` : "缺");
  const times = (value, digits = 1) => (ok(value) ? `${fmt(value, digits)} 倍` : "無法計算");
  const rank = (value) => (ok(value) ? `第 ${fmt(value, 0)} 百分位` : "歷史不足");
  const stockLink = (row) => `<a href="#stock-${esc(row.code)}">${esc(row.name)}</a><small>${esc(row.code)}</small>`;

  const grade = (item) => (item ? `<span class="grade grade-${esc(item.id)}">${esc(item.label)}</span>` : '<span class="muted">讀取中</span>');
  const more = (id, label, body, open) => `<details class="more" data-insight-section="${id}"${open?.has(id) ? " open" : ""}><summary>${esc(label)}</summary>${body}</details>`;

  /* ---------- 5 questions 五個問題 ---------- */

  const FIELDS = {
    products: ["營收組成", "各產品線占比與獲利貢獻"], customers: ["主要客戶", "客戶、終端市場、地區、集中度"], rivals: ["競爭者與市占", "台灣與全球對手、市占率"],
    moat: ["護城河證據", "認證時間、合格供應商數、續約率、經常性收入占比"], growth: ["成長來源", "訂單、新產品、擴產、併購"]
  };

  function questions(item, notes) {
    const { model: m, profile, chains, peers, framework: f } = item;
    const last = m.quarters?.[m.quarters.length - 1] || {};
    const place = chains.slice(0, 3).map((chain) => `${chain.industry}${chain.stage || ""}：${chain.node.replace(/\(.*$/, "")}`);
    const annual = [];
    (m.quarters || []).filter((row) => row.date.endsWith("12-31")).forEach((row) => {
      const until = m.quarters.filter((quarter) => quarter.date <= row.date);
      const margin = I.trailing(until, "grossProfit") / I.trailing(until, "revenue") * 100;
      if (ok(margin) && margin !== 0) annual.push(`${row.date.slice(0, 4)} 年 ${fmt(margin)}%`);
    });
    const own = peers?.me;
    const moat = m.kind === "financial" ? `ROE 近四季 ${pct(f.balance.last?.roe)}。` : [
      annual.length ? `年毛利率 ${annual.slice(-4).join("、")}` : "",
      ok(own?.gm) && ok(peers.gmMed) && peers.gmN >= 3 ? `今年累計 ${fmt(own.gm)}%，同環節 ${peers.gmN} 家中位數 ${fmt(peers.gmMed)}%` : "",
      ok(f.balance.last?.roic) ? `ROIC ${fmt(f.balance.last.roic)}%` : ""
    ].filter(Boolean).join("；");
    const growth = [m.revenue ? `累計營收年增 ${signed(m.revenue.cumYoy)}` : "", m.kind !== "financial" && ok(f.balance.last?.contract) ? `合約負債 ${yi(f.balance.last.contract)} 億` : ""].filter(Boolean).join("；");
    // 顯示順序：自己的筆記、查證過的公司介紹、自動整理的公開資料
    const intro = item.intro;
    const need = (key, text) => {
      const mine = notes[key]?.trim();
      const known = intro?.[key];
      const missing = known?.text ? known.missing : known?.missing || text;
      return [mine ? `<span class="mine">${esc(mine)}</span>` : "", missing && !mine ? `<span class="todo">待查：${esc(missing)}</span>` : ""].filter(Boolean).join("<br>");
    };
    const cite = (known) => (known?.sources || []).map((at) => intro.sources?.[at]).filter((source) => /^https?:\/\//.test(source?.url || "")).map((source) => `<a href="${esc(source.url)}" target="_blank" rel="noopener">${esc(source.title)}${source.publisher || source.date ? `（${esc([source.publisher, source.date].filter(Boolean).join("，"))}）` : ""}</a>`).join("、");
    const body = (key, auto) => {
      const known = intro?.[key];
      if (!known?.text) return auto ? `${auto}<br>` : "";
      const links = cite(known);
      return `${esc(known.text)}${links ? `<small class="facts">來源：${links}</small>` : ""}${key === "growth" && intro.ai?.text ? `<small class="facts">AI 營收：${esc(intro.ai.text)}　來源：${cite(intro.ai)}</small>` : ""}${auto && (key !== "products" || intro.basic) ? `<small class="facts">${auto}</small>` : ""}`;
    };
    const rows = [
      ["products", "賣什麼？", esc(profile.business || (m.industry ? `官方產業分類：${m.industry}` : "")), profile.business ? "各產品線占比" : "主要業務與各產品線占比"],
      ["customers", "賣給誰？", place.length ? `供應鏈位置：${esc(place.join("、"))}` : "", "客戶名單與集中度"],
      ["rivals", "跟誰競爭？", peers?.rows?.length ? `同環節規模接近：${peers.rows.slice(0, 5).map((row) => `<a href="#stock-${esc(row.code)}">${esc(row.name)}</a>`).join("、")}` : "", "市占率"],
      ["moat", "客戶為什麼選它？", esc(moat), "認證、供應商數、續約率、WACC"],
      ["growth", "未來靠什麼成長？", esc(growth), "訂單、新產品、擴產時程"]
    ];
    const form = Object.entries(FIELDS).map(([key, [label, hint]]) => `<label>${esc(label)}<textarea rows="2" data-insight-note="${key}" placeholder="${esc(hint)}；請附期間與來源">${esc(notes[key] || "")}</textarea></label>`).join("");
    const absent = globalThis.TwStockWebEnv && !item.introsReady
      ? "手機版不附公司介紹。在電腦外掛的「手機」頁按「存成檔案」，再到這裡的「設定」選檔案，就會顯示。"
      : "這檔還沒有查證過的公司介紹，先顯示官方分類與自動整理的資料。";
    const coverage = !intro ? absent : intro.basic ? "公司文件待補。以下先列官方分類與已取得的財務資料，產品占比、市占與客戶資訊仍待查證。" : "";
    return { rows: `${coverage ? `<p class="coverage">${coverage}</p>` : ""}${intro?.summary ? `<p style="margin-bottom:10px">${esc(intro.summary)}</p>` : ""}<dl class="five">${rows.map(([key, label, text, need_]) => `<div><dt>${label}</dt><dd>${body(key, text)}${need(key, need_)}</dd></div>`).join("")}</dl>${intro?.risks?.length ? `<p style="margin-top:10px"><b>公司特有風險：</b>${esc(intro.risks.map((risk) => risk.text.replace(/。$/, "")).join("；"))}。<small class="facts">來源：${cite({ sources: [...new Set(intro.risks.flatMap((risk) => risk.sources || []))] })}</small></p>` : ""}${intro ? `<p class="note">公司介紹整理日期 ${esc(intro.asOf || "待查")}，之後的變化要看最新公告與法說會。</p>` : ""}`,
      form: `<div class="edit" style="max-width:720px">${form}<p class="note">這些沒有免費的公開資料可以自動抓。只存在這個瀏覽器，不會上傳。</p>
        <p><a href="https://mops.twse.com.tw/mops/#/web/t100sb07_1" target="_blank" rel="noopener">法說會</a>　<a href="https://ic.tpex.org.tw/company_chain.php?stk_code=${encodeURIComponent(m.code)}" target="_blank" rel="noopener">產業價值鏈</a>　<a href="https://tw.stock.yahoo.com/quote/${encodeURIComponent(m.code)}/news" target="_blank" rel="noopener">新聞</a></p></div>` };
  }

  /* ---------- 5 checks 五大量化檢查 ---------- */

  function checks(item) {
    const { framework: f, model: m } = item;
    const filter = f.growth;
    const quality = [["長期資本報酬", f.balance.annual.length ? f.balance.annual.slice(-4).map((row) => `${row.date.slice(0, 4)} 年 ROE ${pct(row.roe)}${m.kind === "general" ? `、ROIC ${pct(row.roic)}` : ""}`).join("；") : "歷史不足"],
      ...(m.kind === "general" ? [["自由現金流", f.fcfYears.length ? f.fcfYears.map((row) => `${row.year} 年 ${yi(row.fcf)} 億`).join("；") : "歷史不足"]] : []), ["可量化的護城河", "待查，見上面的「客戶為什麼選它」"]];
    return `<dl class="five">${f.checks.map((check) => `<div><dt>${esc(check.label)}</dt><dd><span class="state">${esc(check.state)}</span>${esc(check.line)}${check.facts.length ? `<small class="facts">${check.facts.map(([label, value]) => `${esc(label)} <b>${esc(value)}</b>`).join("　")}</small>` : ""}</dd></div>`).join("")}</dl>
      <h3 style="margin:18px 0 6px">${filter.line}% 成長篩選：${filter.known ? `${filter.known} 項中 ${filter.met} 項達標` : "缺資料"}</h3>
      <p>${filter.items.map((row) => `${esc(row.label)} <b>${ok(row.value) ? signed(row.value) : "無法計算"}</b>`).join("　")}</p>
      ${more("quality", "優質企業條件", `<dl class="five">${quality.map(([label, text]) => `<div><dt>${esc(label)}</dt><dd>${esc(text)}</dd></div>`).join("")}</dl><p class="note">優質企業不必年年成長 ${filter.line}%，兩個篩選分開看。</p>`, item.open)}`;
  }

  /* ---------- Financial verification 財務驗證 ---------- */

  function verification(item) {
    const { model: m, framework: f, open } = item;
    const r = m.revenue;
    const last = m.quarters[m.quarters.length - 1];
    const byMonth = new Map(m.monthly.map((row) => [row.yearMonth, row]));
    const yearAgo = (row) => byMonth.get(`${row.year - 1}-${row.yearMonth.slice(5)}`);
    const months = table(["月份", "營收（億）", "去年同月", "月增", "年增", "累計（億）", "去年累計", "累計年增"], m.monthly.slice(-12).reverse().map((row) => [esc(row.yearMonth), yi(row.revenue, 2), yi(yearAgo(row)?.revenue, 2), change(row.mom), change(row.yoy), yi(row.cumulative, 1), yi(yearAgo(row)?.cumulative, 1), change(row.cumYoy)]));
    const recent = m.quarters.slice(-8).reverse();
    const cell = (value, qoq, yoy) => `${value}<small>${signed(qoq)}／${signed(yoy)}</small>`;
    const financial = m.kind === "financial";
    const profit = financial
      ? table(["季度", "淨收益（億）", "淨利（億）", "EPS（元）"], recent.map((row) => [esc(row.period), cell(yi(row.revenue), row.revenueQoq, row.revenueYoy), cell(yi(row.netIncome), row.netIncomeQoq, row.netIncomeYoy), cell(fmt(row.eps, 2), row.epsQoq, row.epsYoy)]))
      : table(["季度", "營收（億）", "毛利（億）", "營業利益（億）", "淨利（億）", "EPS（元）"], recent.map((row) => [esc(row.period), cell(yi(row.revenue), row.revenueQoq, row.revenueYoy), cell(yi(row.grossProfit), row.grossQoq, row.grossYoy), cell(yi(row.operatingIncome), row.operatingQoq, row.operatingYoy), cell(yi(row.netIncome), row.netIncomeQoq, row.netIncomeYoy), cell(fmt(row.eps, 2), row.epsQoq, row.epsYoy)]));
    const point = (value, diff) => `${pct(value)}<small>${ok(diff) ? signed(diff, 1, " 點") : ""}</small>`;
    const margins = financial ? "" : table(["季度", "毛利率", "營益率", "淨利率"], recent.map((row) => [esc(row.period), point(row.grossMargin, row.grossMarginYoy), point(row.operatingMargin, row.operatingMarginYoy), point(row.netMargin, row.netMarginYoy)]));
    const cash = m.kind !== "general" ? "" : table(["季度", "營業現金流（億）", "資本支出（億）", "自由現金流（億）", "折舊（億）"], m.cashflow.quarterly.slice(-8).reverse().map((row) => [esc(row.period), yi(row.ocf), yi(row.capex), yi(row.fcf), yi(row.depreciation)]));
    const bridges = [[`${f.eps.period} 和去年同季`, f.eps.quarter], ["近四季和前四季", f.eps.year]].filter(([, value]) => value);
    const sources = bridges.length ? table(["影響 EPS 的來源（元）", ...bridges.map(([label]) => label)], [...bridges[0][1].items.map((row, index) => [esc(row.label), ...bridges.map(([, value]) => esc(signed(value.items[index].value, 2, "")))]), ["合計", ...bridges.map(([, value]) => `<b>${esc(signed(value.change, 2, ""))}</b>`)]]) : "";
    return `<p>${r ? `${esc(r.yearMonth)} 營收 ${yi(r.revenue)} 億，年增 ${change(r.yoy)}；累計年增 ${change(r.cumYoy)}。${r.restated ? `年增採公司申報的去年數字（去年已重編）；用去年原本公布的數字算是 ${signed(r.restated.yoy)}、累計 ${signed(r.restated.cumYoy)}。` : ""}` : "沒有月營收。"}${financial ? "" : esc(F.epsReading(f.eps.quarter))}</p>
      ${more("months", "近 12 個月營收", months, open)}
      ${more("profit", `近 8 季損益${last ? `（到 ${last.period}）` : ""}`, `<p class="note">小字是季增／年增。</p>${profit}`, open)}
      ${margins ? more("margins", `各季獲利率：${m.margins.label}`, `<p class="note">小字是和去年同季差幾個百分點。</p>${margins}`, open) : ""}
      ${cash ? more("cash", `現金流：近四季自由現金流 ${yi(m.cashflow.ttm.fcf)} 億`, cash, open) : ""}
      ${financial ? "" : more("eps", "EPS 成長從哪來", `<p>${esc(F.epsReading(f.eps.quarter))}</p>${sources}<p class="note">依序替換每個因素算出來的估計。業外裡的匯兌損益、一次性處分利益，以及併購帶來的成長，免費資料沒有分開，要看財報附註。</p>`, open)}
      ${more("self", "自結獲利", '<p>公司公布自結時會出現在上面的「公告」，更早的要到公開資訊觀測站查。自結未經會計師查核，不會拿來改變 A–D 分類。</p><p><a href="https://mops.twse.com.tw/mops/#/web/t05st01" target="_blank" rel="noopener">公開資訊觀測站重大訊息</a></p>', open)}`;
  }

  /* ---------- Valuation 估值 ---------- */

  function valuation(item) {
    const { framework: f, peers, model: m, open } = item;
    const v = f.valuation;
    const general = m.kind === "general";
    const forward = `<label class="inline">你的明年 EPS 估計 <input inputmode="decimal" data-insight-note="forwardEps" value="${esc(item.notes?.forwardEps || "")}" placeholder="元"></label>`;
    const rows = [
      ["本益比（近四季）", times(v.pe), rank(v.pePercentile), times(v.peMedian), ok(peers?.peMed) ? times(peers.peMed) : "-"],
      ["股價淨值比", times(v.pb, 2), rank(v.pbPercentile), times(v.pbMedian, 2), "-"],
      ["PEG（本益比 ÷ 近四季 EPS 年增）", ok(v.peg) ? fmt(v.peg, 2) : "EPS 沒成長，不適用", "-", "-", "-"],
      ...(general ? [["EV/EBITDA", times(v.evEbitda), "-", "-", "-"], ["自由現金流殖利率", pct(v.fcfYield), "-", "-", "-"]] : []),
      ["現金殖利率", pct(v.dividendYield), "-", "-", "-"], ["股利支付率", pct(v.payout, 0), "-", "-", "-"],
      ["預估本益比", v.forwardPe ? times(v.forwardPe) : "待查", "-", "-", "-"]
    ];
    const pick = [["", "還沒定"], ["pe50", "本益比低於自己近五年中位數算 A"], ["peg1", "PEG 在 1 以下算 A"]];
    return `<p>本益比 ${times(v.pe)}，在自己近 ${fmt(v.years, 0)} 年的${rank(v.pePercentile)}（中位數 ${times(v.peMedian)}）${ok(peers?.peMed) ? `；同環節中位數 ${times(peers.peMed)}` : ""}。</p>
      ${more("valuation", "全部估值數字", `${table(["指標", "目前", "近五年位置", "近五年中位數", "同業中位數"], rows)}
        <div class="bar" style="margin-top:14px">${forward}</div><p class="note">法人預估 EPS 沒有免費來源，填自己的估計才會算預估本益比。市值用已發行股數乘現價；EBITDA＝營業利益加折舊與攤銷。</p>
        ${R.renderDividends(m)}`, open)}
      ${item.live ? `<label class="inline">A 和 B 的分界 <select data-ab-line>${pick.map(([value, label]) => `<option value="${value}"${(item.line || "") === value ? " selected" : ""}>${label}</option>`).join("")}</select></label>` : ""}`;
  }

  /* ---------- Technicals and flows 技術與籌碼 ---------- */

  function technical(item) {
    const { model: m, framework: f, open } = item;
    const t = m.technical;
    if (!t.ready) return "<p>交易日不足。</p>";
    const over = f.overhead;
    const lines = table(["均線", "價位", "現價離它"], [["月線（20 日）", 20], ["季線（60 日）", 60], ["半年線（120 日）", 120], ["年線（240 日）", 240]].map(([label, days]) => [label, priceText(t[`ma${days}`]), change(t[`bias${days}`])]));
    const strength = f.strength.filter((row) => ok(row.own));
    return `<p>${esc(F.overheadReading(over))}${esc(t.volumeText)}。</p>
      ${over?.zones.length ? table(["上方賣壓區", "占近一年成交量", "離現價"], over.zones.map((zone) => [`${priceText(zone.low)}～${priceText(zone.high)}`, pct(zone.share, 0), signed(zone.distance)])) : ""}
      ${more("lines", "均線、前波高點與相對強弱", `<div class="two"><div>${lines}</div><div>${table(["上方壓力", "來由", "離現價"], t.resistances.map((row) => [priceText(row.price), esc(row.reason), signed(row.distancePct)]), { empty: "近一年沒有更高的價位" })}</div></div>
        ${strength.length ? table(["漲跌幅", m.name, "加權指數", "贏大盤", "同業中位數"], strength.map((row) => [`近 ${row.months} 個月（從 ${row.date.slice(5).replace("-", "/")}）`, change(row.own), change(row.index), signed(row.excess, 1, " 點"), ok(row.peers) ? change(row.peers) : "-"])) : ""}
        <p>RSI14 ${fmt(t.rsi, 0)}；離 52 週高點 ${signed(t.fromHighPct)}；20 日均量 ${fmt(t.averageVolume20, 0)} 張，平均每天成交 ${fmt(t.turnover20 / 1e8, 2)} 億元。</p>
        <p class="note">${t.supports.length ? `前波低點與下方均線在 ${t.supports.map((row) => priceText(row.price)).join("、")}，只當參考價位，不代表跌到那裡會有撐。` : ""}上方賣壓用每日均價和成交量估算，不含已經換手的部分。</p>`, open)}`;
  }

  /* ---------- Foreign long, trust short 外資看長、投信看短 ---------- */

  const T = globalThis.TwStockFlowTrend;
  const G = globalThis.TwStockGroups;
  const lotsOf = (item) => (item ? move(item.sum, `${signed(item.sum, 0, "")} 張`) : '<span class="muted">天數不夠</span>');
  const shareOf = (value) => (ok(value) ? `占股本 ${signed(value, 2)}` : "");
  const buysOf = (item) => (item ? `${item.days} 天裡買超 ${item.buys} 天` : "");
  const flowTable = (rows) => table(["期間", "買賣超", "說明"], rows.filter(Boolean).map(([label, item, note]) => [label, lotsOf(item), esc([buysOf(item), note].filter(Boolean).join("，"))]));

  function trendSection(trend, open) {
    if (!trend?.count) return `<p>這檔的外資、投信買賣超還沒讀到。${globalThis.TwStockWebEnv ? "FinMind 每小時有次數上限，約一小時後再打開；上市股票也會在背景向證交所補。" : "背景正在補，約十分鐘。"}</p>`;
    const { foreign: a, trust: b } = trend;
    return `<div class="two"><div><h3>外資：看長期</h3><p><b>${esc(a.state.text)}</b>；${esc(T.runText(a.streak, trend.count))}${a.turn ? `，${esc(T.turnText(a.turn))}` : ""}。</p>
        ${flowTable([["近 5 日", a.five], ["近 20 日", a.twenty, shareOf(a.share20)], ["近 60 日", a.sixty, shareOf(a.share60)]])}</div>
      <div><h3>投信：看短期</h3><p><b>${esc(T.runText(b.streak, trend.count))}</b>${b.turn ? `，${esc(T.turnText(b.turn))}` : ""}；近 5 日${b.five ? `${b.five.sum > 0 ? "買超" : b.five.sum < 0 ? "賣超" : "沒有進出"}${b.five.sum ? ` ${fmt(Math.abs(b.five.sum), 0)} 張` : ""}` : "天數不夠"}。</p>
        ${flowTable([["近 5 日", b.five, shareOf(b.share5)], ["近 10 日", b.ten], ["近 20 日", b.twenty, shareOf(b.share20)]])}</div></div>
      ${trend.months.length > 1 ? more("months-flow", `每個月合計（${trend.months.length} 個月）`, table(["月份", "外資（張）", "投信（張）"], trend.months.slice().reverse().map((row, at) => [`${esc(row.month)}${at === 0 ? "（到目前）" : at === trend.months.length - 1 ? `（${row.days} 天）` : ""}`, move(row.foreign, signed(row.foreign, 0, "")), move(row.trust, signed(row.trust, 0, ""))])), open) : ""}
      <p class="note">買賣超是證交所、櫃買中心每天公布的股數，到 ${esc(trend.date)}。${esc(T.TESTED.short)}</p>`;
  }

  /* ---------- Yearly profits 每年獲利 ---------- */

  const kindBadges = (kind) => (kind ? [["ai", "AI"], ["growth", "成長"], ["defensive", "防禦"]].filter(([id]) => kind.groups[id]).map(([id, name]) => `<span class="state" title="${esc(G.RULES[id].rule)}">${name}股</span>`).join("") : "");
  const everyText = (item) => (item.every === null ? `資料不足（${item.known}／${item.total} 段有資料）` : item.every ? "每年都成長" : `${item.total} 段裡 ${item.rises} 段成長`);

  function yearlyTable(facts) {
    const { yearly, kind } = facts;
    const rows = [...yearly.years.map((row) => ({ label: `${row.year} 全年`, ...row })), ...(yearly.ytd ? [{ label: `${yearly.ytd.year - 1} 前${"一二三"[yearly.ytd.quarter - 1]}季`, base: true, ...(yearly.ytd.base || { missing: true }) }, { label: `${yearly.ytd.year} 前${"一二三"[yearly.ytd.quarter - 1]}季`, ...(yearly.ytd.now || { missing: true }) }] : []),
      ...(yearly.trailing?.base && !yearly.ytd?.base ? [{ label: "一年前的近四季", base: true, ...yearly.trailing.base }] : []), ...(yearly.trailing?.now && !yearly.ytd?.base ? [{ label: "近四季", ...yearly.trailing.now }] : [])];
    const core = kind.growth.core.key;
    const { net } = kind.growth;
    const thousand = (value) => (ok(value) ? fmt(value / 1e5, Math.abs(value) < 1e7 ? 2 : 1) : "-");
    const step = (judge, label) => { const found = judge.steps.find((item) => label.startsWith(item.label)); return !found || found.up === null ? "" : `<small>${ok(found.pct) ? change(found.pct) : found.to > 0 ? "轉虧為盈" : found.to > found.from ? "虧損縮小" : "虧損擴大"}</small>`; };
    return table(["期間", "營收（億）", `${kind.growth.coreName}（億）`, "淨利（億）", "EPS（元）", "來源"], rows.map((row) => (row.missing ? [esc(row.label), '<span class="muted">還沒讀到</span>', "", "", "", ""] : [esc(row.label), thousand(row.revenue), `${thousand(row[core])}${row.base ? "" : step(kind.growth.core, row.label)}`, `${thousand(row.net)}${row.base ? "" : step(kind.growth.net, row.label)}`, `${row.loss ? "虧損" : ok(row.eps) ? fmt(row.eps, 2) : "-"}${row.base || net.every !== null ? "" : step(kind.growth.eps, row.label)}`, `<a href="${esc(row.source.url)}" target="_blank" rel="noopener">${esc(row.source.name)}</a><small>${esc(row.period)}</small>`])));
  }

  function yearlySection(item) {
    const facts = item.facts;
    if (!facts) return "";
    const { yearly, kind } = facts;
    const { net, eps, core, coreName } = kind.growth;
    const ai = item.intro?.ai;
    const link = ai?.sources?.map((at) => item.intro.sources?.[at]).find((source) => /^https:\/\//.test(source?.url || ""));
    const reason = { ai: ai?.text ? `${esc(ai.text)}${link ? ` <a href="${esc(link.url)}" target="_blank" rel="noopener">${esc(link.title)}</a>` : ""}` : "", defensive: esc(kind.reasons.defensive) };
    const state = (value) => (value === null ? "還不能判斷" : value ? "符合" : "不符合");
    return `<section id="yearly"><h2>2022 年起每年獲利</h2>
      <p>${net.every === null && eps.known ? `每股盈餘：<b>${esc(everyText(eps))}</b>；` : ""}淨利：<b>${esc(everyText(net))}</b>；${esc(coreName)}：<b>${esc(everyText(core))}</b>。${kind.stability.worst?.pct < 0 ? `淨利掉最多的一次是 ${esc(kind.stability.worst.label)}，${change(kind.stability.worst.pct)}。` : ""}</p>
      ${yearlyTable(facts)}
      <p class="note" style="margin-top:8px">小字是和前一年比。${yearly.ytd ? `${yearly.ytd.year} 年還沒結束，只拿前${"一二三"[yearly.ytd.quarter - 1]}季和去年同期比，不推算全年。` : ""}淨利是歸屬母公司業主。${yearly.years.some((row) => row.epsOnly) ? "還沒有損益表的年度，先用證交所公布的收盤價除以本益比換算每股盈餘，股數變動大的公司會和財報有差距。" : ""}</p>
      ${more("kinds", `AI、成長、防禦：${[["ai", "AI"], ["growth", "成長"], ["defensive", "防禦"]].filter(([id]) => kind.groups[id]).map((row) => `${row[1]}股`).join("、") || "都不符合"}`, `<dl class="five">${Object.entries(G.RULES).map(([id, rule]) => `<div><dt>${rule.name}</dt><dd><span class="state">${id === "ai" && kind.groups.ai === null ? "還沒讀到名單" : `${state(kind.groups[id])}${id === "growth" && kind.epsOnly ? "（只看 EPS）" : ""}`}</span>${reason[id] || ""}<small class="facts">${esc(rule.rule)}　來源：${rule.sources.map((source) => `<a href="${esc(source.url)}" target="_blank" rel="noopener">${esc(source.name)}</a>`).join("、")}</small></dd></div>`).join("")}</dl>`, item.open)}</section>`;
  }

  function flows(item) {
    const { model: m, framework: f, open } = item;
    const { chips } = m;
    const windows = chips.windows || [];
    const names = { 1: "最近 1 日", 5: "近 5 日", 20: "近 20 日" };
    const lots = (value) => move(value, signed(value, 0, ""));
    const risk = f.margin;
    const e = risk?.estimate;
    const five = risk?.actual.changes.find((row) => row.days === 5)?.change;
    const trend = item.facts?.flow;
    return `${trendSection(trend, open)}
      <div class="two"${trend?.count ? "" : " hidden"} style="margin-top:14px"><div><h3>外資每日買賣超（張）</h3><div class="chart" id="foreignChart"></div></div><div><h3>投信每日買賣超（張）</h3><div class="chart" id="trustChart"></div></div></div>
      ${windows.length ? table(["買賣超（張）", "外資", "投信", "自營商", "合計"], windows.map((row) => [names[row.days], lots(row.foreign), lots(row.trust), lots(row.dealer), lots(row.total)])) : ""}
      <div${item.marginDays.length ? "" : " hidden"} style="margin-top:18px"><h3>融資餘額（張）</h3><p>${ok(five) ? `近 5 日融資${five > 0 ? "增加" : "減少"} ${fmt(Math.abs(five), 0)} 張。` : ""}</p><div class="chart" id="marginChart"></div></div>
      <h3 style="margin:22px 0 4px">融資追繳風險</h3>
      ${risk ? `<div class="two"><div><h4>實際數據（${esc(risk.actual.date)}）</h4>${table(["項目", "數字"], [["融資餘額", `${fmt(risk.actual.balance, 0)} 張`], ["融資使用率", pct(risk.actual.usage, 2)], ...risk.actual.changes.map((row) => [names[row.days].replace("最近 1 日", "單日"), ok(row.change) ? `${signed(row.change, 0, " 張")}<small>${signed(row.rate)}</small>` : "缺"])])}</div>
        <div><h4>推估值（不是公布數據）</h4>${e ? table(["項目", "推估"], [["融資平均成本", `${priceText(e.cost)} 元`], ["融資維持率", pct(e.maintenance, 0)], ...e.calls.map((row) => [`${row.line}% 追繳價${row.line === 120 ? "（現行標準）" : "（舊標準）"}`, `${priceText(row.price)} 元<small>${row.buffer > 0 ? `現價再跌 ${fmt(row.buffer)}% 會碰到` : "已經低於這個價位"}</small>`])]) : "<p>融資交易天數不足，無法推估。</p>"}</div></div>
        ${more("marginnote", "怎麼推估的", `<p class="note">${e ? `從 ${esc(e.since)} 起，每天新借的張數用當天均價、償還的張數依原成本比例扣除；目前餘額裡約 ${fmt(e.unknown, 0)}% 是更早借的，成本不明，用起始日均價代替。` : ""}融資比率用六成計算，個股若被調降成數，結果會不同。追繳看的是投資人整戶的擔保維持率，不是單一個股；2026 年 11 月 24 日起追繳標準由 130% 降為 120%，何時調回沒有公布，所以兩個價位都列。</p>`, open)}` : "<p>沒有融資資料，ETF 以外新上市或不能信用交易的股票會這樣。</p>"}
      <p class="note">法人資料到 ${esc(chips.date || "-")}。</p>`;
  }

  /* ---------- Peers 產業與同業 ---------- */

  function industry(item, ui) {
    const { chains, peers } = item;
    if (!chains.length || !peers) return `<p>${esc(item.chainNote || "產業價值鏈平台沒有收錄這檔。")}</p>`;
    const rows = [peers.me, ...peers.rows].map((row, index) => [index ? stockLink(row) : `${esc(row.name)}（本檔）<small>${esc(row.code)}</small>`, changeCell(row.change5, row.pct5), ...["foreign5", "trust5"].map((key) => (ok(row[key]) ? move(row[key], signed(row[key] / 1e8, 1, " 億")) : "-")), change(row.yoy), change(row.cum), ok(row.gm) ? pct(row.gm) : item.officialReady ? "-" : "讀取中", fmt(row.pe)]);
    const nodes = peers.options?.length > 1 ? `<label class="inline">換一個環節 <select data-insight-node>${peers.options.map((option) => `<option value="${option.index}"${option.selected ? " selected" : ""}>${esc(option.label)}</option>`).join("")}</select></label>` : "";
    return `<p>${esc(chains[0].industry)}${chains[0].stage ? `的${esc(chains[0].stage)}` : ""}，${esc(chains[0].node)}，同環節 ${peers.all} 家。${ui.group ? `所屬「${esc(ui.group.name)}」：${esc(ui.group.state)}，近 5 日外資 ${ok(ui.group.foreign5) ? signed(ui.group.foreign5 / 1e8, 0, " 億") : "還在讀取"}、投信 ${ok(ui.group.trust5) ? signed(ui.group.trust5 / 1e8, 0, " 億") : "還在讀取"}。` : ""}</p>${nodes}
      ${table(["公司", "近 5 日", "外資 5 日", "投信 5 日", "營收年增", "累計年增", "毛利率", "本益比"], rows)}<p class="note" style="margin-top:8px">列出營收規模最接近的公司，同環節不一定直接競爭。${chains[0].id ? `<a href="#chain-${esc(chains[0].industryId)}-${esc(chains[0].id)}">看整條產業鏈</a>` : ""}</p>`;
  }

  /* ---------- Announcements 公告 ---------- */

  function announcements(item) {
    const list = item.events || [];
    const missing = item.eventsMissing || [];
    const gap = missing.length ? `<p class="note">這次沒讀到${esc(missing.join("、"))}表，網站沒有回應；約 10 分鐘後重開會再讀。</p>` : "";
    if (!list.length) return missing.length ? gap : "<p>近兩週沒有處置、注意、除權息預告，或本機收到的重大訊息。</p>";
    return `<div>${list.slice(0, 12).map((row) => `<details class="more"><summary>${esc(row.date.slice(5).replace("-", "/"))}${row.time ? ` ${esc(row.time)}` : ""}　${esc(row.title)}${row.selfReported ? "（自結，未經會計師查核）" : ""}</summary><p class="mine">${esc(row.detail || "原表沒有其他說明。")}</p></details>`).join("")}</div>${gap}`;
  }

  function shareholders(item) {
    const list = item.holders || [];
    const last = list[list.length - 1];
    if (!last) return "";
    const before = list[list.length - 2];
    const first = list[0];
    const gap = (key, from) => (from && from !== last ? signed(last[key] - from[key], 2, " 點") : "還沒有前一週");
    return `<h3 style="margin:22px 0 4px">大戶持股（集保，${esc(last.date)}）</h3>${table(["項目", "目前", "比前一週", `從 ${esc(first.date.slice(5).replace("-", "/"))} 起`], [
      ["400 張以上占比", pct(last.big, 2), gap("big", before), gap("big", first)], ["1,000 張以上占比", pct(last.huge, 2), gap("huge", before), gap("huge", first)],
      ["股東人數", fmt(last.people, 0), before ? signed(last.people - before.people, 0, " 人") : "還沒有前一週", first !== last ? signed(last.people - first.people, 0, " 人") : "還沒有前一週"]])}
      <p class="note">集保每週公布一次，只提供最新一週；歷史從這個瀏覽器第一次讀到開始累積。</p>`;
  }

  /* ---------- Trade plan 我的交易計畫 ---------- */

  const P = globalThis.TwStockTradePlan;
  const money = (value) => move(value, `${signed(value, 0, "")} 元`);

  // 打字時只換這一塊，輸入框不重畫
  function planResult(plan, price, etf) {
    if (P.isEmpty(plan)) return '<p class="muted">填了價格，就會算出風險和股數，並在「持股與族群」最上面提醒你。</p>';
    const r = P.evaluate(plan, price, { etf });
    if (r.problems.length) return `<p role="alert"><b>${esc(r.problems.join("；"))}。</b></p>`;
    const rows = [];
    if (r.pnl !== null) rows.push(["目前損益", `${money(r.pnl)}<small>${signed(r.pnlPct)}</small>`]);
    if (r.atStop !== null) rows.push(["到失效價出場", money(r.atStop)]);
    if (!r.owned && r.size !== null) rows.push(["最多買", r.size ? `${fmt(r.size, 0)} 股<small>約 ${fmt(r.size * plan.entry, 0)} 元</small>` : "0 股<small>可虧金額不夠買一股</small>"]);
    if (r.loss !== null) rows.push(["每股賠", `${fmt(Math.max(0, -r.loss), 2)} 元`]);
    if (r.gain !== null) rows.push(["每股賺（到目標價）", `${fmt(Math.max(0, r.gain), 2)} 元`]);
    if (r.ratio !== null) rows.push(["賺賠比", `${fmt(r.ratio, 1)} 比 1`]);
    if (!r.owned && ok(r.toEntry)) rows.push(["現價離買進價", signed(r.toEntry)]);
    if (ok(r.toStop)) rows.push(["現價離失效價", signed(r.toStop)]);
    if (ok(r.toTarget)) rows.push(["現價離目標價", signed(r.toTarget)]);
    return `<dl class="stats">${rows.map(([label, value]) => `<div><dt>${label}</dt><dd>${value}</dd></div>`).join("")}</dl>`;
  }

  function planSection(item, price) {
    const { model: m, plan = {} } = item;
    const t = m.technical;
    const field = (name, label, hint) => `<label>${label}<input name="${name}" inputmode="decimal" autocomplete="off" value="${esc(plan[name] || "")}" placeholder="${hint}"></label>`;
    const marks = [["上方壓力", t.resistances?.[0]?.price], ["月線", t.ma20], ["季線", t.ma60], ["年線", t.ma240], ["前波低點或下方均線", t.supports?.[0]?.price]].filter(([, value]) => ok(value));
    return `<form id="planForm" class="plan" data-code="${esc(m.code)}" data-etf="${m.kind === "etf" ? 1 : ""}" data-price="${price}">
        <div class="fields">${field("entry", "買進價", "想買或已買的價格")}${field("stop", "失效價", "到這裡就認錯")}${field("target", "目標價", "選填")}${field("maxLoss", "這筆最多虧（元）", "選填，用來算股數")}${field("shares", "已持有股數", "還沒買就留空")}</div>
        <label>為什麼買、什麼情況算看錯<textarea name="reason" rows="2" maxlength="500">${esc(plan.reason || "")}</textarea></label></form>
      <div id="planResult">${planResult(P.normalize(plan), price, m.kind === "etf")}</div>
      <p class="note"><span role="status" id="planStatus"></span>參考價位：${marks.map(([label, value]) => `${label} ${priceText(value)}`).join("、") || "還沒有"}。損益含手續費 0.1425%（買賣各一次，未打折）和賣出交易稅 ${m.kind === "etf" ? "0.1%" : "0.3%"}；跳空或跌停時，實際虧損會比較大。計畫只存在這個瀏覽器。</p>`;
  }

  // 盤中價比日線新才用，並標出時間
  function priceHead(item) {
    const t = item.model.technical;
    const q = I.currentQuote(item);
    const live = Boolean(q);
    return { price: live ? q.price : t.close, html: `${esc(priceText(live ? q.price : t.close))}<small>${changes(live ? q.change : t.change, live ? q.pct : t.changePct)}</small><small class="muted">${esc(live ? `${q.sourceDate.slice(5).replace("-", "/")} ${String(q.sourceTime || "").slice(0, 5)}` : t.date)}</small>` };
  }

  /* ---------- Page 整頁 ---------- */

  function stock(data, ui, ranges) {
    const item = { ...data, open: ui.open || new Set(), notes: data.notes || {} };
    const { model: m, framework: f } = item;
    const t = m.technical;
    const etf = m.kind === "etf";
    const meta = `${esc([m.code, m.market, m.industry].filter(Boolean).join("　"))}　${kindBadges(item.facts?.kind)}`;
    const tags = globalThis.TwStockTagView?.stockTags(m.code, m.industry, Boolean(m.industry) && !etf) || "";
    if (!t.ready && item.pending) return `<section class="stock-head"><div><p class="muted">${meta}</p><h1>${esc(m.name)}</h1></div></section>${tags}<p role="status" class="muted">${esc(item.pending)}</p>
      ${item.live && !etf ? `<section id="ask"><h2>5 個問題看懂公司</h2>${questions(item, item.notes).rows}</section><section id="news"><h2>公告</h2>${announcements(item)}</section>` : ""}`;
    const waiting = item.pending && f.grade.id === "unknown";
    const head = priceHead(item);
    const asks = etf ? null : questions(item, item.notes);
    return `<section class="stock-head"><div><p class="muted">${meta}</p><h1>${esc(m.name)}</h1></div>
        <p class="price" id="livePrice">${head.html}</p></section>
      ${tags}
      ${item.pending ? `<p class="note" role="status">${esc(item.pending)}</p>` : ""}
      <dl class="sum">${etf ? "" : `<dt>分類</dt><dd>${waiting ? (item.limited ? "FinMind 每小時免費額度用完了，財報補齊後才分類，約一小時後再打開。" : "財報還在讀取，讀完才分類。") : `${grade(f.grade)} <b>${esc(f.grade.text)}</b><br>${esc(f.grade.reasons.join("；"))}`}</dd>${waiting || !f.risks.length ? "" : `<dt>最大風險</dt><dd>${esc(f.risks[0])}</dd>`}`}<dt>接下來看什麼</dt><dd>${esc(f.next.join("；"))}</dd><dt>長線怎麼做</dt><dd>${L.summary(item)}<a href="#long" data-jump>看買賣價位</a></dd></dl>
      <nav class="seg jump" aria-label="個股內容"><a href="#chart" data-jump>線型</a><a href="#long" data-jump>買賣價位</a>${item.live ? '<a href="#plan" data-jump>我的計畫</a><a href="#news" data-jump>公告</a>' : ""}${etf ? "" : '<a href="#ask" data-jump>5 個問題</a><a href="#five" data-jump>5 大檢查</a><a href="#yearly" data-jump>每年獲利</a><a href="#industry" data-jump>產業</a><a href="#verify" data-jump>財務驗證</a><a href="#value" data-jump>估值</a>'}<a href="#tech" data-jump>賣壓</a><a href="#chips" data-jump>籌碼</a></nav>
      <section id="chart"><div class="bar"><div><h2>線型：${esc(t.stageLabel || "資料不足")}</h2></div>${ranges(ui.days)}</div><div class="chart" id="stockChart"></div></section>
      ${L.card(item)}
      ${item.live ? `<section id="plan"><h2>我的交易計畫</h2>${planSection(item, head.price)}</section>` : ""}
      ${item.live ? `<section id="news"><h2>公告</h2>${announcements(item)}</section>` : ""}
      ${etf ? "" : `<section id="ask"><h2>5 個問題看懂公司</h2>${asks.rows}${more("notes", "補上你查到的", asks.form, item.open)}</section>
      <section id="five"><h2>5 大基本面檢查</h2>${checks(item)}</section>
      ${yearlySection(item)}
      <section id="industry"><h2>產業與同業</h2>${industry(item, ui)}</section>
      <section id="verify"><h2>獨立財務驗證</h2>${verification(item)}</section>
      <section id="value"><h2>估值</h2>${valuation(item)}</section>`}
      <section id="tech"><h2>技術面：先看上方賣壓</h2>${technical(item)}</section>
      <section id="chips"><h2>籌碼</h2>${flows(item)}${shareholders(item)}</section>
      ${etf ? `<section><h2>配息</h2>${R.renderDividends(m)}</section>` : ""}
      <section>${etf ? "" : more("rules", "A–D 怎麼分的", `<p>用近四季和前四季比，單月營收或自結數字不會改變分類。營收和本業獲利都增加是 A 或 B；營收增加，但本業獲利沒增加、本業虧損或營業現金流為負是 C；兩個都減少是 D。金融股用稅前淨利代替營業利益。A 和 B 差在估值，分界由你在「估值」那一段選，選了也是暫定。</p><p class="note">這是整理資料的固定規則，不是買賣建議。</p>${f.risks.length > 1 ? `<h3>其他風險</h3><ul>${f.risks.slice(1).map((text) => `<li>${esc(text)}</li>`).join("")}</ul>` : ""}`, item.open)}
      ${item.sources?.length ? more("sources", `資料來源與日期${m.reviews.length ? `（${m.reviews.length} 項待複核）` : ""}`, R.renderSources(m, item.sources), item.open) : ""}
      ${item.live ? `<form class="versus" id="versus"><input id="versusCode" name="code" aria-label="要比較的股票" placeholder="跟哪一檔比" autocomplete="off"><button type="submit">比較</button><button type="button" class="quiet" data-insight-prompt>複製提問給 AI</button><span class="note" role="status" data-insight-message></span></form>` : ""}</section>`;
  }

  globalThis.TwStockFrameworkView = { kindBadges, everyText, stock, grade, planResult, priceHead };
}
