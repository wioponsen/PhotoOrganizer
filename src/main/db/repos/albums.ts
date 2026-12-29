import type { Db } from '../database'
import type { AlbumInfo, AlbumKind } from '../../../shared/types'
import { validateRule, type SmartAlbumRule } from '../../../shared/smart-album'

interface AlbumRow {
  id: number
  name: string
  kind: string
  rule_json: string | null
  cover_photo_id: number | null
  sort_order: number
  created_at: number
  photo_count?: number
}

export class AlbumsRepo {
  constructor(private readonly db: Db) {}

  list(): AlbumInfo[] {
    const rows = this.db
      .prepare(
        `SELECT a.*,
                CASE a.kind
                  WHEN 'manual' THEN (SELECT COUNT(*) FROM album_photos ap JOIN photos p ON p.id = ap.photo_id
                                      WHERE ap.album_id = a.id AND p.missing_at IS NULL AND p.excluded_at IS NULL)
                  ELSE NULL
                END AS photo_count
         FROM albums a ORDER BY a.sort_order ASC, a.id DESC`
      )
      .all() as AlbumRow[]
    return rows.map((r) => this.toInfo(r))
  }

  get(id: number): AlbumInfo | null {
    const r = this.db
      .prepare(
        `SELECT a.*,
                CASE a.kind
                  WHEN 'manual' THEN (SELECT COUNT(*) FROM album_photos ap JOIN photos p ON p.id = ap.photo_id
                                      WHERE ap.album_id = a.id AND p.missing_at IS NULL AND p.excluded_at IS NULL)
                  ELSE NULL
                END AS photo_count
         FROM albums a WHERE a.id = ?`
      )
      .get(id) as AlbumRow | undefined
    return r ? this.toInfo(r) : null
  }

  createManual(name: string): AlbumInfo {
    const clean = name.trim()
    if (!clean) throw new Error('相册名不能为空')
    if (clean.length > 60) throw new Error('相册名过长（最多 60 字）')
    const info = this.db
      .prepare(`INSERT INTO albums (name, kind, created_at) VALUES (?, 'manual', ?)`)
      .run(clean, Date.now())
    return this.get(Number(info.lastInsertRowid))!
  }

  createSmart(name: string, rule: SmartAlbumRule): AlbumInfo {
    const clean = name.trim()
    if (!clean) throw new Error('相册名不能为空')
    const check = validateRule(rule)
    if (!check.valid) throw new Error('智能相册规则无效：' + check.errors.map((e) => e.message).join('；'))
    const info = this.db
      .prepare(`INSERT INTO albums (name, kind, rule_json, created_at) VALUES (?, 'smart', ?, ?)`)
      .run(clean, JSON.stringify(rule), Date.now())
    return this.get(Number(info.lastInsertRowid))!
  }

  rename(id: number, name: string): AlbumInfo {
    const clean = name.trim()
    if (!clean) throw new Error('相册名不能为空')
    this.db.prepare('UPDATE albums SET name = ? WHERE id = ?').run(clean, id)
    const a = this.get(id)
    if (!a) throw new Error('相册不存在')
    return a
  }

  updateRule(id: number, rule: SmartAlbumRule): AlbumInfo {
    const check = validateRule(rule)
    if (!check.valid) throw new Error('智能相册规则无效：' + check.errors.map((e) => e.message).join('；'))
    const info = this.db
      .prepare(`UPDATE albums SET rule_json = ? WHERE id = ? AND kind = 'smart'`)
      .run(JSON.stringify(rule), id)
    if (info.changes === 0) throw new Error('只能修改智能相册的规则')
    return this.get(id)!
  }

  remove(id: number): void {
    this.db.prepare('DELETE FROM albums WHERE id = ?').run(id)
  }

  addPhotos(albumId: number, photoIds: number[]): number {
    if (photoIds.length === 0) return 0
    const album = this.get(albumId)
    if (!album) throw new Error('相册不存在')
    if (album.kind !== 'manual') throw new Error('只能往手动相册添加照片')
    const now = Date.now()
    const ins = this.db.prepare(
      `INSERT OR IGNORE INTO album_photos (album_id, photo_id, added_at) VALUES (?, ?, ?)`
    )
    let n = 0
    const tx = this.db.transaction(() => {
      for (const pid of photoIds) n += ins.run(albumId, pid, now).changes
      if (n > 0 && album.coverPhotoId == null) {
        const first = this.db
          .prepare('SELECT photo_id FROM album_photos WHERE album_id = ? ORDER BY added_at ASC LIMIT 1')
          .get(albumId) as { photo_id: number } | undefined
        if (first) this.db.prepare('UPDATE albums SET cover_photo_id = ? WHERE id = ?').run(first.photo_id, albumId)
      }
    })
    tx()
    return n
  }

  removePhotos(albumId: number, photoIds: number[]): number {
    if (photoIds.length === 0) return 0
    const del = this.db.prepare('DELETE FROM album_photos WHERE album_id = ? AND photo_id = ?')
    let n = 0
    const tx = this.db.transaction(() => {
      for (const pid of photoIds) n += del.run(albumId, pid).changes
      const cover = this.db.prepare('SELECT cover_photo_id FROM albums WHERE id = ?').get(albumId) as
        | { cover_photo_id: number | null }
        | undefined
      if (cover && cover.cover_photo_id != null && photoIds.includes(cover.cover_photo_id)) {
        const next = this.db
          .prepare('SELECT photo_id FROM album_photos WHERE album_id = ? ORDER BY added_at DESC LIMIT 1')
          .get(albumId) as { photo_id: number } | undefined
        this.db.prepare('UPDATE albums SET cover_photo_id = ? WHERE id = ?').run(next?.photo_id ?? null, albumId)
      }
    })
    tx()
    return n
  }

  setCover(albumId: number, photoId: number): void {
    this.db.prepare('UPDATE albums SET cover_photo_id = ? WHERE id = ?').run(photoId, albumId)
  }


  /** 计算智能相册的覆盖照片（取组内第一张可用照片），并回写 albums.cover_photo_id */
  refreshSmartCover(albumId: number, ruleSql: { where: string; params: unknown[] }): number | null {
    const where = ruleSql.where ? `AND ${ruleSql.where}` : ''
    const row = this.db
      .prepare(
        `SELECT p.id FROM photos p
         WHERE p.missing_at IS NULL AND p.excluded_at IS NULL AND p.thumb_state = 1 ${where}
         ORDER BY p.taken_at IS NULL, p.taken_at DESC, p.id DESC LIMIT 1`
      )
      .get(...ruleSql.params) as { id: number } | undefined
    const cover = row?.id ?? null
    this.db.prepare('UPDATE albums SET cover_photo_id = ? WHERE id = ?').run(cover, albumId)
    return cover
  }

  private toInfo(r: AlbumRow): AlbumInfo {
    return {
      id: r.id,
      name: r.name,
      kind: r.kind as AlbumKind,
      ruleJson: r.rule_json,
      coverPhotoId: r.cover_photo_id,
      sortOrder: r.sort_order,
      photoCount: r.photo_count ?? 0,
      createdAt: r.created_at
    }
  }
}
