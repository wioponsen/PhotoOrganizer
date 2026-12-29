<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useVirtualizer } from '@tanstack/vue-virtual'
import { errMessage, useAppStore } from '../stores/app'
import { useLibraryStore } from '../stores/library'
import { usePhotoStore, type PhotoGroup } from '../stores/photos'
import PhotoTile from '../components/PhotoTile.vue'
import PhotoViewer from '../components/PhotoViewer.vue'
import type { PhotoIndexItem, PhotoQuery } from '@shared/types'
import type { Api } from '../api'

const props = defineProps<{
  title?: string
  albumId?: number | null
  tagId?: number | null
  keyword?: string | null
}>()

const api = (window as unknown as { api: Api }).api
const app = useAppStore()
const lib = useLibraryStore()
/** 用户标签（AI 标签不进入手动批量打标签列表） */
const userTags = computed(() => lib.tags.filter((t) => t.source !== 'ai'))
const store = usePhotoStore()

const scroller = ref<HTMLElement | null>(null)
/** 滚动容器宽度（随窗口最大化/缩放更新，驱动列数重算） */
const scrollerWidth = ref(1000)
let scrollerObserver: ResizeObserver | null = null
const thumbSize = ref(210)
const viewerOpen = ref(false)
const batchTagOpen = ref(false)
const batchAlbumOpen = ref(false)
const newTagName = ref('')

const HEADER_H = 44
const GAP = 6
const PAD = 16

const isScoped = computed(() => props.albumId != null || props.tagId != null || !!props.keyword)
const currentSourcePath = computed(() => {
  if (isScoped.value || app.selectedSourceId == null) return null
  const s = app.sources.find((x) => x.id === app.selectedSourceId)
  return s ? s.alias || s.path : null
})

const cols = computed(() => {
  // 用响应式的 scrollerWidth（ResizeObserver 更新），窗口最大化/还原时列数会跟着变多/变少
  const w = scrollerWidth.value || scroller.value?.clientWidth || 1000
  const usable = Math.max(200, w - PAD * 2)
  return Math.max(2, Math.floor((usable + GAP) / (thumbSize.value + GAP)))
})

interface VirtualRow {
  type: 'header' | 'row'
  key: string
  height: number
  group?: PhotoGroup
  items?: typeof store.items
}

const rows = computed<VirtualRow[]>(() => {
  const out: VirtualRow[] = []
  for (const g of store.groups) {
    out.push({ type: 'header', key: 'h-' + g.key, height: HEADER_H, group: g })
    const n = Math.max(1, Math.ceil(g.items.length / cols.value))
    for (let i = 0; i < n; i++) {
      out.push({
        type: 'row',
        key: `r-${g.key}-${i}`,
        height: thumbSize.value + GAP,
        items: g.items.slice(i * cols.value, (i + 1) * cols.value)
      })
    }
  }
  return out
})

const virtualizer = useVirtualizer(
  computed(() => ({
    count: rows.value.length,
    getScrollElement: () => scroller.value,
    estimateSize: (index: number) => rows.value[index]?.height ?? thumbSize.value,
    overscan: 6,
    paddingStart: PAD,
    paddingEnd: PAD,
    getItemKey: (index: number) => rows.value[index]?.key ?? index
  }))
)

const virtualRows = computed(() => virtualizer.value.getVirtualItems())
const totalHeight = computed(() => virtualizer.value.getTotalSize())

function rowAt(index: number): VirtualRow | undefined {
  return rows.value[index]
}

watch([cols, thumbSize], () => {
  virtualizer.value.measure()
})

let scrollRaf = 0
function onScroll(): void {
  if (scrollRaf) return
  scrollRaf = requestAnimationFrame(() => {
    scrollRaf = 0
    const el = scroller.value
    if (!el) return
    if (el.scrollTop + el.clientHeight > el.scrollHeight - 600) {
      store.loadMore()
    }
  })
}

