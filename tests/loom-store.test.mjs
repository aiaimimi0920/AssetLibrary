import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { artZip } from "../scripts/art-package-zip.mjs";
import { coreModules } from "./distribution-fixture.mjs";
import { fixture } from "./fixture.mjs";

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function buildArtZip({
  id = "echo-note",
  name = "Echo Note",
  version = "1.0.0",
  description = "Structured note formatter for Loom",
  publisherId = "neuro.official",
  publisherName = "Neuro Official",
  framework = "cloud_api",
  signatureMarker = false,
} = {}) {
  const manifest = {
    id,
    name,
    description,
    enabled: true,
    execution: { type: "framework_art", framework },
    metadata: {
      art: { qualifiedId: `${publisherId}/${id}` },
      packageSecurity: {
        version,
        publisher: { id: publisherId, name: publisherName },
        ...(signatureMarker ? { signature: "test-marker-not-a-verified-signature" } : {}),
      },
    },
  };
  return artZip([
    { path: "manifest.json", bytes: Buffer.from(JSON.stringify(manifest, null, 2)) },
    {
      path: "art.runtime.json",
      bytes: Buffer.from(JSON.stringify({ protocolVersion: "loom.art.runtime.v1", framework })),
    },
  ]);
}

function buildMcpZip({
  id = "remote-docs",
  name = "Remote Docs MCP",
  version = "0.2.0",
  description = "Streamable HTTP documentation lookup MCP",
  publisherId = "neuro.official",
  publisherName = "Neuro Official",
  transport = "streamable-http",
  url = "https://mcp.example.com/v1/stream",
} = {}) {
  const manifest = {
    schemaVersion: 1,
    id,
    name,
    description,
    version,
    publisher: { id: publisherId, name: publisherName },
    transport,
    entry: transport === "streamable-http" ? { url } : { command: "runtime/main.py" },
    tools: ["search_docs", "read_doc"],
  };
  return artZip([
    { path: "mcp.server.json", bytes: Buffer.from(JSON.stringify(manifest, null, 2)) },
    { path: "runtime/main.py", bytes: Buffer.from("print('ready')\n") },
  ]);
}

async function publishLoomZip(f, bytes, kind, { principal = "user:alice", key, resourceId } = {}) {
  const token = await f.token(principal);
  const response = await f.mf.dispatchFetch("http://localhost/v1/loom/publish", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/zip",
      "idempotency-key": key ?? `loom-pub-${Math.random().toString(36).slice(2, 12)}`,
      "x-package-kind": kind,
      "x-package-sha256": sha256Hex(bytes),
      ...(resourceId ? { "x-resource-id": resourceId } : {}),
    },
    body: bytes,
  });
  return { status: response.status, body: await response.json() };
}

test("官方 Art 标识只匹配审核记录中的资源、完整身份和摘要", async (t) => {
  const f = await fixture();
  t.after(() => f.dispose());
  const bytes = buildArtZip({ signatureMarker: true });
  const reviewed = await publishLoomZip(f, bytes, "art");
  const nextBytes = buildArtZip({ signatureMarker: true, version: "2.0.0" });
  const sameBytesElsewhere = await publishLoomZip(f, nextBytes, "art", { principal: "user:bob" });
  const next = await publishLoomZip(f, nextBytes, "art");
  assert.equal(reviewed.status, 201);
  assert.equal(sameBytesElsewhere.status, 201);
  assert.equal(next.status, 201);
  assert.notEqual(sameBytesElsewhere.body.resourceId, reviewed.body.resourceId);
  assert.equal(next.body.resourceId, reviewed.body.resourceId);
  const current = next.body;
  assert.equal(current.loomPackage.signed, true);

  const url = new URL("https://assetlibrary.example/v1/catalog?kind=art");
  const defaultCatalog = await f.request("GET", `${url.pathname}${url.search}`, undefined, {
    token: null,
  });
  assert.equal(defaultCatalog.status, 200);
  assert.ok(defaultCatalog.body.items.length > 0);
  assert.ok(defaultCatalog.body.items.every((item) => item.official === undefined));

  const core = await coreModules();
  const approved = {
    resourceId: current.resourceId,
    qualifiedId: current.loomPackage.qualifiedId,
    sha256: current.sha256,
  };
  assert.equal(sameBytesElsewhere.body.sha256, approved.sha256);
  const otherResource = { ...approved, resourceId: sameBytesElsewhere.body.resourceId };
  const originalDigest = { ...approved, sha256: sha256Hex(bytes) };
  const entries = [
    [approved, true],
    [otherResource, undefined],
    [originalDigest, undefined],
    [{ ...approved, qualifiedId: "neuro.official/other" }, undefined],
  ];
  for (const [approval, expected] of entries) {
    const releases = core.officialLoomArtReleases([approval]);
    const catalog = await core.listPublications(f.db, url, undefined, null, f.bucket, releases);
    const { items } = await catalog.json();
    const row = items.find((item) => item.id === current.publicationId);
    assert.ok(row);
    assert.equal(row.official, expected);
    if (expected) {
      const copy = items.find((item) => item.id === sameBytesElsewhere.body.publicationId);
      assert.ok(copy);
      assert.equal(copy.official, undefined);
    }
    const detail = await core.publicDetail(f.db, current.publicationId, null, f.bucket, releases);
    assert.equal((await detail.json()).official, expected);
  }
  assert.equal(core.officialLoomArtReleases([approved, approved]).size, 0);
  assert.equal(
    core.officialLoomArtReleases([approved, { ...approved, sha256: "invalid" }]).size,
    0,
  );

  const unlisted = await f.request("POST", `/v1/publications/${current.publicationId}/unlist`, {
    revision: 1,
  });
  assert.equal(unlisted.status, 200);
  const releases = core.officialLoomArtReleases([approved]);
  const catalog = await core.listPublications(f.db, url, undefined, null, f.bucket, releases);
  assert.ok((await catalog.json()).items.every((item) => item.official === undefined));
  await assert.rejects(core.publicDetail(f.db, current.publicationId, null, f.bucket, releases), {
    message: "NOT_FOUND",
  });
});

