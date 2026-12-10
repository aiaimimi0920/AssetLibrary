import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { inspectMp4BufferDurationMs, packGameDirectory } from "../scripts/pack-game.mjs";
import { fixture } from "./fixture.mjs";
import { reviewerConfig } from "./version-fixture.mjs";

function syntheticMp4(durationMs, timescale = 1000) {
  const ftyp = Buffer.alloc(20);
  ftyp.writeUInt32BE(20, 0);
  ftyp.write("ftypisom", 4, "ascii");
  ftyp.writeUInt32BE(0, 12);
  ftyp.write("isom", 16, "ascii");

  const mdat = Buffer.alloc(24);
  mdat.writeUInt32BE(24, 0);
  mdat.write("mdat", 4, "ascii");

  const mvhdPayload = Buffer.alloc(100);
  mvhdPayload[0] = 0; // version 0
  mvhdPayload.writeUInt32BE(timescale, 12);
  mvhdPayload.writeUInt32BE(Math.round((durationMs * timescale) / 1000), 16);

  const mvhd = Buffer.alloc(8 + mvhdPayload.length);
  mvhd.writeUInt32BE(mvhd.length, 0);
  mvhd.write("mvhd", 4, "ascii");
  mvhdPayload.copy(mvhd, 8);

  const moov = Buffer.alloc(8 + mvhd.length);
  moov.writeUInt32BE(moov.length, 0);
  moov.write("moov", 4, "ascii");
  mvhd.copy(moov, 8);

  return Buffer.concat([ftyp, mdat, moov]);
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function buildTestGameBlobs({ secondSlice = true, clipDurationMs = 12_000, extraCode = "" } = {}) {
  const html = Buffer.from("<!doctype html><script src='./game.js'></script>");
  const js = Buffer.from(`console.log('ready');${extraCode}`);
  const preset1 = Buffer.from(JSON.stringify({ weapon: "dual-thunder" }));
  const preset2 = Buffer.from(JSON.stringify({ weapon: "quad-drones" }));
  const clipOverview = syntheticMp4(12_000);
  const clip1 = syntheticMp4(clipDurationMs);
  const clip2 = syntheticMp4(11_500);

  const rawMap = new Map([
    ["index.html", html],
    ["game.js", js],
    ["clips/overview.mp4", clipOverview],
    ["clips/slice-1.mp4", clip1],
    ["slices/slice-1.json", preset1],
  ]);
  if (secondSlice) {
    rawMap.set("clips/slice-2.mp4", clip2);
    rawMap.set("slices/slice-2.json", preset2);
  }

  const files = [];
  const bySha = new Map();
  for (const [p, buf] of rawMap) {
    const hash = sha256(buf);
    files.push({ path: p, sha256: hash, size: buf.length });
    bySha.set(hash, buf);
  }

  const climaxSlices = [
    {
      id: "boss-thunder",
      title: "狂暴机械龙 · 雷鸣双刀",
      loadoutTags: ["传说雷鸣双刀", "无限瞬步芯片"],
      clipPath: "clips/slice-1.mp4",
      durationMs: Math.min(15_000, Math.max(10_000, clipDurationMs)),
      preloadFiles: ["slices/slice-1.json"],
      presetPath: "slices/slice-1.json",
    },
  ];
  if (secondSlice) {
    climaxSlices.push({
      id: "siege-drones",
      title: "防空甲板 · 四联浮游炮",
      loadoutTags: ["四联激光浮游炮", "时间缓速力场"],
      clipPath: "clips/slice-2.mp4",
      durationMs: 11_500,
      preloadFiles: ["slices/slice-2.json"],
      presetPath: "slices/slice-2.json",
    });
  }

  const manifest = {
    schemaVersion: 1,
    slug: "sky-blade-test",
    title: "浮空刃城测试版",
    summary: "爽点直达双切片验证",
    orientation: "landscape",
    controls: ["touch", "keyboard"],
    entry: "index.html",
    bootFiles: ["index.html", "game.js"],
    overviewClip: {
      title: "世界观概览",
      clipPath: "clips/overview.mp4",
      durationMs: 12_000,
    },
    climaxSlices,
  };

  return { manifest, files, bySha };
}

async function putBlob(f, gameId, verId, hash, bytes, principal = "user:alice") {
  const token = await f.token(principal);
  const res = await f.mf.dispatchFetch(
    `http://localhost/v1/games/${gameId}/versions/${verId}/blobs/${hash}`,
    {
      method: "PUT",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/octet-stream",
        "content-length": String(bytes.length),
      },
      body: bytes,
    },
  );
  return { status: res.status, body: await res.json() };
}

