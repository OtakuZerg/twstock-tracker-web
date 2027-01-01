"use strict";

/*
 * Own lists (v26.23)
 * 「持股及觀察名單」：把貼上的一串代號讀成名單。純函式，不讀寫儲存。
 * 名單只存在使用者自己的裝置；程式、測試和公開網站都不放任何人的名單。
 */
(function attachOwnLists(globalScope) {
  const MINE = "持股及觀察名單"; // 持股和觀察名單合成一份，使用者 2026-12-31 決定
  const CODE = /^(\d{4}|00\d{2,4}[A-Z]?)$/;
  const HEAD = /^(我的|目前|現在)?(的)?(持股|持股[及和與]觀察|觀察|追蹤|自選)(名單|清單|股)?$/;
  // 以前分開存的兩個名稱，也算同一份
  const isMine = (name) => [MINE, "目前持股", "觀察名單"].includes(name);

  // names：[代號, 簡稱] 的清單。寫全名（XX電信、XX航空）也對得到簡稱；只寫開頭時要剛好只有一家
  function lookup(names) {
    const nameOf = new Map(names);
    const codeOf = (word) => {
      if (word.length < 2) return "";
      const exact = names.find(([, name]) => name === word);
      if (exact) return exact[0];
      const short = names.filter(([, name]) => name.length >= 2 && word.startsWith(name)).sort((a, b) => b[1].length - a[1].length)[0];
      if (short) return short[0];
      const longer = names.filter(([, name]) => name.startsWith(word));
      return longer.length === 1 ? longer[0][0] : "";
    };
    return { nameOf: (code) => nameOf.get(code) || "", codeOf };
  }

  /*
   * text：代號或公司名稱，用空格、逗號、頓號或換行隔開；「目前持股」「觀察名單」這類標題略過，底下的全部放在一起。
   * nameOf(code)、codeOf(name)：查公司名稱與代號，查不到回傳空字串，見 lookup。
   * 代號後面的名稱對不上時照代號存，並列在 doubts 請使用者確認，不替他猜。
   */
  function parse(text, { nameOf = () => "", codeOf = () => "" } = {}) {
    const codes = new Set();
    const doubts = [];
    const unknown = [];
    let before = ""; // 前一個字是代號時，記著它，用來核對後面的名稱
    for (const word of String(text || "").normalize("NFKC").split(/[\s,、;:。|]+/).filter(Boolean)) {
      const code = word.toUpperCase().replace(/\.TWO?$/, "");
      if (CODE.test(code)) { codes.add(code); before = code; continue; }
      const other = HEAD.test(word) ? "" : codeOf(word);
      if (before) {
        if (other && other !== before) doubts.push({ code: before, name: nameOf(before), wrote: word, other });
      } else if (other) codes.add(other);
      else if (!HEAD.test(word)) unknown.push(word);
      before = "";
    }
    return { codes: [...codes], doubts, unknown };
  }

  // 存好後說明結果；有對不上的就請使用者確認。kept：舊版工具裡的持股，不能從這裡拿掉
  function report(name, { codes, doubts, unknown }, kept = []) {
    const count = codes.length + kept.length;
    const ask = doubts.map((item) => `${item.code} 是${item.name || "另一檔"}，你寫的是${item.wrote}（${item.other}），先照代號存，請確認是哪一檔。`).join("");
    const some = (list) => `${list.slice(0, 6).join("、")}${list.length > 6 ? ` 等 ${list.length} 個` : ""}`;
    return `${count ? `「${name}」存了 ${count} 檔。` : `「${name}」已清空。`}${kept.length ? `${some(kept)} 是舊版工具裡的持股，要到「作戰首頁」才能拿掉。` : ""}${ask}${unknown.length ? `沒有認出：${some(unknown)}。` : ""}`;
  }

  globalScope.TwStockOwnLists = { MINE, isMine, lookup, parse, report };
})(typeof globalThis !== "undefined" ? globalThis : self);