test("POST /v1/loom/publish 一步发布 Art 与 MCP、支持幂等重放、同资源版本演进、latest=1 与公开流式下载", async () => {
  const f = await fixture();
  try {
    const artV1 = buildArtZip({ version: "1.0.0" });
    const pub1 = await publishLoomZip(f, artV1, "art", { key: "idem-art-v1-publish" });
    assert.equal(pub1.status, 201, JSON.stringify(pub1.body));
    assert.equal(pub1.body.loomPackage.qualifiedId, "neuro.official/echo-note");
    assert.equal(pub1.body.loomPackage.framework, "cloud_api");
    assert.equal(pub1.body.globalId, `trove:${pub1.body.resourceId}`);

    // 同一幂等键重放返回完全一致的 201 结果，不同摘要复用同一幂等键返回 409。
    const replay = await publishLoomZip(f, artV1, "art", { key: "idem-art-v1-publish" });
    assert.equal(replay.status, 201);
    assert.equal(replay.body.publicationId, pub1.body.publicationId);

    const artV2 = buildArtZip({ version: "1.1.0", description: "Updated v1.1.0" });
    const conflict = await publishLoomZip(f, artV2, "art", { key: "idem-art-v1-publish" });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error, "IDEMPOTENCY_CONFLICT");

    // 同主体同 qualifiedId 发布新版本自动复用同一 resourceId 并淘汰旧快照。
    const pub2 = await publishLoomZip(f, artV2, "art", { key: "idem-art-v2-publish" });
    assert.equal(pub2.status, 201, JSON.stringify(pub2.body));
    assert.equal(pub2.body.resourceId, pub1.body.resourceId);
    assert.notEqual(pub2.body.publicationId, pub1.body.publicationId);

    // 发布 streamable-http MCP 包并提取 tools / transport。
    const mcpBytes = buildMcpZip();
    const mcpPub = await publishLoomZip(f, mcpBytes, "mcp", { key: "mcp-test-1" });
    assert.equal(mcpPub.status, 201, JSON.stringify(mcpPub.body));
    assert.equal(mcpPub.body.loomPackage.qualifiedId, "neuro.official/remote-docs");
    assert.equal(mcpPub.body.loomPackage.transport, "streamable-http");
    assert.deepEqual(mcpPub.body.loomPackage.tools, ["search_docs", "read_doc"]);

    // 匿名查询 section=loom&kind=art&latest=1 只返回最新可用版本及完整 loomPackage。
    const artCatalog = await f.request(
      "GET",
      "/v1/catalog?section=loom&kind=art&latest=1",
      undefined,
      { token: null },
    );
    assert.equal(artCatalog.status, 200);
    assert.equal(artCatalog.body.items.length, 1);
    assert.equal(artCatalog.body.items[0].id, pub2.body.publicationId);
    assert.equal(artCatalog.body.items[0].loomPackage.version, "1.1.0");
    assert.equal(artCatalog.body.items[0].loomPackage.framework, "cloud_api");

    const mcpCatalog = await f.request(
      "GET",
      "/v1/catalog?section=loom&kind=mcp&latest=1",
      undefined,
      { token: null },
    );
    assert.equal(mcpCatalog.status, 200);
    assert.equal(mcpCatalog.body.items.length, 1);
    assert.equal(mcpCatalog.body.items[0].loomPackage.transport, "streamable-http");

    // 公开包流式下载支持匿名 HEAD / GET / Range，下架后立即 404。
    const headResp = await f.mf.dispatchFetch(
      `http://localhost/v1/catalog/${pub2.body.publicationId}/package`,
      { method: "HEAD" },
    );
    assert.equal(headResp.status, 200);
    assert.equal(headResp.headers.get("content-length"), String(artV2.byteLength));
    assert.equal(headResp.headers.get("x-asset-sha256"), sha256Hex(artV2));

    const getResp = await f.mf.dispatchFetch(
      `http://localhost/v1/catalog/${pub2.body.publicationId}/package`,
    );
    assert.equal(getResp.status, 200);
    assert.equal(getResp.headers.get("cache-control"), "private, no-store");
    const downloaded = Buffer.from(await getResp.arrayBuffer());
    assert.deepEqual(downloaded, artV2);

    const rangeResp = await f.mf.dispatchFetch(
      `http://localhost/v1/catalog/${pub2.body.publicationId}/package`,
      { headers: { range: "bytes=0-15" } },
    );
    assert.equal(rangeResp.status, 206);
    assert.deepEqual(Buffer.from(await rangeResp.arrayBuffer()), artV2.subarray(0, 16));

    // 下架后公开下载立即返回 404。
    const unlisted = await f.request("POST", `/v1/publications/${pub2.body.publicationId}/unlist`, {
      revision: 1,
    });
    assert.equal(unlisted.status, 200);
    const afterUnlist = await f.mf.dispatchFetch(
      `http://localhost/v1/catalog/${pub2.body.publicationId}/package`,
    );
    assert.equal(afterUnlist.status, 404);
  } finally {
    await f.dispose();
  }
});

