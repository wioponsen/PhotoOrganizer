/**
 * 「可见照片」的统一 SQL 条件。
 *
 * photos 表里有两类不应参与显示 / 搜索 / 导出 / 整理的照片：
 *  - missing_at IS NOT NULL：扫描时发现文件已不在原路径（缺失）
 *  - excluded_at IS NOT NULL：重复清理里「确认保留」后被判为遗弃（重复）的照片（文件仍在原目录，只是屏蔽）
 *
 * 注意：这里只做 SQL 过滤，不移动、不删除任何文件；屏蔽可在「重复清理 → 已确认」中随时撤销。
 * 重复清理分组本身的查询不要套这个条件（它需要显示已屏蔽照片以便重新挑选）。
 */
export const VISIBLE_P = 'p.missing_at IS NULL AND p.excluded_at IS NULL'
export const VISIBLE_PLAIN = 'missing_at IS NULL AND excluded_at IS NULL'
