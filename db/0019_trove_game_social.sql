-- 仅扩表：作品、发布、审核、存档与 R2 对象原样保留。
CREATE TABLE game_creators (
  id TEXT PRIMARY KEY CHECK (length(id) = 32 AND id NOT GLOB '*[^0-9a-f]*'),
  owner TEXT NOT NULL UNIQUE CHECK (length(owner) BETWEEN 1 AND 200),
  display_name TEXT NOT NULL DEFAULT 'Trove 创作者' CHECK (length(display_name) BETWEEN 1 AND 48),
  bio TEXT NOT NULL DEFAULT '' CHECK (length(bio) <= 200)
) STRICT;

INSERT INTO game_creators (id, owner)
SELECT lower(hex(randomblob(16))), owner FROM (SELECT DISTINCT owner FROM games);

CREATE TABLE game_reactions (
  principal TEXT NOT NULL CHECK (length(principal) BETWEEN 1 AND 200),
  kind TEXT NOT NULL CHECK (kind IN ('like', 'bookmark')),
  game_id TEXT NOT NULL REFERENCES games(id),
  PRIMARY KEY (principal, kind, game_id)
) STRICT;

CREATE INDEX game_reactions_counts ON game_reactions (game_id, kind);

CREATE TABLE game_creator_follows (
  principal TEXT NOT NULL CHECK (length(principal) BETWEEN 1 AND 200),
  creator_id TEXT NOT NULL REFERENCES game_creators(id),
  PRIMARY KEY (principal, creator_id)
) STRICT;
