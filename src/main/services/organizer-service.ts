import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import type { Db } from '../db/database'
import type { PhotosRepo } from '../db/repos/photos'
import {
  type OrganizeBatchInfo,
  type OrganizeMode,
  type OrganizePreview,
  type OrganizePreviewItem,
  type OrganizeResult,
  type OrganizeScope,
  type OrganizeTemplate,
  type OrganizeUndoResult
} from '../../shared/organize'
import {
  isInsideRoot,
  renderDestination,
  validateTemplate,
  withConflictSuffix
} from '../utils/organize-template'

const MAX_PREVIEW = 2000

interface Row {
  id: number
  absPath: string
  fileName: string
  ext: string
  takenAt: number | null
  place: string | null
  cameraModel: string | null
  sizeBytes: number | null
  sourceId: number
  relPath: string
}

interface OpRow {
  id: number
  photo_id: number | null
  src_path: string | null
  dst_path: string | null
  status: string
}

const MODE_TAG: Record<OrganizeMode, string> = { move: 'org-move', copy: 'org-copy' }

/**
 * 按模板物理整理（M5）：
 * - preview：只计算目标路径与冲突，不动文件
 * - execute：move（同卷 rename，跨卷 copy+verify+delete）或 copy（复制并校验大小）
 *   全部操作写 op_log（op = org-move / org-copy），batch_id 可撤销
 * - undo：move 模式把文件移回原位并还原数据库路径；copy 模式删除生成的副本（不动原图）
 * 安全约束：目标必须在指定 targetRoot 下；绝不覆盖已存在文件（自动加 _1/_2 后缀）；模板禁止 ".."。
 */
export class OrganizerService {
  constructor(
    private readonly db: Db,
    private readonly photosRepo: PhotosRepo
  ) {}

  /** 解析范围 → 照片列表（使用 photosRepo.index 分页拉全量） */
  private resolveScope(scope: OrganizeScope): Row[] {
    const out: Row[] = []
    let offset = 0
    const page = 500
    for (;;) {
      const res = this.photosRepo.index(scope.query ?? {}, offset, page)
      if (res.items.length === 0) break
      for (const it of res.items) {
        const d = this.photosRepo.getDetail(it.id)
        if (!d) continue
        out.push({
          id: d.id,
          absPath: d.absPath,
          fileName: d.fileName,
          ext: d.ext,
          takenAt: d.takenAt,
          place: d.place,
          cameraModel: d.cameraModel,
          sizeBytes: d.sizeBytes,
          sourceId: d.sourceId,
          relPath: d.relPath
        })
        if (out.length >= MAX_PREVIEW * 5) break
      }
      offset = res.nextOffset
      if (offset >= res.total) break
    }
    return out
  }

  private plan(rows: Row[], tpl: OrganizeTemplate): OrganizePreviewItem[] {
    const items: OrganizePreviewItem[] = []
    const seqByDir = new Map<string, number>()
    const seen = new Set<string>()
    for (const r of rows) {
      const ext = r.ext ? r.ext.replace(/^\./, '') : path.extname(r.fileName).replace(/^\./, '')
      const origName = r.fileName.replace(/\.[^.]+$/, '')
      // 先用 seq=0 算目录，再按目录分配序号
      const probe = renderDestination(tpl, {
        takenAt: r.takenAt,
        event: r.place,
        camera: r.cameraModel,
        ext,
        origName,
        seq: 0
      })
      const dirKey = path.dirname(probe)
      let seq = 0
      if ((tpl.fileTemplate ?? '').includes('{seq}')) {
        seq = (seqByDir.get(dirKey) ?? 0) + 1
        seqByDir.set(dirKey, seq)
      }
      const rel = renderDestination(tpl, {
        takenAt: r.takenAt,
        event: r.place,
        camera: r.cameraModel,
        ext,
        origName,
        seq
      })
      const dstPath = toAbs(tpl.targetRoot, rel)
      const key = dstPath.toLowerCase()
      let conflict = false
      let conflictReason: OrganizePreviewItem['conflictReason'] = null
      if (seen.has(key)) {
        conflict = true
        conflictReason = 'dup_in_plan'
      } else if (fs.existsSync(dstPath)) {
        conflict = true
        conflictReason = 'dst_exists'
      }
      seen.add(key)
      items.push({
        photoId: r.id,
        srcPath: r.absPath,
        dstPath,
        fileName: path.basename(dstPath),
        sizeBytes: r.sizeBytes,
        conflict,
        conflictReason,
        takenAt: r.takenAt,
        event: r.place
      })
    }
    return items
  }

