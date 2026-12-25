"use strict";

/*
 * Device page (v25)
 * 外掛裡叫「手機」：把持股、清單、計畫帶到手機。手機上叫「設定」：帶入資料、設定盤中即時價、看資料時間。
 */
(() => {
  const S = globalThis.TwStockDeviceSync;
  const Relay = globalThis.TwStockRelay;
  const Feed = globalThis.TwStockWebFeed;
  const web = globalThis.TwStockWebEnv || null;
  const cache = globalThis.TwStockCacheRepository;
  const store = globalThis.chrome?.storage?.local;
  const main = document.querySelector("main");
  const nav = document.querySelector(".top nav");
  if (!store || !main || !nav) return;
  const SITE = "https://otakuzerg.github.io/twstock-tracker-web/";
  const PROFILES = "phone:profiles";
  const FUNDAMENTALS = "phone:fundamentals";
  const CACHE = "insight:v1:";
  const esc = globalThis.TwStockInsightRenderer.esc;
  const stamp = (time) => (time ? new Date(time + 8 * 3600000).toISOString().slice(5, 16).replace("-", "/").replace("T", " ") : "");
  let incoming = null;
  let pendingKey = "";

  const link = document.createElement("a");
  link.href = "#device";
  link.textContent = web ? "設定" : "手機";
  nav.append(link);

  /* ---------- Local data 本機資料 ---------- */

  async function local() {
    const saved = await store.get([S.LEGACY_KEY, S.PRIVATE_KEY, S.PLAN_KEY, Relay.KEY]);
    return { holdings: (saved[S.LEGACY_KEY]?.holdings || []).map((item) => item.code).filter(Boolean), personal: saved[S.PRIVATE_KEY] || {}, plans: saved[S.PLAN_KEY] || {}, relay: saved[Relay.KEY] || null, themes: globalThis.TwStockAppSource.themeCodes() };
  }

  // 只放進檔案的大份資料：公司介紹、歷史財報、產業鏈。這些不能放上公開網站，由自己帶到自己的手機
  async function heavy() {
    const keys = [...await cache.keys(`${CACHE}industry:`), ...await cache.keys(`${CACHE}chain:`), `${CACHE}flow:trend`]; // flow:trend：外資與投信 60 日歷史，手機自己讀不到上櫃的部分
    const saved = await Promise.all(keys.map(async (key) => [key.slice(CACHE.length), await cache.get(key)]));
    return { profiles: await profiles(), fundamentals: await globalThis.TwStockInsightController.loadFundamentals(), cache: Object.fromEntries(saved.filter(([, value]) => value)) };
  }

  async function apply(data) {
    const merged = S.merge(await local(), data);
    await store.set({ [S.PRIVATE_KEY]: { ...merged.personal, groups: merged.personal.groups, notes: merged.personal.notes }, [S.PLAN_KEY]: merged.plans, ...(merged.relay ? { [Relay.KEY]: merged.relay } : {}) });
    // 外掛的持股由舊版持股管理維護，帶回電腦時不覆蓋
    if (web && merged.holdings.length) await store.set({ [S.LEGACY_KEY]: { holdings: merged.holdings.map((code) => ({ code })) } });
    if (!web) return merged;
    if (data.profiles) await cache.set(PROFILES, data.profiles);
    if (data.fundamentals) await cache.set(FUNDAMENTALS, data.fundamentals);
    if (Object.keys(data.themes).length) await cache.set(`${CACHE}flow:themes`, data.themes);
    // 外資投信歷史以天為單位合併，手機上比檔案新的日子要保留
    const { "flow:trend": flows, ...others } = data.cache;
    if (flows) { const own = (await cache.get(`${CACHE}flow:trend`)) || { fetchedAt: 0, days: {} }; const days = { ...flows.days }; Object.entries(own.days).forEach(([key, day]) => { days[key] = { ...days[key], ...day }; }); await cache.set(`${CACHE}flow:trend`, { fetchedAt: Math.max(flows.fetchedAt, own.fetchedAt), days }); }
    await Promise.all(Object.entries(others).map(([key, value]) => cache.set(CACHE + key, value)));
    return merged;
  }

  const profiles = () => fetch("data/company_profiles.json").then((response) => (response.ok ? response.json() : null)).catch(() => null);

  /* ---------- View 畫面 ---------- */

  const button = (action, label, quiet = false) => `<button type="button" data-device="${action}"${quiet ? ' class="quiet"' : ""}>${label}</button>`;
  const say = (id, text) => { const node = document.getElementById(id); if (node) node.textContent = text; };

  const takeIn = () => `<section class="edit"><h2>${web ? "把電腦上的持股和清單帶進來" : "把手機上的計畫和清單帶回來"}</h2>
      <p>${web ? "第一次：在電腦的 Chrome 外掛打開「手機」頁，按「存成檔案」，用 AirDrop 傳到手機，再到這裡選檔案。之後改了持股：按「複製」，到這裡按「貼上」。iPhone 和 Mac 用同一個 Apple 帳號時，剪貼簿會相通。" : "在手機版的「設定」頁按「複製」，再到這裡貼上。"}</p>
      <p>${button("paste", "貼上")} <label class="file">選檔案<input type="file" id="deviceFile" accept=".json,application/json"></label></p>
      <label>也可以直接貼在這裡<textarea id="deviceText" rows="2" autocomplete="off" spellcheck="false"></textarea></label>
      <div id="deviceIncoming" role="status"></div></section>`;

  const takeOut = (data) => `<section class="edit"><h2>${web ? "把手機上的帶回電腦" : "帶到手機"}</h2>
      <p>${esc(S.summary(data) || "目前沒有持股、清單或計畫。")}</p>
      <p>${web ? `${button("copy", "複製")} ${button("save", "存成檔案", true)}` : `${button("save", "存成檔案")} ${button("copy", "複製", true)}`}</p>
      <p class="note" id="deviceOut" role="status">內容只經過你的剪貼簿或檔案，不會放上公開網站。${web ? "" : "第一次建議用「存成檔案」：公司 5＋5 介紹、歷史財報和產業鏈比較大，只有檔案帶得過去。之後改了持股或計畫，按「複製」就好。"}</p></section>`;

  const relayBlock = (setting, status) => `<section class="edit"><h2>盤中即時價</h2>
      <p>${esc(relayText(setting, status))}</p>
      <details class="more"${setting ? "" : " open"}><summary>${setting ? "中繼設定" : "設定即時價（約 5 分鐘，免費）"}</summary>
        <ol class="steps"><li>按 ${button("script", "複製程式碼", true)}<span id="relayCopied" role="status"></span></li>
          <li>用你的 Google 帳號打開 <a href="https://script.google.com/create" target="_blank" rel="noopener">script.google.com</a>，清掉原本的內容，貼上，存檔。</li>
          <li>按右上角「部署」→「新增部署作業」→ 類型選「網頁應用程式」。「執行身分」選自己，「誰可以存取」選「所有人」。</li>
          <li>第一次會要你授權。Google 會提醒這支程式未經驗證，因為它是你自己貼的；按「進階」再繼續。</li>
          <li>把產生的網址貼到下面，按「測試並儲存」。</li></ol>
        <form id="relayForm" class="edit"><label>網頁應用程式網址<input name="url" inputmode="url" autocomplete="off" placeholder="https://script.google.com/macros/s/…/exec" value="${esc(setting?.url || "")}"></label>
          <p><button type="submit">測試並儲存</button>${setting ? ` ${button("relayOff", "停用", true)}` : ""}</p></form>
        <p class="note">選「所有人」是因為手機要能連到它；沒有密碼的人連到也拿不到資料，密碼在你複製的程式碼裡。</p></details>
      <p id="relayStatus" role="status"></p>
      ${setting ? `<p>${button("push", "把我的資料存到中繼", true)} ${button("pull", "從中繼帶入", true)}</p><p class="note" id="relaySync" role="status">存在你自己的 Google 帳號裡，另一台裝置就能直接帶入，不用再複製貼上。</p>` : ""}</section>`;

  function relayText(setting, status) {
    if (setting) return status?.relayError ? `中繼剛剛沒有成功：${status.relayError}。現在先顯示上次的價格。` : `已設定中繼。${status?.quoteFrom ? `目前價格來自${status.quoteFrom}。` : "交易時段每分鐘更新。"}`;
    if (!web) return "外掛本來就有即時價，這個設定是給手機用的。設好後按上面的「複製」，會一起帶到手機。";
    if (status?.direct?.ok) return "這支手機可以直接讀證交所的即時價，不需要另外設定。";
    return "手機瀏覽器不能直接讀即時報價，所以現在看到的是收盤後的資料。要在盤中看即時價，需要一支放在你自己 Google 帳號裡的小程式代讀；接上後，同業與產業鏈也會一起出現。在電腦上設定比較方便：外掛的「手機」頁有同樣的步驟，設好再一起帶過來。";
  }

  function feedBlock(manifest) {
    if (!manifest) return '<section><h2>資料時間</h2><p>現在讀不到網站上的資料檔，畫面用的是這支手機上次存的資料。</p></section>';
    const latest = Object.keys(manifest.packs || {}).filter((id) => id.startsWith("otc-")).sort().pop()?.slice(4) || "";
    const rows = [["上櫃行情、法人、融資", latest && `${latest.slice(4, 6)}/${latest.slice(6)} 收盤後`], ["本益比、月營收", stamp(manifest.packs?.market?.newest)], ["公告、處置、除權息", stamp(manifest.packs?.events?.newest)], ["最新一季財報", stamp(manifest.packs?.official?.newest)], ["集保大戶持股", stamp(manifest.packs?.holders?.newest)]];
    return `<section><h2>資料時間</h2><table><tbody>${rows.map(([label, value]) => `<tr><th>${label}</th><td>${esc(value || "還沒有")}</td></tr>`).join("")}</tbody></table>
      <p class="note">這些是網站定時整理的官方開放資料，上次整理：${esc(stamp(manifest.generatedAt))}。上市行情由手機直接讀證交所；個股的歷史股價、本益比和法人明細，打開那一檔時才從 FinMind 讀。</p>
      <p class="note">資料來源：臺灣證券交易所、證券櫃檯買賣中心、公開資訊觀測站、臺灣集中保管結算所，依政府資料開放授權條款第 1 版使用。</p></section>`;
  }

  const installBlock = () => (matchMedia("(display-mode: standalone)").matches || navigator.standalone ? "" : `<section class="edit"><h2>加到主畫面</h2><p>iPhone：用 Safari 打開，按分享鈕，選「加入主畫面」。Android：用 Chrome 打開，按右上角選單，選「加到主畫面」。</p>
      <p class="note">iPhone 主畫面上的 App 和 Safari 各存各的資料。請先加到主畫面，再從主畫面打開它，把持股帶進來。</p></section>`);

  const phoneSteps = () => `<section class="edit"><h2>在手機打開</h2><p><a href="${SITE}">${SITE.replace("https://", "")}</a></p>
      <p>iPhone 用 Safari 打開後，按分享鈕選「加入主畫面」，再從主畫面打開。</p><p>${button("site", "複製網址", true)} <span id="siteCopied" role="status"></span></p></section>`;

  const holdingsForm = (codes) => `<section><form class="edit" id="holdingsForm"><h2>直接改持股</h2><label>股票代號，用空格或逗號隔開<textarea name="codes" rows="3" autocomplete="off">${esc(codes.join(" "))}</textarea></label><p><button type="submit">儲存持股</button> <span role="status" id="holdingsStatus"></span></p></form></section>`;

  async function render() {
    nav.querySelectorAll("a").forEach((item) => (item === link ? item.setAttribute("aria-current", "page") : item.removeAttribute("aria-current")));
    const data = await local();
    const packed = S.pack(data);
    const manifest = web ? await Promise.race([web.feed(), new Promise((resolve) => setTimeout(() => resolve(null), 4000))]) : null;
    if (location.hash !== "#device") return;
    const relay = relayBlock(data.relay, web?.status());
    main.innerHTML = web
      ? `<section class="lead"><h1>設定</h1></section>${installBlock()}${takeIn()}${holdingsForm(data.holdings)}${relay}${feedBlock(manifest)}${takeOut(packed)}`
      : `<section class="lead"><h1>在手機上用</h1></section>${phoneSteps()}${takeOut(packed)}${relay}${takeIn()}`;
    document.querySelector("#view").scrollTop = 0; // 手機捲動的是 #view，寬螢幕是整頁
    scrollTo(0, 0);
  }

  /* ---------- Actions 動作 ---------- */

  async function preview(value) {
    const box = document.getElementById("deviceIncoming");
    try {
      incoming = await S.decode(value);
      const parts = S.summary(incoming);
      if (!parts) throw new Error("裡面沒有持股、清單或計畫。");
      box.innerHTML = `<p>${esc(parts)}。${web ? "" : "持股由電腦的持股管理維護，這裡不會改。"}同名的清單會換成新的，其他保留。</p><p>${button("apply", "帶入")}</p>`;
    } catch (error) { incoming = null; box.textContent = error.message; }
  }

  function download(name, text) {
    const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
    const anchor = Object.assign(document.createElement("a"), { href: url, download: name });
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  const reload = () => { location.hash = web ? "groups" : "device"; location.reload(); };

  // iPhone 只准在按下按鈕的當下寫剪貼簿，內容還在準備時要先把「之後會有的內容」交給它
  async function copy(text) {
    if (typeof ClipboardItem === "function" && navigator.clipboard.write) await navigator.clipboard.write([new ClipboardItem({ "text/plain": text.then((value) => new Blob([value], { type: "text/plain" })) })]);
    else await navigator.clipboard.writeText(await text);
  }

  const ACTIONS = {
    async paste() {
      let value = "";
      try { value = await navigator.clipboard.readText(); } catch (_) { say("deviceIncoming", "瀏覽器不讓網頁讀剪貼簿，請長按下面的格子貼上。"); return; }
      await preview(value);
    },
    async copy() { await copy(local().then((data) => S.encode(S.pack(data)))); say("deviceOut", web ? "已複製。到電腦外掛的「手機」頁貼上。" : "已複製。到手機的「設定」頁按「貼上」。"); },
    async save() { const data = await local(); download(`台股追蹤-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(S.pack({ ...data, ...(web ? {} : await heavy()) }))); say("deviceOut", "已存檔。裡面有你的持股，傳完可以刪掉。"); },
    async apply() { if (!incoming) return; await apply(incoming); reload(); },
    async site() { await navigator.clipboard.writeText(SITE); say("siteCopied", "已複製"); },
    async script() {
      pendingKey = Array.from(crypto.getRandomValues(new Uint8Array(24)), (byte) => byte.toString(16).padStart(2, "0")).join("");
      sessionStorage.setItem("twstock-relay-key", pendingKey); // 切到 Google 再回來時，密碼要對得上
      await copy(fetch("app_files/app/relay_script.txt").then((response) => response.text()).then((code) => code.replace("__KEY__", pendingKey)));
      say("relayCopied", " 已複製");
    },
    async relayOff() { await store.set({ [Relay.KEY]: null }); render(); },
    async push() { const setting = (await local()).relay; await Relay.ask(setting, { action: "save", text: await S.encode(S.pack({ ...(await local()), relay: null })) }); say("relaySync", `已存到中繼（${stamp(Date.now())}）。`); },
    async pull() {
      const saved = await Relay.ask((await local()).relay, { action: "load" });
      if (!saved.text) { say("relaySync", "中繼裡還沒有資料，請先在另一台裝置按「把我的資料存到中繼」。"); return; }
      incoming = await S.decode(saved.text);
      const box = document.getElementById("relaySync");
      box.innerHTML = `${esc(S.summary(incoming))}（${esc(stamp(Date.parse(saved.savedAt)))} 存的）。${button("apply", "帶入")}`;
    }
  };
  const PLACE = { copy: "deviceOut", save: "deviceOut", push: "relaySync", pull: "relaySync", script: "relayCopied", site: "siteCopied" };

  main.addEventListener("click", (event) => {
    const target = event.target.closest("[data-device]");
    if (!target) return;
    const action = target.dataset.device;
    target.disabled = true;
    ACTIONS[action]().catch((error) => say(PLACE[action] || "deviceIncoming", `沒有成功：${error?.message || error}`)).finally(() => { target.disabled = false; });
  });
  main.addEventListener("change", async (event) => {
    if (event.target.id === "deviceFile" && event.target.files[0]) preview(await event.target.files[0].text());
    if (event.target.id === "deviceText" && event.target.value.trim()) preview(event.target.value);
  });
  main.addEventListener("submit", async (event) => {
    if (event.target.id === "holdingsForm") {
      const codes = Array.from(new Set(event.target.elements.codes.value.toUpperCase().split(/[\s,，、;；]+/).filter((code) => /^\d{4,6}[A-Z]?$/.test(code))));
      await store.set({ [S.LEGACY_KEY]: { holdings: codes.map((code) => ({ code })) } });
      if (!codes.length) await cache.set("insight:v1:flow:holdings", []);
      say("holdingsStatus", `已存 ${codes.length} 檔。`);
      reload();
    }
    if (event.target.id !== "relayForm") return;
    const url = event.target.elements.url.value.trim();
    const saved = (await local()).relay;
    const key = pendingKey || sessionStorage.getItem("twstock-relay-key") || saved?.key;
    if (!/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(url)) { say("relayStatus", "網址要像 https://script.google.com/macros/s/…/exec，請用「網頁應用程式」那一個。"); return; }
    if (!key) { say("relayStatus", "請先按「複製程式碼」，把新的程式碼貼到 Google 再部署一次。"); return; }
    say("relayStatus", "測試中…");
    try {
      const setting = { url, key };
      await Relay.ask(setting, { action: "ping" });
      const result = await Relay.ask(setting, { action: "fetch", url: Feed.yahooListUrl(["2330.TW"]) });
      const row = Feed.misFromYahoo(JSON.parse(result.text)).msgArray[0];
      await store.set({ [Relay.KEY]: setting });
      await render();
      say("relayStatus", `連上了：台積電 ${row.z}，${row.d.slice(4, 6)}/${row.d.slice(6)} ${row.t.slice(0, 5)}。`);
    } catch (error) { say("relayStatus", error?.message || String(error)); }
  });
  addEventListener("hashchange", () => { if (location.hash === "#device") render(); else link.removeAttribute("aria-current"); });
  if (location.hash === "#device") render();
})();
