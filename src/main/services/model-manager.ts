import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import { Readable, Transform } from 'node:stream'

/** 计算文件的 SHA-256（用于下载后校验模型文件完整性） */
export async function fileSha256(p: string): Promise<string> {
  const hash = crypto.createHash('sha256')
  await pipeline(fs.createReadStream(p), async function* (src) {
    for await (const chunk of src) hash.update(chunk as Buffer)
  })
  return hash.digest('hex')
}

/**
 * 取当前运行环境的 fetch：
 * - Electron 主进程内优先用 electron.net.fetch（走 Chromium 网络栈，会读取系统代理设置；
 *   国内用户常开系统代理才能访问 huggingface / hf-mirror）
 * - 普通 Node（vitest / 单元测试）下回退到全局 fetch
 */
function getFetch(): (input: string, init?: { redirect?: 'follow' | 'manual' | 'error'; signal?: AbortSignal }) => Promise<Response> {
  try {
    // electron 仅在主进程/渲染进程可用；测试环境 require('electron') 返回的是可执行文件路径字符串
    const mod = require('electron') as unknown
    const electron = mod && typeof mod === 'object' ? (mod as typeof import('electron')) : null
    if (electron && electron.net && typeof electron.net.fetch === 'function') {
      return (input, init) => electron.net.fetch(input, init as never) as unknown as Promise<Response>
    }
  } catch {
    /* not in electron */
  }
  return (input, init) => fetch(input, init as never)
}

export interface ModelFileSpec {
  file: string
  url: string
  size?: number
  sha256?: string
}
export interface ModelSpec {
  id: string
  name: string
  files: Record<string, ModelFileSpec>
  dim: number
  version: string
  license?: string
  note?: string
}

export type ModelState = 'missing' | 'partial' | 'ready'

/** 默认语义/分类模型（中文原生 Chinese-CLIP） */
export const SEMANTIC_MODEL_ID = 'chinese-clip-vit-b16'

/** 默认镜像站（HuggingFace 在国内访问不稳定时使用） */
export const DEFAULT_HF_MIRROR = 'https://hf-mirror.com'

/**
 * 把 HuggingFace URL 改写到镜像站：仅替换 origin（协议+域名），路径与 query 保持原样。
 * 例：https://huggingface.co/Xenova/clip-vit-base-patch32/resolve/main/x.onnx
 *     → https://hf-mirror.com/Xenova/clip-vit-base-patch32/resolve/main/x.onnx
 * 对非 huggingface.co 域名（例如别的 CDN）不做改写。
 */
export function rewriteToMirror(url: string, mirror?: string | null): string {
  const m = (mirror ?? '').trim()
  if (!m) return url
  try {
    const u = new URL(url)
    const isHf = u.hostname === 'huggingface.co' || u.hostname.endsWith('.huggingface.co')
    if (!isHf) return url
    const base = m.replace(/\/+$/, '')
    return `${base}${u.pathname}${u.search}`
  } catch {
    return url
  }
}

/** 生成下载候选地址：优先镜像（若配置），其次官方源；去重 */
export function candidateUrls(url: string, mirror?: string | null): string[] {
  const out: string[] = []
  const mirrored = rewriteToMirror(url, mirror)
  if (mirrored && mirrored !== url) out.push(mirrored)
  if (!out.includes(url)) out.push(url)
  return out
}

export interface EnsureModelOptions {
  /** 镜像站地址（默认 https://hf-mirror.com）；传空字符串表示只用官方源 */
  mirror?: string | null
  /** 单次请求超时（毫秒，默认 30s） */
  timeoutMs?: number
}

