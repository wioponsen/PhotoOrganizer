<script setup lang="ts">
/**
 * 我的分类（M11）：与「智能分类」一样从左侧栏展开用户标签，点击标签在右侧直接显示该分类的照片；
 * 选中「全部」时显示用户标签云与管理面板（相册/标签）。用户标签在载入时与「我的分类」路由共享同一份路由 query.tagId。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import type { PhotoIndexItem } from '@shared/types'
import { errMessage, useAppStore } from '../stores/app'
import { useLibraryStore } from '../stores/library'
import { usePhotoStore } from '../stores/photos'
import type { Api } from '../api'
import AlbumsPanel from '../components/AlbumsPanel.vue'
import PhotoTile from '../components/PhotoTile.vue'
import PhotoViewer from '../components/PhotoViewer.vue'

const api = (window as unknown as { api: Api }).api
const app = useAppStore()
const lib = useLibraryStore()
const route = useRoute()
const router = useRouter()
const photoStore = usePhotoStore()

/** 只展示用户标签（source != 'ai'）；AI 标签在「智能分类」 */
const userTags = computed(() => lib.tags.filter((t) => t.source !== 'ai'))

const tagId = computed<number | null>(() => {
  const v = route.query.tagId
  if (v == null || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : null
})
const tagName = computed(() => (route.query.name ? String(route.query.name) : ''))
const currentTag = computed(() => (tagId.value != null ? userTags.value.find((t) => t.id === tagId.value) ?? null : null))

const photos = ref<PhotoIndexItem[]>([])
const loading = ref(false)
const viewerOpen = ref(false)
const selectedPhotoId = ref<number | null>(null)
/** 勾选的照片（用于批量从标签移除） */
const checkedIds = ref<Set<number>>(new Set())
const checkedCount = computed(() => checkedIds.value.size)
let lastAnchorIndex = -1

function setChecked(id: number, on: boolean): void {
  const next = new Set(checkedIds.value)
  if (on) next.add(id)
  else next.delete(id)
  checkedIds.value = next
}
function toggleChecked(id: number, ev?: { shiftKey?: boolean }): void {
  const idx = photos.value.findIndex((x) => x.id === id)
  if (ev?.shiftKey && lastAnchorIndex >= 0 && idx >= 0) {
    const [a, b] = lastAnchorIndex < idx ? [lastAnchorIndex, idx] : [idx, lastAnchorIndex]
    const next = new Set(checkedIds.value)
    for (let i = a; i <= b; i++) next.add(photos.value[i].id)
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
  for (const it of photos.value) next.add(it.id)
  checkedIds.value = next
}
function clearChecked(): void {
  checkedIds.value = new Set()
  lastAnchorIndex = -1
}
function onSelectTile(id: number, ev: MouseEvent): void {
  // 与时间线一致：按住 Ctrl/Shift 或已有勾选时点卡片切换勾选；否则只是选中
  if (ev.ctrlKey || ev.metaKey || ev.shiftKey || checkedCount.value > 0) {
    toggleChecked(id, ev)
    selectedPhotoId.value = id
    return
  }
  selectedPhotoId.value = id
}
async function removeCheckedFromTag(): Promise<void> {
  const ids = [...checkedIds.value]
  if (ids.length === 0 || tagId.value == null) return
  const tagNameText = currentTag.value?.name ?? tagName.value ?? '标签'
  try {
    const n = await lib.removeTagsFromPhotos(ids, [tagId.value])
    const idSet = new Set(ids)
    photos.value = photos.value.filter((p) => !idSet.has(p.id))
    clearChecked()
    app.toast(`已从标签「${tagNameText}」移除 ${n} 张照片`)
  } catch (err) {
    app.toast(errMessage(err), 'error')
  }
}
/** 打开查看器前的 photoStore 状态：关闭时恢复 */
let savedStore: {
  items: PhotoIndexItem[]
  total: number
  selectedId: number | null
  scope: typeof photoStore.scope
  maxPageReached: boolean
} | null = null

let offLib: (() => void) | null = null
let reloadTimer: number | null = null

async function loadPhotos(): Promise<void> {
  if (tagId.value == null) {
    photos.value = []
    return
  }
  loading.value = true
  try {
    const all: PhotoIndexItem[] = []
    let offset = 0
    for (let guard = 0; guard < 50; guard++) {
      const res = await api.photos.index({ tagId: tagId.value, sort: 'taken_desc' }, offset, 500)
      all.push(...res.items)
      if (res.items.length < 500 || all.length >= res.total) break
      offset = all.length
    }
    photos.value = all
  } catch (err) {
    app.toast(errMessage(err), 'error')
  } finally {
    loading.value = false
  }
}

function openTag(id: number, name: string): void {
  void router.push({ path: '/albums', query: { tagId: String(id), name } })
}
function backToAll(): void {
  void router.replace({ path: '/albums' })
}
function openPhoto(p: PhotoIndexItem): void {
  if (!savedStore) {
    savedStore = {
      items: [...photoStore.items],
      total: photoStore.total,
      selectedId: photoStore.selectedId,
      scope: { ...photoStore.scope },
      maxPageReached: photoStore.maxPageReached
    }
  }
  photoStore.items = photos.value
  photoStore.total = photos.value.length
  photoStore.maxPageReached = true
  photoStore.selectedId = p.id
  selectedPhotoId.value = p.id
  viewerOpen.value = true
}
function closeViewer(): void {
  viewerOpen.value = false
  selectedPhotoId.value = null
  photoStore.selectedId = null
  if (savedStore) {
    photoStore.items = savedStore.items
    photoStore.total = savedStore.total
    photoStore.selectedId = savedStore.selectedId
    photoStore.scope = savedStore.scope
    photoStore.maxPageReached = savedStore.maxPageReached
    savedStore = null
  } else {
    void photoStore.reload()
  }
}

function scheduleReload(): void {
  if (reloadTimer != null) return
  reloadTimer = window.setTimeout(() => {
    reloadTimer = null
    lib.refreshAll().catch(() => {})
    if (tagId.value != null) void loadPhotos()
  }, 400)
}

watch(tagId, () => {
  if (viewerOpen.value) closeViewer()
  clearChecked()
  void loadPhotos()
})

onMounted(async () => {
  await lib.refreshAll()
  await loadPhotos()
  offLib = api.events.onLibraryChanged((p) => {
    if (p.reason === 'tags' || p.reason === 'photoUpdate' || p.reason === 'albums') scheduleReload()
  })
})
onBeforeUnmount(() => {
  offLib?.()
  if (reloadTimer != null) clearTimeout(reloadTimer)
  if (viewerOpen.value) closeViewer()
})
</script>

<template>
  <section class="page scroll-y">
    <template v-if="tagId == null">
      <header class="page-head">
        <h1>我的分类</h1>
      </header>
      <AlbumsPanel />
    </template>

    <template v-else>
      <header class="page-head with-back">
        <button class="btn small" type="button" @click="backToAll">← 全部我的分类</button>
        <div>
          <h1>{{ currentTag?.name ?? tagName ?? '我的分类' }}</h1>
          <p class="muted">{{ photos.length }} 张照片 · 用户标签</p>
        </div>
      </header>
      <div v-if="loading" class="empty muted">正在加载…</div>
      <div v-else-if="photos.length === 0" class="empty muted">这个标签下还没有照片。</div>
      <template v-else>
        <div v-if="checkedCount > 0" class="batchbar" role="toolbar" aria-label="批量操作">
          <span class="batch-count">已选择 {{ checkedCount }} 张</span>
          <button class="btn small" @click="checkAllLoaded()">全选已加载</button>
          <button class="btn small" @click="clearChecked()">取消选择</button>
          <span class="batch-sep"></span>
          <button class="btn small danger" @click="removeCheckedFromTag">从标签「{{ currentTag?.name ?? tagName }}」移除</button>
        </div>
        <div class="photo-grid">
          <PhotoTile
            v-for="p in photos"
            :key="p.id"
            :photo="p"
            :size="170"
            :selected="viewerOpen && selectedPhotoId === p.id"
            :checked="checkedIds.has(p.id)"
            @select="(ev) => onSelectTile(p.id, ev)"
            @open="openPhoto(p)"
            @toggle-check="(ev) => toggleChecked(p.id, ev)"
          />
        </div>
      </template>
    </template>

    <PhotoViewer v-if="viewerOpen" @close="closeViewer" />
  </section>
</template>

<style scoped>
.page {
  height: 100%;
  padding: 28px 32px 48px;
  max-width: none;
  width: 100%;
  margin: 0 auto;
}
.page-head h1 {
  font-size: 22px;
  font-weight: 600;
  margin: 0 0 6px;
}
.page-head p {
  margin: 0 0 12px;
  font-size: 13px;
  line-height: 1.6;
}
.page-head.with-back {
  display: flex;
  align-items: flex-start;
  gap: 12px;
}
.empty {
  padding: 16px 0 4px;
  font-size: 13px;
}
.batchbar {
  position: sticky;
  top: 0;
  z-index: 5;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  margin-bottom: 10px;
  background: #23242a;
  color: #f1f1f3;
  border-radius: 10px;
  box-shadow: 0 4px 18px rgba(0, 0, 0, 0.2);
  font-size: 12px;
  white-space: nowrap;
  flex-wrap: wrap;
}
.batchbar .btn {
  background: #33353d;
  border-color: #4a4c55;
  color: #f1f1f3;
}
.batchbar .btn:hover {
  background: #40434d;
}
.batchbar .btn.danger {
  color: #ff9b9b;
}
.batch-count {
  font-weight: 600;
  padding: 0 4px;
}
.batch-sep {
  width: 1px;
  height: 18px;
  background: #4a4c55;
  margin: 0 2px;
}
.photo-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(170px, 1fr));
  gap: 8px;
}
.photo-grid :deep(.tile) {
  width: 100% !important;
  height: auto !important;
  aspect-ratio: 1 / 1;
}
</style>
