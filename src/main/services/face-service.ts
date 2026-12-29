import type { Db } from '../db/database'
import type { TasksRepo } from '../db/repos/tasks'
import { FacePipeline, l2normalize } from './face-pipeline'
import { bufferToFloat32, cosine, float32ToBuffer } from './clip-model'
import type { TaskEmitter } from './task-manager'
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

/** 人脸嵌入算法的版本：对齐变换修正（M12）后从 v1 → v2；旧版本的 embedding 不可用需要重算 */
export const FACE_EMBED_VERSION = 'scrfd-arcface-r50-bgr-v11'
const SETTING_FACE_VERSION = 'face.embeddingVersion'

/**
 * 人脸任务与人物分组（M7/M8）：
 * - FACE 任务：对 face_state=0 的照片做 SCRFD 检测 + ArcFace R50 512 维嵌入，写入 faces 表（group_id 指向 groups(kind='person')）
 * - 聚类：已有分组按质心增量匹配；剩余人脸 DBSCAN（余弦 ≥ eps=0.5，minPts=2）成组，单张人脸也单独成组
 * - 人物管理：改名、合并、隐藏、剔除误检人脸（统一走 groups 表；旧 people 表已迁移到 groups）
 *
 * faces.bbox = JSON { x, y, w, h }（归一化 0..1）；faces.quality = 人脸面积占比；faces.det_score = SCRFD 检测置信度；
 * faces.embedding = 归一化 ArcFace 512 维向量
 */
export const FACE_CLUSTER_EPS = 0.5
export const FACE_CLUSTER_MIN_PTS = 2

/** 聚类算法版本：规则变化时只清空分组归属（保留人脸与嵌入），下次自动重新聚类 */
export const FACE_CLUSTER_VERSION = 'dbscan-follow-v12'
const SETTING_CLUSTER_VERSION = 'face.clusterVersion'

export interface GroupInfo {
  id: number
  kind: 'person' | 'pet'
  name: string | null
  coverId: number | null
  species: string | null
  count: number
  photoCount: number
  hidden: boolean
  /** 是否为「关注分组」：给分组命名即视为关注（name 非空） */
  followed: boolean
}

