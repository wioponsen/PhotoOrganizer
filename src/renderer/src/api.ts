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
import type { DupGroupDetail, DupScanResult } from '@shared/duplicates'
import type { AiDownloadConfig, AiDownloadProgress, AiStatus, PersonInfo, PetSemanticStartResult, SemanticConfig } from '@shared/ai'
import type {
  OrganizeBatchInfo,
  OrganizePreview,
  OrganizeResult,
  OrganizeScope,
  OrganizeTemplate,
  OrganizeUndoResult
} from '@shared/organize'

/** 渲染层对 preload 暴露 API 的类型声明（避免跨配置 import 主进程文件） */
export interface Api {
  app: { info(): Promise<AppInfo>; about(): Promise<AboutInfo> }
  sources: {
    list(): Promise<SourceInfo[]>
    pickDirectory(): Promise<{ path: string | null; cancelled: boolean }>
    add(path: string, alias?: string | null): Promise<SourceInfo>
    remove(id: number): Promise<boolean>
    setEnabled(id: number, enabled: boolean): Promise<boolean>
    scan(id: number): Promise<TaskInfo | null>
    relocate(id: number): Promise<SourceInfo>
  }
  photos: {
    index(query: PhotoQuery, offset?: number, limit?: number): Promise<ListResult<PhotoIndexItem> & { nextOffset: number }>
    get(id: number): Promise<PhotoDetail | null>
    update(id: number, patch: PhotoPatch): Promise<PhotoDetail | null>
    batchUpdate(patch: BatchPhotoPatch): Promise<number>
  }
  tags: {
    list(): Promise<TagInfo[]>
    create(name: string, color?: string | null): Promise<TagInfo>
    rename(id: number, name: string): Promise<TagInfo>
    remove(id: number): Promise<boolean>
    merge(fromId: number, intoId: number): Promise<boolean>
    addToPhotos(photoIds: number[], tagId: number): Promise<number>
    removeFromPhotos(photoIds: number[], tagId: number): Promise<number>
  }
  albums: {
    list(): Promise<AlbumInfo[]>
    createManual(name: string): Promise<AlbumInfo>
    createSmart(name: string, rule: SmartAlbumRule): Promise<AlbumInfo>
    rename(id: number, name: string): Promise<AlbumInfo>
    updateRule(id: number, rule: SmartAlbumRule): Promise<AlbumInfo>
    remove(id: number): Promise<boolean>
    addPhotos(albumId: number, photoIds: number[]): Promise<number>
    removePhotos(albumId: number, photoIds: number[]): Promise<number>
  }
  duplicates: {
    scan(): Promise<{ taskId: number }>
    list(kind: 'exact' | 'visual' | 'burst' | 'all', offset?: number, limit?: number, status?: 'all' | 'resolved' | 'open'): Promise<DupScanResult>
    get(groupId: number): Promise<DupGroupDetail | null>
    setKeep(groupId: number, photoId: number): Promise<boolean>
    setStatus(groupId: number, status: 'open' | 'resolved' | 'ignored'): Promise<boolean>
    confirm(groupId: number, keepPhotoId?: number | null): Promise<{ excluded: number }>
    reopen(groupId: number): Promise<{ restored: number }>
    unexclude(photoId: number): Promise<{ restored: number }>
    trash(photoIds: number[]): Promise<{ ok: number; failed: { photoId: number; error: string }[] }>
  }
  ai: {
    status(): Promise<AiStatus>
    downloadModel(kind?: 'semantic' | 'face' | 'pet'): Promise<AiStatus>
    downloadConfig(): Promise<AiDownloadConfig>
    setMirror(mirror: string | null): Promise<AiDownloadConfig>
    setGpu(enabled: boolean): Promise<AiDownloadConfig>
    semanticConfig(): Promise<SemanticConfig>
    setSemanticConfig(patch: Partial<SemanticConfig>): Promise<SemanticConfig>
    startEmbed(): Promise<{ taskId: number }>
    semanticSearch(query: string, limit?: number | null, sourceId?: number | null): Promise<{ id: number; score: number }[]>
    retagAll(): Promise<{ tagged: number; failed: number }>
  }
  faces: {
    start(photoIds?: number[] | null): Promise<{ taskId: number }>
    reset(): Promise<boolean>
    listPeople(includeHidden?: boolean): Promise<PersonInfo[]>
    personPhotos(personId: number): Promise<{ photoId: number; faceId: number; score: number }[]>
    renamePerson(personId: number, name: string | null): Promise<boolean>
    mergePeople(fromId: number, intoId: number): Promise<number>
    hidePerson(personId: number, hidden: boolean): Promise<boolean>
    detachFace(faceId: number): Promise<boolean>
    removePhotosFromGroup(personId: number, photoIds: number[]): Promise<number>
  }
  pets: {
    start(photoIds?: number[] | null): Promise<{ taskId: number }>
    startSemantic(): Promise<PetSemanticStartResult>
    reset(): Promise<boolean>
    listGroups(includeHidden?: boolean): Promise<PersonInfo[]>
    groupPhotos(groupId: number): Promise<{ photoId: number; itemId: number; score: number }[]>
    renameGroup(groupId: number, name: string | null): Promise<boolean>
    mergeGroups(fromId: number, intoId: number): Promise<number>
    hideGroup(groupId: number, hidden: boolean): Promise<boolean>
    removeItem(petId: number): Promise<boolean>
    removePhotosFromGroup(groupId: number, photoIds: number[]): Promise<number>
  }
  cache: {
    stats(): Promise<CacheStats>
    clear(): Promise<{ removedFiles: number }>
  }
  tasks: {
    list(): Promise<TaskInfo[]>
    pause(id: number): Promise<void>
    resume(id: number): Promise<void>
    cancel(id: number): Promise<void>
  }
  shell: {
    showItem(fullPath: string): Promise<void>
  }
  organizer: {
    pickTarget(): Promise<{ path: string | null; cancelled: boolean }>
    preview(scope: OrganizeScope, tpl: OrganizeTemplate, limit?: number): Promise<OrganizePreview>
    execute(scope: OrganizeScope, tpl: OrganizeTemplate, confirmed: boolean): Promise<OrganizeResult>
    undo(batchId: string): Promise<OrganizeUndoResult>
    history(): Promise<OrganizeBatchInfo[]>
  }
  exporter: {
    pickTarget(): Promise<{ path: string | null; cancelled: boolean }>
    run(opts: {
      query: PhotoQuery
      targetDir: string
      dirTemplate?: string
      fileTemplate?: string
    }): Promise<{ ok: number; failed: { photoId: number; file: string; error: string }[]; targetDir: string; renamed: number }>
  }
  events: {
    onTaskUpdate(cb: (t: TaskInfo) => void): () => void
    onLibraryChanged(cb: (p: { reason: string; id?: number }) => void): () => void
    onModelProgress(cb: (p: AiDownloadProgress) => void): () => void
  }
}
