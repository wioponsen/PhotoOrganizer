import fs from 'node:fs'
import type { Db } from '../db/database'
import type { TasksRepo } from '../db/repos/tasks'
import type { TaskInfo } from '../../shared/types'
import type { AiStatus, AiDownloadConfig, SemanticConfig, LabelPrompt } from '../../shared/ai'
import {
  DEFAULT_PERSON_SEARCH_LABELS,
  DEFAULT_PET_SEARCH_LABELS,
  DEFAULT_SEMANTIC_PARAMS
} from '../../shared/ai'
import { bufferToFloat32, cosine, float32ToBuffer } from './clip-model'
import { ChineseClipModel } from './chinese-clip-model'
import { DEFAULT_HF_MIRROR, ensureModel, loadModelSpec, modelState, SEMANTIC_MODEL_ID } from './model-manager'
import { FACE_DETECT_MODEL_ID, FACE_EMBED_MODEL_ID } from './face-pipeline'
import { PET_DETECT_MODEL_ID, PET_REID_MODEL_ID } from './pet-pipeline'
import type { SettingsRepo } from '../db/repos/settings'
import { LABEL_PROMPTS } from './ai-labels'
import { configureGpuAcceleration, gpuAccelerationStatus, platformGpuBackend } from './onnx-session'


const BATCH_SIZE = 8
const SETTING_MIRROR = 'ai.modelMirror'
/** 已生成嵌入的模型版本（用于在换模型后自动清空旧嵌入并重算） */
const SETTING_EMBED_VERSION = 'ai.embeddingVersion'
/** 是否开启 GPU 加速（'1' = 开；默认关） */
const SETTING_GPU = 'ai.gpuAcceleration'
/** 语义搜索 / 自动标签可调参数（JSON，见 SemanticConfig） */
const SETTING_SEMANTIC = 'ai.semanticConfig'
/**
 * 宠物识别的语义候选类别（M11）：先用这些常见动物类别做语义搜索，合并结果作为候选照片范围，
 * 再只在这些候选中做宠物检测与个体分组，避免对全库逐张遍历。
 * 默认值来自 shared/ai.ts 的 DEFAULT_PET_SEARCH_LABELS，可在界面设置中修改。
 */
export const PET_SEMANTIC_QUERIES = DEFAULT_PET_SEARCH_LABELS

export interface AiEmitter {
  (event: 'taskUpdate' | 'libraryChanged' | 'modelProgress', payload: unknown): void
}

export interface SemanticSearchResult {
  id: number
  score: number
}

/** Chinese-CLIP 语义搜索的文本 ensemble 嵌入（a photo of X / 一张X的照片 / X），平均后 L2 归一化 */
async function embedQueryEnsemble(clip: { embedText(p: string): Promise<Float32Array> }, query: string): Promise<Float32Array> {
  const prompts = [`a photo of ${query}`, `一张${query}的照片`, query]
  const textEmbs: Float32Array[] = []
  for (const p of prompts) textEmbs.push(await clip.embedText(p))
  const dim = textEmbs[0].length
  const avg = new Float32Array(dim)
  for (const e of textEmbs) for (let i = 0; i < dim; i++) avg[i] += e[i]
  let norm = 0
  for (let i = 0; i < dim; i++) {
    avg[i] /= textEmbs.length
    norm += avg[i] * avg[i]
  }
  norm = Math.sqrt(norm) || 1
  for (let i = 0; i < dim; i++) avg[i] /= norm
  return avg
}

/**
 * Chinese-CLIP 的相似度整体在 0.35~0.50 区间（无关 ~0.36，相关 0.42~0.49），旧版 CLIP 的 0.18 阈值会把全库都返回；
 * 取 max(绝对下限 minScore, top1 - topMargin)，并始终保留最相近的前 fallbackTopN 张（若分数 >= fallbackMinScore）。
 * 参数可在界面设置中调整（见 SemanticConfig / DEFAULT_SEMANTIC_PARAMS）。
 */
export function pickSemanticHits(
  scored: SemanticSearchResult[],
  limit: number,
  params: Pick<SemanticConfig, 'minScore' | 'topMargin' | 'fallbackTopN' | 'fallbackMinScore'> = DEFAULT_SEMANTIC_PARAMS
): SemanticSearchResult[] {
  if (scored.length === 0) return []
  scored.sort((a, b) => b.score - a.score)
  const top = scored[0].score
  const cutoff = Math.max(params.minScore, top - params.topMargin)
  return scored
    .filter((s, i) => s.score >= cutoff || (i < params.fallbackTopN && s.score >= params.fallbackMinScore))
    .slice(0, limit)
}

