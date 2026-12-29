import type { Db } from '../database'
import { hammingHex, hammingHex256, isVisuallySimilar } from '../../utils/image-hash'
import { bestScore } from '../../services/hash-service'
import { compileRule } from '../../../shared/smart-album'
import { VISIBLE_P } from '../visibility'
import type {
  DupGroupDetail,
  DupGroupInfo,
  DupGroupPhoto,
  DupGroupStatus,
  DupKind,
  DupScanResult,
  DupScanSummary,
  DupStatusFilter
} from '../../../shared/duplicates'

interface PhotoHashRow {
  id: number
  taken_at: number | null
  width: number | null
  height: number | null
  size_bytes: number | null
  sharpness: number | null
  favorite: number
  rating: number
  hash_sha256: string | null
  dhash: string | null
  dhash256: string | null
  color_sig: string | null
  file_name: string
  rel_path: string
  abs_path: string
  ext: string | null
  thumb_state: number
  camera_model: string | null
  taken_at_source: string | null
}

const BURST_MAX_DIST = 10
const BURST_MAX_GAP = 3 // 秒

/**
 * 重复/相似分组：
 *  - exact：SHA-256 完全相同
 *  - burst：同相机 + 拍摄时间间隔 ≤ 3s（连拍），优先于 visual
 *  - visual：256 位 dHash + 颜色签名判定为近重复（见 isVisuallySimilar）
 * 分组采用「贪心锚点聚类」而非并查集传递合并：每张照片只与组内第一个成员（锚点）直接比较，
 * 避免 A~B、B~C 的链式漂移把视觉差异很大的照片串成一组。
 *
 * 状态模型（0008 起：重复清理不再移动或删除文件，只在数据库里屏蔽）：
 *  - dup_groups.status：'open' 未确认 / 'resolved' 已确认（其余成员已写 photos.excluded_at）
 *  - photos.excluded_at：被屏蔽（遗弃）的照片，不参与显示/搜索/导出/整理；文件仍在原目录
 *  - dup_group_photos.keep_flag：组内当前选中的保留照片
 * 重算（recompute）只重建 open 分组；已确认（resolved）/ 已忽略（ignored）分组的照片不参与重算，保持原状。
 */
function scoreRow(r: PhotoHashRow): number {
  return bestScore({
    width: r.width,
    height: r.height,
    sizeBytes: r.size_bytes,
    sharpness: r.sharpness,
    favorite: r.favorite === 1,
    rating: r.rating
  })
}

export class DuplicatesRepo {
  constructor(private readonly db: Db) {}