/** 读取随应用分发的模型清单全部条目（resources/model-manifest.json），按文件中的顺序返回 */
export function loadModelManifest(): ModelSpec[] {
  // process.cwd() 兜底：测试 / 开发环境下从仓库根目录启动，也能找到 resources/model-manifest.json
  const candidates = [
    path.join(process.resourcesPath ?? '', 'model-manifest.json'),
    path.join(__dirname, '../../resources/model-manifest.json'),
    path.join(process.cwd(), 'resources/model-manifest.json')
  ]
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) {
        const raw = JSON.parse(fs.readFileSync(c, 'utf8')) as Record<string, { name: string; files: Record<string, ModelFileSpec>; dim: number; version: string; license?: string; note?: string }>
        return Object.entries(raw).map(([id, m]) => ({ id, ...m }))
      }
    } catch {
      /* try next */
    }
  }
  return []
}

/** 读取随应用分发的模型清单（resources/model-manifest.json） */
export function loadModelSpec(id: string = SEMANTIC_MODEL_ID): ModelSpec {
  const m = loadModelManifest().find((x) => x.id === id)
  if (m) return m
  return { id, name: id, dim: 512, version: `${id}-missing`, files: {} }
}

export function modelDir(modelsRoot: string, id: string = SEMANTIC_MODEL_ID): string {
  return path.join(modelsRoot, id)
}

export function modelState(modelsRoot: string, spec: ModelSpec = loadModelSpec()): ModelState {
  const dir = modelDir(modelsRoot, spec.id)
  let present = 0
  let total = 0
  for (const f of Object.values(spec.files)) {
    total++
    if (fs.existsSync(path.join(dir, f.file))) present++
  }
  if (total === 0) return 'missing'
  if (present === 0) return 'missing'
  return present === total ? 'ready' : 'partial'
}

/** 模型文件路径（要求 ready） */
export function modelFile(modelsRoot: string, key: string, spec: ModelSpec = loadModelSpec()): string {
  const f = spec.files[key]
  if (!f) throw new Error(`未知模型文件：${key}`)
  return path.join(modelDir(modelsRoot, spec.id), f.file)
}

async function fetchWithTimeout(url: string, timeoutMs: number): Promise<Response> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    return await getFetch()(url, { redirect: 'follow', signal: ctrl.signal })
  } finally {
    clearTimeout(timer)
  }
}

async function downloadFromOne(
  url: string,
  dest: string,
  timeoutMs: number,
  onProgress?: (got: number, total: number) => void
): Promise<void> {
  const tmp = dest + '.part'
  let res: Response
  try {
    res = await fetchWithTimeout(url, timeoutMs)
  } catch (e) {
    const msg = e instanceof Error ? e.message || String(e) : String(e)
    const isAbort = e instanceof Error && (e.name === 'AbortError' || /aborted|timeout/i.test(msg))
    throw new Error(isAbort ? `连接超时（${Math.round(timeoutMs / 1000)}s）` : `网络错误：${msg}`)
  }
  if (!res.ok || !res.body) {
    // 读掉响应体以释放连接
    try { await res.body?.cancel() } catch { /* ignore */ }
    throw new Error(`HTTP ${res.status}`)
  }
  const total = Number(res.headers.get('content-length') ?? 0) || 0
  let got = 0
  const stream = Readable.fromWeb(res.body as never)
  const counter = new TransformStreamCounter((n) => {
    got += n
    onProgress?.(got, total)
  })
  try {
    await pipeline(stream, counter, fs.createWriteStream(tmp))
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }) } catch { /* ignore */ }
    const msg = e instanceof Error ? e.message || String(e) : String(e)
    throw new Error(`下载中断：${msg}`)
  }
  if (total > 0 && got !== total) {
    try { fs.rmSync(tmp, { force: true }) } catch { /* ignore */ }
    throw new Error(`文件不完整（${got}/${total} 字节）`)
  }
  if (fs.existsSync(dest)) fs.unlinkSync(dest)
  fs.renameSync(tmp, dest)
}