/** 去掉对象中的 undefined 字段（settings 存 JSON） */
function stripUndefined<T extends object>(obj: T): T {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v
  return out as T
}

const clampNum = (v: unknown, lo: number, hi: number, fallback: number, int = false): number => {
  const n = Number(v)
  if (!Number.isFinite(n)) return fallback
  const c = Math.min(hi, Math.max(lo, n))
  return int ? Math.round(c) : c
}

const cleanLabelList = (v: unknown, max = 40): string[] => {
  if (!Array.isArray(v)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of v) {
    const s = String(raw ?? '').trim().slice(0, max)
    if (!s) continue
    const k = s.toLowerCase()
    if (seen.has(k)) continue
    seen.add(k)
    out.push(s)
  }
  return out
}

const cleanLabelPrompts = (v: unknown): LabelPrompt[] => {  if (!Array.isArray(v)) return []
  const seen = new Set<string>()
  const out: LabelPrompt[] = []
  for (const raw of v) {
    const item = raw as Partial<LabelPrompt> | null
    if (!item || typeof item !== 'object') continue
    const name = String(item.name ?? '').trim().slice(0, 40)
    if (!name) continue
    const k = name.toLowerCase()
    if (seen.has(k)) continue
    seen.add(k)
    const prompt = String(item.prompt ?? name).trim().slice(0, 80) || name
    const group = item.group ? String(item.group).trim().slice(0, 20) : undefined
    out.push(group ? { name, prompt, group } : { name, prompt })
  }
  return out
}

/**
 * AI 服务（M4/M7）：
 * - 模型管理（下载进度、就绪状态）
 * - EMBED 任务：对 ai_state=0 的照片批量做 Chinese-CLIP 图像嵌入，写入 embeddings 表；可暂停/继续/取消
 * - 语义搜索：文本 → Chinese-CLIP 文本嵌入（中文原生，无需翻译）→ 与库内向量余弦 Top-K
 * - 自动标签：零样本标签词表打分，写入 photo_tags(source='ai')，并自动建/复用同名标签
 */
export class AiService {
  readonly clip: ChineseClipModel
  private taskId: number | null = null
  private running = false
  private paused = false
  private canceled = false
  private done = 0
  private failed = 0
  private total = 0
  private labelEmbCache: { version: string; labels: Float32Array[] } | null = null
  // AI_TAG 自动标签任务（单独跟踪，可暂停/继续/取消）
  private tagTaskId: number | null = null
  private tagRunning = false
  private tagPaused = false
  private tagCanceled = false
  private tagWake: (() => void) | null = null

  constructor(
    private readonly db: Db,
    private readonly modelsRoot: string,
    private readonly tasksRepo: TasksRepo,
    private readonly emit: AiEmitter,
    private readonly settings?: SettingsRepo,
    private readonly modelsLocation: 'install' | 'userdata' = 'install'
  ) {
    this.clip = new ChineseClipModel(modelsRoot)
  }

  /** 当前镜像站（用户设置，默认 https://hf-mirror.com） */
  getMirror(): string {
    const v = this.settings?.get<string | null>(SETTING_MIRROR, null)
    if (v == null) return DEFAULT_HF_MIRROR
    return String(v).trim()
  }

  /** 设置镜像站；传空字符串表示只用官方源；传 null 恢复默认 */
  setMirror(mirror: string | null): AiDownloadConfig {
    if (mirror == null) {
      this.settings?.set(SETTING_MIRROR, null)
    } else {
      let v = String(mirror).trim().replace(/\/+$/, '')
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(v) && !/^https?:\/\//i.test(v)) {
        throw new Error('镜像站地址仅支持 http:// 或 https://')
      }
      if (v && !/^https?:\/\//i.test(v)) v = 'https://' + v
      // 简单校验：必须是可解析的 http(s) URL
      if (v) {
        try {
          const u = new URL(v)
          if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('bad protocol')
        } catch {
          throw new Error('镜像站地址无效，应为 https:// 开头的网址')
        }
      }
      this.settings?.set(SETTING_MIRROR, v)
    }
    this.emit('libraryChanged', { reason: 'aiConfig' })
    return this.downloadConfig()
  }

  /** 是否开启 GPU 加速（用户设置，默认关闭） */
  getGpuAcceleration(): boolean {
    const v = this.settings?.get<string | boolean | null>(SETTING_GPU, null)
    return v === true || v === '1'
  }

