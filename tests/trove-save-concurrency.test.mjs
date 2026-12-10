import assert from "node:assert/strict";
import test from "node:test";
import { fixture } from "./fixture.mjs";
import { hostWorker } from "./worker-fixture.mjs";

test("同一存档 revision 并发写入只保留赢家的 R2 数据", { timeout: 15000 }, async () => {
  const f = await fixture();
  try {
    const game = await f.request("POST", "/v1/games", {
      slug: "concurrent-save",
      title: "并发存档",
      orientation: "landscape",
      controls: ["touch"],
    });
    assert.equal(game.status, 201);
    const savePath = `/v1/me/games/${game.body.id}/saves/checkpoint`;
    const token = await f.token();
    const worker = await hostWorker();
    const keys = [];
    const { promise, resolve } = Promise.withResolvers();
    const timer = setTimeout(resolve, 3000);
    const env = {
      ...f.env,
      QUARANTINE: {
        async put(key, bytes, options) {
          // 让两个真实请求越过 D1 旧版本读取，强制同时进入存档对象写入阶段。
          const result = await f.bucket.put(key, bytes, options);
          keys.push(key);
          if (keys.length === 2) resolve();
          await promise;
          return result;
        },
        delete: (...args) => f.bucket.delete(...args),
      },
    };
    const values = [{ score: 11 }, { score: 22 }];
    let responses;
    try {
      responses = await Promise.all(
        values.map((data) =>
          worker.fetch(
            new Request(`https://assetlibrary.test${savePath}`, {
              method: "PUT",
              headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
              body: JSON.stringify({ expectedRevision: 0, clientPlatform: "android", data }),
            }),
            env,
          ),
        ),
      );
    } finally {
      clearTimeout(timer);
    }
    assert.equal(new Set(keys).size, 2, "并发候选不得共享 R2 对象键");
    assert.deepEqual(responses.map((response) => response.status).sort(), [200, 409]);
    const winner = responses.findIndex((response) => response.status === 200);
    const ack = await responses[winner].json();
    const read = await f.request("GET", savePath);
    assert.equal(read.status, 200);
    assert.equal(read.body.revision, 1);
    assert.equal(read.body.sha256, ack.sha256);
    assert.deepEqual(read.body.data, values[winner]);
    assert.equal((await f.bucket.list({ prefix: "game-saves/" })).objects.length, 1);
  } finally {
    await f.dispose();
  }
});
