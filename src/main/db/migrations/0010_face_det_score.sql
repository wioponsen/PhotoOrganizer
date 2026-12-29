-- 0010: 人脸检测置信度（SCRFD score）入库，供聚类时滤除低置信度人脸
ALTER TABLE faces ADD COLUMN det_score REAL;
