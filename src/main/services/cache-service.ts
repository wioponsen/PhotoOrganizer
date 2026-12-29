import fs from 'node:fs'
import fsp from 'node:fs/promises'
import type { Db } from '../db/database'
import type { AppPaths } from '../paths'
import type { CacheStats } from '../../shared/types'

async function dirStats(dir: string): Promise<{ bytes: number; files: number }> {
  let bytes = 0
  let files = 0
  let entries: import('node:fs').Dirent[]
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true })
  } catch {
    return { bytes: 0, files: 0 }
  }
  for (const e of entries) {
    const p = `${dir}/${e.name}`
    if (e.isDirectory()) {
      const sub = await dirStats(p)
      bytes += sub.bytes
      files += sub.files
    } else if (e.isFile()) {
      try {
        const st = await fsp.stat(p)
        bytes += st.size
        files++
      } catch {
        /* ignore */
      }
    }
  }
  return { bytes, files }
}

export class CacheService {
  constructor(
    private readonly db: Db,
    private readonly paths: AppPaths
  ) {}

  async stats(): Promise<CacheStats> {
    const [t, p] = await Promise.all([dirStats(this.paths.thumbsDir), dirStats(this.paths.previewsDir)])
    return { thumbsBytes: t.bytes, thumbsFiles: t.files, previewsBytes: p.bytes, previewsFiles: p.files }
  }

  /** 清理缩略图/预览缓存并把照片重置为待生成（不删原图） */
  async clear(): Promise<{ removedFiles: number }> {
    let removed = 0
    for (const dir of [this.paths.thumbsDir, this.paths.previewsDir]) {
      try {
        const items = await fsp.readdir(dir)
        for (const name of items) {
          const p = `${dir}/${name}`
          try {
            await fsp.rm(p, { recursive: true, force: true })
            removed++
          } catch {
            /* ignore */
          }
        }
      } catch {
        /* ignore */
      }
    }
    fs.mkdirSync(this.paths.thumbsDir, { recursive: true })
    fs.mkdirSync(this.paths.previewsDir, { recursive: true })
    this.db.prepare('UPDATE photos SET thumb_state = 0 WHERE thumb_state = 1').run()
    return { removedFiles: removed }
  }
}
