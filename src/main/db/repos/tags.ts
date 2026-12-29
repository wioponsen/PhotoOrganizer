import type { Db } from '../database'
import type { TagBrief, TagInfo } from '../../../shared/types'

interface TagRow {
  id: number
  name: string
  color: string | null
  source: string
  parent_id: number | null
  created_at: number
  photo_count?: number
}

export class TagsRepo {
  constructor(private readonly db: Db) {}

  list(): TagInfo[] {
    const rows = this.db
      .prepare(
        `SELECT t.id, t.name, t.color, t.source, t.parent_id, t.created_at,
                (SELECT COUNT(*) FROM photo_tags pt JOIN photos p ON p.id = pt.photo_id
                  WHERE pt.tag_id = t.id AND p.missing_at IS NULL AND p.excluded_at IS NULL) AS photo_count
         FROM tags t ORDER BY t.source, t.name COLLATE NOCASE`
      )
      .all() as TagRow[]
    return rows.map((r) => this.toInfo(r))
  }

  get(id: number): TagInfo | null {
    const r = this.db
      .prepare(
        `SELECT t.id, t.name, t.color, t.source, t.parent_id, t.created_at,
                (SELECT COUNT(*) FROM photo_tags pt JOIN photos p ON p.id = pt.photo_id
                  WHERE pt.tag_id = t.id AND p.missing_at IS NULL AND p.excluded_at IS NULL) AS photo_count
         FROM tags t WHERE t.id = ?`
      )
      .get(id) as TagRow | undefined
    return r ? this.toInfo(r) : null
  }

  findByName(name: string): TagInfo | null {
    const r = this.db
      .prepare('SELECT id FROM tags WHERE LOWER(name) = LOWER(?) LIMIT 1')
      .get(name.trim()) as { id: number } | undefined
    return r ? this.get(r.id) : null
  }

  create(name: string, color: string | null = null, source = 'manual'): TagInfo {
    const clean = name.trim()
    if (!clean) throw new Error('标签名不能为空')
    if (clean.length > 40) throw new Error('标签名过长（最多 40 字）')
    const existing = this.findByName(clean)
    if (existing) return existing
    const info = this.db
      .prepare('INSERT INTO tags (name, color, source, created_at) VALUES (?, ?, ?, ?)')
      .run(clean, color, source, Date.now())
    return this.get(Number(info.lastInsertRowid))!
  }

  rename(id: number, name: string): TagInfo {
    const clean = name.trim()
    if (!clean) throw new Error('标签名不能为空')
    const dup = this.db
      .prepare('SELECT id FROM tags WHERE LOWER(name) = LOWER(?) AND id != ?')
      .get(clean, id) as { id: number } | undefined
    if (dup) throw new Error('已存在同名标签')
    this.db.prepare('UPDATE tags SET name = ? WHERE id = ?').run(clean, id)
    const t = this.get(id)
    if (!t) throw new Error('标签不存在')
    return t
  }

  setColor(id: number, color: string | null): void {
    this.db.prepare('UPDATE tags SET color = ? WHERE id = ?').run(color, id)
  }

  remove(id: number): void {
    this.db.prepare('DELETE FROM tags WHERE id = ?').run(id)
  }

  /** 合并两个标签：把 from 的所有照片关系迁移到 into，然后删除 from */
  merge(fromId: number, intoId: number): void {
    if (fromId === intoId) return
    const tx = this.db.transaction(() => {
      const rows = this.db
        .prepare('SELECT photo_id FROM photo_tags WHERE tag_id = ?')
        .all(fromId) as { photo_id: number }[]
      const ins = this.db.prepare(
        `INSERT OR IGNORE INTO photo_tags (photo_id, tag_id, source, created_at)
         VALUES (?, ?, 'manual', ?)`
      )
      const now = Date.now()
      for (const r of rows) ins.run(r.photo_id, intoId, now)
      this.db.prepare('DELETE FROM tags WHERE id = ?').run(fromId)
    })
    tx()
  }

  addToPhotos(photoIds: number[], tagId: number, source = 'manual'): number {
    if (photoIds.length === 0) return 0
    const now = Date.now()
    const ins = this.db.prepare(
      `INSERT OR IGNORE INTO photo_tags (photo_id, tag_id, source, created_at) VALUES (?, ?, ?, ?)`
    )
    let n = 0
    const tx = this.db.transaction(() => {
      for (const pid of photoIds) n += ins.run(pid, tagId, source, now).changes
    })
    tx()
    return n
  }

  removeFromPhotos(photoIds: number[], tagId: number): number {
    if (photoIds.length === 0) return 0
    const del = this.db.prepare('DELETE FROM photo_tags WHERE photo_id = ? AND tag_id = ?')
    let n = 0
    const tx = this.db.transaction(() => {
      for (const pid of photoIds) n += del.run(pid, tagId).changes
    })
    tx()
    return n
  }

  /** 某张照片的全部标签 */
  forPhoto(photoId: number): TagBrief[] {
    const rows = this.db
      .prepare(
        `SELECT t.id, t.name, t.color, pt.source
         FROM photo_tags pt JOIN tags t ON t.id = pt.tag_id
         WHERE pt.photo_id = ? ORDER BY t.name COLLATE NOCASE`
      )
      .all(photoId) as TagBrief[]
    return rows
  }

  /** 某张照片在某标签下的关系来源（用于区分手动/AI） */
  linkSource(photoId: number, tagId: number): string | null {
    const r = this.db
      .prepare('SELECT source FROM photo_tags WHERE photo_id = ? AND tag_id = ?')
      .get(photoId, tagId) as { source: string } | undefined
    return r?.source ?? null
  }

  private toInfo(r: TagRow): TagInfo {
    return {
      id: r.id,
      name: r.name,
      color: r.color,
      source: r.source,
      parentId: r.parent_id,
      photoCount: r.photo_count ?? 0,
      createdAt: r.created_at
    }
  }
}
