# 游戏业务独立拆分记录（`0.4.26` 迁出至 GameWars，历史设计存档）

> **2026-12-17 状态更新（`AssetLibrary 0.4.26`）**：分片秒玩游戏平台业务已正式从 `AssetLibrary` 抽离为两个独立公开仓库：
> - **服务端与 Web 端**：`GameWarsServer`（`https://github.com/aiaimimi0920/GameWarsServer`，正式域名 `https://gamewars.aiaimimi.com`，独立 D1 `gamewars-db` 与私有 R2 `gamewars-objects`）
> - **五端原生客户端与 Rust 核心引擎**：`GameWarsClient`（`https://github.com/aiaimimi0920/GameWarsClient`）
>
> `AssetLibrary 0.4.26`（`1b0fd6101e1a90e8182f9c51ad9ad93d1592b2e4`）已移除本仓中的 `/v1/games/*`、`/v1/game-*`、`/readyz/games` 路由与前端游戏面板，商店导航“游戏 ↗”及历史 `/#games?...` 访问自动跳转至 `https://gamewars.aiaimimi.com`；为遵守 SpringBok 保数据迁移契约，`db/0018_trove_games.sql` 与 `db/0019_trove_game_social.sql` 迁移脚本及已建表结构保留原地、不执行 `DROP`。下文内容仅作为 `0.4.25` 及更早批次的历史架构记录保留，最新协议以 `GameWarsServer/docs/GAMEWARS_PROTOCOL.md` 为准。

本文档记录 `0.4.25` 拆分前 `AssetLibrary`（后端 API、Web `#games` 两态游戏流、`/workspace` 并排审核台与 `pack:game` 打包器）与客户端引擎仓库（`trove-core` Rust 核心、`trove-sdk.js` 与两款实机爽点分片示例游戏）的历史契约与边界。

## 1. 五端产品角色与准入红线

1. **五端矩阵切分**：
   - **移动与平板四端**（① iOS iPhone、② Android 手机、③ iPadOS、④ Android 平板）：纯粹的游玩消费端（推荐流 + 游廊 + 我的游戏与云存档 + 账号合规），不含任何桌面 `.exe` 或 Loom 扩展下载器。
   - **PC 桌面旗舰端**（⑤ Windows / macOS，Tauri 2）与 **Web 端**：完整游玩体验 + 创作者 1 GB 分片上传 + Loom 与素材生态协同。
2. **爽点直达强制适配**：
   - 整包总上限 **1 GiB（`1,073,741,824` bytes）**，单块上限 **32 MiB（`33,554,432` bytes）**，最多 `512` 个文件。
   - 每款上架游戏必须声明 `1–3` 个 `climaxSlices`，每个爽点的实机 H.264 `.mp4` 短片经服务器二进制 `ftyp` + `moov/mvhd` 校验严格落在 **`10.0s–15.0s`（`10,000–15,000` ms）**。
   - 任意爽点的首跳依赖 `unique(entry + bootFiles + presetPath + preloadFiles)` 去重总大小不得超过 **25 MiB（`26,214,400` bytes）**。
   - 从爽点短片点击“秒玩”必须在第 1 帧直接进入短片所示场景与承诺装备（`presetPath`），严禁落回主菜单或植入货不对板内容。

## 2. 保数据增量 Schema（`db/0018_trove_games.sql`）

`0018_trove_games.sql` 为纯新增 `STRICT` 表迁移，**零修改、零重建**既有 26 张业务表：

- `games`：游戏主体、唯一 `slug`、owner、标准画幅（`portrait` / `landscape` / `adaptive`）与状态。
- `game_blobs`：按 `sha256` 全局去重的内容寻址文件块登记（含 `.mp4` 实测 `duration_ms`），字节存于私有 R2 `game-blobs/<sha256>`。
- `game_versions`、`game_version_files`、`game_version_slices`：不可变版本快照、路径映射与 `1–3` 个爽点切片契约。
- `game_publications`：公开上架状态（`published` / `unlisted`）。下架后回源立即拒绝分享和播放，列表热点缓存按机房清理，其他机房按 TTL 到期；已下载的文件不可回收。
- `game_preview_tickets`：供 owner 与独立审核员在不透明源沙箱内实测未发布版本的 10 分钟随机能力票据（仅存 SHA-256 摘要）。
- `game_saves`：按 `(principal, game_id, slot)` 隔离的云存档索引。JSON 请求上限 `512 KiB`，每人每游戏最多 16 槽。采用 CAS `expectedRevision`，并发候选各用独立 R2 对象，避免失败方误删赢家的数据。
- `game_events`：绑定 `mutation_requests(operation_id)` 的幂等审计事件。

## 3. HTTP API 与不透明源沙箱隔离

