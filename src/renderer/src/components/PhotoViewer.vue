<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { PhotoDetail } from '@shared/types'
import { useAppStore } from '../stores/app'
import { useLibraryStore } from '../stores/library'
import { usePhotoStore } from '../stores/photos'

const emit = defineEmits<{ (e: 'close'): void }>()

const api = (window as unknown as { api: import('../api').Api }).api
const store = usePhotoStore()
const app = useAppStore()
const lib = useLibraryStore()

const detail = ref<PhotoDetail | null>(null)
const detailLoading = ref(false)
const zoom = ref(1)
const rotation = ref(0)
const panX = ref(0)
const panY = ref(0)
const panning = ref(false)
let panStart = { x: 0, y: 0, px: 0, py: 0 }

const showInfo = ref(true)
const tagInput = ref('')
const tagBusy = ref(false)

const index = computed(() => store.items.findIndex((x) => x.id === store.selectedId))
const current = computed(() => (index.value >= 0 ? store.items[index.value] : null))
const previewSrc = computed(() => (current.value ? `photo://preview/${current.value.id}` : ''))

/** 详情加载前先用列表项自带的标签，避免切换照片时标签区闪空 */
const photoTags = computed(() => detail.value?.tags ?? current.value?.tags ?? [])
/** 用户标签（新增标签时只匹配用户标签） */
const userTags = computed(() => lib.tags.filter((t) => t.source !== 'ai'))
const suggestions = computed(() => {
  const kw = tagInput.value.trim().toLowerCase()
  const used = new Set(photoTags.value.map((t) => t.id))
  return userTags.value
    .filter((t) => !used.has(t.id) && (!kw || t.name.toLowerCase().includes(kw)))
    .slice(0, 8)
})

function resetTransform(): void {
  zoom.value = 1
  rotation.value = 0
  panX.value = 0
  panY.value = 0
}

async function loadDetail(id: number | null): Promise<void> {
  detail.value = null
  if (id == null) return
  detailLoading.value = true
  try {
    const d = await api.photos.get(id)
    detail.value = d
    // 详情里的标签是权威值：回写到列表项，网格卡片与查看器保持一致（增删标签后立即刷新）
    if (d) {
      const it = store.items.find((x) => x.id === id)
      if (it) it.tags = d.tags
    }
  } finally {
    detailLoading.value = false
  }
}

watch(
  () => store.selectedId,
  (id) => {
    resetTransform()
    tagInput.value = ''
    void loadDetail(id)
  },
  { immediate: true }
)

async function addTag(name: string): Promise<void> {
  const clean = name.trim()
  if (!clean || !current.value || tagBusy.value) return
  tagBusy.value = true
  try {
    const tag = await lib.createTag(clean)
    await lib.addTagsToPhotos([current.value.id], [tag.id])
    tagInput.value = ''
    await loadDetail(current.value.id)
  } catch (err) {
    app.toast(err instanceof Error ? err.message : String(err), 'error')
  } finally {
    tagBusy.value = false
  }
}

async function removeTag(tagId: number): Promise<void> {
  if (!current.value) return
  try {
    await lib.removeTagsFromPhotos([current.value.id], [tagId])
    await loadDetail(current.value.id)
  } catch (err) {
    app.toast(err instanceof Error ? err.message : String(err), 'error')
  }
}

function go(delta: number): void {
  const i = index.value
  if (i < 0) return
  const next = i + delta
  if (next < 0 || next >= store.items.length) return
  store.select(store.items[next].id)
  if (next > store.items.length - 20) void store.loadMore()
}

function onWheel(e: WheelEvent): void {
  e.preventDefault()
  const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15
  zoom.value = Math.min(8, Math.max(0.2, zoom.value * factor))
}

function onMouseDown(e: MouseEvent): void {
  if (zoom.value <= 1) return
  panning.value = true
  panStart = { x: e.clientX, y: e.clientY, px: panX.value, py: panY.value }
}
function onMouseMove(e: MouseEvent): void {
  if (!panning.value) return
  panX.value = panStart.px + (e.clientX - panStart.x)
  panY.value = panStart.py + (e.clientY - panStart.y)
}
function onMouseUp(): void {
  panning.value = false
}

