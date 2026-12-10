import assert from "node:assert/strict";
import test from "node:test";
import { naccountFixture } from "./naccount-fixture.mjs";
import { seedVersionAndPublication } from "./trove-social-fixture.mjs";

test("Loom 独立客户端使用 NAccount 主体创建并读取三类资源，网页会话保持", async () => {
  const f = await naccountFixture();
  try {
    const token = await f.issueToken({ azp: "loom-client" });
    const headers = { Authorization: `Bearer ${token}` };
    assert.equal((await f.request("/v1/me", { headers })).status, 401);
    f.env.NACCOUNT_NATIVE_CLIENT_ID = "loom-client";
    const identity = await f.request("/v1/me", { headers });
    assert.equal(identity.status, 200);
    assert.equal((await identity.json()).principal, "naccount-user-1");
    for (const kind of ["art", "capability", "application"]) {
      const response = await f.request("/v1/resources", {
        method: "POST",
        headers: {
          ...headers,
          "Content-Type": "application/json",
          "Idempotency-Key": crypto.randomUUID(),
          Origin: null,
        },
        body: JSON.stringify({ kind, title: `Loom ${kind}` }),
      });
      assert.equal(response.status, 201);
    }
    const list = await f.request("/v1/me/resources", { headers });
    assert.equal((await list.json()).items.length, 3);
    const browser = await f.login();
    assert.equal(
      (
        await f.request("/v1/me", {
          headers: {
            Authorization: `Bearer ${await f.issueToken({ azp: "loom-client", iss: "https://naccount-auth.aiaimimi.com" })}`,
          },
        })
      ).status,
      401,
    );
    assert.equal((await f.request("/v1/me", browser)).status, 200);
    assert.equal(
      (await f.request("/v1/me", { headers: { Authorization: `Bearer ${await f.issueToken()}` } }))
        .status,
      401,
    );
    f.remote.active = false;
    assert.equal((await f.request("/v1/me", { headers })).status, 401);
  } finally {
    await f.dispose();
  }
});

test("Trove 原生身份只可使用玩家接口，不继承 Loom、创作或审核权限", async () => {
  const f = await naccountFixture();
  try {
    f.env.NACCOUNT_NATIVE_CLIENT_ID = "loom-client";
    f.env.NACCOUNT_TROVE_CLIENT_ID = "trove-client";
    const token = await f.issueToken({ azp: "trove-client" });
    const headers = { Authorization: `Bearer ${token}` };
    const author = await f.login();
    const game = await f.request("/v1/games", {
      ...author,
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
      body: JSON.stringify({
        slug: "native-trove-fixture",
        title: "Native Trove",
        summary: "",
        orientation: "landscape",
        controls: ["touch"],
      }),
    });
    assert.equal(game.status, 201);
    const pubId = await seedVersionAndPublication(f.db, (await game.json()).id, "Native Trove", 1);
    const social = `/v1/me/games/${pubId}/social`;
    assert.equal((await f.request("/v1/me", { headers })).status, 200);
    const like = await f.request(`${social}/like`, {
      method: "PUT",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(like.status, 200);
    assert.equal((await (await f.request(social, { headers })).json()).liked, true);
    assert.equal((await f.request("/v1/me/game-social?kind=like", { headers })).status, 200);
    const profile = await f.request("/v1/me/game-creator", {
      method: "PUT",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ displayName: "Trove 作者", bio: "" }),
    });
    assert.equal(profile.status, 200);
    assert.equal((await profile.json()).creator.displayName, "Trove 作者");
    for (const [method, path] of [
      ["GET", "/v1/me/resources"],
      ["POST", "/v1/games"],
      ["GET", "/v1/game-reviews"],
      ["GET", "/auth/session"],
    ]) {
      const response = await f.request(path, { method, headers });
      if (path === "/auth/session") {
        assert.deepEqual(await response.json(), { enabled: true, principal: null });
      } else {
        assert.equal(response.status, 401, path);
      }
    }
    assert.equal((await f.request(social, { headers, cookie: "unknown=value" })).status, 401);
    f.remote.active = false;
    assert.equal((await f.request(social, { headers })).status, 401);
    f.env.NACCOUNT_TROVE_CLIENT_ID = "loom-client";
    assert.equal((await f.request("/v1/me", { headers })).status, 503);
  } finally {
    await f.dispose();
  }
});