| 路由 | 鉴权 | 说明 |
| --- | --- | --- |
| `GET /v1/games/feed` | 公开（SWR 边缘缓存） | 分片秒玩信息流，返回概览短片、`climaxSlices` 及首跳预热清单 |
| `GET \| HEAD /v1/games/play/:pubId/*path` | 公开（校验 `published`） | 流式返回已上架游戏文件，支持 HTTP `Range` `206` 与 ETag `304` |
| `GET \| HEAD /v1/games/preview/:ticket/*path` | 短期能力票据 | 审核员/owner 隔离实测流，`Cache-Control: private, no-store` |
| `POST /v1/games` / `GET /v1/me/games` | 登录身份 | 登记新游戏与查询本人游戏列表 |
| `POST /v1/games/:id/versions` | Owner | 校验 `trove.game.json` 与首跳预算，返回差量 `missingBlobs` |
| `PUT /v1/games/:id/versions/:verId/blobs/:sha256` | Owner | `FixedLengthStream` + R2 `sha256` 上传缺失块并校验 `.mp4` 时长 |
| `POST /v1/games/:id/versions/:verId/submit` | Owner | 核对全部块就绪与 R2 `head` 后提交独立审核 |
| `GET /v1/game-reviews` | 部署审核名单 | 查询他人待审分片游戏版本 |
| `POST /v1/game-versions/:verId/preview-tickets` | Owner / 审核名单 | 签发 10 分钟并排核验预览票据 |
| `POST /v1/game-versions/:verId/review` | 部署审核名单 | 禁止自审；`approved` 强制要求 `verifiedSliceIds` 100% 覆盖全部爽点 |
| `POST /v1/game-versions/:verId/publish` | Owner | 将已批准版本发布至 `#games` |
| `POST /v1/game-publications/:pubId/unlist` | Owner | 即时下架并清理边缘缓存 |
| `GET \| PUT /v1/me/games/:gameId/saves/:slot` | 登录身份 | 跨五端 CAS 云存档读写（冲突返回 `409 SAVE_REVISION_CONFLICT`） |

### 安全沙箱隔离

所有对外提供的游戏 HTML 与 SVG（`/v1/games/play/...` 与 `/v1/games/preview/...`）均下发 `Content-Security-Policy: sandbox allow-scripts; ...`。前端挂载 `<iframe sandbox="allow-scripts">`，不使用 `allow-same-origin`。游戏运行在不透明源（`Origin: null`），无法读取主站 Cookie、CSRF 令牌或存储；宿主交互使用 `trove-bridge-v1` `postMessage` 协议。

## 4. 作者、作品与社交互动（Android）

| 路由 | 鉴权 | 说明 |
| --- | --- | --- |
| `GET /v1/games/feed/:publicationId/social` | 公开 | 上架作品的作者公开资料、喜欢与收藏总数（不返回个人互动状态） |
| `GET /v1/games/creators/:id` | 公开 | 作者公开资料及上架作品列表 |
| `GET /v1/me/games/:publicationId/social` | NAccount | 同时返回本账号是否喜欢、收藏、关注 |
| `PUT /v1/me/games/:publicationId/social/:kind` | NAccount | `kind=like\|bookmark\|follow`，`{"enabled":true}` 设置目标状态；重复请求不重复计数 |
| `GET \| PUT /v1/me/game-creator` | NAccount | 本账号自己的公开作者昵称和简介 |
| `GET /v1/me/game-social?kind=…` | NAccount | 我的喜欢、收藏，或关注作者的已发布作品 |

喜欢和收藏关联稳定的 `gameId`，关注关联作者（不可自关注）。公开作者 ID 与账号主体分离；昵称和简介是公开信息。分页用 `after`、`limit` 与响应 `nextAfter`。作品下架或发布版本失效后不再出现在公开/账号作品列表，不清空历史互动。分享不计数、不传账号信息：`/#games?publication=<ID>&slice=<爽点 ID>` 精确定位爽点，`slice=~overview` 定位概览，省略 `slice` 则选择作品首推爽点。无效或下架的分享显示错误；不会跳到其他游戏。

### 迁移与回滚

用 SpringBok 更新同一实例：先备份原 D1 并读回，再按序应用 `0018_trove_games.sql`、`0019_trove_game_social.sql`，核对原数据与 R2 对象后才更新 Worker。`0019` 新增三张表和索引，并按现有作品 owner 回填作者 ID；不改作品、发布、审核、存档或 R2。`/readyz/games` 探测两份迁移及私有 R2 绑定，另验 `/v1/games/feed?limit=1`。空目录可以就绪，但不代表有已审核作品或玩家登录已经验收。回滚走更高版本前滚修复并保留新表，不执行 `DROP`。若回滚期间允许旧 Worker 登记作品，恢复新 Worker 前需补齐新增 owner（保留现有作者 ID 与资料）：

```sql
INSERT INTO game_creators (id, owner)
SELECT lower(hex(randomblob(16))), owner
FROM (SELECT DISTINCT owner FROM games) g
WHERE NOT EXISTS (SELECT 1 FROM game_creators c WHERE c.owner = g.owner);
```

### 本地双仓联调

在 AssetLibrary 用 `pnpm test trove-social.test.mjs trove-games.test.mjs trove-store.test.mjs` 测试。MuMu 联调需先由 Trove 构建并安装 `:app:assembleDebug` 和 `:app:assembleDebugAndroidTest` 的两个 APK，然后在 AssetLibrary 指定本地 Worker 产物的 `ASSETLIBRARY_BUNDLE`，运行 `node tests/run-trove-android-local.mjs <adb-path> <serial>`。该脚本仅使用回环、独占测试数据与短期合成身份；Android 正常应用的生产地址不因此改变。
