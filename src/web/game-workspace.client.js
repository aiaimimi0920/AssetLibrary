import { api, operationKey, withResponse } from "./api.client.js";
import {
  attachTroveHostBridge,
  inputControl,
  labeledControl,
  node,
  selectControl,
  sha256Hex,
} from "./game-bridge.client.js";

function normalizeRelativePath(file) {
  const raw = (file.webkitRelativePath || file.name || "").replaceAll("\\", "/");
  const parts = raw.split("/").filter(Boolean);
  return parts.length > 1 ? parts.slice(1).join("/") : parts[0] || "";
}

export function initGameWorkspace({ run, notice }) {
  const stage = document.getElementById("game-stage");
  if (!stage) return { reset() {}, controls() {} };

  let myGames = [];
  let selectedGame = null;
  let ownerVersions = [];
  let pendingReviews = [];
  let auditVersion = null;
  let auditTicket = null;
  let activeAuditSlice = null;
  let auditIframe = null;
  const verifiedSlices = new Set();

  const header = node("div", "", "wb-stage-header");
  const headText = node("div");
  headText.append(
    node("p", "第六步 · 分片游戏与爽点并排核验", "kicker"),
    Object.assign(node("h3", "分片游戏 1 GB 去重上传、爽点并排审核与上架"), { id: "game-heading" }),
  );
  const refreshAllBtn = Object.assign(node("button", "读取我的游戏与待审队列"), {
    type: "button",
    id: "refresh-games-workbench",
  });
  refreshAllBtn.dataset.protected = "";
  header.append(headText, refreshAllBtn);

  const grid = node("div", "", "wb-grid-2");
  const creatorPanel = node("article", "", "wb-panel");
  const creatorHead = node("div", "", "wb-panel-head");
  creatorHead.append(node("h4", "创作者：登记游戏与上传分片目录（自动 SHA-256 去重）"));

  const createGameForm = Object.assign(node("form", "", "wb-stack wb-divider-block"), {
    id: "game-create-form",
  });
  const slugInput = inputControl({
    maxlength: 64,
    required: true,
    placeholder: "sky-blade-bastion",
  });
  const orientSelect = selectControl([
    ["landscape", "横屏 16:9（Landscape）"],
    ["portrait", "竖屏 9:16（Portrait）"],
    ["adaptive", "自适应（Adaptive）"],
  ]);
  const createGrid = node("div", "", "wb-field-grid");
  createGrid.append(
    labeledControl("game-slug", "唯一标识 Slug", slugInput),
    labeledControl("game-orient", "标准画幅", orientSelect),
  );
  const titleInput = inputControl({
    maxlength: 120,
    required: true,
    placeholder: "例如：浮空刃城：机械龙战",
  });
  const summaryInput = inputControl({ maxlength: 240, placeholder: "说明核心玩法与爽点开局体验" });
  const createSubmit = Object.assign(node("button", "登记新游戏", "primary"), {
    type: "submit",
    id: "game-create-submit",
    disabled: true,
  });
  createSubmit.dataset.protected = "";
  createGameForm.append(
    createGrid,
    labeledControl("game-title", "游戏名称（最多 120 字）", titleInput),
    labeledControl("game-summary", "一句话卖点（最多 240 字）", summaryInput),
    createSubmit,
  );

  const gamesList = Object.assign(node("div", "", "rows"), { id: "my-games-list" });
  const bundleForm = Object.assign(node("form", "", "wb-stack wb-divider-block"), {
    id: "game-bundle-form",
  });
  const verLabelInput = inputControl({ maxlength: 64, required: true, value: "v1.0.0" });
  const dirInput = inputControl({
    type: "file",
    webkitdirectory: true,
    multiple: true,
    required: true,
  });
  const bundleGrid = node("div", "", "wb-field-grid");
  bundleGrid.append(
    labeledControl("game-ver-label", "版本标签", verLabelInput),
    labeledControl("game-dir-files", "选择含 trove.game.json 的游戏目录", dirInput),
  );
  const uploadSubmit = Object.assign(node("button", "校验清单、去重上传分块并提审", "primary"), {
    type: "submit",
    id: "game-upload-submit",
    disabled: true,
  });
  uploadSubmit.dataset.protected = "";
  bundleForm.append(bundleGrid, uploadSubmit);

  const ownerVersionsBox = Object.assign(node("div", "", "rows"), { id: "game-owner-versions" });
  creatorPanel.append(creatorHead, createGameForm, gamesList, bundleForm, ownerVersionsBox);

  const auditPanel = node("article", "", "wb-panel");
  const auditHead = node("div", "", "wb-panel-head");
  auditHead.append(node("h4", "独立审核：爽点短片 vs 第 1 秒实机并排核验台"));
  const queueBox = Object.assign(node("div", "", "rows"), { id: "game-review-queue" });
  const verifierBox = Object.assign(node("div", "", "wb-stack"), { id: "game-sbs-verifier" });
  const sliceTabBar = node("div", "", "toolbar");
  const sbsGrid = node("div", "", "wb-sbs-grid");

  const leftPane = node("div", "", "wb-sbs-pane");
  const auditVideo = Object.assign(document.createElement("video"), {
    id: "game-audit-video",
    className: "wb-sbs-media",
    controls: true,
    loop: true,
    muted: true,
    playsInline: true,
  });
  const auditTags = node("p", "从上方待办队列选择待审核游戏版本。", "muted");
  leftPane.append(node("p", "短片承诺画面与装备标签", "kicker"), auditVideo, auditTags);

  const rightPane = node("div", "", "wb-sbs-pane");
  const auditIframeWrap = node("div", "", "wb-sbs-iframe-wrap");
  const checkWrap = node("label", "", "wb-slice-check");
  const sliceCheckbox = Object.assign(document.createElement("input"), {
    type: "checkbox",
    id: "game-slice-verified-toggle",
    disabled: true,
  });
  checkWrap.append(sliceCheckbox, node("span", "确认第 1 秒直达该爽点场景且装备与标签完全一致"));
  rightPane.append(
    node("p", "不透明源沙箱实机（直达当前爽点 sliceId）", "kicker"),
    auditIframeWrap,
    checkWrap,
  );
  sbsGrid.append(leftPane, rightPane);

  const auditForm = Object.assign(node("form", "", "wb-stack"), { id: "game-review-form" });
  const decisionSelect = selectControl([
    ["approved", "批准上架（须核验全部爽点）"],
    ["rejected", "驳回整改（货不对板 / 植入违规）"],
  ]);
  const reasonInput = inputControl({
    maxlength: 500,
    required: true,
    placeholder: "记录爽点实测与装备核对结果…",
  });
  const auditGrid = node("div", "", "wb-field-grid");
  auditGrid.append(
    labeledControl("game-review-decision", "审核结论", decisionSelect),
    labeledControl("game-review-reason", "核验记录说明", reasonInput),
  );
  const reviewSubmit = Object.assign(node("button", "提交游戏爽点审核决定", "primary"), {
    type: "submit",
    id: "game-review-submit",
    disabled: true,
  });
  reviewSubmit.dataset.protected = "";
  auditForm.append(auditGrid, reviewSubmit);

  verifierBox.append(sliceTabBar, sbsGrid, auditForm);
  auditPanel.append(auditHead, queueBox, verifierBox);
  grid.append(creatorPanel, auditPanel);
  stage.append(header, grid);

  attachTroveHostBridge({
    getSession() {
      if (!auditIframe || !activeAuditSlice || !auditTicket) return null;
      return {
        iframe: auditIframe,
        gameId: auditVersion?.gameId || "",
        mode: "slice",
        sliceId: activeAuditSlice.id,
        title: activeAuditSlice.title,
        loadoutTags: activeAuditSlice.loadoutTags || [],
        presetPath: activeAuditSlice.presetPath,
        presetUrl: `${auditTicket.basePath}/${activeAuditSlice.presetPath}`,
        allowCloudSave: false,
      };
    },
  });

  function renderMyGames() {
    gamesList.replaceChildren();
    if (!myGames.length) {
      gamesList.append(node("p", "暂无已登记游戏；可先在上方登记。", "muted"));
      return;
    }
    for (const g of myGames) {
      const row = node("div", "", "row");
      const pubText = g.publication ? ` · 发布状态：${g.publication.state}` : " · 未发布";
      row.append(
        node("strong", `${g.title} (${g.slug})`),
        node("span", `rev ${g.revision}${pubText}`, "muted"),
      );
      const bar = node("div", "", "toolbar");
      const pickBtn = Object.assign(
        node("button", selectedGame?.id === g.id ? "当前选中" : "管理版本"),
        {
          type: "button",
        },
      );
      pickBtn.addEventListener("click", () =>
        run(async (signal) => {
          selectedGame = g;
          await loadOwnerVersions(signal, g.id);
        }, `已读取《${g.title}》版本列表。`),
      );
      bar.append(pickBtn);
      if (g.publication?.state === "published") {
        const unlistBtn = Object.assign(node("button", "立即下架", "danger"), { type: "button" });
        unlistBtn.addEventListener("click", () =>
          run(async (signal) => {
            const op = operationKey("game:unlist", {
              id: g.publication.id,
              rev: g.publication.revision,
            });
            await api(`/v1/game-publications/${g.publication.id}/unlist`, {
              method: "POST",
              key: op.key,
              body: { revision: g.publication.revision },
              signal,
            });
            await refreshWorkbench(signal);
          }, "游戏已下架，公开信息流与试玩流已即时切断。"),
        );
        bar.append(unlistBtn);
      }
      row.append(bar);
      gamesList.append(row);
    }
  }

  function renderOwnerVersions() {
    ownerVersionsBox.replaceChildren();
    if (!selectedGame) return;
    for (const v of ownerVersions) {
      const row = node("div", "", "row");
      row.append(
        node("strong", `${selectedGame.title} · ${v.label}`),
        node("span", `状态：${v.state} · ${v.fileCount} 文件 · ${v.totalBytes} B`, "muted"),
      );
      if (v.state === "approved" && v.publication?.state !== "published") {
        const pubBtn = Object.assign(node("button", "发布上架至 #games", "primary"), {
          type: "button",
        });
        pubBtn.addEventListener("click", () =>
          run(async (signal) => {
            const op = operationKey("game:publish", { id: v.id, rev: v.revision });
            await api(`/v1/game-versions/${v.id}/publish`, {
              method: "POST",
              key: op.key,
              body: { revision: v.revision },
              signal,
            });
            await refreshWorkbench(signal);
          }, `《${selectedGame.title}》${v.label} 已上架至 #games 游戏流！`),
        );
        row.append(pubBtn);
      }
      ownerVersionsBox.append(row);
    }
  }

  function renderSliceTabs() {
    sliceTabBar.replaceChildren();
    if (!auditVersion) return;
    for (const [idx, s] of (auditVersion.climaxSlices || []).entries()) {
      const btn = Object.assign(
        node("button", `${verifiedSlices.has(s.id) ? "✓ " : ""}爽点 ${idx + 1}：${s.title}`),
        {
          type: "button",
          className: activeAuditSlice?.id === s.id ? "primary" : "",
        },
      );
      btn.addEventListener("click", () => mountAuditSlice(s));
      sliceTabBar.append(btn);
    }
  }

  function mountAuditSlice(slice) {
    activeAuditSlice = slice;
    if (!auditTicket || !slice) return;
    auditVideo.setAttribute("src", `${auditTicket.basePath}/${slice.clipPath}`);
    auditVideo.play?.().catch(() => {});
    auditTags.textContent = `承诺装备标签：${(slice.loadoutTags || []).join(" · ")}`;
    sliceCheckbox.disabled = false;
    sliceCheckbox.checked = verifiedSlices.has(slice.id);

    const iframe = document.createElement("iframe");
    iframe.className = "wb-sbs-media";
    iframe.setAttribute("sandbox", "allow-scripts");
    iframe.setAttribute("title", `爽点实机核验：${slice.title}`);
    iframe.setAttribute(
      "src",
      `${auditTicket.entryUrl}?mode=slice&slice=${encodeURIComponent(slice.id)}`,
    );
    auditIframe = iframe;
    auditIframeWrap.replaceChildren(iframe);
    renderSliceTabs();
  }

  sliceCheckbox.addEventListener("change", () => {
    if (!activeAuditSlice) return;
    if (sliceCheckbox.checked) verifiedSlices.add(activeAuditSlice.id);
    else verifiedSlices.delete(activeAuditSlice.id);
    renderSliceTabs();
  });

  function renderReviewQueue() {
    queueBox.replaceChildren();
    if (!pendingReviews.length) {
      queueBox.append(node("p", "当前无待审他人分片游戏（owner 不可自审）。", "muted"));
      return;
    }
    for (const item of pendingReviews) {
      const row = node("div", "", "row");
      row.append(
        node("strong", `${item.title} · ${item.label}`),
        node("span", `${item.sliceCount} 个爽点切片 · ${item.totalBytes} B`, "muted"),
      );
      const inspectBtn = Object.assign(node("button", "启动并排核验", "primary"), {
        type: "button",
      });
      inspectBtn.addEventListener("click", () =>
        run(async (signal) => {
          verifiedSlices.clear();
          const [detail, ticket] = await Promise.all([
            api(`/v1/game-versions/${item.id}`, { signal }),
            api(`/v1/game-versions/${item.id}/preview-tickets`, { method: "POST", signal }),
          ]);
          auditVersion = detail;
          auditTicket = ticket;
          mountAuditSlice(detail.climaxSlices[0]);
        }, `已为《${item.title}》签发短期隔离预览票据，请逐个核验爽点切片。`),
      );
      row.append(inspectBtn);
      queueBox.append(row);
    }
  }

  async function loadOwnerVersions(signal, gameId) {
    const page = await api(`/v1/games/${gameId}/versions`, { signal });
    ownerVersions = page.items || [];
    renderMyGames();
    renderOwnerVersions();
  }

  async function refreshWorkbench(signal) {
    const [mine, reviews] = await Promise.all([
      api("/v1/me/games", { signal }),
      api("/v1/game-reviews", { signal }).catch(() => ({ items: [] })),
    ]);
    myGames = mine.items || [];
    pendingReviews = reviews.items || [];
    selectedGame =
      (selectedGame && myGames.find((g) => g.id === selectedGame.id)) || myGames[0] || null;
    ownerVersions = selectedGame
      ? (await api(`/v1/games/${selectedGame.id}/versions`, { signal })).items || []
      : [];
    renderMyGames();
    renderOwnerVersions();
    renderReviewQueue();
  }

  refreshAllBtn.addEventListener("click", () =>
    run((signal) => refreshWorkbench(signal), "已同步分片游戏与爽点待审队列。"),
  );

  createGameForm.addEventListener("submit", (e) => {
    e.preventDefault();
    run(async (signal) => {
      const body = {
        slug: slugInput.value.trim(),
        title: titleInput.value.trim(),
        summary: summaryInput.value.trim(),
        orientation: orientSelect.value,
        controls: ["touch", "keyboard", "mouse"],
      };
      const op = operationKey("game:create", body);
      selectedGame = await api("/v1/games", { method: "POST", key: op.key, body, signal });
      await refreshWorkbench(signal);
    }, "新游戏已登记，现在可选择目录上传分片包。");
  });

  bundleForm.addEventListener("submit", (e) => {
    e.preventDefault();
    run(async (signal) => {
      if (!selectedGame) throw new Error("请先登记或选择一款游戏");
      let manifest = null;
      const fileEntries = [];
      const blobMap = new Map();
      for (const f of [...(dirInput.files || [])]) {
        const rel = normalizeRelativePath(f);
        if (!rel || rel.startsWith(".")) continue;
        const buf = await f.arrayBuffer();
        if (rel === "trove.game.json") {
          manifest = JSON.parse(new TextDecoder().decode(buf));
          continue;
        }
        const hash = await sha256Hex(buf);
        fileEntries.push({ path: rel, sha256: hash, size: buf.byteLength });
        blobMap.set(hash, new Uint8Array(buf));
      }
      if (!manifest) throw new Error("所选目录缺少 trove.game.json");
      const label = verLabelInput.value.trim();
      const createOp = operationKey("game:ver", { id: selectedGame.id, label });
      const ver = await api(`/v1/games/${selectedGame.id}/versions`, {
        method: "POST",
        key: createOp.key,
        body: { label, gameRevision: selectedGame.revision, manifest, files: fileEntries },
        signal,
      });
      for (const missing of ver.missingBlobs || []) {
        notice(`正在上传差量分块 ${missing.samplePath}（${missing.size} B）…`);
        await withResponse(
          `/v1/games/${selectedGame.id}/versions/${ver.id}/blobs/${missing.sha256}`,
          { method: "PUT", raw: true, body: blobMap.get(missing.sha256), signal },
          (res) => res.json(),
        );
      }
      const subOp = operationKey("game:submit", { id: ver.id, rev: ver.revision });
      await api(`/v1/games/${selectedGame.id}/versions/${ver.id}/submit`, {
        method: "POST",
        key: subOp.key,
        body: { revision: ver.revision },
        signal,
      });
      await refreshWorkbench(signal);
    }, "分片包已通过差量去重上传并进入爽点独立审核队列！");
  });

  auditForm.addEventListener("submit", (e) => {
    e.preventDefault();
    run(async (signal) => {
      if (!auditVersion) throw new Error("请先从队列启动一款待审核版本");
      const body = {
        revision: auditVersion.revision,
        decision: decisionSelect.value,
        reason: reasonInput.value.trim(),
        verifiedSliceIds: [...verifiedSlices],
      };
      const op = operationKey("game:review", { id: auditVersion.id, ...body });
      await api(`/v1/game-versions/${auditVersion.id}/review`, {
        method: "POST",
        key: op.key,
        body,
        signal,
      });
      auditVersion = null;
      auditTicket = null;
      activeAuditSlice = null;
      verifiedSlices.clear();
      auditIframeWrap.replaceChildren();
      sliceTabBar.replaceChildren();
      await refreshWorkbench(signal);
    }, "游戏爽点审核决定已记录！");
  });

  return {
    reset() {
      myGames = [];
      selectedGame = null;
      ownerVersions = [];
      pendingReviews = [];
      auditVersion = null;
      auditTicket = null;
      activeAuditSlice = null;
      verifiedSlices.clear();
      gamesList.replaceChildren();
      ownerVersionsBox.replaceChildren();
      queueBox.replaceChildren();
      sliceTabBar.replaceChildren();
      auditIframeWrap.replaceChildren();
      auditVideo.removeAttribute?.("src");
    },
    controls(busy, isConnected) {
      for (const el of stage.querySelectorAll("input,select,button")) {
        el.disabled =
          el === sliceCheckbox ? busy || !isConnected || !activeAuditSlice : busy || !isConnected;
      }
    },
  };
}
