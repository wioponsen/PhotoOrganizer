-- 0011: 关注（门禁式）模板表：给分组命名（groups.name 非空）后，把该分组当前成员的特征向量持久化到这里；
-- 新检测到的人脸/宠物在嵌入后先与这些模板比对（余弦 ≥ 阈值），命中即归入对应关注分组；
-- 「清空并重新识别」与普通分组重建不会清空关注分组及其模板，模型版本升级（嵌入口径变化）时随旧结果一并清除。
CREATE TABLE IF NOT EXISTS group_templates (
  id         INTEGER PRIMARY KEY,
  group_id   INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL DEFAULT 'person',   -- person | pet
  embedding  BLOB NOT NULL,                    -- L2 归一化 float32 特征向量
  dim        INTEGER NOT NULL,
  quality    REAL,                             -- NULL = 质心（每组建 1 条），非 NULL = 成员样本
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_group_templates_kind ON group_templates(kind, group_id);
