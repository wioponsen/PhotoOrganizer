import type { PhotoQuery } from './types'

export type OrganizeMode = 'move' | 'copy'

export interface OrganizeTemplate {
  /** 目标根目录（绝对路径） */
  targetRoot: string
  /** 子目录模板，例如 {year}/{year}-{month} 或 {year}/{yyyy-MM-dd}_{event} */
  dirTemplate: string
  /** 文件名模板，例如 {yyyy}{MM}{dd}_{HHmmss}_{orig_name}；留空表示保持原文件名 */
  fileTemplate: string
  mode: OrganizeMode
}

export interface OrganizePreviewItem {
  photoId: number
  srcPath: string
  dstPath: string
  fileName: string
  sizeBytes: number | null
  conflict: boolean
  conflictReason: 'dst_exists' | 'dup_in_plan' | null
  takenAt: number | null
  event: string | null
}

export interface OrganizePreview {
  items: OrganizePreviewItem[]
  total: number
  conflicts: number
  /** 预览中展示的前 N 项；其余未列出 */
  truncated: boolean
  errors: string[]
}

export interface OrganizeResult {
  ok: number
  failed: { photoId: number; srcPath: string; error: string }[]
  batchId: string
  /** 因目标已存在而自动加后缀重命名的数量 */
  renamed: number
}

export interface OrganizeUndoResult {
  restored: number
  failed: { srcPath: string; dstPath: string; error: string }[]
  /** 复制模式下撤销只删除副本、不还原数据库路径；返回删除的副本数 */
  removedCopies: number
}

export interface OrganizeBatchInfo {
  batchId: string
  count: number
  createdAt: number
  mode: OrganizeMode
  targetRoot: string
  undone: boolean
}

/** 整理范围：与 PhotoQuery 共用（支持按来源/相册/标签/评分/关键词/日期 takenFrom/takenTo） */
export interface OrganizeScope {
  query: PhotoQuery
}

/** 模板变量说明（界面展示用） */
export const TEMPLATE_VARS: { token: string; desc: string }[] = [
  { token: '{year}', desc: '四位年份 2024' },
  { token: '{month}', desc: '两位月份 05' },
  { token: '{day}', desc: '两位日期 01' },
  { token: '{yyyy-MM-dd}', desc: '日期 2024-05-01' },
  { token: '{HHmmss}', desc: '时分秒 183000' },
  { token: '{event}', desc: '地点（反地理编码前为 GPS 或空）' },
  { token: '{place}', desc: '地点名称（同 {event}）' },
  { token: '{camera}', desc: '相机型号' },
  { token: '{ext}', desc: '扩展名（不含点）' },
  { token: '{orig_name}', desc: '原文件名（不含扩展名）' },
  { token: '{seq}', desc: '同目录内序号 001 起' }
]
