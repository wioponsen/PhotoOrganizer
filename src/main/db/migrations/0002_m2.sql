-- 0002: M2 所需的索引（标签/相册大小写不敏感匹配、相册照片排序、标签统计）

CREATE INDEX IF NOT EXISTS idx_tags_name_lower ON tags(LOWER(name));
CREATE INDEX IF NOT EXISTS idx_photos_created  ON photos(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_photos_missing  ON photos(missing_at);
CREATE INDEX IF NOT EXISTS idx_album_photos_added ON album_photos(album_id, added_at DESC);