  /**
   * 设置 GPU 加速；返回新的配置。
   * 变更后会通知所有已加载的模型会话在下一次加载时按新设置重建（释放旧会话）。
   */
  setGpuAcceleration(enabled: boolean): AiDownloadConfig {
    this.settings?.set(SETTING_GPU, enabled ? '1' : '0')
    configureGpuAcceleration(!!enabled)
    this.emit('libraryChanged', { reason: 'gpuConfig' })
    return this.downloadConfig()
  }

  /** 启动时应用已保存的 GPU 设置 */
  applyGpuSetting(): void {
    configureGpuAcceleration(this.getGpuAcceleration())
  }

  gpuStatus(): AiStatus['gpu'] {
    return gpuAccelerationStatus()
  }

  /** 默认语义搜索 / 自动标签配置（内置词表） */
  private defaultSemanticConfig(): SemanticConfig {
    return {
      ...DEFAULT_SEMANTIC_PARAMS,
      personSearchLabels: [...DEFAULT_PERSON_SEARCH_LABELS],
      petSearchLabels: [...DEFAULT_PET_SEARCH_LABELS],
      labels: LABEL_PROMPTS.map((l) => ({ ...l })),
      customLabels: false
    }
  }

  /** 规整化并夹取数值范围，避免界面输入越界或损坏 settings */
  private sanitizeSemanticConfig(raw: Partial<SemanticConfig> | null | undefined, base: SemanticConfig): SemanticConfig {
    const r = raw ?? {}
    const d = DEFAULT_SEMANTIC_PARAMS
    const customLabels = r.customLabels === true
    const labels = customLabels ? cleanLabelPrompts(r.labels) : base.labels
    return {
      labelThreshold: clampNum(r.labelThreshold, 0.05, 0.95, d.labelThreshold),
      maxLabelsPerPhoto: clampNum(r.maxLabelsPerPhoto, 1, 30, d.maxLabelsPerPhoto, true),
      searchLimit: clampNum(r.searchLimit, 10, 1000, d.searchLimit, true),
      minScore: clampNum(r.minScore, 0, 1, d.minScore),
      topMargin: clampNum(r.topMargin, 0, 0.5, d.topMargin),
      fallbackTopN: clampNum(r.fallbackTopN, 0, 20, d.fallbackTopN, true),
      fallbackMinScore: clampNum(r.fallbackMinScore, 0, 1, d.fallbackMinScore),
      petSemanticLimit: clampNum(r.petSemanticLimit, 10, 1000, d.petSemanticLimit, true),
      personSearchLabels: (() => {
        const list = cleanLabelList(r.personSearchLabels)
        return list.length ? list : [...DEFAULT_PERSON_SEARCH_LABELS]
      })(),
      petSearchLabels: (() => {
        const list = cleanLabelList(r.petSearchLabels)
        return list.length ? list : [...DEFAULT_PET_SEARCH_LABELS]
      })(),
      labels: labels.length ? labels : LABEL_PROMPTS.map((l) => ({ ...l })),
      customLabels: customLabels && labels.length > 0
    }
  }

  /** 当前语义搜索 / 自动标签配置（用户设置优先，缺省用内置默认值） */
  getSemanticConfig(): SemanticConfig {
    const base = this.defaultSemanticConfig()
    const stored = this.settings?.get<Partial<SemanticConfig> | null>(SETTING_SEMANTIC, null)
    if (!stored || typeof stored !== 'object') return base
    const hasCustomLabels = Array.isArray(stored.labels) && stored.labels.length > 0
    const merged: Partial<SemanticConfig> = {
      ...stored,
      // 未显式传 customLabels 时：若带有 labels 就视作自定义词表
      customLabels: stored.customLabels ?? hasCustomLabels
    }
    const sanitized = this.sanitizeSemanticConfig(merged, base)
    // 恢复内置词表（customLabels=false）时使用内置 LABEL_PROMPTS
    if (!sanitized.customLabels) sanitized.labels = base.labels
    return sanitized
  }

