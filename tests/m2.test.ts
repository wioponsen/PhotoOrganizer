import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openDatabase } from '../src/main/db/database'
import { TagsRepo } from '../src/main/db/repos/tags'
import { AlbumsRepo } from '../src/main/db/repos/albums'
import { PhotosRepo } from '../src/main/db/repos/photos'
import { validateRule, compileRule } from '../src/shared/smart-album'

function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'photoorg-m2-'))
  const db = openDatabase(path.join(dir, 'library.db'))
  db.prepare(`INSERT INTO sources (path, alias, created_at) VALUES ('D:/Photos', '我的照片', 1)`).run()
  const sid = (db.prepare('SELECT id FROM sources').get() as { id: number }).id
  const ins = db.prepare(
    `INSERT INTO photos (source_id, rel_path, abs_path, file_name, ext, size_bytes, mtime, taken_at,
       width, height, camera_model, rating, favorite, has_exif, hash_sha256, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, 1)`
  )
  const rows: [string, string, string, number, number, number, string | null, number, number, number][] = [
    ['a/IMG_20240101.jpg', 'jpg', 'IMG_20240101.jpg', 1, 4000, 3000, 'ILCE-7M4', 5, 1, 1704067200],
    ['a/IMG_20240102.jpg', 'jpg', 'IMG_20240102.jpg', 1, 4000, 3000, 'ILCE-7M4', 3, 0, 1704153600],
    ['b/IMG_20240601.jpg', 'jpg', 'IMG_20240601.jpg', 1, 2000, 1500, 'iPhone 15', 4, 1, 1717200000],
    ['b/IMG_20240602.jpg', 'jpg', 'IMG_20240602.jpg', 1, 2000, 1500, 'iPhone 15', 0, 0, 1717286400],
    ['c/photo beach.jpg', 'png', 'photo beach.jpg', 1, 800, 600, null, 2, 0, 1720000000],
    ['c/IMG_20241231.jpg', 'jpg', 'IMG_20241231.jpg', 1, 4000, 3000, 'ILCE-7M4', 4, 0, 1735603200]
  ]
  for (const [rel, ext, name, size, w, h, cam, rating, fav, taken] of rows) {
    ins.run(sid, rel, 'D:/Photos/' + rel, name, ext, size, 1, taken, w, h, cam, rating, fav, cam ? 1 : 0)
  }
  const ids = (db.prepare('SELECT id FROM photos ORDER BY id').all() as { id: number }[]).map((r) => r.id)
  return { db, sid, ids }
}

describe('智能相册规则引擎', () => {
  it('校验合法与非法规则', () => {
    expect(validateRule({ and: [{ field: 'rating', op: 'gte', value: 4 }] }).valid).toBe(true)
    expect(validateRule({ and: [{ field: 'tag', op: 'eq', value: '旅行' }] }).valid).toBe(true)
    expect(validateRule({ and: [] }).valid).toBe(false)
    expect(validateRule({ and: [{ field: 'nope', op: 'eq', value: 1 }] }).valid).toBe(false)
    expect(validateRule({ and: [{ field: 'rating', op: 'between', value: [1] }] }).valid).toBe(false)
    expect(validateRule({ and: [{ field: 'favorite', op: 'eq', value: 'yes' }] }).valid).toBe(false)
    expect(validateRule({ and: [{ field: 'rating', op: 'gte', value: 4 }], or: [] }).valid).toBe(false)
  })

  it('compileRule 生成参数化 SQL', () => {
    const c = compileRule({ and: [{ field: 'rating', op: 'gte', value: 4 }, { field: 'favorite', op: 'eq', value: true }] })
    expect(c.where).toContain('p.rating >= ?')
    expect(c.where).toContain('p.favorite = 1')
    expect(c.params).toEqual([4])
    expect(compileRule(null).where).toBe('')
  })
})

