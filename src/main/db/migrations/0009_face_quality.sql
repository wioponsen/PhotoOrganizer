-- 0009: 人物聚类质量门限
-- faces.cluster_skipped：1 = 因质量门限（相对面积过小 / 尺寸过小，多为背景中的小人脸）不参与人物聚类，也不显示为人物
ALTER TABLE faces ADD COLUMN cluster_skipped INTEGER NOT NULL DEFAULT 0;
