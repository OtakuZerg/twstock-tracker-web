#!/usr/bin/env node
/*
 * Build the feed for the phone web app 產生手機版資料檔
 * 由公開網站的 GitHub 排程執行，只讀官方開放資料（清單在 app_files/app/web_feed.js）。
 * 抓不到時沿用上一份並保留原本的時間，不把舊資料標成新的。上櫃每日表一天一天累積，保留最近八個交易日。
 *
 * node scripts/build_app_feed.mjs --output data/app [--previous <網址或資料夾>] [--budget 秒數]
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import "../app_files/app/web_feed.js";

const Feed = globalThis.TwStockWebFeed;
const PUBLIC_FEED = "https://otakuzerg.github.io/twstock-tracker-web/data/app/";
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const KEEP_DAYS = 8;
const TTL = { market: HOUR, official: 12 * HOUR, events: HOUR, holders: 12 * HOUR, otc: HOUR };
const sleep = (time) => new Promise((resolve) => setTimeout(resolve, time));

export function parseArgs(argv) {
  const args = { output: "data/app", previous: PUBLIC_FEED, budget: 300 };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--output") args.output = argv[++index];
    else if (token === "--previous") args.previous = argv[++index];
    else if (token === "--budget") args.budget = Number(argv[++index]);
    else throw new Error(`Unknown argument: ${token}`);
  }
  return args;
}

const stop = (message) => Object.assign(new Error(message), { final: true });

// 每個網站排成一列、中間停頓，不同時猛抓；對方拒絕一次，這一輪就不再問
export function createReader({ fetchImpl = fetch, deadline = Infinity, wait = sleep, gap = 400 } = {}) {
  const lanes = new Map();
  const refused = new Set();
  return function read(url) {
    const host = new URL(url).hostname;
    const job = (lanes.get(host) || Promise.resolve()).then(async () => {
      if (refused.has(host)) throw stop("網站這次拒絕讀取，下次再試");
      const left = deadline - Date.now();
      if (left < 3000) throw stop("這次時間用完，下次接著抓");
      try {
        const response = await fetchImpl(url, { headers: { "User-Agent": "Mozilla/5.0 (compatible; twstock-feed)" }, redirect: "manual", signal: AbortSignal.timeout(Math.min(30000, left)) });
        if ([307, 403, 429].includes(response.status)) refused.add(host);
        if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
        return await response.text();
      } finally { await wait(gap); }
    });
    lanes.set(host, job.catch(() => null));
    return job;
  };
}

// 上一份不存在（第一次）才從頭開始；讀不到就整個停下，不能用空的蓋掉累積好的上櫃資料
export async function readPrevious(base, name, { fetchImpl = fetch, wait = sleep } = {}) {
  if (!/^https:/.test(base)) {
    const file = path.join(base, name);
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
  }
  let problem;
  for (let round = 0; round < 3; round += 1) {
    try {
      const response = await fetchImpl(new URL(name, base), { cache: "no-store", signal: AbortSignal.timeout(60000) });
      if (response.status === 404) return null;
      if (response.ok) return await response.json();
      problem = new Error(`HTTP ${response.status}`);
    } catch (error) { problem = error; }
    await wait(5000);
  }
  throw new Error(`讀不到上一份資料檔 ${name}：${problem?.message || problem}`);
}

export async function build(args, { now = Date.now, read = createReader({ deadline: Date.now() + args.budget * 1000 }) } = {}) {
  const previous = (await readPrevious(args.previous, "manifest.json")) || { packs: {} };
  const failures = [];
  const packs = {};
  const restore = async (id) => (previous.packs?.[id] ? (await readPrevious(args.previous, previous.packs[id].file))?.items || {} : {});
  // 櫃買不是一秒內回完，就是卡住不動：每次最多等 30 秒，失敗的排到隊伍最後，再試兩次
  const attempt = async (url, again = 2) => {
    try {
      const body = Feed.trim(url, await read(url));
      if (Feed.hasRows(url, body)) return body;
      failures.push(`${url}：空表`);
    } catch (error) {
      if (again && !error.final) return attempt(url, again - 1);
      failures.push(`${url}：${error?.message || error}`);
    }
    return null;
  };
  const loads = new Map();
  const load = (url) => { if (!loads.has(url)) loads.set(url, attempt(url)); return loads.get(url); };

  // 上櫃每日表錯過當天就補不回來，排在最前面
  const otcDue = now() - (previous.otcAt || 0) >= TTL.otc;
  if (otcDue) Object.values(Feed.OTC).forEach((table) => { load(table.from); });

  await Promise.all(Object.entries(Feed.PACKS).map(async ([id, urls]) => {
    const items = await restore(id);
    await Promise.all(urls.map(async (url) => {
      if (items[url] && now() - items[url].at < TTL[id]) return;
      const body = await load(url);
      if (body) items[url] = { at: now(), body };
    }));
    packs[id] = items;
  }));

  // 上櫃每日表：每張表各自看自己的日期歸檔，日期對不上就不會混在同一天
  const saved = Object.keys(previous.packs || {}).filter((id) => id.startsWith("otc-"));
  await Promise.all(saved.map(async (id) => { packs[id] = await restore(id); }));
  let otcAt = previous.otcAt || 0;
  if (otcDue) {
    let done = 0;
    for (const [kind, table] of Object.entries(Feed.OTC)) {
      const rows = await load(table.from);
      const key = Feed.rocKey(rows?.[0]?.Date);
      if (!/^20\d{6}$/.test(key)) continue;
      try {
        const id = `otc-${key}`;
        const body = Feed.otcTable(kind, rows);
        const kept = packs[id]?.[table.to(key)];
        // 法人表傍晚會修正：內容變了就換新，沒變就保留原本的時間
        packs[id] = { ...packs[id], [table.to(key)]: kept && JSON.stringify(kept.body) === JSON.stringify(body) ? kept : { at: now(), body } };
        done += 1;
      } catch (error) { failures.push(`${table.from}：${error?.message || error}`); }
    }
    if (done === Object.keys(Feed.OTC).length) otcAt = now(); // 有一張沒抓到，下一輪就再試，不等一小時
  }
  const days = Object.keys(packs).filter((id) => id.startsWith("otc-")).sort();
  days.slice(0, -KEEP_DAYS).forEach((id) => { delete packs[id]; });

  /* ---------- Write 寫檔 ---------- */

  fs.mkdirSync(args.output, { recursive: true });
  const written = {};
  Object.entries(packs).filter(([, items]) => Object.keys(items).length).forEach(([id, items]) => {
    const text = JSON.stringify({ schema: 1, items });
    const file = `${id}-${crypto.createHash("sha256").update(text).digest("hex").slice(0, 10)}.json`; // 檔名跟內容走，瀏覽器不會拿到舊檔
    writeAtomic(path.join(args.output, file), text);
    const times = Object.values(items).map((item) => item.at);
    written[id] = { file, oldest: Math.min(...times), newest: Math.max(...times), urls: Object.keys(items) };
  });
  writeAtomic(path.join(args.output, "manifest.json"), JSON.stringify({ schema: 1, generatedAt: now(), otcAt, packs: written, failures: failures.slice(0, 40) }));
  const keep = new Set(["manifest.json", ...Object.values(written).map((item) => item.file)]);
  fs.readdirSync(args.output).filter((name) => /\.json$/.test(name) && !keep.has(name)).forEach((name) => fs.unlinkSync(path.join(args.output, name))); // 這個資料夾只由本程式使用
  return { packs: Object.fromEntries(Object.entries(written).map(([id, item]) => [id, item.urls.length])), failures };
}

function writeAtomic(target, text) {
  fs.writeFileSync(`${target}.tmp`, text, "utf8");
  fs.renameSync(`${target}.tmp`, target);
}

if (path.resolve(process.argv[1] || "") === fileURLToPath(import.meta.url)) {
  build(parseArgs(process.argv.slice(2))).then((result) => { process.stdout.write(`${JSON.stringify(result, null, 2)}\n`); process.exit(0); }, (error) => { process.stderr.write(`${error?.stack || error}\n`); process.exit(1); });
}
