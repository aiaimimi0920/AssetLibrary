import { HttpError } from "../http";
import { isDistributable, loadPublication, type PublicationRow } from "../publications/records";
import type { ScannerRelease } from "../scanner/deployment";
import { objectMatches } from "../uploads/reconcile";
import { objectKey } from "../uploads/records";
import { downloadRange } from "./range";
import { downloadStream } from "./stream";
import { authorizeTicket } from "./tickets";

interface DistributionEnv {
  DB: D1Database;
  QUARANTINE: R2Bucket;
}

async function streamVerifiedObject(
  request: Request,
  env: DistributionEnv,
  row: PublicationRow,
  recheck: () => Promise<PublicationRow>,
) {
  if (request.signal.aborted) throw new HttpError(499, "DOWNLOAD_ABORTED");
  let range: ReturnType<typeof downloadRange>;
  try {
    range = downloadRange(request, row.expected_size, row.etag);
  } catch (error) {
    if (!(error instanceof HttpError) || error.status !== 416) throw error;
    return new Response(null, {
      status: 416,
      headers: {
        "Content-Range": `bytes */${row.expected_size}`,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }
  const key = objectKey({ resource_id: row.resource_id, id: row.upload_id });
  const object =
    request.method === "HEAD"
      ? await env.QUARANTINE.head(key)
      : await env.QUARANTINE.get(key, {
          onlyIf: { etagMatches: row.etag },
          ...(range ? { range } : {}),
        });
  const body =
    object && "body" in object
      ? ((object as R2ObjectBody).body as ReadableStream<Uint8Array>)
      : null;
  try {
    if (!object || !objectMatches(row, object) || (request.method !== "HEAD" && !body))
      throw new HttpError(409, "DISTRIBUTION_OBJECT_CHANGED");
    const current = await recheck();
    if (current.revision !== row.revision || current.etag !== row.etag)
      throw new HttpError(404, "NOT_FOUND");
    if (request.signal.aborted) throw new HttpError(499, "DOWNLOAD_ABORTED");
  } catch (error) {
    if (body) await body.cancel().catch(() => {});
    throw error;
  }
  const headers = new Headers({
    "Content-Type": "application/zip",
    "Content-Disposition": `attachment; filename="package-${row.version_id}.zip"`,
    "Content-Length": String(range?.length ?? row.expected_size),
    "Cache-Control": "private, no-store",
    "Accept-Ranges": "bytes",
    "X-Content-Type-Options": "nosniff",
    "X-Asset-Sha256": row.sha256,
    ETag: `"${row.etag}"`,
  });
  if (range)
    headers.set(
      "Content-Range",
      `bytes ${range.offset}-${range.offset + range.length - 1}/${row.expected_size}`,
    );
  return new Response(body ? downloadStream(body, request.signal) : null, {
    status: range ? 206 : 200,
    headers,
  });
}

/** 每次 GET/HEAD/续传重查 primary；R2 等待期间发生撤销时取消取得的对象流。 */
export async function downloadContent(
  request: Request,
  env: DistributionEnv,
  id: string,
  actor: string,
  release?: ScannerRelease | null,
) {
  const token = request.headers.get("x-download-ticket") ?? "";
  const row = await authorizeTicket(env.DB, id, actor, token, release);
  return streamVerifiedObject(request, env, row, () =>
    authorizeTicket(env.DB, id, actor, token, release),
  );
}

/** 公开商店上架资产直接流式下载；每次请求与 R2 读取后双重核验当前上架与绑定状态。 */
export async function publicPackageContent(
  request: Request,
  env: DistributionEnv,
  id: string,
  release?: ScannerRelease | null,
) {
  const row = await loadPublication(env.DB, id);
  if (!isDistributable(row, release)) throw new HttpError(404, "NOT_FOUND");
  return streamVerifiedObject(request, env, row, async () => {
    const current = await loadPublication(env.DB, id);
    if (!isDistributable(current, release)) throw new HttpError(404, "NOT_FOUND");
    return current;
  });
}
