import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import { protocol } from 'electron'
import sharp from 'sharp'
import type { Db } from '../db/database'
import type { AppPaths } from '../paths'
import { thumbFile } from '../paths'
import type { WorkerHandle } from '../workers/worker-handle'

export const PHOTO_SCHEME = 'photo'

export function registerPhotoScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: PHOTO_SCHEME,
      privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, bypassCSP: true }
    }
  ])
}

const MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  avif: 'image/avif',
  heic: 'image/heic',
  heif: 'image/heif'
}

function notFound(): Response {
  return new Response('not found', { status: 404 })
}

/**
 * photo:// 协议（handle）：
 *   photo://thumb/<id>
 *   photo://preview/<id>    （按需生成 1600px JPEG 预览，没有则触发 Worker 生成，再回退原图/缩略图）
 *   photo://original/<id>   （原图流式读取）
 *   photo://face/<faceId>   （人脸裁剪图：按 faces.bbox 归一化坐标裁切并放大到 160px，缓存到 previews/faces）
 *   photo://pet/<petId>     （宠物裁剪图：按 pets.bbox 裁切 160px，缓存到 previews/pets）
 * 渲染层 <img src> 直接使用，浏览器负责解码与缓存。
 */
export class ProtocolService {
  private lru = new Map<number, { ok: boolean; ts: number }>()
  private inflight = new Map<number, Promise<boolean>>()

  constructor(
    private readonly db: Db,
    private readonly paths: AppPaths,
    private readonly thumbWorker: WorkerHandle
  ) {}

  register(): void {
    protocol.handle(PHOTO_SCHEME, async (request) => {
      try {
        return await this.handle(request)
      } catch (err) {
        return new Response(err instanceof Error ? err.message : String(err), { status: 500 })
      }
    })
  }

  private async handle(request: Request): Promise<Response> {
    const url = new URL(request.url)
    // photo://thumb/123 → host = thumb, pathname = /123
    const kind = url.hostname.toLowerCase()
    const id = Number(url.pathname.replace(/^\/+/, '').split('-')[0])
    if (!Number.isFinite(id)) return notFound()

    if (kind === 'thumb') {
      const file = thumbFile(this.paths.thumbsDir, id, 512)
      const hit = await this.tryFile(file, 'image/webp', 'public, max-age=86400')
      if (hit) return hit
      return new Response(null, { status: 404 })
    }

    if (kind === 'preview') {
      const preview = thumbFile(this.paths.previewsDir, id, 1600)
      const hit = await this.tryFile(preview, 'image/jpeg')
      if (hit) return hit
      // 按需触发预览生成（只对当前查看的照片）
      const ok = await this.ensurePreview(id)
      if (ok) {
        const again = await this.tryFile(preview, 'image/jpeg')
        if (again) return again
      }
      // 回退：缩略图 → 原图
      const thumb = await this.tryFile(thumbFile(this.paths.thumbsDir, id, 512), 'image/webp')
      if (thumb) return thumb
      const row = this.db.prepare('SELECT abs_path AS p FROM photos WHERE id = ?').get(id) as
        | { p: string }
        | undefined
      if (row) return this.serveOriginal(row.p)
      return notFound()
    }

    if (kind === 'original') {
      const row = this.db.prepare('SELECT abs_path AS p, ext FROM photos WHERE id = ?').get(id) as
        | { p: string; ext: string | null }
        | undefined
      if (!row) return notFound()
      return this.serveOriginal(row.p)
    }

    if (kind === 'face') {
      return this.serveFace(id)
    }

    if (kind === 'pet') {
      return this.servePet(id)
    }

    return notFound()
  }

