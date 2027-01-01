"use strict";

/*
 * App views (v23 preview)
 * 新版畫面：大盤 → 持股與族群 → 個股。輸入資料、輸出 HTML 或畫圖；不抓資料。
 */
(function attachAppViews(globalScope) {
  const R = globalScope.TwStockInsightRenderer;
  const W = globalScope.TwStockFrameworkView;
  const I = globalScope.TwStockInsight;
  const F = globalScope.TwStockMarketFlow;
  const { esc, move, change, changes, changeCell, dayCell } = R;
  const fmt = I.fmt;
  const yi = (value, digits = 1) => (Number.isFinite(value) ? move(value, `${I.signed(value / 1e8, digits, "")} 億`) : "-");
  const dateText = (text) => String(text || "").slice(5).replace("-", "/");
  const link = (row) => `<a href="#stock-${esc(row.code)}">${esc(row.name)}</a><small>${esc(row.code)}</small>`;

  /* ---------- Charts 圖 ---------- */

  function average(rows, length) {
    let sum = 0;
    return rows.map((row, index) => {
      sum += row[4] - (index >= length ? rows[index - length][4] : 0);
      return index >= length - 1 ? sum / length : null;
    });
  }

  // rows: [日期, 開, 高, 低, 收, 量(張)]；levels: [{ price, label }]
  function drawPrice(host, rows, { days = 120, levels = [], volume = true, unit = "元" } = {}) {
    const width = Math.max(300, host.clientWidth);
    const height = width < 600 ? 320 : 420;
    const base = volume ? height - 86 : height - 26;
    const right = 62;
    const count = Math.min(days, rows.length);
    const from = rows.length - count;
    const view = rows.slice(from);
    const lines = [["ma20", "月線", 20], ["ma60", "季線", 60], ["ma240", "年線", 240]].map(([id, label, length]) => ({ id, label, points: average(rows, length).slice(from) }));
    const inside = view.flatMap((row) => [row[2], row[3]]).concat(lines.flatMap((line) => line.points)).filter((value) => Number.isFinite(value) && value > 0);
    const low = Math.min(...inside);
    const high = Math.max(...inside);
    const step = (width - right) / count;
    const x = (index) => (index + 0.5) * step;
    const y = (value) => 12 + (1 - (value - low) / (high - low || 1)) * (base - 24);
    const top = Math.max(1, ...view.map((row) => row[5] || 0));
    const ticks = [0, 1, 2, 3].map((n) => low + (high - low) * n / 3);
    const candles = view.map((row, index) => {
      const color = row[4] >= row[1] ? "var(--up)" : "var(--down)";
      const body = Math.max(1, Math.abs(y(row[1]) - y(row[4])));
      const bar = Math.max(1, step * 0.66);
      return `<path d="M${x(index).toFixed(1)} ${y(row[2]).toFixed(1)}V${y(row[3]).toFixed(1)}" stroke="${color}"/><rect x="${(x(index) - bar / 2).toFixed(1)}" y="${Math.min(y(row[1]), y(row[4])).toFixed(1)}" width="${bar.toFixed(1)}" height="${body.toFixed(1)}" fill="${color}"/>${volume ? `<rect x="${(x(index) - bar / 2).toFixed(1)}" y="${(height - 24 - (row[5] || 0) / top * 46).toFixed(1)}" width="${bar.toFixed(1)}" height="${((row[5] || 0) / top * 46).toFixed(1)}" fill="${color}" opacity=".45"/>` : ""}`;
    }).join("");
    const path = (points) => points.map((value, index) => (Number.isFinite(value) ? `${index && Number.isFinite(points[index - 1]) ? "L" : "M"}${x(index).toFixed(1)} ${y(value).toFixed(1)}` : "")).join("");
    const shown = levels.filter((level) => level.price >= low && level.price <= high);
    // 價位太近時標籤往右錯開，不互相蓋住
    const labelX = shown.map((level, index) => 4 + 116 * shown.slice(0, index).filter((other) => Math.abs(y(other.price) - y(level.price)) < 18).length);
    const last = view[count - 1];
    host.innerHTML = `<p class="readout"></p><svg viewBox="0 0 ${width} ${height}" height="${height}" role="img" aria-label="K 線圖，含月線、季線、年線${volume ? "與成交量" : ""}">
      ${ticks.map((value) => `<path class="grid" d="M0 ${y(value).toFixed(1)}H${width - right}"/><text x="${width - right + 6}" y="${(y(value) + 4).toFixed(1)}">${esc(I.priceText(value))}</text>`).join("")}
      ${candles}
      ${lines.map((line) => `<path d="${path(line.points)}" fill="none" stroke="var(--${line.id})" stroke-width="2"/>`).join("")}
      ${shown.map((level, index) => `<path d="M0 ${y(level.price).toFixed(1)}H${width - right}" stroke="var(--ink)" stroke-dasharray="6 4"/><text x="${labelX[index]}" y="${(y(level.price) - 5).toFixed(1)}" style="fill:var(--ink);font-weight:700;paint-order:stroke;stroke:var(--bg);stroke-width:4px">${esc(level.label)} ${esc(I.priceText(level.price))}</text>`).join("")}
      <text x="0" y="${height - 6}">${esc(view[0][0])}</text><text x="${width - right}" y="${height - 6}" text-anchor="end">${esc(last[0])}</text>
      <path class="cross" d="" />
    </svg>`;
    const readout = host.querySelector(".readout");
    const cross = host.querySelector(".cross");
    const show = (index) => {
      const row = view[index];
      const before = rows[from + index - 1];
      readout.innerHTML = `<b>${esc(row[0])}</b><span>開 ${esc(I.priceText(row[1]))}</span><span>高 ${esc(I.priceText(row[2]))}</span><span>低 ${esc(I.priceText(row[3]))}</span><span>收 <b>${esc(I.priceText(row[4]))}</b> ${before ? changes(row[4] - before[4], (row[4] / before[4] - 1) * 100, unit) : ""}</span>${volume ? `<span>量 ${fmt(row[5], 0)} 張</span>` : ""}
        ${lines.filter((line) => Number.isFinite(line.points[index])).map((line) => `<span><i class="key" style="background:var(--${line.id})"></i>${line.label} ${esc(I.priceText(line.points[index]))}</span>`).join("")}`;
    };
    show(count - 1);
    host.onpointermove = (event) => {
      const box = host.querySelector("svg").getBoundingClientRect();
      const index = Math.min(count - 1, Math.max(0, Math.floor((event.clientX - box.left) / box.width * width / step)));
      cross.setAttribute("d", `M${x(index).toFixed(1)} 0V${height - 24}`);
      show(index);
    };
    host.onpointerleave = () => { cross.setAttribute("d", ""); show(count - 1); };
  }

  // 一根根的買賣超（或增減）柱狀圖；items: [日期, 數值]
  function drawBars(host, items, unit) {
    const width = Math.max(280, host.clientWidth);
    const height = 170;
    const top = Math.max(1, ...items.map((item) => Math.abs(item[1])));
    const step = width / items.length;
    const zero = 78;
    host.innerHTML = `<p class="readout"></p><svg viewBox="0 0 ${width} ${height}" height="${height}" role="img" aria-label="每日買賣超柱狀圖"><path class="grid" d="M0 ${zero}H${width}"/>
      ${items.map((item, index) => { const size = Math.abs(item[1]) / top * 68; return `<rect x="${(index * step + 1).toFixed(1)}" y="${(item[1] > 0 ? zero - size : zero).toFixed(1)}" width="${Math.max(1, step - 2).toFixed(1)}" height="${size.toFixed(1)}" fill="var(--${item[1] > 0 ? "up" : "down"})"/>`; }).join("")}
      <text x="0" y="${height - 4}">${esc(dateText(items[0][0]))}</text><text x="${width}" y="${height - 4}" text-anchor="end">${esc(dateText(items[items.length - 1][0]))}</text></svg>`;
    const show = (index) => { host.querySelector(".readout").innerHTML = `<b>${esc(items[index][0])}</b><span>${move(items[index][1], `${I.signed(items[index][1], 0, "")} ${unit}`)}</span>`; };
    show(items.length - 1);
    host.onpointermove = (event) => { const box = host.getBoundingClientRect(); show(Math.min(items.length - 1, Math.max(0, Math.floor((event.clientX - box.left) / box.width * items.length)))); };
    host.onpointerleave = () => show(items.length - 1);
  }

  function drawLine(host, items, unit) {
    const width = Math.max(280, host.clientWidth);
    const height = 170;
    const values = items.map((item) => item[1]);
    const low = Math.min(...values);
    const high = Math.max(...values);
    const x = (index) => index / Math.max(1, items.length - 1) * (width - 8) + 4;
    const y = (value) => 10 + (1 - (value - low) / (high - low || 1)) * 130;
    host.innerHTML = `<p class="readout"></p><svg viewBox="0 0 ${width} ${height}" height="${height}" role="img" aria-label="餘額走勢"><path class="grid" d="M0 145H${width}"/>
      <path d="${values.map((value, index) => `${index ? "L" : "M"}${x(index).toFixed(1)} ${y(value).toFixed(1)}`).join("")}" fill="none" stroke="var(--accent)" stroke-width="2"/><circle r="4" fill="var(--accent)"/>
      <text x="0" y="${height - 4}">${esc(dateText(items[0][0]))}</text><text x="${width}" y="${height - 4}" text-anchor="end">${esc(dateText(items[items.length - 1][0]))}</text></svg>`;
    const show = (index) => {
      host.querySelector(".readout").innerHTML = `<b>${esc(items[index][0])}</b><span>${fmt(values[index], 0)} ${unit}</span>`;
      host.querySelector("circle").setAttribute("transform", `translate(${x(index)} ${y(values[index])})`);
    };
    show(items.length - 1);
    host.onpointermove = (event) => { const box = host.getBoundingClientRect(); show(Math.min(items.length - 1, Math.max(0, Math.round((event.clientX - box.left) / box.width * (items.length - 1))))); };
    host.onpointerleave = () => show(items.length - 1);
  }

  /* ---------- Market 大盤 ---------- */

  const roleMetric = (role, name, full) => ({ label: `${name}近 5 日`, note: `${name}近 5 日買賣超金額；顏色深淺是占近一日成交金額的比例。`, scale: (group) => group[`${role}5`] / group.value / full, text: (group) => `${I.signed(group[`${role}5`] / 1e8, 0, "")} 億` });
  const METRICS = {
    foreign5: roleMetric("foreign", "外資", 0.4), trust5: roleMetric("trust", "投信", 0.12), dealer5: roleMetric("dealer", "自營商", 0.12),
    inst5: { label: "三大法人合計", note: "三大法人近 5 日買賣超金額；顏色深淺是占近一日成交金額的比例。", scale: (group) => group.inst5 / group.value / 0.4, text: (group) => `${I.signed(group.inst5 / 1e8, 0, "")} 億` },
    margin5: { label: "融資近 5 日", note: "融資餘額近 5 日增減（張數變化乘上目前股價估算）。融資增加代表散戶借錢買進變多。", scale: (group) => group.margin5 / group.value / 0.08, text: (group) => `${I.signed(group.margin5 / 1e8, 1, "")} 億` },
    pct: { label: "今日漲跌", note: "證交所類股指數；沒有指數的產業用成員中位數，沒有點數。", scale: (group) => group.pct / 4, text: (group) => I.signed(group.pct, 1), points: (group) => group.change },
    pct5: { label: "近 5 日漲跌", note: "證交所類股指數；沒有指數的產業用成員中位數，沒有點數。", scale: (group) => group.pct5 / 14, text: (group) => (Number.isFinite(group.pct5) ? I.signed(group.pct5, 1) : ""), points: (group) => group.change5 }
  };

  function drawMap(host, groups, metric) {
    const info = METRICS[metric];
    const width = host.clientWidth;
    const height = host.clientHeight;
    host.innerHTML = F.treemap(groups, width, height).map(({ item, x, y, w, h }) => {
      const strength = Math.min(1, Math.abs(info.scale(item) || 0));
      const tone = info.scale(item) >= 0 ? "--up" : "--down";
      const room = w > 74 && h > 46;
      const points = Number.isFinite(info.points?.(item)) ? I.signed(info.points(item), 2, " 點") : "";
      return `<a${room ? ' class="room"' : ""} href="#group-industry-${encodeURIComponent(item.name)}" title="${esc([item.name, info.text(item), points, item.state].filter(Boolean).join("　"))}" style="left:${x}px;top:${y}px;width:${w}px;height:${h}px;background:color-mix(in srgb,var(${tone}) ${Math.round(6 + strength * 40)}%,var(--bg))">
        ${room ? `<strong>${esc(item.name)}</strong><span class="${w > 190 && h > 100 ? "big" : ""}">${esc(info.text(item))}</span>${points && w > 84 && h > 76 ? `<br><small>${esc(points)}</small>` : ""}` : w > 34 && h > 24 ? `<span style="font-size:13px">${esc(item.name.slice(0, 2))}</span>` : ""}</a>`;
    }).join("");
  }

  const GROUP_COLUMNS = [["name", "產業"], ["pct", "今日"], ["pct5", "近 5 日"], ["foreign1", "外資今日"], ["foreign5", "外資 5 日"], ["trust1", "投信今日"], ["trust5", "投信 5 日"], ["dealer5", "自營商 5 日"], ["inst5", "合計 5 日"], ["margin5", "融資 5 日"], ["state", "近 5 日狀況"]];

  // label：第一欄的標題；group.path：網址裡的名稱和顯示的不同時用
  function groupTable(groups, sort, base, label = "產業") {
    const columns = [["name", label], ...GROUP_COLUMNS.slice(1)];
    const rows = groups.slice().sort((a, b) => (typeof a[sort] === "string" ? a[sort].localeCompare(b[sort], "zh-Hant") : (b[sort] ?? -Infinity) - (a[sort] ?? -Infinity)));
    return `<div class="scroll"><table><thead><tr>${columns.map(([key, label]) => `<th${key === sort ? ' aria-sort="descending"' : ""}${key === "state" ? ' class="text"' : ""}><button type="button" data-sort="${key}">${label}${key === sort ? " ↓" : ""}</button></th>`).join("")}</tr></thead>
      <tbody>${rows.map((group) => `<tr><th><a href="#group-${base}-${encodeURIComponent(group.path || group.name)}">${esc(group.name)}</a><small>${group.count} 檔</small></th><td>${changeCell(group.change, group.pct, "點")}</td><td>${changeCell(group.change5, group.pct5, "點")}</td>
        <td>${yi(group.foreign1)}</td><td>${yi(group.foreign5)}</td><td>${yi(group.trust1)}</td><td>${yi(group.trust5)}</td><td>${yi(group.dealer5)}</td><td>${yi(group.inst5)}</td><td>${yi(group.margin5)}</td><td class="text">${esc(group.state)}</td></tr>`).join("")}</tbody></table></div>`;
  }

  // 還在補的來源直接寫出來，不讓不完整的數字看起來像完整的
  const status = (data) => [data.quoteNote, data.note].filter(Boolean).map((text) => `<p class="note" role="status">${esc(text)}</p>`).join("");

  /* ---------- Data status 資料更新狀態 ---------- */

  const clock = (time) => (time ? new Date(time + 8 * 3600000).toISOString().slice(5, 16).replace("-", "/").replace("T", " ") : "—");

  // 每一頁最上面都有的一行：資料到哪一天、最近一次檢查、有沒有沒更新到的
  function freshLine(status, message = "") {
    const waiting = status.items.filter((item) => item.state === "wait");
    const parts = [status.close ? `收盤資料到 ${dateText(status.close)}` : "正在抓第一批資料", status.quoteTime ? `盤中價到 ${status.quoteTime.slice(5, 16).replace("-", "/")}` : "", status.checkedAt ? `${clock(status.checkedAt)} 檢查過` : "",
      status.offline && !status.busy ? "目前沒有網路，先顯示上次的資料，連上後自動更新" : status.busy ? "正在更新" : status.late.length ? `${status.late.length} 項沒更新到` : waiting.length ? `${waiting.length} 項等官方公布` : "都是最新的"].filter(Boolean);
    return `<p role="status">${esc(message || parts.join("・"))}　<a href="#data">更新狀態</a></p><button type="button" data-sync>立即更新</button>`;
  }

  const MARK = { ok: "✓", wait: "◷", late: "!", loading: "…", none: "—", manual: "—", off: "—" };

  function dataStatus(status) {
    return `<section class="lead"><h1>資料更新狀態</h1><p>${globalScope.TwStockWebEnv ? "這一頁" : "外掛"}開著時每十分鐘自動檢查一次，交易時段的股價每分鐘更新。關掉一陣子再打開，也會自動補上缺的日子。抓不到時會先沿用上次的資料，並在這裡標出來。</p></section>
      <div class="scroll"><table class="risk"><thead><tr><th>資料</th><th class="text">狀態</th><th class="text">資料日期</th><th class="text">上次更新</th><th class="text">多久更新一次</th></tr></thead><tbody>
      ${status.items.map((item) => `<tr${item.state === "late" ? ' class="on"' : ""}><th>${esc(item.name)}</th><td class="text wrap">${MARK[item.state]} ${esc(item.label)}${item.error ? `<small>${esc(item.error)}</small>` : ""}</td><td class="text" data-label="資料日期">${esc(item.date || "—")}</td><td class="text" data-label="上次更新">${clock(item.at)}</td><td class="text wrap" data-label="更新時間">${esc(item.rule)}</td></tr>`).join("")}</tbody></table></div>
      <p class="note">時間都是台北時間。個股頁最下面另外列出那一檔每項資料的來源與日期；在個股頁按「立即更新」會連那一檔一起重抓。「舊版工具」是另一套程式，資料日期以它自己畫面上寫的為準。</p>`;
  }

  // 盤中指數放在收盤數字上面，並寫明時間；收盤後換回官方收盤
  function liveStats(live) {
    const list = [live?.taiex, live?.otc].filter(Boolean);
    return list.length ? `<dl class="stats">${list.map((item) => `<div><dt>${esc(item.label.replace("台灣", ""))}（盤中）</dt><dd>${fmt(item.value, 2)}<small>${changes(item.change, item.pct, "點")}　${esc(item.sourceTime.slice(0, 5))}</small></dd></div>`).join("")}</dl><p class="note">以下的漲跌家數、法人、融資和產業資金是 ${esc(dateText(live.date))} 收盤後的官方資料，盤中不會變。</p>` : "";
  }

  /* ---------- Strength today 今天族群強弱 ---------- */

  function strengthSection(data) {
    const s = data.strength;
    if (!s?.industries?.length) return "";
    const short = (name) => name.replace(/(工業|業)$/, "");
    const when = s.live ? `${dateText(s.date)} ${s.time}${s.trading ? "，盤中" : "，今天最後成交"}` : `${dateText(s.date)} 收盤`;
    const strong = s.industries.slice(0, 3);
    const weak = s.industries.slice(-3).reverse();
    const say = (list) => list.map((group) => esc(short(group.name))).join("、");
    // 全部都跌的日子，最前面的只是跌得少，不能說成強勢上漲
    const lead = strong[0].pct <= 0 ? "多數族群都在跌，跌得比較少的是" : "比較強的是";
    const tail = weak[0].pct >= 0 ? "漲得比較少的是" : "比較弱的是";
    const end = (stock) => `<td class="text"><a href="#stock-${esc(stock.code)}">${esc(stock.name)}</a> ${changeCell(stock.change, stock.pct)}</td>`;
    const row = (group) => `<tr><th><a href="#group-${group.kind}-${encodeURIComponent(group.name)}">${esc(short(group.name))}</a></th><td>${change(group.pct, 1)}</td><td>${group.up}／${group.count}</td>${end(group.best)}${end(group.worst)}</tr>`;
    const table = (title, list) => `<div><h3>${title}</h3><div class="scroll fit"><table><thead><tr><th>族群</th><th>漲跌</th><th>上漲<wbr>檔數</th><th class="text">最強</th><th class="text">最弱</th></tr></thead><tbody>${list.map(row).join("")}</tbody></table></div></div>`;
    return `<section id="strength"><h2>${s.live ? "今天" : "最近一個交易日"}的族群強弱</h2>
        <p>${esc(when)}：${lead}${say(strong)}，${tail}${say(weak)}。${s.count} 檔裡有 ${s.up} 檔上漲，漲跌中位數 ${change(s.all, 1)}。</p>
        <div class="two" style="margin-top:14px">${table("最強的五個產業", s.industries.slice(0, 5))}${table("最弱的五個產業", s.industries.slice(-5).reverse())}</div>
        ${s.themes.length ? `<div style="margin-top:20px">${table("題材，由強到弱", s.themes)}</div>` : ""}
        <p class="note" style="margin-top:8px">族群漲跌是裡面股票漲跌幅的中位數，沒有對應的點數，只看成交金額最大的 ${s.count} 檔，少於三檔的族群不列。${s.live ? `每三分鐘更新一次。${s.late ? "證交所的即時報價這次沒回應，先用 Yahoo 的報價，約晚 20 分鐘。" : ""}` : "開盤後會換成當天的即時數字。"}</p></section>`;
  }

  // 每日表還沒讀齊時寫出實際天數，不把兩三天的合計說成五天
  const span = (data) => (data.complete === false ? `目前讀到的 ${data.daysRead} 天` : "近 5 日");

  /* ---------- Institutional flows 大盤法人籌碼 ---------- */

  const ROLES = [["foreign", "外資"], ["trust", "投信"], ["dealer", "自營商"]];

  // 上市與上櫃都讀到才相加；缺上櫃時只講上市，不把一半說成全部
  function flowsOf(data) {
    const today = data.totals[data.totals.length - 1];
    const week = data.totals.slice(-5);
    const both = Boolean(today.otc);
    const bothWeek = both && week.every((row) => row.otc);
    const all = (read) => ROLES.reduce((sum, [role]) => sum + read(role), 0);
    const listed = (role) => today[role];
    const otc = (role) => (both ? today.otc[role] : null);
    const total = (role) => today[role] + (both ? today.otc[role] : 0);
    const five = (role) => week.reduce((sum, row) => sum + row[role] + (bothWeek ? row.otc[role] : 0), 0);
    const rows = [...ROLES.map(([role, name]) => [name, total(role), listed(role), otc(role), five(role), role]), ["合計", all(total), all(listed), both ? all(otc) : null, all(five), ""]];
    const sum = all(total);
    if (data.flowless) return { today, both: false, bothWeek: false, rows: rows.map(([name, , , , , role]) => [name, null, null, null, null, role]), sentence: `${esc(dateText(data.date))} 三大法人買賣超還在讀取。` };
    return { today, both, bothWeek, rows, sentence: `${esc(dateText(data.date))} 三大法人${both ? "" : "（上市）"}合計${sum >= 0 ? "買超" : "賣超"} ${fmt(Math.abs(sum) / 1e8, 0)} 億。` };
  }

  // 淨部位正數是淨多單、負數是淨空單；文字寫出多空，不只靠正負號
  const lotsText = (value) => (Number.isFinite(value) ? `淨${value >= 0 ? "多" : "空"}單 ${fmt(Math.abs(value), 0)}` : "-");

  function chipsSection(data) {
    const flow = flowsOf(data);
    const margin = flow.today.margin;
    const later = !data.marginDate;
    return `<section id="chips"><h2>三大法人買賣超</h2>
        <div class="scroll fit"><table><thead><tr><th>${esc(dateText(data.date))}</th>${flow.both ? "<th>上市加上櫃</th>" : ""}<th>上市</th><th>上櫃</th><th>${span(data)}${flow.bothWeek ? "" : "（上市）"}</th></tr></thead><tbody>
        ${flow.rows.map(([name, total, listed, otc, five]) => `<tr><th>${name}</th>${flow.both ? `<td><b>${yi(total)}</b></td>` : ""}<td>${yi(listed)}</td><td>${yi(otc)}</td><td>${yi(five, 0)}</td></tr>`).join("")}</tbody></table></div>
        <dl class="stats" style="margin-top:14px">
          <div><dt>融資餘額（上市）</dt><dd>${fmt(margin?.balance / 1e8, 0)} 億<small>${later ? "前一個交易日，今天的約 20:30 後公布" : `比前一天 ${yi(margin?.change, 1)}`}</small></dd></div>
          <div><dt>融券餘額（上市）</dt><dd>${Number.isFinite(margin?.shorts) ? `${fmt(margin.shorts, 0)} 張<small>${later ? "前一個交易日" : `比前一天 ${esc(I.signed(margin.shortsChange, 0, ""))} 張`}</small>` : "-"}</dd></div>
        </dl>
        <p class="note" style="margin-top:8px">買賣超是證交所與櫃買中心公布的金額，紅色買超、綠色賣超，傍晚 6 點後會再核對一次修正。${flow.both ? "" : "上櫃的還沒讀到。"}</p></section>`;
  }

  /* ---------- Night session and US stocks 夜盤與美股 ---------- */

  function nightSection(world) {
    const night = world.night;
    const last = world.lastNight;
    if (!night && !last) return `<section id="night"><h2>台指期夜盤</h2><p class="note" role="status">${esc(world.errors.night || "正在讀取")}</p></section>`;
    const row = night || last;
    const open = night && world.session.phase === "night";
    const title = night ? `${esc(dateText(night.date))} ${esc(night.time)}${open ? "，交易中" : "，夜盤收盤"}` : `${esc(dateText(last.date))} 清晨 05:00 收盤`;
    return `<section id="night"><h2>台指期夜盤</h2>
        <dl class="stats">
          <div><dt>${title}</dt><dd>${fmt(row.last, 0)}<small>${changes(row.change, row.pct, "點")}</small></dd></div>
          <div><dt>夜盤最高／最低</dt><dd>${fmt(row.high, 0)}／${fmt(row.low, 0)}</dd></div>
          <div><dt>成交量</dt><dd>${fmt(row.volume, 0)} 口</dd></div>
        </dl>
        <p class="note" style="margin-top:8px">近月大台，漲跌是和前一個日盤的結算價比。夜盤從 15:00 到隔天 05:00。${night ? "" : `這是上一個夜盤，不是正在交易的價格${world.phone ? "；手機瀏覽器讀不到期交所的即時夜盤，要看即時請用電腦外掛" : "，期交所這次沒有回應"}。`}</p></section>`;
  }

  // 上次存檔沒有漲跌的那幾檔，由同一筆收盤價與漲跌幅還原前一日收盤再相減
  const usMove = (row) => row.change ?? (Number.isFinite(row.price) && Number.isFinite(row.pct) ? row.price - row.price / (1 + row.pct / 100) : null);

  function usSection(world, stocks) {
    const list = F.US.map(([symbol, name, relation]) => ({ symbol, name, relation, ...world.us[symbol] })).filter((row) => Number.isFinite(row.pct));
    if (!list.length) return `<section id="us"><h2>美股重要權值股</h2><p class="note" role="status">${esc(world.errors.us || "正在讀取")}</p></section>`;
    const date = list.map((row) => row.date).sort().pop();
    const indices = list.filter((row) => row.symbol.startsWith("^"));
    const names = list.filter((row) => !row.symbol.startsWith("^")).sort((a, b) => b.pct - a.pct);
    const gaps = [["TSM", "2330", "台積電"], ["UMC", "2303", "聯電"]].map(([symbol, code, name]) => ({ name, code, close: stocks.get(code)?.close, gap: F.adrGap(world.us[symbol]?.price, world.rate, stocks.get(code)?.close) })).filter((item) => item.gap);
    const old = (row) => (row.date !== date ? `<small>${esc(dateText(row.date))}</small>` : "");
    const state = world.usSession.isOpen && date === world.usSession.dateKey ? "盤中" : "收盤";
    return `<section id="us"><h2>美股重要權值股</h2>
        <p>美國時間 ${esc(dateText(date))} ${state}：${names.length} 檔裡有 ${names.filter((row) => row.pct > 0).length} 檔上漲。</p>
        <dl class="stats">${indices.map((row) => `<div><dt>${esc(row.name)}</dt><dd>${fmt(row.price, 0)}<small>${changes(usMove(row), row.pct, "點")}</small>${old(row)}</dd></div>`).join("")}</dl>
        ${gaps.length ? `<p style="margin-top:14px">${gaps.map((item) => `${item.name} ADR 換算台股約 ${esc(I.priceText(item.gap.value))} 元，比 <a href="#stock-${item.code}">${item.code}</a> 收盤 ${esc(I.priceText(item.close))} 元${item.gap.pct >= 0 ? "高" : "低"} ${fmt(Math.abs(item.gap.pct), 1)}%。`).join("<br>")}</p>` : ""}
        <div class="scroll fit" style="margin-top:14px"><table><thead><tr><th>股票</th><th>漲跌</th><th>價格（美元）</th><th class="text">和台股的關係</th></tr></thead><tbody>${names.map((row) => `<tr><th>${esc(row.name)}<small>${esc(row.symbol)}</small></th><td>${changeCell(usMove(row), row.pct, "美元")}${old(row)}</td><td>${fmt(row.price, 2)}</td><td class="text">${esc(row.relation)}</td></tr>`).join("")}</tbody></table></div>
        <p class="note" style="margin-top:8px">資料來自 ${esc(world.usSource || "上次存檔")}，不含盤前盤後。ADR 長期比台股貴一段，看差距有沒有變大比看有沒有溢價有用。美股前一晚的漲跌多半反映在台股開盤的跳空，不代表開盤後會繼續同方向。${list.length < F.US.length ? `還沒讀到 ${F.US.length - list.length} 檔：${esc(F.US.filter(([symbol]) => !list.some((row) => row.symbol === symbol)).map((item) => item[1]).join("、"))}。FinMind 每小時有次數上限，約一小時後接著補。` : ""}</p></section>`;
  }

  // 期貨與選擇權放同一張表；其中一種還沒讀到時，那幾欄留空，另一種照常顯示
  function positionSection(futures, options) {
    const pair = (list) => [list[list.length - 1], list[list.length - 2]];
    const [now, before] = pair(futures || []);
    const [nowOption, beforeOption] = pair(options || []);
    if (!now && !nowOption) return '<section id="positions"><h2>期貨與選擇權未平倉</h2><p class="note" role="status">還沒讀到，稍後會再試。</p></section>';
    const cell = (value, old, date) => `<td>${lotsText(value)}${Number.isFinite(value) && Number.isFinite(old) ? `<small>比 ${esc(dateText(date))} ${esc(I.signed(value - old, 0, ""))}</small>` : ""}</td>`;
    const day = (row) => (row ? `<small>${esc(dateText(row.date))}</small>` : "");
    return `<section id="positions"><h2>期貨與選擇權未平倉</h2>
        <div class="scroll fit"><table><thead><tr><th>口數</th><th>台指期（大台）${day(now)}</th><th>選擇權買權${day(nowOption)}</th><th>選擇權賣權${day(nowOption)}</th></tr></thead><tbody>
        ${ROLES.map(([role, name]) => `<tr><th>${name}</th>${cell(now?.[role], before?.[role], before?.date)}${cell(nowOption?.[role]?.call, beforeOption?.[role]?.call, beforeOption?.date)}${cell(nowOption?.[role]?.put, beforeOption?.[role]?.put, beforeOption?.date)}</tr>`).join("")}</tbody></table></div>
        <p class="note" style="margin-top:8px">增減是淨口數的變化，正數代表往多單方向。外資的期貨空單常是替手上股票避險，不能單獨當成看空。買權淨多單偏向看漲，賣權淨多單偏向看跌或避險；選擇權口數沒有分履約價，不能換算成金額。</p></section>`;
  }

  function world(data, world, stocks) {
    const night = world.night || world.lastNight;
    const sox = world.us["^SOX"];
    const adr = world.us.TSM;
    const line = [night ? `${world.night ? "台指期夜盤" : "上一個夜盤"} ${changes(night.change, night.pct, "點")}` : "", sox ? `費半 ${changes(usMove(sox), sox.pct, "點")}` : "", adr ? `台積電 ADR ${changes(usMove(adr), adr.pct, "美元")}` : ""].filter(Boolean).join("，");
    return `<section class="lead"><h1>籌碼與夜盤</h1><p>${flowsOf(data).sentence}${line ? `${line}。` : ""}</p>${status(data)}</section>
      ${chipsSection(data)}${positionSection(data.futures, world.options)}${nightSection(world)}${usSection(world, stocks)}`;
  }

  // 外資和投信常常方向不同，分開說各自買賣最多的產業
  function roleLine(data) {
    const list = data.industries.filter((group) => group.value > 5e8);
    const bit = (key, name) => {
      const sorted = list.slice().sort((a, b) => b[key] - a[key]);
      const [top, low] = [sorted[0], sorted[sorted.length - 1]];
      const say = (group) => `${esc(group.name.replace(/(工業|業)$/, ""))}（${yi(group[key], 0)}）`;
      return top ? `${name}${[top[key] > 0 ? `買最多的是${say(top)}` : "", low[key] < 0 ? `賣最多的是${say(low)}` : ""].filter(Boolean).join("，")}` : "";
    };
    return list.length > 5 ? `${bit("foreign5", "外資")}；${bit("trust5", "投信")}。` : "";
  }

  function market(data, ui) {
    const t = data.technical;
    const week = data.totals.slice(-5);
    const sum = (key) => week.reduce((total, row) => total + row[key], 0);
    const total5 = sum("foreign") + sum("trust") + sum("dealer");
    const ranked = data.industries.filter((group) => Math.abs(group.inst5) > 5e8).sort((a, b) => b.inst5 - a.inst5);
    const names = (list) => list.map((group) => group.name.replace(/(工業|業)$/, "")).join("、");
    const flow = flowsOf(data);
    return `<section class="lead"><h1>大盤：${esc(t.stageLabel || "走勢還在讀取")}</h1>${status(data)}
        <p>${esc(t.reading || "")}${flow.sentence}${data.flowless ? "" : `上市股票的法人${span(data)}合計${total5 > 0 ? "買超" : "賣超"} ${fmt(Math.abs(total5) / 1e8, 0)} 億${ranked.length > 5 ? `，錢主要進到${esc(names(ranked.slice(0, 3)))}，離開${esc(names(ranked.slice(-3).reverse()))}` : ""}。${roleLine(data)}`}</p>${attentionLine(data)}</section>
      ${liveStats({ ...data.live, date: data.date })}
      <dl class="stats">
        <div><dt>加權指數</dt><dd>${fmt(t.close, 2)}<small>${changes(t.change, t.changePct, "點")}</small><small>${esc(dateText(data.date))} 收盤</small></dd></div>
        <div><dt>上漲／下跌家數</dt><dd><span class="up">${data.up}</span>／<span class="down">${data.down}</span><small>上市加上櫃，不含 ETF</small></dd></div>
        ${flow.rows.map(([name, total, , , five]) => `<div><dt>${name === "合計" ? "三大法人合計" : name}（${flow.both ? "上市加上櫃" : "上市"}）</dt><dd>${yi(total)}<small>${span(data)}${flow.bothWeek ? "" : "（上市）"} ${yi(five, 0)}</small></dd></div>`).join("")}
        <div><dt>融資餘額（上市）</dt><dd>${fmt(flow.today.margin?.balance / 1e8, 0)} 億<small>${data.marginDate ? `比前一天 ${yi(flow.today.margin?.change, 1)}` : "前一個交易日"}</small></dd></div>
      </dl>
      <p><a href="#world"><b>看期貨與選擇權籌碼、台指期夜盤、美股權值股</b></a></p>
      <p><a href="#method"><b>長線怎麼買、怎麼抱、什麼時候賣：股癌與兆華的心法和回測</b></a></p>
      ${strengthSection(data)}
      <section><div class="bar"><h2>加權指數走勢</h2>${ranges(ui.days)}</div><div class="chart" id="indexChart"></div></section>
      ${riskSection(data)}
      <section><div class="bar"><h2>錢往哪個產業走</h2><div class="seg" role="group" aria-label="顏色代表">${Object.entries(METRICS).map(([id, item]) => `<button type="button" data-metric="${id}" aria-pressed="${ui.metric === id}">${item.label}</button>`).join("")}</div></div>
        <div class="map" id="industryMap"></div>
        <p class="note" style="margin-top:10px">方塊越大，今天成交金額越大；紅色是買超或上漲，綠色是賣超或下跌。${METRICS[ui.metric].note}點方塊看裡面的股票。</p></section>
      <section><h2>各產業籌碼</h2>${groupTable(data.industries.filter((group) => group.value > 5e8), ui.sort, "industry")}
        <p class="note" style="margin-top:10px">法人金額＝每天買賣超股數乘當天收盤價，是估算；上市加上櫃，不含 ETF。</p></section>`;
  }

  // 狀態用文字和圖示分辨，不用漲跌的紅綠色
  function riskSection(data) {
    const list = data.risks || [];
    if (!list.length) return "";
    const on = list.filter((item) => item.on);
    const state = (item) => (item.on === null ? "資料不足" : item.on ? "● 出現" : "○ 沒有");
    return `<section id="risk"><h2>風險提醒：${on.length ? on.map((item) => esc(item.name)).join("、") : "目前沒有條件出現"}</h2>
        <div class="scroll"><table class="risk"><thead><tr><th>條件</th><th class="text">狀態</th><th class="text">目前</th><th class="text">過去出現後怎麼樣</th></tr></thead><tbody>
        ${list.map((item) => `<tr${item.on ? ' class="on"' : ""}><th>${esc(item.name)}<small>${esc(item.meaning)}</small></th><td class="text">${state(item)}</td><td class="text wrap" data-label="目前">${esc(item.current)}</td><td class="text wrap" data-label="過去"><b>${esc(item.verdictText)}</b>　${esc(item.tested)}</td></tr>`).join("")}</tbody></table></div>
        <p class="note" style="margin-top:8px">條件來自你的操盤筆記。回測用加權指數 2001 年到 2026 年 12 月，不含成本。${esc(globalThis.TwStockMarketRisk.BASE)}。這是提醒，不是買賣建議。</p></section>`;
  }

  const ranges = (days) => `<div class="seg" role="group" aria-label="期間">${[[60, "3 個月"], [120, "半年"], [240, "1 年"]].map(([value, label]) => `<button type="button" data-days="${value}" aria-pressed="${days === value}">${label}</button>`).join("")}</div>`;

  /* ---------- What to look at first 今天先看 ---------- */

  const attentionLine = (data) => (data.watchedCount ? `<p><a href="#groups"><b>${data.attention.length ? `你的 ${data.watchedCount} 檔裡，今天先看 ${data.attention.length} 檔` : `你的 ${data.watchedCount} 檔今天沒有特別要看的`}</b></a></p>` : "");

  // current.covers：這一頁管哪些股票；「持股及觀察名單」連同名單以外、有交易計畫的一起看
  function attention(data, ui, { name, covers = () => true }) {
    const list = (data.attention || []).filter(({ row }) => covers(row.code));
    const watched = (data.watched || []).filter((item) => covers(item.code));
    if (!watched.length) return "";
    const shown = ui.more ? list : list.slice(0, 8);
    const ready = watched.filter((item) => item.ready).length;
    const loading = ready < watched.length ? `均線資料備好 ${ready}／${watched.length} 檔。` : "";
    return `<section><div class="bar"><h2>${list.length ? `今天先看這 ${list.length} 檔` : "今天沒有特別要看的"}</h2></div>
      ${list.length ? `<ul class="watchlist">${shown.map(({ row, reasons }) => `<li><a href="#stock-${esc(row.code)}"><b>${esc(row.name)}</b><small>${esc(row.code)}</small></a><span class="now">${esc(I.priceText(row.close))} ${changes(row.change, row.pct, "元", 1)}</span><span><b>${esc(reasons[0].text)}</b>${reasons.length > 1 ? `<br><span class="muted">${esc(reasons.slice(1).map((item) => item.text).join("；"))}</span>` : ""}</span></li>`).join("")}</ul>` : "<p>沒有碰到你設的價格，也沒有新公告、跌破或站回均線、單日漲跌 5% 以上，或接近推估追繳價。</p>"}
      ${list.length > shown.length ? `<p><button type="button" class="plain" data-more>再看其他 ${list.length - shown.length} 檔</button></p>` : ""}
      <p class="note">範圍是${name === globalScope.TwStockOwnLists.MINE ? "這份名單和有交易計畫" : "這份名單"}的 ${watched.length} 檔，先列你自己設的價格，再列追繳風險、公告、均線、漲跌和籌碼。${loading}這是提醒你去看，不是買賣建議。</p></section>`;
  }

  /* ---------- Groups 持股與族群 ---------- */

  const STOCK_COLUMNS = [["name", "股票"], ["close", "價格"], ["pct", "今日"], ["pct5", "近 5 日"], ["foreign5", "外資 5 日"], ["trust5", "投信 5 日"], ["dealer5", "自營商 5 日"], ["margin5", "融資 5 日"], ["verdict", "分類"], ["next", "重點"]];

  // 清單裡直接看得到離自己設的價格多遠
  function planText(row, plan) {
    if (!plan) return `<a href="#stock-${esc(row.code)}">設定</a>`;
    const at = globalScope.TwStockTradePlan.evaluate(plan, row.close);
    const bit = (label, price, gap) => (price ? `${label} ${esc(I.priceText(price))}<small>${I.signed(gap)}</small>` : "");
    return (at.owned ? bit("失效", plan.stop, at.toStop) || bit("目標", plan.target, at.toTarget) : bit("想買", plan.entry, at.toEntry)) || "有筆記";
  }

  // 還沒有完整分類的，先寫已公布的數字，再寫還缺什麼
  const gradeNote = (grade) => (!grade ? "正在讀取官方財報" : /^(basic|etf)$/.test(grade.id) ? `${esc(grade.text)}${grade.next ? `<br><span class="muted">${esc(grade.next)}</span>` : ""}` : esc(grade.next || grade.text || ""));

  // named：名單自己帶的項目與順序（見 tag_view.js 的 named），排在股票名稱後面
  function stockTable(rows, verdicts, sort, plans, named) {
    const columns = plans ? [...STOCK_COLUMNS.slice(0, 3), ["plan", "我的價格"], ...STOCK_COLUMNS.slice(3)] : named ? [STOCK_COLUMNS[0], ["item", named.column], ...STOCK_COLUMNS.slice(1)] : STOCK_COLUMNS;
    const order = (row) => named?.items.get(row.code)?.order ?? Infinity;
    const list = rows.slice().sort((a, b) => (sort === "item" && named ? order(a) - order(b) : sort === "verdict" ? (verdicts[a.code]?.grade?.label || "Z").localeCompare(verdicts[b.code]?.grade?.label || "Z") : sort === "name" ? a.code.localeCompare(b.code) : (b[sort] ?? -Infinity) - (a[sort] ?? -Infinity)));
    return `<div class="scroll"><table><thead><tr>${columns.map(([key, label]) => `<th${key === sort ? ` aria-sort="${key === "item" ? "ascending" : "descending"}"` : ""}${/verdict|next|item/.test(key) ? ' class="text"' : ""}>${/next|plan/.test(key) ? label : `<button type="button" data-sort="${key}">${label}${key === sort && key !== "item" ? " ↓" : ""}</button>`}</th>`).join("")}</tr></thead><tbody>
      ${list.map((row) => `<tr><th>${link(row)}</th>${named ? `<td class="text item">${named.items.get(row.code)?.html || ""}</td>` : ""}<td>${esc(I.priceText(row.close))}</td><td>${dayCell(row)}</td>${plans ? `<td>${planText(row, plans[row.code])}</td>` : ""}<td>${changeCell(row.change5, row.pct5)}</td><td>${yi(row.foreign5)}</td><td>${yi(row.trust5)}</td><td>${yi(row.dealer5)}</td><td>${yi(row.margin5)}</td><td class="text">${W.grade(verdicts[row.code]?.grade)}</td><td class="text wrap">${gradeNote(verdicts[row.code]?.grade)}</td></tr>`).join("")}</tbody></table></div>${list.some((row) => row.change === null && !row.live) ? '<p class="note">「不比價」是除權息當天，或前一天沒有成交，交易所不公布當天漲跌。</p>' : ""}`;
  }

  // current.list：整理好的名單（標籤），current.group：其中一個環節。每一頁最上面都是同一個分類選單，見 tag_view.js 的 picker
  function groups(data, current, rows, ui) {
    const g = current.summary;
    const short = rows.length > 60 && !ui.all;
    const tags = globalScope.TwStockTagView;
    const list = current.list;
    const missing = current.missing?.length ? `<p class="note">這 ${current.missing.length} 檔還沒有當日行情（上櫃資料未到、興櫃或停牌）：${current.missing.map((code) => `<a href="#stock-${esc(code)}">${esc([globalScope.TwStockTags?.NAMES[code], code].filter(Boolean).join(" "))}</a>`).join("、")}</p>` : "";
    const own = current.kind === "mine";
    const table = `<section><div class="bar"><h2>${rows.length} 檔${short ? "，先列成交金額最大的 60 檔" : ""}</h2>${short ? `<button type="button" class="plain" data-all>顯示全部</button>` : ""}</div>${stockTable(short ? rows.slice().sort((a, b) => b.value - a.value).slice(0, 60) : rows, data.verdicts, ui.sort, own ? data.plans : null, list ? tags.named(list, current.group) : null)}${missing}${list ? tags.sources(list) : ""}</section>`;
    const theme = current.kind === "theme" && data.themes.find((item) => item.name === current.name);
    const figures = `${status(data)}<p>${span(data)}${esc(g.state)}。今日 ${g.up} 檔上漲、${g.down} 檔下跌；${span(data)}外資 ${yi(g.foreign5)}、投信 ${yi(g.trust5)}、自營商 ${yi(g.dealer5)}，合計 ${yi(g.inst5)}；融資近 5 日 ${yi(g.margin5)}。${theme ? `<a href="#chain-${esc(theme.id)}">看上中下游</a>` : ""}</p>`;
    const empty = own && !rows.length && !current.missing?.length;
    const lead = `<section class="lead"><h1>${esc(current.title)}</h1>${ui.notice ? `<p role="status" class="coverage">${esc(ui.notice)}</p>` : ""}${empty ? "<p>這份名單還是空的，貼上股票代號就會出現在這裡。</p>" : figures}${tags?.twins(data, current) || ""}</section>`;
    const body = !own ? `${current.compare || ""}${table}` : `${attention(data, ui, current)}${data.editable ? ownForm(current, empty) : ""}${empty ? "" : table}${data.editable ? moreLists(data, current) : ""}`;
    return `${tags?.picker(data, current) || ""}${lead}${body}`;
  }

  // 改「持股及觀察名單」或自己的其他名單；電腦外掛裡舊版工具的持股會自動列進來
  function ownForm(current, empty) {
    const legacy = current.name === globalScope.TwStockOwnLists.MINE && !globalScope.TwStockWebEnv ? `<a href="main.html?tab=market">舊版工具「作戰首頁」</a>裡的持股會自動列進來，要拿掉請到那裡。` : "";
    const form = `<form class="edit" id="ownForm" data-own="${esc(current.name)}"><label>股票代號或公司名稱，用空格或換行隔開<textarea name="codes" rows="4" autocomplete="off" autocapitalize="characters" spellcheck="false">${esc((current.codes || []).join(" "))}</textarea></label>
        <p><button type="submit">儲存</button> <span role="status" id="ownStatus"></span></p>
        <p class="note">${legacy}名單只存在這個${globalScope.TwStockWebEnv ? "手機或瀏覽器" : "瀏覽器"}，不會上傳。</p></form>`;
    return empty ? `<section>${form}</section>` : `<details class="more"><summary>增減「${esc(current.name)}」的股票</summary>${form}</details>`;
  }

  const moreLists = (data, current) => `<section class="two">
      <details class="more"><summary>新增其他名單</summary><form class="edit" id="importForm">
        <label>名單名稱<input id="importName" name="name" maxlength="20" placeholder="例如：存股"></label>
        <label>Yahoo 自選股整頁，或直接打代號<textarea id="importText" name="text" rows="4"></textarea></label>
        <p><button type="submit">加入名單</button> <span role="status" id="importStatus"></span></p>
        <p class="note">同名的名單會換成新貼的內容。只存在這個瀏覽器，不會上傳。</p></form></details>
      <div class="edit"><h2>更新 A–D 分類</h2><p>${esc(data.analysis || (data.backfillLeft ? `全市場財報與月營收還差 ${data.backfillLeft} 張表，開著本頁會在背景慢慢補，補齊後每一檔都會自動分類。想先看自己的名單，可以按下面的按鈕逐檔分析。` : "分類由全市場財報自動計算，新一季公布後會跟著更新。按下面的按鈕會再加上現金流量與股價，算得更完整。"))}</p>
        <p><button type="button" data-analyze>${data.analyzing ? "停止" : "分析我的名單"}</button>${current.removable ? ` <button type="button" class="quiet" data-remove="${esc(current.name)}">移除「${esc(current.name)}」</button>` : ""}</p></div></section>`;

  /* ---------- Stock 個股 ---------- */

  const stock = (item, ui) => W.stock(item, ui, ranges);

  /* ---------- Old tools 舊版工具 ---------- */

  const TOOLS = [
    ["screener", "標的雷達", "條件選股與排序"], ["discovery", "標的找尋", "題材與候選清單"], ["revenue", "個股營收", "全部股票月營收"], ["technical", "技術籌碼", "技術指標與籌碼大表"],
    ["overview", "主題總覽", "原本 23 個主題"], ["ex-dividend", "除權息", "除權息日程"], ["disposition", "處置股", "處置名單與出關日"], ["catalyst", "催化劑 & 新聞", "事件與新聞"],
    ["macro", "總體經濟與風險", "總經指標、Tide 風險"], ["podcast", "Podcast", "節目重點整理"], ["help", "資料健康", "來源狀態、資料修復"], ["market", "作戰首頁", "原本的首頁、期貨水位與持股作戰室"],
    ["watch", "我的追蹤（v22）", "群組、供應鏈分類與批次分析"], ["report", "個股透視（v22）", "單檔分析與舊版操盤報告"]
  ];

  const tools = (live) => `<section class="lead"><h1>舊版工具</h1><p>原本的分頁都留在這裡，一點就開。新畫面打開時不會先載入它們。</p>${globalScope.TwStockWebEnv ? "<p>舊版工具另外存自己的資料，在手機上一開始是示範持股；要換成你的，用它裡面的「匯入裝置資料」。</p>" : ""}</section>
    <section class="tools">${TOOLS.map(([id, name, text]) => `<div><h3>${live ? `<a href="main.html?tab=${id}">${esc(name)}</a>` : esc(name)}</h3><p class="muted">${esc(text)}</p></div>`).join("")}</section>`;

  const compare = (a, b) => `<section class="lead"><h1>${esc(a.name)} 和 ${esc(b.name)}</h1><p><a href="#stock-${esc(a.code)}">看${esc(a.name)}</a>　<a href="#stock-${esc(b.code)}">看${esc(b.name)}</a></p></section>${R.renderComparison(a, b)}`;

  globalScope.TwStockAppViews = { freshLine, dataStatus, market, world, groups, groupTable, stock, tools, compare, drawPrice, drawBars, drawLine, drawMap, METRICS };
})(typeof globalThis !== "undefined" ? globalThis : self);
