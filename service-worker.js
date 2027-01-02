"use strict";

// 台股追蹤網頁版 service worker（v21）
// - 程式碼、樣式與頁面：network-first + 伺服器重新驗證（cache: "no-cache"，GitHub Pages 以 ETag 回 304），
//   新版第一次開啟就生效；網路 3.5 秒內沒回應或離線時才用快取，並在背景更新快取供下次使用。
//   （v20 以 stale-while-revalidate 讀程式碼，手機每次開啟都先跑上一版，新版要開兩次才生效。）
// - 內建 state 分片：stale-while-revalidate（版本綁定、體積大，先顯示再背景更新）。
// - 新首頁的資料檔 data/app/*：不經過快取；畫面自己會把上次整理好的結果存在 IndexedDB，離線時先顯示那一份。
// - 市場快照 data/live_market.json、snapshot-manifest 與跨站請求完全不經過 service worker 快取，避免舊報價被當成最新。
const CACHE_PREFIX = "twstock-pages";
const CACHE_VERSION = "v26.27-pwa-1";
const CACHE_NAME = `${CACHE_PREFIX}-${CACHE_VERSION}`;
const CODE_NETWORK_TIMEOUT_MS = 3500;
// v25：首頁是 app.html。它需要的檔案先存好；舊版工具大很多，打開過才留一份
const APP_SHELL_PATHS = [
  "app.html",
  "app_files/ui/stock_insight.css",
  "app_files/app/app.css",
  "app_files/app/chain_map.css",
  "app_files/cache_repository.js",
  "app_files/features/stock_insight.js",
  "app_files/tw_market_core.js",
  "app_files/features/stock_framework.js",
  "app_files/features/trade_plan.js",
  "app_files/features/market_risk.js",
  "app_files/features/method_principles.js",
  "app_files/features/long_method.js",
  "app_files/features/data_freshness.js",
  "app_files/features/market_events.js",
  "app_files/features/market_fundamentals.js",
  "app_files/features/flow_trend.js",
  "app_files/features/stock_groups.js",
  "app_files/features/stock_tags.js",
  "app_files/features/own_lists.js",
  "app_files/features/device_sync.js",
  "app_files/ui/viewport_settle.js",
  "app_files/ui/stock_insight_renderer.js",
  "app_files/app/web_feed.js",
  "app_files/app/relay_client.js",
  "app_files/app/web_env.js",
  "app_files/app/live_env.js",
  "app_files/stock_insight_controller.js",
  "app_files/app/market_flow.js",
  "app_files/app/live_source.js",
  "app_files/app/method_view.js",
  "app_files/app/framework_view.js",
  "app_files/app/app_views.js",
  "app_files/app/tag_view.js",
  "app_files/app/chain_map.js",
  "app_files/app/pick_view.js",
  "app_files/app/app.js",
  "app_files/app/device_page.js"
];
const CODE_SHELL_PATHS = [
  "main.html?mode=web",
  "app_files/request_broker.js",
  "app_files/source_fallbacks.js",
  "app_files/source_adapters.js",
  "app_files/sources/market_data_normalizers.js",
  "app_files/sources/chip_data_normalizers.js",
  "app_files/sources/fundamental_data_normalizers.js",
  "app_files/sources/macro_data_normalizers.js",
  "app_files/web_adapter.js",
  "app_files/theme_regime.js",
  "app_files/performance_diagnostics.js",
  "app_files/update_reliability.js",
  "app_files/core/source_catalog.js",
  "app_files/core/kline_snapshot_codec.js",
  "app_files/core/after_close_protocol.js",
  "app_files/features/decision_safety.js",
  "app_files/features/holdings_import.js",
  "app_files/features/trader_workspace.js",
  "app_files/store/trader_workspace_selectors.js",
  "app_files/ui/trader_workspace_renderer.js",
  "app_files/store/technical_workspace_selectors.js",
  "app_files/ui/technical_workspace_renderer.js",
  "app_files/store/discovery_workspace_selectors.js",
  "app_files/ui/discovery_workspace_renderer.js",
  "app_files/ui/trader_workspace.css",
  "app_files/ui/app_shell.css",
  "app_files/perf_worker.js",
  "app_files/main.js",
  "app_files/live_sync.js"
];
const DATA_SHELL_PATHS = [
  "data/state_seed_manifest.json",
  "data/state_bootstrap.json",
  "data/state_equity_core.json"
];
const REQUIRED_SHELL_PATHS = [...APP_SHELL_PATHS];
const OPTIONAL_WARM_CACHE_PATHS = [
  "./",
  "index.html",
  "web.html",
  "site.webmanifest",
  "assets/icons/app-icon-192.png",
  "assets/icons/apple-touch-icon.png",
  "app_files/changelog.html",
  "data/research_data.json",
  "data/podcast_digest.json",
  "data/youtube_market_lessons.json"
];
const ON_DEMAND_CACHE_PATHS = [
  "assets/icons/app-cover.png",
  "assets/icons/app-icon-512.png",
  "assets/icons/app-icon-maskable-512.png",
  "data/state_technical.json",
  "data/active_twETF_weekly_snapshots.json",
  "data/state_core.json",
  "data/state.json"
];
const OPTIONAL_CACHE_BATCH_SIZE = 3;

