-- 0003: M3 重复/相似检测所需字段与索引

-- dHash 以 16 进制文本（16 字符）存储，避免 JS 53 位精度问题
ALTER TABLE photos ADD COLUMN dhash TEXT;
-- 全量 SHA-256（文件级精确重复）
-- （0001 已有 hash_sha256，保持不变）
-- 连拍/清晰度相关字段已有 sharpness，新增 hash_state 状态：0 待计算 1 完成 2 失败
ALTER TABLE photos ADD COLUMN hash_state INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_photos_dhash ON photos(dhash);
CREATE INDEX IF NOT EXISTS idx_photos_hash_state ON photos(hash_state, id);
CREATE INDEX IF NOT EXISTS idx_dup_groups_status ON dup_groups(status, kind);