/** DBSCAN（余弦）：标签 -1 = 噪声，>=0 = 簇号 */
export function dbscanCosine(embs: Float32Array[], eps: number, minPts: number): number[] {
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

/** 已有组按质心增量匹配 + 剩余项 DBSCAN（返回 item.id → groupId 或新组索引；噪声/孤立项各自成组） */
export function clusterItems(
  items: { id: number; groupId: number | null; emb: Float32Array }[],
  opts: { eps: number; minPts: number }
): { assign: Map<number, number | null>; newGroups: { members: number[] }[] } {
  const eps = opts.eps
  const minPts = opts.minPts
  const assign = new Map<number, number | null>()
  const existing = new Map<number, number[]>()
  const leftovers: number[] = []
  items.forEach((it, idx) => {
    if (it.groupId != null) {
      assign.set(it.id, it.groupId)
      if (!existing.has(it.groupId)) existing.set(it.groupId, [])
      existing.get(it.groupId)!.push(idx)
    } else leftovers.push(idx)
  })
  const embs = items.map((i) => i.emb)
  const centroid = (idxs: number[]): Float32Array => {
    const dim = embs[idxs[0]].length
    const c = new Float32Array(dim)
    for (const i of idxs) for (let d = 0; d < dim; d++) c[d] += embs[i][d]
    return l2normalize(c)
  }
  const cents = new Map<number, Float32Array>()
  for (const [gid, idxs] of existing) cents.set(gid, centroid(idxs))
  const rest: number[] = []
  for (const idx of leftovers) {
    let best: number | null = null
    let bestSim = -1
    for (const [gid, c] of cents) {
      const s = cosine(embs[idx], c)
      if (s > bestSim) {
        bestSim = s
        best = gid
      }
    }
    if (best != null && bestSim >= eps) {
      assign.set(items[idx].id, best)
      existing.get(best)!.push(idx)
      cents.set(best, centroid(existing.get(best)!))
    } else rest.push(idx)
  }
  const newGroups: { members: number[] }[] = []
  if (rest.length) {
    const labels = dbscanCosine(rest.map((i) => embs[i]), eps, minPts)
    const byLabel = new Map<number, number[]>()
    // 噪声点（-1）不丢弃：每张孤立人脸也单独成为一个「人物」组（单张也算一个人）
    for (let k = 0; k < labels.length; k++) {
      const label = labels[k] < 0 ? -(k + 2) : labels[k]
      if (!byLabel.has(label)) byLabel.set(label, [])
      byLabel.get(label)!.push(rest[k])
    }
    for (const members of byLabel.values()) {
      newGroups.push({ members: members.map((i) => items[i].id) })
    }
  }
  return { assign, newGroups }
}

/** 归一化嵌入向量、构造 DB 写入用的 Buffer */
export function faceEmbeddingBlob(v: Float32Array): Buffer {
  return float32ToBuffer(l2normalize(v))
}

export class FaceService extends RecognizeService {
  readonly pipeline: FacePipeline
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
      taskType: 'FACE',
      previewSubdir: 'faces',
      stateColumn: 'face_state',
      itemsTable: 'faces'
    })
    this.pipeline = new FacePipeline(modelsRoot)
  }

  /**
   * 人脸嵌入版本同步：旧版本（对齐 warp 逆变换有 bug）的 SFace 特征不可用，
   * 启动时发现版本不一致 → 清空 faces/groups(person) 并重置 face_state=0，由界面自动重新识别。
   * 返回 true 表示发生过重置（需要重新跑人脸检测）。
   */
  syncEmbeddingVersion(): boolean {
    if (!this.settings) return false
    const stored = this.settings.get<string>(SETTING_FACE_VERSION, '') ?? ''
    if (stored === FACE_EMBED_VERSION) return false
    const hadFaces = (this.db.prepare('SELECT COUNT(*) AS c FROM faces').get() as { c: number }).c > 0
    if (hadFaces) {
      this.db.transaction(() => {
        this.db.prepare('DELETE FROM faces').run()
        this.db.prepare(`DELETE FROM group_templates WHERE kind = 'person'`).run()
        this.db.prepare(`DELETE FROM groups WHERE kind = 'person'`).run()
        this.db.prepare('UPDATE photos SET face_state = 0 WHERE face_state != 0').run()
      })()
      this.clearPreviewCache()
      this.emit('libraryChanged', { reason: 'faces' })
    }
    this.settings.set(SETTING_FACE_VERSION, FACE_EMBED_VERSION)
    return hadFaces
  }

  status(): { ready: boolean; reason?: string; totalFaces: number; peopleCount: number; pendingPhotos: number; running: boolean } {
    const st = this.pipeline.state()
    if (!st.ready) void this.pipeline.release().catch(() => {})
    const totalFaces = (this.db.prepare('SELECT COUNT(*) AS c FROM faces').get() as { c: number }).c
    const peopleCount = (
      this.db
        .prepare(
          `SELECT COUNT(*) AS c FROM groups g WHERE g.kind = 'person' AND g.hidden = 0
           AND EXISTS (SELECT 1 FROM faces f JOIN photos p ON p.id = f.photo_id
                       WHERE f.group_id = g.id AND p.missing_at IS NULL AND p.excluded_at IS NULL)`
        )
        .get() as { c: number }
    ).c
    return { ready: st.ready, reason: st.reason, totalFaces, peopleCount, pendingPhotos: this.pendingCount(), running: this.running }
  }

  // ───────────────────────── FACE 任务 ─────────────────────────

  /**
   * 启动人脸检测与人物聚类。
   * @param photoIds 可选：仅识别这些照片（例如语义搜索结果/当前筛选结果）；不传则增量识别所有 face_state=0 的照片
   */
  start(photoIds?: number[] | null): number {
    if (this.running && this.taskId != null) return this.taskId
    if (!this.pipeline.state().ready) throw new Error('人脸模型未下载')
    this.followTemplatesCache = loadFollowTemplates(this.db, 'person')
    return this.startTask(photoIds, '人脸检测与人物聚类', '没有可识别的照片')
  }

  /** 取下一批待处理照片：限定范围时按队列取（用户显式指定的照片，无论是否识别过都会重新处理），否则按 face_state=0 增量取 */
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
         WHERE face_state = 0 AND missing_at IS NULL AND excluded_at IS NULL AND media_type = 'photo' ORDER BY id ASC LIMIT 4`
      )
      .all() as { id: number; absPath: string }[]
  }

  protected async processPhoto(item: { id: number; absPath: string }): Promise<void> {
    const res = await this.pipeline.extract(item.absPath)
    // 重新检测前保留该照片已有分组的归属：旧脸按最近的人脸框（IoU）匹配到新检测结果，
    // 匹配上的沿用原 group_id（用户已命名/合并的分组不会被拆散）；匹配不上的再参与聚类。
    // 旧的 group_id 只在同一张照片内查找，避免把新出现的人误归到别处。
    const oldFaces = this.db
      .prepare(
        `SELECT f.id, f.bbox, f.group_id FROM faces f JOIN groups g ON g.id = f.group_id
         WHERE f.photo_id = ? AND f.group_id IS NOT NULL AND g.kind = 'person'`
      )
      .all(item.id) as { id: number; bbox: string; group_id: number }[]
    const prevGroups: { x: number; y: number; w: number; h: number; groupId: number; used: boolean }[] = []
    for (const of of oldFaces) {
      try {
        const b = JSON.parse(of.bbox) as { x: number; y: number; w: number; h: number }
        prevGroups.push({ x: b.x, y: b.y, w: b.w, h: b.h, groupId: of.group_id, used: false })
      } catch {
        /* ignore */
      }
    }
    const oldIds = (this.db.prepare('SELECT id FROM faces WHERE photo_id = ?').all(item.id) as { id: number }[]).map((r) => r.id)
    this.db.prepare('DELETE FROM faces WHERE photo_id = ?').run(item.id)
    this.clearPreviewCache(oldIds)
    // 关注（门禁式）匹配：已有模板直接用（每次识别开始时加载一次，识别过程中命名变化概率低）
    const followTemplates = this.followTemplatesCache ?? loadFollowTemplates(this.db, 'person')
    const insFace = this.db.prepare(
      `INSERT INTO faces (photo_id, bbox, embedding, quality, det_score, group_id) VALUES (?, ?, ?, ?, ?, ?)`
    )
    for (const f of res.faces) {
      // 找到同照片内与旧脸重叠最多的旧分组（IoU 最大且 > 0.2）
      let best = -1
      let bestScore = 0
      for (const pg of prevGroups) {
        if (pg.used) continue
        const ix1 = Math.max(pg.x, f.x)
        const iy1 = Math.max(pg.y, f.y)
        const ix2 = Math.min(pg.x + pg.w, f.x + f.w)
        const iy2 = Math.min(pg.y + pg.h, f.y + f.h)
        const inter = Math.max(0, ix2 - ix1) * Math.max(0, iy2 - iy1)
        const iou = inter > 0 ? inter / (pg.w * pg.h + f.w * f.h - inter) : 0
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
      // 新检测到的人脸：先与关注模板比对（命中就直接归入关注分组，像门禁一样）；同照片旧框沿用优先，但它也命中时以模板为准
      if (followTemplates.length > 0) {
        const hit = matchFollowTemplate(followTemplates, l2normalize(f.embedding), 'person')
        if (hit) keepGid = hit.groupId
      }
      insFace.run(
        item.id,
        JSON.stringify({ x: round4(f.x), y: round4(f.y), w: round4(f.w), h: round4(f.h) }),
        faceEmbeddingBlob(f.embedding),
        round4(f.area),
        round4(f.score),
        keepGid
      )
    }
    this.db.prepare('UPDATE photos SET face_state = 1, updated_at = ? WHERE id = ?').run(Date.now(), item.id)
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

  /** 清空全部人脸/人物并重置 face_state=0（换模型或想重新识别时用） */
  resetAll(): void {
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM faces').run()
      this.clearPreviewCache()
      // 关注分组（已命名）与 group_templates 保留：重新识别后新特征仍按模板认回；只删未命名分组
      this.db.prepare(`DELETE FROM groups WHERE kind = 'person' AND (name IS NULL OR TRIM(name) = '')`).run()
      this.db.prepare('UPDATE photos SET face_state = 0 WHERE face_state != 0').run()
    })()
    // 关注分组清空成员后不再有封面，避免封面 id 悬空
    this.refreshCovers()
    this.emit('libraryChanged', { reason: 'faces' })
  }

  // ───────────────────────── 聚类 ─────────────────────────

  recluster(): { people: number; faces: number; unassigned: number } {
    return this.db.transaction(() => this.reclusterInner())()
  }

  /** 启动时补聚类：旧版本里未成组的孤立人脸（group_id IS NULL）按新规则各自成组 */
  reclusterIfUnassigned(): { people: number; faces: number; unassigned: number } | null {
    try {
      // 所有检测到的人脸都参与聚类，只要还有未分组（group_id IS NULL）的脸就补聚类
      const hasUnassigned = (this.db.prepare('SELECT COUNT(*) AS c FROM faces WHERE group_id IS NULL').get() as { c: number }).c > 0
      if (!hasUnassigned) return null
      const res = this.recluster()
      this.emit('libraryChanged', { reason: 'faces' })
      return res
    } catch (e) {
      console.warn('[face] reclusterIfUnassigned failed', e)
      return null
    }
  }

  /** 聚类算法版本同步：规则变化时清空人物分组归属（保留人脸/嵌入），下次 reclusterIfUnassigned 按新规则重聚 */
  syncClusterVersion(): boolean {
    if (!this.settings) return false
    const stored = this.settings.get<string>(SETTING_CLUSTER_VERSION, '') ?? ''
    if (stored === FACE_CLUSTER_VERSION) return false
    const had = (this.db.prepare('SELECT COUNT(*) AS c FROM faces WHERE group_id IS NOT NULL').get() as { c: number }).c > 0
    const hasUnfollowed =
      (this.db.prepare(`SELECT COUNT(*) AS c FROM groups WHERE kind = 'person' AND (name IS NULL OR TRIM(name) = '')`).get() as { c: number }).c > 0
    if (had || hasUnfollowed) {
      this.db.transaction(() => {
        // 清空未关注分组的分组归属，关注分组（已命名）及其成员归属保留，并刷新其模板
        this.db
          .prepare(
            `UPDATE faces SET group_id = NULL
             WHERE group_id IS NULL OR group_id NOT IN (
               SELECT id FROM groups WHERE kind = 'person' AND name IS NOT NULL AND TRIM(name) != ''
             )`
          )
          .run()
        this.db.prepare(`DELETE FROM groups WHERE kind = 'person' AND (name IS NULL OR TRIM(name) = '')`).run()
        refreshAllFollowTemplates(this.db, 'person')
      })()
      this.emit('libraryChanged', { reason: 'faces' })
    }
    this.settings.set(SETTING_CLUSTER_VERSION, FACE_CLUSTER_VERSION)
    return had
  }

  private reclusterInner(): { people: number; faces: number; unassigned: number } {
    const rows = this.db
      .prepare(
        `SELECT f.id, f.photo_id, f.embedding, f.group_id
         FROM faces f ORDER BY f.id ASC`
      )
      .all() as {
      id: number
      photo_id: number
      embedding: Buffer
      group_id: number | null
    }[]
    const followGroups = this.db
      .prepare(`SELECT id FROM groups WHERE kind = 'person' AND name IS NOT NULL AND TRIM(name) != ''`)
      .all() as { id: number }[]
    // 没有任何人脸也要保留关注分组（模板仍在，等待后续新照片认回）
    if (rows.length === 0) return this.finishRecluster(0, 0)

    const validIds = new Set((this.db.prepare(`SELECT id FROM groups WHERE kind = 'person'`).all() as { id: number }[]).map((r) => r.id))
    const followedIds = new Set(followGroups.map((g) => g.id))
    const templates = loadFollowTemplates(this.db, 'person')

    // 关注（门禁式）优先：已属于关注分组的人脸保持归属；其余人脸先与关注模板比对，命中即归入关注分组，
    // 比对不上的才进入普通聚类（已有未关注分组质心匹配 + DBSCAN）。
    const followAssign = new Map<number, number>()
    const items: { id: number; groupId: number | null; emb: Float32Array }[] = []
    for (const f of rows) {
      const emb = bufferToFloat32(f.embedding)
      if (f.group_id != null && followedIds.has(f.group_id) && validIds.has(f.group_id)) {
        followAssign.set(f.id, f.group_id)
        continue
      }
      const hit = matchFollowTemplate(templates, emb, 'person')
      if (hit) {
        followAssign.set(f.id, hit.groupId)
        continue
      }
      items.push({
        id: f.id,
        groupId: f.group_id != null && !followedIds.has(f.group_id) && validIds.has(f.group_id) ? f.group_id : null,
        emb
      })
    }

    const { assign, newGroups } = clusterItems(items, { eps: FACE_CLUSTER_EPS, minPts: FACE_CLUSTER_MIN_PTS })

    // 关注模板命中的人脸直接写回关注分组
    const updFollow = this.db.prepare('UPDATE faces SET group_id = ? WHERE id = ?')
    for (const [faceId, gid] of followAssign) updFollow.run(gid, faceId)

    // 只保留检测 → 嵌入 → DBSCAN 聚合：单张人脸（DBSCAN 噪声）也各自成为一个「单脸人物组」。
    const insGroup = this.db.prepare(`INSERT INTO groups (kind, name, hidden, created_at) VALUES ('person', NULL, 0, ?)`)
    // 关键：新组必须真正建立并把成员写回 group_id。clusterItems 返回的 assign 只含「沿用已有组」的脸，
    // 新聚出的簇在 newGroups 里（成员是 faces.id，不是组号）
    const newGroupMembers = new Map<number, number>() // face id → 新组 id
    for (const g of newGroups) {
      const gid = Number(insGroup.run(Date.now()).lastInsertRowid)
      for (const id of g.members) newGroupMembers.set(id, gid)
    }

    const upd = this.db.prepare('UPDATE faces SET group_id = ? WHERE id = ?')
    let keptFaces = 0
    for (const it of items) {
      const gid: number | null = assign.get(it.id) ?? newGroupMembers.get(it.id) ?? null
      if (gid != null) {
        upd.run(gid, it.id)
        keptFaces++
        continue
      }
      upd.run(null, it.id)
    }
    // 清掉空组：关注分组（已命名）即使暂时没有成员也保留（模板在，等待后续新照片认回）；单脸组保留（单张也算一个人物）
    this.db
      .prepare(
        `DELETE FROM groups WHERE kind = 'person' AND (name IS NULL OR TRIM(name) = '')
         AND NOT EXISTS (SELECT 1 FROM faces f WHERE f.group_id = groups.id)`
      )
      .run()
    // 关注分组的模板按本次成员刷新（成员变了：新认回的、被合并/移动的）
    refreshAllFollowTemplates(this.db, 'person')
    this.refreshCovers()
    const people = (this.db.prepare(`SELECT COUNT(*) AS c FROM groups WHERE kind = 'person'`).get() as { c: number }).c
    // unassigned：参与聚类但没被分进任何组的脸（正常应为 0）
    const unassigned = (this.db.prepare(`SELECT COUNT(*) AS c FROM faces WHERE group_id IS NULL`).get() as { c: number }).c
    return { people, faces: keptFaces + followAssign.size, unassigned }
  }

  /** recluster 收尾（无人脸时）：保留关注分组、清理未命名的空组、刷新模板与封面 */
  private finishRecluster(keptFaces: number, unassigned: number): { people: number; faces: number; unassigned: number } {
    this.db
      .prepare(
        `DELETE FROM groups WHERE kind = 'person' AND (name IS NULL OR TRIM(name) = '')
         AND NOT EXISTS (SELECT 1 FROM faces f WHERE f.group_id = groups.id)`
      )
      .run()
    refreshAllFollowTemplates(this.db, 'person')
    const people = (this.db.prepare(`SELECT COUNT(*) AS c FROM groups WHERE kind = 'person'`).get() as { c: number }).c
    return { people, faces: keptFaces, unassigned }
  }

  /** 为每个人物挑封面脸：优先中心度（与簇内其他人平均相似度高）+ quality 高 */
  refreshCovers(): void {
    const groups = this.db.prepare(`SELECT id FROM groups WHERE kind = 'person'`).all() as { id: number }[]
    const pick = this.db.prepare('SELECT id, embedding, quality FROM faces WHERE group_id = ?')
    const upd = this.db.prepare('UPDATE groups SET cover_face_id = ? WHERE id = ?')
    for (const p of groups) {
      const rows = pick.all(p.id) as { id: number; embedding: Buffer; quality: number | null }[]
      if (rows.length === 0) {
        // 关注分组暂时没有成员：清掉旧封面（封面 id 可能已被删除/复用）
        upd.run(null, p.id)
        continue
      }
      let bestId = rows[0].id
      let bestScore = -Infinity
      // 全量成员算中心度；组很大时用质心近似（O(n)）代替两两比较（O(n²)）
      if (rows.length <= 400) {
        const vecs = rows.map((r) => bufferToFloat32(r.embedding))
        for (let i = 0; i < rows.length; i++) {
          let sum = 0
          for (let j = 0; j < rows.length; j++) if (i !== j) sum += cosine(vecs[i], vecs[j])
          const centrality = rows.length > 1 ? sum / (rows.length - 1) : 0
          const score = centrality + 0.2 * (rows[i].quality ?? 0)
          if (score > bestScore) {
            bestScore = score
            bestId = rows[i].id
          }
        }
      } else {
        const dim = rows[0].embedding.byteLength / 4
        const centroid = new Float32Array(dim)
        const vecs = rows.map((r) => bufferToFloat32(r.embedding))
        for (const v of vecs) for (let d = 0; d < dim; d++) centroid[d] += v[d]
        for (let i = 0; i < rows.length; i++) {
          const score = cosine(l2normalize(centroid), vecs[i]) + 0.2 * (rows[i].quality ?? 0)
          if (score > bestScore) {
            bestScore = score
            bestId = rows[i].id
          }
        }
      }
      upd.run(bestId, p.id)
    }
  }

  // ───────────────────────── 人物管理（groups 表） ─────────────────────────

  listPeople(includeHidden = false): GroupInfo[] {
    // 统计与封面只算「可见照片」（缺失或已被重复清理屏蔽的照片不计入）
    const vis = `p.missing_at IS NULL AND p.excluded_at IS NULL`
    const rows = this.db
      .prepare(
        `SELECT g.id, g.name, g.hidden, g.cover_face_id AS cover,
                (SELECT COUNT(*) FROM faces f JOIN photos p ON p.id = f.photo_id WHERE f.group_id = g.id AND ${vis}) AS cnt,
                (SELECT COUNT(DISTINCT f.photo_id) FROM faces f JOIN photos p ON p.id = f.photo_id WHERE f.group_id = g.id AND ${vis}) AS pcnt
         FROM groups g
         WHERE g.kind = 'person' AND (
           EXISTS (SELECT 1 FROM faces f JOIN photos p ON p.id = f.photo_id WHERE f.group_id = g.id AND ${vis})
           OR (g.name IS NOT NULL AND TRIM(g.name) != '')
         )
         ORDER BY pcnt DESC, g.id ASC`
      )
      .all() as { id: number; name: string | null; hidden: number; cover: number | null; cnt: number; pcnt: number }[]
    return rows
      .filter((r) => includeHidden || r.hidden === 0)
      .map((r) => ({
        id: r.id,
        kind: 'person' as const,
        name: r.name,
        species: null,
        coverId: r.cover,
        count: r.cnt,
        photoCount: r.pcnt,
        hidden: r.hidden === 1,
        followed: !!(r.name && r.name.trim())
      }))
  }

  personPhotos(groupId: number): { photoId: number; faceId: number; score: number }[] {
    const rows = this.db
      .prepare(
        `SELECT f.photo_id AS photoId, MIN(f.id) AS faceId, MAX(COALESCE(f.quality, 0)) AS score
         FROM faces f JOIN photos p ON p.id = f.photo_id
         WHERE f.group_id = ? AND p.missing_at IS NULL AND p.excluded_at IS NULL
         GROUP BY f.photo_id
         ORDER BY p.taken_at DESC, f.photo_id DESC`
      )
      .all(groupId) as { photoId: number; faceId: number; score: number }[]
    return rows
  }

  renamePerson(groupId: number, name: string | null): boolean {
    const v = name == null ? null : name.trim()
    const info = this.db.prepare(`UPDATE groups SET name = ? WHERE id = ? AND kind = 'person'`).run(v ? v : null, groupId)
    // 命名 = 关注：把该组当前成员的特征写入关注模板；取消命名则删除模板
    if (info.changes > 0) {
      if (v) refreshFollowTemplate(this.db, 'person', groupId)
      else deleteFollowTemplate(this.db, 'person', groupId)
    }
    this.emit('libraryChanged', { reason: 'faces' })
    return info.changes > 0
  }

  /** 合并：把 fromId 的所有脸并入 intoId（fromId 删除） */
  mergePeople(fromId: number, intoId: number): number {
    if (fromId === intoId) return 0
    const to = this.db.prepare(`SELECT id, name FROM groups WHERE id = ? AND kind = 'person'`).get(intoId) as { id: number; name: string | null } | undefined
    const from = this.db.prepare(`SELECT id, name FROM groups WHERE id = ? AND kind = 'person'`).get(fromId) as { id: number; name: string | null } | undefined
    if (!to || !from) return 0
    const res = this.db.prepare('UPDATE faces SET group_id = ? WHERE group_id = ?').run(intoId, fromId)
    if (!to.name && from.name) this.db.prepare('UPDATE groups SET name = ? WHERE id = ?').run(from.name, intoId)
    this.db.prepare('DELETE FROM groups WHERE id = ?').run(fromId)
    deleteFollowTemplate(this.db, 'person', fromId)
    refreshFollowTemplate(this.db, 'person', intoId)
    this.refreshCovers()
    this.emit('libraryChanged', { reason: 'faces' })
    return res.changes
  }

  hidePerson(groupId: number, hidden: boolean): boolean {
    const r = this.db.prepare(`UPDATE groups SET hidden = ? WHERE id = ? AND kind = 'person'`).run(hidden ? 1 : 0, groupId)
    this.emit('libraryChanged', { reason: 'faces' })
    return r.changes > 0
  }

  /** 从人物里剔除一张误聚的脸（“不是 TA”）：删除人脸记录；组空则删除组 */
  removeFaceFromPerson(faceId: number): boolean {
    const f = this.db.prepare('SELECT id, group_id FROM faces WHERE id = ?').get(faceId) as { id: number; group_id: number | null } | undefined
    if (!f) return false
    this.db.prepare('DELETE FROM faces WHERE id = ?').run(faceId)
    this.clearPreviewCache([faceId])
    if (f.group_id != null) this.afterGroupMembershipRemoved(f.group_id)
    this.emit('libraryChanged', { reason: 'faces' })
    return true
  }

  /**
   * 批量把勾选的照片移出人物分组：删除该组里这些照片的全部人脸记录（不影响其他分组）。
   * 返回删除的人脸条数。
   */
  removePhotosFromPerson(groupId: number, photoIds: number[]): number {
    const ids = [...new Set(photoIds.filter((n) => Number.isFinite(n) && n > 0))]
    if (ids.length === 0) return 0
    const g = this.db.prepare(`SELECT id FROM groups WHERE id = ? AND kind = 'person'`).get(groupId) as { id: number } | undefined
    if (!g) return 0
    const rows: { id: number }[] = []
    for (let i = 0; i < ids.length; i += 400) {
      const chunk = ids.slice(i, i + 400)
      const q = chunk.map(() => '?').join(',')
      const found = this.db
        .prepare(`SELECT id FROM faces WHERE group_id = ? AND photo_id IN (${q})`)
        .all(groupId, ...chunk) as { id: number }[]
      rows.push(...found)
    }
    if (rows.length === 0) return 0
    const del = this.db.prepare('DELETE FROM faces WHERE id = ?')
    this.db.transaction(() => {
      for (const r of rows) del.run(r.id)
    })()
    this.clearPreviewCache(rows.map((r) => r.id))
    this.afterGroupMembershipRemoved(groupId)
    this.emit('libraryChanged', { reason: 'faces' })
    return rows.length
  }

  /** 成员被剔除后：组空则处理空组（未命名删除、关注组保留并清模板）；否则刷新模板与封面 */
  private afterGroupMembershipRemoved(groupId: number): void {
    const left = (this.db.prepare('SELECT COUNT(*) AS c FROM faces WHERE group_id = ?').get(groupId) as { c: number }).c
    if (left === 0) {
      const g = this.db.prepare('SELECT name FROM groups WHERE id = ?').get(groupId) as { name: string | null } | undefined
      if (g && g.name && g.name.trim()) {
        // 关注分组被剔除到 0 张：保留分组行（名字/关注状态仍在），删除模板（成员已被全部剔除）
        deleteFollowTemplate(this.db, 'person', groupId)
      } else this.db.prepare('DELETE FROM groups WHERE id = ?').run(groupId)
    } else {
      refreshFollowTemplate(this.db, 'person', groupId)
      this.refreshCovers()
    }
  }
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000
}
