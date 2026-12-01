import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { artZip } from "../scripts/art-package-zip.mjs";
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
    const mcpPub = await publishLoomZip(f, mcpBytes, "mcp", { key: "idem-mcp-v1-publish" });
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
