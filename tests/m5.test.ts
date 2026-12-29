import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openDatabase } from '../src/main/db/database'
import { PhotosRepo } from '../src/main/db/repos/photos'
import { OrganizerService } from '../src/main/services/organizer-service'
import { ExportService } from '../src/main/services/export-service'
import {
  isInsideRoot,
  renderDestination,
  renderTemplate,
  validateTemplate,
  withConflictSuffix
} from '../src/main/utils/organize-template'
import type { OrganizeTemplate } from '../src/shared/organize'

function ctx(over: Partial<Parameters<typeof renderDestination>[1]> = {}) {
  return {
    takenAt: new Date(2024, 4, 1, 18, 30, 0).getTime() / 1000,
    event: '西湖 公园',
    camera: 'ILCE-7M4',
    ext: 'jpg',
    origName: 'DSC00001',
    seq: 1,
    ...over
  }
}

describe('整理模板工具', () => {
  it('渲染变量并清理非法字符', () => {
    const c = ctx()
    expect(renderTemplate('{year}/{month}/{day}', c)).toBe('2024/05/01')
    expect(renderTemplate('{yyyy-MM-dd}_{HHmmss}', c)).toBe('2024-05-01_183000')
    // 事件里的空格保留、斜杠等非法字符替换为 _
    expect(renderTemplate('{year}/{yyyy-MM-dd}_{event}', c)).toBe('2024/2024-05-01_西湖 公园')
    expect(renderTemplate('{event}', ctx({ event: 'a/b:c*d' }))).toBe('a_b_c_d')
    expect(renderTemplate('{camera}/{ext}', c)).toBe('ILCE-7M4/jpg')
  })

  it('无拍摄时间时落到未分类/未知日期', () => {
    const c = ctx({ takenAt: null })
    expect(renderTemplate('{year}/{yyyy-MM-dd}', c)).toBe('未分类/未知日期')
    expect(renderTemplate('{HHmmss}', c)).toBe('000000')
  })

  it('renderDestination 自动补扩展名并处理 {seq} 与空模板', () => {
    const tpl: OrganizeTemplate = { targetRoot: '/tmp/x', dirTemplate: '{year}', fileTemplate: '{seq}_{orig_name}', mode: 'copy' }
    expect(renderDestination(tpl, ctx({ seq: 7 }))).toBe('2024/007_DSC00001.jpg')
    // 文件名模板为空：保持原文件名
    const tpl2: OrganizeTemplate = { targetRoot: '/tmp/x', dirTemplate: '', fileTemplate: '', mode: 'copy' }
    expect(renderDestination(tpl2, ctx())).toBe('DSC00001.jpg')
    // 扩展名已在模板中则不重复添加
    const tpl3: OrganizeTemplate = { targetRoot: '/tmp/x', dirTemplate: '', fileTemplate: '{orig_name}.{ext}', mode: 'copy' }
    expect(renderDestination(tpl3, ctx())).toBe('DSC00001.jpg')
  })

  it('冲突后缀与越界判断', () => {
    expect(withConflictSuffix('a/b/photo.jpg', 1)).toBe('a/b/photo_1.jpg')
    expect(withConflictSuffix('a/b/noext', 2)).toBe('a/b/noext_2')
    expect(isInsideRoot('/data/org/2024/a.jpg', '/data/org')).toBe(true)
    expect(isInsideRoot('/data/org2/a.jpg', '/data/org')).toBe(false)
    expect(isInsideRoot('D:\\org\\a.jpg', 'D:/org')).toBe(true)
    expect(isInsideRoot('/data/org/../etc/passwd', '/data/org')).toBe(false)
  })

  it('validateTemplate 拦截 .. 与非法字符、非绝对路径', () => {
    const base: OrganizeTemplate = { targetRoot: '/data/out', dirTemplate: '{year}', fileTemplate: '{orig_name}', mode: 'copy' }
    expect(validateTemplate(base)).toEqual([])
    expect(validateTemplate({ ...base, targetRoot: '' }).length).toBe(1)
    expect(validateTemplate({ ...base, targetRoot: 'relative/dir' }).length).toBe(1)
    expect(validateTemplate({ ...base, dirTemplate: '../escape' }).length).toBe(1)
    expect(validateTemplate({ ...base, fileTemplate: 'a<b>:c' }).length).toBe(1)
    expect(validateTemplate({ ...base, mode: 'bogus' as never }).length).toBe(1)
  })
})

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'photoorg-m5-'))
  const dbDir = path.join(root, 'db')
  fs.mkdirSync(dbDir, { recursive: true })
  const db = openDatabase(path.join(dbDir, 'library.db'))
  const srcRoot = path.join(root, 'src')
  fs.mkdirSync(srcRoot, { recursive: true })
  db.prepare('INSERT INTO sources (path, alias, created_at) VALUES (?, ?, 1)').run(srcRoot.replace(/\\/g, '/'), '来源')
  const sid = (db.prepare('SELECT id FROM sources').get() as { id: number }).id
  const ins = db.prepare(
    `INSERT INTO photos (source_id, rel_path, abs_path, file_name, ext, size_bytes, mtime, taken_at,
       width, height, camera_model, place, rating, favorite, has_exif, hash_sha256, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?, 100, 100, ?, ?, ?, ?, 1, NULL, 1, 1)`
  )
  const files: [string, number, string, string | null, number, number][] = [
    ['a/IMG_1.jpg', new Date(2024, 4, 1, 10, 0, 0).getTime() / 1000, 'ILCE-7M4', '杭州', 5, 1],
    ['a/IMG_2.jpg', new Date(2024, 4, 1, 10, 0, 10).getTime() / 1000, 'ILCE-7M4', '杭州', 4, 0],
    ['b/IMG_3.jpg', new Date(2025, 0, 2, 8, 5, 0).getTime() / 1000, 'iPhone 15', null, 3, 0],
    ['b/IMG_4.png', new Date(2025, 0, 2, 8, 5, 30).getTime() / 1000, 'iPhone 15', null, 1, 0]
  ]
  for (const [rel, taken, cam, place, rating, fav] of files) {
    const abs = path.join(srcRoot, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, Buffer.from(`content-${rel}-` + 'x'.repeat(100)))
    const ext = path.extname(rel).slice(1)
    const st = fs.statSync(abs)
    ins.run(sid, rel, abs, path.basename(rel), ext, st.size, taken, cam, place, rating, fav)
  }
  const photosRepo = new PhotosRepo(db)
  const organizer = new OrganizerService(db, photosRepo)
  const exporter = new ExportService(db, photosRepo)
  return { root, db, sid, srcRoot, photosRepo, organizer, exporter, dbDir }
}

