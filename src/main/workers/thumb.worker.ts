import fs from 'node:fs/promises'
import path from 'node:path'
import sharp from 'sharp'
import type { WorkerInMessage, WorkerOutMessage, ThumbJobMessage, PreviewJobMessage } from './protocol'

const port = process.parentPort
let thumbsDir = ''
let previewsDir = ''

function post(msg: WorkerOutMessage): void {
  port.postMessage(msg)
}

async function ensureDir(p: string): Promise<void> {
  await fs.mkdir(p, { recursive: true })
}

/** 与主进程 ProtocolService 共用同一路径规则：<dir>/<id % 1024>/<id>_<size>.webp */
export function thumbPath(dir: string, id: number, size: number): string {
  return path.join(dir, String(id % 1024).padStart(4, '0'), `${id}_${size}.webp`)
}

async function makeThumb(item: { id: number; absPath: string }, size: number): Promise<void> {
  const out = thumbPath(thumbsDir, item.id, size)
  await ensureDir(path.dirname(out))
  await sharp(item.absPath, { failOn: 'none', animated: false })
    .rotate() // 按 EXIF Orientation 自动旋转
    .resize({ width: size, height: size, fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 78 })
    .toFile(out)
}

async function makePreview(item: { id: number; absPath: string }): Promise<void> {
  const out = thumbPath(previewsDir, item.id, 1600)
  await ensureDir(path.dirname(out))
  await sharp(item.absPath, { failOn: 'none', animated: false })
    .rotate()
    .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 82 })
    .toFile(out)
}

async function thumbJob(msg: ThumbJobMessage): Promise<void> {
  let ok = 0
  let failed = 0
  const results: { id: number; ok: boolean; error?: string }[] = []
  for (const item of msg.items) {
    try {
      await makeThumb(item, 512)
      ok++
      results.push({ id: item.id, ok: true })
    } catch (err) {
      failed++
      results.push({ id: item.id, ok: false, error: err instanceof Error ? err.message : String(err) })
    }
    if (results.length >= 32) {
      post({ type: 'thumb:batch', jobId: msg.jobId, results: results.splice(0) })
    }
  }
  if (results.length) post({ type: 'thumb:batch', jobId: msg.jobId, results })
  post({ type: 'thumb:done', jobId: msg.jobId, ok, failed })
}

async function previewJob(msg: PreviewJobMessage): Promise<void> {
  let ok = true
  let error: string | undefined
  try {
    await makePreview(msg.item)
  } catch (err) {
    ok = false
    error = err instanceof Error ? err.message : String(err)
  }
  post({ type: 'thumb:batch', jobId: msg.jobId, results: [{ id: msg.item.id, ok, error }] })
  post({ type: 'thumb:done', jobId: msg.jobId, ok: ok ? 1 : 0, failed: ok ? 0 : 1 })
}

port.on('message', (ev: { data: WorkerInMessage }) => {
  const msg = ev.data
  if (!msg || typeof msg !== 'object') return
  if (msg.type === 'init') {
    thumbsDir = msg.dirs.thumbsDir
    previewsDir = msg.dirs.previewsDir
  } else if (msg.type === 'thumb') {
    thumbJob(msg).catch((err: unknown) => post({ type: 'error', jobId: msg.jobId, message: String(err) }))
  } else if (msg.type === 'preview') {
    previewJob(msg).catch((err: unknown) => post({ type: 'error', jobId: msg.jobId, message: String(err) }))
  } else if (msg.type === 'shutdown') {
    process.exit(0)
  }
})
