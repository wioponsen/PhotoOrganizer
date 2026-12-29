import { ipcMain, shell } from 'electron'
import fs from 'node:fs'
import { IPC, EVENTS } from '../../shared/ipc'
import type { DupKind, DupStatusFilter } from '../../shared/duplicates'
import type { DuplicatesRepo } from '../db/repos/duplicates'
import type { HashTaskRunner } from '../services/hash-task'
import type { IpcDeps } from './handlers'
import type { PhotosRepo } from '../db/repos/photos'

export interface M3Deps extends IpcDeps {
  duplicatesRepo: DuplicatesRepo
  hashRunner: HashTaskRunner
  photosRepo: PhotosRepo
}

/**
 * 重复清理 IPC（数据库屏蔽方案，0008 起）：
 * - 重复分组里选好保留照片后「确认保留」→ 其余照片写 photos.excluded_at 屏蔽（不移动、不删除文件；
 *   它们不再出现在时间线/相册/标签/搜索/整理/导出里）
 * - 「已确认」页签可回看当时的选择；点「重新选择」解除屏蔽、分组回到未确认；
 * - 另有显式「移入系统回收站」物理删除（二次确认，进系统回收站）。
 */
export function registerM3Ipc(deps: M3Deps): void {
  const { duplicatesRepo, hashRunner, broadcast } = deps

  ipcMain.handle(IPC.DUP_SCAN, (): { taskId: number } => {
    // 若已有暂停中的哈希任务，先继续它，避免重复创建任务
    const cur = hashRunner.currentTaskId()
    if (cur != null && hashRunner.resumeTask(cur)) return { taskId: cur }
    // 先补算哈希（若无待处理哈希则直接进入分组）
    const taskId = hashRunner.startHash()
    return { taskId }
  })

  ipcMain.handle(
    IPC.DUP_LIST,
    (_e, kind: DupKind | 'all', offset = 0, limit = 50, status: DupStatusFilter = 'all') =>
      duplicatesRepo.list(kind ?? 'all', Math.max(0, offset), Math.min(2000, Math.max(1, limit)), status ?? 'all')
  )

  ipcMain.handle(IPC.DUP_GET, (_e, groupId: number) => duplicatesRepo.getGroup(groupId))

  ipcMain.handle(IPC.DUP_SET_KEEP, (_e, groupId: number, photoId: number) => {
    duplicatesRepo.setKeep(groupId, photoId)
    broadcast(EVENTS.LIBRARY_CHANGED, { reason: 'duplicates' })
    return true
  })

  ipcMain.handle(IPC.DUP_SET_STATUS, (_e, groupId: number, status: 'open' | 'resolved' | 'ignored') => {
    if (status === 'open') duplicatesRepo.reopenGroup(groupId)
    else duplicatesRepo.setGroupStatus(groupId, status)
    broadcast(EVENTS.LIBRARY_CHANGED, { reason: 'duplicates' })
    return true
  })

  // 确认保留：把组内非保留照片写入 excluded_at 屏蔽（不移动文件），分组 → resolved（已确认）
  ipcMain.handle(IPC.DUP_CONFIRM, (_e, groupId: number, keepPhotoId?: number | null): { excluded: number } => {
    const excluded = duplicatesRepo.confirmGroup(Number(groupId), keepPhotoId ?? null)
    broadcast(EVENTS.LIBRARY_CHANGED, { reason: 'duplicates' })
    broadcast(EVENTS.LIBRARY_CHANGED, { reason: 'photoUpdate' })
    return { excluded }
  })

  // 已确认 → 重新选择：解除该组所有照片的 excluded_at 屏蔽，分组回到未确认（保留项保持当前选择）
  ipcMain.handle(IPC.DUP_REOPEN, (_e, groupId: number): { restored: number } => {
    const restored = duplicatesRepo.reopenGroup(Number(groupId))
    broadcast(EVENTS.LIBRARY_CHANGED, { reason: 'duplicates' })
    broadcast(EVENTS.LIBRARY_CHANGED, { reason: 'photoUpdate' })
    return { restored }
  })

  // 单张解除屏蔽（「已确认」详情里恢复某张被屏蔽的照片；不改分组状态）
  ipcMain.handle(IPC.DUP_UNEXCLUDE, (_e, photoId: number): { restored: number } => {
    const restored = duplicatesRepo.unexcludePhoto(Number(photoId))
    broadcast(EVENTS.LIBRARY_CHANGED, { reason: 'duplicates' })
    broadcast(EVENTS.LIBRARY_CHANGED, { reason: 'photoUpdate' })
    return { restored }
  })

  // 显式物理删除（移入系统回收站，二次确认）：删除照片记录并从分组移除
  ipcMain.handle(IPC.DUP_TRASH, async (_e, photoIds: number[]): Promise<{ ok: number; failed: { photoId: number; error: string }[] }> => {
    const ids = [...new Set((photoIds ?? []).map(Number).filter((n) => Number.isFinite(n)))]
    const failed: { photoId: number; error: string }[] = []
    let ok = 0
    const getStmt = deps.db.prepare('SELECT id, abs_path AS absPath FROM photos WHERE id = ?')
    const doneIds: number[] = []
    for (const id of ids) {
      const row = getStmt.get(id) as { id: number; absPath: string } | undefined
      if (!row) {
        failed.push({ photoId: id, error: '照片记录不存在' })
        continue
      }
      try {
        if (fs.existsSync(row.absPath)) await shell.trashItem(row.absPath)
        ok++
        doneIds.push(id)
      } catch (err) {
        failed.push({ photoId: id, error: err instanceof Error ? err.message : String(err) })
      }
    }
    if (doneIds.length) {
      deps.db.transaction(() => {
        for (const id of doneIds) duplicatesRepo.removePhotoFromGroups(id, true)
      })()
    }
    broadcast(EVENTS.LIBRARY_CHANGED, { reason: 'duplicates' })
    broadcast(EVENTS.LIBRARY_CHANGED, { reason: 'photoUpdate' })
    return { ok, failed }
  })
}