  preview(scope: OrganizeScope, tpl: OrganizeTemplate, limit = 300): OrganizePreview {
    const errors = validateTemplate(tpl)
    if (errors.length) return { items: [], total: 0, conflicts: 0, truncated: false, errors }
    const rows = this.resolveScope(scope)
    const items = this.plan(rows, tpl)
    const conflicts = items.filter((i) => i.conflict).length
    const truncated = items.length > limit
    return { items: items.slice(0, limit), total: items.length, conflicts, truncated, errors: [] }
  }

  execute(scope: OrganizeScope, tpl: OrganizeTemplate): OrganizeResult {
    const errors = validateTemplate(tpl)
    const batchId = `org-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`
    if (errors.length) {
      return { ok: 0, failed: [{ photoId: 0, srcPath: '', error: errors.join('；') }], batchId, renamed: 0 }
    }
    const rows = this.resolveScope(scope)
    const items = this.plan(rows, tpl)
    const rowById = new Map(rows.map((r) => [r.id, r]))
    const targetRoot = path.resolve(tpl.targetRoot)
    fs.mkdirSync(targetRoot, { recursive: true })

    const failed: OrganizeResult['failed'] = []
    const done: { item: OrganizePreviewItem; finalDst: string; moved: boolean }[] = []
    let renamed = 0

    // 先处理无冲突项，再处理冲突项（重名自动加后缀）
    const ordered = [...items].sort((a, b) => Number(a.conflict) - Number(b.conflict))
    for (const item of ordered) {
      if (!isInsideRoot(item.dstPath, targetRoot)) {
        failed.push({ photoId: item.photoId, srcPath: item.srcPath, error: '目标路径越界' })
        continue
      }
      let finalDst = item.dstPath
      let n = 1
      while (fs.existsSync(finalDst)) {
        finalDst = withConflictSuffix(item.dstPath, n++)
        if (n > 999) break
      }
      if (n > 1) renamed++
      try {
        if (!fs.existsSync(item.srcPath)) throw new Error('源文件不存在')
        fs.mkdirSync(path.dirname(finalDst), { recursive: true })
        const samePath = path.resolve(item.srcPath).toLowerCase() === path.resolve(finalDst).toLowerCase()
        if (samePath && tpl.mode === 'copy') {
          // 复制模式不允许把源文件当作目标（源目录不能是目标目录）
          throw new Error('源文件与目标相同：请选择不同的目标目录')
        }
        if (tpl.mode === 'move') {
          if (samePath) {
            done.push({ item, finalDst, moved: false })
            continue
          }
          moveFile(item.srcPath, finalDst)
          const row = rowById.get(item.photoId)!
          // 若仍在原 source 根下，更新 rel_path；否则把 abs_path 改为新绝对路径（rel_path 置为绝对路径标记）
          const srcRoot = this.sourceRootOf(row.sourceId)
          let relPath = finalDst
          let sourceId = row.sourceId
          if (srcRoot && isInsideRoot(finalDst, srcRoot)) {
            relPath = path.relative(srcRoot, finalDst).split(path.sep).join('/')
          } else {
            // 目标目录不在任何已有来源下：自动注册为新的来源，保持索引一致
            const newSource = this.ensureSource(targetRoot)
            sourceId = newSource
            relPath = path.relative(targetRoot, finalDst).split(path.sep).join('/')
          }
          this.db
            .prepare('UPDATE photos SET source_id = ?, abs_path = ?, rel_path = ?, file_name = ?, updated_at = ? WHERE id = ?')
            .run(sourceId, toPosix(finalDst), relPath, path.basename(finalDst), Date.now(), item.photoId)
          done.push({ item, finalDst, moved: true })
        } else {
          fs.copyFileSync(item.srcPath, finalDst)
          const srcSize = fs.statSync(item.srcPath).size
          const dstSize = fs.statSync(finalDst).size
          if (srcSize !== dstSize) throw new Error('复制后大小校验失败')
          done.push({ item, finalDst, moved: false })
        }
      } catch (err) {
        failed.push({ photoId: item.photoId, srcPath: item.srcPath, error: err instanceof Error ? err.message : String(err) })
      }
    }

    // 写 op_log
    const now = Date.now()
    this.ensureMetaColumn()
    const meta = JSON.stringify({ targetRoot: toPosix(targetRoot) })
    const ins = this.db.prepare(
      `INSERT INTO op_log (batch_id, op, photo_id, src_path, dst_path, status, created_at, meta) VALUES (?, ?, ?, ?, ?, 'done', ?, ?)`
    )
    this.db.transaction(() => {
      for (const d of done) {
        // move 模式只记录实际移动的（samePath 无需回滚）；copy 模式全部记录
        if (tpl.mode === 'move' && !d.moved) continue
        ins.run(batchId, MODE_TAG[tpl.mode], d.item.photoId, d.item.srcPath, d.finalDst, now, meta)
      }
    })()
    return { ok: done.length, failed, batchId, renamed }
  }