  /** 保存语义搜索 / 自动标签配置（部分更新；数值越界会被夹取）；返回保存后的完整配置 */
  setSemanticConfig(patch: Partial<SemanticConfig> | null | undefined): SemanticConfig {
    const p = patch ?? {}
    const base = this.defaultSemanticConfig()
    const current = this.getSemanticConfig()
    // labels 传了但未显式传 customLabels 时视为使用自定义词表；customLabels=false 表示恢复内置词表
    const wantsCustom = p.customLabels === true || (p.customLabels == null && Array.isArray(p.labels))
    const merged: Partial<SemanticConfig> = {
      ...current,
      ...p,
      customLabels: wantsCustom,
      labels: wantsCustom ? (p.labels ?? current.labels) : base.labels
    }
    const cfg = this.sanitizeSemanticConfig(merged, base)
    if (!cfg.customLabels) cfg.labels = base.labels
    // 只持久化非默认/用户字段（labels 仅在自定义词表时保存）
    const store: Partial<SemanticConfig> = {
      labelThreshold: cfg.labelThreshold,
      maxLabelsPerPhoto: cfg.maxLabelsPerPhoto,
      searchLimit: cfg.searchLimit,
      minScore: cfg.minScore,
      topMargin: cfg.topMargin,
      fallbackTopN: cfg.fallbackTopN,
      fallbackMinScore: cfg.fallbackMinScore,
      petSemanticLimit: cfg.petSemanticLimit,
      personSearchLabels: cfg.personSearchLabels,
      petSearchLabels: cfg.petSearchLabels,
      customLabels: cfg.customLabels,
      labels: cfg.customLabels ? cfg.labels : undefined
    }
    this.settings?.set(SETTING_SEMANTIC, stripUndefined(store))
    this.labelEmbCache = null
    this.emit('libraryChanged', { reason: 'aiConfig' })
    return cfg
  }

  downloadConfig(): AiDownloadConfig {
    return {
      mirror: this.getMirror(),
      defaultMirror: DEFAULT_HF_MIRROR,
      modelDir: this.modelsRoot,
      modelDirWritable: true,
      modelsLocation: this.modelsLocation,
      gpuAcceleration: this.getGpuAcceleration(),
      gpuSupported: platformGpuBackend() != null
    }
  }

  status(): AiStatus {
    const total = (this.db.prepare(`SELECT COUNT(*) AS c FROM photos WHERE missing_at IS NULL AND excluded_at IS NULL AND media_type = 'photo'`).get() as { c: number }).c
    const embedded = (this.db.prepare(`SELECT COUNT(*) AS c FROM embeddings WHERE model_version = ?`).get(this.clip.spec.version) as { c: number }).c
    return { clip: this.clip.state(), embeddedCount: embedded, totalPhotos: total, running: this.running, gpu: this.gpuStatus() }
  }

  /**
   * 模型版本迁移：当前嵌入/标签是用旧模型（CLIP ViT-B/32）生成时，清空并按新模型（Chinese-CLIP）重算。
   * 返回是否发生了重置（界面可据此提示“正在用新模型重新生成嵌入”）。
   */
  syncModelVersion(): boolean {
    const current = this.clip.spec.version
    const stored = this.settings?.get<string>(SETTING_EMBED_VERSION, '') ?? ''
    if (stored === current) return false
    const hadOld = (this.db.prepare('SELECT COUNT(*) AS c FROM embeddings').get() as { c: number }).c > 0
    this.db.prepare('DELETE FROM embeddings').run()
    this.db.prepare(`DELETE FROM photo_tags WHERE source = 'ai'`).run()
    this.db.prepare(`DELETE FROM tags WHERE source = 'ai' AND id NOT IN (SELECT DISTINCT tag_id FROM photo_tags)`).run()
    this.db.prepare('UPDATE photos SET ai_state = 0 WHERE ai_state != 0').run()
    this.settings?.set(SETTING_EMBED_VERSION, current)
    if (hadOld) this.emit('libraryChanged', { reason: 'embeddings' })
    return hadOld
  }

  /**
   * 下载语义模型（Chinese-CLIP，带进度事件）；已就绪则立即返回。
   * kind='face' 时下载人脸模型（SCRFD 检测 + ArcFace R50 特征）；缺省/semantic 下载语义模型。
   */
  async downloadModel(kind: 'semantic' | 'face' | 'pet' = 'semantic'): Promise<void> {
    const ids =
      kind === 'face'
        ? [FACE_DETECT_MODEL_ID, FACE_EMBED_MODEL_ID]
        : kind === 'pet'
          ? [PET_DETECT_MODEL_ID, PET_REID_MODEL_ID]
          : [SEMANTIC_MODEL_ID]
    const specs = ids.map((id) => loadModelSpec(id)).filter((spec) => modelState(this.modelsRoot, spec) !== 'ready')
    for (const spec of specs) {
      await ensureModel(this.modelsRoot, (info) => this.emit('modelProgress', { ...info, kind }), spec, { mirror: this.getMirror() })
    }
  }

  // ───────────────────────── EMBED 任务 ─────────────────────────