let offLib: (() => void) | null = null
let reloadTimer: number | null = null
function scheduleReload(): void {
  if (reloadTimer != null) return
  reloadTimer = window.setTimeout(() => {
    reloadTimer = null
    // 语义搜索结果模式下不自动重载（否则会被普通列表覆盖）
    if (semActive.value) return
    void store.reload()
  }, 500)
}

async function applyScope(): Promise<void> {
  if (semActive.value) {
    semActive.value = false
    semQueryUsed.value = ''
    if (semSaved) {
      store.items = semSaved.items
      store.total = semSaved.total
      store.selectedId = semSaved.selectedId
      store.scope = semSaved.scope
      store.maxPageReached = semSaved.maxPage
      semSaved = null
    }
  }
  store.setScope({
    title: props.title ?? '全部照片',
    albumId: props.albumId ?? null,
    tagId: props.tagId ?? null,
    keyword: props.keyword ?? null
  })
  await store.reload()
  scroller.value?.scrollTo({ top: 0 })
}

onMounted(async () => {
  offLib = api.events.onLibraryChanged(() => scheduleReload())
  // 观察滚动容器宽度：窗口最大化/还原/拖动改变大小时重算列数并让虚拟列表重新测量
  if (scroller.value) {
    scrollerWidth.value = scroller.value.clientWidth || 1000
    scrollerObserver = new ResizeObserver((entries) => {
      const w = Math.round(entries[0]?.contentRect.width ?? 0)
      if (w > 0 && w !== scrollerWidth.value) scrollerWidth.value = w
    })
    scrollerObserver.observe(scroller.value)
  }
  // 首次进入带作用域的地址（如侧栏点击标签/相册、智能分类跳转）时，先按 props 设置范围再加载，
  // 否则会复用上次的 store.scope（表现为“点进去全跳到了所有照片”）
  await applyScope()
})

onBeforeUnmount(() => {
  offLib?.()
  scrollerObserver?.disconnect()
  scrollerObserver = null
  if (reloadTimer != null) clearTimeout(reloadTimer)
  if (scrollRaf) cancelAnimationFrame(scrollRaf)
})

// 作用域变化（切换到另一个相册/标签/关键词）
watch(
  () => [props.albumId, props.tagId, props.keyword, props.title],
  (n, o) => {
    // 仅标题变化（例如搜索词相同但 title 文案变化）不重复加载
    if (o && n[0] === o[0] && n[1] === o[1] && n[2] === o[2]) return
    void applyScope()
  }
)

// 全局筛选变化只在未限定作用域时生效
watch(
  () => [app.selectedSourceId, app.favoriteOnly, app.minRating],
  async () => {
    if (isScoped.value) return
    if (semActive.value) {
      // 语义搜索中切换了来源路径：在当前路径范围内重新执行同一个语义查询
      if (semQueryUsed.value) {
        await runSemanticSearch()
      } else {
        exitSemanticSearch()
        await store.reload()
      }
      scroller.value?.scrollTo({ top: 0 })
      return
    }
    await store.reload()
    scroller.value?.scrollTo({ top: 0 })
  }
)

// 后台缩略图生成持续推进时，轻量刷新当前可见项的 thumbState
let thumbTick: number | null = null
function startThumbTick(): void {
  if (thumbTick != null) return
  thumbTick = window.setInterval(async () => {
    if (!store.items.some((i) => i.thumbState === 0)) return
    if (store.items.length > 2000) return
    try {
      const res = await api.photos.index(
        {
          sourceId: app.selectedSourceId,
          favoriteOnly: app.favoriteOnly,
          minRating: app.minRating || undefined,
          albumId: store.scope.albumId ?? undefined,
          tagId: store.scope.tagId ?? undefined,
          keyword: store.scope.keyword ?? undefined,
          sort: 'taken_desc'
        },
        0,
        Math.min(2000, Math.max(200, store.items.length))
      )
      if (res.items.length === store.items.length) {
        const map = new Map(res.items.map((x) => [x.id, x]))
        for (const it of store.items) {
          const n = map.get(it.id)
          if (n && n.thumbState !== it.thumbState) it.thumbState = n.thumbState
        }
      }
    } catch {
      /* ignore */
    }
  }, 2500)
}
onMounted(startThumbTick)
onBeforeUnmount(() => {
  if (thumbTick != null) clearInterval(thumbTick)
})

