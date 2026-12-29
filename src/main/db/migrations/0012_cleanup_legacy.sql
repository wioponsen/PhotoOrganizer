-- 0012: 清理已废弃的历史表与列（功能早已被替代或从未落地）
--
-- 删除的表：
--   photo_categories  —— M7 的零样本「日常分类」结果表（M8 已取消该功能，不再写入/读取）
--   photos_fts        —— M2 预留的全文索引虚表（从未写入，关键词搜索走 LIKE + 子查询）
--   events / event_photos —— 方案里的「事件/回忆」从未实现
--   people            —— M7 前的旧人物表，0007 已把数据迁到 groups，之后一直为空
--
-- 删除的列：
--   faces.person_id        —— 旧 people 外键（已改用 faces.group_id）
--   faces.cluster_skipped  —— 旧聚类质量门限标记（回退到仅 检测→嵌入→DBSCAN 后不再使用）
--   photos.ocr_state       —— OCR 未实现
--   photos.hash_phash      —— 旧 pHash 列，从未使用（感知哈希存 dhash/dhash256）
--   photos.city / province / country —— 离线 GPS 反地理编码未实现，从未写入
--   sources.scan_cursor    —— 断点续扫未实现
--   sources.scan_mode      —— 「自动监听 / 手动」模式：文件监听未实现，界面上也已不再展示
--   tasks.cursor           —— 任务游标未使用（各任务按状态列增量推进）

DROP TABLE IF EXISTS photo_categories;
DROP TABLE IF EXISTS photos_fts;
DROP TABLE IF EXISTS event_photos;
DROP TABLE IF EXISTS events;

DROP INDEX IF EXISTS idx_faces_person;
ALTER TABLE faces DROP COLUMN person_id;
ALTER TABLE faces DROP COLUMN cluster_skipped;
DROP TABLE IF EXISTS people;

ALTER TABLE photos DROP COLUMN ocr_state;
ALTER TABLE photos DROP COLUMN hash_phash;
DROP INDEX IF EXISTS idx_photos_city;
ALTER TABLE photos DROP COLUMN city;
ALTER TABLE photos DROP COLUMN province;
ALTER TABLE photos DROP COLUMN country;

ALTER TABLE sources DROP COLUMN scan_cursor;
ALTER TABLE sources DROP COLUMN scan_mode;

ALTER TABLE tasks DROP COLUMN cursor;
