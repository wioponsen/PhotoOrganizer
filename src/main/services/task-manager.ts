import fs from 'node:fs'
import type { Db } from '../db/database'
import type { ScannedFile, WorkerOutMessage } from '../workers/protocol'
import type { AppPaths } from '../paths'
import type { TasksRepo } from '../db/repos/tasks'
import type { SourcesRepo } from '../db/repos/sources'
import { WorkerHandle } from '../workers/worker-handle'
import type { TaskInfo } from '../../shared/types'

export type TaskEmitter = (event: 'taskUpdate' | 'libraryChanged', payload: unknown) => void

/**
 * M1 范围：SCAN 与 THUMB 两类任务的最小调度器。
 * - 同一类型同时只跑 1 个任务
 * - 任务状态持久化在 tasks 表，应用重启时把 running 重置为 pending
 * - 进度通过节流事件推给渲染层
 */
export class TaskManager {
  readonly scanWorker = new WorkerHandle('workers/scan.worker')
  readonly thumbWorker = new WorkerHandle('workers/thumb.worker')

  private scanJobId: string | null = null
  private scanTaskId: number | null = null
  private scanPassId = 0
  private scanBatchBuffer: ScannedFile[] = []
  private scanBatchFlushTimer: NodeJS.Timeout | null = null
  private scanProgressDirty = false
  private scanProgressTimer: NodeJS.Timeout | null = null
  private scanCancelRequested = false

  private thumbTaskId: number | null = null
  private thumbRunning = false
  private thumbPaused = false
  private thumbDone = 0
  private thumbFailed = 0
  private thumbProgressTimer: NodeJS.Timeout | null = null

  /** 扫描/缩略图完成后的回调（M3 用来触发哈希计算） */
  onScanComplete: (() => void) | null = null
  /** 新照片入库后（扫描完成时）回调，参数为 sourceId */
  onHashNeeded: (() => void) | null = null
  /**
   * 其它任务执行器（AI_EMBED/AI_TAG/FACE/PET/HASH/DUPLICATE）的暂停/继续/取消委托。
   * 这些任务由各自服务在独立循环里调度，TaskBar 的按钮统一走 TASK_PAUSE/RESUME/CANCEL → 这里按 taskId 分派。
   */
  taskControls: {
    pause: (taskId: number) => boolean
    resume: (taskId: number) => boolean
    cancel: (taskId: number) => boolean
  }[] = []

  constructor(
    private readonly db: Db,
    private readonly paths: AppPaths,
    private readonly tasksRepo: TasksRepo,
    private readonly sourcesRepo: SourcesRepo,
    private readonly emit: TaskEmitter
  ) {
    this.scanWorker.onMessage((m) => this.onScanWorkerMessage(m))
    this.thumbWorker.onMessage((m) => this.onThumbWorkerMessage(m))
  }

  /**
   * 启动时恢复：上次会话遗留的 running / pending / paused 任务已无实际执行者，
   * 一律标记为 canceled（保留任务记录，设置页「最近任务记录」仍可查看历史）。
   */
  recoverOnStartup(): void {
    this.db
      .prepare(`UPDATE tasks SET status = 'canceled', finished_at = COALESCE(finished_at, ?) WHERE status IN ('running', 'pending', 'paused')`)
      .run(Date.now())
  }

  // ───────────────────────────── SCAN ─────────────────────────────

  /** 启动（或复用）某来源的扫描任务 */
  startScan(sourceId: number): TaskInfo | null {
    const source = this.sourcesRepo.get(sourceId)
    if (!source) return null
    if (!source.reachable) {
      throw new Error('来源路径不可达，无法扫描：' + source.path)
    }
    if (!source.enabled) {
      throw new Error('来源已停用，请先在「来源管理」中启用：' + (source.alias || source.path))
    }

    // 已有正在运行/暂停的扫描任务：先取消（同一时刻只跑一个扫描）
    if (this.scanTaskId != null) {
      this.cancelScan()
    }
    const active = this.tasksRepo.findActive('SCAN')
    if (active) {
      this.cancelScan()
    }

    const task = this.tasksRepo.create('SCAN', `扫描 ${source.alias ?? source.path}`, { sourceId })
    this.tasksRepo.update(task.id, { status: 'running', startedAt: Date.now() })
    this.emitTask(task.id)

    this.scanTaskId = task.id
    this.scanPassId = Date.now()
    this.scanCancelRequested = false
    this.scanJobId = `scan-${task.id}-${this.scanPassId}`
    this.scanBatchBuffer = []
    this.scanProgressDirty = false

    this.scanWorker.send({
      type: 'scan',
      jobId: this.scanJobId,
      sourceId,
      rootPath: source.path,
      scanPassId: this.scanPassId,
      batchSize: 400
    })
    return this.tasksRepo.get(task.id)
  }