test("pack:game 二进制 MP4 探针校验 10–15s 时长，拒绝越界与伪造容器", async () => {
  assert.equal(inspectMp4BufferDurationMs(syntheticMp4(12_300)), 12_300);
  assert.throws(
    () => inspectMp4BufferDurationMs(syntheticMp4(8_500)),
    /CLIP_DURATION_OUT_OF_RANGE/,
  );
  assert.throws(
    () => inspectMp4BufferDurationMs(syntheticMp4(16_200)),
    /CLIP_DURATION_OUT_OF_RANGE/,
  );
  assert.throws(
    () => inspectMp4BufferDurationMs(Buffer.from("not-a-real-mp4-video-container-payload")),
    /INVALID_CLIP_MP4/,
  );

  // 若兄弟仓库 Trove 示例目录存在，同时校验真实 H.264 样本打包预算
  try {
    const sky = await packGameDirectory("C:/Users/Public/Project/Trove/samples/sky-blade-bastion");
    assert.equal(sky.manifest.slug, "sky-blade-bastion");
    assert.equal(sky.sliceSummaries.length, 2);
    assert.ok(sky.sliceSummaries.every((s) => s.preloadBytes <= 26_214_400));
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
});

test("分片游戏完整闭环：1GB/25MB 预算门禁、分块去重、爽点全核验审核、Range 206、沙箱 CSP 与即时下架", async () => {
  const f = await fixture({ reviewers: reviewerConfig });
  try {
    const created = await f.request("POST", "/v1/games", {
      slug: "sky-blade-test",
      title: "浮空刃城测试版",
      summary: "爽点直达双切片验证",
      orientation: "landscape",
      controls: ["touch", "keyboard"],
    });
    assert.equal(created.status, 201);
    const gameId = created.body.id;

    // 1. 拒绝缺少爽点切片的版本
    const base = buildTestGameBlobs();
    const noSlices = await f.request("POST", `/v1/games/${gameId}/versions`, {
      label: "v0.1.0-bad",
      gameRevision: 1,
      manifest: { ...base.manifest, climaxSlices: [] },
      files: base.files,
    });
    assert.equal(noSlices.status, 422);
    assert.equal(noSlices.body.error, "CLIMAX_SLICES_REQUIRED");

    // 2. 拒绝单个爽点首跳预热超过 25 MiB（即使整包 <= 1 GiB 且单块 <= 32 MiB）
    const heavyFiles = [
      ...base.files,
      { path: "chunks/heavy.bin", sha256: "f".repeat(64), size: 26_300_000 },
    ];
    const heavyManifest = structuredClone(base.manifest);
    heavyManifest.climaxSlices[0].preloadFiles.push("chunks/heavy.bin");
    const overPreload = await f.request("POST", `/v1/games/${gameId}/versions`, {
      label: "v0.2.0-heavy",
      gameRevision: 1,
      manifest: heavyManifest,
      files: heavyFiles,
    });
    assert.equal(overPreload.status, 422);
    assert.equal(overPreload.body.error, "SLICE_PRELOAD_BUDGET_EXCEEDED");

    // 3. 拒绝在 PUT 分块阶段上传伪造时长（7 秒）的 .mp4 短片
    const shortClipGame = buildTestGameBlobs({ secondSlice: false, clipDurationMs: 7_000 });
    const verShort = await f.request("POST", `/v1/games/${gameId}/versions`, {
      label: "v0.3.0-short",
      gameRevision: 1,
      manifest: shortClipGame.manifest,
      files: shortClipGame.files,
    });
    assert.equal(verShort.status, 201);
    const shortClipEntry = shortClipGame.files.find((x) => x.path === "clips/slice-1.mp4");
    const putShort = await putBlob(
      f,
      gameId,
      verShort.body.id,
      shortClipEntry.sha256,
      shortClipGame.bySha.get(shortClipEntry.sha256),
    );
    assert.equal(putShort.status, 422);
    assert.equal(putShort.body.error, "CLIP_DURATION_OUT_OF_RANGE");

    // 4. 正常创建 v1.0.0，上传全部唯一块并提审
    const ver1 = await f.request("POST", `/v1/games/${gameId}/versions`, {
      label: "v1.0.0",
      gameRevision: 1,
      manifest: base.manifest,
      files: base.files,
    });
    assert.equal(ver1.status, 201);
    assert.equal(ver1.body.missingBlobs.length, base.bySha.size);

    // 缺块时提审必须拒绝
    const prematureSubmit = await f.request(
      "POST",
      `/v1/games/${gameId}/versions/${ver1.body.id}/submit`,
      { revision: ver1.body.revision },
    );
    assert.equal(prematureSubmit.status, 409);
    assert.equal(prematureSubmit.body.error, "MISSING_GAME_BLOBS");

    for (const [hash, buf] of base.bySha) {
      const uploaded = await putBlob(f, gameId, ver1.body.id, hash, buf);
      assert.equal(uploaded.status, 200);
    }
    const submitted = await f.request(
      "POST",
      `/v1/games/${gameId}/versions/${ver1.body.id}/submit`,
      { revision: ver1.body.revision },
    );
    assert.equal(submitted.status, 200);
    assert.equal(submitted.body.state, "pending_review");

    // 5. 验证 v1.0.1 差量内容寻址去重：仅修改 game.js，其余 MP4 与 JSON 块 0 重复上传！
    const nextBundle = buildTestGameBlobs({ extraCode: "/* patch v1.0.1 */" });
    const ver2 = await f.request("POST", `/v1/games/${gameId}/versions`, {
      label: "v1.0.1",
      gameRevision: 1,
      manifest: nextBundle.manifest,
      files: nextBundle.files,
    });
    assert.equal(ver2.status, 201);
    assert.equal(ver2.body.missingBlobs.length, 1);
    assert.equal(ver2.body.missingBlobs[0].samplePath, "game.js");

    // 6. 并排爽点审核门禁：禁止自审、禁止漏勾爽点切片批准
    const queue = await f.request("GET", "/v1/game-reviews", undefined, {
      principal: "user:reviewer",
    });
    assert.equal(queue.status, 200);
    assert.equal(queue.body.items.length, 1);
    assert.equal(queue.body.items[0].id, ver1.body.id);

    // 签发预览票据并核验不透明源沙箱 CSP
    const previewTicket = await f.request(
      "POST",
      `/v1/game-versions/${ver1.body.id}/preview-tickets`,
      undefined,
      { principal: "user:reviewer" },
    );
    assert.equal(previewTicket.status, 201);
    const previewHtml = await f.mf.dispatchFetch(`http://localhost${previewTicket.body.entryUrl}`);
    assert.equal(previewHtml.status, 200);
    assert.match(previewHtml.headers.get("content-security-policy"), /^sandbox allow-scripts;/);
    assert.doesNotMatch(previewHtml.headers.get("content-security-policy"), /allow-same-origin/);
    assert.equal(previewHtml.headers.get("cache-control"), "private, no-store");

    // 漏核验第 2 个爽点时批准必须返回 422 SLICE_VERIFICATION_REQUIRED
    const partialApprove = await f.request(
      "POST",
      `/v1/game-versions/${ver1.body.id}/review`,
      {
        revision: submitted.body.revision,
        decision: "approved",
        reason: "只测了一个爽点",
        verifiedSliceIds: ["boss-thunder"],
      },
      { principal: "user:reviewer" },
    );
    assert.equal(partialApprove.status, 422);
    assert.equal(partialApprove.body.error, "SLICE_VERIFICATION_REQUIRED");

    // 全部 2 个爽点实测勾选后批准通过
    const fullApprove = await f.request(
      "POST",
      `/v1/game-versions/${ver1.body.id}/review`,
      {
        revision: submitted.body.revision,
        decision: "approved",
        reason: "双爽点第 1 秒装备与短片实测完全一致",
        verifiedSliceIds: ["boss-thunder", "siege-drones"],
      },
      { principal: "user:reviewer" },
    );
    assert.equal(fullApprove.status, 200);
    assert.equal(fullApprove.body.state, "approved");

    // 7. 发布上架 → 公开 Feed 查询 → Range 206 流式读取 → 下架即时 404
    const published = await f.request("POST", `/v1/game-versions/${ver1.body.id}/publish`, {
      revision: fullApprove.body.revision,
    });
    assert.equal(published.status, 200);
    const pubId = published.body.id;

    const feedRes = await f.mf.dispatchFetch("http://localhost/v1/games/feed?limit=10");
    assert.equal(feedRes.status, 200);
    const feedJson = await feedRes.json();
    assert.equal(feedJson.items.length, 1);
    assert.equal(feedJson.items[0].publicationId, pubId);
    assert.equal(feedJson.items[0].climaxSlices.length, 2);

    const playHtml = await f.mf.dispatchFetch(`http://localhost${feedJson.items[0].entryUrl}`);
    assert.equal(playHtml.status, 200);
    assert.match(playHtml.headers.get("content-security-policy"), /^sandbox allow-scripts;/);
    assert.equal(playHtml.headers.get("access-control-allow-origin"), "*");
    assert.equal(playHtml.headers.get("cache-control"), "public, no-cache");
    assert.match(playHtml.headers.get("x-trove-content-sha256"), /^[a-f0-9]{64}$/);
    const sharePath = `/v1/games/feed/${pubId}`;
    assert.equal((await f.request("GET", sharePath)).headers.get("cache-control"), "no-store");

    const rangeClip = await f.mf.dispatchFetch(
      `http://localhost${feedJson.items[0].climaxSlices[0].clipUrl}`,
      { headers: { range: "bytes=0-19" } },
    );
    assert.equal(rangeClip.status, 206);
    assert.match(rangeClip.headers.get("content-range"), /^bytes 0-19\/\d+$/);
    assert.equal((await rangeClip.arrayBuffer()).byteLength, 20);

    // 下架后信息流与运行文件立即切断
    const unlisted = await f.request("POST", `/v1/game-publications/${pubId}/unlist`, {
      revision: published.body.revision,
    });
    assert.equal(unlisted.status, 200);
    const feedAfterUnlist = await (
      await f.mf.dispatchFetch("http://localhost/v1/games/feed?limit=10")
    ).json();
    assert.equal(feedAfterUnlist.items.length, 0);
    assert.equal((await f.request("GET", sharePath)).status, 404);
    const playAfterUnlist = await f.mf.dispatchFetch(
      `http://localhost/v1/games/play/${pubId}/index.html`,
    );
    assert.equal(playAfterUnlist.status, 404);
  } finally {
    await f.dispose();
  }
});

test("跨五端永久云存档：iOS 写入 → PC 读取 → CAS 版本冲突拦截与主体隔离", async () => {
  const f = await fixture();
  try {
    const created = await f.request("POST", "/v1/games", {
      slug: "neon-drift-save-test",
      title: "夜港疾风存档验证",
      summary: "跨端云存档同步",
      orientation: "portrait",
      controls: ["touch"],
    });
    assert.equal(created.status, 201);
    const gameId = created.body.id;

    // iOS 端首次存档（expectedRevision: 0 -> rev 1）
    const save1 = await f.request(
      "PUT",
      `/v1/me/games/${gameId}/saves/best-run`,
      {
        expectedRevision: 0,
        clientPlatform: "ios",
        data: { bestScore: 18400, nitroUnlocked: true },
      },
      { principal: "user:player1" },
    );
    assert.equal(save1.status, 200);
    assert.equal(save1.body.revision, 1);

    // 另一主体读取完全隔离
    const otherRead = await f.request("GET", `/v1/me/games/${gameId}/saves/best-run`, undefined, {
      principal: "user:player2",
    });
    assert.equal(otherRead.status, 200);
    assert.equal(otherRead.body.revision, 0);
    assert.equal(otherRead.body.data, null);

    // PC 端读取 iOS 刚同步的存档并平滑推进至 rev 2
    const pcRead = await f.request("GET", `/v1/me/games/${gameId}/saves/best-run`, undefined, {
      principal: "user:player1",
    });
    assert.equal(pcRead.status, 200);
    assert.equal(pcRead.body.revision, 1);
    assert.equal(pcRead.body.clientPlatform, "ios");
    assert.deepEqual(pcRead.body.data, { bestScore: 18400, nitroUnlocked: true });

    // 过期 revision (0) 写入必须被 409 SAVE_REVISION_CONFLICT 拦截
    const staleWrite = await f.request(
      "PUT",
      `/v1/me/games/${gameId}/saves/best-run`,
      {
        expectedRevision: 0,
        clientPlatform: "android",
        data: { bestScore: 100 },
      },
      { principal: "user:player1" },
    );
    assert.equal(staleWrite.status, 409);
    assert.equal(staleWrite.body.error, "SAVE_REVISION_CONFLICT");
    assert.equal(staleWrite.body.currentRevision, 1);

    const pcWrite = await f.request(
      "PUT",
      `/v1/me/games/${gameId}/saves/best-run`,
      {
        expectedRevision: 1,
        clientPlatform: "pc",
        data: { bestScore: 29600, nitroUnlocked: true },
      },
      { principal: "user:player1" },
    );
    assert.equal(pcWrite.status, 200);
    assert.equal(pcWrite.body.revision, 2);

    const slotList = await f.request("GET", `/v1/me/games/${gameId}/saves`, undefined, {
      principal: "user:player1",
    });
    assert.equal(slotList.status, 200);
    assert.equal(slotList.body.items.length, 1);
    assert.equal(slotList.body.items[0].revision, 2);
    assert.equal(slotList.body.items[0].clientPlatform, "pc");
  } finally {
    await f.dispose();
  }
});
