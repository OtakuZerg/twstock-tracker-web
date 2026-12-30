"use strict";

/*
 * Stock insight renderer (v22)
 * 個股透視畫面：輸入模型、輸出 HTML 字串。先結論，細節收合；不在這裡抓資料。
 */
(function attachStockInsightRenderer(globalScope) {
  const insight = () => globalScope.TwStockInsight;
  const YI = 1e8;
  const STATUS = { pass: "符合", watch: "觀察", fail: "不符", missing: "缺資料" };

  function esc(value) {
    return String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[char]));
  }

  const fmt = (value, digits = 1) => insight().fmt(value, digits);
  const signed = (value, digits = 1, suffix = "%") => insight().signed(value, digits, suffix);
  const price = (value) => insight().priceText(value);
  const yi = (value, digits = 1) => (Number.isFinite(value) ? fmt(value / YI, digits) : "待核");

  // 市場方向才用紅漲綠跌；符合／不符另用狀態樣式
  function move(value, text) {
    const tone = !Number.isFinite(value) || value === 0 ? "" : value > 0 ? "up" : "down";
    return `<span class="${tone}">${esc(text)}</span>`;
  }

  const change = (value, digits = 1, suffix = "%") => move(value, signed(value, digits, suffix));

  // 價格漲跌一律同時寫多少點或多少元，再寫百分比；其中一個沒有資料時只寫有的那個，不推算
  const amount = (value, unit) => signed(value, 2, ` ${unit}`);
  const changes = (value, percent, unit = "元", digits = 2) => (!Number.isFinite(value) ? change(percent, digits)
    : move(value, `${amount(value, unit)}${Number.isFinite(percent) ? `（${signed(percent, digits)}）` : ""}`));
  // 表格用：百分比在上、點數或元在下，不多占欄寬
  const changeCell = (value, percent, unit = "元", digits = 1) => (Number.isFinite(value) && Number.isFinite(percent)
    ? `<span class="${percent > 0 ? "up" : percent < 0 ? "down" : ""}">${esc(signed(percent, digits))} <small>${esc(amount(value, unit))}</small></span>` : changes(value, percent, unit, digits));
  // 收盤資料沒有漲跌的那一天是官方不比價，不寫成平盤
  const dayCell = (row) => (row.change === null && !row.live ? "<span class=\"muted\">不比價</span>" : changeCell(row.change, row.pct));

  function table(headers, rows, options = {}) {
    if (!rows.length) return `<p class="si-empty">${esc(options.empty || "沒有資料")}</p>`;
    return `<div class="si-table-wrap"><table class="si-table${options.wide ? " si-table-wide" : ""}">
      <thead><tr>${headers.map((item) => `<th>${esc(item)}</th>`).join("")}</tr></thead>
      <tbody>${rows.map((row) => `<tr>${row.map((cell, index) => (index ? `<td>${cell}</td>` : `<th scope="row">${cell}</th>`)).join("")}</tr>`).join("")}</tbody>
    </table></div>`;
  }

  function section(id, title, keyLine, body, open) {
    return `<details class="si-section" data-insight-section="${id}"${open ? " open" : ""}>
      <summary><span class="si-section-title">${esc(title)}</span><span class="si-section-key">${keyLine}</span></summary>
      <div class="si-section-body">${body}</div>
    </details>`;
  }

  /* ---------- Charts 圖 ---------- */

  function priceChart(rows, technical) {
    const view = rows.slice(-250);
    if (view.length < 30) return "";
    const width = 760;
    const height = 220;
    const all = rows.map((row) => row.close);
    const offset = rows.length - view.length;
    const ma = (length) => view.map((_, index) => {
      const end = offset + index + 1;
      if (end < length) return null;
      let total = 0;
      for (let at = end - length; at < end; at += 1) total += all[at];
      return total / length;
    });
    const lines = [["ma20", ma(20)], ["ma60", ma(60)], ["ma240", ma(240)]];
    const values = [...view.map((row) => row.close), ...lines.flatMap(([, points]) => points)].filter(Number.isFinite);
    const min = Math.min(...values);
    const max = Math.max(...values);
    const x = (index) => (index / (view.length - 1)) * (width - 60);
    const y = (value) => 10 + (1 - (value - min) / (max - min || 1)) * (height - 34);
    const path = (points) => {
      let started = false;
      return points.map((value, index) => {
        if (!Number.isFinite(value)) return "";
        const command = started ? "L" : "M";
        started = true;
        return `${command}${x(index).toFixed(1)},${y(value).toFixed(1)}`;
      }).join("");
    };
    const last = view[view.length - 1].close;
    return `<figure class="si-figure">
      <svg viewBox="0 0 ${width} ${height}" role="img" aria-label="近一年收盤價與月線、季線、年線">
        ${lines.map(([name, points]) => `<path class="si-line si-${name}" d="${path(points)}"/>`).join("")}
        <path class="si-line si-close" d="${path(view.map((row) => row.close))}"/>
        <text class="si-axis" x="${width - 54}" y="${(y(last) + 4).toFixed(1)}">${esc(price(last))}</text>
        <text class="si-axis" x="0" y="${height - 6}">${esc(view[0].date)}</text>
        <text class="si-axis" x="${width - 60}" y="${height - 6}" text-anchor="end">${esc(view[view.length - 1].date)}</text>
      </svg>
      <figcaption><i class="si-key si-close"></i>收盤 <i class="si-key si-ma20"></i>月線 <i class="si-key si-ma60"></i>季線 ${technical.ma240 ? "<i class=\"si-key si-ma240\"></i>年線" : ""}</figcaption>
    </figure>`;
  }

  function revenueChart(monthly) {
    const view = monthly.slice(-13);
    if (view.length < 3) return "";
    const max = Math.max(...view.map((row) => row.revenue));
    return `<div class="si-bars" role="img" aria-label="近 13 個月營收">${view.map((row) => `
      <div class="si-bar" title="${esc(`${row.yearMonth}　${yi(row.revenue, 2)} 億元　年增 ${signed(row.yoy)}`)}">
        <i style="height:${Math.max(3, row.revenue / max * 100).toFixed(1)}%"></i><span>${esc(`${row.month}月`)}</span>
      </div>`).join("")}</div>`;
  }

  /* ---------- Verdict card 結論卡 ---------- */

  function badge(decision) {
    return `<span class="si-badge si-badge-${esc(decision.verdict)}">${esc(decision.label)}</span>`;
  }

  function renderVerdict(model, options = {}) {
    const { decision, technical } = model;
    const loading = options.loading;
    const lensButtons = model.kind === "general" ? `<div class="si-lens" role="group" aria-label="判斷角度">
      <button type="button" data-insight-lens="growth" aria-pressed="${decision.lens === "growth"}">用成長股標準</button>
      <button type="button" data-insight-lens="income" aria-pressed="${decision.lens === "income"}">用存股標準</button>
    </div>` : model.kind === "financial" ? "<p class=\"si-note\">金融股改看獲利、ROE、股利與股價淨值比，不看毛利率和資本支出。</p>" : "";
    const header = `<header class="si-head">
      <div>
        <p class="si-meta">${esc([model.code, model.market, model.industry].filter(Boolean).join("　"))}</p>
        <h2>${esc(model.name)}</h2>
      </div>
      <div class="si-price">${technical.ready ? `<strong>${esc(price(technical.close))}</strong>${changes(technical.change, technical.changePct)}<small>${esc(technical.date)}</small>` : "<small>沒有股價</small>"}</div>
    </header>`;
    if (loading) {
      return `<section class="si-verdict" aria-busy="true">${header}<p class="si-loading">正在讀取 ${esc(options.pending || "資料")}，讀完才下結論。</p></section>`;
    }
    const li = (items) => items.map((item) => `<li>${esc(item)}</li>`).join("");
    return `<section class="si-verdict si-verdict-${esc(decision.verdict)}">${header}
      <div class="si-conclusion">${badge(decision)}<p><strong>${esc(decision.hint)}</strong><span>${esc(decision.summary)}</span></p></div>
      ${options.shared || ""}
      <div class="si-verdict-grid">
        <div><h3>為什麼</h3><ul>${li(decision.reasons) || "<li>沒有足夠資料</li>"}</ul></div>
        <div><h3>最大風險</h3><p>${esc(decision.risk)}</p>${decision.otherRisks.length ? `<ul class="si-minor">${li(decision.otherRisks)}</ul>` : ""}</div>
        <div><h3>接下來看什麼</h3><ul>${li(decision.watch)}</ul></div>
      </div>
      ${lensButtons}
      ${renderRules(decision)}
    </section>`;
  }

  function renderRules(decision) {
    if (decision.verdict === "etf") return "";
    return `<details class="si-rules" data-insight-section="rules"><summary>這個結論怎麼來的</summary>
      <ul class="si-checks">${decision.checks.map((item) => `<li>
        <span class="si-status si-status-${item.status}">${STATUS[item.status]}</span>
        <div><strong>${esc(item.label)}</strong><p>${esc(item.text)}</p><small>${esc(item.rule)}</small></div></li>`).join("")}</ul>
      <p class="si-note">值得研究：基本面沒有不符、至少兩項符合、趨勢符合，而且股價沒有高出月線 15% 以上。暫時避開：基本面兩項不符，或一項不符又處在下跌趨勢。缺兩項以上資料就不下結論。其餘分三種：等拉回是公司數字過關但價格偏高，等轉強是公司數字過關但股價還弱，先觀察是公司數字還有疑慮，或價格偏高又走弱。這是整理資料的固定規則，不是買賣建議。</p>
    </details>`;
  }

  /* ---------- Detail sections 細節 ---------- */

  function renderBusiness(model, extras) {
    const chains = extras.chains || [];
    const notes = extras.notes || {};
    const profile = extras.profile || {};
    const byIndustry = new Map();
    chains.forEach((item) => {
      const list = byIndustry.get(item.industry) || [];
      list.push(`${item.node.replace(/\(如.*$/, "")}${item.stage ? `（${item.stage}）` : ""}`);
      byIndustry.set(item.industry, list);
    });
    const chainLines = Array.from(byIndustry, ([name, nodes]) => `<strong>${esc(name)}</strong>：${esc(nodes.join("、"))}`);
    const chainHtml = chainLines.length > 5
      ? `${chainLines.slice(0, 5).join("<br>")}<details><summary>還有 ${chainLines.length - 5} 個產業</summary>${chainLines.slice(5).join("<br>")}</details>` : chainLines.join("<br>");
    const field = (key, label, hint) => `<label class="si-note-field"><span>${esc(label)}</span>
      <textarea rows="2" data-insight-note="${key}" placeholder="${esc(hint)}">${esc(notes[key] || "")}</textarea></label>`;
    const peer = extras.peerGroup;
    return `
      <dl class="si-facts">
        <dt>賣什麼</dt><dd>${esc(profile.business || "查不到主要經營業務")}</dd>
        <dt>在供應鏈哪裡</dt><dd>${chains.length ? chainHtml : esc(extras.chainError || "產業價值鏈平台沒有收錄這檔")}</dd>
      </dl>
      ${peer ? `<label class="si-note-field"><span>同一環節的公司</span><select class="si-select" data-insight-node>${peer.options.map((item) => `<option value="${item.index}"${item.selected ? " selected" : ""}>${esc(item.label)}</option>`).join("")}</select></label>
        ${table(["公司", "本益比", "股價淨值比", "營收年增", "累計年增", "殖利率"], [
          ...peer.rows.map((row) => [
            row.code === model.code ? `${esc(row.code)} ${esc(row.name)}（本檔）` : `<button type="button" class="si-link" data-insight-open="${esc(row.code)}">${esc(row.code)} ${esc(row.name)}</button>`,
            fmt(row.pe), fmt(row.pb, 2), change(row.yoy), change(row.cumYoy), Number.isFinite(row.dividendYield) ? `${fmt(row.dividendYield)}%` : "-"
          ]),
          ["整個環節的中位數", fmt(peer.median.pe), fmt(peer.median.pb, 2), signed(peer.median.yoy), signed(peer.median.cumYoy), Number.isFinite(peer.median.dividendYield) ? `${fmt(peer.median.dividendYield)}%` : "-"]
        ])}
        <p class="si-note">共 ${peer.total} 家，列出營收規模最接近的。同一環節不一定直接競爭。</p>` : ""}
      <h4>要自己查的部分</h4>
      <p class="si-note">客戶名單、市占、護城河與產品時程沒有免費的公開資料可以自動抓。可以按上面的「複製提問」拿去問 AI，把查證過的結果記在這裡，只存在這個瀏覽器。</p>
      <div class="si-note-grid">
        ${field("customers", "賣給誰", "主要客戶、集中度、來源與日期")}
        ${field("moat", "護城河", "技術、認證、規模，有什麼證據")}
        ${field("growth", "成長從哪來", "產品與時程：送樣、認證、量產分開寫")}
        ${field("other", "其他", "什麼情況代表看法錯了")}
      </div>
      <p class="si-links"><a href="https://ic.tpex.org.tw/company_chain.php?stk_code=${encodeURIComponent(model.code)}" target="_blank" rel="noopener">產業價值鏈</a>
        <a href="https://mops.twse.com.tw/mops/#/web/t100sb07_1" target="_blank" rel="noopener">法說會（公開資訊觀測站）</a>
        <a href="https://tw.stock.yahoo.com/quote/${encodeURIComponent(model.code)}/news" target="_blank" rel="noopener">Yahoo 新聞</a></p>`;
  }

  function renderRevenue(model) {
    const rows = model.monthly.slice(-12).reverse();
    return `${revenueChart(model.monthly)}
      ${table(["月份", "營收（億）", "月增", "年增", "累計年增"], rows.map((row) => [esc(row.yearMonth), yi(row.revenue, 2), change(row.mom), change(row.yoy), change(row.cumYoy)]))}`;
  }

  function renderQuarters(model) {
    const rows = model.quarters.slice(-8).reverse();
    if (model.kind === "financial") {
      return table(["季度", "淨收益（億）", "稅後淨利（億）", "淨利年增", "EPS", "EPS 年增"], rows.map((row) => [
        esc(row.period), yi(row.revenue, 0), yi(row.netIncome), change(row.netIncomeYoy), fmt(row.eps, 2), change(row.epsYoy)]));
    }
    const margin = (value, diff) => `${fmt(value)}%<small>${Number.isFinite(diff) ? signed(diff, 1, "") : ""}</small>`;
    const adjusted = rows.some((row) => row.epsNote);
    return `<p><strong>${esc(model.margins.label)}</strong>（最新一季與去年同季比；小字是差幾個百分點）</p>
      ${table(["季度", "營收（億）", "季增", "年增", "毛利率", "營益率", "淨利率", "營業利益（億）", "淨利（億）", "淨利年增", "EPS"], rows.map((row) => [
        esc(row.period), yi(row.revenue), change(row.revenueQoq), change(row.revenueYoy), margin(row.grossMargin, row.grossMarginYoy),
        margin(row.operatingMargin, row.operatingMarginYoy), margin(row.netMargin, row.netMarginYoy), yi(row.operatingIncome), yi(row.netIncome), change(row.netIncomeYoy), fmt(row.eps, 2)
      ]), { wide: true })}
      ${adjusted ? "<p class=\"si-note\">有配股或面額變更，較早季度的 EPS 已換算成目前股數，會和當時公告的數字不同。</p>" : ""}`;
  }

  function renderCash(model) {
    if (model.kind !== "general") return `<p class="si-empty">${model.kind === "etf" ? "ETF" : "金融股"}不適用。</p>`;
    const { cashflow, balance } = model;
    const latest = cashflow.latestCumulative;
    const last = cashflow.samePeriodLastYear;
    const annual = cashflow.annual.map((row) => [esc(row.year), yi(row.ocf), yi(row.capex), yi(row.fcf), change(row.capexYoy), Number.isFinite(row.capexToRevenue) ? `${fmt(row.capexToRevenue)}%` : "待核", Number.isFinite(row.capexToDepreciation) ? `${fmt(row.capexToDepreciation, 2)} 倍` : "待核"]);
    if (latest && !latest.date.endsWith("12-31")) {
      annual.push([`${esc(latest.period)} 累計`, yi(latest.ocf), yi(latest.capex), yi(latest.fcf), change(insight().pct(latest.capex, last?.capex)), "-", latest.depreciation > 0 && Number.isFinite(latest.capex) ? `${fmt(latest.capex / latest.depreciation, 2)} 倍` : "待核"]);
    }
    return `<h4>年度（億元）</h4>${table(["年度", "營業現金流", "資本支出", "自由現金流", "資本支出年增", "占營收", "是折舊的"], annual)}
      <h4>最近四季（億元）</h4>${table(["季度", "營業現金流", "資本支出", "自由現金流", "占營收"], cashflow.quarterly.slice(-4).reverse().map((row) => [esc(row.period), yi(row.ocf), yi(row.capex), yi(row.fcf), Number.isFinite(row.capexToRevenue) ? `${fmt(row.capexToRevenue)}%` : "待核"]))}
      ${balance ? `<h4>資產負債（${esc(balance.date)}）</h4>${table(["項目", "數字", "年增"], [
        ["現金", `${yi(balance.cash)} 億`, "-"], ["有息負債", `${yi(balance.debt)} 億`, "-"], ["存貨", `${yi(balance.inventories)} 億`, signed(balance.inventoriesYoy)],
        ["應收帳款", `${yi(balance.receivables)} 億`, signed(balance.receivablesYoy)], ["負債比", `${fmt(balance.debtRatio)}%`, "-"], ["ROE（近四季）", `${fmt(balance.roe)}%`, "-"], ["ROIC（估算）", `${fmt(balance.roic)}%`, "-"]])}` : ""}
      <p class="si-note">資本支出＝取得不動產、廠房及設備的現金；自由現金流＝營業現金流減資本支出。單季由累計數相減。公司沒有公布維護性和成長性資本支出各多少，這裡不拆。ROIC 用近四季稅後營業利益除以（權益＋有息負債－現金）估算。</p>`;
  }

  function renderValuation(model) {
    const v = model.valuation;
    const row = (label, current, info) => [label, fmt(current, 2), Number.isFinite(info.percentile) ? `第 ${fmt(info.percentile, 0)} 百分位` : "歷史不足", fmt(info.median, 2), Number.isFinite(info.low) ? `${fmt(info.low)}～${fmt(info.high)}` : "-"];
    return `${table(["指標", "目前", `近 ${fmt(v.years, 0)} 年位置`, "中位數", "區間"], [row("本益比", v.pe, v.peInfo), row("股價淨值比", v.pb, v.pbInfo)])}
      <p>近四季 EPS ${fmt(v.epsTtm, 2)} 元。官方公布本益比 ${fmt(v.officialPe, 2)}（${esc(v.date)}）。</p>
      ${v.sensitivity.length ? `<h4>如果 EPS 不變，不同本益比對應的股價</h4>${table(["情境", "本益比", "對應股價", "與現價差"], v.sensitivity.map((item) => [esc(item.label), `${fmt(item.multiple)} 倍`, price(item.price), signed(item.gapPct)]))}
      <p class="si-note">只是換算，不是目標價；EPS 會變，歷史倍數也不一定會回來。</p>` : ""}`;
  }

  function renderDividends(model) {
    const d = model.dividends;
    return `${table(["所屬年度", "現金股利", "股票股利", "配發率"], d.years.slice(-7).reverse().map((row) => [`${row.year}`, `${fmt(row.cashPaid, 2)} 元`, row.stock ? `${fmt(row.stock, 2)} 元` : "-", Number.isFinite(row.payout) ? `${fmt(row.payout, 0)}%` : "-"]), { empty: "查不到配息紀錄" })}
      <p class="si-note">現金股利是當時每股實際發放金額。殖利率用近 12 個月已除息的現金股利除以現價，並換算成目前股數。一年配多次的公司，最近年度可能還沒配完。</p>`;
  }

  function renderTechnical(model, rows) {
    const t = model.technical;
    if (!t.ready) return `<p class="si-empty">只有 ${t.count} 個交易日，還不能分析。</p>`;
    const levels = (items) => items.map((item) => [price(item.price), esc(item.reason), signed(item.distancePct)]);
    return `<p class="si-reading"><strong>${esc(t.stageLabel)}。</strong>${esc(t.reading)}${esc(t.volumeText)}。</p>
      ${priceChart(rows, t)}
      ${table(["均線", "價位", "乖離"], [["5 日", 5], ["月線（20 日）", 20], ["季線（60 日）", 60], ["半年線（120 日）", 120], ["年線（240 日）", 240]].map(([label, n]) => [label, price(t[`ma${n}`]), change(t[`bias${n}`])]))}
      <div class="si-two">
        <div><h4>上方壓力</h4>${table(["價位", "來由", "距離"], levels(t.resistances), { empty: "近一年沒有更高的價位" })}</div>
        <div><h4>下方支撐</h4>${table(["價位", "來由", "距離"], levels(t.supports), { empty: "近一年沒有更低的價位" })}</div>
      </div>
      <p>距${t.fullYear ? " 52 週" : "上市以來"}高點 ${signed(t.fromHighPct)}；RSI14 ${fmt(t.rsi, 0)}；今日量 ${fmt(t.volume, 0)} 張，20 日均量 ${fmt(t.averageVolume20, 0)} 張。</p>
      <p class="si-note">可靠度：用 200 檔隨機抽樣的上市櫃股票回看 2023 年 1 月到 2026 年 11 月，「上升趨勢」之後 20 個交易日平均比同期全體多 1.1 個百分點（95% 信賴區間 0.3～1.8），扣掉約 0.7% 的來回成本後所剩不多，「下跌趨勢」則少 0.6 個百分點。其他狀態看不出差別。所以技術面在這裡只用來過濾和找觀察價位，不能單獨當進出場訊號。樣本只含現在還在交易的股票，實際結果可能更差。</p>`;
  }

  function renderChips(model) {
    const { chips } = model;
    const names = { 1: "最近 1 日", 5: "近 5 日", 20: "近 20 日" };
    const lots = (value) => move(value, signed(value, 0, ""));
    return `${table(["買賣超（張）", "外資", "投信", "自營商", "合計"], chips.windows.map((row) => [names[row.days], lots(row.foreign), lots(row.trust), lots(row.dealer), lots(row.total)]), { empty: "沒有法人資料" })}
      ${chips.margin ? `<p>融資餘額 ${fmt(chips.margin.balance, 0)} 張，近 5 日 ${signed(chips.margin.change5, 0, " 張")}、近 20 日 ${signed(chips.margin.change20, 0, " 張")}；使用率 ${fmt(chips.margin.usage)}%，券資比 ${fmt(chips.margin.shortRatio)}%（${esc(chips.margin.date)}）。</p>` : "<p class=\"si-empty\">沒有融資資料，新上市或不能信用交易的股票會這樣。</p>"}`;
  }

  function renderSources(model, sources) {
    return `${model.reviews.length ? `<div class="si-review"><strong>待複核</strong><ul>${model.reviews.map((item) => `<li>${esc(item)}</li>`).join("")}</ul></div>` : ""}${model.officialCheck ? `<p>${esc(model.officialCheck)}。</p>` : ""}
      ${table(["資料", "來源", "層級", "資料日期", "抓取時間", "狀態"], sources.map((row) => [esc(row.label), esc(row.source), row.tier ? `Tier ${row.tier}` : "-", esc(row.asOf || "-"), esc(row.fetchedAt || "-"), `<span class="si-status si-status-${row.ok ? "pass" : row.na ? "watch" : "missing"}">${esc(row.status)}</span>`]), { wide: true })}
      <p class="si-note">Tier 1 是證交所、櫃買中心等官方來源；Tier 2 是整理官方資料的第三方（FinMind、Yahoo），數字會再和官方核對。</p>`;
  }

  function renderDetails(model, extras = {}) {
    const open = extras.openSections || new Set();
    const add = (id, title, key, body) => section(id, title, key, body, open.has(id));
    const { revenue: r, valuation: v, dividends: d, technical: t, chips, cashflow } = model;
    const last = model.quarters[model.quarters.length - 1];
    const month = chips.windows.find((row) => row.days === 20) || chips.windows[chips.windows.length - 1];
    const parts = [];
    if (model.kind !== "etf") {
      const node = extras.peerGroup?.options.find((item) => item.selected)?.label || (extras.chains?.[0] ? `${extras.chains[0].industry}／${extras.chains[0].node}` : "");
      parts.push(add("business", "公司與同業", node ? esc(node) : "業務、供應鏈位置、筆記", renderBusiness(model, extras)));
      parts.push(add("revenue", "月營收", r ? `${esc(r.yearMonth)} 年增 ${change(r.yoy)}，累計 ${change(r.cumYoy)}` : "沒有資料", renderRevenue(model)));
      parts.push(add("quarters", "季報獲利", last ? (model.kind === "financial" ? `${esc(last.period)} EPS ${fmt(last.eps, 2)}` : `${esc(last.period)} ${esc(model.margins.label)}，EPS ${fmt(last.eps, 2)}`) : "沒有資料", renderQuarters(model)));
      if (model.kind === "general") parts.push(add("cash", "現金流與資本支出", `近四季自由現金流 ${yi(cashflow.ttm.fcf)} 億，資本支出 ${yi(cashflow.ttm.capex)} 億`, renderCash(model)));
      parts.push(add("valuation", "估值", model.kind === "financial" ? `股價淨值比 ${fmt(v.pb, 2)} 倍` : `本益比 ${fmt(v.pe)} 倍${Number.isFinite(v.peInfo.percentile) ? `，近五年第 ${fmt(v.peInfo.percentile, 0)} 百分位` : ""}`, renderValuation(model)));
    }
    parts.push(add("dividends", "股利", d.years.length ? `殖利率 ${fmt(d.yield)}%，連續配息 ${d.streak} 年` : "查不到配息紀錄", renderDividends(model)));
    parts.push(add("technical", "技術面", t.ready ? `${esc(t.stageLabel)}，月線乖離 ${change(t.bias20)}` : "資料不足", renderTechnical(model, extras.prices || [])));
    parts.push(add("chips", "籌碼", month ? `法人近 ${month.days} 日 ${move(month.total, signed(month.total, 0, " 張"))}` : "沒有資料", renderChips(model)));
    parts.push(add("sources", "資料來源與日期", model.reviews.length ? `${model.reviews.length} 項待複核` : "來源、日期、核對結果", renderSources(model, extras.sources || [])));
    return `<div class="si-sections">${parts.join("")}</div>`;
  }

  /* ---------- Comparison 並排比較 ---------- */

  function renderComparison(a, b) {
    const last = (model) => model.quarters[model.quarters.length - 1] || {};
    const financial = a.kind === "financial" || b.kind === "financial";
    const row = (label, read) => [label, read(a), read(b)];
    const rows = [
      row(a.framework ? "分類" : "結論", (m) => (m.framework ? `<b>${esc(m.framework.grade.label)}</b>　${esc(m.framework.grade.text)}` : badge(m.decision))),
      row("股價", (m) => (m.technical.ready ? `${price(m.technical.close)} ${changes(m.technical.change, m.technical.changePct)}` : "-")),
      row("月營收年增／累計", (m) => (m.revenue ? `${change(m.revenue.yoy)}／${change(m.revenue.cumYoy)}` : "-")),
      row("最新季 EPS", (m) => (last(m).period ? `${esc(last(m).period)}　${fmt(last(m).eps, 2)}` : "-")),
      row("單季淨利年增", (m) => change(last(m).netIncomeYoy)),
      ...(financial ? [] : [
        row("毛利率（年增減）", (m) => `${fmt(last(m).grossMargin)}%（${signed(last(m).grossMarginYoy, 1, "")}）`),
        row("營益率（年增減）", (m) => `${fmt(last(m).operatingMargin)}%（${signed(last(m).operatingMarginYoy, 1, "")}）`),
        row("近四季自由現金流", (m) => `${yi(m.cashflow.ttm.fcf)} 億`),
        row("資本支出占營收", (m) => { const revenue = insight().trailing(m.quarters, "revenue"); return revenue && Number.isFinite(m.cashflow.ttm.capex) ? `${fmt(m.cashflow.ttm.capex / revenue * 100)}%` : "-"; })
      ]),
      row("ROE（近四季）", (m) => (Number.isFinite(m.balance?.roe) ? `${fmt(m.balance.roe)}%` : "-")),
      row("本益比（自己歷史位置）", (m) => `${fmt(m.valuation.pe)} 倍（${Number.isFinite(m.valuation.peInfo.percentile) ? `第 ${fmt(m.valuation.peInfo.percentile, 0)} 百分位` : "歷史不足"}）`),
      row("股價淨值比", (m) => `${fmt(m.valuation.pb, 2)} 倍`),
      row("現金殖利率", (m) => (Number.isFinite(m.dividends.yield) ? `${fmt(m.dividends.yield)}%` : "-")),
      row("趨勢", (m) => esc(m.technical.stageLabel || "-")),
      row("月線／季線／年線乖離", (m) => `${change(m.technical.bias20)}／${change(m.technical.bias60)}／${change(m.technical.bias240)}`),
      row("距 52 週高點", (m) => signed(m.technical.fromHighPct)),
      row("法人近 20 日（張）", (m) => { const item = m.chips.windows.find((x) => x.days === 20); return item ? move(item.total, signed(item.total, 0, "")) : "-"; }),
      row("融資近 20 日", (m) => (m.chips.margin ? signed(m.chips.margin.change20Pct) : "-")),
      row("最大風險", (m) => `<span class="si-wrap">${esc(m.framework ? m.framework.risks[0] || "-" : m.decision.risk)}</span>`)
    ];
    return `<section class="si-compare"><h3>${esc(a.name)} 和 ${esc(b.name)}</h3>
      ${table(["", `${a.code} ${a.name}`, `${b.code} ${b.name}`], rows, { wide: true })}
      <p class="si-note">兩檔產業不同時，毛利率、本益比和資本支出不適合直接比高低，先看各自和自己歷史相比的位置。</p></section>`;
  }

  /* ---------- Watchlist 我的追蹤 ---------- */

  function renderWatchlist(view) {
    const chips = view.groupings.map((item) => `<button type="button" data-watch-mode="${item.id}" aria-pressed="${item.id === view.mode}">${esc(item.label)}</button>`).join("");
    const rowHtml = (row) => {
      const verdict = row.verdict;
      return `<tr>
        <th scope="row"><button type="button" class="si-link" data-insight-open="${esc(row.code)}">${esc(row.name)}</button><small>${esc(row.code)}</small></th>
        <td>${verdict ? badge(verdict) : "<span class=\"si-badge si-badge-none\">還沒分析</span>"}</td>
        <td>${price(row.close)}<small>${changes(row.change, row.changePct)}</small></td>
        <td>${change(row.yoy)}</td><td>${fmt(row.pe)}</td><td>${Number.isFinite(row.dividendYield) ? `${fmt(row.dividendYield)}%` : "-"}</td>
        <td class="si-next">${esc(verdict?.next || row.industry || "")}</td></tr>`;
    };
    const progress = view.progress ? `<p class="si-loading" role="status">${esc(view.progress)}</p>` : "";
    const groups = view.sections.map((group) => `<details class="si-group" data-watch-section="${esc(group.id)}"${view.closed.has(group.id) ? "" : " open"}>
      <summary><span class="si-section-title">${esc(group.name)}</span><span class="si-section-key">${group.rows.length} 檔</span></summary>
      ${group.note ? `<p class="si-note">${esc(group.note)}</p>` : ""}
      <div class="si-table-wrap"><table class="si-table si-table-watch"><thead><tr><th>股票</th><th>結論</th><th>收盤</th><th>月營收年增</th><th>本益比</th><th>殖利率</th><th>接下來看什麼</th></tr></thead><tbody>${group.rows.map(rowHtml).join("")}</tbody></table></div>
      ${group.removable ? `<p class="si-links"><button type="button" class="si-link" data-watch-remove="${esc(group.name)}">移除這個群組</button></p>` : ""}
    </details>`).join("");
    const summary = view.counts ? `<p class="si-counts">${view.counts.map((item) => `<span>${badge(item)} ${item.count} 檔</span>`).join("")}</p>` : "";
    return `<div class="si-toolbar">
        <div class="si-lens" role="group" aria-label="分組方式">${chips}</div>
        <button type="button" class="si-button" data-watch-analyze ${view.total && !view.busy ? "" : "disabled"}>${view.busy ? "分析中" : "分析全部"}</button>
        ${view.busy ? "<button type=\"button\" class=\"si-button si-button-quiet\" data-watch-stop>停止</button>" : ""}
      </div>
      ${progress}${view.webNote ? `<p class="si-note">${esc(view.webNote)}</p>` : ""}${summary}
      ${groups || "<p class=\"si-empty\">還沒有清單。把 Yahoo 自選股整頁複製，貼到下面就會自動認出股票。</p>"}
      <details class="si-import"${view.total ? "" : " open"} data-watch-section="__import"><summary>貼上自選股</summary>
        <label><span>群組名稱</span><input type="text" data-watch-name maxlength="20" placeholder="例如：存股"></label>
        <label><span>貼上 Yahoo 自選股頁面，或直接打代號</span><textarea rows="5" data-watch-paste></textarea></label>
        <p class="si-links"><button type="button" class="si-button" data-watch-import>加入群組</button><span data-watch-message role="status"></span></p>
        <p class="si-note">同名群組會換成新貼的內容。清單只存在這個瀏覽器，不會上傳，也不會寫進專案資料夾。</p>
      </details>`;
  }

  globalScope.TwStockInsightRenderer = { esc, badge, table, move, change, changes, changeCell, dayCell, yi, renderRules, renderDividends, renderSources, renderVerdict, renderDetails, renderComparison, renderWatchlist };
})(typeof globalThis !== "undefined" ? globalThis : self);
