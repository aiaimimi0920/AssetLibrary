import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fixture } from "./fixture.mjs";
import { seedPublication, seedVersionAndPublication } from "./trove-social-fixture.mjs";

test("游戏发布探针区分空目录与社交迁移缺失", async () => {
  const f = await fixture();
  try {
    const read = (path) => f.request("GET", path, undefined, { token: null });
    const ready = await read("/readyz/games");
    assert.equal(ready.status, 200);
    assert.deepEqual(ready.body, {
      status: "ready",
      checks: { database: "available", storage: "available" },
    });
    assert.deepEqual((await read("/v1/games/feed?limit=1")).body, { items: [], nextAfter: null });
    await f.db.prepare("DROP TABLE game_creator_follows").run();
    const degraded = await read("/readyz/games");
    assert.equal(degraded.status, 503);
    assert.deepEqual(degraded.body, {
      status: "degraded",
      checks: { database: "unavailable", storage: "available" },
    });
    assert.equal((await read("/readyz")).status, 200);
  } finally {
    await f.dispose();
  }
});

test("Trove 作者、作品及互动：公开信息与账号状态分离，重复写幂等，跨作品关注作者，下架不泄漏", async () => {
  const f = await fixture();
  try {
    const first = await seedPublication(f, "first-game");
    const second = await seedPublication(f, "second-game");
    const publicPath = `/v1/games/feed/${first}/social`;
    const ownPath = `/v1/me/games/${first}/social`;
    const viewer = { principal: "user:player" };
    const anonymous = { token: null };
    const get = (path, opts = viewer) => f.request("GET", path, undefined, opts);
    const put = (path, body, opts = viewer) => f.request("PUT", path, body, opts);

    const initial = await get(publicPath, anonymous);
    assert.equal(initial.status, 200);
    assert.equal(initial.body.likeCount, 0);
    assert.equal(initial.body.bookmarkCount, 0);
    assert.equal(initial.body.liked, undefined);
    assert.equal(initial.body.creator.owner, undefined);
    assert.equal((await put(`${ownPath}/like`, { enabled: true }, anonymous)).status, 401);
    assert.equal((await put(`${ownPath}/like`, { enabled: 1 })).status, 400);

    const profile = await put(
      "/v1/me/game-creator",
      { displayName: "机甲作者", bio: "两款独立作品" },
      { principal: "user:author" },
    );
    assert.equal(profile.status, 200);
    assert.equal(profile.body.creator.id, initial.body.creator.id);
    const authorPath = `/v1/games/creators/${profile.body.creator.id}`;
    const firstPage = await get(`${authorPath}?limit=1`, anonymous);
    assert.equal(firstPage.body.creator.displayName, "机甲作者");
    assert.equal(firstPage.body.items.length, 1);
    assert.ok(firstPage.body.nextAfter);
    const nextPage = await get(
      `${authorPath}?limit=1&after=${firstPage.body.nextAfter}`,
      anonymous,
    );
    assert.equal(nextPage.body.items.length, 1);
    assert.notEqual(nextPage.body.items[0].publicationId, firstPage.body.items[0].publicationId);
    assert.equal(nextPage.body.nextAfter, null);
    assert.equal(
      (await put(`${ownPath}/follow`, { enabled: true }, { principal: "user:author" })).status,
      409,
    );

    const concurrent = await Promise.all([
      put(`${ownPath}/like`, { enabled: true }),
      put(`${ownPath}/like`, { enabled: true }),
    ]);
    assert.deepEqual(
      concurrent.map((r) => r.body.likeCount),
      [1, 1],
    );
    assert.equal((await put(`${ownPath}/bookmark`, { enabled: true })).body.bookmarked, true);
    assert.equal((await put(`${ownPath}/follow`, { enabled: true })).body.following, true);
    const newSession = await get(`/v1/me/games/${second}/social`);
    assert.equal(newSession.body.following, true);
    assert.equal(newSession.body.liked, false);
    const stranger = await get(ownPath, { principal: "user:another" });
    assert.equal(stranger.body.liked, false);
    assert.equal(stranger.body.bookmarked, false);
    assert.equal(stranger.body.following, false);
    assert.equal(stranger.body.likeCount, 1);
    assert.equal(
      (await get("/v1/me/game-social?kind=bookmark")).body.items[0].publicationId,
      first,
    );
    assert.equal((await get("/v1/me/game-social?kind=follow")).body.items.length, 2);
    assert.equal((await put(`${ownPath}/like`, { enabled: false })).body.likeCount, 0);
    assert.equal((await put(`${ownPath}/like`, { enabled: false })).body.likeCount, 0);

    await f.db
      .prepare("UPDATE game_publications SET state = 'unlisted' WHERE id = ?")
      .bind(first)
      .run();
    assert.equal((await get(publicPath, anonymous)).status, 404);
    assert.equal((await get(`/v1/games/feed/${first}`, anonymous)).status, 404);
    assert.equal((await put(`${ownPath}/like`, { enabled: true })).status, 404);
    assert.deepEqual((await get("/v1/me/game-social?kind=bookmark")).body.items, []);
    assert.equal((await get(authorPath, anonymous)).body.items[0].publicationId, second);
  } finally {
    await f.dispose();
  }
});

test("0019 保留 0018 的已有作品、发布和存档，并按作者回填", async () => {
  const f = await fixture({ schema: false });
  const migrate = async (name) => {
    const sql = await readFile(new URL(`../db/${name}`, import.meta.url), "utf8");
    const statements = sql.split(";").filter((part) => part.trim());
    await f.db.batch(statements.map((part) => f.db.prepare(part)));
  };
  try {
    await migrate("0018_trove_games.sql");
    for (const [id, owner] of [
      ["g1", "user:one"],
      ["g2", "user:one"],
      ["g3", "user:two"],
    ]) {
      await f.db
        .prepare(`INSERT INTO games
        (id, owner, slug, title, summary, orientation, controls_json, state, revision, created_at, updated_at)
        VALUES (?, ?, ?, ?, '', 'landscape', '["touch"]', 'active', 2, 1, 2)`)
        .bind(id, owner, id, id)
        .run();
    }
    await seedVersionAndPublication(f.db, "g1", "旧作品", 2);
    await f.db
      .prepare(`INSERT INTO game_saves
      (principal, game_id, slot, revision, size, sha256, object_key, client_platform, updated_at)
      VALUES ('user:one', 'g1', 'progress', 3, 10, ?, 'old-save-key', 'android', 5)`)
      .bind("b".repeat(64))
      .run();
    const snapshot = async () =>
      Promise.all(
        ["games", "game_versions", "game_publications", "game_saves"].map(
          async (table) => (await f.db.prepare(`SELECT * FROM ${table}`).all()).results,
        ),
      );
    const before = await snapshot();
    await migrate("0019_trove_game_social.sql");
    assert.deepEqual(await snapshot(), before);
    const { results } = await f.db
      .prepare("SELECT id, owner FROM game_creators ORDER BY owner")
      .all();
    assert.deepEqual(
      results.map((row) => row.owner),
      ["user:one", "user:two"],
    );
    assert.ok(results.every((row) => /^[0-9a-f]{32}$/.test(row.id)));
    assert.notEqual(results[0].id, results[1].id);
  } finally {
    await f.dispose();
  }
});
