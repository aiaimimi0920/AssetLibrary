import { isLoomPolicy } from "../inspections/policy";
import { inspectLoomPackage, type LoomPackageMetadata } from "../packages/loom";
import type { PublicationRow } from "../publications/records";
import { objectKey } from "../uploads/records";

export type { LoomPackageMetadata };

function parseMetadataRecord(value: unknown): LoomPackageMetadata | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.packageId !== "string" ||
    typeof raw.qualifiedId !== "string" ||
    typeof raw.name !== "string" ||
    typeof raw.version !== "string" ||
    typeof raw.description !== "string" ||
    typeof raw.publisherId !== "string" ||
    typeof raw.publisherName !== "string" ||
    (raw.framework !== null && typeof raw.framework !== "string") ||
    (raw.transport !== null && typeof raw.transport !== "string") ||
    !Array.isArray(raw.tools) ||
    typeof raw.signed !== "boolean"
  ) {
    return null;
  }
  return {
    packageId: raw.packageId,
    qualifiedId: raw.qualifiedId,
    name: raw.name,
    version: raw.version,
    description: raw.description,
    publisherId: raw.publisherId,
    publisherName: raw.publisherName,
    framework: raw.framework,
    transport: raw.transport,
    tools: raw.tools.filter((item): item is string => typeof item === "string").slice(0, 32),
    signed: raw.signed,
  };
}

export function scanResultLoomMetadata(
  row: Pick<PublicationRow, "inspection_policy" | "scan_result">,
): LoomPackageMetadata | null {
  if (!isLoomPolicy(row.inspection_policy)) return null;
  try {
    const parsed = JSON.parse(row.scan_result) as { loomPackage?: unknown };
    return parseMetadataRecord(parsed.loomPackage);
  } catch {
    return null;
  }
}

export function parseLoomMetadataJson(raw: string): LoomPackageMetadata | null {
  try {
    return parseMetadataRecord(JSON.parse(raw));
  } catch {
    return null;
  }
}

export async function hasLoomMetadataSchema(db: D1Database): Promise<boolean> {
  const row = await db
    .prepare(
      "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'loom_package_metadata'",
    )
    .first<{ present: number }>();
  return row?.present === 1;
}

async function readStreamBounded(
  stream: ReadableStream<Uint8Array>,
  expectedSize: number,
): Promise<Uint8Array | null> {
  const reader = stream.getReader();
  const bytes = new Uint8Array(expectedSize);
  let offset = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (offset + value.byteLength > expectedSize) return null;
      bytes.set(value, offset);
      offset += value.byteLength;
    }
    return offset === expectedSize ? bytes : null;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** 读取或惰性回填旧版本 Loom 原生包元数据，不改写既有版本或发布事实表。 */
export async function attachLoomMetadata(
  db: D1Database,
  bucket: R2Bucket | undefined,
  rows: PublicationRow[],
): Promise<Map<string, LoomPackageMetadata>> {
  const resolved = new Map<string, LoomPackageMetadata>();
  const missing: PublicationRow[] = [];
  for (const row of rows) {
    if (!isLoomPolicy(row.inspection_policy)) continue;
    const inline = scanResultLoomMetadata(row);
    if (inline) resolved.set(row.version_id, inline);
    else missing.push(row);
  }
  if (!missing.length) return resolved;

  const hasTable = await hasLoomMetadataSchema(db);
  if (hasTable) {
    const placeholders = missing.map(() => "?").join(", ");
    try {
      const stored = await db
        .prepare(
          `SELECT version_id, metadata_json FROM loom_package_metadata WHERE version_id IN (${placeholders})`,
        )
        .bind(...missing.map((row) => row.version_id))
        .all<{ version_id: string; metadata_json: string }>();
      for (const item of stored.results) {
        // 忽略损坏缓存项并在有对象存储时重新解析。
        const parsed = parseLoomMetadataJson(item.metadata_json);
        if (parsed) resolved.set(item.version_id, parsed);
      }
    } catch {
      return resolved;
    }
  }

  if (!bucket) return resolved;
  for (const row of missing) {
    if (resolved.has(row.version_id)) continue;
    if (
      row.expected_size < 1 ||
      row.expected_size > 8 * 1024 * 1024 ||
      (row.kind !== "art" && row.kind !== "mcp" && row.kind !== "capability")
    ) {
      continue;
    }
    try {
      const object = await bucket.get(
        objectKey({ resource_id: row.resource_id, id: row.upload_id }),
        { onlyIf: { etagMatches: row.etag } },
      );
      if (!object || !("body" in object)) continue;
      const bytes = await readStreamBounded(object.body, row.expected_size);
      if (!bytes) continue;
      const inspected = await inspectLoomPackage(bytes, row.kind);
      resolved.set(row.version_id, inspected.loomPackage);
      if (hasTable) {
        await db
          .prepare(
            `INSERT INTO loom_package_metadata(version_id, qualified_id, metadata_json, updated_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(version_id) DO UPDATE SET
               qualified_id = excluded.qualified_id,
               metadata_json = excluded.metadata_json,
               updated_at = excluded.updated_at`,
          )
          .bind(
            row.version_id,
            inspected.loomPackage.qualifiedId,
            JSON.stringify(inspected.loomPackage),
            Date.now(),
          )
          .run()
          .catch(() => {});
      }
    } catch {
      // 单个历史对象缺失或不合法不阻断其余目录项读取。
    }
  }
  return resolved;
}
