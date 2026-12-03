import assert from "node:assert/strict";
import test from "node:test";
import { naccountFixture } from "./naccount-fixture.mjs";

test("只信任固定 issuer 发布的 Discovery，缺少 none 或端点越界不开始登录", async () => {
  const f = await naccountFixture();
  try {
    for (const metadata of [
      { issuer: "https://naccount-auth.aiaimimi.com" },
      { token_endpoint_auth_methods_supported: ["client_secret_basic"] },
      { token_endpoint: "https://account.aiaimimi.com/oauth2/v1/token" },
    ]) {
      f.remote.metadata = metadata;
      const response = await f.request("/auth/login", { method: "POST" });
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { error: "NACCOUNT_DISCOVERY_INVALID" });
      assert.equal(response.headers.get("set-cookie"), null);
    }
    assert.equal((await f.db.prepare("SELECT count(*) AS n FROM auth_transactions").first()).n, 0);
    assert.ok(f.remote.calls.every((url) => url.endsWith("openid-configuration")));
  } finally {
    await f.dispose();
  }
});

test("ID Token 必须验证 issuer、aud、azp、有效期及主体，不能代替 access token", async () => {
  const f = await naccountFixture();
  try {
    for (const overrides of [
      { aud: "another-client" },
      { iss: "https://naccount-auth.aiaimimi.com" },
      { azp: "another-client" },
      { sub: "another-user" },
      { exp: 1 },
      { iat: Math.floor(Date.now() / 1000) + 60 },
    ]) {
      f.remote.idClaims = overrides;
      const flow = await f.start();
      const result = await f.request(flow.path, { cookie: flow.flowCookie });
      assert.match(result.headers.get("location"), /auth=failed$/);
    }
    f.remote.idClaims = {};
    f.remote.omitIdToken = true;
    const flow = await f.start();
    assert.match(
      (await f.request(flow.path, { cookie: flow.flowCookie })).headers.get("location"),
      /auth=failed$/,
    );
    assert.equal((await f.db.prepare("SELECT count(*) AS n FROM auth_sessions").first()).n, 0);
    assert.ok(!f.remote.calls.some((url) => url.endsWith("/userinfo")));
    f.env.NACCOUNT_NATIVE_CLIENT_ID = "loom-client";
    assert.equal(
      (await f.request("/v1/me", { headers: { Authorization: `Bearer ${f.remote.idToken}` } }))
        .status,
      401,
    );
  } finally {
    await f.dispose();
  }
});

test("认证服务不可用时仍可退出本地会话，不伪造 SSO 登出", async () => {
  const f = await naccountFixture();
  const now = Date.now;
  try {
    const login = await f.login();
    f.remote.available = false;
    Date.now = () => now() + 301000;
    const result = await f.request("/auth/logout", { ...login, method: "POST" });
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { logoutUrl: null });
    assert.equal((await f.request("/v1/me", login)).status, 401);
  } finally {
    Date.now = now;
    await f.dispose();
  }
});

test("回调拒绝重复参数和混合成功/错误；已绑定的错误回跳只消费一次", async () => {
  const f = await naccountFixture();
  try {
    for (const suffix of [
      "&code=single-code",
      "&error=access_denied",
      "&error=access_denied&error=login_required",
    ]) {
      const { flowCookie, path } = await f.start();
      const result = await f.request(`${path}${suffix}`, { cookie: flowCookie });
      assert.match(result.headers.get("location"), /auth=failed$/);
      assert.equal((await f.request(path, { cookie: flowCookie })).status, 400);
    }
    const flow = await f.start();
    assert.equal(
      (
        await f.request(`${flow.path}&state=${flow.url.searchParams.get("state")}`, {
          cookie: flow.flowCookie,
        })
      ).status,
      400,
    );
    const denied = flow.path.replace("code=single-code", "error=access_denied");
    assert.equal((await f.request(denied)).status, 400);
    const response = await f.request(denied, { cookie: flow.flowCookie });
    assert.equal(response.headers.get("location"), `${f.env.APP_ORIGIN}/?auth=failed`);
    assert.equal((await f.request(denied, { cookie: flow.flowCookie })).status, 400);
    assert.ok(!f.remote.calls.some((url) => url.endsWith("/token")));
  } finally {
    await f.dispose();
  }
});

test("新 issuer 验证出的同一 sub 可以读取已存在的私有资源", async () => {
  const f = await naccountFixture();
  try {
    const previous = await f.request("/v1/me/resources");
    assert.equal(previous.status, 401);
    const now = new Date().toISOString();
    const seed = await f.db
      .prepare(
        "INSERT INTO resources(id,owner,kind,title,state,revision,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",
      )
      .bind(crypto.randomUUID(), "naccount-user-1", "art", "既有资源", "draft", 1, now, now)
      .run();
    assert.equal(seed.meta.changes, 1);
    const login = await f.login();
    const list = await f.request("/v1/me/resources", login);
    assert.equal(list.status, 200);
    assert.equal((await list.json()).items[0].title, "既有资源");
  } finally {
    await f.dispose();
  }
});