function onKey(e: KeyboardEvent): void {
  const t = e.target as HTMLElement | null
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) return
  if (e.key === 'Escape') emit('close')
  else if (e.key === 'ArrowLeft') go(-1)
  else if (e.key === 'ArrowRight') go(1)
  else if (e.key === '0') {
    if (current.value) void store.updateMeta(current.value.id, { rating: 0 })
  } else if (e.key >= '1' && e.key <= '5') {
    if (current.value) void store.updateMeta(current.value.id, { rating: Number(e.key) })
  } else if (e.key === 'f' || e.key === 'F') {
    if (current.value) void store.updateMeta(current.value.id, { favorite: !current.value.favorite })
  } else if (e.key === 'i' || e.key === 'I') {
    showInfo.value = !showInfo.value
  } else if (e.key === '+' || e.key === '=') {
    zoom.value = Math.min(8, zoom.value * 1.25)
  } else if (e.key === '-') {
    zoom.value = Math.max(0.2, zoom.value / 1.25)
  } else if (e.key === 'r' || e.key === 'R') {
    rotation.value = (rotation.value + 90) % 360
  }
}

async function toggleFav(): Promise<void> {
  if (!current.value) return
  await store.updateMeta(current.value.id, { favorite: !current.value.favorite })
}
async function setRating(n: number): Promise<void> {
  if (!current.value) return
  await store.updateMeta(current.value.id, { rating: current.value.rating === n ? 0 : n })
}

function fmtSize(bytes: number | null): string {
  if (bytes == null) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}
function fmtDate(ts: number | null): string {
  if (ts == null) return '—'
  const d = new Date(ts * 1000)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}
const camSummary = computed(() => {
  const d = detail.value
  if (!d) return '—'
  const parts = [
    d.cameraModel ?? d.cameraMake,
    d.lens,
    d.focalLength ? `${d.focalLength}mm` : null,
    d.aperture ? `f/${d.aperture}` : null,
    d.iso ? `ISO ${d.iso}` : null,
    d.exposureTime
  ].filter(Boolean)
  return parts.length ? parts.join(' · ') : '—'
})

function sourceLabel(id: number): string {
  const s = app.sources.find((x) => x.id === id)
  return s ? s.alias || s.path : `#${id}`
}

async function showInFolder(): Promise<void> {
  if (!detail.value) return
  try {
    await api.shell.showItem(detail.value.absPath)
  } catch {
    /* ignore */
  }
}

onMounted(() => {
  window.addEventListener('keydown', onKey)
  window.addEventListener('mousemove', onMouseMove)
  window.addEventListener('mouseup', onMouseUp)
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKey)
  window.removeEventListener('mousemove', onMouseMove)
  window.removeEventListener('mouseup', onMouseUp)
})
</script>

