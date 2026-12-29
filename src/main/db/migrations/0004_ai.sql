-- 0004: M4 AI 相关表结构补齐
-- 1) embeddings 表已存在（photo_id, model_version, dim, vec），加 model_version 索引
-- 2) ai 标签：photo_tags 已有 source 字段；补充 ai_tagged_at 便于增量标记
-- 3) 人脸：faces 表已有 bbox/embedding/quality/person_id；people 已有 name/cover_face_id/hidden
-- 4) 设置：ai 模型路径、开关等走 settings 表

CREATE INDEX IF NOT EXISTS idx_embeddings_model ON embeddings(model_version);
CREATE INDEX IF NOT EXISTS idx_photo_tags_source ON photo_tags(source, tag_id);
CREATE INDEX IF NOT EXISTS idx_faces_person ON faces(person_id);