  /** 人脸裁剪图：先查缓存（previews/faces/<id>.jpg），没有则从原图裁切生成（按 bbox 外扩 25% 留出头发/下巴） */
  private async serveFace(faceId: number): Promise<Response> {
    if (!Number.isFinite(faceId) || faceId <= 0) return notFound()
    const cacheDir = path.join(this.paths.previewsDir, 'faces')
    const cacheFile = path.join(cacheDir, `${faceId}.jpg`)
    // 先确认 faces 表里有这条记录：face id 在清空重识别后会复用，若只按缓存文件返回，
    // 会拿到上一次识别的旧裁剪图（缩略图与分组内容错位）
    const exists = this.db.prepare('SELECT 1 AS ok FROM faces WHERE id = ?').get(faceId) as { ok: number } | undefined
    if (!exists) return notFound()
    const hit = await this.tryFile(cacheFile, 'image/jpeg', 'no-cache')
    if (hit) return hit
    const row = this.db
      .prepare(
        `SELECT f.bbox AS bbox, p.abs_path AS absPath FROM faces f JOIN photos p ON p.id = f.photo_id
         WHERE f.id = ? AND p.missing_at IS NULL AND p.excluded_at IS NULL`
      )
      .get(faceId) as { bbox: string; absPath: string } | undefined
    if (!row) return notFound()
    try {
      const b = JSON.parse(row.bbox) as { x: number; y: number; w: number; h: number }
      const img = sharp(row.absPath, { failOn: 'none', animated: false }).rotate()
      const meta = await img.metadata()
      const W = meta.autoOrient?.width ?? meta.width ?? 0
      const H = meta.autoOrient?.height ?? meta.height ?? 0
      if (!W || !H) return notFound()
      // 外扩 25%，保持正方形（避免拉伸）
      const cx = (b.x + b.w / 2) * W
      const cy = (b.y + b.h / 2) * H
      const side = Math.max(b.w * W, b.h * H) * 1.25
      const left = Math.max(0, Math.round(cx - side / 2))
      const top = Math.max(0, Math.round(cy - side / 2))
      const width = Math.max(1, Math.min(W - left, Math.round(side)))
      const height = Math.max(1, Math.min(H - top, Math.round(side)))
      const buf = await img
        .extract({ left, top, width, height })
        .resize(160, 160, { fit: 'cover' })
        .jpeg({ quality: 82 })
        .toBuffer()
      await fsp.mkdir(cacheDir, { recursive: true })
      await fsp.writeFile(cacheFile, buf).catch(() => {})
      return new Response(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), { status: 200, headers: { 'content-type': 'image/jpeg', 'cache-control': 'no-cache' } })
    } catch (e) {
      console.warn('[protocol] face crop failed', faceId, e)
      return notFound()
    }
  }

  /**
   * 生成文件响应：小文件（缩略图/预览/人脸与宠物裁剪，≤ CACHE_FILE_MAX）直接读成 Buffer 交给 Response，
   * 避免把 Node 的 fs.ReadStream 直接当 Web ReadableStream 传给 Response —— 当渲染层取消/重新加载图片（例如频繁刷新封面 URL）时，
   * undici 内部的流泵可能对已关闭的流再次 close，抛出未捕获的 ERR_INVALID_STATE 导致主进程弹 “A JavaScript error occurred in the main process”。
   * 大文件（原图）用 Readable.toWeb 包装，正确处理 cancel/close。
   */
  private fileResponse(file: string, mime: string, cacheControl?: string): Response | null {
    let st: fs.Stats
    try {
      st = fs.statSync(file)
    } catch {
      return null
    }
    if (!st.isFile()) return null
    const headers: Record<string, string> = {
      'content-type': mime,
      'content-length': String(st.size),
      'access-control-allow-origin': '*'
    }
    if (cacheControl) headers['cache-control'] = cacheControl
    const CACHE_FILE_MAX = 4 * 1024 * 1024
    if (st.size <= CACHE_FILE_MAX) {
      try {
        const buf = fs.readFileSync(file)
        return new Response(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), { status: 200, headers })
      } catch {
        return null
      }
    }
    try {
      const nodeStream = fs.createReadStream(file)
      nodeStream.on('error', () => { /* 客户端取消或读失败：吞掉，避免未捕获异常 */ })
      const webStream = Readable.toWeb(nodeStream) as unknown as ReadableStream<Uint8Array>
      return new Response(webStream, { status: 200, headers })
    } catch {
      return null
    }
  }

  private async tryFile(file: string, mime: string, cacheControl?: string): Promise<Response | null> {
    try {
      return this.fileResponse(file, mime, cacheControl)
    } catch {
      return null
    }
  }

  private async serveOriginal(filePath: string): Promise<Response> {
    const ext = path.extname(filePath).slice(1).toLowerCase()
    const mime = MIME[ext] ?? 'application/octet-stream'
    const f = filePath.replace(/\\/g, '/')
    const res = this.fileResponse(f, mime, 'no-cache')
    return res ?? notFound()
  }

  /** 宠物裁剪图：按 pets.bbox 裁切 160px 缓存到 previews/pets/<id>.jpg */
  private async servePet(petId: number): Promise<Response> {
    if (!Number.isFinite(petId) || petId <= 0) return notFound()
    const cacheDir = path.join(this.paths.previewsDir, 'pets')
    const cacheFile = path.join(cacheDir, `${petId}.jpg`)
    const exists = this.db.prepare('SELECT 1 AS ok FROM pets WHERE id = ?').get(petId) as { ok: number } | undefined
    if (!exists) return notFound()
    const hit = await this.tryFile(cacheFile, 'image/jpeg', 'no-cache')
    if (hit) return hit
    const row = this.db
      .prepare(
        `SELECT p.bbox AS bbox, ph.abs_path AS absPath FROM pets p JOIN photos ph ON ph.id = p.photo_id
         WHERE p.id = ? AND ph.missing_at IS NULL AND ph.excluded_at IS NULL`
      )
      .get(petId) as { bbox: string; absPath: string } | undefined
    if (!row) return notFound()
    try {
      const b = JSON.parse(row.bbox) as { x: number; y: number; w: number; h: number }
      const img = sharp(row.absPath, { failOn: 'none', animated: false }).rotate()
      const meta = await img.metadata()
      const W = meta.autoOrient?.width ?? meta.width ?? 0
      const H = meta.autoOrient?.height ?? meta.height ?? 0
      if (!W || !H) return notFound()
      const pad = 0.1
      const left = Math.max(0, Math.round((b.x - b.w * pad) * W))
      const top = Math.max(0, Math.round((b.y - b.h * pad) * H))
      const right = Math.min(W, Math.round((b.x + b.w * (1 + pad)) * W))
      const bottom = Math.min(H, Math.round((b.y + b.h * (1 + pad)) * H))
      const width = Math.max(1, right - left)
      const height = Math.max(1, bottom - top)
      const buf = await img.extract({ left, top, width, height }).resize(160, 160, { fit: 'cover' }).jpeg({ quality: 82 }).toBuffer()
      await fsp.mkdir(cacheDir, { recursive: true })
      await fsp.writeFile(cacheFile, buf).catch(() => {})
      return new Response(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), { status: 200, headers: { 'content-type': 'image/jpeg', 'cache-control': 'no-cache' } })
    } catch (e) {
      console.warn('[protocol] pet crop failed', petId, e)
      return notFound()
    }
  }

  /** 请求 Thumb Worker 生成 1600px 预览；同一照片并发请求复用同一个 Promise */
  private ensurePreview(id: number): Promise<boolean> {
    const existing = this.inflight.get(id)
    if (existing) return existing
    const absPath = (this.db.prepare('SELECT abs_path AS p FROM photos WHERE id = ?').get(id) as
      | { p: string }
      | undefined)?.p
    if (!absPath) return Promise.resolve(false)

    const p = new Promise<boolean>((resolve) => {
      const jobId = `preview-${id}-${Date.now()}`
      let timer: NodeJS.Timeout | null = null
      const off = this.thumbWorker.onMessage((msg) => {
        if (msg.type === 'thumb:done' && msg.jobId === jobId) {
          off()
          if (timer) { clearTimeout(timer); timer = null }
          this.inflight.delete(id)
          resolve(msg.ok > 0)
        }
      })
      // 超时保护 30s（完成后清除定时器，避免残留）
      timer = setTimeout(() => {
        timer = null
        if (this.inflight.get(id) === p) {
          off()
          this.inflight.delete(id)
          resolve(false)
        }
      }, 30000)
      this.thumbWorker.send({ type: 'preview', jobId, item: { id, absPath } })
    })
    this.inflight.set(id, p)
    return p
  }
}