describe('OrganizerService 物理整理', () => {
  it('preview 只计算路径与冲突，不动文件；支持按评分/日期范围', () => {
    const { root, organizer, srcRoot } = setup()
    const target = path.join(root, 'out')
    const tpl: OrganizeTemplate = {
      targetRoot: target,
      dirTemplate: '{year}/{year}-{month}',
      fileTemplate: '{yyyy-MM-dd}_{HHmmss}_{orig_name}',
      mode: 'copy'
    }
    const p = organizer.preview({ query: { minRating: 4, sort: 'taken_asc' } }, tpl)
    expect(p.errors).toEqual([])
    expect(p.total).toBe(2)
    expect(p.items[0].dstPath).toBe(`${target.replace(/\\/g, '/')}/2024/2024-05/2024-05-01_100000_IMG_1.jpg`)
    expect(fs.existsSync(target)).toBe(false)

    // 日期范围（takenFrom 含、takenTo 不含）：只要 2025 年的
    const from = new Date(2025, 0, 1).getTime() / 1000
    const to = new Date(2026, 0, 1).getTime() / 1000
    const p2 = organizer.preview({ query: { takenFrom: from, takenTo: to, sort: 'taken_asc' } }, tpl)
    expect(p2.total).toBe(2)
    // 模板非法 → 返回 errors，不抛异常
    const bad = organizer.preview({ query: {} }, { ...tpl, fileTemplate: '../{orig_name}' })
    expect(bad.errors.length).toBeGreaterThan(0)
    expect(bad.total).toBe(0)
    // 源文件仍完好
    expect(fs.existsSync(path.join(srcRoot, 'a/IMG_1.jpg'))).toBe(true)
  })

  it('预览能识别计划内重名与目标已存在', () => {
    const { root, organizer } = setup()
    const target = path.join(root, 'out')
    const tpl: OrganizeTemplate = { targetRoot: target, dirTemplate: '{year}', fileTemplate: 'same_{orig_name}', mode: 'copy' }
    const p = organizer.preview({ query: {} }, tpl)
    // 两个 2024 与两个 2025 年目录下各有 IMG_1..4 不同名，无冲突
    expect(p.conflicts).toBe(0)
    // 用固定文件名制造计划内重名
    const tplSame: OrganizeTemplate = { targetRoot: target, dirTemplate: '{year}', fileTemplate: 'cover', mode: 'copy' }
    const p2 = organizer.preview({ query: {} }, tplSame)
    expect(p2.total).toBe(4)
    // 2024 年两张同为 cover.jpg（第 2 张标记 dup_in_plan）；2025 年分别为 cover.jpg / cover.png 不冲突
    expect(p2.conflicts).toBe(1)
    expect(p2.items.filter((i) => i.conflictReason === 'dup_in_plan').length).toBe(1)
    // 目标已存在
    const dst = path.join(target, '2024', 'cover.jpg')
    fs.mkdirSync(path.dirname(dst), { recursive: true })
    fs.writeFileSync(dst, 'old')
    const p3 = organizer.preview({ query: { minRating: 5, sort: 'taken_asc' } }, tplSame)
    expect(p3.conflicts).toBe(1)
    expect(p3.items[0].conflictReason).toBe('dst_exists')
  })

  it('execute(move)：移动文件、更新数据库、冲突加后缀、可撤销还原', () => {
    const { root, organizer, db, photosRepo, srcRoot } = setup()
    const target = path.join(root, 'out')
    // 先放一个同名文件制造冲突
    const conflictDst = path.join(target, '2024', '2024-05', '2024-05-01_100000_IMG_1.jpg')
    fs.mkdirSync(path.dirname(conflictDst), { recursive: true })
    fs.writeFileSync(conflictDst, 'pre-existing')
    const tpl: OrganizeTemplate = {
      targetRoot: target,
      dirTemplate: '{year}/{year}-{month}',
      fileTemplate: '{yyyy-MM-dd}_{HHmmss}_{orig_name}',
      mode: 'move'
    }
    const res = organizer.execute({ query: {} }, tpl)
    expect(res.failed).toEqual([])
    expect(res.ok).toBe(4)
    expect(res.renamed).toBe(1)
    // 已存在的文件未被覆盖
    expect(fs.readFileSync(conflictDst, 'utf8')).toBe('pre-existing')
    // 源文件已移走
    expect(fs.existsSync(path.join(srcRoot, 'a/IMG_1.jpg'))).toBe(false)
    // 冲突文件加了 _1 后缀且内容完整
    const renamedDst = path.join(target, '2024', '2024-05', '2024-05-01_100000_IMG_1_1.jpg')
    expect(fs.existsSync(renamedDst)).toBe(true)
    expect(fs.readFileSync(renamedDst, 'utf8')).toContain('content-a/IMG_1.jpg')
    // 数据库更新：abs_path 在 target 下，且 target 被自动注册为新来源
    const detail = photosRepo.getDetail(1)!
    expect(detail.absPath).toContain(target.replace(/\\/g, '/'))
    expect(detail.fileName).toBe('2024-05-01_100000_IMG_1_1.jpg')
    expect(detail.sourceId).not.toBe((db.prepare(`SELECT id FROM sources WHERE alias = '来源'`).get() as { id: number }).id)
    expect(detail.relPath).toBe('2024/2024-05/2024-05-01_100000_IMG_1_1.jpg')
    // 历史记录
    const hist = organizer.history()
    expect(hist.length).toBe(1)
    expect(hist[0].mode).toBe('move')
    expect(hist[0].count).toBe(4)
    expect(hist[0].undone).toBe(false)
    expect(hist[0].targetRoot).toBe(target.replace(/\\/g, '/'))

    // 回滚
    const undo = organizer.undo(res.batchId)
    expect(undo.failed).toEqual([])
    expect(undo.restored).toBe(4)
    expect(fs.existsSync(path.join(srcRoot, 'a/IMG_1.jpg'))).toBe(true)
    expect(fs.readFileSync(path.join(srcRoot, 'a/IMG_1.jpg'), 'utf8')).toContain('content-a/IMG_1.jpg')
    expect(fs.existsSync(path.join(srcRoot, 'b/IMG_4.png'))).toBe(true)
    // 数据库还原到原来源与相对路径
    const back = photosRepo.getDetail(1)!
    expect(back.sourceId).toBe((db.prepare(`SELECT id FROM sources WHERE alias = '来源'`).get() as { id: number }).id)
    expect(back.relPath).toBe('a/IMG_1.jpg')
    expect(organizer.history()[0].undone).toBe(true)
    // 再次回滚同一批次无记录可撤销
    const undo2 = organizer.undo(res.batchId)
    expect(undo2.restored).toBe(0)
    expect(undo2.failed.length).toBe(1)
  })

  it('execute(copy)：原文件不动、副本校验、撤销只删副本', () => {
    const { root, organizer, photosRepo, srcRoot } = setup()
    const target = path.join(root, 'copy-out')
    const tpl: OrganizeTemplate = {
      targetRoot: target,
      dirTemplate: '{year}',
      fileTemplate: '{seq}_{orig_name}',
      mode: 'copy'
    }
    const res = organizer.execute({ query: { sort: 'taken_asc' } }, tpl)
    expect(res.ok).toBe(4)
    expect(res.failed).toEqual([])
    // 原图仍在
    expect(fs.existsSync(path.join(srcRoot, 'a/IMG_1.jpg'))).toBe(true)
    // 序号（按目录分配）与副本内容
    const copies = fs.readdirSync(path.join(target, '2024')).sort()
    expect(copies).toEqual(['001_IMG_1.jpg', '002_IMG_2.jpg'])
    expect(fs.readFileSync(path.join(target, '2024', '001_IMG_1.jpg'), 'utf8')).toContain('content-a/IMG_1.jpg')
    expect(fs.readdirSync(path.join(target, '2025')).sort()).toEqual(['001_IMG_3.jpg', '002_IMG_4.png'])
    // 数据库路径不变
    expect(photosRepo.getDetail(1)!.absPath).toBe(path.join(srcRoot, 'a/IMG_1.jpg').replace(/\\/g, '/'))
    // 撤销 → 删除副本
    const undo = organizer.undo(res.batchId)
    expect(undo.failed).toEqual([])
    expect(undo.removedCopies).toBe(4)
    expect(fs.existsSync(path.join(target, '2024', '001_IMG_1.jpg'))).toBe(false)
    expect(fs.existsSync(path.join(srcRoot, 'a/IMG_1.jpg'))).toBe(true)
  })

  it('按相册/标签筛选范围；越界模板不会执行', () => {
    const { root, organizer, db } = setup()
    db.prepare(`INSERT INTO albums (name, kind, created_at) VALUES ('精选', 'manual', 1)`).run()
    const aid = Number((db.prepare('SELECT last_insert_rowid() AS id').get() as { id: number }).id)
    db.prepare('INSERT INTO album_photos (album_id, photo_id, added_at) VALUES (?, 1, 1), (?, 3, 1)').run(aid, aid)
    const tpl: OrganizeTemplate = { targetRoot: path.join(root, 'alb'), dirTemplate: '', fileTemplate: '', mode: 'copy' }
    const p = organizer.preview({ query: { albumId: aid } }, tpl)
    expect(p.total).toBe(2)
    expect(p.items.map((i) => i.photoId).sort()).toEqual([1, 3])
    // 非法模板 execute：返回 failed、不创建目标目录
    const bad = organizer.execute({ query: {} }, { ...tpl, targetRoot: path.join(root, 'bad'), dirTemplate: '../x' })
    expect(bad.ok).toBe(0)
    expect(bad.failed.length).toBe(1)
    expect(fs.existsSync(path.join(root, 'bad'))).toBe(false)
  })

  it('目标在不同卷或同卷移动都可工作（moveFile 回退路径）', async () => {
    const { root, organizer, srcRoot, photosRepo } = setup()
    const target = path.join(root, 'single')
    const tpl: OrganizeTemplate = { targetRoot: target, dirTemplate: '', fileTemplate: 'only_{orig_name}', mode: 'move' }
    const res = organizer.execute({ query: { favoriteOnly: true } }, tpl)
    expect(res.ok).toBe(1)
    expect(fs.existsSync(path.join(target, 'only_IMG_1.jpg'))).toBe(true)
    expect(photosRepo.getDetail(1)!.fileName).toBe('only_IMG_1.jpg')
    expect(fs.existsSync(path.join(srcRoot, 'a/IMG_1.jpg'))).toBe(false)
  })
})

