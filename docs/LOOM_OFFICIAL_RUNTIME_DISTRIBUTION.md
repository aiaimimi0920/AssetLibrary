# Loom 官方运行时分发

Windows x64 的基础安装包不携带 Art 框架。完整的股票 MCP 还自带固定版本 Node，超过普通商店包上限。两者使用专用只读路由；六个 Art 自身仍走正常商店发布，图片搜索的 MCP 也仍走普通目录。

| 路由（`GET` / `HEAD`） | 私有 R2 对象键 | 字节上限 |
|---|---|---:|
| `/v1/catalog/loom-frameworks/windows-x64/{id}.zip` | `official-loom/frameworks/windows-x64/{id}.zip` | 32 MiB |
| `/v1/catalog/loom-mcp-runtimes/windows-x64/stock-api/2.9.0.zip` | `official-loom/mcp-runtimes/windows-x64/stock-api/2.9.0.zip` | 40 MiB |

`{id}` 只允许 `process`、`mcp`、`cloud_api`、`workflow`。请求经过现有公开目录流量限制；响应不缓存，不接受查询参数，也不提供部分下载。Worker 先用私有 R2 的对象元数据检查长度，再按同一 ETag 打开流。普通上传和清理只操作其自身的 `quarantine/`、`covers/` 对象，不能写入官方前缀。该路由不表示对象已扫描或受信；Loom 在安装前独立验证签名、身份和版本。

## 发布顺序

1. 在获准的发布环境构建候选，按 Loom 的正式签名链签名并记录版本、签名公钥标识和 ZIP SHA-256。先在全新配置中确认官方公钥来自 Loom 自身发布渠道；不得从 AssetLibrary 下载和信任一个由商店自报的公钥。
2. 由有权限的发布人员审核签名产物后写入私有 R2 的精确键，不开放任何面向作者的运行时写入 API。股票版本键不可用不同内容覆盖；升级时改 Art 的精确依赖、客户端和 Worker 的版本限制，再发布到新的版本键。
3. 经批准部署 Worker 和目录迁移后，在外部读回实际响应，核对状态、长度、摘要与签名。使用 Loom `docs/release-provenance.md` 中的 `production_official_runtime_readback`：五个专用 ZIP 全部返回 `OFFICIAL_RUNTIME_READBACK production` 且测试成功，才通过此关。另用普通目录确认图片搜索 MCP 可取，再上架六个 Art。对于仍被节点支持的框架版本，升级时应保留能满足已上架 Art 版本范围的兼容性；不兼容时需要先协调版本化分发，不能盲目替换稳定键。
4. 为六个已独立验签的 Art 在 `src/distribution/official-loom-arts.ts` 的 `approvedLoomArts` 登记公开资源 UUID、完整 `neuro.official/<id>` 和实际 ZIP 的 SHA-256。可先创建发布资源取得 UUID；登记只能使用已审核的签名工件摘要，不使用目录自报值。经批准随 Worker 发布，公开目录和详情只对当前匹配这三个字段的可分发 Art 返回顶层 `official: true`。新版本摘要变化时需审核并更新登记；已登记的版本被下架不会因登记而重新可见。ZIP 的 `loomPackage.signed` 只是格式提示，不能触发官方标识；目录标识也不替代 Loom 下载后验签。
5. 用普通新账号从 Loom 点击安装，确认依赖顺序、权限与密钥仍需用户明确配置，再在真实 Otter 桌面逐项运行。

本地复核可用 `LOOM_FRAMEWORK_TEST_ZIP_DIR` 和 `LOOM_STOCK_MCP_TEST_ZIP` 指向实际候选后运行 `pnpm test loom-frameworks.test.mjs`；不设置变量时使用合成对象。分发测试验证的是字节与路由，不是正式签名、云端准入或用户端运行结果。
