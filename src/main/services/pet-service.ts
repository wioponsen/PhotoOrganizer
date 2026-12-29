import type { Db } from '../db/database'
import type { TasksRepo } from '../db/repos/tasks'
import { PetPipeline, PET_DETECT_VERSION } from './pet-pipeline'
import type { SettingsRepo } from '../db/repos/settings'
import {
  deleteFollowTemplate,
  loadFollowTemplates,
  matchFollowTemplate,
  refreshAllFollowTemplates,
  refreshFollowTemplate,
  type FollowTemplate
} from './follow-templates'
import { RecognizeService } from './recognize-service'

const SETTING_PET_VERSION = 'pet.detectVersion'
import { bufferToFloat32, cosine, float32ToBuffer } from './clip-model'
import { l2normalize } from './face-pipeline'
import type { TaskEmitter } from './task-manager'

/**
 * 宠物检测与个体分组（M8）：
 * - PET 任务：对 pet_state=0 的照片做 RF-DETR Nano 动物检测（猫/狗/鸟/马/羊/牛/象/熊/斑马/长颈鹿），
 *   裁切后 DINOv2-small 宠物个体特征（384 维），写入 pets 表
 * - 聚类：按物种分组后 DBSCAN（余弦 ≥ 0.5，minPts=2）建 groups(kind='pet')；已有组按质心增量匹配
 */
const PET_EPS = 0.5
const PET_MIN_PTS = 2

export class PetService extends RecognizeService {
  readonly pipeline: PetPipeline
  /** 识别开始时加载的关注模板（门禁式匹配用）；任务结束清空 */
  private followTemplatesCache: FollowTemplate[] | null = null

  constructor(
    db: Db,
    modelsRoot: string,
    tasksRepo: TasksRepo,
    emit: TaskEmitter,
    private readonly settings?: SettingsRepo,
    previewsDir?: string
  ) {
    super({
      db,
      tasksRepo,
      emit,
      previewsDir,
      taskType: 'PET',
      previewSubdir: 'pets',
      stateColumn: 'pet_state',
      itemsTable: 'pets'
    })
    this.pipeline = new PetPipeline(modelsRoot)
  }

  /**
   * 宠物检测模型版本同步：换到 RF-DETR Nano 后旧结果（YOLOS-tiny / YOLO11m 的框/物种）需重新检测。
   * 启动时发现版本不一致 → 清空 pets 与 groups(kind='pet') 并复位 pet_state=0，由界面自动重新识别。
   */
  syncDetectVersion(): boolean {
    if (!this.settings) return false
    const stored = this.settings.get<string>(SETTING_PET_VERSION, '') ?? ''
    if (stored === PET_DETECT_VERSION) return false
    const had = (this.db.prepare('SELECT COUNT(*) AS c FROM pets').get() as { c: number }).c > 0
    if (had) {
      this.db.transaction(() => {
        this.db.prepare('DELETE FROM pets').run()
        this.db.prepare(`DELETE FROM group_templates WHERE kind = 'pet'`).run()
        this.db.prepare(`DELETE FROM groups WHERE kind = 'pet'`).run()
        this.db.prepare('UPDATE photos SET pet_state = 0 WHERE pet_state != 0').run()
      })()
      this.clearPreviewCache()
      this.emit('libraryChanged', { reason: 'pets' })
    }
    this.settings.set(SETTING_PET_VERSION, PET_DETECT_VERSION)
    return had
  }

  status(): { ready: boolean; reason?: string; totalPets: number; groupCount: number; pendingPhotos: number; running: boolean } {
    const st = this.pipeline.state()
    if (!st.ready) void this.pipeline.release().catch(() => {})
    const totalPets = (this.db.prepare('SELECT COUNT(*) AS c FROM pets').get() as { c: number }).c
    const groupCount = (
      this.db
        .prepare(
          `SELECT COUNT(*) AS c FROM groups g WHERE g.kind = 'pet' AND g.hidden = 0
           AND EXISTS (SELECT 1 FROM pets p JOIN photos ph ON ph.id = p.photo_id
                       WHERE p.group_id = g.id AND ph.missing_at IS NULL AND ph.excluded_at IS NULL)`
        )
        .get() as { c: number }
    ).c
    return { ready: st.ready, reason: st.reason, totalPets, groupCount, pendingPhotos: this.pendingCount(), running: this.running }
  }

