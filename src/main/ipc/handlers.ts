import { app, dialog, ipcMain, shell } from 'electron'
import fs from 'node:fs'
import type { Db } from '../db/database'
import type { AppPaths } from '../paths'
import { IPC, EVENTS } from '../../shared/ipc'
import type {
  AboutInfo,
  AppInfo,
  ListResult,
  PhotoDetail,
  PhotoIndexItem,
  PhotoPatch,
  PhotoQuery,
  SourceInfo,
  TaskInfo
} from '../../shared/types'
import type { PhotosRepo } from '../db/repos/photos'
import type { SettingsRepo } from '../db/repos/settings'
import type { SourcesRepo } from '../db/repos/sources'
import type { TasksRepo } from '../db/repos/tasks'
import { normalizePath } from '../db/repos/sources'
import type { TaskManager } from '../services/task-manager'
import type { CacheService } from '../services/cache-service'
import { buildAboutInfo } from '../services/about-info'

export interface IpcDeps {
  db: Db
  paths: AppPaths
  settings: SettingsRepo
  sourcesRepo: SourcesRepo
  photosRepo: PhotosRepo
  tasksRepo: TasksRepo
  taskManager: TaskManager
  cache: CacheService
  broadcast: (channel: string, payload: unknown) => void
}

export function registerIpc(deps: IpcDeps): void {
  const { sourcesRepo, photosRepo, tasksRepo, taskManager, cache, broadcast } = deps

  // ── app ──
  ipcMain.handle(IPC.APP_INFO, (): AppInfo => ({
    version: app.getVersion(),
    dbPath: deps.paths.dbPath,
    cacheDir: deps.paths.cacheDir,
    thumbsDir: deps.paths.thumbsDir,
    previewsDir: deps.paths.previewsDir,
    logsDir: deps.paths.logsDir,
    photoCount: photosRepo.count()
  }))
  ipcMain.handle(IPC.APP_ABOUT, (): AboutInfo => buildAboutInfo(deps.paths.modelsRoot))

  // ── sources ──
  ipcMain.handle(IPC.SOURCE_LIST, (): SourceInfo[] => sourcesRepo.list())

  ipcMain.handle(IPC.SOURCE_PICK_DIRECTORY, async (): Promise<{ path: string | null; cancelled: boolean }> => {
    const res = await dialog.showOpenDialog({
      properties: ['openDirectory'],
      title: '选择照片文件夹'
    })
    if (res.canceled || res.filePaths.length === 0) return { path: null, cancelled: true }
    return { path: normalizePath(res.filePaths[0]), cancelled: false }
  })

  ipcMain.handle(IPC.SOURCE_ADD, async (_e, rawPath: string, alias?: string | null): Promise<SourceInfo> => {
    if (!rawPath || typeof rawPath !== 'string') throw new Error('路径不能为空')
    const p = normalizePath(rawPath)
    if (!fs.existsSync(p)) throw new Error('路径不存在：' + p)
    const st = fs.statSync(p)
    if (!st.isDirectory()) throw new Error('不是文件夹：' + p)
    if (sourcesRepo.findByPath(p)) throw new Error('该路径已添加：' + p)
    const id = sourcesRepo.add(p, alias)
    const info = sourcesRepo.get(id)!
    broadcast(EVENTS.LIBRARY_CHANGED, { reason: 'sources' })
    return info
  })

  ipcMain.handle(IPC.SOURCE_REMOVE, (_e, id: number): boolean => {
    sourcesRepo.remove(id)
    broadcast(EVENTS.LIBRARY_CHANGED, { reason: 'sources' })
    return true
  })

  ipcMain.handle(IPC.SOURCE_SET_ENABLED, (_e, id: number, enabled: boolean): boolean => {
    sourcesRepo.setEnabled(id, enabled)
    broadcast(EVENTS.LIBRARY_CHANGED, { reason: 'sources' })
    return true
  })

  ipcMain.handle(IPC.SOURCE_SCAN, (_e, id: number): TaskInfo | null => {
    return taskManager.startScan(id)
  })

  ipcMain.handle(
    IPC.SOURCE_RELOCATE,
    async (_e, id: number): Promise<SourceInfo> => {
      const res = await dialog.showOpenDialog({
        properties: ['openDirectory'],
        title: '重新定位照片文件夹'
      })
      if (res.canceled || res.filePaths.length === 0) throw new Error('已取消')
      if (sourcesRepo.findByPath(res.filePaths[0])) throw new Error('目标路径已被其他来源占用')
      sourcesRepo.setPath(id, res.filePaths[0])
      broadcast(EVENTS.LIBRARY_CHANGED, { reason: 'sources' })
      return sourcesRepo.get(id)!
    }
  )

  // ── photos ──
  ipcMain.handle(
    IPC.PHOTO_INDEX,
    (_e, query: PhotoQuery, offset = 0, limit = 200): ListResult<PhotoIndexItem> & { nextOffset: number } => {
      // 按 id 列表批量取（语义结果/分组照片）时允许更大的 limit，保证一次取全
      const cap = query?.ids?.length ? Math.max(2000, Math.min(10000, query.ids.length)) : 2000
      return photosRepo.index(query ?? {}, Math.max(0, offset), Math.min(cap, Math.max(1, limit)))
    }
  )

  ipcMain.handle(IPC.PHOTO_GET, (_e, id: number): PhotoDetail | null => photosRepo.getDetail(id))

  ipcMain.handle(IPC.PHOTO_UPDATE, (_e, id: number, patch: PhotoPatch): PhotoDetail | null => {
    const photo = photosRepo.updateMeta(id, patch ?? {})
    if (photo) broadcast(EVENTS.LIBRARY_CHANGED, { reason: 'photoUpdate', id })
    return photo
  })

  // ── cache ──
  ipcMain.handle(IPC.CACHE_STATS, () => cache.stats())
  ipcMain.handle(IPC.CACHE_CLEAR, async () => {
    const res = await cache.clear()
    broadcast(EVENTS.LIBRARY_CHANGED, { reason: 'cacheCleared' })
    return res
  })

  // ── tasks ──
  ipcMain.handle(IPC.TASK_LIST, (): TaskInfo[] => tasksRepo.list())
  ipcMain.handle(IPC.TASK_PAUSE, (_e, id: number) => taskManager.pause(id))
  ipcMain.handle(IPC.TASK_RESUME, (_e, id: number) => taskManager.resume(id))
  ipcMain.handle(IPC.TASK_CANCEL, (_e, id: number) => taskManager.cancel(id))

  // ── shell ──
  ipcMain.handle(IPC.SHELL_SHOW_ITEM, (_e, fullPath: string) => {
    if (fullPath && fs.existsSync(fullPath)) shell.showItemInFolder(fullPath)
  })
}