  private cancelScan(): void {
    this.scanCancelRequested = true
    if (this.scanJobId) this.scanWorker.send({ type: 'cancel', jobId: this.scanJobId })
    // 立即收尾，避免残留状态
    this.finishScan(false)
  }

  private finishScan(completed: boolean): void {
    if (this.scanTaskId != null) {
      const id = this.scanTaskId
      this.tasksRepo.update(id, {
        status: completed ? 'done' : 'canceled',
        finishedAt: Date.now()
      })
      this.scanTaskId = null
      this.scanJobId = null
      this.emitTask(id)
    }
    if (this.scanBatchFlushTimer) {
      clearTimeout(this.scanBatchFlushTimer)
      this.scanBatchFlushTimer = null
    }
    if (this.scanProgressTimer) {
      clearTimeout(this.scanProgressTimer)
      this.scanProgressTimer = null
    }
    this.scanBatchBuffer = []
    this.emit('libraryChanged', { reason: 'scan' })
  }

  private onScanWorkerMessage(msg: WorkerOutMessage): void {
    if (msg.type === 'scan:batch') {
      if (msg.jobId !== this.scanJobId) return
      this.scanBatchBuffer.push(...msg.files)
      if (!this.scanBatchFlushTimer) {
        // 最多 200ms 攒一批，减少主线程事务次数
        this.scanBatchFlushTimer = setTimeout(() => {
          this.scanBatchFlushTimer = null
          this.flushScanBatch()
        }, 200)
      }
      return
    }
    if (msg.type === 'scan:progress') {
      if (msg.jobId !== this.scanJobId || this.scanTaskId == null) return
      this.tasksRepo.update(this.scanTaskId, { total: msg.scanned, done: msg.scanned })
      this.queueScanProgress()
      return
    }
    if (msg.type === 'scan:done') {
      if (msg.jobId !== this.scanJobId || this.scanTaskId == null) return
      this.flushScanBatch()
      const taskId = this.scanTaskId
      this.tasksRepo.update(taskId, {
        status: 'done',
        total: msg.scanned,
        done: msg.scanned,
        failed: msg.failed,
        finishedAt: Date.now()
      })
      this.scanTaskId = null
      this.scanJobId = null
      this.emitTask(taskId)
      const src = this.tasksRepo.get(taskId)
      if (src) {
        // 更新来源的 last_scan_at
        const payload = this.getTaskPayload(taskId)
        if (payload?.sourceId != null) {
          this.sourcesRepo.setLastScan(payload.sourceId, Date.now())
          // 标记本轮未见到的文件为 missing
          this.markMissing(payload.sourceId, this.scanPassId)
        }
      }
      this.emit('libraryChanged', { reason: 'scanDone' })
      // 扫描完成后自动启动缩略图任务
      this.startThumbs()
      return
    }
    if (msg.type === 'error') {
      // 扫描 Worker 的 error 只影响 SCAN 任务（缩略图 Worker 的 error 在 onThumbWorkerMessage 里处理）
      if (this.scanTaskId != null && (!msg.jobId || msg.jobId === this.scanJobId)) {
        const id = this.scanTaskId
        this.tasksRepo.update(id, { status: 'failed', error: msg.message, finishedAt: Date.now() })
        this.scanTaskId = null
        this.scanJobId = null
        this.emitTask(id)
      }
    }
  }

  private flushScanBatch(): void {
    if (this.scanBatchBuffer.length === 0 || this.scanTaskId == null) return
    const files = this.scanBatchBuffer
    this.scanBatchBuffer = []
    const payload = this.getTaskPayload(this.scanTaskId)
    if (!payload?.sourceId) return
    this.upsertScannedFiles(payload.sourceId, this.scanPassId, files)
  }