  /**
   * 启动宠物识别与个体分组。
   * @param photoIds 可选：仅识别这些照片（例如语义搜索结果/当前筛选结果）；不传则增量识别所有 pet_state=0 的照片
   */
  start(photoIds?: number[] | null): number {
    if (this.running && this.taskId != null) return this.taskId
    if (!this.pipeline.state().ready) throw new Error('宠物模型未下载')
    this.followTemplatesCache = loadFollowTemplates(this.db, 'pet')
    return this.startTask(photoIds, '宠物识别与个体分组', '没有可识别的照片')
  }

  /** 取下一批待处理照片：限定范围时按队列取（用户显式指定的照片，无论是否识别过都会重新处理），否则按 pet_state=0 增量取 */
  protected nextBatch(): { id: number; absPath: string }[] {
    if (this.scopeQueue) {
      const ids = this.scopeQueue.splice(0, 4)
      if (ids.length === 0) return []
      const q = ids.map(() => '?').join(',')
      return this.db
        .prepare(
          `SELECT id, abs_path AS absPath FROM photos
           WHERE id IN (${q}) AND missing_at IS NULL AND excluded_at IS NULL AND media_type = 'photo' ORDER BY id ASC`
        )
        .all(...ids) as { id: number; absPath: string }[]
    }
    return this.db
      .prepare(
        `SELECT id, abs_path AS absPath FROM photos
         WHERE pet_state = 0 AND missing_at IS NULL AND excluded_at IS NULL AND media_type = 'photo' ORDER BY id ASC LIMIT 4`
      )
      .all() as { id: number; absPath: string }[]
  }

