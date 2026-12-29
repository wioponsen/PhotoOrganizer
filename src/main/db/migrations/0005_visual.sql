-- 0005: 视觉相似判定增强
-- 旧版只用 64 位 dHash（8x8 灰度，只捕捉水平梯度），在真实照片库里区分度不足：
-- 不同画面经常落到汉明距离 ≤ 8 的范围内，产生大量“视觉相似”误报。
-- 新增：
--   dhash256  TEXT  256 位 dHash（17x16 灰度 → 16×16=256 bit，64 位十六进制）
--   color_sig TEXT  8x8 RGB 缩略图（192 字节，384 位十六进制），用于色块相关性二次校验
-- 旧数据（dhash256 为空）会被重置为 hash_state=0，由后台 HASH 任务补算。
ALTER TABLE photos ADD COLUMN dhash256 TEXT;
ALTER TABLE photos ADD COLUMN color_sig TEXT;

-- 把已算过旧指纹的照片标记为待重算（hash_state: 0 待计算 1 完成 2 失败）
UPDATE photos SET hash_state = 0 WHERE hash_state = 1 AND dhash256 IS NULL;
