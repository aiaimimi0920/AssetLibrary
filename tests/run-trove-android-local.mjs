import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fixture } from "./fixture.mjs";
import { seedPublication } from "./trove-social-fixture.mjs";

// 仅供开发人员主动运行；不连外网，不使用真实账号，也不替用户安装或选择设备。
const [adbPath, serial] = process.argv.slice(2);
if (!adbPath || !serial)
  throw new Error("Usage: node tests/run-trove-android-local.mjs <adb-path> <serial>");
async function adb(...args) {
  try {
    return (await promisify(execFile)(adbPath, ["-s", serial, ...args], { timeout: 90000 })).stdout;
  } catch {
    // 子进程参数中使用短期测试 JWT；失败时不回显命令参数。
    throw new Error(`本地 adb ${args[0]} 失败`);
  }
}

const f = await fixture();
let mapping;
try {
  const first = await seedPublication(f, "android-first-game");
  const second = await seedPublication(f, "android-second-game");
  const origin = await f.mf.ready;
  assert.ok(["127.0.0.1", "localhost"].includes(origin.hostname), "联调 Worker 必须监听回环");
  const local = `tcp:${origin.port}`;
  await adb("reverse", "--no-rebind", local, local);
  mapping = local;
  const output = await adb(
    "shell",
    "am",
    "instrument",
    "-w",
    "-e",
    "port",
    origin.port,
    "-e",
    "first",
    first,
    "-e",
    "second",
    second,
    "-e",
    "token",
    await f.token("user:android-fixture"),
    "com.aiaimimi.trove.test/com.aiaimimi.trove.core.TroveSocialInstrumentation",
  );
  console.log(output);
  assert.match(output, /TROVE_ANDROID_SOCIAL_OK/);
} finally {
  try {
    if (mapping) await adb("reverse", "--remove", mapping);
  } finally {
    await f.dispose();
  }
}
