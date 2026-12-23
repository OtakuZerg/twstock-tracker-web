"use strict";

/*
 * Private relay client (v25)
 * 連到使用者自己帳號裡的中繼程式（relay_script.txt）。網址與密碼只存在本機。
 */
globalThis.TwStockRelay = (() => {
  const KEY = "twStockRelayV1";
  // 用純文字 POST，瀏覽器不會先送預檢請求（Google Apps Script 不回應預檢）
  async function ask(setting, message, timeoutMs = 25000) {
    let response;
    try {
      response = await fetch(setting.url, { method: "POST", credentials: "omit", referrerPolicy: "no-referrer", redirect: "follow", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify({ key: setting.key, ...message }), signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      throw new Error(error?.name === "TimeoutError" ? "中繼太久沒回應" : "連不到中繼，請檢查網址，以及部署時「誰可以存取」是不是選「所有人」");
    }
    let result;
    try { result = JSON.parse(await response.text()); } catch (_) { throw new Error("中繼的回應看不懂，請確認部署時「誰可以存取」選的是「所有人」"); }
    if (!result.ok) throw new Error(`中繼：${result.error || "沒有回應"}`);
    return result;
  }
  return { KEY, ask };
})();
