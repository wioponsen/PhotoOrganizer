<script setup lang="ts">
/**
 * 智能分类：展示系统自动识别的 AI 标签；点击某个标签 → 在右侧以相册（时间线）形式显示该类型的照片。
 * 左侧栏「智能分类」展开后的每一项（AI 标签）指向 /categories?tagId=<id>&name=<name>。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import type { AiStatus } from '@shared/ai'
import type { PhotoIndexItem } from '@shared/types'
import { errMessage, useAppStore } from '../stores/app'
import { useLibraryStore } from '../stores/library'
import { usePhotoStore } from '../stores/photos'
import type { Api } from '../api'
import PhotoTile from '../components/PhotoTile.vue'
import PhotoViewer from '../components/PhotoViewer.vue'

const api = (window as unknown as { api: Api }).api
const app = useAppStore()
const lib = useLibraryStore()
const route = useRoute()
const router = useRouter()
const photoStore = usePhotoStore()

const status = ref<AiStatus | null>(null)
const aiTags = computed(() => [...lib.tags].filter((t) => t.source === 'ai').sort((a, b) => b.photoCount - a.photoCount))

/** 当前选中的分类标签（从路由 query.tagId 来，供左侧栏点击时联动） */
const tagId = computed<number | null>(() => {
  const v = route.query.tagId
  if (v == null || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : null
})
const tagName = computed(() => (route.query.name ? String(route.query.name) : ''))
const currentTag = computed(() => (tagId.value != null ? aiTags.value.find((t) => t.id === tagId.value) ?? null : null))

const photos = ref<PhotoIndexItem[]>([])
const loading = ref(false)
const viewerOpen = ref(false)
const selectedPhotoId = ref<number | null>(null)
/** 打开查看器前的 photoStore 状态：关闭时恢复，避免把时间线的列表/作用域冲掉 */
let savedStore: {
  items: PhotoIndexItem[]
  total: number
  selectedId: number | null
  scope: typeof photoStore.scope
  maxPageReached: boolean
} | null = null

let offLib: (() => void) | null = null
let offTask: (() => void) | null = null

async function refreshStatus(): Promise<void> {
  try {
    status.value = await api.ai.status()
  } catch (err) {
    app.toast(errMessage(err), 'error')
  }
}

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
  void router.push({ path: '/categories', query: { tagId: String(id), name } })
}
function backToAll(): void {
  void router.replace({ path: '/categories' })
}
function openPhoto(p: PhotoIndexItem): void {
  // PhotoViewer 从照片 store 读取列表与当前项（左右键切换），这里就地把当前标签的照片灌进去；
  // 先保存原列表与作用域，关闭查看器后恢复（否则回到时间线会看到残留的临时列表）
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

watch(tagId, () => {
  if (viewerOpen.value) closeViewer()
  void loadPhotos()
})

onMounted(async () => {
  await Promise.all([refreshStatus(), lib.refreshAll()])
  await loadPhotos()
  offLib = api.events.onLibraryChanged((p) => {
    if (p.reason === 'tags' || p.reason === 'aiModel' || p.reason === 'embeddings' || p.reason === 'photoUpdate') {
      void refreshStatus()
      lib.refreshAll().catch(() => {})
      if (tagId.value != null) void loadPhotos()
    }
  })
  offTask = api.events.onTaskUpdate((t) => {
    if (t.type === 'AI_TAG' && (t.status === 'done' || t.status === 'failed')) {
      void refreshStatus()
      lib.refreshAll().catch(() => {})
      if (tagId.value != null) void loadPhotos()
    }
  })
})
onBeforeUnmount(() => {
  offLib?.()
  offTask?.()
  if (viewerOpen.value) closeViewer()
})
</script>

<template>
  <section class="page scroll-y">
    <template v-if="tagId == null">
      <header class="page-head">
        <h1>智能分类</h1>
      </header>

      <div class="card">
        <div class="row">
          <h2>自动分类标签</h2>
          <span class="muted small">{{ aiTags.length }} 个标签</span>
          <span class="spacer"></span>
          <span v-if="status" class="badge" :class="status.clip.ready ? 'ok' : 'warn'">
            {{ status.clip.ready ? `已嵌入 ${status.embeddedCount}/${status.totalPhotos}` : (status.clip.reason || '语义模型未下载') }}
          </span>
          <button
            v-if="status?.clip.ready"
            class="btn small"
            :disabled="!!status.running"
            @click="api.ai.retagAll().then(() => app.toast('已开始重新生成 AI 标签')).catch((e) => app.toast(errMessage(e), 'error'))"
          >
            重新生成 AI 标签
          </button>
          <button class="btn small" type="button" @click="router.push('/models')">AI 模型与设置 →</button>
        </div>
        <div v-if="aiTags.length === 0" class="empty muted">
          {{ status && !status.clip.ready ? '请先到「AI 模型与设置」页下载语义模型。' : (status && status.embeddedCount === 0 ? '还没有生成图像嵌入，请到「AI 模型与设置」页点击「生成图像嵌入」。' : '暂时还没有自动分类结果。') }}
        </div>
        <div v-else class="tag-cloud">
          <button
            v-for="t in aiTags"
            :key="t.id"
            class="ai-chip"
            type="button"
            :title="`查看「${t.name}」下的照片`"
            @click="openTag(t.id, t.name)"
          >
            <span class="tag-dot" :style="{ background: t.color ?? '#534ab7' }"></span>
            <span>{{ t.name }}</span>
            <span class="ai-chip-count">{{ t.photoCount }}</span>
          </button>
        </div>
      </div>
    </template>

    <template v-else>
      <header class="page-head with-back">
        <button class="btn small" type="button" @click="backToAll">← 全部标签</button>
        <div>
          <h1>{{ currentTag?.name ?? tagName ?? '分类' }}</h1>
          <p class="muted">{{ photos.length }} 张照片 · 系统自动识别的 AI 标签</p>
        </div>
      </header>
      <div v-if="loading" class="empty muted">正在加载…</div>
      <div v-else-if="photos.length === 0" class="empty muted">这个标签下还没有照片。</div>
      <div v-else class="photo-grid">
        <PhotoTile
          v-for="p in photos"
          :key="p.id"
          :photo="p"
          :size="170"
          :selected="viewerOpen && selectedPhotoId === p.id"
          @select="() => (selectedPhotoId = p.id)"
          @open="openPhoto(p)"
        />
      </div>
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
.card {
  background: var(--bg-elev);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 16px 18px;
  margin-bottom: 14px;
}
.card h2 {
  font-size: 15px;
  font-weight: 600;
  margin: 0;
}
.row {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 8px;
  flex-wrap: wrap;
}
.spacer {
  flex: 1;
}
.badge {
  font-size: 12px;
  padding: 2px 8px;
  border-radius: 999px;
}
.badge.ok {
  background: #e1f5ee;
  color: #085041;
}
.badge.warn {
  background: #faeeda;
  color: #633806;
}
.hint {
  font-size: 12px;
  margin: 6px 0 0;
  line-height: 1.6;
}
.empty {
  padding: 16px 0 4px;
  font-size: 13px;
}
.tag-cloud {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 10px;
}
.ai-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text);
  border-radius: 999px;
  padding: 4px 10px;
  font-size: 13px;
  cursor: pointer;
}
.ai-chip:hover {
  border-color: var(--accent);
  color: #2d2778;
}
.ai-chip-count {
  font-size: 11px;
  color: var(--text-2);
  font-variant-numeric: tabular-nums;
}
.tag-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  display: inline-block;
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
.small {
  font-size: 12px;
}
</style>
