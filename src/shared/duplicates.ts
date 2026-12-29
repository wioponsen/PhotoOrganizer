export type DupKind = 'exact' | 'visual' | 'burst'

/** 重复分组状态：open 未确认 / resolved 已确认保留（其余照片已屏蔽） / ignored 旧数据遗留（不再展示） */
export type DupGroupStatus = 'open' | 'resolved' | 'ignored'

/** 列表筛选：全部 / 已确认 / 未确认 */
export type DupStatusFilter = 'all' | 'resolved' | 'open'

export interface DupGroupInfo {
  id: number
  kind: DupKind
  status: DupGroupStatus
  coverPhotoId: number | null
  /** 组内照片数（含已屏蔽的照片，用于回看选择） */
  photoCount: number
  /** 组内推荐保留的照片 id（由服务层按 bestScore 计算） */
  recommendedKeepId: number | null
  /** 组内照片的最小汉明距离（精确重复为 0），前端排序用 */
  minDistance: number
  /** 当前选中的保留照片 id */
  keepPhotoId: number | null
  /** 已确认时间（未确认为 null） */
  confirmedAt: number | null
  /** 已屏蔽（遗弃）的照片数 */
  excludedCount: number
  /** 已屏蔽照片占用的字节数 */
  excludedBytes: number
}

export interface DupGroupPhoto {
  photoId: number
  keepFlag: boolean
  /** 已在数据库中被屏蔽（不显示、不参与导出；文件仍在原目录未被移动或删除） */
  excluded: boolean
  excludedAt: number | null
  fileName: string
  relPath: string
  absPath: string | null
  ext: string
  sizeBytes: number | null
  width: number | null
  height: number | null
  takenAt: number | null
  rating: number
  favorite: boolean
  sharpness: number | null
  score: number
  thumbState: number
  /** 与组内封面照片的汉明距离（精确重复为 null） */
  distance: number | null
  /** 照片上的标签（用于浏览卡片展示） */
  tags: { id: number; name: string; color: string | null; source: string }[]
}

export interface DupGroupDetail extends DupGroupInfo {
  photos: DupGroupPhoto[]
}

export interface DupScanSummary {
  /** 全部分组数（未确认 + 已确认） */
  totalGroups: number
  /** 已确认保留的分组数 */
  confirmedGroups: number
  /** 未确认的分组数 */
  pendingGroups: number
  exact: number
  visual: number
  burst: number
  /** 涉及重复的照片数（去重） */
  duplicatePhotos: number
  /** 已屏蔽的照片数 / 字节数（全库） */
  excludedPhotos: number
  excludedBytes: number
  /** 未确认分组按当前选择可屏蔽的空间（近似：每组非保留项的大小之和） */
  reclaimableBytes: number
}

export interface DupScanResult {
  groups: DupGroupInfo[]
  summary: DupScanSummary
}
