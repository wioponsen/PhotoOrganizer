import Database from 'better-sqlite3'
import fs from 'node:fs'
import path from 'node:path'
import { MIGRATIONS, type Migration } from './migrations'

export type Db = Database.Database

export interface OpenOptions {
  /** 每个迁移脚本执行完后回调 */
  extra?: (db: Db, version: number) => void
}

/**
 * 打开（必要时创建）SQLite 数据库，配置 PRAGMA，执行未应用的迁移。
 * 应用通过 `@shared` 别名统一调用（electron-vite 主进程构建会解析别名）。
 */
export function openDatabase(dbPath: string, opts: OpenOptions = {}): Db {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  const db = new Database(dbPath)
  try {
    db.pragma('journal_mode = WAL')
    db.pragma('synchronous = NORMAL')
    db.pragma('foreign_keys = OFF')  // 迁移期间关闭，提交后再打开
    db.pragma('legacy_alter_table = OFF')
    db.pragma('temp_store = MEMORY')
    db.pragma('cache_size = -16000')

    db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at INTEGER NOT NULL
    )`)

    applyMigrations(db, MIGRATIONS, opts.extra)

    // 迁移完成后开启外键约束（SQLite 要求在事务外设置）
    db.pragma('foreign_keys = ON')
    const fk = db.pragma('foreign_keys', { simple: true }) as number
    if (fk !== 1) throw new Error('failed to enable foreign_keys')
  } catch (err) {
    db.close()
    throw err
  }
  return db
}

export function applyMigrations(
  db: Db,
  migrations: Migration[] = MIGRATIONS,
  extra?: (db: Db, version: number) => void
): void {
  const applied = new Set<number>(
    (db.prepare('SELECT version FROM schema_migrations').all() as { version: number }[]).map(
      (r) => r.version
    )
  )
  const sorted = [...migrations].sort((a, b) => a.version - b.version)
  const record = db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')

  for (const m of sorted) {
    if (applied.has(m.version)) continue
    const run = db.transaction(() => {
      db.exec(m.sql)
      extra?.(db, m.version)
      record.run(m.version, Date.now())
    })
    run()
  }
}

/** 需要 migration 前先建 FTS 表的情况由 SQL 自行处理；这里提供一致性校验用 */
export function getSchemaVersion(db: Db): number {
  const row = db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as
    | { v: number | null }
    | undefined
  return row?.v ?? 0
}