function scopedUrl(path) {
  return new URL(path, self.registration.scope).href;
}

const CACHEABLE_URLS = new Set([
  ...REQUIRED_SHELL_PATHS,
  ...CODE_SHELL_PATHS,
  ...DATA_SHELL_PATHS,
  ...OPTIONAL_WARM_CACHE_PATHS,
  ...ON_DEMAND_CACHE_PATHS
].map(scopedUrl));
const CODE_URLS = new Set([...APP_SHELL_PATHS, ...CODE_SHELL_PATHS, "index.html", "web.html", "app_files/changelog.html"].map(scopedUrl));

function mayCache(request) {
  try {
    return CACHEABLE_URLS.has(new URL(request.url).href);
  } catch (_) {
    return false;
  }
}

function isCodeRequest(request) {
  try {
    return CODE_URLS.has(new URL(request.url).href);
  } catch (_) {
    return false;
  }
}

function isSafeCacheResponse(response) {
  return Boolean(response && response.ok && response.type === "basic");
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      // 只有可啟動 App 的最小 shell 會阻擋安裝；大型選用資料改由逐檔容錯暖快取。
      for (const path of REQUIRED_SHELL_PATHS) {
        const request = new Request(scopedUrl(path), { cache: "reload", credentials: "same-origin" });
        const response = await fetch(request);
        if (!isSafeCacheResponse(response)) throw new Error(`Required shell cache failed: ${path} (${response.status})`);
        await cache.put(request, response.clone());
      }
      await self.skipWaiting();
    })
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys
          .filter((key) => key.startsWith(`${CACHE_PREFIX}-`) && key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

// 程式碼 / 頁面：先向伺服器重新驗證；逾時或離線才用快取（背景仍把新版寫入快取）
async function networkFirstWithTimeout(event, timeoutMs = CODE_NETWORK_TIMEOUT_MS) {
  const request = event.request;
  const cache = await caches.open(CACHE_NAME);
  const cacheAllowed = mayCache(request);
  const network = fetch(request.url, {
    method: "GET",
    cache: "no-cache",
    credentials: "same-origin",
    redirect: "follow"
  }).then(async (response) => {
    if (cacheAllowed && isSafeCacheResponse(response)) await cache.put(request, response.clone());
    return response;
  });
  event.waitUntil(network.then(() => undefined, () => undefined));
  const cached = cacheAllowed ? await cache.match(request) : null;
  if (!cached) {
    try {
      return await network;
    } catch (_) {
      const home = /\/main\.html$/.test(new URL(request.url).pathname) ? "main.html?mode=web" : "app.html";
      return (request.mode === "navigate" && (await cache.match(scopedUrl(home)))) || Response.error();
    }
  }
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  try {
    const winner = await Promise.race([network.catch(() => null), timeout]);
    return winner && winner.ok ? winner : cached;
  } finally {
    clearTimeout(timer);
  }
}

async function staleWhileRevalidate(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);
  const refresh = fetch(request)
    .then(async (response) => {
      if (isSafeCacheResponse(response)) await cache.put(request, response.clone());
      return response;
    })
    .catch(() => null);
  return cached || (await refresh) || Response.error();
}

async function warmOptionalCache() {
  const cache = await caches.open(CACHE_NAME);
  const results = [];
  for (let index = 0; index < OPTIONAL_WARM_CACHE_PATHS.length; index += OPTIONAL_CACHE_BATCH_SIZE) {
    const batch = OPTIONAL_WARM_CACHE_PATHS.slice(index, index + OPTIONAL_CACHE_BATCH_SIZE);
    const settled = await Promise.allSettled(batch.map(async (path) => {
      const request = new Request(scopedUrl(path), { cache: "reload", credentials: "same-origin" });
      const response = await fetch(request);
      if (!isSafeCacheResponse(response)) throw new Error(`HTTP ${response.status}`);
      await cache.put(request, response.clone());
      return path;
    }));
    settled.forEach((result, offset) => {
      results.push(result.status === "fulfilled"
        ? { path: batch[offset], ok: true }
        : { path: batch[offset], ok: false, error: String(result.reason?.message || result.reason || "cache failed").slice(0, 160) });
    });
  }
  const summary = {
    type: "TWSTOCK_OPTIONAL_CACHE_RESULT",
    cacheVersion: CACHE_VERSION,
    succeeded: results.filter((row) => row.ok).length,
    failed: results.filter((row) => !row.ok).length,
    deferredOnDemand: ON_DEMAND_CACHE_PATHS.length,
    failures: results.filter((row) => !row.ok)
  };
  const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  clients.forEach((client) => client.postMessage(summary));
  return summary;
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (request.mode === "navigate" || isCodeRequest(request)) {
    event.respondWith(networkFirstWithTimeout(event));
    return;
  }
  if (!mayCache(request)) return;
  event.respondWith(staleWhileRevalidate(request));
});

self.addEventListener("message", (event) => {
  if (event.data === "SKIP_WAITING" || event.data?.type === "SKIP_WAITING") {
    event.waitUntil(self.skipWaiting());
    return;
  }
  if (event.data?.type === "WARM_OPTIONAL_CACHE") {
    event.waitUntil(warmOptionalCache());
  }
});
