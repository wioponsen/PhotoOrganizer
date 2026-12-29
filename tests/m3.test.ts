import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import { openDatabase } from '../src/main/db/database'
import { DuplicatesRepo } from '../src/main/db/repos/duplicates'
import { PhotosRepo } from '../src/main/db/repos/photos'
import { hashPhoto, bestScore } from '../src/main/services/hash-service'
import {
  dhashFromGray,
  dhashToHex,
  hammingHex,
  dhashBuckets,
  dhash256FromGray,
  dhash256ToHex,
  hammingHex256,
  colorSigToHex,
  colorSignatureCorrelation,
  isVisuallySimilar,
  VISUAL_RULES
} from '../src/main/utils/image-hash'

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'photoorg-m3-'))
}

describe('感知哈希纯函数', () => {
  it('相同输入距离为 0，差异输入距离 > 0', () => {
    const g1 = new Uint8Array(72).map((_, i) => (i * 37) % 255)
    const g2 = new Uint8Array(72).map((_, i) => (i * 37) % 255)
    const h1 = dhashToHex(dhashFromGray(g1))
    const h2 = dhashToHex(dhashFromGray(g2))
    expect(h1).toHaveLength(16)
    expect(hammingHex(h1, h2)).toBe(0)
    const g3 = new Uint8Array(72).map((_, i) => (i % 9 < 4 ? 255 : 0))
    const h3 = dhashToHex(dhashFromGray(g3))
    expect(hammingHex(h1, h3)).toBeGreaterThan(0)
  })
  it('分桶键为 4 段 4 位十六进制', () => {
    const b = dhashBuckets('0123456789abcdef')
    expect(b).toEqual(['0123', '4567', '89ab', 'cdef'])
  })
  it('256 位 dHash：长度 64 位十六进制，相同为 0、不同 > 0', () => {
    const g = new Uint8Array(17 * 16).map((_, i) => (i * 37 + (i % 17) * 11) % 256)
    const h1 = dhash256ToHex(dhash256FromGray(g))
    const h2 = dhash256ToHex(dhash256FromGray(new Uint8Array(17 * 16).map((_, i) => (i * 37 + (i % 17) * 11) % 256)))
    expect(h1).toHaveLength(64)
    expect(hammingHex256(h1, h2)).toBe(0)
    const g3 = new Uint8Array(17 * 16).map((_, i) => (i % 17 < 8 ? 255 : 0))
    expect(hammingHex256(h1, dhash256ToHex(dhash256FromGray(g3)))).toBeGreaterThan(0)
    // 全 0/全 255 的退化输入不应抛错
    expect(dhash256ToHex(dhash256FromGray(new Uint8Array(17 * 16)))).toHaveLength(64)
  })
  it('颜色签名：纯色相关为 1，不同色块相关性更低', () => {
    const solid = (v: number) => colorSigToHex(new Uint8Array(192).fill(v))
    expect(colorSignatureCorrelation(solid(10), solid(10))).toBeCloseTo(1, 5)
    const left = new Uint8Array(192).map((_, i) => (Math.floor(i / 3) % 8 < 4 ? 200 : 20))
    const right = new Uint8Array(192).map((_, i) => (Math.floor(i / 3) % 8 < 4 ? 20 : 200))
    expect(colorSignatureCorrelation(colorSigToHex(left), colorSigToHex(right))).toBeLessThan(-0.9)
  })
  it('isVisuallySimilar：强匹配 / 颜色不符拒绝 / 无颜色签名时退化', () => {
    const col = colorSigToHex(new Uint8Array(192).map((_, i) => i % 256))
    const colInv = colorSigToHex(new Uint8Array(192).map((_, i) => 255 - (i % 256)))
    const a = '0'.repeat(64)
    const near = ((1n << 8n) - 1n).toString(16).padStart(64, '0') // 8 位差异
    const far = ((1n << 48n) - 1n).toString(16).padStart(64, '0') // 48 位差异（> MAX_DIST=40）
    expect(isVisuallySimilar(a, near, col, col)).toBe(true)
    expect(isVisuallySimilar(a, near, col, colInv)).toBe(false) // 颜色分布相反（如纯蓝 vs 纯橙）
    expect(isVisuallySimilar(a, far, col, col)).toBe(false)
    expect(isVisuallySimilar(a, near, null, null)).toBe(true) // 无颜色签名 → 仅按保守距离
    expect(isVisuallySimilar(a, far, null, null)).toBe(false)
    expect(isVisuallySimilar(a, null, col, col)).toBe(false)
    expect(VISUAL_RULES.MAX_DIST).toBeLessThan(64)
  })
})