function onOpenViewer(): void {
  viewerOpen.value = true
}

function setThumbSize(s: number): void {
  thumbSize.value = s
  scroller.value?.scrollTo({ top: 0 })
}

function onSelectTile(id: number, ev: MouseEvent): void {
  if (ev.ctrlKey || ev.metaKey || ev.shiftKey || store.checkedCount > 0) {
    store.toggleChecked(id, ev)
    store.select(id)
    return
  }
  store.select(id)
}

function clearFilters(): void {
  app.selectedSourceId = null
  app.favoriteOnly = false
  app.minRating = 0
}

async function batchRate(n: number): Promise<void> {
  const c = await store.batchUpdate({ rating: n })
  app.toast(`已将 ${c} 张照片设为 ${n} 星`)
}

async function batchFav(fav: boolean): Promise<void> {
  const c = await store.batchUpdate({ favorite: fav })
  app.toast(`已${fav ? '收藏' : '取消收藏'} ${c} 张照片`)
}

async function batchAddTag(tagId: number, tagName: string): Promise<void> {
  const ids = [...store.checkedIds]
  const n = await lib.guarded(() => lib.addTagsToPhotos(ids, [tagId]))
  batchTagOpen.value = false
  if (n != null) app.toast(`已为 ${ids.length} 张照片添加标签「${tagName}」`)
}

async function batchCreateAndAddTag(): Promise<void> {
  const name = newTagName.value.trim()
  if (!name) return
  const tag = await lib.guarded(() => lib.createTag(name))
  newTagName.value = ''
  if (tag) await batchAddTag(tag.id, tag.name)
}

async function batchAddAlbum(albumId: number, albumName: string): Promise<void> {
  const ids = [...store.checkedIds]
  const n = await lib.guarded(() => lib.addPhotosToAlbum(albumId, ids))
  batchAlbumOpen.value = false
  if (n != null) app.toast(`已向相册「${albumName}」添加 ${n} 张照片`)
}

/** 当前正在按标签筛选时：把勾选的照片从这个标签移除 */
async function removeCheckedFromTag(): Promise<void> {
  const tid = props.tagId
  const ids = [...store.checkedIds]
  if (tid == null || ids.length === 0) return
  const n = await lib.guarded(() => lib.removeTagsFromPhotos(ids, [tid]), '已从标签移除')
  if (n != null) {
    store.clearChecked()
    await store.reload()
  }
}

// ── 语义搜索（仅「全部照片」作用域可用） ──
const semQuery = ref('')
const semSearching = ref(false)
const semActive = ref(false)
const semQueryUsed = ref('')
let semSaved: { items: PhotoIndexItem[]; total: number; selectedId: number | null; scope: typeof store.scope; maxPage: boolean } | null = null

async function runSemanticSearch(): Promise<void> {
  const q = semQuery.value.trim() || semQueryUsed.value.trim()
  if (!q || semSearching.value) return
  semSearching.value = true
  try {
    // 路径筛选生效时（点击左侧某个来源路径），语义搜索只在该路径的照片里找
    const hits = await api.ai.semanticSearch(q, undefined, app.selectedSourceId)
    // 一次批量查索引项（比逐张 getDetail 少 100+ 次 IPC 往返）
    const res = await api.photos.index({ ids: hits.map((h) => h.id), sort: 'taken_desc' }, 0, Math.max(1, hits.length))
    const byId = new Map(res.items.map((it) => [it.id, it]))
    const items: PhotoIndexItem[] = []
    for (const h of hits) {
      const it = byId.get(h.id)
      if (it) items.push(it)
    }
    // 注意：hits 按语义相似度从高到低返回，不能在这里按 takenAt 重排——保持分数顺序，
    // 由 store.groups 负责「按日期合并分组、日期从新到旧」的展示（组内保持分数顺序）
    if (!semSaved) {
      semSaved = { items: [...store.items], total: store.total, selectedId: store.selectedId, scope: { ...store.scope }, maxPage: store.maxPageReached }
    }
    store.items = items
    store.total = items.length
    store.maxPageReached = true
    store.selectedId = null
    store.clearChecked()
    semActive.value = true
    semQueryUsed.value = q
    scroller.value?.scrollTo({ top: 0 })
  } catch (err) {
    app.toast(errMessage(err), 'error')
  } finally {
    semSearching.value = false
  }
}