  /** 撤销整理批次：move → 移回并还原数据库；copy → 删除副本 */
  undo(batchId: string): OrganizeUndoResult {
    const rows = this.db
      .prepare(`SELECT id, photo_id, src_path, dst_path, status, op FROM op_log WHERE batch_id = ? AND status = 'done' ORDER BY id DESC`)
      .all(batchId) as (OpRow & { op: string })[]
    const result: OrganizeUndoResult = { restored: 0, failed: [], removedCopies: 0 }
    if (rows.length === 0) {
      result.failed.push({ srcPath: '', dstPath: '', error: '批次不存在或已撤销' })
      return result
    }
    const op = rows[0].op
    if (op !== 'org-move' && op !== 'org-copy') {
      result.failed.push({ srcPath: '', dstPath: '', error: '该批次不是整理操作，无法用此接口撤销' })
      return result
    }
    for (const r of rows) {
      if (!r.src_path || !r.dst_path) continue
      try {
        if (op === 'org-copy') {
          if (fs.existsSync(r.dst_path)) {
            // 只删除我们自己复制出来的副本：若副本已被用户替换/修改（大小与源不同），跳过并报错，避免误删
            const srcStat = r.src_path && fs.existsSync(r.src_path) ? fs.statSync(r.src_path) : null
            const dstStat = fs.statSync(r.dst_path)
            if (srcStat && dstStat.size !== srcStat.size) {
              throw new Error('副本内容已被修改（与源文件大小不一致），跳过删除')
            }
            fs.unlinkSync(r.dst_path)
          }
          result.removedCopies++
        } else {
          if (!fs.existsSync(r.dst_path)) throw new Error('目标文件已不存在')
          fs.mkdirSync(path.dirname(r.src_path), { recursive: true })
          if (fs.existsSync(r.src_path)) throw new Error('原位置已被占用')
          moveFile(r.dst_path, r.src_path)
          const row = r.photo_id != null
            ? (this.db.prepare('SELECT source_id, rel_path FROM photos WHERE id = ?').get(r.photo_id) as { source_id: number; rel_path: string } | undefined)
            : undefined
          if (r.photo_id != null) {
            // 恢复：沿用当前 source_id 时 rel_path 需要重新相对该来源根路径；最简单可靠的方案是依据 abs_path 重新定位来源
            const src = this.findSourceContaining(r.src_path)
            if (src) {
              this.db
                .prepare('UPDATE photos SET source_id = ?, abs_path = ?, rel_path = ?, file_name = ?, updated_at = ? WHERE id = ?')
                .run(src.id, toPosix(r.src_path), path.relative(src.path, r.src_path).split(path.sep).join('/'), path.basename(r.src_path), Date.now(), r.photo_id)
            } else {
              this.db
                .prepare('UPDATE photos SET abs_path = ?, updated_at = ? WHERE id = ?')
                .run(toPosix(r.src_path), Date.now(), r.photo_id)
            }
          }
          result.restored++
        }
      } catch (err) {
        result.failed.push({ srcPath: r.src_path, dstPath: r.dst_path, error: err instanceof Error ? err.message : String(err) })
      }
    }
    this.db.prepare(`UPDATE op_log SET status = 'undone' WHERE batch_id = ?`).run(batchId)
    return result
  }

