-- 0007: 人物与宠物统一分组（个体聚类）
-- 1) groups：人物/宠物个体的统一分组（原 people 表合并进来；people 保留兼容）
--    kind='person' 人脸个体；kind='pet' 宠物个体
-- 2) faces 增加 group_id（人脸 -> 个体分组）、pets 表存宠物检测框 + 嵌入
-- 3) photos 增加 pet_state（0 待检测 1 完成 2 失败）
-- 4) 旧 people 数据迁入 groups（kind='person'），faces.person_id 同步到 group_id
CREATE TABLE IF NOT EXISTS groups (
  id            INTEGER PRIMARY KEY,
  kind          TEXT NOT NULL DEFAULT 'person',   -- person | pet
  name          TEXT,
  cover_face_id INTEGER,
  cover_pet_id  INTEGER,
  hidden        INTEGER NOT NULL DEFAULT 0,
  species       TEXT,                             -- 宠物物种（cat/dog/bird...，人物为 NULL）
  created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_groups_kind ON groups(kind, hidden);

ALTER TABLE faces ADD COLUMN group_id INTEGER REFERENCES groups(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_faces_group ON faces(group_id);

CREATE TABLE IF NOT EXISTS pets (
  id         INTEGER PRIMARY KEY,
  photo_id   INTEGER NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
  bbox       TEXT NOT NULL,                       -- 归一化 JSON {x,y,w,h}
  species    TEXT,                                -- 物种（cat/dog/bird）
  confidence REAL,
  embedding  BLOB NOT NULL,                       -- 宠物个体嵌入（L2 归一化 float32，384 维）
  quality    REAL,
  group_id   INTEGER REFERENCES groups(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_pets_photo ON pets(photo_id);
CREATE INDEX IF NOT EXISTS idx_pets_group ON pets(group_id);

ALTER TABLE photos ADD COLUMN pet_state INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_photos_pet_state ON photos(pet_state);

-- 旧 people → groups（person），并把 faces.person_id 回填到 faces.group_id
INSERT INTO groups (id, kind, name, cover_face_id, hidden, created_at)
SELECT id, 'person', name, cover_face_id, hidden, created_at FROM people;
UPDATE faces SET group_id = person_id WHERE person_id IS NOT NULL;
