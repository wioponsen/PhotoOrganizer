import fs from 'node:fs/promises'
import path from 'node:path'
import exifr from 'exifr'
import type { ScannedFile, WorkerInMessage, WorkerOutMessage, ScanJobMessage } from './protocol'
import { parseDateFromName } from '../utils/file-date'

const PHOTO_EXTS = new Set([
  '.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.tif', '.tiff',
  '.heic', '.heif', '.avif', '.jxl', '.dng', '.cr2', '.cr3', '.nef', '.arw', '.orf', '.rw2', '.raf', '.pef', '.srw'
])
const IGNORED_DIRS = new Set([
  'node_modules', '.git', '.svn', '$recycle.bin', 'system volume information',
  '.photoorg', '@eadir', '.thumbnails', '.trash', '.trashes', 'lost+found'
])

const port = process.parentPort
let currentJobId: string | null = null
let canceled = false

function post(msg: WorkerOutMessage): void {
  port.postMessage(msg)
}

function isIgnoredDir(name: string): boolean {
  const lower = name.toLowerCase()
  return IGNORED_DIRS.has(lower) || name.startsWith('.') || name.startsWith('~')
}

interface ExifResult {
  hasExif: boolean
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
  takenAt: number | null
}

/** 解析 exifr 的 EXIF 字符串日期（"2023:07:14 08:30:15"），按本地时间解释 */
function parseExifDate(raw: unknown): number | null {
  if (raw instanceof Date) {
    const t = raw.getTime()
    return Number.isNaN(t) || t <= 0 ? null : Math.floor(t / 1000)
  }
  if (typeof raw !== 'string') return null
  const m = /^(\d{4})[:\-](\d{1,2})[:\-](\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/.exec(raw.trim())
  if (!m) {
    const t = Date.parse(raw)
    return Number.isNaN(t) ? null : Math.floor(t / 1000)
  }
  const [, y, mo, d, hh = '0', mi = '0', ss = '0'] = m
  const dt = new Date(Number(y), Number(mo) - 1, Number(d), Number(hh), Number(mi), Number(ss))
  if (Number.isNaN(dt.getTime())) return null
  if (dt.getFullYear() !== Number(y) || dt.getMonth() !== Number(mo) - 1 || dt.getDate() !== Number(d)) return null
  return Math.floor(dt.getTime() / 1000)
}

async function readExif(absPath: string): Promise<ExifResult> {
  const empty: ExifResult = {
    hasExif: false, width: null, height: null, orientation: null, cameraMake: null, cameraModel: null,
    lens: null, focalLength: null, aperture: null, iso: null, exposureTime: null, gpsLat: null, gpsLon: null,
    takenAt: null
  }
  // exifr 对 RAW/HEIC 的支持有限且可能抛错；先尝试，失败则返回空
  try {
    const opts = {
      tiff: true,
      exif: true,
      gps: true,
      ifd0: true,
      reviveValues: false,
      translateValues: false,
      mergeOutput: true
    }
    const out = (await exifr.parse(absPath, opts as never)) as Record<string, unknown> | undefined
    if (!out || typeof out !== 'object') return empty
    const pick = (k: string) => (out[k] == null ? null : (out[k] as string | number))
    const num = (k: string) => {
      const v = Number(pick(k))
      return Number.isFinite(v) && v !== 0 ? v : null
    }
    const width = num('ExifImageWidth') ?? num('ImageWidth')
    const height = num('ExifImageHeight') ?? num('ImageHeight')
    const focal = num('FocalLength')
    const lens = pick('LensModel') ?? pick('LensMake')
    return {
      hasExif: true,
      width,
      height,
      orientation: num('Orientation'),
      cameraMake: (pick('Make') as string)?.toString().trim() || null,
      cameraModel: (pick('Model') as string)?.toString().trim() || null,
      lens: lens != null ? String(lens).trim() : null,
      focalLength: focal,
      aperture: num('FNumber'),
      iso: num('ISO') ?? num('ISOSpeedRatings'),
      exposureTime: pick('ExposureTime') != null ? String(pick('ExposureTime')) : null,
      gpsLat: typeof out.latitude === 'number' ? out.latitude : null,
      gpsLon: typeof out.longitude === 'number' ? out.longitude : null,
      takenAt: parseExifDate(out.DateTimeOriginal ?? out.CreateDate ?? out.DateTimeDigitized ?? out.ModifyDate)
    }
  } catch {
    return empty
  }
}

async function scanJob(msg: ScanJobMessage): Promise<void> {
  currentJobId = msg.jobId
  canceled = false
  let scanned = 0
  let failed = 0
  let directories = 0
  let batch: ScannedFile[] = []
  const root = msg.rootPath

  const flush = () => {
    if (batch.length === 0) return
    post({ type: 'scan:batch', jobId: msg.jobId, files: batch })
    batch = []
  }

  const stack: string[] = [root]
  while (stack.length > 0) {
    if (canceled) break
    const dir = stack.pop()!
    let entries: import('node:fs').Dirent[]
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
      directories++
    } catch {
      failed++
      continue
    }
    for (const ent of entries) {
      if (canceled) break
      const abs = path.join(dir, ent.name)
      if (ent.isDirectory()) {
        if (!isIgnoredDir(ent.name)) stack.push(abs)
        continue
      }
      if (!ent.isFile()) continue
      const ext = path.extname(ent.name).toLowerCase()
      if (!PHOTO_EXTS.has(ext)) continue
      try {
        const st = await fs.stat(abs)
        const rp = path.relative(root, abs).split(path.sep).join('/')
        const exif = await readExif(abs)
        const mtime = Math.floor(st.mtimeMs / 1000)
        let takenAt = exif.takenAt
        let takenAtSource: ScannedFile['takenAtSource'] = exif.takenAt != null ? 'exif' : null
        if (takenAt == null) {
          const fromName = parseDateFromName(ent.name)
          if (fromName != null) {
            takenAt = fromName
            takenAtSource = 'filename'
          } else {
            takenAt = mtime
            takenAtSource = 'mtime'
          }
        }
        batch.push({
          relPath: rp,
          absPath: abs.replace(/\\/g, '/'),
          fileName: ent.name,
          ext: ext.slice(1),
          sizeBytes: st.size,
          mtime,
          takenAt,
          takenAtSource,
          width: exif.width,
          height: exif.height,
          orientation: exif.orientation,
          cameraMake: exif.cameraMake,
          cameraModel: exif.cameraModel,
          lens: exif.lens,
          focalLength: exif.focalLength,
          aperture: exif.aperture,
          iso: exif.iso,
          exposureTime: exif.exposureTime,
          gpsLat: exif.gpsLat,
          gpsLon: exif.gpsLon,
          hasExif: exif.hasExif
        })
        scanned++
        if (batch.length >= msg.batchSize) flush()
        if (scanned % 50 === 0) {
          post({ type: 'scan:progress', jobId: msg.jobId, scanned, directories })
        }
      } catch {
        failed++
      }
    }
  }
  flush()
  post({ type: 'scan:done', jobId: msg.jobId, scanned, failed })
  currentJobId = null
}

port.on('message', (ev: { data: WorkerInMessage }) => {
  const msg = ev.data
  if (!msg || typeof msg !== 'object') return
  if (msg.type === 'scan') {
    scanJob(msg).catch((err: unknown) => {
      post({ type: 'error', jobId: msg.jobId, message: err instanceof Error ? err.message : String(err) })
    })
  } else if (msg.type === 'cancel') {
    if (msg.jobId === currentJobId) canceled = true
  } else if (msg.type === 'shutdown') {
    process.exit(0)
  }
})
