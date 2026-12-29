import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import type { AlbumInfo, TagInfo } from '@shared/types'
import type { SmartAlbumRule } from '@shared/smart-album'
import type { Api } from '../api'
import { errMessage, useAppStore } from './app'

const api = (): Api => (window as unknown as { api: Api }).api

/** 标签与相册的共享状态（侧栏、时间线、相册页共用） */
export const useLibraryStore = defineStore('library', () => {
  const tags = ref<TagInfo[]>([])
  const albums = ref<AlbumInfo[]>([])

  const manualAlbums = computed(() => albums.value.filter((a) => a.kind === 'manual'))
  const smartAlbums = computed(() => albums.value.filter((a) => a.kind === 'smart'))

  async function refreshTags(): Promise<void> {
    tags.value = await api().tags.list()
  }

  async function refreshAlbums(): Promise<void> {
    albums.value = await api().albums.list()
  }

  async function refreshAll(): Promise<void> {
    await Promise.all([refreshTags(), refreshAlbums()])
  }

  // ── 标签操作（返回结果，失败抛出给调用方 toast） ──
  async function createTag(name: string, color?: string | null): Promise<TagInfo> {
    const t = await api().tags.create(name, color ?? null)
    await refreshTags()
    return t
  }

  async function renameTag(id: number, name: string): Promise<void> {
    await api().tags.rename(id, name)
    await refreshTags()
  }

  async function removeTag(id: number): Promise<void> {
    await api().tags.remove(id)
    await refreshTags()
  }

  async function mergeTags(fromId: number, intoId: number): Promise<void> {
    if (fromId === intoId) return
    await api().tags.merge(fromId, intoId)
    await refreshTags()
  }

  async function addTagsToPhotos(photoIds: number[], tagIds: number[]): Promise<number> {
    let total = 0
    for (const tid of tagIds) total += await api().tags.addToPhotos(photoIds, tid)
    await refreshTags()
    return total
  }

  async function removeTagsFromPhotos(photoIds: number[], tagIds: number[]): Promise<number> {
    let total = 0
    for (const tid of tagIds) total += await api().tags.removeFromPhotos(photoIds, tid)
    await refreshTags()
    return total
  }

  // ── 相册操作 ──
  async function createManualAlbum(name: string): Promise<AlbumInfo> {
    const a = await api().albums.createManual(name)
    await refreshAlbums()
    return a
  }

  async function createSmartAlbum(name: string, rule: SmartAlbumRule): Promise<AlbumInfo> {
    const a = await api().albums.createSmart(name, rule)
    await refreshAlbums()
    return a
  }

  async function renameAlbum(id: number, name: string): Promise<void> {
    await api().albums.rename(id, name)
    await refreshAlbums()
  }

  async function updateAlbumRule(id: number, rule: SmartAlbumRule): Promise<void> {
    await api().albums.updateRule(id, rule)
    await refreshAlbums()
  }

  async function removeAlbum(id: number): Promise<void> {
    await api().albums.remove(id)
    await refreshAlbums()
  }

  async function addPhotosToAlbum(albumId: number, photoIds: number[]): Promise<number> {
    const n = await api().albums.addPhotos(albumId, photoIds)
    await refreshAlbums()
    return n
  }

  async function removePhotosFromAlbum(albumId: number, photoIds: number[]): Promise<number> {
    const n = await api().albums.removePhotos(albumId, photoIds)
    await refreshAlbums()
    return n
  }

  /** 带 toast 的封装：统一错误提示 */
  async function guarded<T>(fn: () => Promise<T>, okText?: string): Promise<T | undefined> {
    try {
      const r = await fn()
      if (okText) useAppStore().toast(okText)
      return r
    } catch (err) {
      useAppStore().toast(errMessage(err), 'error')
      return undefined
    }
  }

  return {
    tags,
    albums,
    manualAlbums,
    smartAlbums,
    refreshTags,
    refreshAlbums,
    refreshAll,
    createTag,
    renameTag,
    removeTag,
    mergeTags,
    addTagsToPhotos,
    removeTagsFromPhotos,
    createManualAlbum,
    createSmartAlbum,
    renameAlbum,
    updateAlbumRule,
    removeAlbum,
    addPhotosToAlbum,
    removePhotosFromAlbum,
    guarded
  }
})
