import { ipcMain } from 'electron'
import { IPC, EVENTS } from '../../shared/ipc'
import type { AiStatus, FaceStatus, PetStatus, PersonInfo, PetSemanticStartResult } from '../../shared/ai'
import type { AiService } from '../services/ai-service'
import type { FaceService } from '../services/face-service'
import type { PetService } from '../services/pet-service'
import type { IpcDeps } from './handlers'

export interface M4Deps extends IpcDeps {
  ai: AiService
  face: FaceService
  pet: PetService
}

export function registerM4Ipc(deps: M4Deps): void {
  const { ai, face, pet, broadcast } = deps
  ipcMain.handle(IPC.AI_STATUS, (): AiStatus => {
    // 若旧版本留下未成组的人脸/宠物（例如只识别过但未聚类），状态读取时补一次聚类，界面马上能看到分组
    try { face.reclusterIfUnassigned(); pet.reclusterIfUnassigned() } catch { /* ignore */ }
    return { ...ai.status(), face: face.status() as FaceStatus, pet: pet.status() as PetStatus }
  })
  ipcMain.handle(IPC.AI_DOWNLOAD_CONFIG, () => ai.downloadConfig())
  ipcMain.handle(IPC.AI_SET_MIRROR, (_e, mirror: string | null) => ai.setMirror(mirror))
  ipcMain.handle(IPC.AI_SET_GPU, async (_e, enabled: boolean) => {
    const cfg = ai.setGpuAcceleration(!!enabled)
    // GPU 开关改变后释放已加载的模型会话：下一次识别/嵌入按新的执行提供者重新创建
    try { await face.pipeline.release() } catch { /* ignore */ }
    try { await pet.pipeline.release() } catch { /* ignore */ }
    try { await ai.clip.release() } catch { /* ignore */ }
    return cfg
  })
  ipcMain.handle(IPC.AI_DOWNLOAD_MODEL, async (_e, kind: 'semantic' | 'face' | 'pet' = 'semantic'): Promise<AiStatus> => {
    await ai.downloadModel(kind)
    const st: AiStatus = { ...ai.status(), face: face.status(), pet: pet.status() as PetStatus }
    broadcast(EVENTS.LIBRARY_CHANGED, { reason: 'aiModel' })
    return st
  })
  ipcMain.handle(IPC.AI_SEMANTIC_CONFIG_GET, () => ai.getSemanticConfig())
  ipcMain.handle(IPC.AI_SEMANTIC_CONFIG_SET, (_e, patch: unknown) => ai.setSemanticConfig(patch as never))
  ipcMain.handle(IPC.AI_START_EMBED, (): { taskId: number } => ({ taskId: ai.startEmbed() }))
  ipcMain.handle(IPC.AI_SEMANTIC_SEARCH, async (_e, query: string, limit?: number | null, sourceId?: number | null) =>
    ai.semanticSearch(String(query ?? ''), limit ?? null, sourceId ?? null)
  )
  ipcMain.handle(IPC.AI_RETAG_ALL, async () => ai.retagAll())

  // ── 人脸 / 人物 ──
  ipcMain.handle(IPC.FACE_START, (_e, photoIds?: number[] | null): { taskId: number } => ({ taskId: face.start(photoIds ?? null) }))
  ipcMain.handle(IPC.FACE_RESET, () => {
    face.resetAll()
    return true
  })
  ipcMain.handle(IPC.FACE_LIST_PEOPLE, (_e, includeHidden = false): PersonInfo[] => face.listPeople(!!includeHidden))
  ipcMain.handle(IPC.FACE_PERSON_PHOTOS, (_e, personId: number) => face.personPhotos(Number(personId)))
  ipcMain.handle(IPC.FACE_RENAME_PERSON, (_e, personId: number, name: string | null) => face.renamePerson(Number(personId), name))
  ipcMain.handle(IPC.FACE_MERGE_PEOPLE, (_e, fromId: number, intoId: number) => face.mergePeople(Number(fromId), Number(intoId)))
  ipcMain.handle(IPC.FACE_HIDE_PERSON, (_e, personId: number, hidden: boolean) => face.hidePerson(Number(personId), !!hidden))
  ipcMain.handle(IPC.FACE_DETACH_FACE, (_e, faceId: number) => face.removeFaceFromPerson(Number(faceId)))
  ipcMain.handle(IPC.FACE_REMOVE_PHOTOS_FROM_GROUP, (_e, personId: number, photoIds: number[]): number =>
    face.removePhotosFromPerson(Number(personId), Array.isArray(photoIds) ? photoIds.map(Number) : [])
  )

  // ── 宠物 ──
  ipcMain.handle(IPC.PET_START, (_e, photoIds?: number[] | null): { taskId: number } => ({ taskId: pet.start(photoIds ?? null) }))
  ipcMain.handle(IPC.PET_SEMANTIC_START, async (): Promise<PetSemanticStartResult> => {
    if (!pet.status().ready) return { taskId: null, candidates: 0, queries: [], perQuery: [], message: '宠物模型未下载，请先到「AI 模型与设置」下载宠物模型' }
    const st = ai.status()
    if (!st.clip.ready) return { taskId: null, candidates: 0, queries: [], perQuery: [], message: '语义模型未下载，无法按常见动物类别筛选候选照片' }
    if (st.embeddedCount === 0) return { taskId: null, candidates: 0, queries: [], perQuery: [], message: '还没有生成图像嵌入，请先到「AI 模型与设置」生成图像嵌入' }
    if (pet.status().running) return { taskId: null, candidates: 0, queries: [], perQuery: [], message: '宠物识别任务正在进行中' }
    // 候选上限与默认语义标签来自语义设置（AI 模型与设置 / 人物与宠物 → 语义搜索标签设置）
    const { ids, perQuery } = await ai.petSemanticCandidates()
    const queries = perQuery.map((p) => p.query)
    if (ids.length === 0) {
      return { taskId: null, candidates: 0, queries, perQuery, message: '语义类别搜索没有找到包含常见动物的候选照片' }
    }
    const taskId = pet.start(ids)
    return { taskId, candidates: ids.length, queries, perQuery }
  })
  ipcMain.handle(IPC.PET_RESET, () => {
    pet.resetAll()
    return true
  })
  ipcMain.handle(IPC.PET_LIST_GROUPS, (_e, includeHidden = false): PersonInfo[] => petGroups(includeHidden))
  ipcMain.handle(IPC.PET_GROUP_PHOTOS, (_e, groupId: number) => pet.groupPhotos(Number(groupId)))
  ipcMain.handle(IPC.PET_RENAME_GROUP, (_e, groupId: number, name: string | null) => pet.renameGroup(Number(groupId), name))
  ipcMain.handle(IPC.PET_MERGE_GROUPS, (_e, fromId: number, intoId: number) => pet.mergeGroups(Number(fromId), Number(intoId)))
  ipcMain.handle(IPC.PET_HIDE_GROUP, (_e, groupId: number, hidden: boolean) => pet.hideGroup(Number(groupId), !!hidden))
  ipcMain.handle(IPC.PET_REMOVE_ITEM, (_e, petId: number) => pet.removeItem(Number(petId)))
  ipcMain.handle(IPC.PET_REMOVE_PHOTOS_FROM_GROUP, (_e, groupId: number, photoIds: number[]): number =>
    pet.removePhotosFromGroup(Number(groupId), Array.isArray(photoIds) ? photoIds.map(Number) : [])
  )

  function petGroups(includeHidden: boolean): PersonInfo[] {
    const vis = `ph.missing_at IS NULL AND ph.excluded_at IS NULL`
    const rows = deps.db
      .prepare(
        `SELECT g.id, g.name, g.hidden, g.species,
                (SELECT COUNT(*) FROM pets p JOIN photos ph ON ph.id = p.photo_id WHERE p.group_id = g.id AND ${vis}) AS cnt,
                (SELECT COUNT(DISTINCT p.photo_id) FROM pets p JOIN photos ph ON ph.id = p.photo_id WHERE p.group_id = g.id AND ${vis}) AS pcnt,
                (SELECT MIN(p.id) FROM pets p JOIN photos ph ON ph.id = p.photo_id WHERE p.group_id = g.id AND ${vis}) AS cover
         FROM groups g
         WHERE g.kind = 'pet' AND (
           EXISTS (SELECT 1 FROM pets p JOIN photos ph ON ph.id = p.photo_id WHERE p.group_id = g.id AND ${vis})
           OR (g.name IS NOT NULL AND TRIM(g.name) != '')
         )
         ORDER BY pcnt DESC, g.id ASC`
      )
      .all() as { id: number; name: string | null; hidden: number; species: string | null; cnt: number; pcnt: number; cover: number | null }[]
    return rows
      .filter((r) => includeHidden || r.hidden === 0)
      .map((r) => ({ id: r.id, kind: 'pet' as const, name: r.name, species: r.species, coverId: r.cover, count: r.cnt, photoCount: r.pcnt, hidden: r.hidden === 1, followed: !!(r.name && r.name.trim()) }))
  }
}
