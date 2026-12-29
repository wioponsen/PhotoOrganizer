export type MediaType = 'photo' | 'video'

export interface SourceInfo {
  id: number
  path: string
  alias: string | null
  enabled: boolean
  lastScanAt: number | null
  photoCount: number
  missingCount: number
  reachable: boolean
  createdAt: number
}

/** 轻量索引项：时间线网格只需要这些字段（tags 用于网格卡片展示标签，随批量查询一次带出） */
export interface PhotoIndexItem {
  id: number
  sourceId: number
  takenAt: number | null
  width: number | null
  height: number | null
  rating: number
  favorite: boolean
  thumbState: number
  ext: string
  fileName: string
  missing: boolean
  tags: TagBrief[]
}

export interface PhotoDetail extends PhotoIndexItem {
  relPath: string
  absPath: string
  mediaType: MediaType
  sizeBytes: number | null
  mtime: number | null
  takenAtSource: string | null
  orientation: number | null
  cameraMake: string | null
  cameraModel: string | null
  lens: string | null
  focalLength: number | null
  aperture: number | null
  iso: number | null
  exposureTime: string | null
  gpsLat: number | null
  gpsLon: number | null
  place: string | null
  hasExif: boolean
  hashSha256: string | null
  sharpness: number | null
  aiState: number
  faceState: number
  createdAt: number
  updatedAt: number
}

export interface TagBrief {
  id: number
  name: string
  color: string | null
  source: 'manual' | 'ai' | 'system' | string
}

export interface TagInfo extends TagBrief {
  parentId: number | null
  photoCount: number
  createdAt: number
}

export type AlbumKind = 'manual' | 'smart'

export interface AlbumInfo {
  id: number
  name: string
  kind: AlbumKind
  ruleJson: string | null
  coverPhotoId: number | null
  sortOrder: number
  photoCount: number
  createdAt: number
}

export interface BatchPhotoPatch {
  ids: number[]
  rating?: number
  favorite?: boolean
  addTagIds?: number[]
  removeTagIds?: number[]
}

export type TaskType =
  | 'SCAN'
  | 'THUMB'
  | 'HASH'
  | 'DUPLICATE'
  | 'AI_EMBED'
  | 'AI_TAG'
  | 'FACE'
  | 'PET'
  | 'ORGANIZE'
  | 'EXPORT'

export type TaskStatus = 'pending' | 'running' | 'paused' | 'done' | 'failed' | 'canceled'

export interface TaskInfo {
  id: number
  type: TaskType
  status: TaskStatus
  total: number
  done: number
  failed: number
  label: string | null
  error: string | null
  createdAt: number
  startedAt: number | null
  finishedAt: number | null
  /** SCAN 任务的来源 id（来自任务 payload，界面据此标出正在扫描的来源） */
  sourceId?: number | null
}

export interface AppInfo {
  version: string
  dbPath: string
  cacheDir: string
  thumbsDir: string
  previewsDir: string
  logsDir: string
  photoCount: number
}

/** 「关于」页：软件版本与致谢（依赖库、AI 模型及其协议） */
export interface AboutInfo {
  name: string
  version: string
  /** Electron / Chrome / Node 运行时版本 */
  electron: string
  chrome: string
  node: string
  /** 第三方运行时依赖与开发工具 */
  libraries: AboutLibrary[]
  /** 运行时下载的 AI 模型（来自 resources/model-manifest.json） */
  models: AboutModel[]
  /** 模型文件保存位置 */
  modelsDir: string
}

export interface AboutLibrary {
  name: string
  version: string
  license: string
  role: string
}

export interface AboutModel {
  id: string
  name: string
  version: string
  license: string
  role: string
  /** 是否当前实际使用（false 表示旧版保留兼容） */
  active: boolean
}

export interface CacheStats {
  thumbsBytes: number
  thumbsFiles: number
  previewsBytes: number
  previewsFiles: number
}

export type PhotoSort = 'taken_desc' | 'taken_asc' | 'added_desc' | 'name_asc'

export interface PhotoQuery {
  /** 仅取这些照片 id（批量按 id 获取索引项，如语义搜索结果 / 分组照片） */
  ids?: number[] | null
  sourceId?: number | null
  sort?: PhotoSort
  favoriteOnly?: boolean
  minRating?: number
  maxRating?: number
  albumId?: number | null
  tagId?: number | null
  keyword?: string | null
  /** 拍摄时间下界（Unix 秒，含） */
  takenFrom?: number | null
  /** 拍摄时间上界（Unix 秒，含） */
  takenTo?: number | null
}

export interface PhotoPatch {
  rating?: number
  favorite?: boolean
}

export interface ListResult<T> {
  items: T[]
  total: number
}