  private upsertScannedFiles(sourceId: number, passId: number, files: ScannedFile[]): void {
    const now = Date.now()
    const findStmt = this.db.prepare(
      'SELECT id, size_bytes, mtime, thumb_state FROM photos WHERE source_id = ? AND rel_path = ?'
    )
    const insertStmt = this.db.prepare(
      `INSERT INTO photos (
        source_id, rel_path, abs_path, file_name, ext, media_type, size_bytes, mtime,
        taken_at, taken_at_source, width, height, orientation, camera_make, camera_model, lens,
        focal_length, aperture, iso, exposure_time, gps_lat, gps_lon, has_exif,
        thumb_state, ai_state, face_state, missing_at, last_seen_scan, created_at, updated_at
      ) VALUES (?,?,?,?,?,'photo',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,0,0,NULL,?,?,?)`
    )
    const updateStmt = this.db.prepare(
      `UPDATE photos SET abs_path = ?, file_name = ?, ext = ?, size_bytes = ?, mtime = ?,
        taken_at = ?, taken_at_source = ?, width = ?, height = ?, orientation = ?,
        camera_make = ?, camera_model = ?, lens = ?, focal_length = ?, aperture = ?, iso = ?,
        exposure_time = ?, gps_lat = ?, gps_lon = ?, has_exif = ?,
        missing_at = NULL, last_seen_scan = ?, updated_at = ?,
        thumb_state = CASE WHEN ? = 1 THEN 0 ELSE thumb_state END,
        ai_state = CASE WHEN ? = 1 THEN 0 ELSE ai_state END,
        hash_state = CASE WHEN ? = 1 THEN 0 ELSE hash_state END
       WHERE id = ?`
    )
    const tx = this.db.transaction((batch: ScannedFile[]) => {
      for (const f of batch) {
        const existing = findStmt.get(sourceId, f.relPath) as
          | { id: number; size_bytes: number | null; mtime: number | null; thumb_state: number }
          | undefined
        if (!existing) {
          insertStmt.run(
            sourceId, f.relPath, f.absPath, f.fileName, f.ext, f.sizeBytes, f.mtime,
            f.takenAt, f.takenAtSource, f.width, f.height, f.orientation,
            f.cameraMake, f.cameraModel, f.lens, f.focalLength, f.aperture, f.iso,
            f.exposureTime, f.gpsLat, f.gpsLon, f.hasExif ? 1 : 0,
            passId, now, now
          )
        } else {
          const changed = existing.size_bytes !== f.sizeBytes || existing.mtime !== f.mtime
          updateStmt.run(
            f.absPath, f.fileName, f.ext, f.sizeBytes, f.mtime,
            f.takenAt, f.takenAtSource, f.width, f.height, f.orientation,
            f.cameraMake, f.cameraModel, f.lens, f.focalLength, f.aperture, f.iso,
            f.exposureTime, f.gpsLat, f.gpsLon, f.hasExif ? 1 : 0,
            passId, now, changed ? 1 : 0, changed ? 1 : 0, changed ? 1 : 0, existing.id
          )
        }
      }
    })
    tx(files)
  }

  private markMissing(sourceId: number, passId: number): void {
    const now = Date.now()
    this.db
      .prepare(
        `UPDATE photos SET missing_at = ?, updated_at = ? WHERE source_id = ? AND last_seen_scan != ? AND missing_at IS NULL`
      )
      .run(now, now, sourceId, passId)
  }

  private queueScanProgress(): void {
    if (this.scanProgressDirty) return
    this.scanProgressDirty = true
    this.scanProgressTimer = setTimeout(() => {
      this.scanProgressDirty = false
      if (this.scanTaskId != null) this.emitTask(this.scanTaskId)
    }, 300)
  }

  // ───────────────────────────── THUMB ─────────────────────────────

  startThumbs(): void {
    if (this.thumbRunning) return
    if (this.taskIdWithPendingThumbs() == null) return
    const task = this.tasksRepo.create('THUMB', '生成缩略图')
    this.tasksRepo.update(task.id, { status: 'running', startedAt: Date.now() })
    this.thumbTaskId = task.id
    this.thumbDone = 0
    this.thumbFailed = 0
    this.thumbPaused = false
    this.emitTask(task.id)
    this.thumbLoop()
  }

