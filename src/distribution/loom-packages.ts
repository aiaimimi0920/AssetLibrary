import { HttpError, json } from "../http";
import { isLoomPolicy } from "../inspections/policy";
import { parseLoomMetadataJson } from "../loom/metadata";
import { pageInput } from "../page";
import {
  isDistributable,
  type PublicationRow,
  publicationSelectFor,
  publicationView,
} from "../publications/records";
import type { ScannerRelease } from "../scanner/deployment";
import { withOptionalSchemas } from "../spaces/optional-schemas";

type IndexedPublication = PublicationRow & { metadata_json: string };

function validIdPart(value: string) {
  return (
    /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,99}$/.test(value) &&
    !value.endsWith(".") &&
    !value.includes("..") &&
    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value)
  );
}

/** 目录只返回候选；版本约束与实际包签名由安装宿主验证。 */
export async function listLoomPackageCandidates(
  db: D1Database,
  url: URL,
  release?: ScannerRelease | null,
) {
  const kind = url.searchParams.get("kind");
  const qualifiedId = url.searchParams.get("qualifiedId");
  const parts = qualifiedId?.split("/") ?? [];
  if (
    (kind !== "art" && kind !== "capability" && kind !== "mcp") ||
    url.searchParams.getAll("kind").length !== 1 ||
    qualifiedId === null ||
    qualifiedId.length > 200 ||
    url.searchParams.getAll("qualifiedId").length !== 1 ||
    parts.length !== 2 ||
    !parts.every(validIdPart)
  ) {
    throw new HttpError(400, "INVALID_LOOM_PACKAGE_FILTER");
  }
  const pagination = new URL(url);
  pagination.searchParams.delete("kind");
  pagination.searchParams.delete("qualifiedId");
  const { after, limit } = pageInput(pagination);

  const rows = await withOptionalSchemas(db, async (showcase, assetMarket) => {
    // 从 (qualified_id, version_id) 的索引区间起步，先限制候选数再查完整绑定。
    const result = await db
      .prepare(`WITH candidates AS MATERIALIZED (
        SELECT m.version_id, m.metadata_json, p.id
        FROM loom_package_metadata m INDEXED BY loom_package_metadata_qualified
        CROSS JOIN versions v ON v.id = m.version_id
        CROSS JOIN publications p ON p.version_id = m.version_id
        WHERE m.qualified_id = ? AND m.version_id > ?
          AND v.kind = ? AND p.state = 'published'
        ORDER BY m.version_id LIMIT ?
      )
      SELECT eligible.*, candidates.metadata_json
      FROM candidates CROSS JOIN (${publicationSelectFor(showcase, assetMarket)}) eligible
        ON eligible.id = candidates.id
      ORDER BY candidates.version_id`)
      .bind(qualifiedId, after, kind, limit + 1)
      .all<IndexedPublication>();
    return result.results;
  });

  const scanned = rows.slice(0, limit);
  return json({
    items: scanned.flatMap((row) => {
      if (!isLoomPolicy(row.inspection_policy) || !isDistributable(row, release)) return [];
      const meta = parseLoomMetadataJson(row.metadata_json);
      if (
        !meta ||
        meta.qualifiedId !== qualifiedId ||
        `${meta.publisherId}/${meta.packageId}` !== qualifiedId ||
        !meta.version
      ) {
        return [];
      }
      return [publicationView(row, meta)];
    }),
    nextAfter: rows.length > limit ? (scanned.at(-1)?.version_id ?? null) : null,
  });
}