  startEmbed(): number {
    if (this.running && this.taskId != null) {
      if (this.paused) this.resume()
      return this.taskId
    }
    const task = this.tasksRepo.create('AI_EMBED', 'AI 图像嵌入')
    this.tasksRepo.update(task.id, { status: 'running', startedAt: Date.now() })
    this.taskId = task.id
    this.running = true
    this.paused = false
    this.canceled = false
    this.done = 0
    this.failed = 0
    this.total = this.pendingCount()
    this.tasksRepo.update(task.id, { total: this.total })
    this.emit('taskUpdate', this.tasksRepo.get(task.id))
    void this.embedLoop()
    return task.id
  }

  private pendingCount(): number {
    return (
      this.db
        .prepare(`SELECT COUNT(*) AS c FROM photos WHERE ai_state = 0 AND missing_at IS NULL AND excluded_at IS NULL AND media_type = 'photo'`)
        .get() as { c: number }
    ).c
  }

  private async embedLoop(): Promise<void> {
    try {
      if (this.clip.state().ready) await this.clip.load()
      while (!this.paused && !this.canceled) {
        if (!this.clip.state().ready) {
          this.finish(null, '模型未下载')
          return
        }
        const batch = this.db
          .prepare(
            `SELECT id, abs_path AS absPath FROM photos
             WHERE ai_state = 0 AND missing_at IS NULL AND excluded_at IS NULL AND media_type = 'photo' ORDER BY id ASC LIMIT ?`
          )
          .all(BATCH_SIZE) as { id: number; absPath: string }[]
        if (batch.length === 0) {
          this.finish('done')
          return
        }
        for (const item of batch) {
          if (this.paused || this.canceled) break
          try {
            if (!fs.existsSync(item.absPath)) {
              this.db.prepare('UPDATE photos SET ai_state = 2, updated_at = ? WHERE id = ?').run(Date.now(), item.id)
              this.failed++
              continue
            }
            const emb = await this.clip.embedImage(item.absPath)
            this.db
              .prepare(
                `INSERT INTO embeddings (photo_id, model_version, dim, vec) VALUES (?, ?, ?, ?)
                 ON CONFLICT(photo_id) DO UPDATE SET model_version = excluded.model_version, dim = excluded.dim, vec = excluded.vec`
              )
              .run(item.id, this.clip.spec.version, emb.length, float32ToBuffer(emb))
            this.db.prepare('UPDATE photos SET ai_state = 1, updated_at = ? WHERE id = ?').run(Date.now(), item.id)
            this.done++
          } catch (err) {
            console.warn('[ai] embed failed', item.id, err)
            this.db.prepare('UPDATE photos SET ai_state = 2, updated_at = ? WHERE id = ?').run(Date.now(), item.id)
            this.failed++
          }
          this.pushProgress()
        }
        await new Promise((r) => setImmediate(r))
      }
      if (this.canceled) this.finish('canceled')
      else if (this.paused) this.finish('paused')
    } catch (err) {
      this.finish('failed', err instanceof Error ? err.message : String(err))
    }
  }

  private pushProgress(): void {
    if (this.taskId == null) return
    this.tasksRepo.update(this.taskId, { done: this.done, failed: this.failed, total: this.total })
    this.emit('taskUpdate', this.tasksRepo.get(this.taskId) as TaskInfo)
  }

  private finish(status: 'done' | 'paused' | 'canceled' | 'failed' | null, error?: string): void {
    if (this.taskId == null) return
    const id = this.taskId
    const t = this.tasksRepo.get(id)
    if (status) {
      this.tasksRepo.update(id, {
        status,
        done: this.done,
        failed: this.failed,
        total: this.total,
        error: error ?? null,
        finishedAt: Date.now()
      })
      this.emit('taskUpdate', this.tasksRepo.get(id) as TaskInfo)
      if (status === 'done') {
        // 通知界面刷新（嵌入进度/状态）
        this.emit('libraryChanged', { reason: 'embeddings' })
        // 嵌入完成 → 自动执行自动标签与日常分类
        this.startAutoTag().catch((e) => console.warn('[ai] auto-tag failed', e))
      }
    } else if (error) {
      this.tasksRepo.update(id, { status: 'failed', error, finishedAt: Date.now() })
      this.emit('taskUpdate', this.tasksRepo.get(id) as TaskInfo)
    }
    // 暂停时保留 running/taskId，resume 才能接着跑；其它状态清空
    if (status !== 'paused') {
      this.running = false
      this.taskId = null
    }
    if (status === 'paused') this.paused = true
  }

