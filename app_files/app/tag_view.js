"use strict";

/*
 * Tag views (v26.23)
 * 分類與標籤的畫面：族群頁的分類選單、個股頁的標籤列、標籤頁的環節比較、全部標籤總覽、上方搜尋。
 * 資料只有一份，在 features/stock_tags.js；沒有上過任何一張圖的股票只有官方產業別，不替它猜題材。
 */
(() => {
  const Tags = globalThis.TwStockTags;
  const F = globalThis.TwStockMarketFlow;
  const { esc } = globalThis.TwStockInsightRenderer;

  const href = (list, group = "") => `#group-list-${encodeURIComponent(group ? `${list}/${group}` : list)}`;
  const industryHref = (name) => `#group-industry-${encodeURIComponent(name)}`;

  /* ---------- Stock page 個股頁 ---------- */

  // 官方產業別排第一個，後面是各名單的「主題 環節」；出處收在下面，點開看得到每個標籤來自哪張圖
  function stockTags(code, industry, official = false) {
    const tags = Tags.tagsOf(code);
    if (!tags.length && !official) return "";
    const chips = [official ? `<a href="${industryHref(industry)}"><b>${esc(industry)}</b><span>官方產業別</span></a>` : "", ...tags.map((tag) => `<a href="${href(tag.list, tag.group)}"><b>${esc(tag.list)}</b><span>${esc(tag.group)}</span></a>`)].join("");
    const sources = tags.map((tag) => `<li><a href="${href(tag.list, tag.group)}">${esc(tag.list)} / ${esc(tag.group)}</a>${tag.item ? `：${esc(tag.item)}` : ""}<small>${esc(Tags.imageText(tag.image))}</small></li>`).join("");
    return `<section class="tagline" aria-label="標籤"><div class="tags">${chips}</div>${tags.length
      ? `<details><summary>每個標籤的環節與出處</summary><ul>${sources}</ul><p class="note">分類和項目照圖表整理，還沒有逐項用公司文件查證，不是買賣建議。查證過的公司說明在下面「5 個問題」。</p></details>`
      : '<p class="note">這檔還沒有出現在整理過的概念股圖上，所以只有官方產業別。</p>'}</section>`;
  }

  /* ---------- Tag page 標籤頁 ---------- */

  // 名單給股票表用的欄位：項目、所在環節（不是第 1 張圖的標出第幾張）、圖上的順序
  function named(list, group = "") {
    const items = new Map();
    for (const part of list.groups) {
      if (group && part.name !== group) continue;
      for (const entry of part.items) {
        const place = [group ? "" : part.name, entry.image > 1 ? `圖 ${entry.image}` : ""].filter(Boolean).join("・");
        const text = entry.item ? `${esc(entry.item)}${place ? `<small>${esc(place)}</small>` : ""}` : esc(place || part.name);
        const before = items.get(entry.code);
        items.set(entry.code, before ? { ...before, html: `${before.html}<br>${text}` } : { html: text, order: items.size });
      }
    }
    return { column: list.groups.some((part) => part.items.some((entry) => entry.item)) ? list.column : "環節", items };
  }

  const summaries = (list, stocks) => list.groups.map((part) => ({ ...F.summarize(part.name, part.items.map((entry) => stocks.get(entry.code)).filter(Boolean)), path: `${list.name}/${part.name}` }));

  // 同一個主題的各環節放在一起比：漲跌、外資、投信、融資
  function compare(list, group, stocks, sort) {
    if (list.groups.length < 2) return "";
    const chip = (name, label, count) => `<a href="${href(list.name, name)}"${name === group ? ' aria-current="page"' : ""}>${esc(label)}（${count}）</a>`;
    return `<section style="display:grid;gap:12px"><div class="seg" role="group" aria-label="環節">${chip("", "全部", Tags.codesOf(list).length)}${list.groups.map((part) => chip(part.name, part.name, part.items.length)).join("")}</div>
      ${group ? "" : `<div><h2>各環節比較</h2>${globalThis.TwStockAppViews.groupTable(summaries(list, stocks), sort, "list", "環節")}<p class="note" style="margin-top:8px">漲跌是環節裡股票的中位數，買賣超是金額合計。有些公司同時在好幾個環節或做很多種產品，合計不能當成這個環節單獨的資金。</p></div>`}</section>`;
  }

  const sources = (list) => `<p class="note">出處：${list.images.map((image, at) => `${list.images.length > 1 ? `圖 ${at + 1} ` : ""}${esc(Tags.imageText(image))}`).join("；")}。${list.images.length > 1 ? "標「圖 2」的只出現在圖 2，其餘以圖 1 為準。" : ""}代號與名稱在 ${esc(list.checked)} 和證交所、櫃買中心的名單核對過；分類和項目照圖表整理，不是買賣建議。${list.notes.map(esc).join("")}</p>`;

  /* ---------- All tags 全部標籤 ---------- */

  const areas = () => [...new Set(Tags.LISTS.map((list) => list.area))];

  function overview(data, stocks, sort) {
    const rows = Tags.LISTS.map((list) => F.summarize(list.name, Tags.codesOf(list).map((code) => stocks.get(code)).filter(Boolean)));
    return `${picker(data, { kind: "tags" })}<section class="lead"><h1>概念股標籤比較</h1><p>${Tags.LISTS.length} 個標籤、${Object.keys(Tags.NAMES).length} 檔股票。點標籤看各環節的比較和成員；一檔股票可以同時有好幾個標籤。</p></section>
      <section>${globalThis.TwStockAppViews.groupTable(rows, sort, "list", "標籤")}<p class="note" style="margin-top:8px">漲跌是成員的中位數，買賣超是金額合計。同一檔會算進它的每一個標籤，所以標籤之間不能相加。分類整理自口袋證券的圖表，每個標籤頁最下面有出處與日期。</p></section>`;
  }

  /* ---------- Category picker 分類選單 ---------- */

  // 官方產業別、櫃買中心題材和概念股標籤排進同一套領域；沒寫到的官方產業放最後一組
  const PLACES = {
    "AI 伺服器": { industries: ["電腦及週邊設備業"], themes: ["5300"] }, "光通訊與衛星": { industries: ["通信網路業"] }, "半導體": { industries: ["半導體業"] },
    "電路板與材料": { industries: ["電子零組件業"], themes: ["J000"] }, "機器人與工業電腦": { industries: ["電機機械"] }, "資訊安全": { industries: ["資訊服務業", "數位雲端"] },
    "國防與運輸": { industries: ["汽車工業"], themes: ["A300"] }, "其他電子": { industries: ["光電業", "其他電子業", "電子通路業"] }, "能源與電網": { industries: ["綠能環保", "電器電纜", "油電燃氣業"], themes: ["AD10"] }
  };
  // 同一個主題只放一個入口，另一份名單從那一頁連過去
  const SAME = [{ list: "低軌衛星", theme: "4100" }, { list: "資安", theme: "5500" }, { list: "PCB 產業鏈", theme: "L000" }, { list: "航運", industry: "航運業" }, { industry: "半導體業", theme: "D000" }, { industry: "金融保險業", theme: "U000" }];
  const REST = "金融、民生與傳統產業";
  const FRONT = 5; // 最前面先列成交金額最大的幾個官方產業

  function picker(data, current) {
    const on = (kind, name) => (current.kind === kind && (current.list?.name || current.name) === name ? ' aria-current="page"' : "");
    const chip = (kind, name, count) => `<a href="#group-${kind}-${encodeURIComponent(name)}"${on(kind, name)}>${esc(name)}${count === undefined ? "" : `（${count}）`}</a>`;
    const hidden = { industry: new Set(SAME.filter((item) => item.list && item.industry).map((item) => item.industry)), theme: new Set(SAME.map((item) => item.theme).filter(Boolean)) };
    const industries = new Map(data.industries.map((group) => [group.name, group]));
    const official = (name) => (industries.has(name) && !hidden.industry.has(name) ? chip("industry", name, industries.get(name).count) : "");
    const theme = (id) => { const found = data.themes.find((item) => item.id === id); return found ? chip("theme", found.name, found.codes?.length) : ""; };
    const placed = new Set(Object.values(PLACES).flatMap((place) => place.industries));
    const [tagged, others] = [areas().slice(0, -1), areas().slice(-1)];
    const parts = [...tagged, "其他電子", "能源與電網", ...others].map((area) => [area, [...(PLACES[area]?.industries || []).map(official), ...(PLACES[area]?.themes || []).map(theme), ...Tags.LISTS.filter((list) => list.area === area).map((list) => chip("list", list.name, Tags.codesOf(list).length))]]);
    parts.push([REST, data.industries.filter((group) => !placed.has(group.name)).map((group) => official(group.name))]);
    if (data.screens?.length) parts.push(["用財報篩選（到最新一季）", data.screens.map((item) => chip("screen", item.name, item.codes.length))]);

    const front = [...data.mine.map((item) => ["mine", item.name]), ...data.industries.slice(0, FRONT).map((group) => ["industry", group.name])];
    const here = current.list?.name || current.name;
    if (here && !front.some(([kind, name]) => kind === current.kind && name === here)) front.push([current.kind, here]);
    return `<nav class="cats" aria-label="分類"><div class="seg">${front.map(([kind, name]) => chip(kind, name)).join("")}</div>
      <details><summary>全部分類</summary><p><a href="#tags"${current.kind === "tags" ? ' aria-current="page"' : ""}>比較 ${Tags.LISTS.length} 個概念股標籤</a></p>${parts.map(([area, items]) => [area, items.join("")]).filter(([, items]) => items).map(([area, items]) => `<h4>${esc(area)}</h4><div class="seg">${items}</div>`).join("")}
      <p class="note">官方產業別（例如半導體業）一檔只有一個；概念股標籤整理自圖表，一檔可以有好幾個。</p></details></nav>`;
  }

  // 同一個主題的另一份名單
  function twins(data, current) {
    const here = current.list?.name || current.name;
    const mine = SAME.find((item) => (current.kind === "list" ? item.list === here : current.kind === "industry" ? item.industry === here : current.kind === "theme" && data.themes.find((row) => row.name === here)?.id === item.theme));
    const found = mine?.theme && data.themes.find((row) => row.id === mine.theme);
    const links = !mine ? [] : [
      current.kind !== "list" && mine.list ? `<a href="${href(mine.list)}">概念股標籤「${esc(mine.list)}」（有環節比較）</a>` : "",
      current.kind !== "industry" && mine.industry ? `<a href="${industryHref(mine.industry)}">官方產業「${esc(mine.industry)}」全部公司</a>` : "",
      current.kind !== "theme" && found ? `<a href="#group-theme-${encodeURIComponent(found.name)}">櫃買中心題材「${esc(found.name)}」${found.codes?.length ? ` ${found.codes.length} 檔` : ""}</a>` : ""
    ].filter(Boolean);
    return links.length ? `<p>同一個主題還有：${links.join("、")}。</p>` : "";
  }

  /* ---------- Search 搜尋 ---------- */

  // 搜尋框裡股票後面列出的標籤與官方產業
  function suggest(text, industries, limit = 5) {
    const value = text.trim();
    if (value.length < 2) return [];
    const found = Tags.search(value, limit).map((hit) => ({ hash: href(hit.list, hit.group), name: hit.group ? `${hit.list}：${hit.group}` : hit.list, note: hit.item ? `${Tags.NAMES[hit.code]} ${hit.item}` : `標籤　${hit.count} 檔` }));
    const official = industries.filter((group) => group.name.includes(value)).slice(0, 2).map((group) => ({ hash: industryHref(group.name), name: group.name, note: `官方產業　${group.count} 檔` }));
    return [...found, ...official].slice(0, limit);
  }

  // 標籤裡有、但行情表沒有的股票（興櫃、停牌），用代號或名稱也找得到
  function unquoted(text, stocks, limit = 3) {
    const value = text.trim();
    if (!value) return [];
    return Object.entries(Tags.NAMES).filter(([code, name]) => !stocks.has(code) && (code.startsWith(value) || name.includes(value))).slice(0, limit).map(([code, name]) => ({ hash: `#stock-${code}`, name, note: code }));
  }

  // 選股頁的篩選選單
  const options = (current) => `<option value="">不限</option>${areas().map((area) => `<optgroup label="${esc(area)}">${Tags.LISTS.filter((list) => list.area === area).map((list) => `<option${list.name === current ? " selected" : ""}>${esc(list.name)}</option>`).join("")}</optgroup>`).join("")}`;

  globalThis.TwStockTagView = { href, stockTags, named, compare, sources, picker, twins, overview, suggest, unquoted, options };
})();