  /** 计算并写回分组；返回写入的分组数 */
  recompute(): number {
    // 已确认（resolved）/ 已忽略（ignored）分组的照片不参与重算：否则同一批照片每次重算都会重新变成
    // 一个「未确认」分组（已屏蔽照片只属于已确认分组，因此也一并排除，屏蔽状态保持不变）。
    const rows = this.db
      .prepare(
        `SELECT id, taken_at, width, height, size_bytes, sharpness, favorite, rating,
                hash_sha256, dhash, dhash256, color_sig, file_name, rel_path, abs_path, ext, thumb_state,
                camera_model, taken_at_source
         FROM photos
         WHERE missing_at IS NULL AND hash_state = 1 AND dhash256 IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM dup_group_photos gp JOIN dup_groups g ON g.id = gp.group_id
             WHERE gp.photo_id = photos.id AND g.status IN ('resolved','ignored')
           )`
      )
      .all() as PhotoHashRow[]

    const byId = new Map<number, PhotoHashRow>()
    for (const r of rows) byId.set(r.id, r)

    // ── 并查集：把 exact / burst / visual 关系合并成「重复簇」 ──
    // 同一张照片的多个版本（完全副本 a/a_copy + 缩放压缩版 a2）应落在同一个组里；
    // 以前 exact 成员被排除在 visual 聚类之外，导致 a2 找不到锚点而丢失（「排斥」）。
    const parent = new Map<number, number>()
    for (const r of rows) parent.set(r.id, r.id)
    const find = (x: number): number => {
      let root = x
      while (parent.get(root) !== root) root = parent.get(root)!
      let cur = x
      while (parent.get(cur) !== cur) {
        const next = parent.get(cur)!
        parent.set(cur, root)
        cur = next
      }
      return root
    }
    const union = (a: number, b: number): void => {
      const ra = find(a)
      const rb = find(b)
      if (ra !== rb) parent.set(rb, ra)
    }

    // ── exact：SHA-256 完全相同 ──
    const bySha = new Map<string, PhotoHashRow[]>()
    for (const r of rows) {
      if (!r.hash_sha256) continue
      const list = bySha.get(r.hash_sha256) ?? []
      list.push(r)
      bySha.set(r.hash_sha256, list)
    }
    const exactMember = new Set<number>()
    for (const list of bySha.values()) {
      if (list.length < 2) continue
      for (let i = 0; i < list.length; i++) {
        exactMember.add(list[i].id)
        union(list[0].id, list[i].id)
      }
    }

    // ── burst（优先于 visual）：按拍摄时间、同相机、间隔 ≤ 3s（exact 成员不参与连拍） ──
    const burstMember = new Set<number>()
    const burstPool = rows
      .filter(
        (r) =>
          r.taken_at != null &&
          !exactMember.has(r.id) &&
          r.camera_model != null &&
          (r.taken_at_source === 'exif' || r.taken_at_source === 'filename')
      )
      .sort((a, b) => (a.taken_at ?? 0) - (b.taken_at ?? 0))
    let run: PhotoHashRow[] = []
    const flushRun = (): void => {
      if (run.length >= 2) {
        for (const x of run) {
          burstMember.add(x.id)
          union(run[0].id, x.id)
        }
      }
      run = []
    }
    for (const r of burstPool) {
      if (burstMember.has(r.id)) continue
      if (run.length === 0) {
        run = [r]
        continue
      }
      const prev = run[run.length - 1]
      const gap = (r.taken_at ?? 0) - (prev.taken_at ?? 0)
      const first = run[0]
      const sameCam = r.camera_model === first.camera_model
      // 连拍：同相机且拍摄间隔 ≤ 3s 即视为同一批次（不再用感知距离限制；
      // 连拍里画面差异可以很大，真正的“几乎相同”由 exact/visual 类别负责，且这些照片先被 burst 吸收）
      if (gap <= BURST_MAX_GAP && sameCam) run.push(r)
      else {
        flushRun()
        run = [r]
      }
    }
    flushRun()

    // ── visual：256 位 dHash 分桶粗筛 + 颜色签名二次校验，锚点贪心聚类（防链式合并） ──
    // 注意：exact 成员也参与视觉聚类（作为锚点/成员），这样与精确副本视觉相似的照片（如 a2）
    // 能通过锚点与本簇合并；最终簇是否叫 exact 由「所有成员 SHA 是否相同」决定。
    const visualPool = rows.filter((r) => r.dhash256 && !burstMember.has(r.id))
    // 分桶索引：256 位拆成 16 段、每段 16 位（4 位十六进制）。
    // 若两张图 d256 ≤ 15，鸽巢原理保证至少一段完全相同（16 段都不同则距离 ≥ 16）；
    // 对 16~40 的近重复，按概率共享至少一段（d≤31 实测 ~98%，d=36~40 约 63~87%），候选仍需 256 位精确校验 + 颜色相关性。
    // 桶均大小：5 万张 × 16 段 / 65536 个值 ≈ 12 张/桶，候选对数量可忽略。
    const SEG_HEX = 4 // 每段 4 位十六进制 = 16 bit
    const SEG_COUNT = 64 / SEG_HEX // 16 段
    const rowById = byId
    const segBuckets = new Map<string, number[]>()
    const segsOf = (hex: string): string[] => {
      const h = hex.padStart(64, '0')
      const out: string[] = []
      for (let i = 0; i < SEG_COUNT; i++) out.push(h.slice(i * SEG_HEX, (i + 1) * SEG_HEX))
      return out
    }
    for (const r of visualPool) {
      for (const s of segsOf(r.dhash256!)) {
        const arr = segBuckets.get(s)
        if (arr) arr.push(r.id)
        else segBuckets.set(s, [r.id])
      }
    }

    // 候选邻居表：id → 与它共享至少一个分段的其它 id 集合（对称）
    const neighborMap = new Map<number, Set<number>>()
    for (const ids of segBuckets.values()) {
      if (ids.length < 2) continue
      // 超大桶（例如大量纯色/黑屏图，dHash 退化为全 0）会产生 O(n²) 候选。
      // 桶内超过 300 张时跳过（这些本来就不是可辨认的相似画面；锚点聚类还会用颜色相关性把它们分开）。
      if (ids.length > 300) continue
      for (let i = 0; i < ids.length; i++) {
        for (let j = i + 1; j < ids.length; j++) {
          const a = ids[i]
          const b = ids[j]
          let sa = neighborMap.get(a)
          if (!sa) neighborMap.set(a, (sa = new Set()))
          sa.add(b)
          let sb = neighborMap.get(b)
          if (!sb) neighborMap.set(b, (sb = new Set()))
          sb.add(a)
        }
      }
    }

    // 锚点贪心聚类：
    //  - 按 id 顺序遍历 visualPool；
    //  - 每张照片尝试加入一个已有组：只要与组锚点（第一张）直接判定为视觉相似即可加入；
    //  - 否则以自己为锚点新建组；
    // 这样组内任何成员都直接与锚点相似，杜绝“A~B、B~C ⇒ A、C 一组”的链式漂移。
    const anchorGroups: { anchorId: number; ids: number[] }[] = []
    const groupByAnchor = new Map<number, { anchorId: number; ids: number[] }>()
    const anchorOf = new Map<number, number>() // photoId → 锚点 id（仅已入组的）
    const sortedVisual = [...visualPool].sort((a, b) => a.id - b.id)
    for (const r of sortedVisual) {
      const neighbors = neighborMap.get(r.id)
      if (!neighbors || neighbors.size === 0) continue
      const rd = r.dhash256
      if (!rd) continue
      let joined = false
      for (const otherId of neighbors) {
        const anchorId = anchorOf.get(otherId)
        if (anchorId == null) continue
        const g = groupByAnchor.get(anchorId)
        if (!g) continue
        // 直接与组锚点比较（不传递），避免链式漂移
        const anchor = rowById.get(anchorId)
        if (!anchor?.dhash256) continue
        if (!isVisuallySimilar(rd, anchor.dhash256, r.color_sig, anchor.color_sig)) continue
        g.ids.push(r.id)
        anchorOf.set(r.id, anchorId)
        joined = true
        break
      }
      if (joined) continue
      // 新建锚点组
      const g = { anchorId: r.id, ids: [r.id] }
      anchorGroups.push(g)
      groupByAnchor.set(r.id, g)
      anchorOf.set(r.id, r.id)
    }

    // 视觉相似组（≥2 张）合并进并查集
    for (const g of anchorGroups) {
      if (g.ids.length < 2) continue
      for (const id of g.ids) union(g.anchorId, id)
    }

    // ── 汇总为最终分组：每个连通分量一组 ──
    // 类别判定：含连拍成员 → burst；所有成员 SHA 完全相同 → exact；否则 → visual。
    const clusterMap = new Map<number, number[]>()
    for (const r of rows) {
      const root = find(r.id)
      const arr = clusterMap.get(root)
      if (arr) arr.push(r.id)
      else clusterMap.set(root, [r.id])
    }
    const finalGroups: { kind: DupKind; ids: number[]; minDistance: number }[] = []
    for (const ids of clusterMap.values()) {
      if (ids.length < 2) continue
      const members = ids.map((id) => byId.get(id)!).filter(Boolean)
      if (members.length < 2) continue
      const hasBurst = members.some((m) => burstMember.has(m.id))
      const shaSet = new Set(members.map((m) => m.hash_sha256))
      const kind: DupKind = hasBurst ? 'burst' : shaSet.size === 1 && members[0].hash_sha256 ? 'exact' : 'visual'
      let minDistance = 0
      if (kind === 'burst') minDistance = BURST_MAX_DIST
      else if (kind === 'visual') {
        let min = 256
        for (let i = 0; i < members.length; i++) {
          for (let j = i + 1; j < members.length; j++) {
            const da = members[i].dhash256
            const db2 = members[j].dhash256
            if (da && db2) min = Math.min(min, hammingHex256(da, db2))
          }
        }
        minDistance = Number.isFinite(min) && min < 256 ? min : 0
      }
      finalGroups.push({ kind, ids: members.map((m) => m.id), minDistance })
    }

    // ── 写库 ──
    return this.db.transaction(() => {
      this.db.prepare(`DELETE FROM dup_groups WHERE status = 'open'`).run()
      const insGroup = this.db.prepare(
        `INSERT INTO dup_groups (kind, cover_photo_id, status) VALUES (?, ?, 'open')`
      )
      const insMember = this.db.prepare(
        `INSERT OR IGNORE INTO dup_group_photos (group_id, photo_id, keep_flag) VALUES (?, ?, ?)`
      )
      for (const g of finalGroups) {
        const members = g.ids.map((id) => byId.get(id)!).filter(Boolean)
        const best = [...members].sort((a, b) => scoreRow(b) - scoreRow(a))[0]
        if (!best) continue
        const info = insGroup.run(g.kind, best.id)
        const gid = Number(info.lastInsertRowid)
        for (const m of members) insMember.run(gid, m.id, m.id === best.id ? 1 : 0)
      }
      const n = finalGroups.length
      this.refreshSmartAlbumCovers()
      return n
    })()
  }

