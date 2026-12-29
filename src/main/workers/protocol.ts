/** Worker 消息协议：主进程 <-> utilityProcess 子进程（scan / thumb） */

export interface ScanJobMessage {
  type: 'scan'
  jobId: string
  sourceId: number
  rootPath: string
  scanPassId: number
  batchSize: number
}

export interface ThumbJobMessage {
  type: 'thumb'
  jobId: string
  items: { id: number; absPath: string }[]
}

export interface PreviewJobMessage {
  type: 'preview'
  jobId: string
  item: { id: number; absPath: string }
}

export interface InitMessage {
  type: 'init'
  dirs: { thumbsDir: string; previewsDir: string }
}

export type WorkerJob = ScanJobMessage | ThumbJobMessage | PreviewJobMessage

export type WorkerInMessage =
  | WorkerJob
  | InitMessage
  | { type: 'cancel'; jobId: string }
  | { type: 'shutdown' }

export interface ScannedFile {
  relPath: string
  absPath: string
  fileName: string
  ext: string
  sizeBytes: number
  mtime: number
  takenAt: number | null
  takenAtSource: 'exif' | 'filename' | 'mtime' | null
  width: number | null
  height: number | null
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
  hasExif: boolean
}

export interface ThumbResult {
  id: number
  ok: boolean
  error?: string
}

export type WorkerOutMessage =
  | { type: 'scan:batch'; jobId: string; files: ScannedFile[] }
  | { type: 'scan:progress'; jobId: string; scanned: number; directories: number }
  | { type: 'scan:done'; jobId: string; scanned: number; failed: number }
  | { type: 'thumb:batch'; jobId: string; results: ThumbResult[] }
  | { type: 'thumb:done'; jobId: string; ok: number; failed: number }
  | { type: 'error'; jobId?: string; message: string }
