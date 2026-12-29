import { contextBridge, ipcRenderer } from 'electron'
import { IPC, EVENTS } from '../shared/ipc'
import type {
  AboutInfo,
  AlbumInfo,
  AppInfo,
  BatchPhotoPatch,
  CacheStats,
  ListResult,
  PhotoDetail,
  PhotoIndexItem,
  PhotoPatch,
  PhotoQuery,
  SourceInfo,
  TagInfo,
  TaskInfo
} from '@shared/types'
import type { SmartAlbumRule } from '@shared/smart-album'
import type { PersonInfo } from '@shared/ai'
import type {
  OrganizeBatchInfo,
  OrganizePreview,
  OrganizeResult,
  OrganizeScope,
  OrganizeTemplate,
  OrganizeUndoResult
} from '@shared/organize'

function onEvent<T>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_e: unknown, payload: T) => cb(payload)
  ipcRenderer.on(channel, listener as never)
  return () => ipcRenderer.removeListener(channel, listener as never)
}

const api = {
  app: {
    info: (): Promise<AppInfo> => ipcRenderer.invoke(IPC.APP_INFO),
    about: (): Promise<AboutInfo> => ipcRenderer.invoke(IPC.APP_ABOUT)
  },
  sources: {
    list: (): Promise<SourceInfo[]> => ipcRenderer.invoke(IPC.SOURCE_LIST),
    pickDirectory: (): Promise<{ path: string | null; cancelled: boolean }> =>
      ipcRenderer.invoke(IPC.SOURCE_PICK_DIRECTORY),
    add: (path: string, alias?: string | null): Promise<SourceInfo> =>
      ipcRenderer.invoke(IPC.SOURCE_ADD, path, alias),
    remove: (id: number): Promise<boolean> => ipcRenderer.invoke(IPC.SOURCE_REMOVE, id),
    setEnabled: (id: number, enabled: boolean): Promise<boolean> =>
      ipcRenderer.invoke(IPC.SOURCE_SET_ENABLED, id, enabled),
    scan: (id: number): Promise<TaskInfo | null> => ipcRenderer.invoke(IPC.SOURCE_SCAN, id),
    relocate: (id: number): Promise<SourceInfo> => ipcRenderer.invoke(IPC.SOURCE_RELOCATE, id)
  },
  photos: {
    index: (query: PhotoQuery, offset = 0, limit = 200): Promise<ListResult<PhotoIndexItem> & { nextOffset: number }> =>
      ipcRenderer.invoke(IPC.PHOTO_INDEX, query, offset, limit),
    get: (id: number): Promise<PhotoDetail | null> => ipcRenderer.invoke(IPC.PHOTO_GET, id),
    update: (id: number, patch: PhotoPatch): Promise<PhotoDetail | null> =>
      ipcRenderer.invoke(IPC.PHOTO_UPDATE, id, patch),
    batchUpdate: (patch: BatchPhotoPatch): Promise<number> => ipcRenderer.invoke(IPC.PHOTO_BATCH_UPDATE, patch)
  },
  tags: {
    list: (): Promise<TagInfo[]> => ipcRenderer.invoke(IPC.TAG_LIST),
    create: (name: string, color?: string | null): Promise<TagInfo> =>
      ipcRenderer.invoke(IPC.TAG_CREATE, name, color ?? null),
    rename: (id: number, name: string): Promise<TagInfo> => ipcRenderer.invoke(IPC.TAG_RENAME, id, name),
    remove: (id: number): Promise<boolean> => ipcRenderer.invoke(IPC.TAG_REMOVE, id),
    merge: (fromId: number, intoId: number): Promise<boolean> => ipcRenderer.invoke(IPC.TAG_MERGE, fromId, intoId),
    addToPhotos: (photoIds: number[], tagId: number): Promise<number> =>
      ipcRenderer.invoke(IPC.TAG_ADD_TO_PHOTOS, photoIds, tagId),
    removeFromPhotos: (photoIds: number[], tagId: number): Promise<number> =>
      ipcRenderer.invoke(IPC.TAG_REMOVE_FROM_PHOTOS, photoIds, tagId)
  },
  albums: {
    list: (): Promise<AlbumInfo[]> => ipcRenderer.invoke(IPC.ALBUM_LIST),
    createManual: (name: string): Promise<AlbumInfo> => ipcRenderer.invoke(IPC.ALBUM_CREATE_MANUAL, name),
    createSmart: (name: string, rule: SmartAlbumRule): Promise<AlbumInfo> =>
      ipcRenderer.invoke(IPC.ALBUM_CREATE_SMART, name, rule),
    rename: (id: number, name: string): Promise<AlbumInfo> => ipcRenderer.invoke(IPC.ALBUM_RENAME, id, name),
    updateRule: (id: number, rule: SmartAlbumRule): Promise<AlbumInfo> =>
      ipcRenderer.invoke(IPC.ALBUM_UPDATE_RULE, id, rule),
    remove: (id: number): Promise<boolean> => ipcRenderer.invoke(IPC.ALBUM_REMOVE, id),
    addPhotos: (albumId: number, photoIds: number[]): Promise<number> =>
      ipcRenderer.invoke(IPC.ALBUM_ADD_PHOTOS, albumId, photoIds),
    removePhotos: (albumId: number, photoIds: number[]): Promise<number> =>
      ipcRenderer.invoke(IPC.ALBUM_REMOVE_PHOTOS, albumId, photoIds),
  },
  duplicates: {
    scan: (): Promise<{ taskId: number }> => ipcRenderer.invoke(IPC.DUP_SCAN),
    list: (kind: 'exact' | 'visual' | 'burst' | 'all', offset = 0, limit = 50, status: 'all' | 'resolved' | 'open' = 'all') =>
      ipcRenderer.invoke(IPC.DUP_LIST, kind, offset, limit, status),
    get: (groupId: number) => ipcRenderer.invoke(IPC.DUP_GET, groupId),
    setKeep: (groupId: number, photoId: number): Promise<boolean> =>
      ipcRenderer.invoke(IPC.DUP_SET_KEEP, groupId, photoId),
    setStatus: (groupId: number, status: 'open' | 'resolved' | 'ignored'): Promise<boolean> =>
      ipcRenderer.invoke(IPC.DUP_SET_STATUS, groupId, status),
    confirm: (groupId: number, keepPhotoId?: number | null): Promise<{ excluded: number }> =>
      ipcRenderer.invoke(IPC.DUP_CONFIRM, groupId, keepPhotoId ?? null),
    reopen: (groupId: number): Promise<{ restored: number }> => ipcRenderer.invoke(IPC.DUP_REOPEN, groupId),
    unexclude: (photoId: number): Promise<{ restored: number }> => ipcRenderer.invoke(IPC.DUP_UNEXCLUDE, photoId),
    trash: (photoIds: number[]): Promise<{ ok: number; failed: { photoId: number; error: string }[] }> =>
      ipcRenderer.invoke(IPC.DUP_TRASH, photoIds)
  },
  cache: {
    stats: (): Promise<CacheStats> => ipcRenderer.invoke(IPC.CACHE_STATS),
    clear: (): Promise<{ removedFiles: number }> => ipcRenderer.invoke(IPC.CACHE_CLEAR)
  },
  tasks: {
    list: (): Promise<TaskInfo[]> => ipcRenderer.invoke(IPC.TASK_LIST),
    pause: (id: number): Promise<void> => ipcRenderer.invoke(IPC.TASK_PAUSE, id),
    resume: (id: number): Promise<void> => ipcRenderer.invoke(IPC.TASK_RESUME, id),
    cancel: (id: number): Promise<void> => ipcRenderer.invoke(IPC.TASK_CANCEL, id)
  },
  shell: {
    showItem: (fullPath: string): Promise<void> => ipcRenderer.invoke(IPC.SHELL_SHOW_ITEM, fullPath),
  },
  ai: {
    status: () => ipcRenderer.invoke(IPC.AI_STATUS),
    downloadModel: (kind: 'semantic' | 'face' | 'pet' = 'semantic') => ipcRenderer.invoke(IPC.AI_DOWNLOAD_MODEL, kind),
    downloadConfig: () => ipcRenderer.invoke(IPC.AI_DOWNLOAD_CONFIG),
    setMirror: (mirror: string | null) => ipcRenderer.invoke(IPC.AI_SET_MIRROR, mirror),
    setGpu: (enabled: boolean) => ipcRenderer.invoke(IPC.AI_SET_GPU, enabled),
    semanticConfig: () => ipcRenderer.invoke(IPC.AI_SEMANTIC_CONFIG_GET),
    setSemanticConfig: (patch: unknown) => ipcRenderer.invoke(IPC.AI_SEMANTIC_CONFIG_SET, patch),
    startEmbed: (): Promise<{ taskId: number }> => ipcRenderer.invoke(IPC.AI_START_EMBED),
    semanticSearch: (query: string, limit?: number | null, sourceId?: number | null) =>
      ipcRenderer.invoke(IPC.AI_SEMANTIC_SEARCH, query, limit ?? null, sourceId ?? null),
    retagAll: () => ipcRenderer.invoke(IPC.AI_RETAG_ALL)
  },
  faces: {
    start: (photoIds?: number[] | null): Promise<{ taskId: number }> => ipcRenderer.invoke(IPC.FACE_START, photoIds ?? null),
    reset: (): Promise<boolean> => ipcRenderer.invoke(IPC.FACE_RESET),
    listPeople: (includeHidden = false): Promise<PersonInfo[]> => ipcRenderer.invoke(IPC.FACE_LIST_PEOPLE, includeHidden),
    personPhotos: (personId: number): Promise<{ photoId: number; faceId: number; score: number }[]> =>
      ipcRenderer.invoke(IPC.FACE_PERSON_PHOTOS, personId),
    renamePerson: (personId: number, name: string | null): Promise<boolean> =>
      ipcRenderer.invoke(IPC.FACE_RENAME_PERSON, personId, name),
    mergePeople: (fromId: number, intoId: number): Promise<number> => ipcRenderer.invoke(IPC.FACE_MERGE_PEOPLE, fromId, intoId),
    hidePerson: (personId: number, hidden: boolean): Promise<boolean> => ipcRenderer.invoke(IPC.FACE_HIDE_PERSON, personId, hidden),
    detachFace: (faceId: number): Promise<boolean> => ipcRenderer.invoke(IPC.FACE_DETACH_FACE, faceId),
    removePhotosFromGroup: (personId: number, photoIds: number[]): Promise<number> =>
      ipcRenderer.invoke(IPC.FACE_REMOVE_PHOTOS_FROM_GROUP, personId, photoIds)
  },
  pets: {
    start: (photoIds?: number[] | null): Promise<{ taskId: number }> => ipcRenderer.invoke(IPC.PET_START, photoIds ?? null),
    startSemantic: () => ipcRenderer.invoke(IPC.PET_SEMANTIC_START),
    reset: (): Promise<boolean> => ipcRenderer.invoke(IPC.PET_RESET),
    listGroups: (includeHidden = false): Promise<PersonInfo[]> => ipcRenderer.invoke(IPC.PET_LIST_GROUPS, includeHidden),
    groupPhotos: (groupId: number): Promise<{ photoId: number; itemId: number; score: number }[]> =>
      ipcRenderer.invoke(IPC.PET_GROUP_PHOTOS, groupId),
    renameGroup: (groupId: number, name: string | null): Promise<boolean> => ipcRenderer.invoke(IPC.PET_RENAME_GROUP, groupId, name),
    mergeGroups: (fromId: number, intoId: number): Promise<number> => ipcRenderer.invoke(IPC.PET_MERGE_GROUPS, fromId, intoId),
    hideGroup: (groupId: number, hidden: boolean): Promise<boolean> => ipcRenderer.invoke(IPC.PET_HIDE_GROUP, groupId, hidden),
    removeItem: (petId: number): Promise<boolean> => ipcRenderer.invoke(IPC.PET_REMOVE_ITEM, petId),
    removePhotosFromGroup: (groupId: number, photoIds: number[]): Promise<number> =>
      ipcRenderer.invoke(IPC.PET_REMOVE_PHOTOS_FROM_GROUP, groupId, photoIds)
  },
  organizer: {
    pickTarget: (): Promise<{ path: string | null; cancelled: boolean }> => ipcRenderer.invoke(IPC.ORG_PICK_TARGET),
    preview: (scope: OrganizeScope, tpl: OrganizeTemplate): Promise<OrganizePreview> =>
      ipcRenderer.invoke(IPC.ORG_PREVIEW, scope, tpl),
    execute: (scope: OrganizeScope, tpl: OrganizeTemplate, confirmed: boolean): Promise<OrganizeResult> =>
      ipcRenderer.invoke(IPC.ORG_EXECUTE, scope, tpl, confirmed),
    undo: (batchId: string): Promise<OrganizeUndoResult> => ipcRenderer.invoke(IPC.ORG_UNDO, batchId),
    history: (): Promise<OrganizeBatchInfo[]> => ipcRenderer.invoke(IPC.ORG_HISTORY)
  },
  exporter: {
    pickTarget: (): Promise<{ path: string | null; cancelled: boolean }> => ipcRenderer.invoke(IPC.EXPORT_PICK_TARGET),
    run: (opts: {
      query: PhotoQuery
      targetDir: string
      dirTemplate?: string
      fileTemplate?: string
    }): Promise<{ ok: number; failed: { photoId: number; file: string; error: string }[]; targetDir: string; renamed: number }> =>
      ipcRenderer.invoke(IPC.EXPORT_RUN, opts)
  },
  events: {
    onTaskUpdate: (cb: (t: TaskInfo) => void) => onEvent(EVENTS.TASK_UPDATE, cb),
    onLibraryChanged: (cb: (p: { reason: string; id?: number }) => void) =>
      onEvent(EVENTS.LIBRARY_CHANGED, cb),
    onModelProgress: (cb: (p: { file: string; got: number; total: number; index: number; count: number }) => void) =>
      onEvent(EVENTS.MODEL_PROGRESS, cb)
  }
}

export type Api = typeof api

contextBridge.exposeInMainWorld('api', api)