describe('哈希计算与清晰度', () => {
  it('对真实生成的 JPEG 计算 SHA-256/dHash/清晰度；相同文件哈希一致、不同文件不同', async () => {
    const dir = tmpDir()
    const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="320" height="240"><rect width="320" height="240" fill="#3a6ea5"/><rect x="20" y="20" width="120" height="200" fill="#e0c060"/><circle cx="230" cy="120" r="60" fill="#c05030"/></svg>`)
    const a = path.join(dir, 'a.jpg')
    const b = path.join(dir, 'b.jpg')
    const c = path.join(dir, 'c.jpg')
    await sharp(svg).jpeg({ quality: 90 }).toFile(a)
    fs.copyFileSync(a, b)
    const svg2 = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="320" height="240"><rect width="320" height="240" fill="#202020"/><circle cx="60" cy="60" r="40" fill="#ffffff"/></svg>`)
    await sharp(svg2).jpeg({ quality: 90 }).toFile(c)

    const db = openDatabase(path.join(dir, 'library.db'))
    db.prepare(`INSERT INTO sources (path, created_at) VALUES (?, 1)`).run(dir)
    const ins = db.prepare(`INSERT INTO photos (source_id, rel_path, abs_path, file_name, ext, created_at, updated_at) VALUES (1, ?, ?, ?, 'jpg', 1, 1)`)
    const ids = [a, b, c].map((p) => Number(ins.run(path.basename(p), p, path.basename(p)).lastInsertRowid))
    const [ra, rb, rc] = [await hashPhoto(db, ids[0], a), await hashPhoto(db, ids[1], b), await hashPhoto(db, ids[2], c)]
    expect(ra.sha256).toBe(rb.sha256)
    expect(ra.sha256).not.toBe(rc.sha256)
    expect(ra.dhash).toBe(rb.dhash)
    expect(ra.dhash).toHaveLength(16)
    expect(hammingHex(ra.dhash, rc.dhash)).toBeGreaterThan(10)
    expect(ra.dhash256).toBe(rb.dhash256)
    expect(ra.dhash256).toHaveLength(64)
    expect(hammingHex256(ra.dhash256, rc.dhash256)).toBeGreaterThan(VISUAL_RULES.MAX_DIST)
    expect(ra.colorSig).toHaveLength(384)
    expect(ra.sharpness).toBeGreaterThan(0)
    const row = db.prepare('SELECT hash_state, dhash, dhash256, color_sig FROM photos WHERE id = ?').get(ids[0]) as {
      hash_state: number
      dhash: string
      dhash256: string
      color_sig: string
    }
    expect(row.hash_state).toBe(1)
    expect(row.dhash256).toBe(ra.dhash256)
    expect(row.color_sig).toBe(ra.colorSig)
    db.close()
  })
})