/**
 * 对「当前显示的照片」发起人物/宠物识别（限定范围，不扫描全库）。
 * - 语义搜索中：范围 = 语义搜索结果
 * - 非语义搜索：范围 = 当前列表的全部照片（当前筛选/来源路径/相册/标签/关键词）
 * - 列表尚未分页加载完：把当前筛选条件对应的全部照片补全后再识别
 */
const recognizing = ref<'face' | 'pet' | null>(null)
async function recognizeCurrent(kind: 'face' | 'pet'): Promise<void> {
  if (recognizing.value) return
  const sem = semActive.value
  let ids = store.items.map((i) => i.id)
  if (ids.length === 0) {
    app.toast('当前没有可识别的照片')
    return
  }
  recognizing.value = kind
  try {
    if (!sem && !store.maxPageReached && store.total > store.items.length) {
      // 补全当前范围内的其余照片（沿用当前作用域/筛选，按相同排序分页）
      const all = new Set<number>(ids)
      let offset = store.items.length
      for (let i = 0; i < 200; i++) {
        const res = await api.photos.index(buildRangeQuery(), offset, 500)
        for (const it of res.items) all.add(it.id)
        offset += res.items.length
        if (res.items.length === 0 || offset >= res.total) break
      }
      ids = [...all]
    }
    if (kind === 'face') await api.faces.start(ids)
    else await api.pets.start(ids)
    const scopeLabel = sem ? '语义搜索结果' : '当前照片范围'
    app.toast(`已对${scopeLabel}的全部 ${ids.length} 张照片开始${kind === 'face' ? '人脸' : '宠物'}识别（含已识别过的照片重算），完成后可在「人物与宠物」查看分组；进度见底部任务栏`)
  } catch (err) {
    app.toast(errMessage(err), 'error')
  } finally {
    recognizing.value = null
  }
}

