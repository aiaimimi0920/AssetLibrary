import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fixture } from "./fixture.mjs";

const route = "/v1/catalog/loom-frameworks";
const prefix = "official-loom/frameworks/windows-x64";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

test("the bundled stock runtime gets its own limits and exact release path", async (t) => {
  const f = await fixture({ schema: false, identity: false });
  t.after(() => f.dispose());
  const base = "http://localhost/v1/catalog/loom-mcp-runtimes/windows-x64";
  const key = "official-loom/mcp-runtimes/windows-x64/stock-api/2.9.0.zip";
  const bytes = process.env.LOOM_STOCK_MCP_TEST_ZIP
    ? await readFile(process.env.LOOM_STOCK_MCP_TEST_ZIP)
    : new Uint8Array(8 * 1024 * 1024 + 1).fill(42);
  assert.ok(bytes.length > 8 * 1024 * 1024);
  await f.bucket.put(key, bytes);
  await f.bucket.put(`${key}/ignored`, "not the declared release object");
  for (const suffix of [
    "stock-api/2.9.1.zip",
    "not-official/2.9.0.zip",
    "stock-api/2.9.0.zip/ignored",
  ]) {
    const response = await f.mf.dispatchFetch(`${base}/${suffix}`);
    assert.equal(response.status, 404);
    await response.arrayBuffer();
  }
  const response = await f.mf.dispatchFetch(`${base}/stock-api/2.9.0.zip`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-length"), String(bytes.length));
  assert.equal(sha256(Buffer.from(await response.arrayBuffer())), sha256(bytes));
});

test("official Loom framework objects are streamed by exact platform and ID", async (t) => {
  const f = await fixture({ schema: false, identity: false });
  t.after(() => f.dispose());
  for (const id of ["process", "mcp", "cloud_api", "workflow"]) {
    const bytes = process.env.LOOM_FRAMEWORK_TEST_ZIP_DIR
      ? await readFile(path.join(process.env.LOOM_FRAMEWORK_TEST_ZIP_DIR, `${id}.zip`))
      : Buffer.from(`fixture ${id}`);
    await f.bucket.put(`${prefix}/${id}.zip`, bytes);
    const url = `http://localhost${route}/windows-x64/${id}.zip`;
    const head = await f.mf.dispatchFetch(url, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-length"), String(bytes.length));
    assert.equal((await head.arrayBuffer()).byteLength, 0);
    const get = await f.mf.dispatchFetch(url, { headers: { Range: "bytes=0-1" } });
    assert.equal(get.status, 200);
    assert.equal(get.headers.get("content-type"), "application/zip");
    assert.equal(get.headers.get("content-length"), String(bytes.length));
    assert.equal(get.headers.get("cache-control"), "no-store");
    assert.equal(sha256(Buffer.from(await get.arrayBuffer())), sha256(bytes));
  }
});

test("framework distribution rejects missing, empty, oversized and non-release keys", async (t) => {
  const f = await fixture({ schema: false, identity: false });
  t.after(() => f.dispose());
  const get = (suffix, method = "GET") =>
    f.mf.dispatchFetch(`http://localhost${route}/${suffix}`, { method });
  await f.bucket.put("quarantine/windows-x64/process.zip", "not a release object");
  await f.bucket.put(`${prefix}/not-official.zip`, "not an allowlisted release object");
  await f.bucket.put(`${prefix}/mcp.zip`, "");
  await f.bucket.put(`${prefix}/cloud_api.zip`, new Uint8Array(32 * 1024 * 1024 + 1));
  for (const [suffix, expected] of [
    ["windows-x64/process.zip", 404],
    ["windows-x64/not-official.zip", 404],
    ["windows-x64%2Fprocess.zip", 404],
    ["linux-x64/process.zip", 404],
    ["windows-x64/process.zip?key=other", 400],
    ["windows-x64/mcp.zip", 503],
    ["windows-x64/cloud_api.zip", 503],
  ]) {
    const response = await get(suffix);
    assert.equal(response.status, expected, suffix);
    await response.arrayBuffer();
  }
  assert.equal((await get("windows-x64/mcp.zip", "HEAD")).status, 503);
  const post = await get("windows-x64/mcp.zip", "POST");
  assert.equal(post.status, 404);
  await post.arrayBuffer();
  assert.equal((await f.bucket.head(`${prefix}/mcp.zip`)).size, 0);
});
