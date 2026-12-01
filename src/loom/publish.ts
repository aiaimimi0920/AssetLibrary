import { hasAssetMarketSchema } from "../assets/taxonomy";
import { HttpError, json, title as parseTitle } from "../http";
import { ContentRejected } from "../inspections/png";
import {
  loomArtFormatPolicy,
  loomCapabilityFormatPolicy,
  loomMcpFormatPolicy,
} from "../inspections/policy";
import { inspectLoomPackage } from "../packages/loom";
import { uuid } from "../page";
import { hasShowcaseSchema } from "../spaces/catalog";
import { objectMatches } from "../uploads/reconcile";
import { objectKey, type UploadEnv } from "../uploads/records";
import { hasLoomMetadataSchema } from "./metadata";

const MAX_PACKAGE_BYTES = 8 * 1024 * 1024;
const VERSION_LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

interface ReceiptRow {
  fingerprint: string;
  status: number;
  response: string;
}

async function sha256Hex(input: Uint8Array | string): Promise<string> {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function readZipBody(request: Request): Promise<Uint8Array> {
  const contentType = request.headers.get("content-type")?.split(";")[0]?.trim() ?? "";
  if (contentType !== "application/zip" && contentType !== "application/octet-stream") {
    throw new HttpError(415, "ZIP_REQUIRED");
  }
  const reader = request.body?.getReader();
  if (!reader) throw new HttpError(400, "UPLOAD_BODY_REQUIRED");
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_PACKAGE_BYTES) {
        await reader.cancel().catch(() => {});
        throw new HttpError(413, "BODY_TOO_LARGE");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (total < 1) throw new HttpError(400, "UPLOAD_BODY_REQUIRED");
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function normalizeLabel(version: string): string {
  const normalized = version.trim().replace(/\+/g, "-");
  if (!VERSION_LABEL_PATTERN.test(normalized)) {
    throw new HttpError(400, "INVALID_VERSION_LABEL");
  }
  return normalized;
}

function policyForKind(kind: "art" | "mcp" | "capability"): string {
  return kind === "art"
    ? loomArtFormatPolicy
    : kind === "mcp"
      ? loomMcpFormatPolicy
      : loomCapabilityFormatPolicy;
}

/** 供已登录 Loom 客户端一步上传、校验并发布原生 Art / MCP / Capability 包至 Trove。 */
export async function loomRoutes(
  request: Request,
  env: UploadEnv,
  principal: string,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== "/v1/loom/publish") return null;
  if (request.method !== "POST") throw new HttpError(405, "METHOD_NOT_ALLOWED");
  if (url.search) throw new HttpError(400, "INVALID_QUERY");

  const key = request.headers.get("idempotency-key") ?? "";
  if (!/^[A-Za-z0-9._:-]{8,128}$/.test(key)) throw new HttpError(400, "INVALID_IDEMPOTENCY_KEY");
  const rawKind = request.headers.get("x-package-kind") ?? "";
  if (rawKind !== "art" && rawKind !== "mcp" && rawKind !== "capability") {
    throw new HttpError(400, "INVALID_KIND");
  }
  const expectedSha256 = (request.headers.get("x-package-sha256") ?? "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(expectedSha256)) throw new HttpError(400, "INVALID_SHA256");
  const requestedResource = request.headers.get("x-resource-id")?.trim() ?? "";
  if (requestedResource && !uuid.test(requestedResource)) {
    throw new HttpError(400, "INVALID_RESOURCE_ID");
  }

  const fingerprint = await sha256Hex(
    JSON.stringify(["loom_publish", rawKind, expectedSha256, requestedResource]),
  );
  const existingReceipt = await env.DB.prepare(
    "SELECT fingerprint, status, response FROM mutation_requests WHERE principal = ? AND request_key = ?",
  )
    .bind(principal, key)
    .first<ReceiptRow>();
  if (existingReceipt) {
    if (existingReceipt.fingerprint !== fingerprint) {
      throw new HttpError(409, "IDEMPOTENCY_CONFLICT");
    }
    await request.body?.cancel().catch(() => {});
    return json(JSON.parse(existingReceipt.response), existingReceipt.status);
  }

  const started = performance.now();
  const bytes = await readZipBody(request);
  const actualSha256 = await sha256Hex(bytes);
  if (actualSha256 !== expectedSha256) throw new HttpError(400, "OBJECT_DIGEST_MISMATCH");

  let inspected: Awaited<ReturnType<typeof inspectLoomPackage>>;
  try {
    inspected = await inspectLoomPackage(bytes, rawKind);
  } catch (error) {
    if (error instanceof ContentRejected) throw new HttpError(422, error.message);
    throw error;
  }

  const meta = inspected.loomPackage;
  if (!meta.packageId) throw new HttpError(422, "PACKAGE_MANIFEST_INVALID");
  const label = normalizeLabel(meta.version || "0.1.0");
  const resourceTitle = parseTitle(meta.name || meta.packageId);
  const summary = (meta.description || "").slice(0, 160);
  const detail = (meta.description || "").slice(0, 2000);
  const policy = policyForKind(rawKind);

  const [showcase, assetMarket, loomMetaTable] = await Promise.all([
    hasShowcaseSchema(env.DB),
    hasAssetMarketSchema(env.DB),
    hasLoomMetadataSchema(env.DB),
  ]);

  let existingResource: { id: string; revision: number } | null = null;
  if (requestedResource) {
    const row = await env.DB.prepare(
      "SELECT id, owner, kind, state, revision FROM resources WHERE id = ?",
    )
      .bind(requestedResource)
      .first<{ id: string; owner: string; kind: string; state: string; revision: number }>();
    if (!row || row.owner !== principal || row.state !== "draft") {
      throw new HttpError(404, "NOT_FOUND");
    }
    if (row.kind !== rawKind) throw new HttpError(409, "RESOURCE_KIND_MISMATCH");
    existingResource = { id: row.id, revision: row.revision };
  } else if (loomMetaTable && meta.qualifiedId) {
    existingResource = await env.DB.prepare(
      `SELECT r.id, r.revision FROM loom_package_metadata m
       JOIN versions v ON v.id = m.version_id
       JOIN resources r ON r.id = v.resource_id
       WHERE r.owner = ? AND r.kind = ? AND r.state = 'draft' AND m.qualified_id = ?
       ORDER BY m.updated_at DESC LIMIT 1`,
    )
      .bind(principal, rawKind, meta.qualifiedId)
      .first<{ id: string; revision: number }>();
  }

  const resourceId = existingResource?.id ?? crypto.randomUUID();
  if (existingResource) {
    const duplicate = await env.DB.prepare(
      `SELECT v.id AS version_id, v.sha256, p.id AS publication_id, p.state AS publication_state
       FROM versions v LEFT JOIN publications p ON p.version_id = v.id
       WHERE v.resource_id = ? AND v.label = ?`,
    )
      .bind(resourceId, label)
      .first<{
        version_id: string;
        sha256: string;
        publication_id: string | null;
        publication_state: string | null;
      }>();
    if (duplicate) {
      if (
        duplicate.sha256 === actualSha256 &&
        duplicate.publication_id &&
        duplicate.publication_state === "published"
      ) {
        return json({
          publicationId: duplicate.publication_id,
          resourceId,
          versionId: duplicate.version_id,
          globalId: `trove:${resourceId}`,
          kind: rawKind,
          label,
          sha256: actualSha256,
          size: bytes.byteLength,
          policy,
          loomPackage: meta,
        });
      }
      throw new HttpError(409, "VERSION_ALREADY_EXISTS");
    }
  }

  const uploadId = crypto.randomUUID();
  const inspectionId = crypto.randomUUID();
  const versionId = crypto.randomUUID();
  const publicationId = crypto.randomUUID();
  const operationId = crypto.randomUUID();
  const msNow = Date.now();
  const isoNow = new Date(msNow).toISOString();
  const resourceRevision = existingResource ? existingResource.revision + 1 : 1;

  const stored = await env.QUARANTINE.put(
    objectKey({ resource_id: resourceId, id: uploadId }),
    bytes,
    {
      onlyIf: new Headers({ "If-None-Match": "*" }),
      sha256: actualSha256,
      httpMetadata: { contentType: "application/octet-stream", cacheControl: "private, no-store" },
    },
  );
  if (
    !stored ||
    !objectMatches(
      { expected_size: bytes.byteLength, sha256: actualSha256, etag: stored.etag },
      stored,
    )
  ) {
    throw new HttpError(409, "UPLOAD_OBJECT_INVALID");
  }

  const inspectionResult = JSON.stringify({
    ...inspected,
    scanStatus: "not_scanned",
    bytesRead: bytes.byteLength,
    sha256: actualSha256,
    elapsedMs: Math.max(1, Math.round(performance.now() - started)),
  });
  const responseBody = {
    publicationId,
    resourceId,
    versionId,
    globalId: `trove:${resourceId}`,
    kind: rawKind,
    label,
    sha256: actualSha256,
    size: bytes.byteLength,
    policy,
    loomPackage: meta,
  };
  const responseText = JSON.stringify(responseBody);

  const statements: D1PreparedStatement[] = [
    env.DB.prepare(
      `INSERT INTO mutation_requests(principal, request_key, fingerprint, operation_id, status, response, created_at)
       VALUES (?, ?, ?, ?, 201, ?, ?) ON CONFLICT(principal, request_key) DO NOTHING`,
    ).bind(principal, key, fingerprint, operationId, responseText, isoNow),
  ];
  const gate = "EXISTS (SELECT 1 FROM mutation_requests WHERE operation_id = ?)";

  if (existingResource) {
    statements.push(
      env.DB.prepare(
        `UPDATE resources SET title = ?, revision = ?, updated_at = ?
         WHERE id = ? AND owner = ? AND state = 'draft' AND revision = ? AND ${gate}`,
      ).bind(
        resourceTitle,
        resourceRevision,
        isoNow,
        resourceId,
        principal,
        existingResource.revision,
        operationId,
      ),
    );
  } else {
    statements.push(
      env.DB.prepare(
        `INSERT INTO resources(id, owner, kind, title, state, revision, created_at, updated_at)
         SELECT ?, ?, ?, ?, 'draft', 1, ?, ? WHERE ${gate}`,
      ).bind(resourceId, principal, rawKind, resourceTitle, isoNow, isoNow, operationId),
    );
  }

  const resourceReady =
    "EXISTS (SELECT 1 FROM resources WHERE id = ? AND owner = ? AND revision = ?)";
  statements.push(
    env.DB.prepare(
      `INSERT INTO audit_events(operation_id, principal, resource_id, action, revision, created_at)
       SELECT ?, ?, id, 'loom_publish', revision, ? FROM resources
       WHERE id = ? AND owner = ? AND revision = ? AND ${gate}`,
    ).bind(operationId, principal, isoNow, resourceId, principal, resourceRevision, operationId),
  );

  if (showcase) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO resource_profiles(resource_id, space, summary, detail)
         SELECT ?, 'loom', ?, ? WHERE ${gate} AND ${resourceReady}
         ON CONFLICT(resource_id) DO UPDATE SET
           space = 'loom',
           summary = excluded.summary,
           detail = excluded.detail`,
      ).bind(resourceId, summary, detail, operationId, resourceId, principal, resourceRevision),
    );
  }

  statements.push(
    env.DB.prepare(
      `INSERT INTO uploads(id, resource_id, owner, expected_size, sha256, state, revision, etag,
         expires_at, reconcile_at, created_at, updated_at, last_operation)
       SELECT ?, ?, ?, ?, ?, 'quarantined', 1, ?, ?, ?, ?, ?, ?
       WHERE ${gate} AND ${resourceReady}`,
    ).bind(
      uploadId,
      resourceId,
      principal,
      bytes.byteLength,
      actualSha256,
      stored.etag,
      msNow + 86_400_000,
      msNow + 3_600_000,
      msNow,
      msNow,
      operationId,
      operationId,
      resourceId,
      principal,
      resourceRevision,
    ),
    env.DB.prepare(
      `INSERT INTO upload_events(operation_id, upload_id, actor, state, revision, created_at)
       SELECT ?, id, ?, 'quarantined', 1, ? FROM uploads WHERE id = ? AND last_operation = ?`,
    ).bind(crypto.randomUUID(), principal, msNow, uploadId, operationId),
    env.DB.prepare(
      `INSERT INTO inspections(id, upload_id, policy, upload_revision, expected_size, sha256, etag,
         state, revision, attempts, lease_token, lease_until, next_attempt_at, error, result,
         created_at, updated_at, last_operation)
       SELECT ?, id, ?, 1, expected_size, sha256, etag, 'passed', 1, 1, NULL, ?, ?, NULL, ?, ?, ?, ?
       FROM uploads WHERE id = ? AND last_operation = ?`,
    ).bind(
      inspectionId,
      policy,
      msNow,
      msNow,
      inspectionResult,
      msNow,
      msNow,
      operationId,
      uploadId,
      operationId,
    ),
    env.DB.prepare(
      `INSERT INTO inspection_events(operation_id, inspection_id, actor, state, revision, created_at)
       SELECT ?, id, 'system:loom-native-format', 'passed', 1, ?
       FROM inspections WHERE id = ? AND last_operation = ?`,
    ).bind(crypto.randomUUID(), msNow, inspectionId, operationId),
    env.DB.prepare(
      `INSERT INTO versions(id, resource_id, label, resource_revision, title, kind, upload_id,
         upload_revision, expected_size, sha256, etag, inspection_id, inspection_revision,
         inspection_policy, state, revision, reviewer, review_decision, review_reason, reviewed_at,
         created_at, updated_at, last_operation)
       SELECT ?, ?, ?, ?, ?, ?, u.id, u.revision, u.expected_size, u.sha256, u.etag,
         i.id, i.revision, i.policy, 'approved', 1, 'system:loom-native-format', 'approved',
         'Validated Loom native package manifest and archive layout', ?, ?, ?, ?
       FROM uploads u JOIN inspections i ON i.upload_id = u.id
       WHERE u.id = ? AND u.last_operation = ? AND i.id = ?`,
    ).bind(
      versionId,
      resourceId,
      label,
      resourceRevision,
      resourceTitle,
      rawKind,
      msNow,
      msNow,
      msNow,
      operationId,
      uploadId,
      operationId,
      inspectionId,
    ),
    env.DB.prepare(
      `INSERT INTO version_events(operation_id, version_id, actor, action, revision, reason, created_at)
       SELECT ?, id, ?, 'approved', 1, review_reason, ? FROM versions WHERE id = ? AND last_operation = ?`,
    ).bind(crypto.randomUUID(), principal, msNow, versionId, operationId),
  );

  if (showcase) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO version_profiles(version_id, space, summary, detail, cover_key, cover_sha256, cover_size, cover_width, cover_height)
         SELECT v.id, COALESCE(rp.space, 'loom'), COALESCE(rp.summary, ''), COALESCE(rp.detail, ''),
           rp.cover_key, rp.cover_sha256, rp.cover_size, rp.cover_width, rp.cover_height
         FROM versions v LEFT JOIN resource_profiles rp ON rp.resource_id = v.resource_id
         WHERE v.id = ? AND v.last_operation = ?`,
      ).bind(versionId, operationId),
    );
  }
  if (assetMarket) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO version_asset_attributes(version_id, category, style, formats, license)
         SELECT v.id, COALESCE(ra.category, 'general'), COALESCE(ra.style, 'general'),
           COALESCE(ra.formats, '[]'), COALESCE(ra.license, 'unspecified')
         FROM versions v LEFT JOIN resource_asset_attributes ra ON ra.resource_id = v.resource_id
         WHERE v.id = ? AND v.last_operation = ?`,
      ).bind(versionId, operationId),
    );
  }
  if (loomMetaTable) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO loom_package_metadata(version_id, qualified_id, metadata_json, updated_at)
         SELECT id, ?, ?, ? FROM versions WHERE id = ? AND last_operation = ?`,
      ).bind(meta.qualifiedId, JSON.stringify(meta), msNow, versionId, operationId),
    );
  }

  statements.push(
    env.DB.prepare(
      `INSERT INTO publications(id, version_id, version_revision, scan_result, state, revision,
         created_at, updated_at, last_operation)
       SELECT ?, id, revision, ?, 'published', 1, ?, ?, ?
       FROM versions WHERE id = ? AND last_operation = ?`,
    ).bind(publicationId, inspectionResult, msNow, msNow, operationId, versionId, operationId),
    env.DB.prepare(
      `INSERT INTO publication_events(operation_id, publication_id, actor, action, revision, created_at)
       SELECT ?, id, ?, 'published', 1, ? FROM publications WHERE id = ? AND last_operation = ?`,
    ).bind(crypto.randomUUID(), principal, msNow, publicationId, operationId),
    env.DB.prepare("SELECT id FROM publications WHERE id = ?").bind(publicationId),
  );

  const results = await env.DB.batch<{ id: string }>(statements);
  const createdPub = results.at(-1)?.results[0];
  if (!createdPub) {
    await env.QUARANTINE.delete(objectKey({ resource_id: resourceId, id: uploadId })).catch(
      () => {},
    );
    throw new HttpError(409, "REVISION_CONFLICT");
  }
  return json(responseBody, 201);
}
