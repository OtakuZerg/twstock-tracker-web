"use strict";

/*
 * Long-term method view (v26.9, v26.24, v26.26)
 * 個股頁的「長線怎麼做」與心法頁。規則在 features/long_method.js，出處在 features/method_principles.js。
 */
{
  const I = globalThis.TwStockInsight;
  const { esc, table } = globalThis.TwStockInsightRenderer;
  const M = globalThis.TwStockLongMethod;
  const P = globalThis.TwStockMethodPrinciples;
  const { priceText, signed, fmt } = I;
  const more = (id, label, body, open) => `<details class="more" data-insight-section="${id}"${open?.has(id) ? " open" : ""}><summary>${esc(label)}</summary>${body}</details>`;
  const plus = (value) => `${value > 0 ? "+" : ""}${value.toFixed(1)}`;
  const state = (on) => (on === null ? "資料不足" : on ? "● 出現" : "○ 沒有");

  /* ---------- Stock card 個股 ---------- */

  const span = (list) => { const [low, high] = list.map(Math.abs).sort((a, b) => a - b); return `${low.toFixed(1)} 到 ${high.toFixed(1)} 點`; };

  // 信賴區間跨過 0 就說差不多，不說比較好或比較差
  function record(zone) {
    const sure = zone.range[0] * zone.range[1] > 0;
    const edge = sure ? `平均比同期其他股票${zone.edge > 0 ? "多" : "少"} ${Math.abs(zone.edge).toFixed(1)} 個百分點（95% 信賴區間 ${span(zone.range)}）` : "平均和同期其他股票差不多";
    return `過去在這種位置買進、抱一年，${edge}，賺錢的占 ${zone.win}%（所有股票 ${M.BASE.win}%），中途曾比買進價低三成以上的占 ${zone.drop}%（所有股票 ${M.BASE.drop}%）。`;
  }

  const source = (by) => `<a href="${esc(by.url)}" target="_blank" rel="noopener noreferrer">${esc(by.show)} EP${by.ep}</a> ${esc(by.speaker)}，${esc(by.date)}，${esc(by.at)}`;
  const episodes = (list) => [...new Set(list.map((by) => by.show))].map((show) => `${show} ${new Set(list.filter((by) => by.show === show).map((by) => by.ep)).size} 集`).join("、");
  const rule = (item) => `<li><b>${esc(item.text)}</b><p><span class="state" data-verdict="${esc(item.tested[0])}">${esc(P.VERDICT[item.tested[0]])}</span>${esc(item.tested[1])}</p><details><summary>出處：${esc(episodes(item.by))}</summary><ul>${item.by.map((by) => `<li>${source(by)}</li>`).join("")}</ul></details></li>`;

  const RULES = {
    unknown: ["reason", "growth", "proof"], etf: ["index", "dip-index", "stay", "total-return", "overlap", "cash-need"], high: ["flowers", "test-first", "accumulate", "winner"], trend: ["fair-price", "batches", "accumulate", "stay"], quarter: ["quarter-dip", "fair-price", "plan-batches"], sink: ["quarter-dip", "no-knife", "growth"],
    year: ["growth", "fair-price", "no-knife"], hot: ["hot", "consensus", "calm-day", "size"], weak: ["no-knife", "growth", "which-fall", "wrong"], "": ["reason", "batches"]
  };

  function analyse(item) {
    return M.read({ model: item.model, framework: item.framework, rows: item.rows || [], price: I.currentQuote(item)?.price ?? null });
  }

  const summary = (item) => esc(analyse(item).headline);

  function priceLadder(item, r = analyse(item)) {
    const etf = r.company.id === "etf";
    const unknown = r.company.id === "unknown";
    const quote = I.currentQuote(item);
    const basis = quote ? `報價 ${quote.sourceDate} ${quote.sourceTime || ""}` : "基準為日線收盤價";
    return r.prices.length ? `<h3>${etf ? "參考價位" : unknown ? "買賣價位參考（僅技術位置）" : "買賣價位"}</h3><p class="note">${esc(basis)} · 日線截至 ${esc(item.model.technical.date || "日期待查")}</p><table class="ladder"><thead><tr><th>價位</th><th>價格</th><th>距基準</th></tr></thead><tbody>${r.prices.map((row) => `<tr${row.id === "now" ? ' class="now"' : ""}><th>${esc(row.id === "now" && !quote ? "收盤價" : row.name)}${row.meaning ? `<small>${esc(row.meaning)}</small>` : ""}</th><td>${esc(priceText(row.price))}</td><td>${row.id === "now" ? "基準" : esc(signed(row.distance))}</td></tr>`).join("")}</tbody></table>
        <p class="note">${etf || unknown ? "" : "分批情境採每月一次，共三次。"}均線用沒有還原股息的收盤價。</p>` : "";
  }

  function card(item) {
    const r = analyse(item);
    const etf = r.company.id === "etf";
    const unknown = r.company.id === "unknown";
    const used = [...new Set([...RULES[etf ? "etf" : unknown ? "unknown" : r.place.id], "no-ma-exit", "three-reasons"])].map(P.of);
    const found = r.reviews.filter((row) => row.on).length;
    const missing = r.reviews.filter((row) => row.on === null).length;
    const tally = [found ? `出現 ${found} 項` : missing === r.reviews.length ? "" : "目前沒有", missing ? `${missing} 項資料不足` : ""].filter(Boolean).join("，");
    const pending = r.reviews.filter((row) => row.on === null).map((row) => row.name);
    return `<section id="long"><div class="method-overview"><h2>長線怎麼做：${esc(r.company.name)}</h2>
        <p><b>${esc(r.headline)}</b></p>
        <p class="note">${esc(r.company.text)}</p>
        ${pending.length ? `<p class="coverage">尚無法檢查（${pending.length} 項）｜${esc(pending.join("、"))}</p>` : ""}
        </div>
        ${r.zone && !etf && !unknown ? `<p class="note">歷史比較（上市樣本）｜${esc(record(r.zone))}</p>` : ""}
        <div id="price-ladder">${priceLadder(item, r)}</div>
        ${etf ? "" : `<h3>什麼時候該檢討：${tally}</h3>
        <table class="ladder"><thead><tr><th>訊號</th><th>狀態</th></tr></thead><tbody>${r.reviews.map((row) => `<tr><th>${esc(row.name)}${row.on === null ? "" : `<small>${esc(row.text)}</small>`}</th><td>${row.on ? `<b>${state(row.on)}</b>` : state(row.on)}</td></tr>`).join("")}</tbody></table>
        <p class="note">出現時先回頭看買進理由，不等於要賣。可回顧基本面是否改變、原定期限是否已到，以及其他選擇的風險。</p>`}
        ${r.place.id && !etf && !unknown ? more("longshort", "如果是短線、融資或槓桿", `<p>這種部位要先設停損，不能用上面的長線規則。常見的線是月線 ${esc(priceText(r.place.month))}；謝孟恭會設在月線下方一點，朱家泓短線用 5 日線或 10 日線。價格可以填進下面的「我的交易計畫」。</p>`, item.open) : ""}
        ${more("longrules", `相關的 ${used.length} 條心法與出處`, `<ul class="rules">${used.map(rule).join("")}</ul>`, item.open)}
        <p class="note"><a href="#method"><b>看全部 ${P.PRINCIPLES.length} 條心法與回測</b></a>　這是整理規則和風險提醒，不是買賣建議。</p></section>`;
  }

  /* ---------- Method page 心法頁 ---------- */

  const HOLD = [["0050，跌破月線", 17.0, 4.2], ["0050，跌破季線", 16.7, 9.5], ["0050，跌破年線", 15.0, 11.2], ["台積電，跌破月線", 15.9, -5.8], ["台積電，跌破季線", 15.9, 1.8], ["台積電，跌破年線", 19.1, 8.9]];
  const WAYS = [["一次買", 12.2, -36], ["分三個月，每月一次", 10.8, -34], ["等回到季線再買", 10.2, -34, "最多等半年"], ["漲了才加碼", 8.6, -22, "漲 10%、20% 各加一次"], ["越跌越買", 7.1, -27, "跌 10%、20% 各加一次"]];
  const CUTS = [["一直抱著", 16.7, -34, ""], ["跌破月線三天，減半", 14.7, -26, "一年調整 15 次"], ["跌破季線三天，減半", 15.1, -24, "一年調整 7 次"], ["從高點跌 15%，減半", 11.1, -32, "創新高才補滿"]];

  const FALLS = [["所有日子", 9.2, 68, ""], ["離一年高點跌 15% 以上", 14.5, 79, "13 段"], ["離一年高點跌 20% 以上", 19.2, 83, "10 段"], ["離一年高點跌 30% 以上", 25.7, 85, "5 段"], ["跌破還在往上的年線", 6.9, 63, "16 段"], ["在往下的年線之下", 18.4, 85, "12 段"]];

  /* 同一個人，不同時期的說法 */
  const year = (by) => by.date.slice(0, 7).replace("-", "/");
  const link = (by) => `<a href="${esc(by.url)}" target="_blank" rel="noopener noreferrer">EP${by.ep}</a>`;
  function changes() {
    const items = P.CHANGES.map((item) => `<details class="more"><summary>${esc(item.topic)}：${esc(item.title)}</summary><ul class="shifts">${item.steps.map(([text, by]) => `<li><time>${year(by)}</time><span>${esc(text)}<small>${link(by)} ${esc(by.at)}</small></span></li>`).join("")}</ul><p><b>長線怎麼用：</b>${esc(item.use)}</p></details>`);
    return `<section id="changes"><h2>股癌：六年來，哪些說法變了</h2>
        <p class="note">謝孟恭 2020 到 2026 年的說法，用我們的話重述，照時間排。「長線怎麼用」是我們的整理，不是他說的。</p>${items.join("")}
        <h3>一直沒變的</h3><ul>${P.SAME.map(([text, list]) => `<li><b>${esc(text)}</b><br><small>${list.map((by) => `${by.date.slice(0, 4)} ${link(by)}`).join("、")}</small></li>`).join("")}</ul></section>`;
  }

  function results({ show, group, verdict } = {}) {
    const matches = P.PRINCIPLES.filter((item) =>
      (!group || item.group === group) && (!verdict || item.tested[0] === verdict) &&
      (!show || item.by.some((by) => by.show === show)));
    const sections = P.GROUPS.map(([id, name]) => {
      const items = matches.filter((item) => item.group === id);
      return items.length ? `<section><h2>${esc(name)} <small>${items.length} 條</small></h2><ul class="rules">${items.map(rule).join("")}</ul></section>` : "";
    });
    return `<p class="note" role="status">${matches.length ? `符合 ${matches.length} 條，共 ${P.PRINCIPLES.length} 條` : "沒有符合的心法，請放寬條件或清除篩選。"}</p>${sections.join("")}`;
  }

  function bind(main) {
    const form = main.querySelector("#method-filter");
    const output = main.querySelector("#method-results");
    form.addEventListener("change", () => {
      output.innerHTML = results(Object.fromEntries(new FormData(form)));
    });
    form.addEventListener("reset", () => { output.innerHTML = results(); });
  }

  function filters(all) {
    const shows = [...new Set(all.map((by) => by.show))];
    const select = (key, label, entries) => `<label>${label}<select name="${key}"><option value="">全部${label}</option>${entries.map(([value, text]) => `<option value="${esc(value)}">${esc(text)}</option>`).join("")}</select></label>`;
    return `<form id="method-filter" aria-label="篩選心法">
      ${select("show", "節目", shows.map((name) => [name, name]))}
      ${select("group", "主題", P.GROUPS)}
      ${select("verdict", "檢驗結果", Object.entries(P.VERDICT))}
      <button type="reset">清除篩選</button></form>
      <div id="method-results">${results()}</div>`;
  }

  function page() {
    const all = [...P.PRINCIPLES.flatMap((item) => item.by), ...P.CHANGES.flatMap((item) => item.steps.map(([, by]) => by)), ...P.SAME.flatMap(([, list]) => list)];
    const count = (show) => new Set(all.filter((by) => by.show === show).map((by) => by.ep)).size;
    const zones = Object.entries(M.ZONES).map(([, zone]) => [esc(zone.name), `${plus(zone.edge)} 點<small>${zone.range.map((value) => fmt(value, Math.abs(value) < 0.1 ? 2 : 1)).join(" 到 ")}</small>`, `${zone.win}%`, `${zone.drop}%`]);
    return `<section class="lead method-hero"><h1>長線心法與買賣價位</h1>
        <p>先看公司能否長期持有，再用技術線型看價格位置。個股頁會列出相關心法與風險。</p>
        <p class="method-count"><span>${P.PRINCIPLES.length} 條心法</span><span>引用股癌 ${count("股癌")} 集</span><span>兆華與股惑仔 ${count("兆華與股惑仔")} 集</span></p>
        <div class="seg"><a data-jump href="#changes">哪些說法變了</a><a data-jump href="#library">查心法</a><a data-jump href="#evidence">歷史回測</a><a data-jump href="#limits">資料與限制</a></div></section>
      ${changes()}
      <section id="library"><h2>查心法</h2>
        <p class="note">股癌採第三方機器逐字稿，兆華與股惑仔採官方節目說明，觀點屬於當集來賓。展開出處可核對原文。跨節目的心法會保留雙方來源。</p>
        ${filters(all)}</section>
      <section id="evidence"><a data-jump href="#library">回到心法篩選</a><h2>用台股歷史檢驗後，最重要的六件事</h2><ol class="steps">
        <li><b>強勢股不必等拉回。</b>收盤創一年新高、還沒過熱的股票，之後一年平均比同期股票多 4.8 點，中途跌三成以上的也最少。</li>
        <li><b>跌很多不等於便宜。</b>離一年高點跌三成以上的股票，之後一年平均少 4.6 點。比月線低 15% 時買進，2014 年以後沒有優勢；回到年線附近買，也沒有比平常好。跌破年線的股票，之後一年平均也落後。</li>
        <li><b>拉回季線，先看季線的方向。</b>季線還在往上時買，一年後和同期股票差不多，可以當分批的位置；季線往下時買，平均少 3.4 點。這幾項只看股價；加上「公司基本面好」以後會不會不同，還沒檢驗。</li>
        <li><b>長期部位不要用均線停損。</b>0050 和台積電照月線、季線或年線進出，年化報酬都比抱著低。</li>
        <li><b>分批是為了少賠，不是為了多賺。</b>分三個月買，平均報酬略低，最差的情況也略輕。漲了才加碼也是這樣：賺得少，賠得也少。</li>
        <li><b>大盤跌破月線就減碼，換到的是少跌。</b>0050 減一半的做法，最大跌幅從 34% 變成 26%，年化少 2 個百分點。個股則不要在大跌當下急著砍最弱的，之後 60 天它們反而常常反彈。</li></ol></section>
      <section><h2>買在哪個位置，一年後差多少</h2>
        <div class="scroll">${table(["買進時的位置", "比同期多", "賺錢", "中途跌三成"], [...zones, ["所有股票", `平均 ${plus(M.BASE.mean)}%`, `${M.BASE.win}%`, `${M.BASE.drop}%`]])}</div>
        <p class="note">漲得太急：比月線高 15% 或比年線高 50% 以上。弱勢：在年線之下，或離一年最高收盤跌三成以上。「中途跌三成」是一年內曾比買進價低三成以上。小字是 95% 信賴區間，跨過 0 代表分不出好壞。</p></section>
      <section><h2>大盤跌深時買，一年後差多少</h2>
        ${table(["加權指數的位置", "一年後平均", "收高的比例"], FALLS.map(([name, mean, win, spells]) => [`${esc(name)}${spells ? `<small>${spells}</small>` : ""}`, `${plus(mean)}%`, `${win}%`]))}
        <p class="note">這是大盤，不是個股：大盤跌深後買追蹤大盤的 ETF，過去一年後多半比平常好；個股跌深反而落後。1998 年以來只有這幾段，跌 20% 以上時買進，最差的一次一年後還賠 49%。沒有算股息。</p></section>
      <section><h2>抱著，還是跌破均線就賣</h2>
        ${table(["均線", "抱著，年化", "照均線，年化"], HOLD.map(([name, hold, sell]) => [esc(name), `${plus(hold)}%`, `${plus(sell)}%`]))}
        <p class="note">含息，並扣手續費和交易稅。0050 從 2009 年、台積電從 2000 年算起；均線要先累積天數，所以各列起算日不同。「照均線」是收盤跌破就賣、站回就買。這兩檔是事後看表現好的標的，不能套到走下坡的公司，所以抱著的前提是定期檢查基本面。</p></section>
      <section><h2>大盤轉弱時，減一半部位</h2>
        ${table(["0050 的做法", "年化", "最大跌幅"], CUTS.map(([name, mean, fall, how]) => [`${esc(name)}${how ? `<small>${esc(how)}</small>` : ""}`, `${plus(mean)}%`, `${fall}%`]))}
        <p class="note">2009 年 4 月到 2026 年 12 月，含息，扣手續費和交易稅。「跌破三天」是連續三天收在均線下，站回就補滿。節目講的是減碼，這裡統一用減一半試算。</p></section>
      <section><h2>怎麼買，一年後差多少</h2>
        ${table(["買法", "平均", "最差的一成"], WAYS.map(([name, mean, low, how]) => [`${esc(name)}${how ? `<small>${esc(how)}</small>` : ""}`, `${plus(mean)}%`, `${plus(low)}%`]))}
        <p class="note">「最差的一成」是一百次裡最差的十次，至少賠這麼多。「越跌越買」和「漲了才加碼」都先買三分之一，之後跌或漲到 10%、20% 再各加三分之一。開始買的時候，股價在往上的年線之上。還沒買進的錢算現金，不計利息。</p></section>
      <section id="limits"><h2>資料與限制</h2><ul>
        <li>回測用 1,095 檔目前上市的普通股，2000 年 1 月到 2026 年 12 月 24 日的 Yahoo 還原日線，只算近 60 日平均成交 5,000 萬元以上的日子，隔天收盤買進。已經下市的股票和上櫃股票不在裡面，結果會偏樂觀。</li>
        <li>同時檢驗很多條件時，有些差別只是巧合。校正以後仍站得住的是「創一年新高」比較好、「離高點跌三成以上」比較差；「弱勢」比較差，但剛好在邊緣；「季線附近，季線往下」也比較差，不過這個分法是看過第一次結果後才拆開的；「季線往上」「年線附近」和「漲得太急」都分不出好壞。過去的統計不代表以後。</li>
        <li>股癌從 EP1 到 EP${P.COVERAGE.total}（${esc(P.COVERAGE.last)}）${P.COVERAGE.read === P.COVERAGE.total ? "每一集都看過重點" : `看過 ${P.COVERAGE.read} 集的重點`}，引用其中 ${count("股癌")} 集，引用的每一條再回原集核對。之後的節目還沒有納入。</li>
        <li>心法是重述，不是原話；引用的說法都回原集核對過。股癌的段落來自第三方整理的機器逐字稿，聽寫可能有錯，有標時間的寫時間，沒有的寫段落名稱；兆華與股惑仔來自官方節目說明，說明只有一兩句話，細節要點連結去聽；2021 年 6 月到 2022 年初的說明多半只有題目，沒有寫出做法，所以收得少。原節目都說明內容不是投資建議，這裡也不是。</li></ul></section>`;
  }

  globalThis.TwStockMethodView = { card, page, summary, bind, results, priceLadder };
}