<template>
  <div class="viewer-backdrop" role="dialog" aria-modal="true" aria-label="照片查看器" @click.self="emit('close')">
    <div class="viewer-top">
      <div class="viewer-title">
        <span class="name">{{ current?.fileName ?? '无照片' }}</span>
        <span class="pos muted">{{ index >= 0 ? `${index + 1} / ${store.items.length}` : '' }}</span>
      </div>
      <div class="viewer-controls">
        <button class="vbtn" title="收藏 (F)" :class="{ on: current?.favorite }" @click="toggleFav">♥</button>
        <span class="vstars" role="group" aria-label="评分">
          <button
            v-for="n in 5"
            :key="n"
            class="vstar"
            :class="{ on: current && n <= current.rating }"
            :title="`${n} 星`"
            @click="setRating(n)"
          >
            ★
          </button>
        </span>
        <span class="vsep"></span>
        <button class="vbtn" title="缩小 (-)" @click="zoom = Math.max(0.2, zoom / 1.25)">−</button>
        <span class="zoom-label">{{ Math.round(zoom * 100) }}%</span>
        <button class="vbtn" title="放大 (+)" @click="zoom = Math.min(8, zoom * 1.25)">＋</button>
        <button class="vbtn" title="旋转 (R)" @click="rotation = (rotation + 90) % 360">⟳</button>
        <button class="vbtn" title="原始比例 (双击图片)" @click="resetTransform">1:1</button>
        <span class="vsep"></span>
        <button class="vbtn" title="信息面板 (I)" :class="{ on: showInfo }" @click="showInfo = !showInfo">ⓘ</button>
        <button class="vbtn" title="在文件夹中显示" @click="showInFolder">▣</button>
        <button class="vbtn close" title="关闭 (Esc)" @click="emit('close')">✕</button>
      </div>
    </div>

    <div class="viewer-body">
      <div class="stage" :class="{ panning }" @wheel="onWheel" @mousedown="onMouseDown" @dblclick="zoom === 1 ? (zoom = 2) : resetTransform()">
        <button class="nav prev" title="上一张 (←)" :disabled="index <= 0" @click.stop="go(-1)">‹</button>
        <img
          v-if="current"
          :key="current.id"
          class="photo"
          :src="previewSrc"
          :alt="current.fileName"
          draggable="false"
          :style="{ transform: `translate(${panX}px, ${panY}px) scale(${zoom}) rotate(${rotation}deg)` }"
        />
        <button class="nav next" title="下一张 (→)" :disabled="index >= store.items.length - 1" @click.stop="go(1)">›</button>
      </div>

      <aside v-if="showInfo" class="info scroll-y">
        <h2>信息</h2>
        <div v-if="detailLoading" class="muted">加载中…</div>
        <template v-else-if="detail">
          <dl>
            <dt>拍摄时间</dt>
            <dd>
              {{ fmtDate(detail.takenAt) }}
              <span v-if="detail.takenAtSource && detail.takenAtSource !== 'exif'" class="muted tag-src">
                {{ detail.takenAtSource === 'filename' ? '来自文件名' : '来自文件时间' }}
              </span>
            </dd>
            <dt>尺寸</dt>
            <dd>{{ detail.width && detail.height ? `${detail.width} × ${detail.height}` : '—' }}</dd>
            <dt>相机</dt>
            <dd>{{ camSummary }}</dd>
            <dt>地点</dt>
            <dd>
              <template v-if="detail.gpsLat != null && detail.gpsLon != null">
                {{ detail.gpsLat.toFixed(5) }}, {{ detail.gpsLon.toFixed(5) }}
              </template>
              <template v-else>—</template>
            </dd>
            <dt>文件大小</dt>
            <dd>{{ fmtSize(detail.sizeBytes) }}</dd>
            <dt>格式</dt>
            <dd>{{ detail.ext.toUpperCase() }}</dd>
            <dt>来源</dt>
            <dd class="break">{{ sourceLabel(detail.sourceId) }}</dd>
            <dt>相对路径</dt>
            <dd class="break">{{ detail.relPath }}</dd>
            <dt>EXIF</dt>
            <dd>{{ detail.hasExif ? '有' : '无' }}</dd>
          </dl>

          <div class="tags-section">
            <h3>标签</h3>
            <div class="tag-list">
              <span v-for="t in photoTags" :key="t.id" class="tag-pill">
                <span class="tag-dot" :style="{ background: t.color ?? '#8a8a85' }"></span>
                <span>{{ t.name }}</span>
                <button class="tag-x" :title="`移除标签「${t.name}」`" @click="removeTag(t.id)">×</button>
              </span>
              <span v-if="photoTags.length === 0" class="muted no-tags">暂无标签</span>
            </div>
            <div class="tag-add">
              <input
                v-model="tagInput"
                type="text"
                placeholder="输入标签名，回车添加…"
                aria-label="添加标签"
                @keydown.enter.prevent="addTag(tagInput)"
              />
              <button class="btn small" :disabled="!tagInput.trim() || tagBusy" @click="addTag(tagInput)">添加</button>
            </div>
            <div v-if="suggestions.length && tagInput.trim()" class="tag-suggest">
              <button v-for="t in suggestions" :key="t.id" class="suggest-item" @click="addTag(t.name)">
                {{ t.name }}
              </button>
            </div>
          </div>
        </template>
        <div v-else class="muted">未找到照片信息</div>
        <p class="hint muted">快捷键：← → 切换 · 1–5 评分 · F 收藏 · R 旋转 · I 面板 · Esc 关闭</p>
      </aside>
    </div>
  </div>
</template>