  /** 重算分组后顺便刷新智能相册的封面照片（有作品时取第一张） */
  private refreshSmartAlbumCovers(): void {
    const albums = this.db.prepare("SELECT id, rule_json FROM albums WHERE kind = 'smart'").all() as { id: number; rule_json: string | null }[]
    for (const a of albums) {
      let rule: unknown = null
      try {
        rule = a.rule_json ? JSON.parse(a.rule_json) : null
      } catch {
        rule = null
      }
      const compiled = compileRule(rule as never)
      const where = compiled.where ? `AND ${compiled.where}` : ''
      const row = this.db
        .prepare(
          `SELECT p.id FROM photos p WHERE ${VISIBLE_P} AND p.thumb_state = 1 ${where}
           ORDER BY p.taken_at IS NULL, p.taken_at DESC, p.id DESC LIMIT 1`
        )
        .get(...compiled.params) as { id: number } | undefined
      this.db.prepare('UPDATE albums SET cover_photo_id = ? WHERE id = ?').run(row?.id ?? null, a.id)
    }
  }

  /**
   * 分组列表（分页）+ 汇总。
   * kind：'exact' | 'visual' | 'burst' | 'all'
   * status：'all' 全部（已确认灰色置后？不——按 id 顺序） / 'resolved' 已确认 / 'open' 未确认
   */
  list(kind: DupKind | 'all', offset: number, limit: number, status: DupStatusFilter = 'all'): DupScanResult {
    const cond: string[] = []
    const params: unknown[] = []
    if (kind !== 'all') {
      cond.push('g.kind = ?')
      params.push(kind)
    }
    if (status === 'resolved') cond.push("g.status = 'resolved'")
    else if (status === 'open') cond.push("g.status = 'open'")
    else cond.push("g.status != 'ignored'")
    const where = `WHERE ${cond.join(' AND ')}`

    const rows = this.db
      .prepare(
        `SELECT g.id, g.kind, g.status, g.cover_photo_id, g.confirmed_at,
                (SELECT COUNT(*) FROM dup_group_photos gp JOIN photos p ON p.id = gp.photo_id
                  WHERE gp.group_id = g.id AND p.missing_at IS NULL) AS photo_count,
                (SELECT COUNT(*) FROM dup_group_photos gp JOIN photos p ON p.id = gp.photo_id
                  WHERE gp.group_id = g.id AND p.missing_at IS NULL AND p.excluded_at IS NOT NULL) AS excluded_count,
                (SELECT COALESCE(SUM(p.size_bytes), 0) FROM dup_group_photos gp JOIN photos p ON p.id = gp.photo_id
                  WHERE gp.group_id = g.id AND p.missing_at IS NULL AND p.excluded_at IS NOT NULL) AS excluded_bytes,
                (SELECT p.id FROM dup_group_photos gp JOIN photos p ON p.id = gp.photo_id
                  WHERE gp.group_id = g.id AND gp.keep_flag = 1 AND p.missing_at IS NULL LIMIT 1) AS keep_photo_id
         FROM dup_groups g ${where} ORDER BY g.id ASC LIMIT ? OFFSET ?`
      )
      .all(...params, limit, offset) as {
      id: number
      kind: DupKind
      status: DupGroupStatus
      cover_photo_id: number | null
      confirmed_at: number | null
      photo_count: number
      excluded_count: number
      excluded_bytes: number
      keep_photo_id: number | null
    }[]

    const groups: DupGroupInfo[] = rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      status: r.status,
      coverPhotoId: r.cover_photo_id,
      photoCount: r.photo_count,
      recommendedKeepId: r.cover_photo_id,
      minDistance: 0,
      keepPhotoId: r.keep_photo_id ?? r.cover_photo_id,
      confirmedAt: r.confirmed_at,
      excludedCount: r.excluded_count,
      excludedBytes: r.excluded_bytes
    }))

    const summary = this.summary()
    return { groups, summary }
  }

  summary(): DupScanSummary {
    const counts = this.db
      .prepare(`SELECT kind, status, COUNT(*) AS c FROM dup_groups WHERE status != 'ignored' GROUP BY kind, status`)
      .all() as { kind: DupKind; status: DupGroupStatus; c: number }[]
    const kindMap = new Map<DupKind, number>()
    let totalGroups = 0
    let confirmedGroups = 0
    let pendingGroups = 0
    for (const c of counts) {
      kindMap.set(c.kind, (kindMap.get(c.kind) ?? 0) + c.c)
      totalGroups += c.c
      if (c.status === 'resolved') confirmedGroups += c.c
      else pendingGroups += c.c
    }
    const duplicatePhotos = (
      this.db
        .prepare(
          `SELECT COUNT(DISTINCT gp.photo_id) AS c FROM dup_group_photos gp
           JOIN dup_groups g ON g.id = gp.group_id JOIN photos p ON p.id = gp.photo_id
           WHERE g.status != 'ignored' AND p.missing_at IS NULL`
        )
        .get() as { c: number }
    ).c
    // 可屏蔽空间估算：未确认分组中，非保留且尚未屏蔽的照片大小（不含已屏蔽的）
    const reclaimableBytes = (
      this.db
        .prepare(
          `SELECT COALESCE(SUM(p.size_bytes), 0) AS b FROM dup_group_photos gp
           JOIN dup_groups g ON g.id = gp.group_id JOIN photos p ON p.id = gp.photo_id
           WHERE g.status = 'open' AND gp.keep_flag = 0 AND p.missing_at IS NULL AND p.excluded_at IS NULL`
        )
        .get() as { b: number }
    ).b
    const excluded = this.db
      .prepare(
        `SELECT COUNT(*) AS c, COALESCE(SUM(size_bytes), 0) AS b FROM photos
         WHERE excluded_at IS NOT NULL AND missing_at IS NULL`
      )
      .get() as { c: number; b: number }
    return {
      totalGroups,
      confirmedGroups,
      pendingGroups,
      exact: kindMap.get('exact') ?? 0,
      visual: kindMap.get('visual') ?? 0,
      burst: kindMap.get('burst') ?? 0,
      duplicatePhotos,
      excludedPhotos: excluded.c,
      excludedBytes: excluded.b,
      reclaimableBytes
    }
  }

  getGroup(groupId: number): DupGroupDetail | null {
    const g = this.db
      .prepare(`SELECT id, kind, status, cover_photo_id, confirmed_at FROM dup_groups WHERE id = ?`)
      .get(groupId) as
      | { id: number; kind: DupKind; status: DupGroupStatus; cover_photo_id: number | null; confirmed_at: number | null }
      | undefined
    if (!g) return null
    // 注意：这里不过滤 excluded_at —— 已确认分组需要把「保留」与「已屏蔽」都列出来供回看与重新选择
    const rows = this.db
      .prepare(
        `SELECT p.id, p.file_name, p.rel_path, p.abs_path, p.ext, p.size_bytes, p.width, p.height,
                p.taken_at, p.rating, p.favorite, p.sharpness, p.thumb_state, p.dhash, p.dhash256, p.color_sig,
                p.excluded_at, gp.keep_flag
         FROM dup_group_photos gp JOIN photos p ON p.id = gp.photo_id
         WHERE gp.group_id = ? AND p.missing_at IS NULL ORDER BY gp.keep_flag DESC, p.id ASC`
      )
      .all(groupId) as {
      id: number
      file_name: string
      rel_path: string
      abs_path: string
      ext: string | null
      size_bytes: number | null
      width: number | null
      height: number | null
      taken_at: number | null
      rating: number
      favorite: number
      sharpness: number | null
      thumb_state: number
      dhash: string | null
      dhash256: string | null
      color_sig: string | null
      excluded_at: number | null
      keep_flag: number
    }[]
    const cover = rows.find((r) => r.id === g.cover_photo_id)
    const coverD256 = cover?.dhash256 ?? null
    const coverDhash = cover?.dhash ?? null
    // 一次查出组内所有照片的标签（供浏览卡片展示）
    const tagsByPhoto = new Map<number, { id: number; name: string; color: string | null; source: string }[]>()
    if (rows.length > 0) {
      const tagRows = this.db
        .prepare(
          `SELECT pt.photo_id AS photoId, t.id, t.name, t.color, pt.source
           FROM photo_tags pt JOIN tags t ON t.id = pt.tag_id
           WHERE pt.photo_id IN (SELECT value FROM json_each(?))
           ORDER BY t.name COLLATE NOCASE`
        )
        .all(JSON.stringify(rows.map((r) => r.id))) as {
        photoId: number
        id: number
        name: string
        color: string | null
        source: string
      }[]
      for (const tr of tagRows) {
        const brief = { id: tr.id, name: tr.name, color: tr.color, source: tr.source }
        const list = tagsByPhoto.get(tr.photoId)
        if (list) list.push(brief)
        else tagsByPhoto.set(tr.photoId, [brief])
      }
    }
    const photos: DupGroupPhoto[] = rows.map((r) => ({
      photoId: r.id,
      keepFlag: r.keep_flag === 1,
      excluded: r.excluded_at != null,
      excludedAt: r.excluded_at,
      fileName: r.file_name,
      relPath: r.rel_path,
      absPath: r.abs_path,
      ext: r.ext ?? '',
      sizeBytes: r.size_bytes,
      width: r.width,
      height: r.height,
      takenAt: r.taken_at,
      rating: r.rating,
      favorite: r.favorite === 1,
      sharpness: r.sharpness,
      score:
        Math.round(
          bestScore({ width: r.width, height: r.height, sizeBytes: r.size_bytes, sharpness: r.sharpness, favorite: r.favorite === 1, rating: r.rating }) * 100
        ) / 100,
      thumbState: r.thumb_state,
      distance:
        g.kind === 'exact'
          ? null
          : coverD256 && r.dhash256
            ? hammingHex256(r.dhash256, coverD256)
            : r.dhash && coverDhash
              ? hammingHex(r.dhash, coverDhash)
              : null,
      tags: tagsByPhoto.get(r.id) ?? []
    }))
    const keep = photos.find((p) => p.keepFlag)?.photoId ?? g.cover_photo_id
    return {
      id: g.id,
      kind: g.kind,
      status: g.status,
      coverPhotoId: g.cover_photo_id,
      photoCount: photos.length,
      recommendedKeepId: g.cover_photo_id,
      minDistance: 0,
      keepPhotoId: keep,
      confirmedAt: g.confirmed_at,
      excludedCount: photos.filter((p) => p.excluded).length,
      excludedBytes: photos.filter((p) => p.excluded).reduce((s, p) => s + (p.sizeBytes ?? 0), 0),
      photos
    }
  }

  /** 切换组内保留项（只改 keep_flag/cover，不动屏蔽状态；确认前不会屏蔽任何照片） */
  setKeep(groupId: number, photoId: number): void {
    const tx = this.db.transaction(() => {
      this.db.prepare('UPDATE dup_group_photos SET keep_flag = 0 WHERE group_id = ?').run(groupId)
      this.db.prepare('UPDATE dup_group_photos SET keep_flag = 1 WHERE group_id = ? AND photo_id = ?').run(groupId, photoId)
      this.db.prepare('UPDATE dup_groups SET cover_photo_id = ? WHERE id = ?').run(photoId, groupId)
    })
    tx()
  }

  /**
   * 确认保留（旧 IPC DUP_SET_STATUS 仍保留兼容：只改状态，不屏蔽）——界面主要用 confirmGroup / reopenGroup。
   */
  setGroupStatus(groupId: number, status: DupGroupStatus): void {
    this.db.prepare('UPDATE dup_groups SET status = ? WHERE id = ?').run(status, groupId)
  }

  /**
   * 确认保留：把组内「非保留」的照片写入 excluded_at（数据库屏蔽，不移动/删除文件），
   * 分组标记为 resolved（已确认），并把保留照片的 excluded_at 清空。
   * 返回被屏蔽的照片数。
   */
  confirmGroup(groupId: number, keepPhotoId?: number | null): number {
    const tx = this.db.transaction(() => {
      const members = this.db
        .prepare(`SELECT photo_id AS id, keep_flag FROM dup_group_photos WHERE group_id = ?`)
        .all(groupId) as { id: number; keep_flag: number }[]
      if (members.length === 0) return 0
      let keepId = keepPhotoId != null ? Number(keepPhotoId) : null
      if (keepId == null || !members.some((m) => m.id === keepId)) {
        keepId = members.find((m) => m.keep_flag === 1)?.id ?? members[0].id
      }
      const now = Date.now()
      const updKeep = this.db.prepare('UPDATE dup_group_photos SET keep_flag = CASE WHEN photo_id = ? THEN 1 ELSE 0 END WHERE group_id = ?')
      updKeep.run(keepId, groupId)
      const exclude = this.db.prepare('UPDATE photos SET excluded_at = ?, updated_at = ? WHERE id = ?')
      const unexclude = this.db.prepare('UPDATE photos SET excluded_at = NULL, updated_at = ? WHERE id = ?')
      let n = 0
      for (const m of members) {
        if (m.id === keepId) {
          unexclude.run(now, m.id)
        } else {
          n += exclude.run(now, now, m.id).changes
        }
      }
      this.db
        .prepare(`UPDATE dup_groups SET status = 'resolved', confirmed_at = ?, cover_photo_id = ? WHERE id = ?`)
        .run(now, keepId, groupId)
      return n
    })
    return tx()
  }

  /**
   * 已确认分组 → 重新选择（回到未确认）：解除该组所有照片的 excluded_at 屏蔽，
   * 分组恢复 open，保留项仍保持当前的 keep_flag/cover。
   */
  reopenGroup(groupId: number): number {
    const tx = this.db.transaction(() => {
      const members = this.db
        .prepare(`SELECT photo_id AS id FROM dup_group_photos WHERE group_id = ?`)
        .all(groupId) as { id: number }[]
      const now = Date.now()
      const unexclude = this.db.prepare('UPDATE photos SET excluded_at = NULL, updated_at = ? WHERE id = ? AND excluded_at IS NOT NULL')
      let n = 0
      for (const m of members) n += unexclude.run(now, m.id).changes
      this.db.prepare(`UPDATE dup_groups SET status = 'open', confirmed_at = NULL WHERE id = ?`).run(groupId)
      return n
    })
    return tx()
  }

  /** 单张解除屏蔽（「已确认」详情里恢复某张被屏蔽的照片；不改分组状态） */
  unexcludePhoto(photoId: number): number {
    const now = Date.now()
    return this.db.prepare('UPDATE photos SET excluded_at = NULL, updated_at = ? WHERE id = ? AND excluded_at IS NOT NULL').run(now, photoId).changes
  }

  /**
   * 旧接口保留（其他调用方）：把照片从重复分组关联中移除；deletePhoto=true 时同时删除 photos 行。
   */
  removePhotoFromGroups(photoId: number, deletePhoto = false): void {
    this.db.prepare('DELETE FROM dup_group_photos WHERE photo_id = ?').run(photoId)
    if (deletePhoto) this.db.prepare('DELETE FROM photos WHERE id = ?').run(photoId)
  }
}
