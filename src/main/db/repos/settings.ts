import fs from 'node:fs'
import path from 'node:path'
import type { Db } from '../database'

export class SettingsRepo {
  constructor(private readonly db: Db) {}

  get<T>(key: string, fallback: T): T {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
      | { value: string }
      | undefined
    if (!row) return fallback
    try {
      return JSON.parse(row.value) as T
    } catch {
      return fallback
    }
  }

  set(key: string, value: unknown): void {
    this.db
      .prepare(
        `INSERT INTO settings (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      )
      .run(key, JSON.stringify(value))
  }
}

/** 每日一次数据库热备份到 <backupDir>/library-YYYYMMDD.db，保留 7 份；返回备份路径或 null */
export async function backupIfNeeded(db: Db, backupDir: string): Promise<string | null> {
  fs.mkdirSync(backupDir, { recursive: true })
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '')
  const target = path.join(backupDir, `library-${stamp}.db`)
  if (fs.existsSync(target)) return null

  await db.backup(target)

  const files = fs
    .readdirSync(backupDir)
    .filter((f) => /^library-\d{8}\.db$/.test(f))
    .sort()
  for (const stale of files.slice(0, Math.max(0, files.length - 7))) {
    try {
      fs.unlinkSync(path.join(backupDir, stale))
    } catch {
      /* ignore */
    }
  }
  return target
}
