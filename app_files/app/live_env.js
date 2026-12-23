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

function fetchText(url, options = {}) {
  return new Promise((resolve, reject) => {
    const limit = Math.max(2000, Number(options.timeoutMs) || 12000) + 2500;
    const timer = setTimeout(() => reject(new Error(`請求逾時：${new URL(url).hostname}`)), limit);
    chrome.runtime.sendMessage({ type: "fetch-text", url, priority: true, ...options }, (response) => {
      clearTimeout(timer);
      const failure = chrome.runtime.lastError;
      if (failure || !response?.ok) {
        reject(Object.assign(new Error(failure?.message || response?.error || "抓取失敗"), { status: Number(response?.status) || null }));
        return;
      }
      resolve(response.text);
    });
  });
}

// 離開頁面時，取消背景裡還在排隊、已沒有人接收的請求
window.addEventListener("pagehide", () => {
  chrome.runtime.sendMessage({ type: "page-closed" }, () => void chrome.runtime.lastError);
});
