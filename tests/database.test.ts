import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openDatabase, getSchemaVersion } from '../src/main/db/database'
import { parseDateFromName } from '../src/main/utils/file-date'

const tmpDb = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'photoorg-test-'))
  return { dir, file: path.join(dir, 'library.db') }
}

describe('数据库与迁移', () => {
  it('首次打开创建全部核心表并启用外键', () => {
    const { file } = tmpDb()
    const db = openDatabase(file)
    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view') ORDER BY name").all() as { name: string }[]
    ).map((r) => r.name)
    for (const t of [
      'sources', 'photos', 'tags', 'photo_tags', 'albums', 'album_photos',
      'faces', 'embeddings', 'dup_groups', 'dup_group_photos', 'tasks', 'op_log',
      'settings', 'schema_migrations', 'groups', 'pets', 'group_templates'
    ]) {
      expect(tables).toContain(t)
    }
    // 0012 清理：已废弃的历史表不再存在
    for (const t of ['events', 'event_photos', 'people', 'photos_fts', 'photo_categories']) {
      expect(tables).not.toContain(t)
    }
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1)
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal')
    expect(getSchemaVersion(db)).toBe(12)
    db.close()
  })

  it('关闭后重新打开不会重复执行迁移', () => {
    const { file } = tmpDb()
    const db1 = openDatabase(file)
    db1.prepare("INSERT INTO settings (key, value) VALUES ('k', 'v')").run()
    db1.close()
    const db2 = openDatabase(file)
    expect(getSchemaVersion(db2)).toBe(12)
    expect((db2.prepare("SELECT value FROM settings WHERE key='k'").get() as { value: string }).value).toBe('v')
    // 级联删除：移除来源后照片被清理
    db2.prepare("INSERT INTO sources (path, created_at) VALUES ('/x', 1)").run()
    const sid = (db2.prepare('SELECT id FROM sources').get() as { id: number }).id
    db2.prepare(
      `INSERT INTO photos (source_id, rel_path, abs_path, file_name, created_at, updated_at)
       VALUES (?, 'a/b.jpg', '/x/a/b.jpg', 'b.jpg', 1, 1)`
    ).run(sid)
    db2.prepare('DELETE FROM sources WHERE id = ?').run(sid)
    expect((db2.prepare('SELECT COUNT(*) AS c FROM photos').get() as { c: number }).c).toBe(0)
    db2.close()
  })
})

describe('文件名日期解析', () => {
  const expected = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0) =>
    Math.floor(new Date(y, mo - 1, d, h, mi, s).getTime() / 1000)

  it('常见命名格式', () => {
    expect(parseDateFromName('IMG_20240501_183000.jpg')).toBe(expected(2024, 5, 1, 18, 30, 0))
    expect(parseDateFromName('Screenshot_2024-05-01-18-30-00.png')).toBe(expected(2024, 5, 1, 18, 30, 0))
    expect(parseDateFromName('WeChat_20240501183000.jpg')).toBe(expected(2024, 5, 1, 18, 30, 0))
    expect(parseDateFromName('2024-05-01 18.30.00.jpg')).toBe(expected(2024, 5, 1, 18, 30, 0))
    expect(parseDateFromName('IMG_20240501_1830.jpg')).toBe(expected(2024, 5, 1, 18, 30, 0))
    expect(parseDateFromName('20240501.jpg')).toBe(expected(2024, 5, 1))
    expect(parseDateFromName('2024-05-01.png')).toBe(expected(2024, 5, 1))
  })

  it('无效与普通文件名返回 null', () => {
    expect(parseDateFromName('random.jpg')).toBeNull()
    expect(parseDateFromName('IMG_0001.jpg')).toBeNull()
    expect(parseDateFromName('2024-02-31.jpg')).toBeNull()
    expect(parseDateFromName('photo-2024-13-01.jpg')).toBeNull()
  })
})
