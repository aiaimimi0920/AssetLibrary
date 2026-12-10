import { api, connected } from "./api.client.js";
import { attachTroveHostBridge, buildClipDeck, formatBytes, node } from "./game-bridge.client.js";

export function initGameFeed({ element, status, getView }) {
  const root = element("game-feed");
  let items = [];
  let nextAfter = null;
  let activeFilters = {};
  let orientationFilter = "";
  let gameIndex = 0;
  let clipIndex = 0;
  let playing = false;
  let activeMode = "slice";
  let capsuleExpanded = false;
  let activeIframe = null;
  let prewarmController = null;
  let prewarmTimer = 0;

  const header = node("div", "", "gf-header-strip");
  const headerCopy = node("div");
  headerCopy.append(
    node("p", "实机短片流 · 爽点直达秒开", "kicker"),
    Object.assign(node("h1", "刷一下，换个游戏"), { id: "store-game-feed-title" }),
    node(
      "p",
      "上下切换游戏，左右切换概览与爽点短片；点击「秒玩此爽点」跳过菜单第 1 秒满配开玩。",
      "muted",
    ),
  );
  const headerActions = node("div", "", "gf-header-actions");
  const orientTabs = node("div", "", "gf-orient-tabs");
  const orientButtons = new Map();
  for (const [val, label] of [
    ["", "全部画幅"],
    ["landscape", "横屏力作"],
    ["portrait", "竖屏单手"],
  ]) {
    const btn = node("button", label);
    btn.type = "button";
    btn.setAttribute("aria-pressed", String(val === ""));
    btn.addEventListener("click", () => {
      if (orientationFilter === val) return;
      orientationFilter = val;
      for (const [k, b] of orientButtons) b.setAttribute("aria-pressed", String(k === val));
      void reloadFeed();
    });
    orientButtons.set(val, btn);
    orientTabs.append(btn);
  }
  const refreshBtn = Object.assign(node("button", "刷新游戏流"), {
    type: "button",
    id: "store-game-refresh",
  });
  headerActions.append(orientTabs, refreshBtn);
  header.append(headerCopy, headerActions);

  const emptyBox = Object.assign(node("div", "", "store-empty"), {
    id: "store-game-empty",
    hidden: true,
  });
  emptyBox.append(
    node("h3", "当前暂无已上架的分片秒玩游戏"),
    node(
      "p",
      "创作者可在管理工作台（/workspace）上传含爽点切片的分片游戏包并经并排审核上架。",
      "muted",
    ),
  );

  const deck = node("div", "", "gf-deck");
  const viewport = Object.assign(node("div", "", "gf-viewport"), { id: "store-game-viewport" });
  const video = Object.assign(document.createElement("video"), {
    className: "gf-video",
    id: "store-game-video",
    muted: true,
    loop: true,
    playsInline: true,
    autoplay: true,
  });
  const iframeHost = Object.assign(node("div", "", "gf-iframe-host"), { hidden: true });
  const overlay = node("div", "", "gf-feed-overlay");
  const topBar = node("div", "", "gf-top-bar");
  const clipPills = node("div", "", "gf-clip-pills");
  const counterBadge = node("span", "0 / 0", "gf-counter-badge");
  topBar.append(clipPills, counterBadge);

  const bottomBar = node("div", "", "gf-bottom-bar");
  const loadoutBox = node("div", "", "gf-loadout-box");
  const ctaRow = node("div", "", "gf-cta-row");
  const ctaLeft = node("div", "", "toolbar");
  const playSliceBtn = Object.assign(node("button", "▶ 秒玩此爽点", "gf-play-btn"), {
    type: "button",
    id: "store-game-play-slice",
  });
  const playFullBtn = Object.assign(node("button", "从头完整玩", "gf-secondary-btn"), {
    type: "button",
    id: "store-game-play-full",
  });
  ctaLeft.append(playSliceBtn, playFullBtn);

  const clipStepBar = node("div", "", "toolbar");
  const prevClipBtn = Object.assign(node("button", "← 上一段", "gf-secondary-btn"), {
    type: "button",
  });
  const nextClipBtn = Object.assign(node("button", "下一段 →", "gf-secondary-btn"), {
    type: "button",
  });
  clipStepBar.append(prevClipBtn, nextClipBtn);
  ctaRow.append(ctaLeft, clipStepBar);
  bottomBar.append(loadoutBox, ctaRow);
  overlay.append(topBar, bottomBar);

  const capsule = Object.assign(node("div", "", "gf-edge-capsule"), {
    id: "store-game-capsule",
    hidden: true,
  });
  const capToggleBtn = Object.assign(node("button", "‹ 爽点流", "gf-cap-exit"), {
    type: "button",
    id: "store-game-exit",
  });
  const capNextBtn = Object.assign(node("button", "下一款 ↓"), {
    type: "button",
    id: "store-game-next-in-play",
  });
  const capFullBtn = Object.assign(node("button", "从头完整玩"), {
    type: "button",
    id: "store-game-restart-full",
  });
  const capFoldBtn = Object.assign(node("button", "⋯"), {
    type: "button",
    title: "展开或收起胶囊菜单",
  });
  capsule.append(capToggleBtn, capNextBtn, capFullBtn, capFoldBtn);
  viewport.append(video, overlay, iframeHost, capsule);

  const rail = node("aside", "", "gf-rail");
  const railTop = node("div");
  const railTitle = Object.assign(node("h2", ""), { id: "store-game-title" });
  const railSummary = node("p", "", "muted");
  const metaGrid = node("div", "", "gf-meta-grid");
  const saveHint = Object.assign(node("p", "", "muted"), { id: "store-game-save-status" });
  railTop.append(node("p", "当前游戏档案", "kicker"), railTitle, railSummary, metaGrid, saveHint);

  const railNav = node("div", "", "gf-nav-cluster");
  const prevGameBtn = Object.assign(node("button", "↑ 上一款游戏"), {
    type: "button",
    id: "store-game-prev",
  });
  const nextGameBtn = Object.assign(node("button", "↓ 下一款游戏"), {
    type: "button",
    id: "store-game-next",
  });
  railNav.append(prevGameBtn, nextGameBtn);
  rail.append(railTop, railNav);
  deck.append(viewport, rail);
  if (root) root.append(header, emptyBox, deck);

  const currentItem = () => items[gameIndex] || null;

  const bridge = attachTroveHostBridge({
    getSession() {
      const item = currentItem();
      if (!playing || !activeIframe || !item) return null;
      const clips = buildClipDeck(item);
      const clip = clips[clipIndex] || clips[0];
      return {
        iframe: activeIframe,
        gameId: item.gameId,
        mode: activeMode,
        sliceId: clip.sliceId,
        title: clip.title,
        loadoutTags: clip.loadoutTags,
        presetPath: clip.presetPath,
        presetUrl: clip.presetUrl,
        allowCloudSave: true,
      };
    },
    onReady() {
      const item = currentItem();
      if (viewport.dataset) viewport.dataset.ready = "true";
      video.pause?.();
      activeIframe?.focus?.();
      if (item) status(`《${item.title}》首帧已就绪（0 黑屏切换，后台预取已冻结）。`, "success");
    },
    onSaveSynced(slot, rev) {
      saveHint.textContent = `云存档槽「${slot}」已同步（rev ${rev}）。`;
    },
  });

  function stopPrewarm() {
    clearTimeout(prewarmTimer);
    prewarmController?.abort();
    prewarmController = null;
  }

  function destroyActiveGame() {
    playing = false;
    capsuleExpanded = false;
    if (viewport.dataset) {
      delete viewport.dataset.playing;
      delete viewport.dataset.ready;
    }
    capsule.hidden = true;
    iframeHost.hidden = true;
    activeIframe?.setAttribute("src", "about:blank");
    iframeHost.replaceChildren();
    activeIframe = null;
  }

  function schedulePrewarm(item, clip) {
    stopPrewarm();
    if (typeof globalThis.HTMLVideoElement === "undefined" || !item || !clip) return;
    prewarmTimer = setTimeout(() => {
      if (playing || getView() !== "games") return;
      const ctrl = new AbortController();
      prewarmController = ctrl;
      const base = `/v1/games/play/${item.publicationId}`;
      const urls = new Set([
        item.entryUrl,
        ...(item.bootFiles || []).map((p) => `${base}/${p}`),
        ...(clip.preloadFiles || []).map((p) => `${base}/${p}`),
      ]);
      for (const u of urls) fetch(u, { signal: ctrl.signal, credentials: "omit" }).catch(() => {});
    }, 260);
  }

  function paintCurrentCard() {
    const item = currentItem();
    if (!item) {
      destroyActiveGame();
      stopPrewarm();
      video.pause?.();
      video.removeAttribute?.("src");
      video.load?.();
      deck.hidden = true;
      emptyBox.hidden = false;
      return;
    }
    deck.hidden = false;
    emptyBox.hidden = true;
    const clips = buildClipDeck(item);
    if (clipIndex >= clips.length) clipIndex = 0;
    const clip = clips[clipIndex];
    if (viewport.dataset) viewport.dataset.orientation = item.orientation || "landscape";

    counterBadge.textContent = `游戏 ${gameIndex + 1}/${items.length} · 片段 ${clipIndex + 1}/${clips.length}`;
    clipPills.replaceChildren();
    for (const [idx, c] of clips.entries()) {
      const pill = node(
        "button",
        c.kind === "overview" ? "概览短片" : `爽点 ${c.ordinal} · ${c.title}`,
        "gf-clip-pill",
      );
      pill.type = "button";
      pill.setAttribute("aria-pressed", String(idx === clipIndex));
      pill.addEventListener("click", () => {
        if (playing) return;
        clipIndex = idx;
        paintCurrentCard();
      });
      clipPills.append(pill);
    }

    loadoutBox.replaceChildren(
      node("span", clip.kind === "overview" ? "首推爽点直达" : "进入即得", "gf-loadout-kicker"),
    );
    for (const tag of clip.loadoutTags) loadoutBox.append(node("span", tag, "gf-loadout-tag"));

    playSliceBtn.textContent =
      clip.kind === "overview"
        ? "▶ 秒玩首推爽点"
        : `▶ 秒玩此爽点（${formatBytes(clip.preloadBytes)}）`;
    prevClipBtn.disabled = clipIndex === 0;
    nextClipBtn.disabled = clipIndex + 1 >= clips.length;
    prevGameBtn.disabled = gameIndex === 0;
    nextGameBtn.disabled = gameIndex + 1 >= items.length && !nextAfter;

    railTitle.textContent = item.title;
    railSummary.textContent = item.summary || "支持爽点切片秒开与跨端云存档。";
    metaGrid.replaceChildren();
    for (const [k, v] of [
      ["版本", item.label],
      ["画幅", item.orientation === "portrait" ? "竖屏 9:16" : "横屏 16:9"],
      ["首跳预热", formatBytes(clip.preloadBytes)],
      ["整包体量", formatBytes(item.totalBytes)],
    ]) {
      const cell = node("div", "", "gf-meta-cell");
      cell.append(node("span", k, "muted"), node("strong", v));
      metaGrid.append(cell);
    }
    saveHint.textContent = connected()
      ? "云存档已就绪：游戏内保存将永久同步至当前账号。"
      : "访客试玩模式：当前页内存可暂存进度，登录后跨五端永久云同步。";

    if (!playing) {
      if (video.getAttribute?.("src") !== clip.clipUrl) video.setAttribute("src", clip.clipUrl);
      video.play?.().catch(() => {});
      schedulePrewarm(item, clip);
    }
  }

  function launchGame(mode) {
    const item = currentItem();
    if (!item) return;
    const clips = buildClipDeck(item);
    const clip = clips[clipIndex] || clips[0];
    stopPrewarm();
    destroyActiveGame();
    playing = true;
    activeMode = mode;
    capsuleExpanded = true;
    capNextBtn.hidden = false;
    capFullBtn.hidden = false;
    if (viewport.dataset) viewport.dataset.playing = "true";
    capsule.hidden = false;
    iframeHost.hidden = false;

    const iframe = document.createElement("iframe");
    iframe.setAttribute("sandbox", "allow-scripts");
    iframe.setAttribute("allow", "autoplay; fullscreen; gamepad");
    iframe.setAttribute("title", `${item.title} 运行沙箱`);
    const sep = item.entryUrl.includes("?") ? "&" : "?";
    iframe.setAttribute(
      "src",
      `${item.entryUrl}${sep}mode=${encodeURIComponent(mode)}&slice=${encodeURIComponent(clip.sliceId)}`,
    );
    activeIframe = iframe;
    iframeHost.replaceChildren(iframe);
    status(
      mode === "full"
        ? `正在启动《${item.title}》完整战役…`
        : `正在直达爽点「${clip.title}」并注入承诺装备…`,
    );
  }

  capFoldBtn.addEventListener("click", () => {
    capsuleExpanded = !capsuleExpanded;
    capNextBtn.hidden = !capsuleExpanded;
    capFullBtn.hidden = !capsuleExpanded;
  });
  capToggleBtn.addEventListener("click", () => {
    destroyActiveGame();
    paintCurrentCard();
    status("已退回实机短片流，已释放运行沙箱并恢复手势切换。");
  });
  capNextBtn.addEventListener("click", () => {
    destroyActiveGame();
    void stepGame(1);
  });
  capFullBtn.addEventListener("click", () => launchGame("full"));
  playSliceBtn.addEventListener("click", () => launchGame("slice"));
  playFullBtn.addEventListener("click", () => launchGame("full"));

  prevClipBtn.addEventListener("click", () => {
    if (!playing && clipIndex > 0) {
      clipIndex -= 1;
      paintCurrentCard();
    }
  });
  nextClipBtn.addEventListener("click", () => {
    const item = currentItem();
    if (!playing && item && clipIndex + 1 < buildClipDeck(item).length) {
      clipIndex += 1;
      paintCurrentCard();
    }
  });

  async function stepGame(delta) {
    const target = gameIndex + delta;
    if (target < 0) return;
    if (target >= items.length && nextAfter) await fetchPage(undefined, nextAfter, true);
    if (target < items.length) {
      destroyActiveGame();
      gameIndex = target;
      clipIndex = items[gameIndex]?.overviewClip ? 1 : 0;
      paintCurrentCard();
    }
  }

  prevGameBtn.addEventListener("click", () => void stepGame(-1));
  nextGameBtn.addEventListener("click", () => void stepGame(1));
  refreshBtn.addEventListener("click", () => void reloadFeed());

  let wheelLockedUntil = 0;
  viewport.addEventListener(
    "wheel",
    (e) => {
      if (playing || Math.abs(e.deltaY) < 28) return;
      e.preventDefault();
      const now = Date.now();
      if (now < wheelLockedUntil) return;
      wheelLockedUntil = now + 420;
      void stepGame(e.deltaY > 0 ? 1 : -1);
    },
    { passive: false },
  );

  let touchStart = null;
  viewport.addEventListener("pointerdown", (e) => {
    if (playing || e.target.closest?.("button")) return;
    touchStart = { x: e.clientX, y: e.clientY };
  });
  viewport.addEventListener("pointerup", (e) => {
    if (playing || !touchStart) return;
    const dx = e.clientX - touchStart.x;
    const dy = e.clientY - touchStart.y;
    touchStart = null;
    if (Math.abs(dy) > 48 && Math.abs(dy) > Math.abs(dx)) void stepGame(dy < 0 ? 1 : -1);
    else if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy)) {
      const item = currentItem();
      if (!item) return;
      const next = clipIndex + (dx < 0 ? 1 : -1);
      if (next >= 0 && next < buildClipDeck(item).length) {
        clipIndex = next;
        paintCurrentCard();
      }
    }
  });

  window.addEventListener?.("keydown", (e) => {
    if (getView() !== "games" || playing || e.target?.matches?.("input,textarea,select")) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      void stepGame(1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      void stepGame(-1);
    } else if (e.key === "ArrowLeft") prevClipBtn.click();
    else if (e.key === "ArrowRight") nextClipBtn.click();
  });

  async function fetchPage(signal, after = "", append = false, reload = false) {
    const params = new URLSearchParams({ limit: "10" });
    if (orientationFilter) params.set("orientation", orientationFilter);
    if (after) params.set("after", after);
    const page = await api(`/v1/games/feed?${params}`, { signal, publicRead: true, reload });
    const valid = (page.items || []).filter(
      (entry) => Array.isArray(entry?.climaxSlices) && entry.climaxSlices.length > 0,
    );
    items = append ? [...items, ...valid] : valid;
    nextAfter = page.nextAfter || null;
    if (!append) {
      gameIndex = 0;
      clipIndex = items[0]?.overviewClip ? 1 : 0;
    }
    paintCurrentCard();
    status(
      items.length
        ? `游戏流已就绪（共 ${items.length} 款可秒玩分片游戏）`
        : "当前暂无已上架的分片秒玩游戏。",
    );
  }

  async function reloadFeed() {
    try {
      await load(undefined, true, activeFilters);
    } catch (err) {
      status(`读取游戏流失败：${err.message}`, "error");
    }
  }

  async function load(signal, reload = false, filters = {}) {
    destroyActiveGame();
    activeFilters = filters;
    const sharedRoute = !!(filters.publication || filters.invalidShare);
    for (const button of orientButtons.values()) button.disabled = sharedRoute;
    if (!sharedRoute) {
      await fetchPage(signal, "", false, reload);
      return;
    }
    items = [];
    nextAfter = null;
    paintCurrentCard();
    if (filters.invalidShare) throw new Error("游戏分享链接无效");
    const shared = await api(`/v1/games/feed/${encodeURIComponent(filters.publication)}`, {
      signal,
      publicRead: true,
      reload,
    });
    signal?.throwIfAborted();
    if (activeFilters !== filters || getView() !== "games") return;
    const selected = buildClipDeck(shared).findIndex((clip) =>
      filters.slice === "~overview"
        ? clip.kind === "overview"
        : clip.kind === "slice" && clip.sliceId === (filters.slice || shared.defaultSliceId),
    );
    if (selected < 0) throw new Error("该分享片段已不可用");
    items = [shared];
    gameIndex = 0;
    clipIndex = selected;
    paintCurrentCard();
    status(filters.slice ? "已打开分享片段，可直接秒玩。" : "已打开作品，可直接秒玩。");
  }

  return {
    load,
    leave() {
      stopPrewarm();
      destroyActiveGame();
      video.pause?.();
    },
    resetIdentity() {
      bridge.clearSaves();
      if (getView() === "games") paintCurrentCard();
    },
  };
}