  /** 最近整理批次（含是否已撤销） */
  history(limit = 20): OrganizeBatchInfo[] {
    const rows = this.db
      .prepare(
        `SELECT batch_id AS batchId, COUNT(*) AS count, MAX(created_at) AS createdAt, MAX(op) AS op,
                SUM(CASE WHEN status = 'undone' THEN 1 ELSE 0 END) AS undoneCount
         FROM op_log WHERE op IN ('org-move','org-copy') GROUP BY batch_id ORDER BY createdAt DESC LIMIT ?`
      )
      .all(limit) as { batchId: string; count: number; createdAt: number; op: string; undoneCount: number }[]
    return rows.map((r) => {
      const first = this.db.prepare('SELECT src_path, dst_path, meta FROM op_log WHERE batch_id = ? LIMIT 1').get(r.batchId) as
        | { src_path: string | null; dst_path: string | null; meta: string | null }
        | undefined
      let targetRoot = ''
      try {
        const m = first?.meta ? (JSON.parse(first.meta) as { targetRoot?: string }) : null
        if (m?.targetRoot) targetRoot = m.targetRoot
      } catch {
        /* ignore */
      }
      if (!targetRoot && first?.dst_path) targetRoot = path.dirname(first.dst_path)
      return {
        batchId: r.batchId,
        count: r.count,
        createdAt: r.createdAt,
        mode: (r.op === 'org-copy' ? 'copy' : 'move') as OrganizeMode,
        targetRoot,
        undone: r.undoneCount === r.count
      }
    })
  }

  private ensureMetaColumn(): void {
    const cols = this.db.prepare(`PRAGMA table_info(op_log)`).all() as { name: string }[]
    if (!cols.some((c) => c.name === 'meta')) {
      this.db.exec(`ALTER TABLE op_log ADD COLUMN meta TEXT`)
    }
  }

  private sourceRootOf(sourceId: number): string | null {
    const r = this.db.prepare('SELECT path FROM sources WHERE id = ?').get(sourceId) as { path: string } | undefined
    return r?.path ?? null
  }

  private findSourceContaining(absPath: string): { id: number; path: string } | null {
    const rows = this.db.prepare('SELECT id, path FROM sources ORDER BY LENGTH(path) DESC').all() as { id: number; path: string }[]
    for (const r of rows) if (isInsideRoot(absPath, r.path)) return r
    return null
  }

  private ensureSource(rootPath: string): number {
    const p = toPosix(path.resolve(rootPath))
    const existing = this.db.prepare('SELECT id FROM sources WHERE path = ?').get(p) as { id: number } | undefined
    if (existing) return existing.id
    const info = this.db.prepare('INSERT INTO sources (path, alias, enabled, created_at) VALUES (?, ?, 1, ?)').run(p, `整理目标：${path.basename(p)}`, Date.now())
    return Number(info.lastInsertRowid)
  }
}

function toPosix(p: string): string {
  return p.replace(/\\/g, '/')
}

function toAbs(root: string, rel: string): string {
  const base = root.replace(/\\/g, '/').replace(/\/+$/, '')
  return `${base}/${rel.replace(/^\/+/, '')}`
}

/** 移动文件：同卷 rename；跨卷 copy + 校验大小 + 删除源 */
export function moveFile(src: string, dst: string): void {
  try {
    fs.renameSync(src, dst)
    return
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code !== 'EXDEV' && code !== 'EPERM' && code !== 'EACCES') throw err
  }
  fs.copyFileSync(src, dst)
  const a = fs.statSync(src).size
  const b = fs.statSync(dst).size
  if (a !== b) {
    try {
      fs.unlinkSync(dst)
    } catch {
      /* ignore */
    }
    throw new Error('跨卷复制后大小校验失败')
  }
  fs.unlinkSync(src)
}