  protected async processPhoto(item: { id: number; absPath: string }): Promise<void> {
    const pets = await this.pipeline.extract(item.absPath)
    // 同照片内按 IoU 匹配旧宠物框，沿用旧 group_id（避免重新识别后已命名的宠物分组被打散）。
    // 旧框要带物种：只有同物种的旧框才允许沿用分组，否则一只猫的新框可能被归到旁边那只狗的组里。
    const oldPets = this.db
      .prepare(
        `SELECT p.id, p.bbox, p.group_id, p.species FROM pets p JOIN groups g ON g.id = p.group_id
         WHERE p.photo_id = ? AND p.group_id IS NOT NULL AND g.kind = 'pet'`
      )
      .all(item.id) as { id: number; bbox: string; group_id: number; species: string | null }[]
    const prevGroups: { x: number; y: number; w: number; h: number; groupId: number; species: string | null; used: boolean }[] = []
    for (const op of oldPets) {
      try {
        const b = JSON.parse(op.bbox) as { x: number; y: number; w: number; h: number }
        prevGroups.push({ x: b.x, y: b.y, w: b.w, h: b.h, groupId: op.group_id, species: op.species, used: false })
      } catch {
        /* ignore */
      }
    }
    const oldPetIds = (this.db.prepare('SELECT id FROM pets WHERE photo_id = ?').all(item.id) as { id: number }[]).map((r) => r.id)
    this.db.prepare('DELETE FROM pets WHERE photo_id = ?').run(item.id)
    this.clearPreviewCache(oldPetIds)
    const ins = this.db.prepare(
      `INSERT INTO pets (photo_id, bbox, species, confidence, embedding, quality, group_id) VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    for (const p of pets) {
      let best = -1
      let bestScore = 0
      for (const pg of prevGroups) {
        if (pg.used) continue
        if (pg.species && p.species && pg.species !== p.species) continue
        const ix1 = Math.max(pg.x, p.x)
        const iy1 = Math.max(pg.y, p.y)
        const ix2 = Math.min(pg.x + pg.w, p.x + p.w)
        const iy2 = Math.min(pg.y + pg.h, p.y + p.h)
        const inter = Math.max(0, ix2 - ix1) * Math.max(0, iy2 - iy1)
        const iou = inter > 0 ? inter / (pg.w * pg.h + p.w * p.h - inter) : 0
        if (iou > bestScore) {
          bestScore = iou
          best = prevGroups.indexOf(pg)
        }
      }
      let keepGid: number | null = null
      if (best >= 0 && bestScore > 0.2) {
        prevGroups[best].used = true
        keepGid = prevGroups[best].groupId
      }
      // 新检测到的宠物：先与关注模板比对，命中就直接归入关注分组
      const ft = this.followTemplatesCache
      if (ft && ft.length > 0) {
        const hit = matchFollowTemplate(ft, l2normalize(p.embedding), 'pet')
        if (hit) keepGid = hit.groupId
      }
      ins.run(
        item.id,
        JSON.stringify({ x: r4(p.x), y: r4(p.y), w: r4(p.w), h: r4(p.h) }),
        p.species,
        p.score,
        float32ToBuffer(l2normalize(p.embedding)),
        r4(p.area),
        keepGid
      )
    }
    this.db.prepare('UPDATE photos SET pet_state = 1, updated_at = ? WHERE id = ?').run(Date.now(), item.id)
  }

  protected afterLoop(): void {
    this.recluster()
  }

  protected finish(status: 'done' | 'paused' | 'canceled' | 'failed', error?: string): void {
    const wasDone = status === 'done'
    super.finish(status, error)
    if (wasDone) {
      this.followTemplatesCache = null
      void this.pipeline.release().catch(() => {})
    } else if (status !== 'paused') {
      this.followTemplatesCache = null
    }
  }

  resetAll(): void {
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM pets').run()
      this.clearPreviewCache()
      // 关注分组（已命名）与 group_templates 保留：重新识别后新特征仍按模板认回；只删未命名分组
      this.db.prepare(`DELETE FROM groups WHERE kind = 'pet' AND (name IS NULL OR TRIM(name) = '')`).run()
      this.db.prepare('UPDATE photos SET pet_state = 0 WHERE pet_state != 0').run()
    })()
    // 关注分组清空成员后不再有封面，避免封面 id 悬空
    this.refreshCovers()
    this.emit('libraryChanged', { reason: 'pets' })
  }

  /** 全量重新聚类（保留已有组名）：已有组按质心增量匹配，剩余按物种 DBSCAN */
  recluster(): { groups: number; pets: number; unassigned: number } {
    return this.db.transaction(() => this.reclusterInner())()
  }

  /** 启动时补聚类：旧版本里未成组的孤立宠物（group_id IS NULL）按新规则各自成组 */
  reclusterIfUnassigned(): { groups: number; pets: number; unassigned: number } | null {
    try {
      const hasUnassigned = (this.db.prepare('SELECT COUNT(*) AS c FROM pets WHERE group_id IS NULL').get() as { c: number }).c > 0
      if (!hasUnassigned) return null
      const res = this.recluster()
      this.emit('libraryChanged', { reason: 'pets' })
      return res
    } catch (e) {
      console.warn('[pet] reclusterIfUnassigned failed', e)
      return null
    }
  }

  private reclusterInner(): { groups: number; pets: number; unassigned: number } {
    const rows = this.db.prepare('SELECT id, species, embedding, group_id FROM pets ORDER BY id ASC').all() as {
      id: number
      species: string | null
      embedding: Buffer
      group_id: number | null
    }[]
    const followedRows = this.db
      .prepare(`SELECT id, species FROM groups WHERE kind = 'pet' AND name IS NOT NULL AND TRIM(name) != ''`)
      .all() as { id: number; species: string | null }[]
    if (rows.length === 0) return this.finishRecluster(0, 0)
    const valid = new Set((this.db.prepare(`SELECT id FROM groups WHERE kind = 'pet'`).all() as { id: number }[]).map((r) => r.id))
    const followedIds = new Set(followedRows.map((g) => g.id))
    const followedSpecies = new Map(followedRows.map((g) => [g.id, g.species]))
    const templates = loadFollowTemplates(this.db, 'pet')
    const embs = rows.map((r) => bufferToFloat32(r.embedding))
    // 关注（门禁式）优先：已属于关注分组的宠物保持归属；其余先与关注模板比对（同物种才允许），命中即归入关注分组
    const followAssign = new Map<number, number>()
    const existing = new Map<number, number[]>()
    const leftovers: number[] = []
    rows.forEach((r, i) => {
      if (r.group_id != null && followedIds.has(r.group_id) && valid.has(r.group_id)) {
        followAssign.set(r.id, r.group_id)
        return
      }
      const hit = matchFollowTemplate(
        templates.filter((t) => {
          const gsp = followedSpecies.get(t.groupId)
          return !gsp || !r.species || gsp === r.species
        }),
        embs[i],
        'pet'
      )
      if (hit) {
        followAssign.set(r.id, hit.groupId)
        return
      }
      if (r.group_id != null && !followedIds.has(r.group_id) && valid.has(r.group_id)) {
        if (!existing.has(r.group_id)) existing.set(r.group_id, [])
        existing.get(r.group_id)!.push(i)
      } else leftovers.push(i)
    })
    const centroids = new Map<number, Float32Array>()
    const centroidOf = (idxs: number[]): Float32Array => {
      const dim = embs[idxs[0]].length
      const c = new Float32Array(dim)
      for (const i of idxs) for (let d = 0; d < dim; d++) c[d] += embs[i][d]
      return l2normalize(c)
    }
    for (const [gid, idxs] of existing) centroids.set(gid, centroidOf(idxs))
    const assign = new Map<number, number | null>() // row id → group id
    for (const [gid, idxs] of existing) for (const i of idxs) assign.set(rows[i].id, gid)
    // 未分组：先匹配已有组（同物种）
    const rest: number[] = []
    for (const i of leftovers) {
      const sp = rows[i].species
      let bestGid: number | null = null
      let bestSim = -1
      for (const [gid, c] of centroids) {
        const gsp = rows[existing.get(gid)![0]].species
        if (gsp && sp && gsp !== sp) continue
        const s = cosine(embs[i], c)
        if (s > bestSim) {
          bestSim = s
          bestGid = gid
        }
      }
      if (bestGid != null && bestSim >= PET_EPS) {
        assign.set(rows[i].id, bestGid)
        const members = existing.get(bestGid)!
        members.push(i)
        centroids.set(bestGid, centroidOf(members))
      } else rest.push(i)
    }
    // 剩余按物种分别 DBSCAN
    const bySpecies = new Map<string, number[]>()
    for (const i of rest) {
      const sp = rows[i].species ?? 'pet'
      if (!bySpecies.has(sp)) bySpecies.set(sp, [])
      bySpecies.get(sp)!.push(i)
    }
    const insGroup = this.db.prepare(`INSERT INTO groups (kind, name, hidden, species, created_at) VALUES ('pet', NULL, 0, ?, ?)`)
    for (const [sp, idxs] of bySpecies) {
      const sub = idxs.map((i) => embs[i])
      const labels = dbscanCosineLocal(sub, PET_EPS, PET_MIN_PTS)
      const clusters = new Map<number, number[]>()
      labels.forEach((l, k) => {
        // 噪声点也各自成组（只出现一次的宠物同样建分组，与人物一致）
        const key = l < 0 ? -(k + 2) : l
        if (!clusters.has(key)) clusters.set(key, [])
        clusters.get(key)!.push(idxs[k])
      })
      for (const members of clusters.values()) {
        const gid = Number(insGroup.run(sp, Date.now()).lastInsertRowid)
        for (const i of members) assign.set(rows[i].id, gid)
      }
    }
    const upd = this.db.prepare('UPDATE pets SET group_id = ? WHERE id = ?')
    let unassigned = 0
    for (const r of rows) {
      // 关注模板命中的宠物直接写回关注分组，其余按普通聚类结果写回
      const gid = followAssign.get(r.id) ?? assign.get(r.id) ?? null
      upd.run(gid, r.id)
      if (gid == null) unassigned++
    }
    // 清掉空组：关注分组（已命名）即使暂时没有成员也保留（模板在，等待新照片认回）
    this.db
      .prepare(
        `DELETE FROM groups WHERE kind = 'pet' AND (name IS NULL OR TRIM(name) = '')
         AND NOT EXISTS (SELECT 1 FROM pets p WHERE p.group_id = groups.id)`
      )
      .run()
    refreshAllFollowTemplates(this.db, 'pet')
    this.refreshCovers()
    const groups = (this.db.prepare(`SELECT COUNT(*) AS c FROM groups WHERE kind = 'pet'`).get() as { c: number }).c
    return { groups, pets: rows.length, unassigned }
  }

  /** recluster 收尾（无宠物时）：保留关注分组、清理未命名的空组、刷新模板 */
  private finishRecluster(kept: number, unassigned: number): { groups: number; pets: number; unassigned: number } {
    this.db
      .prepare(
        `DELETE FROM groups WHERE kind = 'pet' AND (name IS NULL OR TRIM(name) = '')
         AND NOT EXISTS (SELECT 1 FROM pets p WHERE p.group_id = groups.id)`
      )
      .run()
    refreshAllFollowTemplates(this.db, 'pet')
    const groups = (this.db.prepare(`SELECT COUNT(*) AS c FROM groups WHERE kind = 'pet'`).get() as { c: number }).c
    return { groups, pets: kept, unassigned }
  }

  /** 每个宠物组取封面：组内 quality 最高且清晰（与质心最接近）的条目 */
  refreshCovers(): void {
    const groups = this.db.prepare(`SELECT id FROM groups WHERE kind = 'pet'`).all() as { id: number }[]
    const pick = this.db.prepare('SELECT id, embedding FROM pets WHERE group_id = ?')
    const upd = this.db.prepare('UPDATE groups SET cover_pet_id = ? WHERE id = ?')
    for (const g of groups) {
      const rows = pick.all(g.id) as { id: number; embedding: Buffer }[]
      if (rows.length === 0) {
        upd.run(null, g.id)
        continue
      }
      let bestId = rows[0].id
      // 全量成员算中心度；组很大时用质心近似（O(n)）代替两两比较（O(n²)）
      const vecs = rows.map((r) => bufferToFloat32(r.embedding))
      if (rows.length > 1 && rows.length <= 400) {
        let best = -Infinity
        for (let i = 0; i < rows.length; i++) {
          let sum = 0
          for (let j = 0; j < rows.length; j++) if (i !== j) sum += cosine(vecs[i], vecs[j])
          if (sum > best) {
            best = sum
            bestId = rows[i].id
          }
        }
      } else if (rows.length > 400) {
        const dim = vecs[0].length
        const centroid = new Float32Array(dim)
        for (const v of vecs) for (let d = 0; d < dim; d++) centroid[d] += v[d]
        const c = l2normalize(centroid)
        let best = -Infinity
        for (let i = 0; i < rows.length; i++) {
          const sc = cosine(c, vecs[i])
          if (sc > best) {
            best = sc
            bestId = rows[i].id
          }
        }
      }
      upd.run(bestId, g.id)
    }
  }

  groupPhotos(groupId: number): { photoId: number; itemId: number; score: number }[] {
    return this.db
      .prepare(
        `SELECT p.photo_id AS photoId, MIN(p.id) AS itemId, MAX(COALESCE(p.quality, 0)) AS score
         FROM pets p JOIN photos ph ON ph.id = p.photo_id
         WHERE p.group_id = ? AND ph.missing_at IS NULL AND ph.excluded_at IS NULL
         GROUP BY p.photo_id ORDER BY ph.taken_at DESC, p.photo_id DESC`
      )
      .all(groupId) as { photoId: number; itemId: number; score: number }[]
  }

  renameGroup(groupId: number, name: string | null): boolean {
    const v = name == null ? null : name.trim()
    const r = this.db.prepare(`UPDATE groups SET name = ? WHERE id = ? AND kind = 'pet'`).run(v ? v : null, groupId)
    // 命名 = 关注：把该组当前成员的宠物特征写入关注模板；取消命名则删除模板
    if (r.changes > 0) {
      if (v) refreshFollowTemplate(this.db, 'pet', groupId)
      else deleteFollowTemplate(this.db, 'pet', groupId)
    }
    this.emit('libraryChanged', { reason: 'pets' })
    return r.changes > 0
  }

  mergeGroups(fromId: number, intoId: number): number {
    if (fromId === intoId) return 0
    const to = this.db.prepare(`SELECT id, name FROM groups WHERE id = ? AND kind = 'pet'`).get(intoId) as { id: number; name: string | null } | undefined
    const from = this.db.prepare(`SELECT id, name FROM groups WHERE id = ? AND kind = 'pet'`).get(fromId) as { id: number; name: string | null } | undefined
    if (!to || !from) return 0
    const res = this.db.prepare('UPDATE pets SET group_id = ? WHERE group_id = ?').run(intoId, fromId)
    if (!to.name && from.name) this.db.prepare('UPDATE groups SET name = ? WHERE id = ?').run(from.name, intoId)
    this.db.prepare('DELETE FROM groups WHERE id = ?').run(fromId)
    deleteFollowTemplate(this.db, 'pet', fromId)
    refreshFollowTemplate(this.db, 'pet', intoId)
    this.refreshCovers()
    this.emit('libraryChanged', { reason: 'pets' })
    return res.changes
  }

  hideGroup(groupId: number, hidden: boolean): boolean {
    const r = this.db.prepare(`UPDATE groups SET hidden = ? WHERE id = ? AND kind = 'pet'`).run(hidden ? 1 : 0, groupId)
    this.emit('libraryChanged', { reason: 'pets' })
    return r.changes > 0
  }

  removeItem(petId: number): boolean {
    const f = this.db.prepare('SELECT id, group_id FROM pets WHERE id = ?').get(petId) as { id: number; group_id: number | null } | undefined
    if (!f) return false
    this.db.prepare('DELETE FROM pets WHERE id = ?').run(petId)
    this.clearPreviewCache([petId])
    if (f.group_id != null) this.afterGroupMembershipRemoved(f.group_id)
    this.emit('libraryChanged', { reason: 'pets' })
    return true
  }

  /**
   * 批量把勾选的照片移出宠物分组：删除该组里这些照片的全部宠物记录（不影响其他分组）。
   * 返回删除的宠物条数。
   */
  removePhotosFromGroup(groupId: number, photoIds: number[]): number {
    const ids = [...new Set(photoIds.filter((n) => Number.isFinite(n) && n > 0))]
    if (ids.length === 0) return 0
    const g = this.db.prepare(`SELECT id FROM groups WHERE id = ? AND kind = 'pet'`).get(groupId) as { id: number } | undefined
    if (!g) return 0
    const rows: { id: number }[] = []
    for (let i = 0; i < ids.length; i += 400) {
      const chunk = ids.slice(i, i + 400)
      const q = chunk.map(() => '?').join(',')
      const found = this.db
        .prepare(`SELECT id FROM pets WHERE group_id = ? AND photo_id IN (${q})`)
        .all(groupId, ...chunk) as { id: number }[]
      rows.push(...found)
    }
    if (rows.length === 0) return 0
    const del = this.db.prepare('DELETE FROM pets WHERE id = ?')
    this.db.transaction(() => {
      for (const r of rows) del.run(r.id)
    })()
    this.clearPreviewCache(rows.map((r) => r.id))
    this.afterGroupMembershipRemoved(groupId)
    this.emit('libraryChanged', { reason: 'pets' })
    return rows.length
  }

  /** 成员被剔除后：组空则处理空组（未命名删除、关注组保留并清模板）；否则刷新模板与封面 */
  private afterGroupMembershipRemoved(groupId: number): void {
    const left = (this.db.prepare('SELECT COUNT(*) AS c FROM pets WHERE group_id = ?').get(groupId) as { c: number }).c
    if (left === 0) {
      const g = this.db.prepare('SELECT name FROM groups WHERE id = ?').get(groupId) as { name: string | null } | undefined
      if (g && g.name && g.name.trim()) {
        // 关注分组被剔除到 0 张：保留分组行（名字/关注状态仍在），删除模板（成员已被全部剔除）
        deleteFollowTemplate(this.db, 'pet', groupId)
      } else this.db.prepare('DELETE FROM groups WHERE id = ?').run(groupId)
    } else {
      refreshFollowTemplate(this.db, 'pet', groupId)
      this.refreshCovers()
    }
  }
}

/** 本地 DBSCAN（宠物个体聚类；与 face-service 的 dbscanCosine 同理，独立实现避免循环依赖） */
function dbscanCosineLocal(embs: Float32Array[], eps: number, minPts: number): number[] {
  const n = embs.length
  const labels = new Array<number>(n).fill(-2)
  let cluster = 0
  const neighbors: number[][] = Array.from({ length: n }, () => [])
  for (let i = 0; i < n; i++) {
    neighbors[i].push(i)
    for (let j = i + 1; j < n; j++) {
      if (cosine(embs[i], embs[j]) >= eps) {
        neighbors[i].push(j)
        neighbors[j].push(i)
      }
    }
  }
  for (let i = 0; i < n; i++) {
    if (labels[i] !== -2) continue
    const nb = neighbors[i]
    if (nb.length < minPts) {
      labels[i] = -1
      continue
    }
    labels[i] = cluster
    const queue = nb.filter((x) => x !== i)
    for (let qi = 0; qi < queue.length; qi++) {
      const p = queue[qi]
      if (labels[p] === -1) labels[p] = cluster
      if (labels[p] !== -2) continue
      labels[p] = cluster
      const pnb = neighbors[p]
      if (pnb.length >= minPts) for (const q of pnb) if (labels[q] === -2 || labels[q] === -1) queue.push(q)
    }
    cluster++
  }
  return labels
}

function r4(n: number): number {
  return Math.round(n * 10000) / 10000
}
