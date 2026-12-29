-- 0006: 语义模型升级（Chinese-CLIP）与日常分类分组
-- 1) photo_categories：零样本日常分类结果（证件/银行卡/文档/宠物/人物…），分类页按类别分组展示
-- 2) faces：补充宽度/高度归一化 bbox（bbox 列保留 x,y,w,h 归一化 JSON 以兼容旧结构）
-- 3) embeddings / AI 标签属于旧模型（CLIP ViT-B/32）时，由 AiService 在启动时按模型版本重算（见 AiService.syncModelVersion）
CREATE TABLE IF NOT EXISTS photo_categories (
  photo_id  INTEGER NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
  category  TEXT NOT NULL,
  score     REAL NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (photo_id, category)
);
CREATE INDEX IF NOT EXISTS idx_photo_categories_cat ON photo_categories(category, score DESC);

-- faces（若尚未存在则创建，结构对齐 0001_init）
CREATE TABLE IF NOT EXISTS faces (
  id        INTEGER PRIMARY KEY,
  photo_id  INTEGER NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
  bbox      TEXT NOT NULL,
  embedding BLOB NOT NULL,
  quality   REAL,
  person_id INTEGER REFERENCES people(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_faces_photo  ON faces(photo_id);
CREATE INDEX IF NOT EXISTS idx_faces_person ON faces(person_id);
-- 人脸裁剪缓存路径与检测置信度（旧库 ALTER 补列，新库已含列则忽略错误行）
