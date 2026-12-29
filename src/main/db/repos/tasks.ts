import type { Db } from '../database'
import type { TaskInfo, TaskStatus, TaskType } from '../../../shared/types'

export interface TaskPayloadMap {
  SCAN: { sourceId: number }
  THUMB: Record<string, never>
  HASH: Record<string, never>
  DUPLICATE: Record<string, never>
  AI_EMBED: Record<string, never>
  AI_TAG: Record<string, never>
  FACE: Record<string, never>
  PET: Record<string, never>
  ORGANIZE: { batchId: string }
  EXPORT: { albumId: number }
}

interface TaskRow {
  id: number
  type: TaskType
  status: TaskStatus
  total: number
  done: number
  failed: number
  payload_json: string | null
  label: string | null
  error: string | null
  created_at: number
  started_at: number | null
  finished_at: number | null
}

export type TaskListener = (info: TaskInfo) => void

export class TasksRepo {
  constructor(private readonly db: Db) {}

  private toInfo(r: TaskRow): TaskInfo {
    let sourceId: number | null = null
    if (r.payload_json) {
      try {
        const p = JSON.parse(r.payload_json) as { sourceId?: unknown }
        if (typeof p.sourceId === 'number') sourceId = p.sourceId
      } catch {
        /* ignore */
      }
    }
    return {
      id: r.id,
      type: r.type,
      status: r.status,
      total: r.total,
      done: r.done,
      failed: r.failed,
      label: r.label,
      error: r.error,
      createdAt: r.created_at,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      sourceId
    }
  }

  list(): TaskInfo[] {
    const rows = this.db.prepare('SELECT * FROM tasks ORDER BY id DESC LIMIT 100').all() as TaskRow[]
    return rows.map((r) => this.toInfo(r))
  }

  get(id: number): TaskInfo | null {
    const r = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as TaskRow | undefined
    return r ? this.toInfo(r) : null
  }

  findActive(type: TaskType): TaskInfo | null {
    const r = this.db
      .prepare(
        `SELECT * FROM tasks WHERE type = ? AND status IN ('pending','running','paused') ORDER BY id DESC LIMIT 1`
      )
      .get(type) as TaskRow | undefined
    return r ? this.toInfo(r) : null
  }

  create(type: TaskType, label: string, payload?: unknown): TaskInfo {
    const now = Date.now()
    const info = this.db
      .prepare(
        `INSERT INTO tasks (type, status, label, payload_json, created_at) VALUES (?, 'pending', ?, ?, ?)`
      )
      .run(type, label, payload == null ? null : JSON.stringify(payload), now)
    return this.get(Number(info.lastInsertRowid))!
  }

  update(id: number, patch: Partial<{ status: TaskStatus; total: number; done: number; failed: number; error: string | null; startedAt: number; finishedAt: number }>): void {
    const cols: string[] = []
    const params: unknown[] = []
    if (patch.status !== undefined) {
      cols.push('status = ?')
      params.push(patch.status)
    }
    if (patch.total !== undefined) {
      cols.push('total = ?')
      params.push(patch.total)
    }
    if (patch.done !== undefined) {
      cols.push('done = ?')
      params.push(patch.done)
    }
    if (patch.failed !== undefined) {
      cols.push('failed = ?')
      params.push(patch.failed)
    }
    if (patch.error !== undefined) {
      cols.push('error = ?')
      params.push(patch.error)
    }
    if (patch.startedAt !== undefined) {
      cols.push('started_at = ?')
      params.push(patch.startedAt)
    }
    if (patch.finishedAt !== undefined) {
      cols.push('finished_at = ?')
      params.push(patch.finishedAt)
    }
    if (!cols.length) return
    params.push(id)
    this.db.prepare(`UPDATE tasks SET ${cols.join(', ')} WHERE id = ?`).run(...params)
  }
}