describe('重复分组', () => {
  it('精确重复 / 视觉相似 / 连拍 三类分组', async () => {
    const dir = tmpDir()
    const mk = async (name: string, svg: string, quality = 85, resize?: [number, number]) => {
      const p = path.join(dir, name)
      let img = sharp(Buffer.from(svg))
      if (resize) img = img.resize(resize[0], resize[1])
      await img.jpeg({ quality }).toFile(p)
      return p
    }
    const scene = (i: number) => `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="400"><rect width="600" height="400" fill="hsl(${200 + i * 30},60%,50%)"/><rect x="50" y="250" width="500" height="150" fill="hsl(${30 + i * 10},50%,30%)"/><circle cx="${200 + i * 40}" cy="150" r="80" fill="hsl(${i * 50},70%,65%)"/></svg>`
    const files: { name: string; path: string; taken?: number; cam?: string }[] = []
    // 精确重复
    for (const n of ['p0.jpg', 'p0_copy.jpg', 'p0_copy2.jpg']) files.push({ name: n, path: await mk(n, scene(0)) })
    // 视觉相似：原图 + 缩小重压缩
    files.push({ name: 'p1.jpg', path: await mk('p1.jpg', scene(1)) })
    files.push({ name: 'p1_small.jpg', path: await mk('p1_small.jpg', scene(1), 55, [300, 200]) })
    // 连拍：同场景 3 张，时间相邻
    const base = 1720000000
    for (let k = 0; k < 3; k++) {
      const n = `IMG_20240703_10000${k}.jpg`
      files.push({ name: n, path: await mk(n, scene(5), 85 - k * 10), taken: base + k, cam: 'TestCam' })
    }
    // 独立照片
    files.push({ name: 'p9.jpg', path: await mk('p9.jpg', scene(9)), taken: base + 10000, cam: 'TestCam' })

    const db = openDatabase(path.join(dir, 'library.db'))
    db.prepare(`INSERT INTO sources (path, created_at) VALUES (?, 1)`).run(dir)
    const ins = db.prepare(`INSERT INTO photos (source_id, rel_path, abs_path, file_name, ext, size_bytes, taken_at, taken_at_source, camera_model, width, height, created_at, updated_at) VALUES (1, ?, ?, ?, 'jpg', ?, ?, ?, ?, 600, 400, 1, 1)`)
    const idByName = new Map<string, number>()
    for (const f of files) {
      const st = fs.statSync(f.path)
      const id = Number(ins.run(f.name, f.path, f.name, st.size, f.taken ?? null, f.taken != null ? 'filename' : null, f.cam ?? null).lastInsertRowid)
      idByName.set(f.name, id)
      await hashPhoto(db, id, f.path)
    }
    const repo = new DuplicatesRepo(db)
    const n = repo.recompute()
    expect(n).toBeGreaterThanOrEqual(3)
    const exact = repo.list('exact', 0, 50)
    expect(exact.groups.length).toBe(1)
    expect(exact.groups[0].photoCount).toBe(3)
    const visual = repo.list('visual', 0, 50)
    expect(visual.groups.length).toBe(1)
    const vg = repo.getGroup(visual.groups[0].id)!
    expect(vg.photos.map((p) => p.photoId).sort()).toEqual([idByName.get('p1.jpg')!, idByName.get('p1_small.jpg')!].sort())
    // 组内照片带出标签（浏览卡片展示）；未打标签的为空数组
    expect(vg.photos.every((p) => Array.isArray(p.tags))).toBe(true)
    // 视觉相似组的展示距离现在是 256 位 dHash 的汉明距离（0..256）
    const dists = vg.photos.map((p) => p.distance)
    expect(dists.every((d) => d == null || (d >= 0 && d <= VISUAL_RULES.MAX_DIST))).toBe(true)
    const burst = repo.list('burst', 0, 50)
    expect(burst.groups.length).toBe(1)
    expect(burst.groups[0].photoCount).toBe(3)
    // 最佳推荐：p1.jpg（大图）应得分更高
    expect(bestScore({ width: 600, height: 400, sizeBytes: fs.statSync(path.join(dir, 'p1.jpg')).size, sharpness: 1, favorite: false, rating: 0 }))
      .toBeGreaterThan(bestScore({ width: 300, height: 200, sizeBytes: fs.statSync(path.join(dir, 'p1_small.jpg')).size, sharpness: 1, favorite: false, rating: 0 }))
    // 切换保留项
    const gid = exact.groups[0].id
    const g = repo.getGroup(gid)!
    const other = g.photos.find((p) => !p.keepFlag)!
    repo.setKeep(gid, other.photoId)
    expect(repo.getGroup(gid)!.photos.find((p) => p.keepFlag)!.photoId).toBe(other.photoId)
    // 给其中一张打标签后，分组详情里的照片项能看到标签
    const tagId = Number(db.prepare(`INSERT INTO tags (name, color, source, created_at) VALUES ('旅行', '#534ab7', 'manual', 1)`).run().lastInsertRowid)
    db.prepare('INSERT INTO photo_tags (photo_id, tag_id, source, created_at) VALUES (?, ?, ?, 1)').run(g.photos[0].photoId, tagId, 'manual')
    const tagged = repo.getGroup(gid)!.photos.find((p) => p.tags.length > 0)
    expect(tagged?.tags.map((t) => t.name)).toEqual(['旅行'])
    db.close()
  })
})

