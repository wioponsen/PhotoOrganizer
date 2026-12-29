import type { Db } from '../database'
import type {
  BatchPhotoPatch,
  ListResult,
  PhotoDetail,
  PhotoIndexItem,
  PhotoPatch,
  PhotoQuery,
  TagBrief
} from '../../../shared/types'
import { compileRule } from '../../../shared/smart-album'
import { VISIBLE_P, VISIBLE_PLAIN } from '../visibility'

interface PhotoRow {
  id: number
  source_id: number
  taken_at: number | null
  width: number | null
  height: number | null
  rating: number
  favorite: number
  thumb_state: number
  ext: string | null
  file_name: string
  missing_at: number | null
}

const ORDER_BY: Record<string, string> = {
  taken_desc: 'p.taken_at IS NULL, p.taken_at DESC, p.id DESC',
  taken_asc: 'p.taken_at IS NULL, p.taken_at ASC, p.id ASC',
  added_desc: 'p.created_at DESC, p.id DESC',
  name_asc: 'p.file_name COLLATE NOCASE ASC, p.id ASC'
}

const INDEX_COLS = `p.id, p.source_id, p.taken_at, p.width, p.height, p.rating, p.favorite,
  p.thumb_state, p.ext, p.file_name, p.missing_at`

export class PhotosRepo {
  constructor(private readonly db: Db) {}

