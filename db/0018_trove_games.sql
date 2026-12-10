-- Trove 分片秒玩游戏流保数据增量表（纯新增表、不修改既有 26 张表）
CREATE TABLE IF NOT EXISTS games (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL CHECK (length(owner) BETWEEN 1 AND 200),
  slug TEXT NOT NULL UNIQUE CHECK (length(slug) BETWEEN 2 AND 64),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  summary TEXT NOT NULL CHECK (length(summary) <= 240),
  orientation TEXT NOT NULL CHECK (orientation IN ('portrait', 'landscape', 'adaptive')),
  controls_json TEXT NOT NULL CHECK (length(controls_json) BETWEEN 2 AND 128 AND json_valid(controls_json)),
  state TEXT NOT NULL CHECK (state IN ('active', 'closed')),
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 2147483647),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS games_owner ON games(owner, id);

CREATE TABLE IF NOT EXISTS game_blobs (
  sha256 TEXT PRIMARY KEY CHECK (length(sha256) = 64),
  size INTEGER NOT NULL CHECK (size BETWEEN 1 AND 33554432),
  content_type TEXT NOT NULL CHECK (length(content_type) BETWEEN 3 AND 128),
  duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms BETWEEN 10000 AND 15000),
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS game_versions (
  id TEXT PRIMARY KEY,
  game_id TEXT NOT NULL REFERENCES games(id),
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 64),
  game_revision INTEGER NOT NULL CHECK (game_revision >= 1),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  summary TEXT NOT NULL CHECK (length(summary) <= 240),
  orientation TEXT NOT NULL CHECK (orientation IN ('portrait', 'landscape', 'adaptive')),
  controls_json TEXT NOT NULL CHECK (json_valid(controls_json)),
  entry_path TEXT NOT NULL CHECK (length(entry_path) BETWEEN 1 AND 180),
  total_bytes INTEGER NOT NULL CHECK (total_bytes BETWEEN 1 AND 1073741824),
  file_count INTEGER NOT NULL CHECK (file_count BETWEEN 1 AND 512),
  boot_files_json TEXT NOT NULL CHECK (json_valid(boot_files_json)),
  overview_clip_json TEXT CHECK (overview_clip_json IS NULL OR json_valid(overview_clip_json)),
  manifest_json TEXT NOT NULL CHECK (json_valid(manifest_json)),
  state TEXT NOT NULL CHECK (state IN ('uploading', 'pending_review', 'approved', 'rejected', 'withdrawn')),
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 2147483647),
  reviewer TEXT,
  review_decision TEXT CHECK (review_decision IS NULL OR review_decision IN ('approved', 'rejected')),
  review_reason TEXT,
  verified_slices_json TEXT CHECK (verified_slices_json IS NULL OR json_valid(verified_slices_json)),
  reviewed_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(game_id, label)
) STRICT;

CREATE INDEX IF NOT EXISTS game_versions_game ON game_versions(game_id, id);
CREATE INDEX IF NOT EXISTS game_versions_review_queue ON game_versions(state, id);

CREATE TABLE IF NOT EXISTS game_version_files (
  version_id TEXT NOT NULL REFERENCES game_versions(id),
  path TEXT NOT NULL CHECK (length(path) BETWEEN 1 AND 180),
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
  size INTEGER NOT NULL CHECK (size BETWEEN 1 AND 33554432),
  content_type TEXT NOT NULL CHECK (length(content_type) BETWEEN 3 AND 128),
  PRIMARY KEY(version_id, path)
) STRICT;

CREATE INDEX IF NOT EXISTS game_version_files_sha ON game_version_files(version_id, sha256);

CREATE TABLE IF NOT EXISTS game_version_slices (
  version_id TEXT NOT NULL REFERENCES game_versions(id),
  ordinal INTEGER NOT NULL CHECK (ordinal BETWEEN 0 AND 2),
  slice_id TEXT NOT NULL CHECK (length(slice_id) BETWEEN 1 AND 64),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  loadout_tags_json TEXT NOT NULL CHECK (json_valid(loadout_tags_json)),
  clip_path TEXT NOT NULL CHECK (length(clip_path) BETWEEN 1 AND 180),
  duration_ms INTEGER NOT NULL CHECK (duration_ms BETWEEN 10000 AND 15000),
  preload_files_json TEXT NOT NULL CHECK (json_valid(preload_files_json)),
  preload_bytes INTEGER NOT NULL CHECK (preload_bytes BETWEEN 1 AND 26214400),
  preset_path TEXT NOT NULL CHECK (length(preset_path) BETWEEN 1 AND 180),
  PRIMARY KEY(version_id, slice_id),
  UNIQUE(version_id, ordinal)
) STRICT;

CREATE TABLE IF NOT EXISTS game_publications (
  id TEXT PRIMARY KEY,
  game_id TEXT NOT NULL UNIQUE REFERENCES games(id),
  version_id TEXT NOT NULL REFERENCES game_versions(id),
  version_revision INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('published', 'unlisted')),
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 2147483647),
  published_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS game_publications_feed ON game_publications(state, id);

CREATE TABLE IF NOT EXISTS game_preview_tickets (
  ticket_sha256 TEXT PRIMARY KEY CHECK (length(ticket_sha256) = 64),
  version_id TEXT NOT NULL REFERENCES game_versions(id),
  principal TEXT NOT NULL CHECK (length(principal) BETWEEN 1 AND 200),
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS game_saves (
  principal TEXT NOT NULL CHECK (length(principal) BETWEEN 1 AND 200),
  game_id TEXT NOT NULL REFERENCES games(id),
  slot TEXT NOT NULL CHECK (length(slot) BETWEEN 1 AND 64),
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 2147483647),
  size INTEGER NOT NULL CHECK (size BETWEEN 1 AND 2097152),
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
  object_key TEXT NOT NULL CHECK (length(object_key) BETWEEN 1 AND 240),
  client_platform TEXT NOT NULL CHECK (client_platform IN ('web', 'ios', 'android', 'ipados', 'android-tablet', 'pc')),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(principal, game_id, slot)
) STRICT;

CREATE TABLE IF NOT EXISTS game_events (
  operation_id TEXT PRIMARY KEY REFERENCES mutation_requests(operation_id),
  game_id TEXT NOT NULL REFERENCES games(id),
  version_id TEXT,
  actor TEXT NOT NULL CHECK (length(actor) BETWEEN 1 AND 200),
  action TEXT NOT NULL CHECK (action IN (
    'game_created',
    'version_created',
    'version_submitted',
    'version_reviewed',
    'version_withdrawn',
    'game_published',
    'game_unlisted'
  )),
  revision INTEGER NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;
