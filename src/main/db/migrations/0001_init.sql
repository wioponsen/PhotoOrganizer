-- 0001_init: 初始 schema（对齐《方案设计与规划》第 4 节）

CREATE TABLE sources (
  id            INTEGER PRIMARY KEY,
  path          TEXT NOT NULL UNIQUE,
  alias         TEXT,
  enabled       INTEGER NOT NULL DEFAULT 1,
  scan_mode     TEXT NOT NULL DEFAULT 'watch',
  last_scan_at  INTEGER,
  scan_cursor   TEXT,
  created_at    INTEGER NOT NULL
);

CREATE TABLE photos (
  id              INTEGER PRIMARY KEY,
  source_id       INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  rel_path        TEXT NOT NULL,
  abs_path        TEXT NOT NULL,
  file_name       TEXT NOT NULL,
  ext             TEXT,
  media_type      TEXT NOT NULL DEFAULT 'photo',
  size_bytes      INTEGER,
  mtime           INTEGER,
  taken_at        INTEGER,
  taken_at_source TEXT,
  width           INTEGER,
  height          INTEGER,
  orientation     INTEGER,
  camera_make     TEXT,
  camera_model    TEXT,
  lens            TEXT,
  focal_length    REAL,
  aperture        REAL,
  iso             INTEGER,
  exposure_time   TEXT,
  gps_lat         REAL,
  gps_lon         REAL,
  place           TEXT,
  city            TEXT,
  province        TEXT,
  country         TEXT,
  rating          INTEGER NOT NULL DEFAULT 0,
  favorite        INTEGER NOT NULL DEFAULT 0,
  has_exif        INTEGER NOT NULL DEFAULT 0,
  hash_sha256     TEXT,
  hash_phash      INTEGER,
  sharpness       REAL,
  thumb_state     INTEGER NOT NULL DEFAULT 0,
  ai_state        INTEGER NOT NULL DEFAULT 0,
  face_state      INTEGER NOT NULL DEFAULT 0,
  ocr_state       INTEGER NOT NULL DEFAULT 0,
  missing_at      INTEGER,
  last_seen_scan  INTEGER,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  UNIQUE (source_id, rel_path)
);
CREATE INDEX idx_photos_taken  ON photos(taken_at DESC);
CREATE INDEX idx_photos_rating ON photos(rating);
CREATE INDEX idx_photos_size   ON photos(size_bytes);
CREATE INDEX idx_photos_sha    ON photos(hash_sha256);
CREATE INDEX idx_photos_camera ON photos(camera_model);
CREATE INDEX idx_photos_city   ON photos(city);
CREATE INDEX idx_photos_source ON photos(source_id);
CREATE INDEX idx_photos_thumb  ON photos(thumb_state, id);

CREATE TABLE tags (
  id         INTEGER PRIMARY KEY,
  name       TEXT NOT NULL UNIQUE COLLATE NOCASE,
  color      TEXT,
  parent_id  INTEGER REFERENCES tags(id) ON DELETE SET NULL,
  source     TEXT NOT NULL DEFAULT 'manual',
  created_at INTEGER NOT NULL
);

CREATE TABLE photo_tags (
  photo_id   INTEGER NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
  tag_id     INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  source     TEXT NOT NULL DEFAULT 'manual',
  confidence REAL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (photo_id, tag_id)
);
CREATE INDEX idx_photo_tags_tag ON photo_tags(tag_id);

CREATE TABLE albums (
  id             INTEGER PRIMARY KEY,
  name           TEXT NOT NULL,
  kind           TEXT NOT NULL DEFAULT 'manual',
  rule_json      TEXT,
  cover_photo_id INTEGER,
  sort_order     INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL
);

CREATE TABLE album_photos (
  album_id INTEGER NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
  photo_id INTEGER NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
  added_at INTEGER NOT NULL,
  position INTEGER,
  PRIMARY KEY (album_id, photo_id)
);
CREATE INDEX idx_album_photos_photo ON album_photos(photo_id);

CREATE TABLE events (
  id             INTEGER PRIMARY KEY,
  name           TEXT,
  start_at       INTEGER,
  end_at         INTEGER,
  cover_photo_id INTEGER
);

CREATE TABLE event_photos (
  event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  photo_id INTEGER NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
  PRIMARY KEY (event_id, photo_id)
);

CREATE TABLE people (
  id            INTEGER PRIMARY KEY,
  name          TEXT,
  cover_face_id INTEGER,
  hidden        INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL
);

CREATE TABLE faces (
  id        INTEGER PRIMARY KEY,
  photo_id  INTEGER NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
  bbox      TEXT NOT NULL,
  embedding BLOB NOT NULL,
  quality   REAL,
  person_id INTEGER REFERENCES people(id) ON DELETE SET NULL
);
CREATE INDEX idx_faces_photo  ON faces(photo_id);
CREATE INDEX idx_faces_person ON faces(person_id);

CREATE TABLE embeddings (
  photo_id      INTEGER PRIMARY KEY REFERENCES photos(id) ON DELETE CASCADE,
  model_version TEXT NOT NULL,
  dim           INTEGER NOT NULL,
  vec           BLOB NOT NULL
);

CREATE TABLE dup_groups (
  id             INTEGER PRIMARY KEY,
  kind           TEXT NOT NULL,
  cover_photo_id INTEGER,
  status         TEXT NOT NULL DEFAULT 'open'
);

CREATE TABLE dup_group_photos (
  group_id  INTEGER NOT NULL REFERENCES dup_groups(id) ON DELETE CASCADE,
  photo_id  INTEGER NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
  keep_flag INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (group_id, photo_id)
);

CREATE TABLE tasks (
  id           INTEGER PRIMARY KEY,
  type         TEXT NOT NULL,
  status       TEXT NOT NULL,
  total        INTEGER NOT NULL DEFAULT 0,
  done         INTEGER NOT NULL DEFAULT 0,
  failed       INTEGER NOT NULL DEFAULT 0,
  cursor       TEXT,
  payload_json TEXT,
  label        TEXT,
  error        TEXT,
  created_at   INTEGER NOT NULL,
  started_at   INTEGER,
  finished_at  INTEGER
);
CREATE INDEX idx_tasks_status ON tasks(status, created_at);

CREATE TABLE op_log (
  id         INTEGER PRIMARY KEY,
  batch_id   TEXT NOT NULL,
  op         TEXT NOT NULL,
  photo_id   INTEGER,
  src_path   TEXT,
  dst_path   TEXT,
  status     TEXT NOT NULL DEFAULT 'done',
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_op_log_batch ON op_log(batch_id);

CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE VIRTUAL TABLE photos_fts USING fts5(
  file_name,
  place,
  tags_text,
  ocr_text,
  content='',
  tokenize='unicode61'
);