describe('仓库层（真实 SQLite）', () => {
  it('标签 CRUD / 批量添加 / 合并', () => {
    const { db, ids } = freshDb()
    const tags = new TagsRepo(db)
    const t1 = tags.create('旅行')
    const t2 = tags.create('家人')
    const dup = tags.create('旅行') // 大小写/重复返回已有
    expect(dup.id).toBe(t1.id)
    expect(tags.addToPhotos(ids.slice(0, 3), t1.id)).toBe(3)
    expect(tags.addToPhotos(ids.slice(0, 3), t1.id)).toBe(0) // 幂等
    expect(tags.addToPhotos(ids.slice(2, 5), t2.id)).toBe(3)
    expect(tags.get(t1.id)!.photoCount).toBe(3)
    expect(tags.forPhoto(ids[0]).map((t) => t.name)).toEqual(['旅行'])
    expect(tags.rename(t2.id, '亲友').name).toBe('亲友')
    tags.merge(t2.id, t1.id)
    expect(tags.get(t2.id)).toBeNull()
    expect(tags.get(t1.id)!.photoCount).toBe(5) // 去重后 5 张
    expect(tags.removeFromPhotos(ids.slice(0, 2), t1.id)).toBe(2)
    expect(tags.get(t1.id)!.photoCount).toBe(3)
    db.close()
  })

  it('手动相册与智能相册查询', () => {
    const { db, ids } = freshDb()
    const albums = new AlbumsRepo(db)
    const photos = new PhotosRepo(db)
    const m = albums.createManual('精选')
    expect(albums.addPhotos(m.id, [ids[0], ids[2], ids[5]])).toBe(3)
    expect(albums.addPhotos(m.id, [ids[0], ids[2], ids[5]])).toBe(0) // 幂等
    expect(albums.get(m.id)!.photoCount).toBe(3)
    expect(photos.index({ albumId: m.id }, 0, 100).total).toBe(3)
    // 删除一张 → 封面更新
    albums.setCover(m.id, ids[0])
    albums.removePhotos(m.id, [ids[0]])
    expect(albums.get(m.id)!.photoCount).toBe(2)
    expect(albums.get(m.id)!.coverPhotoId).toBe(ids[2])

    const smart = albums.createSmart('高分', { and: [{ field: 'rating', op: 'gte', value: 4 }] })
    expect(photos.index({ albumId: smart.id }, 0, 100).total).toBe(3) // 5,4,4
    const smart2 = albums.createSmart('高分 Sony', {
      and: [
        { field: 'rating', op: 'gte', value: 4 },
        { field: 'cameraModel', op: 'contains', value: 'ILCE' }
      ]
    })
    expect(photos.index({ albumId: smart2.id }, 0, 100).items.map((x) => x.id).sort((a, b) => a - b)).toEqual([ids[0], ids[5]].sort((a, b) => a - b))
    const smart3 = albums.createSmart('收藏或5星', {
      or: [{ field: 'favorite', op: 'eq', value: true }, { field: 'rating', op: 'eq', value: 5 }]
    })
    expect(photos.index({ albumId: smart3.id }, 0, 100).total).toBe(2)

    const smartTag = albums.createSmart('旅行标签', { and: [{ field: 'tag', op: 'eq', value: '旅行' }] })
    new TagsRepo(db).addToPhotos([ids[1], ids[4]], new TagsRepo(db).create('旅行').id)
    expect(photos.index({ albumId: smartTag.id }, 0, 100).items.map((x) => x.id)).toEqual([ids[4], ids[1]])

    expect(() => albums.createSmart('bad', { and: [{ field: 'bad' as never, op: 'eq', value: 1 }] as never })).toThrow()
    db.close()
  })

  it('批量更新与标签筛选', () => {
    const { db, ids } = freshDb()
    const photos = new PhotosRepo(db)
    expect(photos.batchUpdate({ ids: ids.slice(0, 4), rating: 2, favorite: false })).toBe(4)
    expect(photos.index({ minRating: 2, maxRating: 2 }, 0, 100).total).toBe(5)
    expect(photos.index({ favoriteOnly: true }, 0, 100).total).toBe(0)
    const tags = new TagsRepo(db)
    const t = tags.create('vip')
    tags.addToPhotos(ids.slice(0, 2), t.id)
    expect(photos.index({ tagId: t.id }, 0, 100).total).toBe(2)
    // 索引项自带标签（网格卡片展示用）：批量带出、未打标签的为空数组
    const withTag = photos.index({ tagId: t.id }, 0, 100).items
    expect(withTag.every((x) => x.tags.some((tg) => tg.id === t.id && tg.name === 'vip'))).toBe(true)
    const noTag = photos.index({ ids: [ids[5]] }, 0, 100).items[0]
    expect(noTag.tags).toEqual([])
    db.close()
  })
})

