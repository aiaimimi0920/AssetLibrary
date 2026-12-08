# Loom 依赖包候选查询

`GET /v1/catalog/loom-packages?kind=mcp&qualifiedId=neuro.official%2Fstock-api`
按种类和大小写敏感的 `publisher/id` 查询。种类为 `art`、`capability`、`mcp`；
不接受标题、前缀或模糊查询。和公开目录一样，可以匿名读取当前可分发的记录。

- 返回 `{ items, nextAfter }`。条目沿用目录格式，包含发布 ID、包种类、字节数、SHA-256、策略及 `loomPackage`。
- `limit` 默认 20，最多 50。下一页原样传回 `after=nextAfter`；这是内部版本 UUID 游标，不是发布时间或 SemVer。过滤掉失效绑定后，某页可以为空但仍需继续分页。
- 不执行 SemVer 选择，不签发下载票据，不访问 R2。结果使用 `Cache-Control: no-store`；下载仍走已有入口并重新检查当前上架、授权及对象绑定。
- 包元数据来自已检查的清单，不代表发布者身份经过认证；包括 `signed` 字段在内都不能代替宿主对实际归档的验签和信任判断。

查询复用 `loom_package_metadata` 的索引。两条发布路径都保存结构化元数据；
`0017` 仅回填历史发布事实中已存在的结构化元数据，不改旧发布、检查、版本或对象存储。缺少结构化元数据且尚未由旧目录回填的历史包不参与依赖发现。