  private taskIdWithPendingThumbs(): number | null {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS c FROM photos WHERE thumb_state = 0 AND missing_at IS NULL AND excluded_at IS NULL AND media_type = 'photo'`)
      .get() as { c: number }
    return row.c > 0 ? row.c : null
  }

  private thumbLoop(): void {
    if (this.thumbPaused || this.thumbTaskId == null) return
    const pending = this.db
      .prepare(
        `SELECT id, abs_path AS absPath FROM photos
         WHERE thumb_state = 0 AND missing_at IS NULL AND excluded_at IS NULL AND media_type = 'photo'
         ORDER BY id ASC LIMIT 48`
      )
      .all() as { id: number; absPath: string }[]
    if (pending.length === 0) {
      this.finishThumbs()
      return
    }
    this.thumbRunning = true
    const jobId = `thumb-${this.thumbTaskId}-${Date.now()}`
    this.currentThumbJob = jobId
    this.thumbWorker.send({ type: 'thumb', jobId, items: pending })
  }

  private currentThumbJob: string | null = null

  private onThumbWorkerMessage(msg: WorkerOutMessage): void {
    if (msg.type === 'thumb:batch') {
      if (msg.jobId !== this.currentThumbJob) return
      const okIds: number[] = []
      const failIds: number[] = []
      for (const r of msg.results) {
        if (r.ok) okIds.push(r.id)
        else failIds.push(r.id)
      }
      const updOk = this.db.prepare('UPDATE photos SET thumb_state = 1, updated_at = ? WHERE id = ?')
      const updFail = this.db.prepare('UPDATE photos SET thumb_state = 2, updated_at = ? WHERE id = ?')
      const now = Date.now()
      this.db.transaction(() => {
        for (const id of okIds) updOk.run(now, id)
        for (const id of failIds) updFail.run(now, id)
      })()
      this.thumbDone += okIds.length
      this.thumbFailed += failIds.length
      if (this.thumbTaskId != null) {
        this.tasksRepo.update(this.thumbTaskId, { done: this.thumbDone, failed: this.thumbFailed })
        this.queueThumbProgress()
      }
      return
    }
    if (msg.type === 'thumb:done') {
      if (msg.jobId !== this.currentThumbJob) return
      this.thumbRunning = false
      this.emit('libraryChanged', { reason: 'thumbs' })
      if (this.thumbPaused || this.thumbTaskId == null) return
      // 继续下一批
      setImmediate(() => this.thumbLoop())
    }
    if (msg.type === 'error') {
      // 缩略图 Worker 崩溃 / 报错：只让 THUMB 任务失败，不影响正在跑的扫描
      const jobId = msg.jobId ?? ''
      if (this.thumbTaskId != null && (!jobId || jobId === this.currentThumbJob || jobId.startsWith(`thumb-${this.thumbTaskId}-`) || jobId.startsWith('preview-'))) {
        const id = this.thumbTaskId
        this.tasksRepo.update(id, { status: 'failed', error: msg.message, finishedAt: Date.now() })
        this.thumbTaskId = null
        this.thumbRunning = false
        this.currentThumbJob = null
        this.emitTask(id)
      }
    }
  }

  private queueThumbProgress(): void {
    if (this.thumbProgressTimer) return
    this.thumbProgressTimer = setTimeout(() => {
      this.thumbProgressTimer = null
      if (this.thumbTaskId != null) this.emitTask(this.thumbTaskId)
    }, 300)
  }

  private finishThumbs(): void {
    if (this.thumbTaskId == null) return
    const id = this.thumbTaskId
    this.tasksRepo.update(id, {
      status: 'done',
      done: this.thumbDone,
      failed: this.thumbFailed,
      total: this.thumbDone + this.thumbFailed,
      finishedAt: Date.now()
    })
    this.thumbTaskId = null
    this.thumbRunning = false
    this.currentThumbJob = null
    this.emitTask(id)
    this.emit('libraryChanged', { reason: 'thumbsDone' })
    try {
      this.onScanComplete?.()
      this.onHashNeeded?.()
    } catch {
      /* ignore */
    }
  }

  // ───────────────────────────── 通用控制 ─────────────────────────────

  pause(taskId: number): void {
    const t = this.tasksRepo.get(taskId)
    if (!t) return
    if (t.type === 'THUMB' && this.thumbTaskId === taskId) {
      this.thumbPaused = true
      this.tasksRepo.update(taskId, { status: 'paused' })
      this.emitTask(taskId)
    } else if (t.type === 'SCAN' && this.scanTaskId === taskId) {
      // 扫描暂不支持中途暂停（下一版用检查点），暂停即取消
      this.cancelScan()
    } else {
      for (const c of this.taskControls) if (c.pause(taskId)) return
    }
  }

  resume(taskId: number): void {
    const t = this.tasksRepo.get(taskId)
    if (!t) return
    if (t.type === 'THUMB' && this.thumbTaskId === taskId && this.thumbPaused) {
      this.thumbPaused = false
      this.tasksRepo.update(taskId, { status: 'running' })
      this.emitTask(taskId)
      this.thumbLoop()
    } else {
      for (const c of this.taskControls) if (c.resume(taskId)) return
    }
  }

  cancel(taskId: number): void {
    const t = this.tasksRepo.get(taskId)
    if (!t) return
    if (t.type === 'SCAN' && this.scanTaskId === taskId) {
      this.cancelScan()
    } else if (t.type === 'THUMB' && this.thumbTaskId === taskId) {
      this.thumbRunning = false
      this.currentThumbJob = null
      const id = this.thumbTaskId
      this.thumbTaskId = null
      this.thumbPaused = false
      this.tasksRepo.update(id, { status: 'canceled', finishedAt: Date.now() })
      this.emitTask(id)
    } else {
      for (const c of this.taskControls) if (c.cancel(taskId)) return
    }
  }

  private getTaskPayload(taskId: number): { sourceId?: number } | null {
    const row = this.db.prepare('SELECT payload_json FROM tasks WHERE id = ?').get(taskId) as
      | { payload_json: string | null }
      | undefined
    if (!row?.payload_json) return null
    try {
      return JSON.parse(row.payload_json)
    } catch {
      return null
    }
  }

  private emitTask(taskId: number): void {
    const t = this.tasksRepo.get(taskId)
    if (t) this.emit('taskUpdate', t)
  }

  shutdown(): void {
    this.scanWorker.stop()
    this.thumbWorker.stop()
  }
}