/** 依次尝试候选地址（镜像 → 官方源），全部失败时抛出包含每个地址失败原因的聚合错误 */
async function downloadTo(
  urls: string[],
  dest: string,
  timeoutMs: number,
  onProgress?: (got: number, total: number) => void
): Promise<void> {
  const errors: string[] = []
  for (const url of urls) {
    try {
      await downloadFromOne(url, dest, timeoutMs, onProgress)
      return
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      errors.push(`${url} → ${msg}`)
    }
  }
  throw new Error(`下载失败（已尝试 ${urls.length} 个地址）：${errors.join('；')}`)
}

// 简单的字节计数 Transform
class TransformStreamCounter extends Transform {
  constructor(private readonly onBytes: (n: number) => void) {
    super()
  }
  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: (err?: Error | null) => void): void {
    this.onBytes(chunk.length)
    this.push(chunk)
    cb()
  }
}

/** 确保模型文件全部存在：缺失时按清单下载（带进度回调）。镜像站优先，失败自动回退官方源 */
export async function ensureModel(
  modelsRoot: string,
  onProgress?: (info: { file: string; got: number; total: number; index: number; count: number }) => void,
  spec: ModelSpec = loadModelSpec(),
  opts: EnsureModelOptions = {}
): Promise<void> {
  const dir = modelDir(modelsRoot, spec.id)
  fs.mkdirSync(dir, { recursive: true })
  const entries = Object.entries(spec.files)
  const timeoutMs = opts.timeoutMs ?? 30000
  for (let i = 0; i < entries.length; i++) {
    const [, f] = entries[i]
    const dest = path.join(dir, f.file)
    if (fs.existsSync(dest) && (!f.size || fs.statSync(dest).size === f.size)) continue
    // 残留的 .part 是上次中断的产物，清理后重新下载
    if (fs.existsSync(dest + '.part')) {
      try { fs.rmSync(dest + '.part', { force: true }) } catch { /* ignore */ }
    }
    const urls = candidateUrls(f.url, opts.mirror)
    await downloadTo(urls, dest, timeoutMs, (got, total) => onProgress?.({ file: f.file, got, total, index: i, count: entries.length }))
    if (f.size && fs.statSync(dest).size !== f.size) {
      throw new Error(`文件大小校验失败：${f.file}（期望 ${f.size}，实际 ${fs.statSync(dest).size}）`)
    }
    // 清单里带了 sha256 时校验文件内容（大小相同但内容被镜像篡改/损坏时也能发现）
    if (f.sha256) {
      const actual = await fileSha256(dest)
      if (actual !== f.sha256) {
        try { fs.rmSync(dest, { force: true }) } catch { /* ignore */ }
        throw new Error(`文件校验失败（SHA-256 不一致）：${f.file}`)
      }
    }
  }
}

/**
 * 迁移旧模型目录（旧版本放在 %APPDATA%/photo-organizer/models）到新的 modelsRoot：
 * 只复制目标处缺失或大小不一致的文件，不删除旧文件（保留以便回退）。
 * 返回成功复制的文件数。
 */
export function migrateLegacyModels(legacyRoot: string, newRoot: string): number {
  if (!legacyRoot || !newRoot) return 0
  if (path.resolve(legacyRoot).toLowerCase() === path.resolve(newRoot).toLowerCase()) return 0
  if (!fs.existsSync(legacyRoot)) return 0
  let copied = 0
  const walk = (src: string, dst: string): void => {
    for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
      const sPath = path.join(src, ent.name)
      const dPath = path.join(dst, ent.name)
      if (ent.isDirectory()) {
        fs.mkdirSync(dPath, { recursive: true })
        walk(sPath, dPath)
      } else if (ent.isFile()) {
        const srcSize = fs.statSync(sPath).size
        try {
          if (fs.existsSync(dPath) && fs.statSync(dPath).size === srcSize) continue
          fs.mkdirSync(path.dirname(dPath), { recursive: true })
          fs.copyFileSync(sPath, dPath)
          copied++
        } catch (e) {
          console.warn('[models] cannot migrate:', sPath, e instanceof Error ? e.message : e)
        }
      }
    }
  }
  walk(legacyRoot, newRoot)
  return copied
}