test("按包身份查找：精确种类、旧绑定和下架门禁、历史元数据回填", async () => {
  const f = await fixture();
  const path = "/v1/catalog/loom-packages";
  const find = (args) => f.request("GET", `${path}?${args}`, undefined, { token: null });
  const artQuery = "kind=art&qualifiedId=neuro.official%2Fecho-note";
  try {
    const first = await publishLoomZip(f, buildArtZip(), "art");
    const second = await publishLoomZip(
      f,
      buildArtZip({ version: "2.0.0", name: "Renamed Art" }),
      "art",
    );
    const lookalike = await publishLoomZip(
      f,
      buildArtZip({ publisherId: "other.publisher", name: "Renamed Art" }),
      "art",
    );
    const mcp = await publishLoomZip(f, buildMcpZip({ id: "echo-note" }), "mcp");
    const capability = await publishLoomZip(
      f,
      artZip([
        {
          path: "capability.manifest.json",
          bytes: Buffer.from(
            JSON.stringify({
              kind: "capability",
              id: "echo-note",
              version: "3.0.0",
              publisher: { id: "neuro.official" },
            }),
          ),
        },
        { path: "runtime/fixture.txt", bytes: Buffer.from("catalog metadata fixture") },
      ]),
      "capability",
    );
    for (const published of [first, second, lookalike, mcp, capability]) {
      assert.equal(published.status, 201, JSON.stringify(published.body));
    }

    const result = await find(`${artQuery}&limit=1`);
    assert.equal(result.status, 200);
    assert.equal(result.headers.get("cache-control"), "no-store");
    const items = [...result.body.items];
    if (result.body.nextAfter) {
      const next = await find(`${artQuery}&limit=1&after=${result.body.nextAfter}`);
      assert.equal(next.status, 200);
      assert.equal(next.body.nextAfter, null);
      items.push(...next.body.items);
    }
    assert.deepEqual(
      items.map((item) => item.id),
      [second.body.publicationId],
    );
    assert.equal(items[0].loomPackage.version, "2.0.0");
    assert.equal(items[0].sha256, second.body.sha256);
    assert.deepEqual(
      (await find(artQuery.replace("kind=art", "kind=mcp"))).body.items.map((item) => item.id),
      [mcp.body.publicationId],
    );
    assert.deepEqual(
      (await find(artQuery.replace("kind=art", "kind=capability"))).body.items.map(
        (item) => item.id,
      ),
      [capability.body.publicationId],
    );
    assert.deepEqual((await find(artQuery.replace("echo-note", "Echo-note"))).body.items, []);

    for (const malformed of [
      "kind=art",
      `${artQuery}&qualifiedId=another%2Fart`,
      `${artQuery}&kind=mcp`,
      `${artQuery}&q=Renamed`,
      `${artQuery}&limit=51`,
      "kind=application&qualifiedId=neuro.official%2Fecho-note",
      "kind=art&qualifiedId=neuro.official%2F..",
    ]) {
      assert.equal((await find(malformed)).status, 400, malformed);
    }

    // 模拟 0016 之前发布的版本：包字节不变，只缺索引行。查找不尝试读 R2 回填。
    await f.db
      .prepare("DELETE FROM loom_package_metadata WHERE version_id = ?")
      .bind(second.body.versionId)
      .run();
    assert.deepEqual((await find(artQuery)).body.items, []);
    const migration = await readFile(
      new URL("../db/0017_backfill_loom_package_metadata.sql", import.meta.url),
      "utf8",
    );
    await f.db.prepare(migration).run();
    await f.db.prepare(migration).run();
    assert.deepEqual(
      (await find(artQuery)).body.items.map((item) => item.id),
      [second.body.publicationId],
    );

    const removed = await f.request(
      "POST",
      `/v1/publications/${second.body.publicationId}/unlist`,
      {
        revision: 1,
      },
    );
    assert.equal(removed.status, 200);
    assert.deepEqual((await find(artQuery)).body.items, []);
  } finally {
    await f.dispose();
  }
});