// ───────────────────────────── M2: tags / albums / smart / batch / search ─────────────────────────────

import type { AlbumsRepo } from '../db/repos/albums'
import type { TagsRepo } from '../db/repos/tags'
import type { TagInfo, AlbumInfo, TagBrief } from '../../shared/types'
import type { SmartAlbumRule } from '../../shared/smart-album'

export interface M2Deps extends IpcDeps {
  tagsRepo: TagsRepo
  albumsRepo: AlbumsRepo
}

export function registerM2Ipc(deps: M2Deps): void {
  const { tagsRepo, albumsRepo, photosRepo, broadcast } = deps

  // ── tags ──
  ipcMain.handle(IPC.TAG_LIST, (): TagInfo[] => tagsRepo.list())

  ipcMain.handle(IPC.TAG_CREATE, (_e, name: string, color?: string | null): TagInfo => {
    const t = tagsRepo.create(String(name ?? ''), color ?? null)
    broadcast(EVENTS.LIBRARY_CHANGED, { reason: 'tags' })
    return t
  })

  ipcMain.handle(IPC.TAG_RENAME, (_e, id: number, name: string): TagInfo => {
    const t = tagsRepo.rename(id, String(name ?? ''))
    broadcast(EVENTS.LIBRARY_CHANGED, { reason: 'tags' })
    return t
  })

  ipcMain.handle(IPC.TAG_REMOVE, (_e, id: number): boolean => {
    tagsRepo.remove(id)
    broadcast(EVENTS.LIBRARY_CHANGED, { reason: 'tags' })
    return true
  })

  ipcMain.handle(IPC.TAG_MERGE, (_e, fromId: number, intoId: number): boolean => {
    tagsRepo.merge(fromId, intoId)
    broadcast(EVENTS.LIBRARY_CHANGED, { reason: 'tags' })
    return true
  })

  ipcMain.handle(IPC.TAG_ADD_TO_PHOTOS, (_e, photoIds: number[], tagId: number): number => {
    const n = tagsRepo.addToPhotos(photoIds ?? [], tagId)
    if (n > 0) broadcast(EVENTS.LIBRARY_CHANGED, { reason: 'photoUpdate' })
    return n
  })

  ipcMain.handle(IPC.TAG_REMOVE_FROM_PHOTOS, (_e, photoIds: number[], tagId: number): number => {
    const n = tagsRepo.removeFromPhotos(photoIds ?? [], tagId)
    if (n > 0) broadcast(EVENTS.LIBRARY_CHANGED, { reason: 'photoUpdate' })
    return n
  })

  // ── albums ──
  ipcMain.handle(IPC.ALBUM_LIST, (): AlbumInfo[] => albumsRepo.list())

  ipcMain.handle(IPC.ALBUM_CREATE_MANUAL, (_e, name: string): AlbumInfo => {
    const a = albumsRepo.createManual(String(name ?? ''))
    broadcast(EVENTS.LIBRARY_CHANGED, { reason: 'albums' })
    return a
  })

  ipcMain.handle(IPC.ALBUM_CREATE_SMART, (_e, name: string, rule: SmartAlbumRule): AlbumInfo => {
    const a = albumsRepo.createSmart(String(name ?? ''), rule)
    broadcast(EVENTS.LIBRARY_CHANGED, { reason: 'albums' })
    return a
  })

  ipcMain.handle(IPC.ALBUM_RENAME, (_e, id: number, name: string): AlbumInfo => {
    const a = albumsRepo.rename(id, String(name ?? ''))
    broadcast(EVENTS.LIBRARY_CHANGED, { reason: 'albums' })
    return a
  })

  ipcMain.handle(IPC.ALBUM_UPDATE_RULE, (_e, id: number, rule: SmartAlbumRule): AlbumInfo => {
    const a = albumsRepo.updateRule(id, rule)
    broadcast(EVENTS.LIBRARY_CHANGED, { reason: 'albums' })
    return a
  })

  ipcMain.handle(IPC.ALBUM_REMOVE, (_e, id: number): boolean => {
    albumsRepo.remove(id)
    broadcast(EVENTS.LIBRARY_CHANGED, { reason: 'albums' })
    return true
  })

  ipcMain.handle(IPC.ALBUM_ADD_PHOTOS, (_e, albumId: number, photoIds: number[]): number => {
    const n = albumsRepo.addPhotos(albumId, photoIds ?? [])
    if (n > 0) broadcast(EVENTS.LIBRARY_CHANGED, { reason: 'albums' })
    return n
  })

  ipcMain.handle(IPC.ALBUM_REMOVE_PHOTOS, (_e, albumId: number, photoIds: number[]): number => {
    const n = albumsRepo.removePhotos(albumId, photoIds ?? [])
    if (n > 0) broadcast(EVENTS.LIBRARY_CHANGED, { reason: 'albums' })
    return n
  })

  // ── batch photo update ──
  ipcMain.handle(IPC.PHOTO_BATCH_UPDATE, (_e, patch): number => {
    const n = photosRepo.batchUpdate(patch ?? { ids: [] })
    if (n > 0) broadcast(EVENTS.LIBRARY_CHANGED, { reason: 'photoUpdate' })
    return n
  })

}
