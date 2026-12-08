import { hasAssetMarketSchema } from "../assets/taxonomy";
import { HttpError, json } from "../http";
import { hasLoomMetadataSchema, scanResultLoomMetadata } from "../loom/metadata";
import { admittedScan, type ScannerRelease } from "../scanner/deployment";
import { hasShowcaseSchema } from "../spaces/catalog";
import { currentSnapshotFor, loadVersion } from "../versions/records";
import { versionSafety } from "../versions/safety";
import {
  isUnscanned,
  loadPublication,
  type PublicationRow,
  publicationScan,
  publicationSelectFor,
  publicationView,
} from "./records";

/** 业务事务不判定部署安全证明；生产调用者必须先经过 admission.ts。 */
export async function publishVersion(
  db: D1Database,
  id: string,
  actor: string,
  revision: number,
  release?: ScannerRelease,
) {
  const [showcase, assetMarket] = await Promise.all([
    hasShowcaseSchema(db),
    hasAssetMarketSchema(db),
  ]);
  const version = await loadVersion(db, id);
  if (version.owner !== actor) throw new HttpError(404, "NOT_FOUND");
  if (version.revision !== revision) throw new HttpError(409, "REVISION_CONFLICT");
  if (version.state !== "approved") throw new HttpError(409, "VERSION_NOT_APPROVED");
  if (version.binding_current !== 1) throw new HttpError(409, "VERSION_BINDING_CHANGED");
  const safety = versionSafety(version);
  if (!safety.unscanned && (!safety.scanCurrent || !safety.scan))
    throw new HttpError(409, safety.blocker ?? "CONTENT_SCAN_EXPIRED_OR_INVALIDATED");
  if (!safety.unscanned && release && !admittedScan(safety.scan, release))
    throw new HttpError(409, "SCANNER_CLOUD_NOT_VALIDATED");
  const publication = crypto.randomUUID();
  const operation = crypto.randomUUID();
  const now = Date.now();
  const loom = version.inspection_result
    ? scanResultLoomMetadata({
        inspection_policy: version.inspection_policy,
        scan_result: version.inspection_result,
      })
    : null;
  const statements = [
    db
      .prepare(`INSERT INTO publications
      (id, version_id, version_revision, scan_result, state, revision, created_at, updated_at, last_operation)
      SELECT ?, id, revision, ?, 'published', 1, ?, ?, ? FROM versions
      WHERE id = ? AND revision = ? AND state = 'approved' AND inspection_policy = ?
      AND EXISTS (SELECT 1 FROM resources r WHERE r.id = versions.resource_id AND r.owner = ?)
      AND ${currentSnapshotFor(showcase, assetMarket)}
      AND EXISTS (SELECT 1 FROM inspections i WHERE i.id = versions.inspection_id AND i.result = ?)
      AND (? IS NULL OR ? > ?)
      AND (? IS NULL OR ? > CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER))
      ON CONFLICT(version_id) DO NOTHING`)
      .bind(
        publication,
        version.inspection_result,
        now,
        now,
        operation,
        id,
        revision,
        version.inspection_policy,
        actor,
        version.inspection_result,
        safety.unscanned ? null : safety.scan?.expiresAt,
        safety.unscanned ? null : safety.scan?.expiresAt,
        now,
        release?.expiresAt ?? null,
        release?.expiresAt ?? null,
      ),
    db
      .prepare(`INSERT INTO publication_events(operation_id, publication_id, actor, action, revision, created_at)
      SELECT ?, id, ?, 'published', revision, ? FROM publications WHERE last_operation = ?`)
      .bind(operation, actor, now, operation),
  ];
  if (loom?.qualifiedId && (await hasLoomMetadataSchema(db))) {
    statements.push(
      db
        .prepare(`INSERT INTO loom_package_metadata(version_id, qualified_id, metadata_json, updated_at)
          SELECT version_id, ?, ?, ? FROM publications WHERE id = ? AND last_operation = ?
          ON CONFLICT(version_id) DO NOTHING`)
        .bind(loom.qualifiedId, JSON.stringify(loom), now, publication, operation),
    );
  }
  statements.push(
    db.prepare(`${publicationSelectFor(showcase, assetMarket)} WHERE p.version_id = ?`).bind(id),
  );
  const results = await db.batch<PublicationRow>(statements);
  const row = results.at(-1)?.results[0];
  if (!row) throw new HttpError(409, "VERSION_BINDING_CHANGED");
  if (row.state !== "published") throw new HttpError(409, "PUBLICATION_STATE_CONFLICT");
  if (row.binding_current !== 1) throw new HttpError(409, "VERSION_BINDING_CHANGED");
  if (!isUnscanned(row) && !publicationScan(row))
    throw new HttpError(409, "CONTENT_SCAN_EXPIRED_OR_INVALIDATED");
  return json(publicationView(row), row.last_operation === operation ? 201 : 200);
}

/** 下架终态及自然重放；成功事件必须与 CAS 同事务，失败不留假审计。 */
export async function unlistPublication(
  db: D1Database,
  id: string,
  actor: string,
  revision: number,
) {
  const [showcase, assetMarket] = await Promise.all([
    hasShowcaseSchema(db),
    hasAssetMarketSchema(db),
  ]);
  const operation = crypto.randomUUID();
  const now = Date.now();
  const results = await db.batch<PublicationRow>([
    db
      .prepare(`UPDATE publications SET state = 'unlisted', revision = revision + 1,
      updated_at = ?, last_operation = ? WHERE id = ? AND state = 'published' AND revision = ?
      AND EXISTS (SELECT 1 FROM versions v JOIN resources r ON r.id = v.resource_id
        WHERE v.id = publications.version_id AND r.owner = ?)`)
      .bind(now, operation, id, revision, actor),
    db
      .prepare(`INSERT INTO publication_events(operation_id, publication_id, actor, action, revision, created_at)
      SELECT ?, id, ?, 'unlisted', revision, ? FROM publications WHERE last_operation = ?`)
      .bind(operation, actor, now, operation),
    db.prepare(`${publicationSelectFor(showcase, assetMarket)} WHERE p.id = ?`).bind(id),
  ]);
  const row = results.at(-1)?.results[0];
  if (!row || row.owner !== actor) throw new HttpError(404, "NOT_FOUND");
  if (
    row.last_operation !== operation &&
    !(row.state === "unlisted" && row.revision === revision + 1)
  )
    throw new HttpError(409, "REVISION_CONFLICT");
  return json(publicationView(row));
}

export async function ownerPublication(db: D1Database, id: string, actor: string) {
  const row = await loadPublication(db, id);
  if (row.owner !== actor) throw new HttpError(404, "NOT_FOUND");
  return json(publicationView(row));
}