describe('重复清理：数据库屏蔽（不移动文件）', () => {
  it('确认保留 → 非保留项写 excluded_at → 不出现在图库查询 → 重新打开恢复', () => {
    const dir = tmpDir()
    const photosDir = path.join(dir, 'photos')
    fs.mkdirSync(photosDir)
    const f1 = path.join(photosDir, 'one.jpg')
    const f2 = path.join(photosDir, 'two.jpg')
    fs.writeFileSync(f1, 'aaa')
    fs.writeFileSync(f2, 'bbb')
    const db = openDatabase(path.join(dir, 'library.db'))
    db.prepare(`INSERT INTO sources (path, created_at) VALUES (?, 1)`).run(photosDir)
    const ins = db.prepare(`INSERT INTO photos (source_id, rel_path, abs_path, file_name, ext, size_bytes, created_at, updated_at) VALUES (1, ?, ?, ?, 'jpg', ?, 1, 1)`)
    const id1 = Number(ins.run('one.jpg', f1, 'one.jpg', 3).lastInsertRowid)
    const id2 = Number(ins.run('two.jpg', f2, 'two.jpg', 3).lastInsertRowid)
    db.prepare(`INSERT INTO dup_groups (kind, cover_photo_id, status) VALUES ('exact', ?, 'open')`).run(id1)
    const gid = (db.prepare('SELECT MAX(id) AS id FROM dup_groups').get() as { id: number }).id
    db.prepare('INSERT INTO dup_group_photos (group_id, photo_id, keep_flag) VALUES (?, ?, 1)').run(gid, id1)
    db.prepare('INSERT INTO dup_group_photos (group_id, photo_id, keep_flag) VALUES (?, ?, 0)').run(gid, id2)

    const repo = new DuplicatesRepo(db)
    const photos = new PhotosRepo(db)

    // 确认前：两张都可见、都在未确认列表里
    expect(photos.count()).toBe(2)
    expect(repo.list('all', 0, 50, 'open').groups.length).toBe(1)
    expect(repo.list('all', 0, 50, 'resolved').groups.length).toBe(0)

    // 确认保留（保留 id1）：id2 被写 excluded_at 屏蔽 —— 文件仍在原处，照片行仍在
    const excluded = repo.confirmGroup(gid, id1)
    expect(excluded).toBe(1)
    expect(fs.existsSync(f1)).toBe(true)
    expect(fs.existsSync(f2)).toBe(true)
    expect(fs.readFileSync(f2, 'utf8')).toBe('bbb')
    expect((db.prepare('SELECT COUNT(*) AS c FROM photos').get() as { c: number }).c).toBe(2)
    expect((db.prepare('SELECT excluded_at FROM photos WHERE id = ?').get(id2) as { excluded_at: number | null }).excluded_at).not.toBeNull()
    expect((db.prepare('SELECT excluded_at FROM photos WHERE id = ?').get(id1) as { excluded_at: number | null }).excluded_at).toBeNull()

    // 屏蔽后：图库查询/计数不再包含 id2；分组进入「已确认」，详情仍可看到两张（excluded 标记）
    expect(photos.count()).toBe(1)
    expect(photos.index({}, 0, 50).items.map((x) => x.id)).toEqual([id1])
    const open = repo.list('all', 0, 50, 'open')
    expect(open.groups.length).toBe(0)
    const resolved = repo.list('all', 0, 50, 'resolved')
    expect(resolved.groups.length).toBe(1)
    expect(resolved.groups[0].excludedCount).toBe(1)
    expect(resolved.summary.confirmedGroups).toBe(1)
    expect(resolved.summary.excludedPhotos).toBe(1)
    const detail = repo.getGroup(gid)!
    expect(detail.status).toBe('resolved')
    expect(detail.photos.map((p) => [p.photoId, p.excluded]).sort()).toEqual([[id1, false], [id2, true]].sort())

    // 重新选择（reopen）：解除屏蔽、分组回到未确认；文件始终没被动过
    const restored = repo.reopenGroup(gid)
    expect(restored).toBe(1)
    expect(photos.count()).toBe(2)
    expect(repo.list('all', 0, 50, 'open').groups.length).toBe(1)
    expect(repo.list('all', 0, 50, 'resolved').groups.length).toBe(0)
    expect(fs.existsSync(f1)).toBe(true)
    expect(fs.existsSync(f2)).toBe(true)

    // 单张恢复（unexcludePhoto）
    repo.confirmGroup(gid, id1)
    expect(photos.count()).toBe(1)
    expect(repo.unexcludePhoto(id2)).toBe(1)
    expect(photos.count()).toBe(2)
    expect(repo.unexcludePhoto(id2)).toBe(0)
    db.close()
  })
})

