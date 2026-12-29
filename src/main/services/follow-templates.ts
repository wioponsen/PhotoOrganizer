import type { Db } from '../db/database'
import { bufferToFloat32, cosine, float32ToBuffer } from './clip-model'
import { l2normalize } from './face-pipeline'

/**
 * 关注（门禁式）模板：给分组命名（groups.name 非空）后，把该分组当前成员的嵌入向量持久化到 group_templates 表。
 *
 * - 新检测到的人脸 / 宠物在嵌入之后先与关注模板比对（余弦 ≥ FOLLOW_MIN_COS），命中就直接归入对应关注分组；
 *   比对不上的才进入普通聚类（已有分组质心匹配 + DBSCAN）。
 * - 「清空并重新识别」（resetAll）只删除人物/宠物与其分组归属，关注分组行与模板保留：重新识别后新特征会按模板自动认回。
 * - 合并 / 取消命名 / 删除分组 / 模型版本升级时同步刷新或清理模板。
 */
export type FollowKind = 'person' | 'pet'

/** 关注模板匹配阈值（余弦）：比聚类 eps 略严，避免把无关的人/宠物认成关注对象 */
export const FACE_FOLLOW_MIN_COS = 0.55
export const PET_FOLLOW_MIN_COS = 0.55

export interface FollowTemplate {
  groupId: number
  /** 模板质心（L2 归一化，全部成员的平均） */
  centroid: Float32Array
  /** 该组全部成员的样本特征（L2 归一化） */
  samples: Float32Array[]
}

export function followThreshold(kind: FollowKind): number {
  return kind === 'person' ? FACE_FOLLOW_MIN_COS : PET_FOLLOW_MIN_COS
}

/** 内存里的模板集合：按 kind 取一次，后续新特征比对直接用它 */
export function loadFollowTemplates(db: Db, kind: FollowKind): FollowTemplate[] {
  const rows = db
    .prepare(
      `SELECT t.group_id AS groupId, t.embedding AS embedding, t.quality AS quality
       FROM group_templates t JOIN groups g ON g.id = t.group_id
       WHERE t.kind = ? AND g.kind = ? AND g.name IS NOT NULL AND TRIM(g.name) != ''
       ORDER BY t.group_id ASC, t.id ASC`
    )
    .all(kind, kind) as { groupId: number; embedding: Buffer; quality: number | null }[]
  if (rows.length === 0) return []
  const byGroup = new Map<number, { centroid: Float32Array | null; samples: Float32Array[] }>()
  for (const r of rows) {
    if (!byGroup.has(r.groupId)) byGroup.set(r.groupId, { centroid: null, samples: [] })
    const g = byGroup.get(r.groupId)!
    const vec = l2normalize(bufferToFloat32(r.embedding))
    if (r.quality == null) g.centroid = vec
    else g.samples.push(vec)
  }
  const out: FollowTemplate[] = []
  for (const [groupId, g] of byGroup) {
    const all = g.centroid ? [g.centroid, ...g.samples] : g.samples
    if (all.length === 0) continue
    let centroid = g.centroid
    if (!centroid) {
      const dim = all[0].length
      const sum = new Float32Array(dim)
      for (const v of all) for (let i = 0; i < dim; i++) sum[i] += v[i]
      centroid = l2normalize(sum)
    }
    out.push({ groupId, centroid, samples: g.samples })
  }
  return out
}

/**
 * 用关注模板匹配一个特征向量：返回相似度最高的关注分组（≥ 阈值才算命中）；无命中返回 null。
 * 多个关注组都超过阈值时取分数最高且相对次高有区分度（门禁式：不认识就留给普通聚类，不硬猜）。
 */
