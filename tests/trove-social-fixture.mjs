import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

export async function seedPublication(f, slug, owner = "user:author") {
  const game = await f.request(
    "POST",
    "/v1/games",
    { slug, title: slug, summary: "", orientation: "landscape", controls: ["touch"] },
    { principal: owner },
  );
  assert.equal(game.status, 201);
  return seedVersionAndPublication(f.db, game.body.id, slug, 1);
}

// 最小已审核数据；上传与审核链由 trove-games.test.mjs 覆盖。
export async function seedVersionAndPublication(db, gameId, title, revision) {
  const versionId = randomUUID();
  const publicationId = randomUUID();
  await db.batch([
    db
      .prepare(
        `INSERT INTO game_versions
         (id, game_id, label, game_revision, title, summary, orientation, controls_json,
          entry_path, total_bytes, file_count, boot_files_json, manifest_json,
          state, revision, created_at, updated_at)
         VALUES (?, ?, 'v1', ?, ?, '', 'landscape', '["touch"]', 'index.html', 1, 1,
          '["index.html"]', '{}', 'approved', 1, 1, 1)`,
      )
      .bind(versionId, gameId, revision, title),
    db
      .prepare(
        `INSERT INTO game_publications
         (id, game_id, version_id, version_revision, state, revision, published_at, updated_at)
         VALUES (?, ?, ?, 1, 'published', 1, 1, 1)`,
      )
      .bind(publicationId, gameId, versionId),
  ]);
  return publicationId;
}
