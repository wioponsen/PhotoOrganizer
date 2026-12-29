import fs from 'node:fs'
import type { Db } from '../database'
import type { SourceInfo } from '../../../shared/types'

interface SourceRow {
  id: number
  path: string
  alias: string | null
  enabled: number
  last_scan_at: number | null
  created_at: number
  photo_count?: number
  missing_count?: number
}

function normalizePath(p: string): string {
  let s = p.replace(/\\/g, '/').replace(/\/+$/, '')
  // Windows 盘符统一大写：d:/xxx -> D:/xxx
  if (/^[a-z]:\//.test(s)) s = s[0].toUpperCase() + s.slice(1)
  return s
}

export class SourcesRepo {
  constructor(private readonly db: Db) {}

  list(): SourceInfo[] {
    const rows = this.db
      .prepare(
        `SELECT s.*,
                (SELECT COUNT(*) FROM photos p WHERE p.source_id = s.id AND p.missing_at IS NULL AND p.excluded_at IS NULL) AS photo_count,
                (SELECT COUNT(*) FROM photos p WHERE p.source_id = s.id AND p.missing_at IS NOT NULL) AS missing_count
         FROM sources s ORDER BY s.created_at ASC, s.id ASC`
      )
      .all() as SourceRow[]
    return rows.map((r) => this.toInfo(r))
  }

  get(id: number): SourceInfo | null {
    const row = this.db
      .prepare(
        `SELECT s.*,
                (SELECT COUNT(*) FROM photos p WHERE p.source_id = s.id AND p.missing_at IS NULL AND p.excluded_at IS NULL) AS photo_count,
                (SELECT COUNT(*) FROM photos p WHERE p.source_id = s.id AND p.missing_at IS NOT NULL) AS missing_count
         FROM sources s WHERE s.id = ?`
      )
      .get(id) as SourceRow | undefined
    return row ? this.toInfo(row) : null
  }

  findByPath(rawPath: string): { id: number } | undefined {
    return this.db.prepare('SELECT id FROM sources WHERE path = ?').get(normalizePath(rawPath)) as
      | { id: number }
      | undefined
  }

  add(rawPath: string, alias?: string | null): number {
    const p = normalizePath(rawPath)
    const now = Date.now()
    const info = this.db
      .prepare(`INSERT INTO sources (path, alias, enabled, created_at) VALUES (?, ?, 1, ?)`)
      .run(p, alias?.trim() || null, now)
    return Number(info.lastInsertRowid)
  }

  remove(id: number): void {
    // 级联删除 photos 及其关联（tags 保留）
    this.db.prepare('DELETE FROM sources WHERE id = ?').run(id)
  }

  setEnabled(id: number, enabled: boolean): void {
    this.db.prepare('UPDATE sources SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, id)
  }

  setLastScan(id: number, at: number): void {
    this.db.prepare('UPDATE sources SET last_scan_at = ? WHERE id = ?').run(at, id)
  }

  setPath(id: number, newPath: string): void {
    const p = normalizePath(newPath)
    const now = Date.now()
    const tx = this.db.transaction(() => {
      this.db.prepare('UPDATE sources SET path = ? WHERE id = ?').run(p, id)
      // 更新所有照片的绝对路径
      const rows = this.db
        .prepare('SELECT id, rel_path FROM photos WHERE source_id = ?')
        .all(id) as { id: number; rel_path: string }[]
      const upd = this.db.prepare('UPDATE photos SET abs_path = ?, updated_at = ? WHERE id = ?')
      for (const r of rows) upd.run(p + '/' + r.rel_path, now, r.id)
    })
    tx()
  }

  private toInfo(r: SourceRow): SourceInfo {
    return {
      id: r.id,
      path: r.path,
      alias: r.alias,
      enabled: r.enabled === 1,
      lastScanAt: r.last_scan_at,
      photoCount: r.photo_count ?? 0,
      missingCount: r.missing_count ?? 0,
      reachable: fs.existsSync(r.path),
      createdAt: r.created_at
    }
  }
}

export { normalizePath }
