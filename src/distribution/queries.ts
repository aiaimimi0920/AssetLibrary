import { HttpError, json } from "../http";
import { attachLoomMetadata, type LoomPackageMetadata } from "../loom/metadata";
import { pageInput, uuid } from "../page";
import {
  isDistributable,
  loadPublication,
  type PublicationRow,
  publicationSelectFor,
  publicationView,
} from "../publications/records";
import type { ScannerRelease } from "../scanner/deployment";
import { coverStreamResponse, effectiveVersionSpaceSql } from "../spaces/catalog";
import { withOptionalSchemas } from "../spaces/optional-schemas";
import { ifNoneMatch, notModified, publicCacheHeader } from "../traffic/cache";
import { catalogAssetFilters, catalogSection, catalogSpace } from "./catalog-sections";
import { approvedLoomArts, isOfficialLoomArt } from "./official-loom-arts";

/** 扫描失效记录也占扫描预算；nextAfter 指向最后扫描项，不漏过后续有效项。 */
export async function listPublications(
  db: D1Database,
  url: URL,
  actor?: string,
  release?: ScannerRelease | null,
  bucket?: R2Bucket,
  officialArts: ReadonlySet<string> = approvedLoomArts,
) {
  const resourceId = url.searchParams.get("resourceId");
  if (
    resourceId !== null &&
    (!uuid.test(resourceId) || url.searchParams.getAll("resourceId").length !== 1)
  )
    throw new HttpError(400, "INVALID_RESOURCE_ID");
  const pagination = new URL(url);
  pagination.searchParams.delete("resourceId");
  // 先完成全部参数边界校验，非法查询不触发任何 D1 读取。
  catalogSection(url, true);
  pagination.searchParams.delete("section");
  const space = catalogSpace(url);
  pagination.searchParams.delete("space");
  const assetFilters = catalogAssetFilters(url);
  for (const key of ["category", "style", "format", "license"]) pagination.searchParams.delete(key);
  const kind = url.searchParams.get("kind");
  const query = url.searchParams.get("q");
  const latest = url.searchParams.get("latest");
  if (
    (kind !== null &&
      (!["art", "capability", "mcp", "application"].includes(kind) ||
        url.searchParams.getAll("kind").length !== 1)) ||
    (query !== null &&
      (!query.trim() || query.length > 100 || url.searchParams.getAll("q").length !== 1)) ||
    (latest !== null && (latest !== "1" || url.searchParams.getAll("latest").length !== 1))
  )
    throw new HttpError(400, "INVALID_CATALOG_FILTER");
  pagination.searchParams.delete("kind");
  pagination.searchParams.delete("q");
  pagination.searchParams.delete("latest");
  const { after, limit } = pageInput(pagination);
  const hasExplicitAssetFilter =
    assetFilters.category !== null ||
    assetFilters.style !== null ||
    assetFilters.format !== null ||
    assetFilters.license !== null;
  const library =
    actor === undefined
      ? ""
      : `AND (r.owner = ? OR EXISTS
    (SELECT 1 FROM download_grants g WHERE g.publication_id = p.id AND g.principal = ? AND g.state = 'active'))`;
  const latestGuard =
    latest === "1"
      ? `AND NOT EXISTS (
          SELECT 1 FROM publications p2 JOIN versions v2 ON v2.id = p2.version_id
          WHERE v2.resource_id = versions.resource_id
            AND p2.state = 'published'
            AND v2.state = 'approved'
            AND v2.revision = p2.version_revision
            AND (p2.created_at > p.created_at OR (p2.created_at = p.created_at AND p2.id > p.id))
        )`
      : "";

  return withOptionalSchemas(db, async (showcase, assetMarket) => {
    if (!assetMarket && hasExplicitAssetFilter) {
      return json({ items: [], nextAfter: null });
    }
    const section = catalogSection(url, showcase);
    const args: (string | number)[] = [after];
    if (resourceId !== null) args.push(resourceId);
    if (kind !== null) args.push(kind);
    if (space !== null) args.push(space);
    if (assetFilters.category !== null) args.push(assetFilters.category);
    if (assetFilters.style !== null) args.push(assetFilters.style);
    if (assetFilters.format !== null) args.push(assetFilters.format);
    if (assetFilters.license !== null) args.push(assetFilters.license);
    if (query !== null) args.push(query.trim());
    if (actor !== undefined) args.push(actor, actor);
    args.push(limit + 1);
    const result = await db
      .prepare(`${publicationSelectFor(showcase, assetMarket)} WHERE p.state = 'published' AND p.id > ?
      ${resourceId === null ? "" : "AND versions.resource_id = ?"}
      ${kind === null ? "" : "AND versions.kind = ?"}
      ${section}
      ${space === null ? "" : `AND ${effectiveVersionSpaceSql(showcase, "vp", "versions")} = ?`}
      ${assetFilters.category === null ? "" : "AND COALESCE(va.category, 'general') = ?"}
      ${assetFilters.style === null ? "" : "AND COALESCE(va.style, 'general') = ?"}
      ${assetFilters.format === null ? "" : "AND EXISTS (SELECT 1 FROM json_each(COALESCE(va.formats, '[]')) WHERE value = ?)"}
      ${assetFilters.license === null ? "" : "AND COALESCE(va.license, 'unspecified') = ?"}
      ${query === null ? "" : "AND instr(lower(versions.title), lower(?)) > 0"}
      ${latestGuard}
      ${library} ORDER BY p.id LIMIT ?`)
      .bind(...args)
      .all<PublicationRow>();
    const scanned = result.results.slice(0, limit);
    const distributable = scanned.filter((row) => isDistributable(row, release));
    const loomMap = await attachLoomMetadata(db, bucket, distributable);
    return json({
      items: distributable.map((row) =>
        catalogView(row, loomMap.get(row.version_id) ?? null, officialArts),
      ),
      nextAfter: result.results.length > limit ? (scanned.at(-1)?.id ?? null) : null,
    });
  });
}