  pause(): void {
    if (this.running) {
      this.paused = true
      if (this.taskId != null) {
        this.tasksRepo.update(this.taskId, { status: 'paused' })
        this.emit('taskUpdate', this.tasksRepo.get(this.taskId) as TaskInfo)
      }
    }
  }

  resume(): void {
    if (this.paused && this.taskId != null) {
      this.paused = false
      this.tasksRepo.update(this.taskId, { status: 'running' })
      this.emit('taskUpdate', this.tasksRepo.get(this.taskId) as TaskInfo)
      void this.embedLoop()
    }
  }

  cancel(): void {
    if (this.running) {
      this.canceled = true
      // 暂停时 loop 已经退出，不会自己走到 finish；这里直接结束任务
      if (this.paused) {
        this.paused = false
        this.finish('canceled')
      }
    }
  }

  pauseTask(taskId: number): boolean {
    if (this.taskId === taskId && this.running) {
      this.pause()
      return true
    }
    if (this.tagTaskId === taskId && this.tagRunning && !this.tagPaused) {
      this.tagPaused = true
      this.tasksRepo.update(taskId, { status: 'paused' })
      this.emit('taskUpdate', this.tasksRepo.get(taskId) as TaskInfo)
      return true
    }
    return false
  }
  resumeTask(taskId: number): boolean {
    if (this.taskId === taskId && this.paused) {
      this.resume()
      return true
    }
    if (this.tagTaskId === taskId && this.tagPaused) {
      this.tagPaused = false
      this.tasksRepo.update(taskId, { status: 'running' })
      this.emit('taskUpdate', this.tasksRepo.get(taskId) as TaskInfo)
      const wake = this.tagWake
      this.tagWake = null
      wake?.()
      return true
    }
    return false
  }
  cancelTask(taskId: number): boolean {
    if (this.taskId === taskId && this.running) {
      this.cancel()
      return true
    }
    if (this.tagTaskId === taskId && this.tagRunning) {
      this.tagCanceled = true
      const wake = this.tagWake
      this.tagWake = null
      wake?.()
      return true
    }
    return false
  }

  // ───────────────────────── 语义搜索 ─────────────────────────

  /**
   * 语义搜索：Chinese-CLIP 的文本塔是中文 BERT（中文逐字 WordPiece），中文/英文查询都可直接编码，
   * 不再需要旧版的「中英词典翻译 + 英文模板」。
   * 用三种写法（a photo of X / 一张X的照片 / X）的文本嵌入做 ensemble（prompt ensemble 能提升召回），
   * 再与库内图像嵌入求余弦。
   */
  async semanticSearch(query: string, limit?: number | null, sourceId?: number | null): Promise<SemanticSearchResult[]> {
    const q = query.trim()
    if (!q || !this.clip.state().ready) return []
    try {
      const cfg = this.getSemanticConfig()
      const cap = limit != null && Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.min(1000, Math.round(Number(limit))) : cfg.searchLimit
      const avg = await embedQueryEnsemble(this.clip, q)
      const scoped = sourceId != null && Number.isFinite(Number(sourceId))
      const rows = (
        scoped
          ? this.db
              .prepare(
                `SELECT e.photo_id AS id, e.vec AS vec FROM embeddings e JOIN photos p ON p.id = e.photo_id
                 WHERE p.missing_at IS NULL AND p.excluded_at IS NULL AND e.model_version = ? AND p.source_id = ?`
              )
              .all(this.clip.spec.version, Number(sourceId))
          : this.db
              .prepare(
                `SELECT e.photo_id AS id, e.vec AS vec FROM embeddings e JOIN photos p ON p.id = e.photo_id
                 WHERE p.missing_at IS NULL AND p.excluded_at IS NULL AND e.model_version = ?`
              )
              .all(this.clip.spec.version)
      ) as { id: number; vec: Buffer }[]
      const scored: SemanticSearchResult[] = []
      for (const r of rows) {
        const v = bufferToFloat32(r.vec)
        scored.push({ id: r.id, score: cosine(avg, v) })
      }
      return pickSemanticHits(scored, cap, cfg)
    } catch (e) {
      console.warn('[ai] semantic search failed', e)
      return []
    }
  }

