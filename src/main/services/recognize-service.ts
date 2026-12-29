import fs from 'node:fs'
import type { Db } from '../db/database'
import type { TasksRepo } from '../db/repos/tasks'
import type { TaskInfo, TaskType } from '../../shared/types'
import type { TaskEmitter } from './task-manager'

/**
 * 人脸 / 宠物识别服务的公共基类：
 * 两者共享同一套「分批识别任务」状态机（启动 / 暂停 / 继续 / 取消 / 进度推送）与
 * 「关注分组」成员变动的收尾逻辑（组空保留已命名组并删模板、组空删除未命名组、否则刷新模板与封面）。
 *
 * 子类只需要提供：
 *  - kind（'person' | 'pet'，对应 groups.kind 与 group_templates.kind）
 *  - itemsTable（'faces' | 'pets'）
 *  - 取下一批待处理照片（nextBatch / pendingCount）：按 scopeQueue 或 *_state = 0 增量
 *  - 处理单张照片（processPhoto）：检测 + 嵌入 + 写库
 *  - 聚类（recluster）与封面选择（refreshCovers）
 */
export interface RecognizeBaseOptions {
  db: Db
  tasksRepo: TasksRepo
  emit: TaskEmitter
  previewsDir?: string
  /** 识别任务类型：FACE / PET（用于任务记录） */
  taskType: TaskType
  /** 预览缓存子目录名：faces / pets */
  previewSubdir: 'faces' | 'pets'
  /** 当前状态列：face_state / pet_state */
  stateColumn: 'face_state' | 'pet_state'
  /** 识别结果表：faces / pets */
  itemsTable: 'faces' | 'pets'
}

export abstract class RecognizeService {
  protected taskId: number | null = null
  protected running = false
  protected paused = false
  protected canceled = false
  protected done = 0
  protected failed = 0
  protected total = 0
  /** 限定范围识别（M9）：仅处理这些照片 id（例如语义搜索结果）；null 表示按 *_state=0 全量增量 */
  protected scopeQueue: number[] | null = null
  /** 避免 resume/重复调用时并发启动多个 loop */
  protected loopActive = false

  protected constructor(protected readonly opts: RecognizeBaseOptions) {}

  protected get db(): Db {
    return this.opts.db
  }
  protected get tasksRepo(): TasksRepo {
    return this.opts.tasksRepo
  }
  protected get emit(): TaskEmitter {
    return this.opts.emit
  }
  protected get stateColumn(): string {
    return this.opts.stateColumn
  }
  protected get itemsTable(): string {
    return this.opts.itemsTable
  }

