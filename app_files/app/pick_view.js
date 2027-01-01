"use strict";

/*
 * Stock picking page (v26.10)
 * 選股頁：AI、成長、防禦三種股票分開看，再用每年獲利、外資（長期）、投信（短期）篩選。
 * 只排列已公布的數字，不打分數、不給買賣建議。
 */
(() => {
  const G = globalThis.TwStockGroups;
  const T = globalThis.TwStockFlowTrend;
  const W = globalThis.TwStockFrameworkView;
  const I = globalThis.TwStockInsight;
  const { esc, move, change } = globalThis.TwStockInsightRenderer;
  const { fmt, signed } = I;
  const ok = Number.isFinite;
  const Tags = globalThis.TwStockTags;
  const ui = { kind: "all", flow: "any", who: "any", up: false, every: false, tag: "", view: "", sort: "", all: false };

  const KINDS = [["all", "全部"], ["ai", "AI 股"], ["growth", "成長股"], ["defensive", "防禦股"]];
  // who：誰；side：買或賣，賣超的清單由賣最多的排起
  const pair = (who, key, id) => ({
    [`${id}3`]: { who: key, side: "buy", name: "連買 3 天以上", full: `${who}連買 3 天以上`, test: (flow) => flow[key].streak >= 3 },
    [`${id}5`]: { who: key, side: "buy", name: "連買 5 天以上", full: `${who}連買 5 天以上`, test: (flow) => flow[key].streak >= 5 },
    [`${id}s3`]: { who: key, side: "sell", name: "連賣 3 天以上", full: `${who}連賣 3 天以上`, test: (flow) => flow[key].streak <= -3 },
    [`${id}s5`]: { who: key, side: "sell", name: "連賣 5 天以上", full: `${who}連賣 5 天以上`, test: (flow) => flow[key].streak <= -5 },
    [`${id}tb`]: { who: key, side: "buy", name: "剛由賣轉買", full: `${who}剛由賣轉買`, test: (flow) => flow[key].turn?.to === "buy" },
    [`${id}ts`]: { who: key, side: "sell", name: "剛由買轉賣", full: `${who}剛由買轉賣`, test: (flow) => flow[key].turn?.to === "sell" }
  });
  const FLOWS = {
    any: { who: "any", name: "不限", full: "不限", test: () => true },
    ...pair("外資", "foreign", "f"),
    long: { who: "foreign", side: "buy", name: "5、20、60 日都買超", full: "外資 5、20、60 日都買超", test: (flow) => flow.foreign.state.id === "long" },
    out: { who: "foreign", side: "sell", name: "5、20、60 日都賣超", full: "外資 5、20、60 日都賣超", test: (flow) => flow.foreign.state.id === "out" },
    ...pair("投信", "trust", "t"),
    both: { who: "both", side: "buy", name: "近 5 日都買超", full: "外資、投信近 5 日都買超", test: (flow) => flow.foreign.five?.sum > 0 && flow.trust.five?.sum > 0 },
    bothsell: { who: "both", side: "sell", name: "近 5 日都賣超", full: "外資、投信近 5 日都賣超", test: (flow) => flow.foreign.five?.sum < 0 && flow.trust.five?.sum < 0 },
    apart: { who: "both", name: "近 5 日一買一賣", full: "外資、投信近 5 日一買一賣", test: (flow) => flow.foreign.five?.sum * flow.trust.five?.sum < 0 }
  };
  const WHO = [["any", "不限"], ["foreign", "外資"], ["trust", "投信"], ["both", "兩者一起看"]];

  function choose(list, { kind, flow, every, tag = "" }) {
    const named = tag ? Tags.find(tag) : null;
    const codes = named && new Set(Tags.codesOf(named));
    return list.filter((item) => (!codes || codes.has(item.code)) && (kind === "all" || item.kind.groups[kind] === true) && FLOWS[flow].test(item.flow) && (!every || item.kind.every === true));
  }

  const last = (steps) => steps[steps.length - 1]?.pct ?? null;
  const VALUES = {
    name: (item) => -Number(item.code), value: (item) => item.value,
    eps: (item) => last(item.kind.growth.eps.steps), epsNow: (item) => item.yearly.trailing?.now?.eps ?? null,
    net: (item) => item.yearly.ytd?.now?.net ?? null, ytd: (item) => last(item.kind.growth.net.steps), core: (item) => last(item.kind.growth.core.steps), rises: (item) => { const judge = item.kind.growth[item.kind.basis]; return judge?.known ? judge.rises + judge.known / 100 : null; },
    fs: (item) => item.flow.foreign.streak, f5: (item) => item.flow.foreign.five?.sum ?? null, f20: (item) => item.flow.foreign.share20, f60: (item) => item.flow.foreign.share60,
    ts: (item) => item.flow.trust.streak, t5: (item) => item.flow.trust.share5, t20: (item) => item.flow.trust.share20
  };
  // up：由小到大（賣超最多的在前）；沒有資料的不管哪個方向都排最後
  const sorted = (list, key, up = false) => list.slice().sort((a, b) => {
    const [x, y] = [VALUES[key](a), VALUES[key](b)];
    if (!ok(x) || !ok(y)) return ok(y) - ok(x);
    return up ? x - y : y - x;
  });

  /* ---------- Tables 表格 ---------- */

  let none = '<span class="muted">缺</span>'; // 還在讀的時候改寫「讀取中」
  const link = (item) => `<th><a href="#stock-${esc(item.code)}">${esc(item.name)}</a><small>${esc(item.code)}　${esc(item.industry.replace(/(工業|業)$/, ""))}</small></th>`;
  const badges = (item) => W.kindBadges(item.kind) || '<span class="muted">—</span>';
  const yi = (value) => (ok(value) ? fmt(value / 1e5, Math.abs(value) < 1e7 ? 2 : 1) : none);
  const share = (window, value) => (window ? `${move(window.sum, `${signed(window.sum, 0, "")}`)}${ok(value) ? `<small>股本 ${signed(value, 2)}</small>` : ""}` : none);
  const run = (item, count) => (item.streak ? `${move(item.streak, T.runText(item.streak, count).replace(" 天", ""))}${item.turn ? `<small>${T.turnText(item.turn)}</small>` : ""}` : "0");

  function profitTable(list, sort) {
    const years = list[0]?.yearly.years.map((row) => row.year) || [];
    const ytd = list.find((item) => item.yearly.ytd)?.yearly.ytd;
    const quarter = ytd ? `${ytd.year} 前${"一二三"[ytd.quarter - 1]}季` : "";
    const head = [["name", "股票"], ["", "類別", true], ...years.map((year) => ["", `${year}`]), ...(ytd ? [["net", quarter], ["ytd", "比去年同期"]] : []), ["core", "本業比去年"], ["rises", "成長"]];
    return table(head, sort, list.map((item) => `<tr>${link(item)}<td class="text">${badges(item)}</td>${item.yearly.years.map((row) => `<td>${yi(row.net)}</td>`).join("")}${ytd ? `<td>${yi(item.yearly.ytd?.now?.net)}</td><td>${ok(VALUES.ytd(item)) ? change(VALUES.ytd(item), 1) : none}</td>` : ""}<td>${ok(VALUES.core(item)) ? change(VALUES.core(item), 1) : none}</td><td>${everyCell(item)}</td></tr>`));
  }

  // 每股盈餘：上市公司由證交所本益比表換算，不用等每一家的損益表
  const per = (row) => (row?.loss ? '<span class="muted">虧損</span>' : ok(row?.eps) ? fmt(row.eps, 2) : none);
  const everyCell = (item) => (item.kind.every ? "<b>每年</b>" : item.kind.basis ? (() => { const { rises, known } = item.kind.growth[item.kind.basis]; return `${rises}／${known} 段`; })() : none);
  function epsTable(list, sort) {
    const years = list[0]?.yearly.years.map((row) => row.year) || [];
    const head = [["name", "股票"], ["", "類別", true], ...years.map((year) => ["", `${year}`]), ["epsNow", "近四季"], ["eps", "比一年前"], ["rises", "成長"]];
    return table(head, sort, list.map((item) => `<tr>${link(item)}<td class="text">${badges(item)}</td>${item.yearly.years.map((row) => `<td>${per(row)}</td>`).join("")}<td>${per(item.yearly.trailing?.now)}</td><td>${ok(VALUES.eps(item)) ? change(VALUES.eps(item), 1) : none}</td><td>${everyCell(item)}</td></tr>`));
  }

  // 選了投信就把投信的欄位放前面，手機上不用先往右滑
  function flowTable(list, sort) {
    const parts = {
      foreign: [[["fs", "外資連續"], ["f5", "外資 5 日"], ["f20", "外資 20 日"], ["f60", "外資 60 日"]], (flow) => [flow.count ? run(flow.foreign, flow.count) : none, share(flow.foreign.five), share(flow.foreign.twenty, flow.foreign.share20), share(flow.foreign.sixty, flow.foreign.share60)]],
      trust: [[["ts", "投信連續"], ["t5", "投信 5 日"], ["t20", "投信 20 日"]], (flow) => [flow.count ? run(flow.trust, flow.count) : none, share(flow.trust.five, flow.trust.share5), share(flow.trust.twenty, flow.trust.share20)]]
    };
    const order = (ui.who === "trust" ? ["trust", "foreign"] : ["foreign", "trust"]).map((key) => parts[key]);
    return table([["name", "股票"], ["", "類別", true], ...order.flatMap(([head]) => head)], sort, list.map((item) => `<tr>${link(item)}<td class="text">${badges(item)}</td>${order.flatMap(([, cells]) => cells(item.flow)).map((cell) => `<td>${cell}</td>`).join("")}</tr>`));
  }

  const table = (head, sort, rows) => `<div class="scroll"><table><thead><tr>${head.map(([key, label, text]) => `<th${key && key === sort ? ` aria-sort="${ui.up ? "ascending" : "descending"}"` : ""}${text ? ' class="text"' : ""}>${key ? `<button type="button" data-pick-sort="${key}">${label}${key === sort ? (ui.up ? " ↑" : " ↓") : ""}</button>` : label}</th>`).join("")}</tr></thead><tbody>${rows.join("")}</tbody></table></div>`;

  /* ---------- Page 頁面 ---------- */

  const middle = (values) => I.median(values.filter(ok));
  function summaryOf(list, kind) {
    const members = list.filter((item) => item.kind.groups[kind] === true);
    const buying = members.filter((item) => item.flow.foreign.twenty);
    return {
      count: members.length, every: members.filter((item) => item.kind.every).length, ytd: middle(members.map((item) => VALUES.ytd(item) ?? VALUES.eps(item))),
      foreign: buying.length ? buying.filter((item) => item.flow.foreign.twenty.sum > 0).length : null, sells: buying.filter((item) => item.flow.foreign.twenty.sum < 0).length, known: buying.length
    };
  }

  const tab = (name, value, label, current) => `<button type="button" data-pick-${name}="${value}" aria-pressed="${current === value}">${label}</button>`;

  function cards(picks) {
    return `<section class="two">${KINDS.slice(1).map(([kind, name]) => {
      const rule = G.RULES[kind];
      if (kind === "ai" && !picks.aiReady) return `<div><h2>AI 股</h2><p>名單還沒讀到。${picks.phone ? '名單來自產業價值鏈平台，平台不允許公開轉載。在電腦外掛的「手機」頁按「存成檔案」，再到<a href="#device">設定</a>選檔案就會出現。' : "平台有回應後會自動出現。"}</p></div>`;
      const s = summaryOf(picks.list, kind);
      if (picks.reading && !s.count) return `<div><h2>${name}：讀取中</h2><p>每年獲利的資料讀完才分得出來，第一次約需一分鐘；證交所忙碌時會自動再試。</p></div>`;
      return `<div><h2>${name}：${s.count} 檔</h2><p>${kind === "growth" ? "" : `其中 ${s.every} 檔獲利每年都成長。`}${ok(s.ytd) ? `獲利比一年前的中位數 ${change(s.ytd, 1)}。` : ""}${s.known ? `外資近 20 日買超 ${s.foreign} 檔、賣超 ${s.sells} 檔（共 ${s.known} 檔有資料）。` : ""}</p><p class="note">${esc(rule.rule)}　來源：${rule.sources.map((source) => `<a href="${esc(source.url)}" target="_blank" rel="noopener">${esc(source.name)}</a>`).join("、")}</p></div>`;
    }).join("")}</section>`;
  }

  // 還在補的資料寫清楚補到哪裡，讓人知道為什麼名單會變長
  function gaps(picks) {
    const total = picks.list.length;
    const full = picks.list.filter((item) => item.kind.basis).length;
    const days = [picks.days.listed ? `上市 ${picks.days.listed} 天` : "", picks.days.otc ? `上櫃 ${picks.days.otc} 天` : ""].filter(Boolean).join("、");
    return [
      picks.reading || full < total * 0.8 ? `${total} 檔裡有 ${full} 檔能判斷是不是每年成長，其餘還缺較早的資料${picks.reading ? "，正在讀證交所的表，第一次約需一分鐘" : picks.phone ? "；上櫃公司要逐檔補，正在看的會先補" : "，正在背景向公開資訊觀測站補"}。` : "",
      Math.max(picks.days.listed, picks.days.otc) < 60 || picks.days.otc < 60 ? `外資與投信的歷史目前有${days || " 0 天"}，天數不夠的期間寫「缺」${picks.left ? `，背景還在補 ${picks.left} 張表` : ""}。` : ""
    ].filter(Boolean).map((text) => `<p class="note" role="status">${esc(text)}</p>`).join("");
  }

  // 預設看投信 5 日、外資 20 日；那段天數還沒讀齊時改用連續天數排，不要變成照代號
  function flowSort(list) {
    const [sum, days] = ui.who === "trust" ? ["t5", "ts"] : ui.who === "both" ? ["f5", "fs"] : ["f20", "fs"];
    return list.some((item) => ok(VALUES[sum](item))) ? sum : days;
  }

  function page(picks) {
    none = `<span class="muted">${picks.reading ? "讀取中" : "缺"}</span>`;
    const found = choose(picks.list, ui);
    // 損益表齊了看金額；手機通常只有每股盈餘，就先看每股盈餘
    const amounts = picks.list.filter((item) => item.kind.growth.net.every !== null).length > picks.list.length / 2;
    const view = ui.view || (amounts ? "profit" : "eps");
    const sort = ui.sort || (view === "flow" ? flowSort(found) : ui.kind === "all" && !ui.every && !ui.tag ? "value" : view === "eps" ? "eps" : "ytd");
    const list = sorted(found, sort, ui.up);
    const shown = ui.all ? list : list.slice(0, 60);
    return `<section class="lead"><h1>選股</h1><p>AI、成長、防禦分開看；一檔可以同時屬於兩種。外資看長期累積，投信看短期。</p>${gaps(picks)}</section>
      ${cards(picks)}
      <section style="display:grid;gap:12px">
        <div><h3>哪一種股票</h3><div class="seg" role="group" aria-label="哪一種股票">${KINDS.map(([id, name]) => tab("kind", id, name, ui.kind)).join("")}</div></div>
        <div><h3>法人買賣超</h3><div class="seg" role="group" aria-label="看誰的買賣超">${WHO.map(([id, name]) => tab("who", id, name, ui.who)).join("")}</div>
          ${["buy", "sell", undefined].map((side) => [side, Object.entries(FLOWS).filter(([, item]) => ui.who !== "any" && item.who === ui.who && item.side === side)]).filter(([, items]) => items.length).map(([side, items]) => `<div class="seg" style="margin-top:8px" role="group" aria-label="${side === "buy" ? "買超條件" : side === "sell" ? "賣超條件" : "其他條件"}">${items.map(([id, item]) => tab("flow", id, item.name, ui.flow)).join("")}</div>`).join("")}
          <details><summary>法人買超或賣超之後，股價有差嗎？過去五年的檢驗結果</summary>
            <ul>${T.TESTED.rows.map(([name, result, text]) => `<li><b>${esc(name)}：${esc(result)}</b>。${esc(text)}</li>`).join("")}</ul>
            <p class="note">${esc(T.TESTED.note)}</p></details></div>
        <div><label><b>概念股標籤</b> <select data-pick-tag style="height:44px;max-width:100%;border:1px solid var(--line);border-radius:8px;background:var(--bg);padding:0 10px">${globalThis.TwStockTagView.options(ui.tag)}</select></label>${ui.tag ? ` <a href="${globalThis.TwStockTagView.href(ui.tag)}">比較「${esc(ui.tag)}」的各環節</a>` : ""}</div>
        <div><h3>獲利</h3><div class="seg"><button type="button" data-pick-every aria-pressed="${ui.every}">只看每年都成長</button></div></div>
      </section>
      <section><div class="bar"><h2>${ui.flow === "any" ? "" : `${FLOWS[ui.flow].full}：`}${found.length} 檔${found.length > shown.length ? `，先列 ${shown.length} 檔` : ""}</h2><div class="seg" role="group" aria-label="看什麼">${tab("view", "eps", "每股盈餘", view)}${tab("view", "profit", "淨利", view)}${tab("view", "flow", "買賣超", view)}</div></div>
        ${found.length ? ({ eps: epsTable, profit: profitTable, flow: flowTable })[view](shown, sort) : `<p>${ui.flow !== "any" && !picks.list.some((item) => item.flow.count) ? "外資、投信的買賣超還沒讀到，讀到會自動列出來。" : "目前沒有同時符合的股票，放寬一個條件再看。"}</p>`}
        ${found.length > shown.length ? '<p><button type="button" class="plain" data-pick-all>顯示全部</button></p>' : ""}
        <p class="note" style="margin-top:10px">${view === "flow" ? `單位是張，正數是買超、負數是賣超；再按一次欄名會反過來排，賣最多的在前。「先前連買幾天」表示最近 3 天內剛轉向。「股本」是占已發行股數的比例。來源：證交所三大法人買賣超日報、櫃買中心三大法人買賣明細。` : view === "eps" ? "單位是元。來源：上市公司是證交所個股本益比表，用收盤價除以本益比換算；和損益表核對，九成一差距在 5% 以內，股數變動大的公司差比較多。已有損益表的用公開資訊觀測站的數字。近四季不等於今年全年。" : "單位是億元，歸屬母公司淨利。來源：公開資訊觀測站綜合損益表彙總；彙總表還沒有的用 FinMind 四季相加，打開個股可以看到每一年用哪個來源。今年只有前幾季，只和去年同期比。"}這裡只列已公布的數字，不是買賣建議。</p></section>`;
  }

  let redraw = () => {};
  function show(host, picks, again) { redraw = again; host.innerHTML = page(picks); }

  globalThis.document?.addEventListener("click", (event) => {
    const button = event.target.closest?.("[data-pick-kind],[data-pick-who],[data-pick-flow],[data-pick-view],[data-pick-sort],[data-pick-every],[data-pick-all]");
    if (!button) return;
    const { pickKind, pickWho, pickFlow, pickView, pickSort } = button.dataset;
    const arrange = () => { ui.sort = ""; ui.up = (ui.view === "flow" || !ui.view) && FLOWS[ui.flow].side === "sell"; };
    if (pickKind) { ui.kind = pickKind; arrange(); }
    // 換人看就先列全部，再選條件；再按一次同一個條件是取消
    if (pickWho) { ui.who = pickWho; ui.flow = "any"; ui.view = pickWho === "any" ? "" : "flow"; arrange(); }
    if (pickFlow) { ui.flow = ui.flow === pickFlow ? "any" : pickFlow; ui.view = "flow"; arrange(); }
    if (pickView) { ui.view = pickView; arrange(); }
    if (pickSort) { ui.up = button.closest("th").getAttribute("aria-sort") === "descending"; ui.sort = pickSort; }
    if ("pickEvery" in button.dataset) { ui.every = !ui.every; if (ui.every && ui.view === "flow") ui.view = ""; arrange(); }
    ui.all = "pickAll" in button.dataset;
    redraw();
  });

  globalThis.document?.addEventListener("change", (event) => {
    if (!event.target.matches?.("[data-pick-tag]")) return;
    ui.tag = event.target.value;
    ui.sort = "";
    ui.up = ui.view === "flow" && FLOWS[ui.flow].side === "sell";
    ui.all = false;
    event.target.blur();
    redraw();
  });

  globalThis.TwStockPickView = { FLOWS, choose, sorted, summaryOf, page, show, ui };
})();
