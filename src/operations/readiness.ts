import { json } from "../http";
import type { IdentityConfig } from "../identity";
import { fixedVerificationKeys } from "../identity/keys";
import { type NAccountEnv, naccountConfig } from "../identity/naccount-config";
import type { DeploymentEnv } from "../scanner/deployment";
import type { UploadEnv } from "../uploads/records";

const tables = [
  "resources",
  "resource_members",
  "mutation_requests",
  "audit_events",
  "uploads",
  "upload_events",
  "inspections",
  "inspection_events",
  "versions",
  "version_events",
  "publications",
  "publication_events",
  "download_grants",
  "download_grant_events",
  "download_tickets",
];
const gameTables = [
  "games",
  "game_blobs",
  "game_versions",
  "game_version_files",
  "game_version_slices",
  "game_publications",
  "game_preview_tickets",
  "game_saves",
  "game_events",
  "game_creators",
  "game_reactions",
  "game_creator_follows",
];

async function hasTables(db: D1Database, required: string[]) {
  const row = await db
    .prepare(`SELECT count(*) AS n FROM sqlite_schema
      WHERE type = 'table' AND name IN (${required.map(() => "?").join(",")})`)
    .bind(...required)
    .first<{ n: number }>();
  return row?.n === required.length;
}

function storageReady(bucket: R2Bucket) {
  return probe(async () => {
    // 保留键不属于任何业务前缀；缺对象也表示 HEAD 调用成功。
    await bucket.head("__assetlibrary_readiness_probe__");
    return true;
  });
}

async function probe(action: () => Promise<boolean>) {
  try {
    return (await action()) ? "available" : "unavailable";
  } catch {
    return "unavailable";
  }
}

/** 仅做固定的只读依赖探测；不公开账号、公钥、业务计数、对象或内部异常。 */
export async function readiness(env: UploadEnv & IdentityConfig & NAccountEnv & DeploymentEnv) {
  const [identity, database, storage] = await Promise.all([
    probe(async () => {
      if (env.NACCOUNT_ISSUER) {
        naccountConfig(env);
        return true;
      }
      if (!env.AUTH_ISSUER || !env.AUTH_AUDIENCE) return false;
      await fixedVerificationKeys(env);
      return true;
    }),
    probe(() =>
      hasTables(
        env.DB,
        env.NACCOUNT_ISSUER ? [...tables, "auth_sessions", "auth_transactions"] : tables,
      ),
    ),
    storageReady(env.QUARANTINE),
  ]);
  const ready = [identity, database, storage].every((state) => state === "available");
  return json(
    {
      service: "assetlibrary",
      scope: "private_dependencies",
      status: ready ? "ready" : "degraded",
      checks: { identity, database, storage },
      distribution: {
        status: "available",
        mode: "unscanned-packages",
        malwareScanning: "not_required",
      },
    },
    ready ? 200 : 503,
  );
}

export async function gameReadiness(env: Pick<UploadEnv, "DB" | "QUARANTINE">) {
  const [database, storage] = await Promise.all([
    probe(() => hasTables(env.DB, gameTables)),
    storageReady(env.QUARANTINE),
  ]);
  const ready = database === "available" && storage === "available";
  return json(
    { status: ready ? "ready" : "degraded", checks: { database, storage } },
    ready ? 200 : 503,
  );
}
