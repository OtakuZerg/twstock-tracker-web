"use strict";

/*
 * App shell (v23 preview)
 * 路由與事件。資料由 globalThis.TwStockAppSource 提供：market()、stocks()、stock(code)。
 */
{
  const V = globalThis.TwStockAppViews;
  const F = globalThis.TwStockMarketFlow;
  const source = globalThis.TwStockAppSource;
  const main = document.querySelector("main");
  const input = document.querySelector("#find");
  const list = document.querySelector("#findList");
  const view = document.querySelector("#view");
  // 手機只有中間的 #view 捲動，寬螢幕捲動整頁
  const scroller = () => (getComputedStyle(view).overflowY === "auto" ? view : document.scrollingElement);
  const TABLES = ".scroll, .si-table-wrap";
  let touching = false;
  let movedAt = 0;
  let waiting = 0;

  // 資料陸續到齊時會重畫。手指還在畫面上或還在滑動就等停下來，不然會打斷滑動
  function whenStill(run) {
    clearTimeout(waiting);
    if (!touching && Date.now() - movedAt > 250) run();
    else waiting = setTimeout(() => whenStill(run), 150);
  }

  // 展開的段落：重畫前後段落數一樣才還原，內容換了就不猜
  const folds = () => Array.from(main.querySelectorAll("details"), (node) => node.open);
  const unfold = (saved) => { const nodes = main.querySelectorAll("details"); if (saved?.length === nodes.length) nodes.forEach((node, index) => { if (node.open !== saved[index]) node.open = saved[index]; }); };

  // 重畫前記住位置，重畫後還原：以畫面上最近的標題對齊，上面多出一段內容也不會跳走；展開的段落、表格左右滑到哪也留著
  function holdPlace() {
    const opened = folds();
    const box = scroller();
    const place = box.scrollTop;
    const topOf = (node) => node.getBoundingClientRect().top;
    const heading = Array.from(main.querySelectorAll("h2")).filter((node) => topOf(node) < innerHeight / 2).pop();
    const mark = heading && { text: heading.textContent, top: topOf(heading) };
    const sides = Array.from(main.querySelectorAll(TABLES), (node) => node.scrollLeft);
    return () => {
      unfold(opened);
      box.scrollTop = place;
      const same = place > 0 && mark && Array.from(main.querySelectorAll("h2")).find((node) => node.textContent === mark.text);
      if (same) box.scrollTop += topOf(same) - mark.top;
      const tables = main.querySelectorAll(TABLES);
      if (tables.length === sides.length) tables.forEach((node, index) => { node.scrollLeft = sides[index]; });
    };
  }
  const W = globalThis.TwStockFrameworkView;
  const P = globalThis.TwStockTradePlan;
  const Tags = globalThis.TwStockTags;
  const TagView = globalThis.TwStockTagView;
  const Insight = globalThis.TwStockInsight;
  const Own = globalThis.TwStockOwnLists;
  const ui = { days: 120, metric: "foreign5", sort: "", notice: "", open: new Set() };
  let data = null;
  let stocks = new Map();
  let turn = 0;
  let screen = "";

  /* ---------- Back 返回上一頁 ---------- */

  /*
   * 每一頁記住離開時的位置、排序和展開的段落，按「返回」或瀏覽器的上一頁都回到同一個地方。
   * at：現在是第幾頁，寫在瀏覽器的歷史紀錄裡；places 放在 sessionStorage，關掉分頁就沒有了。
   */
  const PLACES = "twstock-places";
  const backButton = document.querySelector("#back");
  let at = Number.isInteger(history.state?.at) ? history.state.at : 0;
  let places = [];
  try { places = JSON.parse(sessionStorage.getItem(PLACES)) || []; } catch (_) { places = []; }
  let aim = null; // 返回後要回到的位置；內容還沒長出來就先記著，使用者一動手就取消
  history.scrollRestoration = "manual";
  history.replaceState({ at }, "");

  function leave() {
    const shown = Array.from(main.querySelectorAll("[data-insight-section]")).filter((node) => node.open).map((node) => node.dataset.insightSection);
    places[at] = { top: scroller().scrollTop, sides: Array.from(main.querySelectorAll(TABLES), (node) => node.scrollLeft), folds: folds(), open: shown, title: main.querySelector("h1")?.textContent || "", ui: { sort: ui.sort, all: ui.all, more: ui.more } };
  }

  // 這時畫面還是上一頁的內容，先記下來，再分辨是往回走還是打開新的一頁
  function turnPage() {
    leave();
    const known = Number.isInteger(history.state?.at);
    if (known) at = history.state.at;
    else { at += 1; places.length = at; history.replaceState({ at }, ""); }
    aim = known && places[at] ? { ...places[at], until: Date.now() + 10000 } : null;
    Object.assign(ui, { sort: "", all: false, more: false, notice: "" }, aim?.ui);
    try { sessionStorage.setItem(PLACES, JSON.stringify(places)); } catch (_) { /* 存不下就只留在這次開啟期間 */ }
    paintBack();
  }

  function paintBack() {
    backButton.hidden = at === 0;
    const title = places[at - 1]?.title;
    backButton.setAttribute("aria-label", title ? `返回${title}` : "返回上一頁");
  }

  // 回到記住的位置；內容比較慢出來時，每次重畫都再試一次
  function land() {
    if (!aim) return;
    if (Date.now() > aim.until) { aim = null; return; }
    const box = scroller();
    unfold(aim.folds);
    const tables = main.querySelectorAll(TABLES);
    if (tables.length === aim.sides.length) tables.forEach((node, index) => { node.scrollLeft = aim.sides[index]; });
    box.scrollTop = aim.top;
    if (Math.abs(box.scrollTop - aim.top) < 2) aim = null;
  }

  paintBack();
  backButton.addEventListener("click", () => history.back());
  for (const type of ["touchstart", "wheel", "keydown", "pointerdown"]) document.addEventListener(type, () => { aim = null; }, { passive: true, capture: true });

  const sortOf = (fallback) => ui.sort || fallback;
  const draw = { run: () => {} };

  function mark(id) {
    document.querySelectorAll(".top nav a").forEach((link) => (link.getAttribute("href") === id ? link.setAttribute("aria-current", "page") : link.removeAttribute("aria-current")));
  }

  function showMarket() {
    mark("#market");
    main.innerHTML = V.market(data, { ...ui, sort: sortOf("foreign5") });
    draw.run = () => {
      V.drawPrice(document.querySelector("#indexChart"), data.index, { days: ui.days, volume: false, unit: "點" });
      V.drawMap(document.querySelector("#industryMap"), data.industries, ui.metric);
    };
  }

  // 籌碼、夜盤、美股：停在這一頁時每分鐘更新夜盤與美股
  function showWorld() {
    mark("#world");
    draw.run = () => {};
    main.innerHTML = V.world(data, source.world(), stocks);
  }

  // 選股：AI、成長、防禦與外資投信的長短期，見 pick_view.js
  function showPicks() {
    mark("#picks");
    draw.run = () => {};
    globalThis.TwStockPickView.show(main, source.picks(), () => { if (screen === "picks") route(true); });
  }

  function showGroup(kind, name) {
    mark("#groups");
    if (kind === "mine" && Own.isMine(name)) name = Own.MINE; // 舊網址的「目前持股」
    const mine = data.mine.find((item) => item.name === name);
    const theme = data.themes.find((item) => item.name === name);
    // 標籤的網址是「名單」或「名單/環節」
    const [listName, part = ""] = kind === "list" ? name.split("/") : [];
    const list = kind === "list" ? Tags.find(listName) : null;
    const group = list?.groups.some((item) => item.name === part) ? part : "";
    if (kind === "list" && !list) return showTags();
    const listed = list && Tags.codesOf(list, group);
    const rows = kind === "industry" ? Array.from(stocks.values()).filter((row) => row.industry === name) : (listed || (kind === "mine" ? mine : kind === "screen" ? data.screens?.find((item) => item.name === name) : theme)?.codes || []).map((code) => stocks.get(code)).filter(Boolean);
    const missing = (listed || (kind === "mine" && mine?.codes) || []).filter((code) => !stocks.has(code));
    const summary = kind === "industry" ? data.industries.find((item) => item.name === name) : F.summarize(name, rows);
    if (!summary) return showMarket();
    const sort = sortOf(kind === "mine" ? "name" : list ? "item" : "foreign5"); // 標籤頁先照環節的順序排
    const title = list ? [list.name, group].filter(Boolean).join("：") : name;
    const covers = (code) => name === Own.MINE || mine?.codes.includes(code);
    main.innerHTML = V.groups(data, { kind, name, title, summary, missing, list, group, codes: mine?.codes, covers, compare: list ? TagView.compare(list, group, stocks, sort) : "", removable: mine?.removable }, rows, { ...ui, sort });
    draw.run = () => {};
    source.watch?.(rows.slice().sort((a, b) => b.value - a.value).map((row) => row.code));
    return undefined;
  }

  // 選單的「族群」：先看自己的清單，沒有就看第一個官方產業；產業分類比行情晚到，先說明，到了會自己重畫
  function showFirstGroup() {
    const mine = data.mine.find((item) => item.codes.length);
    const first = mine || data.industries[0];
    if (first) return showGroup(mine ? "mine" : "industry", first.name);
    mark("#groups");
    draw.run = () => {};
    main.innerHTML = '<h1>族群</h1><p role="status">產業分類還在讀取，讀到會自己更新。也可以先看<a href="#tags">概念股標籤</a>。</p>';
    return undefined;
  }

  // 全部標籤放在一起比較，見 tag_view.js
  function showTags() {
    mark("#groups");
    draw.run = () => {};
    main.innerHTML = TagView.overview(data, stocks, sortOf("foreign5"));
  }

  /* ---------- Data status 資料更新狀態 ---------- */

  let freshText = "";
  let freshTimer = 0;
  let stockDate = "";
  const openCode = () => (screen === "stock" ? decodeURIComponent(location.hash.slice(1)).split("-")[1] : "");
  function paintFresh(message = "") {
    if (!source.status) return;
    const now = source.status();
    const html = V.freshLine(now, message);
    if (html !== freshText) { document.querySelector("#fresh").innerHTML = html; freshText = html; }
    if (screen === "data") main.innerHTML = V.dataStatus(now);
  }
  document.querySelector("#fresh").addEventListener("click", async (event) => {
    if (!event.target.closest("[data-sync]")) return;
    const code = openCode();
    const message = await source.sync({ force: true, code });
    if (message) { paintFresh(message); clearTimeout(freshTimer); freshTimer = setTimeout(() => paintFresh(), 6000); return; }
    if (code && code === openCode()) reloadStock(code);
  });

  // 有新的一天時在原地換資料，不清空畫面、不收合已展開的段落
  function reloadStock(code) {
    const own = turn;
    const row = stocks.get(code);
    stockDate = data.date;
    const show = (item) => { if (own === turn && item && !(main.contains(document.activeElement) && document.activeElement.matches("input, textarea, select"))) paintStock(item, row); };
    source.stock(code, show).then(show);
  }

  async function showStock(code) {
    stockDate = data.date;
    mark("#groups");
    const own = turn;
    const row = stocks.get(code);
    source.watch?.([code]);
    // 先用手上已有的全市場資料畫出標題，完整資料到了再補，不讓畫面空等
    main.innerHTML = `<section class="stock-head"><div><p class="muted">${row ? `${row.code}　${row.market}　${row.industry}` : ""}</p><h1></h1></div></section><p class="muted" role="status">讀取中</p>`;
    main.querySelector("h1").textContent = row?.name || Tags.NAMES[code] || code;
    ui.open.clear();
    aim?.open.forEach((id) => ui.open.add(id));
    let queued = 0;
    const show = (item) => {
      if (own !== turn) return;
      // 正在打字時不重畫；多個來源同時到只畫一次
      if (main.contains(document.activeElement) && document.activeElement.matches("input, textarea, select")) { clearTimeout(queued); queued = setTimeout(() => show(item), 1500); return; }
      clearTimeout(queued);
      queued = setTimeout(() => whenStill(() => { if (own === turn) paintStock(item, row); }), 120);
    };
    const item = await source.stock(code, show);
    if (own !== turn) return;
    if (!item) { main.querySelector("[role=status]").textContent = "早期版本只放了你清單裡的 74 檔，這檔正式版才會有完整資料。"; return; }
    paintStock(item, row);
  }

  function paintStock(item, row) {
    main.querySelectorAll("[data-insight-section]").forEach((node) => (node.open ? ui.open.add(node.dataset.insightSection) : ui.open.delete(node.dataset.insightSection)));
    const saved = main.querySelector("#planForm");
    if (saved?.contains(document.activeElement)) return; // 正在填計畫時不重畫
    const restore = holdPlace();
    main.innerHTML = V.stock(item, { ...ui, group: data.industries.find((group) => group.name === row?.industry) });
    draw.levels = () => { item.plan = source.item(item.model.code).plan; draw.run(); };
    draw.run = () => {
      const t = item.model.technical;
      const levels = [t.resistances?.[0] && { price: t.resistances[0].price, label: "壓力" }, ...[["entry", "買進"], ["stop", "失效"], ["target", "目標"]].map(([key, label]) => item.plan?.[key] && { price: item.plan[key], label })].filter(Boolean);
      if (item.rows.length > 1) V.drawPrice(document.querySelector("#stockChart"), item.rows, { days: ui.days, levels });
      const flows = (item.facts?.flow.days || []).slice(-60);
      [["#foreignChart", "foreign"], ["#trustChart", "trust"]].forEach(([id, role]) => { const host = document.querySelector(id); if (host && flows.length) V.drawBars(host, flows.map((day) => [day.date, day[role]]), "張"); });
      if (item.marginDays.length) V.drawLine(document.querySelector("#marginChart"), item.marginDays, "張");
    };
    if (document.querySelector("#stockChart")) draw.run();
    restore();
    land();
  }

  async function showCompare(a, b) {
    mark("#groups");
    const own = turn;
    main.innerHTML = '<h1>兩檔比較</h1><p class="muted" role="status">讀取中</p>';
    draw.run = () => {};
    const models = await source.compare(a, b);
    if (own === turn) { main.innerHTML = V.compare(...models); land(); }
  }

  // 產業鏈地圖自己管畫面與捲動，見 chain_map.js
  function showChain(id, segment) {
    mark("#chains");
    draw.run = () => {};
    globalThis.TwStockChainMap.show(main, { id, segment, data, stocks, source, returning: Boolean(aim), redraw: () => { if (/^chains?$/.test(screen)) route(true); } });
  }

  function route(keep = false) {
    const hash = decodeURIComponent(location.hash.slice(1)) || "market";
    const restore = keep ? holdPlace() : () => { scroller().scrollTop = 0; };
    clearTimeout(waiting);
    turn += 1;
    const [kind, second, ...rest] = hash.split("-");
    screen = kind;
    // 第一次打開、資料還沒到就按選單：先說正在讀，資料到了會再畫一次
    source.watchWorld?.(kind === "world");
    if (!data && /^(market|world|picks|groups?|tags|stock|compare)$/.test(kind)) { mark(/^(market|world|picks)$/.test(kind) ? `#${kind}` : "#groups"); main.innerHTML = '<p role="status">第一次打開要先抓全市場資料，約需十幾秒。</p>'; draw.run = () => {}; return; }
    if (kind === "stock") showStock(second);
    else if (kind === "compare" && source.compare) showCompare(second, rest[0]);
    else if (kind === "group") showGroup(second, rest.join("-"));
    else if (kind === "tags") showTags();
    else if (kind === "groups") showFirstGroup();
    else if (kind === "chains" || kind === "chain") showChain(second, rest.join("-"));
    else if (kind === "method") { mark("#method"); main.innerHTML = globalThis.TwStockMethodView.page(); globalThis.TwStockMethodView.bind(main); draw.run = () => {}; }
    else if (kind === "tools") { mark("#tools"); main.innerHTML = V.tools(source.live); draw.run = () => {}; }
    else if (kind === "data" && source.status) { mark("#data"); draw.run = () => {}; paintFresh(); }
    else if (kind === "world" && source.world) showWorld();
    else if (kind === "picks" && source.picks) showPicks();
    else if (kind === "market") showMarket();
    else return;
    if (kind !== "stock") draw.run();
    restore();
    land();
  }

  function suggest() {
    const text = input.value.trim();
    const hits = text ? Array.from(stocks.values()).filter((row) => row.code.startsWith(text) || row.name.includes(text)).sort((a, b) => b.value - a.value).slice(0, 8) : [];
    // 股票在前（含沒有當日行情的興櫃），後面接對到的標籤與官方產業
    const found = [...hits.map((row) => ({ hash: `#stock-${row.code}`, name: row.name, note: row.code })), ...TagView.unquoted(text, stocks), ...TagView.suggest(text, data?.industries || [])];
    list.hidden = !found.length;
    list.replaceChildren(...found.map((hit) => {
      const item = document.createElement("li");
      const link = item.appendChild(document.createElement("a"));
      link.href = hit.hash;
      link.append(hit.name, Object.assign(document.createElement("span"), { textContent: hit.note, className: "muted" }));
      return item;
    }));
    return found;
  }

  input.addEventListener("input", suggest);
  document.querySelector(".find").addEventListener("submit", (event) => { event.preventDefault(); const hit = suggest()[0]; if (hit) { location.hash = hit.hash; input.value = ""; suggest(); } });
  list.addEventListener("click", () => { input.value = ""; list.hidden = true; });
  document.addEventListener("click", (event) => {
    const jump = event.target.closest("[data-jump]");
    if (jump) { event.preventDefault(); document.getElementById(jump.getAttribute("href").slice(1))?.scrollIntoView({ block: "start" }); return; }
    const button = event.target.closest("[data-days],[data-metric],[data-sort],[data-all],[data-more]");
    if (!button) return;
    if (button.dataset.days) { ui.days = Number(button.dataset.days); button.parentElement.querySelectorAll("button").forEach((item) => item.setAttribute("aria-pressed", item === button)); draw.run(); return; }
    if (button.dataset.metric) ui.metric = button.dataset.metric;
    if (button.dataset.sort) ui.sort = button.dataset.sort;
    if ("all" in button.dataset) ui.all = true;
    if ("more" in button.dataset) ui.more = true;
    route(true);
  });
  main.addEventListener("change", (event) => {
    const code = screen === "stock" ? decodeURIComponent(location.hash.slice(1)).split("-")[1] : "";
    const redraw = () => { if (screen === "stock" && location.hash.includes(code)) paintStock(source.item(code), stocks.get(code)); };
    if (event.target.matches("[data-ab-line]")) { source.setLine(event.target.value).then(redraw); return; }
    // 筆記與換環節由個股透視的程式存檔，存好後重畫；打字中的欄位失焦才會觸發
    if (code && event.target.matches("[data-insight-note],[data-insight-node]")) { setTimeout(redraw, 50); return; } });
  addEventListener("hashchange", () => { turnPage(); route(); });
  const find = (text) => { const value = text.trim(); return stocks.get(value.toUpperCase()) || Array.from(stocks.values()).find((row) => row.name === value) || Array.from(stocks.values()).find((row) => value && row.name.startsWith(value)); };
  /* 交易計畫：打字時即時試算，離開欄位就存檔 */
  const planOf = (form) => P.normalize(Object.fromEntries(new FormData(form)));
  const paintPlan = (form) => { document.querySelector("#planResult").innerHTML = W.planResult(planOf(form), Number(form.dataset.price), Boolean(form.dataset.etf)); };
  main.addEventListener("input", (event) => { const form = event.target.closest("#planForm"); if (form) paintPlan(form); });
  main.addEventListener("change", (event) => {
    const form = event.target.closest("#planForm");
    if (!form) return;
    const say = (text) => { const note = document.querySelector("#planStatus"); if (note) note.textContent = text; };
    source.savePlan(form.dataset.code, planOf(form)).then(() => { say("已存。"); draw.levels?.(); }, (error) => say(`沒存成功：${error?.message || error}。`));
  });
  main.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (event.target.id === "versus") { const other = find(event.target.elements.code.value); if (other) location.hash = `compare-${location.hash.split("-")[1]}-${other.code}`; return; }
    if (event.target.id === "planForm") { document.activeElement?.blur(); return; }
    if (event.target.id === "ownForm") { saveOwnList(event.target); return; }
    if (event.target.id !== "importForm") return;
    try {
      const result = await source.importList(event.target.elements.name.value.trim(), event.target.elements.text.value);
      document.activeElement?.blur();
      data = source.current().data;
      location.hash = `group-mine-${encodeURIComponent(result.name)}`;
    } catch (error) { document.querySelector("#importStatus").textContent = error.message; }
  });
  // 名單頁的「儲存」：文字怎麼讀見 features/own_lists.js
  async function saveOwnList(form) {
    const name = form.dataset.own;
    const text = form.elements.codes.value;
    const names = new Map([...Object.entries(Tags.NAMES), ...Array.from(stocks.values(), (row) => [row.code, row.name])]);
    // Yahoo 自選股整頁有股價，只認「代號.TW」那一行
    const yahoo = /^\d{4,6}[A-Z]?\.TWO?$/m.test(text) ? Insight.parseWatchlistPaste(text).stocks.map((stock) => stock.code) : null;
    const parsed = yahoo ? { codes: yahoo, doubts: [], unknown: [] } : Own.parse(text, Own.lookup([...names]));
    try {
      if (text.trim() && !parsed.codes.length) throw new Error("沒有認出股票代號或公司名稱。");
      const kept = await source.saveOwn(name, parsed.codes);
      document.activeElement?.blur();
      data = source.current().data;
      ui.notice = Own.report(name, parsed, kept);
      route();
    } catch (error) { document.querySelector("#ownStatus").textContent = error.message; }
  }

  main.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-analyze],[data-remove],[data-insight-open]");
    if (!button) return;
    if (button.dataset.insightOpen) location.hash = `stock-${button.dataset.insightOpen}`;
    else if (button.dataset.remove) { await source.removeList(button.dataset.remove); data = source.current().data; location.hash = "groups"; }
    else source.analyze();
  });
  source.subscribe?.(() => {
    paintFresh();
    const now = source.current();
    if (!now.data || !data) return;
    data = now.data;
    stocks = new Map(now.rows.map((row) => [row.code, row]));
    const busy = () => main.contains(document.activeElement) && document.activeElement.matches("input, textarea, select") || Array.from(main.querySelectorAll("#importText, #ownForm textarea")).some((box) => box.value !== box.defaultValue); // 已貼上還沒送出的名單不能被重畫清掉
    const whole = () => /^(market|world|group|groups|tags|chain|chains)$/.test(screen);
    if (whole()) whenStill(() => { if (whole() && !busy()) route(true); });
    if (screen === "stock" && stockDate && data.date > stockDate) { reloadStock(openCode()); return; }
    // 個股頁只換價格、價位表和試算，不整頁重畫
    const price = document.querySelector("#livePrice");
    if (screen === "stock" && price) {
      const item = source.item(openCode());
      const head = W.priceHead(item);
      const ladder = main.querySelector("#price-ladder");
      if (ladder && item.framework) {
        const html = globalThis.TwStockMethodView.priceLadder(item);
        if (ladder.innerHTML !== html) ladder.innerHTML = html;
      }
      price.innerHTML = head.html;
      const form = document.querySelector("#planForm");
      if (form) { form.dataset.price = head.price; paintPlan(form); }
    }
  });
  paintFresh();
  let width = innerWidth;
  addEventListener("resize", () => { if (innerWidth !== width) { width = innerWidth; draw.run(); } });

  // 表格右邊還有欄位時加上淡出，滑到底就拿掉
  const edge = (box) => box.classList.toggle("more-right", box.scrollWidth - box.clientWidth - box.scrollLeft > 4);
  const edges = () => main.querySelectorAll(TABLES).forEach(edge);
  let edging = 0;
  new MutationObserver(() => { cancelAnimationFrame(edging); edging = requestAnimationFrame(edges); }).observe(main, { childList: true, subtree: true });
  addEventListener("resize", edges);
  main.addEventListener("scroll", (event) => { if (event.target.matches?.(TABLES)) edge(event.target); }, { capture: true, passive: true });
  main.addEventListener("toggle", edges, true);
  const moved = () => { movedAt = Date.now(); };
  view.addEventListener("scroll", moved, { capture: true, passive: true });
  addEventListener("scroll", moved, { passive: true });
  // 按到的元素如果中途被換掉，放開的事件只會送到那個元素，所以直接在它身上聽
  const lifted = (event) => { touching = event.touches.length > 0; moved(); };
  document.addEventListener("touchstart", (event) => {
    touching = true;
    for (const type of ["touchend", "touchcancel"]) event.target.addEventListener(type, lifted, { passive: true, once: true });
  }, { passive: true });

  // 版本寫在 app.html。資料夾換成新版、外掛還沒重新載入時，畫面是新檔案，Chrome 執行的仍是舊版，要講清楚
  const release = document.querySelector("#release");
  const running = globalThis.chrome?.runtime?.getManifest?.().version;
  if (running && `v${running}` !== release.querySelector("strong").textContent) {
    release.append(Object.assign(document.createElement("span"), { textContent: `Chrome 還在執行 v${running}。請到「擴充功能」頁（chrome://extensions）按這個外掛的重新載入。` }));
  }

  Promise.all([source.market(), source.stocks()]).then(([market, rows]) => {
    data = source.current?.().data || market;
    stocks = new Map(rows.map((row) => [row.code, row]));
    route();
  }).catch((error) => { console.error(error); main.innerHTML = "<p>資料讀取失敗，請重新整理。</p>"; });
}
