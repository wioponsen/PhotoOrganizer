import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import type { PhotoIndexItem, PhotoQuery } from '@shared/types'
import type { Api } from '../api'
import { errMessage, useAppStore } from './app'

const api = (): Api => (window as unknown as { api: Api }).api
const PAGE_SIZE = 200

export interface PhotoGroup {
  key: string
  label: string
  items: PhotoIndexItem[]
}

function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

export function groupKeyAndLabel(ts: number | null): { key: string; label: string } {
  if (ts == null) return { key: 'unknown', label: '未知时间' }
  const d = new Date(ts * 1000)
  const y = d.getFullYear()
  const m = d.getMonth() + 1
  const day = d.getDate()
  return {
    key: `${y}-${pad(m)}-${pad(day)}`,
    label: `${y}年${m}月${day}日`
  }
}

/** 时间线视图当前的数据范围（由 TimelineView 的 props 决定） */
export interface ViewScope {
  title: string
  albumId?: number | null
  tagId?: number | null
  keyword?: string | null
}

export const usePhotoStore = defineStore('photos', () => {
  const items = ref<PhotoIndexItem[]>([])
  const total = ref(0)
  const loading = ref(false)
  const loadingMore = ref(false)
  const selectedId = ref<number | null>(null)
  const scope = ref<ViewScope>({ title: '全部照片' })
  const checkedIds = ref<Set<number>>(new Set())
  /** 当前列表已到末尾（如语义搜索结果这种固定列表，不再向服务端 loadMore） */
  const maxPageReached = ref(false)
  let requestSeq = 0
  let lastAnchorIndex = -1

  const groups = computed<PhotoGroup[]>(() => {
    // 语义搜索结果按相关度分数排序（不是按时间），同一日期的照片不会相邻；
    // 因此先按日期分组、再按日期从新到旧排序（组内顺序仍保持传入顺序，即 search 结果的分数顺序）
    const byKey = new Map<string, PhotoGroup>()
    for (const it of items.value) {
      const { key, label } = groupKeyAndLabel(it.takenAt)
      let cur = byKey.get(key)
      if (!cur) {
        cur = { key, label, items: [] }
        byKey.set(key, cur)
      }
      cur.items.push(it)
    }
    return [...byKey.values()].sort((a, b) => {
      // 'unknown' 放最后；其余 key 为 YYYY-MM-DD，字典序即时间序
      if (a.key === 'unknown') return 1
      if (b.key === 'unknown') return -1
      return b.key.localeCompare(a.key)
    })
  })

  const checkedCount = computed(() => checkedIds.value.size)

  function buildQuery(): PhotoQuery {
    const app = useAppStore()
    const s = scope.value
    if (s.albumId != null) return { albumId: s.albumId, sort: 'taken_desc' }
    if (s.tagId != null) return { tagId: s.tagId, sort: 'taken_desc' }
    return {
      sourceId: app.selectedSourceId,
      favoriteOnly: app.favoriteOnly,
      minRating: app.minRating || undefined,
      keyword: s.keyword ?? undefined,
      sort: 'taken_desc'
    }
  }

  async function reload(): Promise<void> {
    const seq = ++requestSeq
    loading.value = true
    try {
      const res = await api().photos.index(buildQuery(), 0, PAGE_SIZE)
      if (seq !== requestSeq) return
      items.value = res.items
      total.value = res.total
      maxPageReached.value = false
      lastAnchorIndex = -1
      if (selectedId.value != null && !res.items.some((x) => x.id === selectedId.value)) {
        selectedId.value = null
      }
      // 清理已不在结果中的勾选
      if (checkedIds.value.size > 0) {
        const present = new Set(res.items.map((x) => x.id))
        const next = new Set<number>()
        for (const id of checkedIds.value) if (present.has(id)) next.add(id)
        checkedIds.value = next
      }
    } catch (err) {
      useAppStore().toast('加载照片失败：' + errMessage(err), 'error')
    } finally {
      if (seq === requestSeq) loading.value = false
    }
  }

  async function loadMore(): Promise<void> {
    if (loading.value || loadingMore.value) return
    if (maxPageReached.value) return
    if (items.value.length >= total.value) return
    const seq = requestSeq
    loadingMore.value = true
    try {
      const res = await api().photos.index(buildQuery(), items.value.length, PAGE_SIZE)
      if (seq !== requestSeq) return
      items.value.push(...res.items)
      total.value = res.total
    } catch (err) {
      useAppStore().toast('加载更多失败：' + errMessage(err), 'error')
    } finally {
      loadingMore.value = false
    }
  }

  async function updateMeta(id: number, patch: { rating?: number; favorite?: boolean }): Promise<void> {
    const updated = await api().photos.update(id, patch)
    if (!updated) return
    const it = items.value.find((x) => x.id === id)
    if (it) {
      it.rating = updated.rating
      it.favorite = updated.favorite
    }
  }

  function select(id: number | null): void {
    selectedId.value = id
  }

  // ── 多选（点击 / Ctrl 切换 / Shift 范围） ──

  function setChecked(id: number, on: boolean): void {
    const next = new Set(checkedIds.value)
    if (on) next.add(id)
    else next.delete(id)
    checkedIds.value = next
  }

  function toggleChecked(id: number, ev?: { shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean }): void {
    const idx = items.value.findIndex((x) => x.id === id)
    if (ev?.shiftKey && lastAnchorIndex >= 0 && idx >= 0) {
      const [a, b] = lastAnchorIndex < idx ? [lastAnchorIndex, idx] : [idx, lastAnchorIndex]
      const next = new Set(checkedIds.value)
      for (let i = a; i <= b; i++) next.add(items.value[i].id)
      checkedIds.value = next
    } else {
      const next = new Set(checkedIds.value)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      checkedIds.value = next
    }
    lastAnchorIndex = idx
  }

  function checkAllLoaded(): void {
    const next = new Set(checkedIds.value)
    for (const it of items.value) next.add(it.id)
    checkedIds.value = next
  }

  function clearChecked(): void {
    checkedIds.value = new Set()
    lastAnchorIndex = -1
  }

  function setScope(s: ViewScope): void {
    scope.value = s
    selectedId.value = null
    clearChecked()
  }

  /** 批量修改评分/收藏，并同步本地列表 */
  async function batchUpdate(patch: { rating?: number; favorite?: boolean }, ids?: number[]): Promise<number> {
    const targetIds = ids ?? [...checkedIds.value]
    if (targetIds.length === 0) return 0
    const n = await api().photos.batchUpdate({ ids: targetIds, ...patch })
    const idSet = new Set(targetIds)
    for (const it of items.value) {
      if (!idSet.has(it.id)) continue
      if (patch.rating != null) it.rating = patch.rating
      if (patch.favorite != null) it.favorite = patch.favorite
    }
    return n
  }

  return {
    items,
    total,
    loading,
    loadingMore,
    selectedId,
    scope,
    checkedIds,
    checkedCount,
    maxPageReached,
    groups,
    reload,
    loadMore,
    updateMeta,
    select,
    setChecked,
    toggleChecked,
    checkAllLoaded,
    clearChecked,
    setScope,
    batchUpdate
  }
})
