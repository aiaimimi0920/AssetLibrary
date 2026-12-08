-- 只回填发布事实中已提取的原生包元数据，不访问 R2 或改写发布及审核记录。
INSERT INTO loom_package_metadata (version_id, qualified_id, metadata_json, updated_at)
SELECT p.version_id, json_extract(p.scan_result, '$.loomPackage.qualifiedId'),
       json_extract(p.scan_result, '$.loomPackage'), p.updated_at
FROM publications p JOIN versions v ON v.id = p.version_id
WHERE p.state = 'published'
  AND v.inspection_policy IN (
    'loom-art-zip-format-v1', 'loom-art-zip-clamav-v1',
    'loom-capability-zip-format-v1', 'loom-capability-zip-clamav-v1',
    'loom-mcp-zip-format-v1'
  )
  AND json_type(p.scan_result, '$.loomPackage') = 'object'
  AND json_type(p.scan_result, '$.loomPackage.qualifiedId') = 'text'
  AND length(json_extract(p.scan_result, '$.loomPackage.qualifiedId')) BETWEEN 1 AND 200
  AND length(json_extract(p.scan_result, '$.loomPackage')) <= 8192
ON CONFLICT(version_id) DO NOTHING;
