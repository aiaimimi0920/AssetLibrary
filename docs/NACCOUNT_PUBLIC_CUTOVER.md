# AssetLibrary 接入 NAccount 3.5.1

2026-12-04，本地候选 `0.4.20`。NAccount 仍是原账号系统，唯一正式 issuer 改为
`https://auth.aiaimimi.com`。`https://account.aiaimimi.com/` 仅供用户进入个人中心；
不用于登录回调、令牌请求或签名验证。以
[固定版本的公网接入合同](https://github.com/aiaimimi0920/NAccount/blob/94640a9fe84f31e1fd7585a5fe18801b4aae642d/docs/PUBLIC_INTEGRATION.md)
和该提交记录的同实例切换回执为准。

## 认证与业务归属

- 网页继续使用独立 SPA 登记以及既有 `/auth/callback`。按固定 issuer 读取并校验
  Discovery 的端点归属、`S256`、`none`、`RS256`，不跟随令牌等请求的重定向。
  登录绑定浏览器、一次性 `state`、PKCE、原 `client_id` 和 `redirect_uri`；兑换不提供 client secret。
  校验 ID Token 的签名、issuer、audience、`azp`（若存在）、`iat`、`exp` 和主体，
  并核对 access token 和在线 UserInfo 的 `sub`。NAccount 本版不承诺回传 `nonce`。
- Web 与 Loom 的业务凭据仍分别校验自己的 client；Loom 直接传用户 access token，
  不能用 ID Token、网页 client token 或服务 token 访问私有 API。私有访问仍在线调用
  UserInfo 核验账号状态，不用邮箱或昵称作主体，不放宽资源授权。
- 新会话与交易只在新认证上下文有效；旧会话和未完成登录不能继续，过期后由既有维护
  清理。不申请 `offline_access`、不保存 refresh token，也不把旧令牌送到新域。
  退出先废止本地会话，再携带独立、一次性的 `state` 回到已登记的 `/auth/callback`；
  NAccount 不可用时仍退出本地会话，但不宣称退出了 SSO。
- 本实例的 D1 主体键原本就是单发行方命名空间中的不透明 `sub`，不是邮箱，也没有保存
  旧 issuer 字符串。此次只对已知的正式站点和原网页 client 实施一次受控 issuer 迁移：
  NAccount 回执证明原 D1/KV 和账号未重建，固定源码的 ID Token 与 UserInfo 均从
  `user.authId` 生成 `sub`。因此不重写 D1 业务主体、审核主体或 R2，更不自动合并账号。
  上线后仍须用原账号核对已有私有资源归属。

## 部署与验收

正式站点继续使用原 SpringBok 实例、原 D1/R2、原两个公开 client ID 和会话密钥 binding。
SpringBok 普通 update 保留原 `configuration`；只允许该特定站点在遗留配置名义下从原
Worker binding 切换到新 issuer。上传和读回一律要求新 issuer；不是运行时双域兼容。
新建实例仅接受新 issuer，独立 verify 不创建会话。不会创建新 NAccount 应用或修改已有登记。

匿名预检已确认：品牌入口只固定跳转、不透传查询或设置会话 Cookie；新 Discovery 和 RSA
JWKS 可用；AssetLibrary 的原网页 client 识别原回调、登出按原回调返回 `state`；原 Loom
client 对已登记的 loopback 地址匿名返回 `login_required`。这些都不是实际令牌兑换或账号登录。

## 本地验证结果

- `pnpm test` 构建 Worker 候选并执行 447 项：446 通过、0 失败，1 项完整 Loom 包测试默认
  跳过。覆盖新签发合同、旧令牌和会话拒绝、已有私有资源归属、一次性回跳、退出及 SBA 原实例保护。
- 用该 Worker bundle 的本地 Node 宿主和隔离 D1 连接真实 NAccount，验证登录发起 `303`、
  `prompt=none` 回跳 `login_required`、相同 `state` 安全消费以及重放 `400`；没有使用真实账号
  或访问生产 AssetLibrary 的业务数据，不属于真实登录成功。
- `pnpm check`、`pnpm typecheck`、`pnpm sizecheck` 和 `git diff --check` 通过。
  发布前仅将开发依赖 `miniflare > ws` 从 `8.21.0` 锁定到 `8.23.0`，修复
  HIGH `GHSA-37g9-w4hg-h9qr`；`pnpm install --frozen-lockfile` 和
  `pnpm audit --audit-level=low` 通过，未放宽 CI 门禁。

## `0.4.20` 未上线与 `0.4.21` 修复

[首次更新任务运行](https://github.com/aiaimimi0920/SpringBok/actions/runs/47162156136)
已生成并读回原 D1 私有备份，但 `ASSETLIBRARY_DATA_PRESERVATION_UNCONFIRMED` 阻止了新 Worker 上传。
平台验签回执为 `unknown`，线上仍为 `0.4.19`。只读比对原备份和当前 D1：全部 26 张表行数
一致，15 张非空表中 14 张的整行摘要一致。14 条上传记录均为 `quarantined`；按上传 ID
逐列核对，仅下次对账时间 `uploads.reconcile_at` 变动。它由原 Worker 的定时对账通过
`scheduleCheck` 更新，不改变上传业务状态、revision、对象摘要或审计。16 个迁移摘要均
与当前版本一致。

`0.4.21` 的部署保全仅允许 `quarantined` 上传的有效调度时间变化；仍比较所有表的其余列、
旧行数量和外键。修复绑定精确失败任务、运行、请求与结果摘要及原私有备份：检查原线上
`0.4.19` 和同一 D1/R2，重读原备份并验证原业务行仍在，迁移登记仅做只读校验，再生成独立
新备份、验证原 R2 业务对象并发布。不会重放原更新、恢复备份、修改 Schema 或兼容旧认证。

## 上线验收

以固定源码发布并对原实例更新，核对备份、保数据及独立 `verify`。真实浏览器须验证登录、
原私有资源与退出；新版 Loom 的桌面登录和私有 API 另验。若写后状态未知，先核回执和
实际 binding，不重放；旧域已退役，不把回退到旧认证当成恢复手段。
