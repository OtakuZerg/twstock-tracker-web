"use strict";

/*
 * Live environment (v23)
 * 個股透視的抓取程式原本依賴 main.js 的幾個全域名稱；新畫面不載入 main.js（2.4 MB），在這裡補上最小版本。
 */
const STOCK_MAP = new Map();
const state = { activeTab: "", selectedCode: "", klines: {}, institutional: {}, valuations: {} };
const isPublishedWebRuntime = () => false;
const storeKlines = () => {};
const persistStateSilently = () => {};
const renderReport = () => {};
const switchTab = () => {};

// 斷線判斷：上次成功之後，已有兩個以上不同網站連不上，就是這台電腦沒網路，不是某個網站的問題
const TwStockNet = {
  lost: new Set(),
  gaps: 0, // 因為斷線而放棄的請求數，用來決定要不要補抓
  ok() { this.lost.clear(); },
  fail(host) { this.lost.add(host); },
  // 手機網頁版本來就有些網站不給讀，不能用連不上的數目判斷
  down() { return navigator.onLine === false || (!globalThis.TwStockWebEnv && this.lost.size >= 2); }
};
globalThis.TwStockNet = TwStockNet;

function sendFetch(url, options) {
  return new Promise((resolve, reject) => {
    const host = new URL(url).hostname;
    const limit = Math.max(2000, Number(options.timeoutMs) || 12000) + 2500 + (window.TwStockWebEnv && /^https:\/\/www\.twse\.com\.tw\//.test(url) ? 180000 : 0); // 手機上證交所要排隊，排隊的時間不算逾時
    const timer = setTimeout(() => reject(new Error(`請求逾時：${host}`)), limit);
    chrome.runtime.sendMessage({ type: "fetch-text", url, priority: true, ...options }, (response) => {
      clearTimeout(timer);
      const failure = chrome.runtime.lastError;
      if (failure || !response?.ok) {
        const status = Number(response?.status) || null;
        const message = failure?.message || response?.error || "抓取失敗";
        const network = !status && /failed to fetch|networkerror|load failed/i.test(message);
        if (network) TwStockNet.fail(host); else if (status) TwStockNet.ok();
        reject(Object.assign(new Error(network ? "連不上網站" : message), { status, network }));
        return;
      }
      TwStockNet.ok();
      resolve(response.text);
    });
  });
}

// 電腦剛喚醒或換網路時，前幾秒所有網站都會失敗：確認是斷線才等一下再試，單一網站連不上就照常回報
async function fetchText(url, options = {}) {
  for (const pause of [3000, 10000, 0]) {
    try {
      return await sendFetch(url, options);
    } catch (error) {
      if (error.network && !pause) TwStockNet.gaps += 1;
      if (!error.network || !pause) throw error;
      await new Promise((resolve) => setTimeout(resolve, 300)); // 等同時送出的其他請求也有結果
      if (!TwStockNet.down()) throw error;
      await new Promise((resolve) => setTimeout(resolve, pause));
    }
  }
  return "";
}

// 離開頁面時，取消背景裡還在排隊、已沒有人接收的請求
window.addEventListener("pagehide", () => {
  chrome.runtime.sendMessage({ type: "page-closed" }, () => void chrome.runtime.lastError);
});