describe('重复清理：exact/visual 合并与已确认分组不被重算复活', () => {
  it('a、a_copy（精确重复）与 a2（缩放重压缩的视觉相似）归入同一组，不排斥', async () => {
    const dir = tmpDir()
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="400"><rect width="600" height="400" fill="#3a6ea5"/><rect x="50" y="250" width="500" height="150" fill="#e0c060"/><circle cx="300" cy="150" r="80" fill="#c05030"/></svg>`
    const buf = Buffer.from(svg)
    const a = path.join(dir, 'a.jpg')
    const aCopy = path.join(dir, 'a_copy.jpg')
    const a2 = path.join(dir, 'a2.jpg')
    await sharp(buf).jpeg({ quality: 90 }).toFile(a)
    fs.copyFileSync(a, aCopy)
    await sharp(buf).resize(300, 200).jpeg({ quality: 55 }).toFile(a2)
    const db = openDatabase(path.join(dir, 'library.db'))
    db.prepare(`INSERT INTO sources (path, created_at) VALUES (?, 1)`).run(dir)
    const ins = db.prepare(`INSERT INTO photos (source_id, rel_path, abs_path, file_name, ext, size_bytes, width, height, created_at, updated_at) VALUES (1, ?, ?, ?, 'jpg', ?, 600, 400, 1, 1)`)
    const idA = Number(ins.run('a.jpg', a, 'a.jpg', fs.statSync(a).size).lastInsertRowid)
    const idACopy = Number(ins.run('a_copy.jpg', aCopy, 'a_copy.jpg', fs.statSync(aCopy).size).lastInsertRowid)
    const idA2 = Number(ins.run('a2.jpg', a2, 'a2.jpg', fs.statSync(a2).size).lastInsertRowid)
    for (const [id, p] of [[idA, a], [idACopy, aCopy], [idA2, a2]] as [number, string][]) await hashPhoto(db, id, p)
    const repo = new DuplicatesRepo(db)
    repo.recompute()
    const all = repo.list('all', 0, 50, 'all')
    expect(all.groups.length).toBe(1)
    const g = repo.getGroup(all.groups[0].id)!
    // 三张同组；含不同 SHA 的成员 → 类别为 visual（不是 exact）；a2 不再被排斥
    expect(g.kind).toBe('visual')
    expect(g.photos.map((p) => p.photoId).sort((x, y) => x - y)).toEqual([idA, idACopy, idA2].sort((x, y) => x - y))
    expect(repo.list('exact', 0, 50, 'all').groups.length).toBe(0)
    expect(repo.list('visual', 0, 50, 'all').groups.length).toBe(1)

    // 确认保留 a（屏蔽 a_copy、a2）后再次重算：已确认分组保持 resolved，不会重新冒出 open 组
    repo.confirmGroup(g.id, idA)
    const n = repo.recompute()
    expect(n).toBe(0)
    expect(repo.list('all', 0, 50, 'open').groups.length).toBe(0)
    expect(repo.list('all', 0, 50, 'resolved').groups.length).toBe(1)
    expect(repo.list('all', 0, 50, 'resolved').groups[0].photoCount).toBe(3)
    // 屏蔽状态保持
    const rows = db.prepare('SELECT id, excluded_at FROM photos ORDER BY id').all() as { id: number; excluded_at: number | null }[]
    expect(rows.find((r) => r.id === idA)!.excluded_at).toBeNull()
    expect(rows.find((r) => r.id === idACopy)!.excluded_at).not.toBeNull()
    expect(rows.find((r) => r.id === idA2)!.excluded_at).not.toBeNull()
    db.close()
  })
})
