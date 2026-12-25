"use strict";

/*
 * Put the page back after iOS leaves it shifted
 * iOS 26 收起鍵盤或切換 App 後，整個畫面有時停在往上移的位置：上面的搜尋列不見、下方選單跑到中間（WebKit 297779、300523）。
 * 沒有在打字、也沒有放大時還有位移，就捲 1 像素再捲回來，讓系統重新定位。新版畫面與舊版工具共用。
 */
(function attachViewportSettle(globalScope) {
  const port = globalScope.visualViewport;
  if (!port) return;
  const root = document.documentElement;
  const MAX_TRIES = 3; // 系統沒反應就停手，不要一直捲
  let timer = 0;
  let tries = 0;

  function settle() {
    if (port.scale > 1.01 || document.activeElement?.matches("input, textarea, select")) return;
    const locked = getComputedStyle(root).overflowY === "hidden"; // 手機的新版畫面整頁不捲動，有任何捲動都不對
    if (port.offsetTop < 1 && !(locked && globalScope.scrollY > 0)) { tries = 0; return; }
    if (tries >= MAX_TRIES) return;
    tries += 1;
    const place = locked ? 0 : globalScope.scrollY;
    root.classList.add("settle");
    globalScope.scrollTo(0, place > 0 ? place - 1 : 1);
    globalScope.scrollTo(0, place);
    root.classList.remove("settle");
  }

  const soon = () => { clearTimeout(timer); timer = setTimeout(settle, 350); }; // 鍵盤收起的動畫約 0.3 秒
  const again = () => { tries = 0; soon(); };
  globalScope.addEventListener("focusout", again);
  globalScope.addEventListener("pageshow", again);
  document.addEventListener("visibilitychange", again);
  globalScope.addEventListener("scroll", soon, { passive: true });
  port.addEventListener("resize", soon);
  port.addEventListener("scroll", soon);
})(typeof globalThis !== "undefined" ? globalThis : self);