  /**
   * 宠物语义类别候选：对配置的宠物语义标签（默认 DEFAULT_PET_SEARCH_LABELS）逐个做语义搜索，
   * 合并去重得到候选照片 id。用于「宠物识别」限定范围（避免全库遍历）；每个类别最多 limit 张。
   */
  async petSemanticCandidates(limitPerQuery?: number | null): Promise<{ ids: number[]; perQuery: { query: string; count: number }[] }> {
    const perQuery: { query: string; count: number }[] = []
    const seen = new Set<number>()
    const ids: number[] = []
    if (!this.clip.state().ready) return { ids, perQuery }
    const cfg = this.getSemanticConfig()
    const perLimit = limitPerQuery != null && Number.isFinite(Number(limitPerQuery)) && Number(limitPerQuery) > 0 ? Math.round(Number(limitPerQuery)) : cfg.petSemanticLimit
    const rows = this.loadEmbeddingsForSearch()
    if (!rows) return { ids, perQuery }
    for (const q of cfg.petSearchLabels) {
      const hits = await this.scoreQueryHits(q, rows, perLimit, cfg)
      perQuery.push({ query: q, count: hits.length })
      for (const h of hits) {
        if (seen.has(h.id)) continue
        seen.add(h.id)
        ids.push(h.id)
      }
    }
    return { ids, perQuery }
  }

  /** 读出当前模型版本的全部可见照片嵌入（语义搜索/候选筛选共用；失败返回 null） */
  private loadEmbeddingsForSearch(): { id: number; vec: Float32Array }[] | null {
    try {
      const raw = this.db
        .prepare(
          `SELECT e.photo_id AS id, e.vec AS vec FROM embeddings e JOIN photos p ON p.id = e.photo_id
           WHERE p.missing_at IS NULL AND p.excluded_at IS NULL AND e.model_version = ?`
        )
        .all(this.clip.spec.version) as { id: number; vec: Buffer }[]
      return raw.map((r) => ({ id: r.id, vec: bufferToFloat32(r.vec) }))
    } catch (e) {
      console.warn('[ai] load embeddings failed', e)
      return null
    }
  }

  /** 对一个查询词打分并按 pickSemanticHits 规则截断（宠物候选筛选用） */
  private async scoreQueryHits(
    q: string,
    rows: { id: number; vec: Float32Array }[],
    limit: number,
    cfg: SemanticConfig = this.getSemanticConfig()
  ): Promise<{ id: number; score: number }[]> {
    try {
      const avg = await embedQueryEnsemble(this.clip, q)
      const scored = rows.map((r) => ({ id: r.id, score: cosine(avg, r.vec) }))
      return pickSemanticHits(scored, limit, cfg)
    } catch (e) {
      console.warn('[ai] semantic candidate failed', q, e)
      return []
    }
  }

  // ───────────────────────── 自动标签（零样本） + 日常分类 ─────────────────────────

  private async labelEmbeddings(labels: LabelPrompt[]): Promise<Float32Array[]> {
    const signature = this.clip.spec.version + '|' + labels.map((l) => `${l.name}\u0001${l.prompt}`).join('\u0002')
    if (this.labelEmbCache && this.labelEmbCache.version === signature) return this.labelEmbCache.labels
    await this.clip.load()
    const embs: Float32Array[] = []
    for (const p of labels) embs.push(await this.clip.embedText(p.prompt))
    this.labelEmbCache = { version: signature, labels: embs }
    return embs
  }

