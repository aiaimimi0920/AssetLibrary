import { HttpError } from "../http";

const frameworkPath =
  /^\/v1\/catalog\/loom-frameworks\/windows-x64\/(process|mcp|cloud_api|workflow)\.zip$/;
const maxBytes = 32 * 1024 * 1024;
const stockRuntimePath = "/v1/catalog/loom-mcp-runtimes/windows-x64/stock-api/2.9.0.zip";
const stockRuntimeKey = "official-loom/mcp-runtimes/windows-x64/stock-api/2.9.0.zip";

/** The private bucket has no application write path for this release-only prefix. */
export async function officialLoomFramework(request: Request, url: URL, bucket: R2Bucket) {
  const name = frameworkPath.exec(url.pathname)?.[1];
  if (!name) throw new HttpError(404, "NOT_FOUND");
  return streamReleaseZip(
    request,
    url,
    bucket,
    `official-loom/frameworks/windows-x64/${name}.zip`,
    maxBytes,
  );
}

export async function officialLoomMcpRuntime(request: Request, url: URL, bucket: R2Bucket) {
  if (url.pathname !== stockRuntimePath) throw new HttpError(404, "NOT_FOUND");
  return streamReleaseZip(request, url, bucket, stockRuntimeKey, 40 * 1024 * 1024);
}

async function streamReleaseZip(
  request: Request,
  url: URL,
  bucket: R2Bucket,
  key: string,
  limit: number,
) {
  if (!["GET", "HEAD"].includes(request.method)) {
    throw new HttpError(404, "NOT_FOUND");
  }
  if (url.search) throw new HttpError(400, "INVALID_QUERY");
  // Validate metadata before opening a stream. The conditional GET prevents a
  // simultaneous release from changing the size or identity after that check.
  const metadata = await bucket.head(key);
  if (!metadata) throw new HttpError(404, "NOT_FOUND");
  if (metadata.size < 1 || metadata.size > limit) {
    throw new HttpError(503, "LOOM_RELEASE_OBJECT_UNAVAILABLE");
  }
  const headers = {
    "Content-Type": "application/zip",
    "Content-Length": String(metadata.size),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  };
  if (request.method === "HEAD") return new Response(null, { headers });
  const object = await bucket.get(key, { onlyIf: { etagMatches: metadata.etag } });
  if (!object || !("body" in object)) throw new HttpError(503, "LOOM_RELEASE_OBJECT_UNAVAILABLE");
  return new Response(object.body, { headers });
}