  count(): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS c FROM photos WHERE ${VISIBLE_PLAIN}`)
      .get() as { c: number }
    return row.c
  }

  /**
   * 统一查询入口：结构化条件（来源/收藏/评分）+ 标签 + 相册（手动/智能规则）+ 关键词。
   * 规则编译结果全部走参数绑定。
   */
  index(query: PhotoQuery, offset: number, limit: number): ListResult<PhotoIndexItem> & { nextOffset: number } {
    const where: string[] = [VISIBLE_P]
    const params: unknown[] = []
    let joinSql = ''

    // 按 id 列表批量取（语义搜索结果 / 人物宠物分组的照片列表），免去逐张 getDetail 的 IPC 往返
    if (query.ids && query.ids.length > 0) {
      const ids = [...new Set(query.ids.map(Number).filter((n) => Number.isFinite(n) && n > 0))]
      if (ids.length === 0) return { items: [], total: 0, nextOffset: offset }
      // 用 json_each 传数组：不受 SQLite 参数个数上限限制（大分组可能有上万张照片）
      where.push('p.id IN (SELECT value FROM json_each(?))')
      params.push(JSON.stringify(ids))
    }
    if (query.sourceId != null) {
      where.push('p.source_id = ?')
      params.push(query.sourceId)
    }
    if (query.favoriteOnly) where.push('p.favorite = 1')
    if (query.minRating) {
      where.push('p.rating >= ?')
      params.push(query.minRating)
    }
    if (query.maxRating) {
      where.push('p.rating <= ?')
      params.push(query.maxRating)
    }
    if (query.takenFrom != null) {
      where.push('p.taken_at IS NOT NULL AND p.taken_at >= ?')
      params.push(query.takenFrom)
    }
    if (query.takenTo != null) {
      where.push('p.taken_at IS NOT NULL AND p.taken_at < ?')
      params.push(query.takenTo)
    }

    // 标签筛选
    if (query.tagId != null) {
      where.push('EXISTS (SELECT 1 FROM photo_tags pt WHERE pt.photo_id = p.id AND pt.tag_id = ?)')
      params.push(query.tagId)
    }

    // 相册筛选：手动相册走关联表；智能相册现场编译规则
    let orderSql = ORDER_BY[query.sort ?? 'taken_desc'] ?? ORDER_BY.taken_desc
    const joinParams: unknown[] = []
    if (query.albumId != null) {
      const album = this.db.prepare('SELECT id, kind, rule_json FROM albums WHERE id = ?').get(query.albumId) as
        | { id: number; kind: string; rule_json: string | null }
        | undefined
      if (!album) {
        return { items: [], total: 0, nextOffset: offset }
      }
      if (album.kind === 'manual') {
        joinSql = 'JOIN album_photos ap ON ap.photo_id = p.id AND ap.album_id = ?'
        joinParams.push(album.id)
        if (!query.sort) orderSql = 'ap.added_at DESC, p.id DESC'
      } else {
        let rule: unknown = null
        try {
          rule = album.rule_json ? JSON.parse(album.rule_json) : null
        } catch {
          rule = null
        }
        const compiled = compileRule(rule as never)
        if (compiled.where) {
          where.push(compiled.where)
          params.push(...compiled.params)
        }
      }
    }

    // 关键词：按空白 / 逗号 / 顿号拆分为多个词，所有词都要匹配（AND）。
    // 每个词可匹配：文件名、任意标签名（含 AI 智能分类与用户标签）、已命名（未隐藏）的人物 / 宠物分组名。
    if (query.keyword && query.keyword.trim()) {
      for (const token of splitKeywordTokens(query.keyword)) {
        const like = `%${escapeLike(token)}%`
        where.push(
          `(p.file_name LIKE ? ESCAPE '\\'
            OR EXISTS (SELECT 1 FROM photo_tags pt JOIN tags t ON t.id = pt.tag_id
                       WHERE pt.photo_id = p.id AND t.name LIKE ? ESCAPE '\\')
            OR EXISTS (SELECT 1 FROM faces f JOIN groups g ON g.id = f.group_id
                       WHERE f.photo_id = p.id AND g.kind = 'person' AND g.hidden = 0
                         AND g.name IS NOT NULL AND TRIM(g.name) != '' AND g.name LIKE ? ESCAPE '\\')
            OR EXISTS (SELECT 1 FROM pets pe JOIN groups pg ON pg.id = pe.group_id
                       WHERE pe.photo_id = p.id AND pg.kind = 'pet' AND pg.hidden = 0
                         AND pg.name IS NOT NULL AND TRIM(pg.name) != '' AND pg.name LIKE ? ESCAPE '\\'))`
        )
        params.push(like, like, like, like)
      }
    }

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
    // 参数顺序：JOIN 参数在最前（占位符在 FROM 子句），随后是 WHERE 参数
    const allParams = [...joinParams, ...params]
    const total = (
      this.db
        .prepare(`SELECT COUNT(*) AS c FROM photos p ${joinSql} ${whereSql}`)
        .get(...allParams) as { c: number }
    ).c
    const rows = this.db
      .prepare(
        `SELECT ${INDEX_COLS} FROM photos p ${joinSql} ${whereSql}
         ORDER BY ${orderSql} LIMIT ? OFFSET ?`
      )
      .all(...allParams, limit, offset) as PhotoRow[]
    // 一次查出本页所有照片的标签（避免逐张查询），供网格卡片展示
    const tagsByPhoto = this.tagsForPhotos(rows.map((r) => r.id))
    const items = rows.map((r) => this.toIndex(r, tagsByPhoto.get(r.id) ?? []))
    return { items, total, nextOffset: offset + items.length }
  }

  /** 批量取多张照片的标签，按 photo_id 分组 */
  private tagsForPhotos(photoIds: number[]): Map<number, TagBrief[]> {
    const out = new Map<number, TagBrief[]>()
    if (photoIds.length === 0) return out
    const rows = this.db
      .prepare(
        `SELECT pt.photo_id AS photoId, t.id, t.name, t.color, pt.source
         FROM photo_tags pt JOIN tags t ON t.id = pt.tag_id
         WHERE pt.photo_id IN (SELECT value FROM json_each(?))
         ORDER BY t.name COLLATE NOCASE`
      )
      .all(JSON.stringify(photoIds)) as (TagBrief & { photoId: number })[]
    for (const r of rows) {
      const list = out.get(r.photoId)
      const brief: TagBrief = { id: r.id, name: r.name, color: r.color, source: r.source }
      if (list) list.push(brief)
      else out.set(r.photoId, [brief])
    }
    return out
  }

  getDetail(id: number): PhotoDetail | null {
    const r = this.db.prepare('SELECT * FROM photos WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined
    if (!r) return null
    const tags = this.db
      .prepare(
        `SELECT t.id, t.name, t.color, pt.source FROM photo_tags pt JOIN tags t ON t.id = pt.tag_id
         WHERE pt.photo_id = ? ORDER BY t.name COLLATE NOCASE`
      )
      .all(id) as TagBrief[]
    return {
      id: r.id as number,
      sourceId: r.source_id as number,
      relPath: r.rel_path as string,
      absPath: r.abs_path as string,
      fileName: r.file_name as string,
      ext: (r.ext as string) ?? '',
      mediaType: r.media_type as PhotoDetail['mediaType'],
      sizeBytes: (r.size_bytes as number) ?? null,
      mtime: (r.mtime as number) ?? null,
      takenAt: (r.taken_at as number) ?? null,
      takenAtSource: (r.taken_at_source as string) ?? null,
      width: (r.width as number) ?? null,
      height: (r.height as number) ?? null,
      orientation: (r.orientation as number) ?? null,
      cameraMake: (r.camera_make as string) ?? null,
      cameraModel: (r.camera_model as string) ?? null,
      lens: (r.lens as string) ?? null,
      focalLength: (r.focal_length as number) ?? null,
      aperture: (r.aperture as number) ?? null,
      iso: (r.iso as number) ?? null,
      exposureTime: (r.exposure_time as string) ?? null,
      gpsLat: (r.gps_lat as number) ?? null,
      gpsLon: (r.gps_lon as number) ?? null,
      place: (r.place as string) ?? null,
      hasExif: r.has_exif === 1,
      hashSha256: (r.hash_sha256 as string) ?? null,
      sharpness: (r.sharpness as number) ?? null,
      rating: r.rating as number,
      favorite: r.favorite === 1,
      thumbState: r.thumb_state as number,
      aiState: r.ai_state as number,
      faceState: r.face_state as number,
      missing: r.missing_at != null,
      createdAt: r.created_at as number,
      updatedAt: r.updated_at as number,
      tags: tags
    }
  }

  updateMeta(id: number, patch: PhotoPatch): PhotoDetail | null {
    const sets: string[] = []
    const params: unknown[] = []
    if (patch.rating != null) {
      const r = Math.max(0, Math.min(5, Math.round(patch.rating)))
      sets.push('rating = ?')
      params.push(r)
    }
    if (patch.favorite != null) {
      sets.push('favorite = ?')
      params.push(patch.favorite ? 1 : 0)
    }
    if (!sets.length) return this.getDetail(id)
    sets.push('updated_at = ?')
    params.push(Date.now(), id)
    this.db.prepare(`UPDATE photos SET ${sets.join(', ')} WHERE id = ?`).run(...params)
    return this.getDetail(id)
  }

  /** 批量修改评分/收藏（单事务） */
  batchUpdate(patch: BatchPhotoPatch): number {
    const ids = [...new Set(patch.ids)].filter((n) => Number.isInteger(n) && n > 0)
    if (ids.length === 0) return 0
    const sets: string[] = []
    const setParams: unknown[] = []
    if (patch.rating != null) {
      sets.push('rating = ?')
      setParams.push(Math.max(0, Math.min(5, Math.round(patch.rating))))
    }
    if (patch.favorite != null) {
      sets.push('favorite = ?')
      setParams.push(patch.favorite ? 1 : 0)
    }
    if (sets.length === 0) return 0
    sets.push('updated_at = ?')
    setParams.push(Date.now())
    const stmt = this.db.prepare(`UPDATE photos SET ${sets.join(', ')} WHERE id = ?`)
    let n = 0
    const tx = this.db.transaction(() => {
      for (const id of ids) n += stmt.run(...setParams, id).changes
    })
    tx()
    return n
  }

  /** 取下一批需要生成缩略图的照片（按 id 顺序） */
  pendingThumbs(limit: number): { id: number; absPath: string }[] {
    return this.db
      .prepare(
        `SELECT id, abs_path AS absPath FROM photos
         WHERE thumb_state = 0 AND ${VISIBLE_PLAIN} AND media_type = 'photo'
         ORDER BY id ASC LIMIT ?`
      )
      .all(limit) as { id: number; absPath: string }[]
  }

  absPathOf(id: number): string | null {
    const row = this.db.prepare('SELECT abs_path AS p FROM photos WHERE id = ?').get(id) as
      | { p: string }
      | undefined
    return row?.p ?? null
  }

  private toIndex(r: PhotoRow, tags: TagBrief[] = []): PhotoIndexItem {
    return {
      id: r.id,
      sourceId: r.source_id,
      takenAt: r.taken_at,
      width: r.width,
      height: r.height,
      rating: r.rating,
      favorite: r.favorite === 1,
      thumbState: r.thumb_state,
      ext: r.ext ?? '',
      fileName: r.file_name,
      missing: r.missing_at != null,
      tags
    }
  }
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (m) => '\\' + m)
}

/** 把搜索框输入拆成多个关键词（空格 / 逗号 / 顿号 / 分号分隔，去重） */
export function splitKeywordTokens(kw: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of kw.split(/[\s,，、;；]+/)) {
    const t = raw.trim()
    if (!t) continue
    const key = t.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(t)
  }
  return out
}
