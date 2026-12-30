"use strict";

/*
 * Tag views (v26.21)
 * 標籤的畫面：個股頁的標籤列、標籤頁的環節比較、全部標籤總覽、上方搜尋。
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
  const chips = (current = "") => areas().map((area) => `<div><h4>${esc(area)}</h4><div class="seg">${Tags.LISTS.filter((list) => list.area === area).map((list) => `<a href="${href(list.name)}"${list.name === current ? ' aria-current="page"' : ""}>${esc(list.name)}（${Tags.codesOf(list).length}）</a>`).join("")}</div></div>`).join("");

  // 族群頁上的入口；標籤很多，先收起來，不把股票表推得太下面
  const entry = (current = "") => `<div><h3>概念股標籤</h3><p><a href="#tags">比較全部 ${Tags.LISTS.length} 個標籤</a></p><details class="tagpick"><summary>選一個標籤</summary>${chips(current)}</details></div>`;

  function overview(data, stocks, sort) {
    const rows = Tags.LISTS.map((list) => F.summarize(list.name, Tags.codesOf(list).map((code) => stocks.get(code)).filter(Boolean)));
    return `<section class="lead"><h1>概念股標籤</h1><p>${Tags.LISTS.length} 個標籤、${Object.keys(Tags.NAMES).length} 檔股票。點標籤看各環節的比較和成員；一檔股票可以同時有好幾個標籤。</p></section>
      <section>${globalThis.TwStockAppViews.groupTable(rows, sort, "list", "標籤")}<p class="note" style="margin-top:8px">漲跌是成員的中位數，買賣超是金額合計。同一檔會算進它的每一個標籤，所以標籤之間不能相加。分類整理自口袋證券的圖表，每個標籤頁最下面有出處與日期。</p></section>
      <section class="tagpick"><h2>依領域找</h2>${chips()}</section>`;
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

  globalThis.TwStockTagView = { href, stockTags, named, compare, sources, entry, overview, suggest, unquoted, options };
})();