<style scoped>
.viewer-backdrop {
  position: fixed;
  inset: 0;
  z-index: 100;
  background: #111113;
  color: #e9e9ea;
  display: flex;
  flex-direction: column;
}
.viewer-top {
  height: 48px;
  flex: 0 0 48px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 14px;
  border-bottom: 1px solid #2a2a2e;
  background: #18181b;
}
.viewer-title {
  display: flex;
  align-items: baseline;
  gap: 10px;
  min-width: 0;
}
.viewer-title .name {
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 480px;
}
.viewer-title .muted {
  color: #8b8b90;
  font-size: 12px;
}
.viewer-controls {
  display: flex;
  align-items: center;
  gap: 4px;
}
.vbtn {
  border: none;
  background: transparent;
  color: #d6d6d8;
  height: 30px;
  min-width: 30px;
  border-radius: 6px;
  font-size: 15px;
  padding: 0 6px;
}
.vbtn:hover {
  background: #2a2a2e;
}
.vbtn.on {
  color: #f07a9a;
}
.vbtn.close:hover {
  background: #a32d2d;
  color: #fff;
}
.vstars {
  display: inline-flex;
}
.vstar {
  border: none;
  background: transparent;
  color: #5a5a5f;
  font-size: 16px;
  padding: 0 1px;
}
.vstar.on {
  color: #f5c542;
}
.vsep {
  width: 1px;
  height: 20px;
  background: #333338;
  margin: 0 6px;
}
.zoom-label {
  font-size: 12px;
  min-width: 44px;
  text-align: center;
  color: #b5b5b8;
  font-variant-numeric: tabular-nums;
}
.viewer-body {
  flex: 1;
  min-height: 0;
  display: flex;
}
.stage {
  flex: 1;
  min-width: 0;
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  cursor: grab;
}
.stage.panning {
  cursor: grabbing;
}
.photo {
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
  transition: transform 0.12s ease;
  user-select: none;
}
.nav {
  position: absolute;
  top: 50%;
  transform: translateY(-50%);
  width: 44px;
  height: 64px;
  border: none;
  border-radius: 8px;
  background: rgba(24, 24, 27, 0.55);
  color: #fff;
  font-size: 34px;
  line-height: 1;
  z-index: 2;
}
.nav:hover:not(:disabled) {
  background: rgba(24, 24, 27, 0.85);
}
.nav:disabled {
  opacity: 0.2;
  cursor: default;
}
.nav.prev {
  left: 12px;
}
.nav.next {
  right: 12px;
}
.info {
  width: 290px;
  flex: 0 0 290px;
  border-left: 1px solid #2a2a2e;
  padding: 14px 16px;
  background: #18181b;
  font-size: 13px;
}
.info h2 {
  font-size: 14px;
  font-weight: 600;
  margin: 0 0 10px;
}
.info dl {
  margin: 0;
  display: grid;
  grid-template-columns: 76px 1fr;
  row-gap: 8px;
  column-gap: 8px;
}
.info dt {
  color: #8b8b90;
}
.info dd {
  margin: 0;
  color: #e4e4e6;
}
.info dd.break {
  word-break: break-all;
}
.tag-src {
  font-size: 11px;
  background: #2a2a2e;
  padding: 1px 5px;
  border-radius: 4px;
  margin-left: 4px;
}
.tags-section {
  margin-top: 16px;
  padding-top: 12px;
  border-top: 1px solid #2a2a2e;
}
.tags-section h3 {
  font-size: 13px;
  font-weight: 600;
  margin: 0 0 8px;
}
.tag-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 8px;
}
.tag-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  background: #2a2a2e;
  border-radius: 999px;
  padding: 2px 4px 2px 8px;
  font-size: 12px;
}
.tag-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  display: inline-block;
  flex: 0 0 8px;
}
.tag-x {
  border: none;
  background: transparent;
  color: #9a9aa0;
  font-size: 13px;
  line-height: 1;
  padding: 0 3px;
  border-radius: 50%;
}
.tag-x:hover {
  background: #44444a;
  color: #fff;
}
.no-tags {
  font-size: 12px;
}
.tag-add {
  display: flex;
  gap: 6px;
}
.tag-add input {
  flex: 1;
  min-width: 0;
  height: 28px;
  background: #1d1d20;
  border-color: #3a3a40;
  color: #e9e9ea;
  font-size: 12px;
}
.tag-add .btn {
  background: #2a2a2e;
  border-color: #3a3a40;
  color: #e9e9ea;
}
.tag-suggest {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 6px;
}
.suggest-item {
  border: 1px solid #3a3a40;
  background: transparent;
  color: #c9c9cd;
  border-radius: 999px;
  padding: 2px 8px;
  font-size: 12px;
}
.suggest-item:hover {
  background: #2a2a2e;
}
.hint {
  margin-top: 18px;
  font-size: 12px;
  line-height: 1.7;
  color: #6f6f74;
}
</style>