export async function publicDetail(
  db: D1Database,
  id: string,
  release?: ScannerRelease | null,
  bucket?: R2Bucket,
  officialArts: ReadonlySet<string> = approvedLoomArts,
) {
  const row = await loadPublication(db, id);
  if (!isDistributable(row, release)) throw new HttpError(404, "NOT_FOUND");
  const loomMap = await attachLoomMetadata(db, bucket, [row]);
  return json(catalogView(row, loomMap.get(row.version_id) ?? null, officialArts));
}

function catalogView(
  row: PublicationRow,
  meta: LoomPackageMetadata | null,
  officialArts: ReadonlySet<string>,
) {
  const view = publicationView(row, meta);
  return isOfficialLoomArt(officialArts, row, view.loomPackage ?? null)
    ? { ...view, official: true }
    : view;
}

export async function publicCover(
  db: D1Database,
  bucket: R2Bucket,
  id: string,
  headOnly: boolean,
  release?: ScannerRelease | null,
  request?: Request,
) {
  const row = await loadPublication(db, id);
  if (
    !isDistributable(row, release) ||
    !row.cover_key ||
    !row.cover_sha256 ||
    row.cover_size === null
  )
    throw new HttpError(404, "NOT_FOUND");
  const cacheControl = publicCacheHeader(60, 300, 60);
  const etag = `"${row.cover_sha256}"`;
  // 协商缓存命中时直接返回 304，不触发 R2 Class B head/get 读取。
  if (request && ifNoneMatch(request, etag)) {
    return notModified({
      ETag: etag,
      "Cache-Control": cacheControl,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'",
    });
  }
  return coverStreamResponse(
    bucket,
    row.cover_key,
    row.cover_sha256,
    row.cover_size,
    headOnly,
    cacheControl,
  );
}