  async startAutoTag(): Promise<{ tagged: number; failed: number }> {
    if (!this.clip.state().ready) return { tagged: 0, failed: 0 }
    if (this.tagRunning && this.tagTaskId != null) return { tagged: 0, failed: 0 }
    // 之前有暂停中的 AI 标签任务：先把它标记为取消，避免任务栏残留
    if (this.tagTaskId != null) {
      this.tasksRepo.update(this.tagTaskId, { status: 'canceled', finishedAt: Date.now() })
      this.emit('taskUpdate', this.tasksRepo.get(this.tagTaskId))
      this.tagTaskId = null
    }
    const cfg = this.getSemanticConfig()
    const labelDefs = cfg.labels
    const task = this.tasksRepo.create('AI_TAG', 'AI 自动标签')
    this.tasksRepo.update(task.id, { status: 'running', startedAt: Date.now() })
    this.emit('taskUpdate', this.tasksRepo.get(task.id))
    this.tagTaskId = task.id
    this.tagRunning = true
    this.tagPaused = false
    this.tagCanceled = false
    let tagged = 0
    let failed = 0
    try {
      const labelEmbs = await this.labelEmbeddings(labelDefs)
      // 只对当前模型版本嵌入且还没打过 AI 标签的照片打分
      const rows = this.db
        .prepare(
          `SELECT e.photo_id AS id, e.vec AS vec FROM embeddings e JOIN photos p ON p.id = e.photo_id
           WHERE p.missing_at IS NULL AND p.excluded_at IS NULL AND e.model_version = ? AND NOT EXISTS (
             SELECT 1 FROM photo_tags pt WHERE pt.photo_id = e.photo_id AND pt.source = 'ai'
           )`
        )
        .all(this.clip.spec.version) as { id: number; vec: Buffer }[]
      this.tasksRepo.update(task.id, { total: rows.length })
      const getTag = this.db.prepare('SELECT id FROM tags WHERE LOWER(name) = LOWER(?) LIMIT 1')
      const insTag = this.db.prepare(`INSERT INTO tags (name, color, source, created_at) VALUES (?, ?, 'ai', ?)`)
      const insLink = this.db.prepare(
        `INSERT OR IGNORE INTO photo_tags (photo_id, tag_id, source, confidence, created_at) VALUES (?, ?, 'ai', ?, ?)`
      )
      const tx = this.db.transaction(
        (items: { photoId: number; labels: { name: string; score: number }[] }[]) => {
          const now = Date.now()
          for (const it of items) {
            for (const l of it.labels) {
              const existing = getTag.get(l.name) as { id: number } | undefined
              let tagId: number
              if (existing) tagId = existing.id
              else {
                tagId = Number(insTag.run(l.name, '#534ab7', now).lastInsertRowid)
              }
              insLink.run(it.photoId, tagId, l.score, now)
            }
          }
        }
      )
      let batch: { photoId: number; labels: { name: string; score: number }[] }[] = []
      for (let i = 0; i < rows.length; i++) {
        if (this.tagCanceled) break
        while (this.tagPaused && !this.tagCanceled) {
          await new Promise<void>((r) => (this.tagWake = r))
        }
        if (this.tagCanceled) break
        const r = rows[i]
        const v = bufferToFloat32(r.vec)
        const scores = labelEmbs.map((le, idx) => ({ idx, score: cosine(v, le) }))
        scores.sort((a, b) => b.score - a.score)
        const labels = scores
          .filter((s) => s.score >= cfg.labelThreshold)
          .slice(0, cfg.maxLabelsPerPhoto)
          .map((s) => ({ name: labelDefs[s.idx].name, score: Math.round(s.score * 1000) / 1000 }))
        if (labels.length) batch.push({ photoId: r.id, labels })
        tagged++
        if (batch.length >= 50) {
          tx(batch)
          batch = []
        }
        if (i % 200 === 0) {
          this.tasksRepo.update(task.id, { done: i })
          this.emit('taskUpdate', this.tasksRepo.get(task.id))
        }
      }
      if (batch.length) tx(batch)
      if (this.tagCanceled) {
        this.tasksRepo.update(task.id, { status: 'canceled', done: tagged, total: rows.length, finishedAt: Date.now() })
      } else {
        this.tasksRepo.update(task.id, { status: 'done', done: rows.length, total: rows.length, finishedAt: Date.now() })
        this.emit('libraryChanged', { reason: 'tags' })
      }
      this.emit('taskUpdate', this.tasksRepo.get(task.id))
    } catch (err) {
      failed++
      this.tasksRepo.update(task.id, { status: 'failed', error: err instanceof Error ? err.message : String(err), finishedAt: Date.now() })
      this.emit('taskUpdate', this.tasksRepo.get(task.id))
    } finally {
      this.tagRunning = false
      this.tagPaused = false
      this.tagCanceled = false
      this.tagTaskId = null
    }
    return { tagged, failed }
  }

  /** 清理已从词表移除的 AI 标签（例如旧版本写入的“截图”等） */
  cleanupRemovedAiTags(): void {
    const allowed = new Set(this.getSemanticConfig().labels.map((l) => l.name))
    const rows = this.db.prepare(`SELECT DISTINCT t.id, t.name FROM photo_tags pt JOIN tags t ON t.id = pt.tag_id WHERE pt.source = 'ai'`).all() as { id: number; name: string }[]
    for (const r of rows) {
      if (!allowed.has(r.name)) {
        this.db.prepare(`DELETE FROM photo_tags WHERE tag_id = ? AND source = 'ai'`).run(r.id)
        this.db.prepare(`DELETE FROM tags WHERE id = ? AND NOT EXISTS (SELECT 1 FROM photo_tags WHERE tag_id = ?)`).run(r.id, r.id)
      }
    }
  }

  /** 重新生成全部 AI 标签（先清除旧的 source='ai' 关联） */
  async retagAll(): Promise<{ tagged: number; failed: number }> {
    this.db.prepare(`DELETE FROM photo_tags WHERE source = 'ai'`).run()
    return this.startAutoTag()
  }
}
