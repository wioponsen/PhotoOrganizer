import fs from 'node:fs'
import path from 'node:path'
import type { Db } from '../db/database'
import type { PhotosRepo } from '../db/repos/photos'
import { isInsideRoot, renderDestination, validateTemplate } from '../utils/organize-template'
import type { OrganizeTemplate } from '../../shared/organize'

export interface ExportOptions {
  /** 导出范围（与 PhotoQuery 一致），例如 { albumId: 3 } 或 { tagId: 2 } */
  query: Record<string, unknown>
  targetDir: string
  /** 可选：按模板重命名（留空则保持原文件名） */
  dirTemplate?: string
  fileTemplate?: string
}

export interface ExportResult {
  ok: number
  failed: { photoId: number; file: string; error: string }[]
  targetDir: string
  /** 因重名自动加后缀的数量 */
  renamed: number
}

/**
 * 导出照片到指定文件夹（复制，不改动原文件；不写 op_log，可重新导出）。
 * 用 photosRepo.index 拉取范围内全部照片，按模板（或原名）复制，遇到重名加 _1/_2 后缀。
 */
export class ExportService {
  constructor(
    private readonly db: Db,
    private readonly photosRepo: PhotosRepo
  ) {}

  export(opts: ExportOptions): ExportResult {
    const targetDir = path.resolve(opts.targetDir || '')
    if (!opts.targetDir) throw new Error('请选择导出目录')
    // 安全检查：导出目录不能等于或位于任何来源目录之内（否则副本会混入图库源，且平铺重命名可能与原文件同名）
    const sources = this.db.prepare('SELECT path FROM sources').all() as { path: string }[]
    const targetLower = targetDir.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    for (const s of sources) {
      const rootLower = s.path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
      // 词法规范化（折叠 . 与 ..）+ 大小写无关的包含判断（Windows 路径不区分大小写）
      if (targetLower === rootLower || isInsideRoot(targetDir, s.path)) {
        throw new Error('导出目录不能位于图库来源目录之内，请选择其他文件夹')
      }
    }
    fs.mkdirSync(targetDir, { recursive: true })
    const tpl: OrganizeTemplate = {
      targetRoot: targetDir,
      dirTemplate: opts.dirTemplate ?? '',
      fileTemplate: opts.fileTemplate ?? '',
      mode: 'copy'
    }
    // 仅校验模板非法字符（targetRoot 已由对话框选择）
    if (tpl.dirTemplate || tpl.fileTemplate) {
      const errs = validateTemplate(tpl).filter((e) => !e.includes('绝对路径'))
      if (errs.length) throw new Error(errs.join('；'))
    }
    const failed: ExportResult['failed'] = []
    let ok = 0
    let renamed = 0
    let offset = 0
    const page = 500
    for (;;) {
      const res = this.photosRepo.index(opts.query as never, offset, page)
      if (res.items.length === 0) break
      for (const it of res.items) {
        const d = this.photosRepo.getDetail(it.id)
        if (!d) continue
        try {
          if (!fs.existsSync(d.absPath)) throw new Error('源文件不存在')
          let rel = ''
          if (tpl.dirTemplate || tpl.fileTemplate) {
            const ext = d.ext ? d.ext.replace(/^\./, '') : path.extname(d.fileName).replace(/^\./, '')
            rel = renderDestination(tpl, {
              takenAt: d.takenAt,
              event: d.place,
              camera: d.cameraModel,
              ext,
              origName: d.fileName.replace(/\.[^.]+$/, ''),
              seq: 0
            })
          } else {
            rel = d.fileName
          }
          let dst = path.join(targetDir, rel)
          if (path.resolve(dst).toLowerCase() === path.resolve(d.absPath).toLowerCase()) {
            throw new Error('目标与源文件相同（源目录不能作为导出目录）')
          }
          let n = 1
          const base = dst
          while (fs.existsSync(dst)) {
            const ext = path.extname(base)
            dst = `${base.slice(0, base.length - ext.length)}_${n++}${ext}`
          }
          if (n > 1) renamed++
          fs.mkdirSync(path.dirname(dst), { recursive: true })
          fs.copyFileSync(d.absPath, dst)
          if (fs.statSync(dst).size !== fs.statSync(d.absPath).size) throw new Error('复制后大小校验失败')
          ok++
        } catch (err) {
          failed.push({ photoId: d.id, file: d.fileName, error: err instanceof Error ? err.message : String(err) })
        }
      }
      offset = res.nextOffset
      if (offset >= res.total) break
    }
    return { ok, failed, targetDir, renamed }
  }
}