/** 与 store.buildQuery 相同的范围条件（用于补全未加载的分页） */
function buildRangeQuery(): PhotoQuery {
  const s = store.scope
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

function exitSemanticSearch(): void {
  semActive.value = false
  semQueryUsed.value = ''
  store.clearChecked()
  if (semSaved) {
    store.items = semSaved.items
    store.total = semSaved.total
    store.selectedId = semSaved.selectedId
    store.scope = semSaved.scope
    store.maxPageReached = semSaved.maxPage
    semSaved = null
  } else {
    void store.reload()
  }
}

/** 把一组照片全部加入勾选（若已全部勾选则取消该组） */
function toggleGroupChecked(items: PhotoIndexItem[]): void {
  const allChecked = items.every((i) => store.checkedIds.has(i.id))
  const next = new Set(store.checkedIds)
  for (const it of items) {
    if (allChecked) next.delete(it.id)
    else next.add(it.id)
  }
  store.checkedIds = next
}
function groupAllChecked(items: PhotoIndexItem[]): boolean {
  return items.length > 0 && items.every((i) => store.checkedIds.has(i.id))
}
/** 全选当前已加载的全部照片（或取消全选） */
function toggleAllLoaded(): void {
  if (store.checkedCount > 0 && store.items.every((i) => store.checkedIds.has(i.id))) store.clearChecked()
  else store.checkAllLoaded()
}
function allLoadedChecked(): boolean {
  return store.items.length > 0 && store.items.every((i) => store.checkedIds.has(i.id))
}

const sizeOptions = [
  { label: '小', value: 150 },
  { label: '中', value: 210 },
  { label: '大', value: 300 }
]

const emptyHint = computed(() => {
  if (props.albumId != null) return '这个相册里还没有照片。回到时间线勾选照片后，用底部批量栏「加入相册」。'
  if (props.tagId != null) return '还没有照片使用这个标签。'
  if (props.keyword) return '没有找到匹配的照片；关键词会匹配文件名、标签名（含智能分类与用户标签）以及已命名的人物/宠物分组，多个关键词用空格分隔表示需同时满足，可减少关键词试试。'
  if (app.sources.length === 0) return '还没有照片。添加一个或多个照片文件夹，应用只建立索引，不会改动你的原文件。'
  return '当前筛选条件下没有照片。'
})
</script>

<template>
  <section class="timeline">
    <header class="toolbar">
      <div class="toolbar-title">
        <template v-if="semActive">
          <div class="title-main">
            <h1>语义搜索：{{ semQueryUsed }}</h1>
            <span class="muted">{{ store.total.toLocaleString() }} 张相关</span>
            <span v-if="!isScoped && currentSourcePath" class="muted small">范围：{{ currentSourcePath }}</span>
          </div>
          <div class="title-sub">
            <button class="btn small" type="button" @click="exitSemanticSearch">← 退出搜索</button>
          </div>
        </template>
        <template v-else>
          <div class="title-main">
            <h1>{{ title ?? '全部照片' }}</h1>
            <span class="muted">{{ store.total.toLocaleString() }} 张</span>
            <span v-if="!isScoped && app.activeFilterCount > 0" class="filter-chip">
              已筛选 {{ app.activeFilterCount }} 项
              <button class="chip-x" title="清除筛选" @click="clearFilters">×</button>
            </span>
            <RouterLink v-if="isScoped" class="back-link" to="/timeline">← 返回时间线</RouterLink>
          </div>
          <div v-if="currentSourcePath" class="title-sub source-path" :title="currentSourcePath">{{ currentSourcePath }}</div>
        </template>
      </div>
      <div class="toolbar-actions">
        <form v-if="!isScoped && !semActive" class="sem-search" role="search" @submit.prevent="runSemanticSearch">
          <input v-model="semQuery" type="search" :placeholder="app.selectedSourceId != null ? '语义搜索（仅当前路径）：海边的日落、一只猫…' : '语义搜索：海边的日落、一只猫…'" aria-label="语义搜索" />
          <button class="btn small" :disabled="semSearching || !semQuery.trim()" type="submit" title="用 Chinese-CLIP 语义搜索全部照片">{{ semSearching ? '搜索中…' : '搜索' }}</button>
        </form>
        <button v-if="store.items.length" class="btn small" :class="{ on: allLoadedChecked() }" type="button" :title="allLoadedChecked() ? '取消全选' : '全选当前列表'" @click="toggleAllLoaded">
          {{ allLoadedChecked() ? '取消全选' : '全选' }}
        </button>
        <template v-if="!isScoped">
          <button
            class="btn small"
            :class="{ on: app.favoriteOnly }"
            :aria-pressed="app.favoriteOnly"
            @click="app.favoriteOnly = !app.favoriteOnly"
          >
            ♥ 仅收藏
          </button>
          <select v-model.number="app.minRating" aria-label="最低评分">
            <option :value="0">全部评分</option>
            <option :value="3">≥ 3 星</option>
            <option :value="4">≥ 4 星</option>
            <option :value="5">5 星</option>
          </select>
        </template>
        <div class="seg" role="group" aria-label="缩略图大小">
          <button
            v-for="o in sizeOptions"
            :key="o.value"
            class="seg-btn"
            :class="{ active: thumbSize === o.value }"
            @click="setThumbSize(o.value)"
          >
            {{ o.label }}
          </button>
        </div>
        <span class="actions-sep" aria-hidden="true"></span>
        <button
          class="btn small"
          type="button"
          :disabled="recognizing != null || store.items.length === 0"
          title="只对当前显示的照片做人物识别，不扫描全库"
          @click="recognizeCurrent('face')"
        >
          {{ recognizing === 'face' ? '识别中…' : '识别人脸' }}
        </button>
        <button
          class="btn small"
          type="button"
          :disabled="recognizing != null || store.items.length === 0"
          title="只对当前显示的照片做宠物识别，不扫描全库"
          @click="recognizeCurrent('pet')"
        >
          {{ recognizing === 'pet' ? '识别中…' : '识别宠物' }}
        </button>
      </div>
    </header>

    <div ref="scroller" class="scroller scroll-y" @scroll.passive="onScroll">
      <div v-if="store.loading && store.items.length === 0" class="empty muted">正在加载…</div>

      <div v-else-if="!store.loading && store.items.length === 0" class="empty">
        <p class="empty-title">{{ semActive ? '没有找到语义相关的照片' : isScoped ? '这里还没有照片' : '还没有照片' }}</p>
        <p class="muted">{{ semActive ? '换个说法试试，例如更具体的描述；或确认已下载语义模型并生成嵌入。' : emptyHint }}</p>
        <button v-if="semActive" class="btn" type="button" @click="exitSemanticSearch">← 退出搜索</button>
        <button v-if="!isScoped && app.sources.length === 0" class="btn primary" @click="app.addSourceByDialog()">
          ＋ 添加照片文件夹
        </button>
      </div>

      <div v-else class="virtual-canvas" :style="{ height: totalHeight + 'px' }">
        <template v-for="vr in virtualRows" :key="rowAt(vr.index)?.key ?? String(vr.key)">
          <div
            class="v-row"
            :style="{ transform: `translateY(${vr.start}px)`, height: vr.size + 'px' }"
          >
            <template v-if="rowAt(vr.index)?.type === 'header'">
              <div class="group-header">
                <span class="group-label">{{ rowAt(vr.index)!.group!.label }}</span>
                <span class="group-count muted">{{ rowAt(vr.index)!.group!.items.length }} 张</span>
                <span class="spacer"></span>
                <button
                  class="group-toggle"
                  type="button"
                  :title="groupAllChecked(rowAt(vr.index)!.group!.items) ? '取消选择本组' : '选择本组全部照片'"
                  @click="toggleGroupChecked(rowAt(vr.index)!.group!.items)"
                >
                  {{ groupAllChecked(rowAt(vr.index)!.group!.items) ? '已全选' : '全选本组' }}
                </button>
              </div>
            </template>
            <template v-else>
              <div class="tile-row" :style="{ gap: GAP + 'px' }">
                <PhotoTile
                  v-for="p in rowAt(vr.index)?.items ?? []"
                  :key="p.id"
                  :photo="p"
                  :size="thumbSize"
                  :selected="store.selectedId === p.id"
                  :checked="store.checkedIds.has(p.id)"
                  @select="(ev) => onSelectTile(p.id, ev)"
                  @open="store.select(p.id); onOpenViewer()"
                  @toggle-check="(ev) => store.toggleChecked(p.id, ev)"
                />
              </div>
            </template>
          </div>
        </template>
      </div>

      <div v-if="store.loadingMore" class="more muted">正在加载更多…</div>
    </div>

    <!-- 批量操作栏：有勾选时出现 -->
    <transition name="batchbar">
      <div v-if="store.checkedCount > 0" class="batchbar" role="toolbar" aria-label="批量操作">
        <span class="batch-count">已选择 {{ store.checkedCount }} 张</span>
        <button class="btn small" @click="store.checkAllLoaded()">全选已加载</button>
        <button class="btn small" @click="store.clearChecked()">取消选择</button>
        <span class="batch-sep"></span>
        <span class="batch-label">评分</span>
        <button v-for="n in 5" :key="n" class="batch-star" :title="`设为 ${n} 星`" @click="batchRate(n)">★</button>
        <button class="btn small" @click="batchRate(0)">清除评分</button>
        <span class="batch-sep"></span>
        <button class="btn small" @click="batchFav(true)">♥ 收藏</button>
        <button class="btn small" @click="batchFav(false)">取消收藏</button>
        <span class="batch-sep"></span>
        <div class="pop-wrap">
          <button class="btn small" @click="batchTagOpen = !batchTagOpen; batchAlbumOpen = false">＋ 加标签</button>
          <div v-if="batchTagOpen" class="pop">
            <div class="pop-row">
              <input
                v-model="newTagName"
                type="text"
                placeholder="新建标签名…"
                aria-label="新建标签名"
                @keydown.enter.prevent="batchCreateAndAddTag"
              />
              <button class="btn small primary" :disabled="!newTagName.trim()" @click="batchCreateAndAddTag">新建并添加</button>
            </div>
            <div v-if="userTags.length" class="pop-list">
              <button
                v-for="t in userTags"
                :key="t.id"
                class="pop-item"
                @click="batchAddTag(t.id, t.name)"
              >
                <span class="tag-dot" :style="{ background: t.color ?? '#8a8a85' }"></span>
                <span>{{ t.name }}</span>
                <span class="muted small-num">{{ t.photoCount }}</span>
              </button>
            </div>
            <p v-else class="muted pop-empty">还没有标签，先新建一个</p>
          </div>
        </div>
        <div class="pop-wrap">
          <button class="btn small" @click="batchAlbumOpen = !batchAlbumOpen; batchTagOpen = false">＋ 加入相册</button>
          <div v-if="batchAlbumOpen" class="pop">
            <div v-if="lib.manualAlbums.length" class="pop-list">
              <button
                v-for="a in lib.manualAlbums"
                :key="a.id"
                class="pop-item"
                @click="batchAddAlbum(a.id, a.name)"
              >
                <span>{{ a.name }}</span>
                <span class="muted small-num">{{ a.photoCount }}</span>
              </button>
            </div>
            <p v-else class="muted pop-empty">还没有手动相册，请到「我的分类」页创建</p>
          </div>
        </div>
        <button v-if="albumId != null" class="btn small danger" @click="lib.guarded(() => lib.removePhotosFromAlbum(albumId!, [...store.checkedIds]), '已从相册移除')">从相册移除</button>
        <button v-if="tagId != null" class="btn small danger" @click="removeCheckedFromTag">从标签移除</button>
      </div>
    </transition>

    <PhotoViewer v-if="viewerOpen" @close="viewerOpen = false" />
  </section>
</template>

<style scoped>
.timeline {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  position: relative;
}
.toolbar {
  min-height: 56px;
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 5px 16px;
  border-bottom: 1px solid var(--border);
  background: var(--bg);
}
.toolbar-title {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  justify-content: center;
  gap: 1px;
  min-width: 0;
}
.title-main {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  max-width: 100%;
}
.title-main h1 {
  font-size: 16px;
  font-weight: 600;
  margin: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 360px;
  flex: 0 1 auto;
}
.title-sub {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  max-width: 100%;
  font-size: 12px;
  line-height: 16px;
  color: var(--text-2);
}
.title-sub.source-path {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.toolbar-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  justify-content: flex-end;
  flex: 0 1 auto;
}
.actions-sep {
  width: 1px;
  height: 18px;
  background: var(--border);
  margin: 0 2px;
}
.toolbar-actions .btn.on {
  background: #fbeaf0;
  border-color: #d4537e;
  color: #4b1528;
}
.filter-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  background: var(--accent-soft);
  color: #2d2778;
  padding: 2px 4px 2px 8px;
  border-radius: 999px;
}
.chip-x {
  border: none;
  background: transparent;
  color: inherit;
  font-size: 14px;
  line-height: 1;
  padding: 0 4px;
  border-radius: 50%;
}
.back-link {
  font-size: 12px;
  color: var(--accent);
  text-decoration: none;
}
.back-link:hover {
  text-decoration: underline;
}
.seg {
  display: inline-flex;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  overflow: hidden;
  background: var(--bg-elev);
}
.seg-btn {
  border: none;
  background: transparent;
  height: 30px;
  padding: 0 10px;
  font-size: 13px;
  color: var(--text-2);
}
.seg-btn.active {
  background: var(--accent-soft);
  color: #2d2778;
  font-weight: 500;
}
.scroller {
  flex: 1;
  min-height: 0;
  position: relative;
  padding: 0 16px;
}
.empty {
  padding: 80px 16px;
  text-align: center;
}
.empty-title {
  font-size: 18px;
  font-weight: 500;
  margin: 0 0 8px;
  color: var(--text);
}
.empty .btn {
  margin-top: 16px;
}
.virtual-canvas {
  position: relative;
  width: 100%;
}
.v-row {
  position: absolute;
  left: 0;
  top: 0;
  width: 100%;
  will-change: transform;
}
.group-header {
  height: 44px;
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding-top: 18px;
}
.group-label {
  font-size: 15px;
  font-weight: 600;
}
.group-count {
  font-size: 12px;
}
.tile-row {
  display: flex;
  align-items: flex-start;
  justify-content: flex-start;
}
.more {
  text-align: center;
  padding: 16px;
  font-size: 12px;
}