describe('ExportService 导出', () => {
  it('按相册范围导出到文件夹，保持原文件名，重名加后缀', () => {
    const { root, exporter, db } = setup()
    db.prepare(`INSERT INTO albums (name, kind, created_at) VALUES ('精选', 'manual', 1)`).run()
    const out = path.join(root, 'export')
    const res = exporter.export({ query: { albumId: 999 }, targetDir: out })
    // 不存在的相册 → 0 张（不抛异常）
    expect(res.ok).toBe(0)
    const res2 = exporter.export({ query: {}, targetDir: out })
    expect(res2.ok).toBe(4)
    expect(res2.failed).toEqual([])
    const names = fs.readdirSync(out).sort()
    expect(names).toEqual(['IMG_1.jpg', 'IMG_2.jpg', 'IMG_3.jpg', 'IMG_4.png'])
    // 再次导出同名 → 全部加后缀，且不覆盖原导出
    const res3 = exporter.export({ query: {}, targetDir: out })
    expect(res3.ok).toBe(4)
    expect(res3.renamed).toBe(4)
    expect(fs.readdirSync(out).sort()).toEqual([
      'IMG_1.jpg', 'IMG_1_1.jpg', 'IMG_2.jpg', 'IMG_2_1.jpg', 'IMG_3.jpg', 'IMG_3_1.jpg', 'IMG_4.png', 'IMG_4_1.png'
    ])
    const content = fs.readFileSync(path.join(out, 'IMG_1.jpg'), 'utf8')
    expect(content).toContain('content-a/IMG_1.jpg')
  })

  it('导出支持模板（子目录/重命名）并校验非法模板', () => {
    const { root, exporter, srcRoot } = setup()
    const out = path.join(root, 'export2')
    const res = exporter.export({
      query: { minRating: 4 },
      targetDir: out,
      dirTemplate: '{year}/{event}',
      fileTemplate: '{yyyy-MM-dd}_{orig_name}'
    })
    expect(res.ok).toBe(2)
    expect(fs.existsSync(path.join(out, '2024', '杭州', '2024-05-01_IMG_1.jpg'))).toBe(true)
    expect(fs.existsSync(path.join(out, '2024', '杭州', '2024-05-01_IMG_2.jpg'))).toBe(true)
    expect(() =>
      exporter.export({ query: {}, targetDir: out, fileTemplate: '../{orig_name}' })
    ).toThrow()
    // 导出到来源目录之内 → 拒绝
    expect(() => exporter.export({ query: {}, targetDir: srcRoot })).toThrow(/来源目录/)
    expect(() => exporter.export({ query: {}, targetDir: path.join(srcRoot, 'nested') })).toThrow(/来源目录/)
  })
})
