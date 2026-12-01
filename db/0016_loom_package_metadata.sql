-- 扩展 Loom 原生包结构化展示元数据，不修改既有版本、检查或发布表行。
CREATE TABLE IF NOT EXISTS loom_package_metadata (
  version_id TEXT PRIMARY KEY REFERENCES versions(id),
  qualified_id TEXT NOT NULL CHECK(length(qualified_id) <= 200),
  metadata_json TEXT NOT NULL CHECK(json_valid(metadata_json) AND length(metadata_json) <= 8192),
  updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS loom_package_metadata_qualified
  ON loom_package_metadata(qualified_id, version_id);