/* 批量操作栏 */
.batchbar {
  position: absolute;
  left: 50%;
  bottom: 14px;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  background: #23242a;
  color: #f1f1f3;
  border-radius: 10px;
  box-shadow: 0 4px 18px rgba(0, 0, 0, 0.25);
  font-size: 12px;
  white-space: nowrap;
  z-index: 20;
}
.batchbar .btn {
  background: #33353d;
  border-color: #4a4c55;
  color: #f1f1f3;
}
.batchbar .btn:hover {
  background: #40434d;
}
.batchbar .btn.primary {
  background: var(--accent);
  border-color: var(--accent);
}
.batchbar .btn.danger {
  color: #ff9b9b;
}
.batch-count {
  font-weight: 600;
  padding: 0 4px;
}
.batch-label {
  color: #b9bac2;
}
.batch-sep {
  width: 1px;
  height: 18px;
  background: #4a4c55;
  margin: 0 2px;
}
.batch-star {
  border: none;
  background: transparent;
  color: #8d8f99;
  font-size: 16px;
  padding: 0 1px;
  line-height: 1;
}
.batch-star:hover {
  color: #f5c542;
}
.pop-wrap {
  position: relative;
}
.pop {
  position: absolute;
  bottom: calc(100% + 10px);
  left: 0;
  min-width: 240px;
  max-height: 300px;
  overflow-y: auto;
  background: #2b2c33;
  border: 1px solid #444650;
  border-radius: 8px;
  padding: 8px;
  box-shadow: 0 4px 18px rgba(0, 0, 0, 0.3);
  z-index: 30;
}
.pop-row {
  display: flex;
  gap: 6px;
  margin-bottom: 6px;
}
.pop-row input {
  flex: 1;
  height: 26px;
  background: #1d1e23;
  border-color: #444650;
  color: #f1f1f3;
  font-size: 12px;
}
.pop-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.pop-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  border: none;
  background: transparent;
  color: #f1f1f3;
  padding: 5px 6px;
  border-radius: 5px;
  text-align: left;
  font-size: 12px;
}
.pop-item:hover {
  background: #3b3d46;
}
.pop-item span:nth-child(2),
.pop-item span:first-child:not(.tag-dot) {
  flex: 1;
}
.tag-dot {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  flex: 0 0 9px;
}
.small-num {
  font-size: 11px;
  color: #9ea0aa !important;
}
.pop-empty {
  margin: 4px 2px;
  font-size: 12px;
  color: #9ea0aa;
}
.batchbar-enter-active,
.batchbar-leave-active {
  transition: opacity 0.15s, transform 0.15s;
}
.batchbar-enter-from,
.batchbar-leave-to {
  opacity: 0;
  transform: translateX(-50%) translateY(10px);
}

.sem-search {
  display: flex;
  gap: 4px;
  align-items: center;
}
.sem-search input {
  width: 220px;
  height: 28px;
  font-size: 12px;
}
.spacer {
  flex: 1;
}
.group-toggle {
  border: 1px solid var(--border);
  background: transparent;
  color: var(--text-2);
  border-radius: 6px;
  font-size: 11px;
  padding: 1px 8px;
  cursor: pointer;
  line-height: 1.6;
}
.group-toggle:hover {
  border-color: var(--accent);
  color: var(--text);
}
</style>
