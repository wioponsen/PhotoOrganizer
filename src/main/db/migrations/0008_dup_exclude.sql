-- 0008: 重复清理改为数据库屏蔽（不移动、不删除原文件）
-- photos.excluded_at：已被「重复清理 → 确认保留」判为遗弃的照片；不参与显示、搜索、整理与导出，
--   但文件仍留在原目录，随时可以在「重复清理 → 已确认」里重新选择恢复（excluded_at 置 NULL）。
-- dup_groups.confirmed_at：分组确认保留的时间（status='resolved' 即已确认；'open' 未确认）。
ALTER TABLE photos ADD COLUMN excluded_at INTEGER;
CREATE INDEX IF NOT EXISTS idx_photos_excluded ON photos(excluded_at);
ALTER TABLE dup_groups ADD COLUMN confirmed_at INTEGER;