  /** 清理识别结果裁剪图缓存（id 会因 DELETE 后复用 rowid，旧缓存必须清掉，否则封面图与内容错位） */
  protected clearPreviewCache(ids?: number[]): void {
    if (!this.opts.previewsDir) return
    const dir = `${this.opts.previewsDir}/${this.opts.previewSubdir}`
    try {
      if (ids) {
        for (const id of ids) {
          try { fs.rmSync(`${dir}/${id}.jpg`, { force: true }) } catch { /* ignore */ }
        }
      } else {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    } catch { /* ignore */ }
  }

  /** 取下一批待处理照片；null 队列 = 按 state=0 增量（子类实现） */
  protected abstract nextBatch(): { id: number; absPath: string }[]

  protected pendingCount(): number {
    return (
      this.db
        .prepare(`SELECT COUNT(*) AS c FROM photos WHERE ${this.stateColumn} = 0 AND missing_at IS NULL AND excluded_at IS NULL AND media_type = 'photo'`)
        .get() as { c: number }
    ).c
  }

  /** 过滤出实际可处理的照片 id（与 nextBatch 的 WHERE 条件一致）：存在、未缺失/未排除、且为照片 */
  protected filterProcessable(ids: number[]): number[] {
    if (ids.length === 0) return []
    const ok = new Set<number>()
    for (let i = 0; i < ids.length; i += 400) {
      const chunk = ids.slice(i, i + 400)
      const q = chunk.map(() => '?').join(',')
      const rows = this.db
        .prepare(`SELECT id FROM photos WHERE id IN (${q}) AND missing_at IS NULL AND excluded_at IS NULL AND media_type = 'photo'`)
        .all(...chunk) as { id: number }[]
      for (const r of rows) ok.add(r.id)
    }
    return ids.filter((id) => ok.has(id))
  }

  /** 处理一张照片（检测 + 嵌入 + 写库）；失败抛错由 loop 计为 failed */
  protected abstract processPhoto(item: { id: number; absPath: string }): Promise<void>

  /** 任务结束后的聚类（正常完成时调用） */
  protected abstract afterLoop(): void

  /**
   * 启动识别任务。
   * @param photoIds 可选：仅识别这些照片（例如语义搜索结果/当前筛选结果）；不传则增量识别所有 state=0 的照片
   */
  protected startTask(photoIds: number[] | null | undefined, label: string, emptyError: string): number {
    if (this.running && this.taskId != null) return this.taskId
    const scoped = Array.isArray(photoIds) && photoIds.length > 0
    const rawIds = scoped ? [...new Set(photoIds!.map(Number).filter((n) => Number.isFinite(n) && n > 0))] : []
    // 与 nextBatch 的 SQL 过滤条件保持一致，确保 total 等于实际会处理的张数（否则任务栏 done+failed 永远小于 total）
    const ids = scoped ? this.filterProcessable(rawIds) : null
    if (scoped && (!ids || ids.length === 0)) throw new Error(emptyError)
    const task = this.tasksRepo.create(this.opts.taskType, scoped ? `${label}（限定 ${ids!.length} 张）` : label)
    this.tasksRepo.update(task.id, { status: 'running', startedAt: Date.now() })
    this.taskId = task.id
    this.running = true
    this.paused = false
    this.canceled = false
    this.done = 0
    this.failed = 0
    this.scopeQueue = ids
    this.total = ids ? ids.length : this.pendingCount()
    this.tasksRepo.update(task.id, { total: this.total })
    this.emit('taskUpdate', this.tasksRepo.get(task.id))
    void this.loop()
    return task.id
  }

  protected async loop(): Promise<void> {
    this.loopActive = true
    try {
      while (!this.paused && !this.canceled) {
        const batch = this.nextBatch()
        if (batch.length === 0) break
        for (const item of batch) {
          if (this.paused || this.canceled) break
          try {
            if (!fs.existsSync(item.absPath)) {
              this.db.prepare(`UPDATE photos SET ${this.stateColumn} = 2, updated_at = ? WHERE id = ?`).run(Date.now(), item.id)
              this.failed++
              this.pushProgress()
              continue
            }
            await this.processPhoto(item)
            this.done++
          } catch (err) {
            console.warn(`[${this.opts.taskType.toLowerCase()}] failed`, item.id, err)
            this.db.prepare(`UPDATE photos SET ${this.stateColumn} = 2, updated_at = ? WHERE id = ?`).run(Date.now(), item.id)
            this.failed++
          }
          this.pushProgress()
        }
        await new Promise((r) => setImmediate(r))
      }
      if (this.canceled) this.finish('canceled')
      else if (this.paused) this.finish('paused')
      else {
        this.afterLoop()
        this.finish('done')
      }
    } catch (err) {
      this.finish('failed', err instanceof Error ? err.message : String(err))
    } finally {
      this.loopActive = false
    }
  }

  protected pushProgress(): void {
    if (this.taskId == null) return
    this.tasksRepo.update(this.taskId, { done: this.done, failed: this.failed, total: this.total })
    this.emit('taskUpdate', this.tasksRepo.get(this.taskId) as TaskInfo)
  }

  protected finish(status: 'done' | 'paused' | 'canceled' | 'failed', error?: string): void {
    if (this.taskId == null) return
    const id = this.taskId
    this.tasksRepo.update(id, {
      status,
      done: this.done,
      failed: this.failed,
      total: this.total,
      error: error ?? null,
      finishedAt: Date.now()
    })
    this.emit('taskUpdate', this.tasksRepo.get(id) as TaskInfo)
    if (status === 'done') this.emit('libraryChanged', { reason: this.opts.previewSubdir })
    // 暂停时保留队列与 taskId：resume 时继续处理剩余范围；完成/取消/失败后清空
    if (status !== 'paused') {
      this.running = false
      this.taskId = null
      this.scopeQueue = null
    }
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
      if (!this.loopActive) void this.loop()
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

  /** 任务控制路由（TaskBar 的 暂停/继续/取消 按 task.type 分派到对应服务） */
  pauseTask(taskId: number): boolean {
    if (this.taskId !== taskId || !this.running || this.paused) return false
    this.pause()
    return true
  }
  resumeTask(taskId: number): boolean {
    if (this.taskId !== taskId || !this.paused) return false
    this.resume()
    return true
  }
  cancelTask(taskId: number): boolean {
    if (this.taskId !== taskId || !this.running || this.canceled) return false
    this.cancel()
    return true
  }
}