export function matchFollowTemplate(
  templates: FollowTemplate[],
  emb: Float32Array,
  kind: FollowKind
): { groupId: number; score: number } | null {
  if (templates.length === 0) return null
  const th = followThreshold(kind)
  let best: { groupId: number; score: number } | null = null
  let second = -1
  for (const t of templates) {
    // 质心 + 样本都试，模拟门禁多模板取最高分（比纯质心更能容忍侧脸/光线差异）
    let s = cosine(emb, t.centroid)
    for (const v of t.samples) {
      const sv = cosine(emb, v)
      if (sv > s) s = sv
    }
    if (!best || s > best.score) {
      if (best) second = best.score
      best = { groupId: t.groupId, score: s }
    } else if (s > second) {
      second = s
    }
  }
  if (!best || best.score < th) return null
  // 两个关注组得分几乎一样（例如同一人重复命名/双胞胎）时不做硬认，交给普通聚类由用户合并
  if (second >= th && best.score - second < 0.03) return null
  return best
}

/** 读取某关注分组的全部成员嵌入（不截断；成员越多模板越准） */
function memberEmbeddings(db: Db, kind: FollowKind, groupId: number): Float32Array[] {
  if (kind === 'person') {
    const rows = db
      .prepare(`SELECT embedding FROM faces WHERE group_id = ? ORDER BY COALESCE(quality, 0) DESC, id ASC`)
      .all(groupId) as { embedding: Buffer }[]
    return rows.map((r) => l2normalize(bufferToFloat32(r.embedding)))
  }
  const rows = db
    .prepare(`SELECT embedding FROM pets WHERE group_id = ? ORDER BY COALESCE(quality, 0) DESC, id ASC`)
    .all(groupId) as { embedding: Buffer }[]
  return rows.map((r) => l2normalize(bufferToFloat32(r.embedding)))
}

/** 为一个关注分组重建模板（先删旧模板再写入当前成员嵌入；组不存在/未命名/无成员则只删不写） */
export function refreshFollowTemplate(db: Db, kind: FollowKind, groupId: number): number {
  const g = db.prepare(`SELECT id, name FROM groups WHERE id = ? AND kind = ?`).get(groupId, kind) as
    | { id: number; name: string | null }
    | undefined
  db.prepare(`DELETE FROM group_templates WHERE kind = ? AND group_id = ?`).run(kind, groupId)
  if (!g || !g.name || !g.name.trim()) return 0
  const emb = memberEmbeddings(db, kind, groupId)
  if (emb.length === 0) return 0
  const ins = db.prepare(
    `INSERT INTO group_templates (group_id, kind, embedding, dim, quality, created_at) VALUES (?, ?, ?, ?, ?, ?)`
  )
  const now = Date.now()
  // 第一条存质心（quality = NULL 标记），后面存样本
  const dim = emb[0].length
  const sum = new Float32Array(dim)
  for (const v of emb) for (let i = 0; i < dim; i++) sum[i] += v[i]
  const centroid = l2normalize(sum)
  ins.run(groupId, kind, float32ToBuffer(centroid), dim, null, now)
  for (const v of emb) ins.run(groupId, kind, float32ToBuffer(v), dim, 1, now)
  return emb.length
}

/** 删除某关注分组的模板（取消命名 / 合并源 / 删除分组） */
export function deleteFollowTemplate(db: Db, kind: FollowKind, groupId: number): void {
  db.prepare(`DELETE FROM group_templates WHERE kind = ? AND group_id = ?`).run(kind, groupId)
}

/** 重建某一类（人物/宠物）全部关注分组的模板，并清掉不属于当前关注分组的残留模板 */
export function refreshAllFollowTemplates(db: Db, kind: FollowKind): void {
  db.prepare(
    `DELETE FROM group_templates WHERE kind = ? AND group_id NOT IN (
       SELECT id FROM groups WHERE kind = ? AND name IS NOT NULL AND TRIM(name) != ''
     )`
  ).run(kind, kind)
  const rows = db
    .prepare(`SELECT id FROM groups WHERE kind = ? AND name IS NOT NULL AND TRIM(name) != ''`)
    .all(kind) as { id: number }[]
  for (const r of rows) refreshFollowTemplate(db, kind, r.id)
}
