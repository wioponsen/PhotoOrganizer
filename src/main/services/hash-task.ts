import fs from 'node:fs'
import type { Db } from '../db/database'
import type { TasksRepo } from '../db/repos/tasks'
import { hashPhoto } from './hash-service'
import type { TaskManager, TaskEmitter } from './task-manager'

/**
 * HASH / DUPLICATE 任务的异步执行器（在独立子进程之外用 Promise 分批调度，避免阻塞主线程过久）。
 * - HASH：对 hash_state=0 且未缺失的照片计算 SHA-256 / dHash / 清晰度
 * - DUPLICATE：重算 dup_groups
 */
export class HashTaskRunner {
  private running = false
  private paused = false
  private canceled = false
  private taskId: number | null = null

  constructor(
    private readonly db: Db,
    private readonly tasksRepo: TasksRepo,
    private readonly taskManager: TaskManager,
    private readonly emit: TaskEmitter
  ) {}

  /** 启动 HASH 任务；若已有进行中的任务则复用 */
  startHash(): number {
    if (this.running && this.taskId != null) {
      if (this.paused) this.resume()
      return this.taskId
    }
    const task = this.tasksRepo.create('HASH', '计算哈希与感知指纹')
    this.tasksRepo.update(task.id, { status: 'running', startedAt: Date.now() })
    this.taskId = task.id
    this.running = true
    this.paused = false
    this.canceled = false
    this.emit('taskUpdate', this.tasksRepo.get(task.id))
    this.loop().catch((err) => {
      console.error('[hash-task] failed:', err)
      this.finish('failed', err instanceof Error ? err.message : String(err))
    })
    return task.id
  }

  private async loop(): Promise<void> {
    const total = this.tasksRepo.get(this.taskId!)?.total ?? 0
    let done = 0
    // 每批 20 张，让出事件循环
    while (!this.paused && !this.canceled) {
      const batch = this.db
        .prepare(
          `SELECT id, abs_path AS absPath FROM photos
           WHERE hash_state = 0 AND missing_at IS NULL AND excluded_at IS NULL AND media_type = 'photo'
           ORDER BY id ASC LIMIT 20`
        )
        .all() as { id: number; absPath: string }[]
      if (batch.length === 0) break
      for (const b of batch) {
        if (this.paused || this.canceled) break
        try {
          if (!fs.existsSync(b.absPath)) {
            this.db.prepare('UPDATE photos SET hash_state = 2, updated_at = ? WHERE id = ?').run(Date.now(), b.id)
            continue
          }
          await hashPhoto(this.db, b.id, b.absPath)
          done++
        } catch {
          this.db.prepare('UPDATE photos SET hash_state = 2, updated_at = ? WHERE id = ?').run(Date.now(), b.id)
        }
        if (done % 5 === 0 && this.taskId != null) {
          this.tasksRepo.update(this.taskId, { done: total > 0 ? Math.min(total, done) : done, total: Math.max(total, done) })
          this.emit('taskUpdate', this.tasksRepo.get(this.taskId))
          await new Promise((r) => setImmediate(r))
        }
      }
    }
    if (this.canceled) {
      this.finish('canceled')
    } else if (this.paused) {
      this.finish('paused')
    } else {
      this.finish('done')
      this.startDuplicate()
    }
  }

  startDuplicate(): number {
    if (this.taskId != null && this.running) {
      // HASH 正在跑时，Duplicate 作为新任务排队
    }
    const task = this.tasksRepo.create('DUPLICATE', '分析重复与相似照片')
    this.tasksRepo.update(task.id, { status: 'running', startedAt: Date.now() })
    this.taskId = task.id
    this.emit('taskUpdate', this.tasksRepo.get(task.id))
    try {
      const { DuplicatesRepo } = require('../db/repos/duplicates') as typeof import('../db/repos/duplicates')
      const n = new DuplicatesRepo(this.db).recompute()
      this.tasksRepo.update(task.id, { status: 'done', total: n, done: n, finishedAt: Date.now() })
    } catch (err) {
      this.tasksRepo.update(task.id, { status: 'failed', error: err instanceof Error ? err.message : String(err), finishedAt: Date.now() })
    }
    this.emit('taskUpdate', this.tasksRepo.get(task.id))
    this.running = false
    this.taskId = null
    this.emit('libraryChanged', { reason: 'duplicates' })
    return task.id
  }

  private finish(status: 'done' | 'paused' | 'canceled' | 'failed', error?: string): void {
    if (this.taskId != null) {
      const t = this.tasksRepo.get(this.taskId)
      const total = t?.done ?? 0
      this.tasksRepo.update(this.taskId, {
        status,
        total: Math.max(total, t?.total ?? 0),
        done: total,
        error: error ?? null,
        finishedAt: Date.now()
      })
      this.emit('taskUpdate', this.tasksRepo.get(this.taskId))
    }
    if (status !== 'paused') {
      this.running = false
      this.taskId = null
    } else {
      this.paused = true
    }
    if (status === 'done') this.emit('libraryChanged', { reason: 'hashes' })
  }

  pause(): void {
    if (this.running && this.taskId != null) {
      this.paused = true
      this.tasksRepo.update(this.taskId, { status: 'paused' })
      this.emit('taskUpdate', this.tasksRepo.get(this.taskId))
    }
  }

  resume(): void {
    if (this.paused && this.taskId != null) {
      this.paused = false
      this.tasksRepo.update(this.taskId, { status: 'running' })
      this.emit('taskUpdate', this.tasksRepo.get(this.taskId))
      this.loop().catch(() => {})
    }
  }

  cancel(): void {
    if (this.running && this.taskId != null) {
      this.canceled = true
      // 暂停时 loop 已经退出，不会自己走到 finish；这里直接结束任务
      if (this.paused) {
        this.paused = false
        this.finish('canceled')
      }
    }
  }

  currentTaskId(): number | null {
    return this.taskId
  }

  /** TaskBar 按 taskId 控制（HASH 任务） */
  pauseTask(taskId: number): boolean {
    if (this.taskId !== taskId || !this.running) return false
    this.pause()
    return true
  }
  resumeTask(taskId: number): boolean {
    if (this.taskId !== taskId || !this.paused) return false
    this.resume()
    return true
  }
  cancelTask(taskId: number): boolean {
    if (this.taskId !== taskId || !this.running) return false
    this.cancel()
    return true
  }
}