describe('关键词搜索（文件名 + 标签名）', () => {
  it('关键词查询文件名', () => {
    const { db } = freshDb()
    const photos = new PhotosRepo(db)
    expect(photos.index({ keyword: 'beach' }, 0, 100).total).toBe(1)
    expect(photos.index({ keyword: 'beach' }, 0, 100).items[0]?.fileName).toBe('photo beach.jpg')
    expect(photos.index({ keyword: '不存在' }, 0, 100).total).toBe(0)
    db.close()
  })

  it('关键词同时匹配标签名（文件名不含关键词也能命中，不重复计数）', () => {
    const { db, ids } = freshDb()
    const photos = new PhotosRepo(db)
    const tags = new TagsRepo(db)
    const travel = tags.create('旅行')
    tags.addToPhotos([ids[0], ids[1]], travel.id)
    const beachTag = tags.create('beach')
    tags.addToPhotos([ids[4]], beachTag.id)

    const r1 = photos.index({ keyword: '旅行' }, 0, 100)
    expect(r1.total).toBe(2)
    expect(r1.items.map((x) => x.id).sort((a, b) => a - b)).toEqual([ids[0], ids[1]].sort((a, b) => a - b))

    // 文件名命中 1 张 + 标签命中同 1 张：OR 条件不重复
    const r2 = photos.index({ keyword: 'beach' }, 0, 100)
    expect(r2.total).toBe(1)
    expect(r2.items[0]?.id).toBe(ids[4])

    // 半截关键词也能命中标签（LIKE 子串）
    expect(photos.index({ keyword: '旅' }, 0, 100).total).toBe(2)
    // 与标签筛选/来源筛选叠加仍正确
    expect(photos.index({ keyword: '旅行', tagId: travel.id }, 0, 100).total).toBe(2)
    db.close()
  })

  it('多个关键词用空格/逗号分隔：需同时匹配（AND），每个词可分别命中文件名/标签', () => {
    const { db, ids } = freshDb()
    const photos = new PhotosRepo(db)
    const tags = new TagsRepo(db)
    const travel = tags.create('旅行')
    tags.addToPhotos([ids[0], ids[1], ids[4]], travel.id)
    const aiTag = tags.create('海边', null, 'ai')
    tags.addToPhotos([ids[4]], aiTag.id)
    const food = tags.create('美食')
    tags.addToPhotos([ids[1], ids[4]], food.id)

    // 「旅行 海边」= 同时有 旅行 与 海边 标签的照片
    const r1 = photos.index({ keyword: '旅行 海边' }, 0, 100)
    expect(r1.total).toBe(1)
    expect(r1.items[0]?.id).toBe(ids[4])
    // 中文逗号 / 顿号分隔也支持
    expect(photos.index({ keyword: '旅行，海边' }, 0, 100).total).toBe(1)
    expect(photos.index({ keyword: '旅行、美食' }, 0, 100).items.map((x) => x.id).sort((a, b) => a - b)).toEqual([ids[1], ids[4]].sort((a, b) => a - b))
    // 文件名关键词 + 标签关键词可混合：beach(文件名/标签) + 美食
    expect(photos.index({ keyword: 'beach 美食' }, 0, 100).total).toBe(1)
    // 有一个词没有匹配照片存在 → 0 张（AND 语义）
    expect(photos.index({ keyword: '旅行 不存在' }, 0, 100).total).toBe(0)
    // 重复关键词只算一次
    expect(photos.index({ keyword: '旅行 旅行' }, 0, 100).total).toBe(3)
    db.close()
  })

  it('关键词也匹配已命名的人物/宠物分组名，未命名或隐藏分组不参与', () => {
    const { db, ids } = freshDb()
    const photos = new PhotosRepo(db)
    const now = Date.now()
    const gPerson = Number(db.prepare("INSERT INTO groups (kind, name, hidden, created_at) VALUES ('person', '妈妈', 0, ?)").run(now).lastInsertRowid)
    const gPersonNoName = Number(db.prepare("INSERT INTO groups (kind, name, hidden, created_at) VALUES ('person', NULL, 0, ?)").run(now).lastInsertRowid)
    const gPersonHidden = Number(db.prepare("INSERT INTO groups (kind, name, hidden, created_at) VALUES ('person', '隐藏人', 1, ?)").run(now).lastInsertRowid)
    const gPet = Number(db.prepare("INSERT INTO groups (kind, name, hidden, created_at) VALUES ('pet', '咪咪', 0, ?)").run(now).lastInsertRowid)
    const insFace = db.prepare('INSERT INTO faces (photo_id, bbox, embedding, group_id) VALUES (?, ?, ?, ?)')
    insFace.run(ids[0], '{}', Buffer.alloc(8), gPerson)
    insFace.run(ids[1], '{}', Buffer.alloc(8), gPerson)
    insFace.run(ids[2], '{}', Buffer.alloc(8), gPersonNoName)
    insFace.run(ids[3], '{}', Buffer.alloc(8), gPersonHidden)
    const insPet = db.prepare('INSERT INTO pets (photo_id, bbox, species, embedding, group_id) VALUES (?, ?, ?, ?, ?)')
    insPet.run(ids[2], '{}', 'cat', Buffer.alloc(8), gPet)
    insPet.run(ids[5], '{}', 'cat', Buffer.alloc(8), gPet)

    const byPerson = photos.index({ keyword: '妈妈' }, 0, 100)
    expect(byPerson.total).toBe(2)
    expect(byPerson.items.map((x) => x.id).sort((a, b) => a - b)).toEqual([ids[0], ids[1]].sort((a, b) => a - b))
    // 人物分组标签 + 宠物分组标签的 AND 组合：妈妈 在 ids[0],ids[1]；咪咪 在 ids[2],ids[5] → 无交集
    expect(photos.index({ keyword: '妈妈 咪咪' }, 0, 100).total).toBe(0)
    // 同一张照片同时有 人物分组「爸爸」与用户标签「旅行」时可 AND 命中
    const gPerson2 = Number(db.prepare("INSERT INTO groups (kind, name, hidden, created_at) VALUES ('person', '爸爸', 0, ?)").run(now).lastInsertRowid)
    db.prepare("INSERT INTO faces (photo_id, bbox, embedding, group_id) VALUES (?, '{}', ?, ?)").run(ids[4], Buffer.alloc(8), gPerson2)
    const travelTag = new TagsRepo(db).create('旅行')
    new TagsRepo(db).addToPhotos([ids[4]], travelTag.id)
    expect(photos.index({ keyword: '爸爸 旅行' }, 0, 100).total).toBe(1)
    expect(photos.index({ keyword: '爸爸 旅行' }, 0, 100).items[0]?.id).toBe(ids[4])
    // 宠物分组名
    const byPet = photos.index({ keyword: '咪咪' }, 0, 100)
    expect(byPet.total).toBe(2)
    expect(byPet.items.map((x) => x.id).sort((a, b) => a - b)).toEqual([ids[2], ids[5]].sort((a, b) => a - b))
    // 隐藏分组不匹配
    expect(photos.index({ keyword: '隐藏人' }, 0, 100).total).toBe(0)
    db.close()
  })
})
