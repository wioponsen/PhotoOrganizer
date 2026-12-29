<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { RouterLink, RouterView, useRoute, useRouter } from 'vue-router'
import { useAppStore } from './stores/app'
import { useLibraryStore } from './stores/library'
import TaskBar from './components/TaskBar.vue'

const store = useAppStore()
const lib = useLibraryStore()
const route = useRoute()
const router = useRouter()
// 左侧栏各分组初始折叠，按需点击展开
const navExpanded = ref(false)
/** 智能分类展开态：显示 AI 分类标签名（点击右侧显示对应类型的相册） */
const catExpanded = ref(false)
/** 我的分类展开态：显示用户标签（与智能分类一样直接展开在左侧栏） */
const albumsExpanded = ref(false)
/** 人物与宠物展开态：人物 / 宠物 两个子栏目 */
const peopleExpanded = ref(false)
const aiTags = computed(() => [...lib.tags].filter((t) => t.source === 'ai').sort((a, b) => b.photoCount - a.photoCount))
const userTags = computed(() => lib.tags.filter((t) => t.source !== 'ai').sort((a, b) => b.photoCount - a.photoCount))
const searchText = ref('')

/** 当前是否在人物与宠物页的「人物」/「宠物」子栏目（路由 query.kind） */
function peopleKind(): 'person' | 'pet' {
  return route.name === 'people' && route.query.kind === 'pet' ? 'pet' : 'person'
}
/** 当前是否在智能分类页的某个 AI 标签 */
function isAiTag(tagId: number): boolean {
  return route.name === 'categories' && String(route.query.tagId) === String(tagId)
}
/** 当前是否在我的分类页的某个用户标签 */
function isUserTag(tagId: number): boolean {
  return route.name === 'albums' && String(route.query.tagId) === String(tagId)
}
/** 智能分类展开态：进入 /categories 时自动展开 */
watch(
  () => route.name,
  (n) => {
    if (n === 'categories') catExpanded.value = true
    if (n === 'albums') albumsExpanded.value = true
    if (n === 'people') peopleExpanded.value = true
  }
)

/** 当前是否在「全部照片」根页面（时间线且无相册/标签/关键词作用域、未选具体来源） */
function onLibraryRoot(): boolean {
  return (
    route.name === 'timeline' &&
    !route.query.albumId &&
    !route.query.tagId &&
    !route.query.keyword &&
    store.selectedSourceId === null
  )
}

/** 全部照片展开/收起；若当前不在时间线或已选定某路径，点击时同时回到「全部来源」 */
function toggleLibraryNav(): void {
  if (!onLibraryRoot()) {
    store.setSourceFilter(null)
    if (route.name !== 'timeline' || route.query.albumId || route.query.tagId || route.query.keyword) {
      void router.push({ path: '/timeline' })
    }
    navExpanded.value = true
    return
  }
  navExpanded.value = !navExpanded.value
}

/**
 * 点击「全部照片」的子项（全部来源 / 某个来源路径）：
 * 除设置来源筛选外，若当前不在时间线根页面（在其他页面，或时间线处于相册/标签/搜索作用域），
 * 还要跳回 /timeline，否则页面不会切换、看不到照片。
 */
function selectLibrarySource(id: number | null): void {
  store.setSourceFilter(id)
  const inTimelineRoot = route.name === 'timeline' && !route.query.albumId && !route.query.tagId && !route.query.keyword
  if (!inTimelineRoot) void router.push({ path: '/timeline' })
}

function submitSearch(): void {
  const kw = searchText.value.trim()
  if (!kw) return
  void router.push({ path: '/timeline', query: { keyword: kw, title: `搜索：${kw}` } })
  searchText.value = ''
}
function goTimeline(): void {
  if (route.name !== 'timeline' || route.query.albumId || route.query.tagId || route.query.keyword) {
    store.setSourceFilter(null)
    void router.push({ path: '/timeline' })
  }
}

let offTask: (() => void) | null = null
let offLib: (() => void) | null = null
let libTimer: number | null = null

function scheduleLibraryRefresh(): void {
  if (libTimer != null) return
  libTimer = window.setTimeout(() => {
    libTimer = null
    if (route.name === 'sources') store.refreshSources().catch(() => {})
    store.refreshAppInfo().catch(() => {})
    lib.refreshAll().catch(() => {})
  }, 500)
}

onMounted(async () => {
  const api = (window as unknown as { api: import('./api').Api }).api
  offTask = api.events.onTaskUpdate((t) => store.applyTaskUpdate(t))
  offLib = api.events.onLibraryChanged(() => scheduleLibraryRefresh())
  await Promise.all([store.refreshSources(), store.refreshTasks(), store.refreshAppInfo(), lib.refreshAll()])
})

onBeforeUnmount(() => {
  offTask?.()
  offLib?.()
  if (libTimer != null) clearTimeout(libTimer)
})

watch(
  () => route.name,
  (n) => {
    if (n === 'timeline') store.refreshAppInfo().catch(() => {})
  }
)
</script>

<template>
  <div class="shell">
    <aside class="side">
      <div class="brand" role="link" tabindex="0" title="回到时间线" @click="goTimeline" @keydown.enter="goTimeline">
        <span class="brand-mark" aria-hidden="true"></span>
        <span class="brand-name">本地相册</span>
      </div>
      <form class="search" role="search" @submit.prevent="submitSearch">
        <i class="i-search ti ti-search" aria-hidden="true"></i>
        <input
          v-model="searchText"
          type="search"
          placeholder="搜索文件名 / 标签（多个用空格分隔）…"
          aria-label="搜索照片"
          title="支持文件名、用户标签、智能分类标签、已命名的人物/宠物分组；多个关键词用空格分隔需同时匹配"
        />
      </form>

      <nav class="nav">
        <div class="nav-section">图库</div>
        <!-- 全部照片：点击展开为不同来源路径（合并原「来源路径」），点击具体路径只显示该路径内照片 -->
        <button class="nav-item nav-toggle" type="button" :aria-expanded="navExpanded" @click="toggleLibraryNav">
          <span class="nav-ico nav-caret" :class="{ open: navExpanded }" aria-hidden="true">▸</span>
          <span class="nav-label">全部照片</span>
          <span class="nav-count">{{ store.photoCount.toLocaleString() }}</span>
        </button>
        <div v-if="navExpanded" class="nav-sources">
          <button
            class="nav-item sub"
            :class="{ active: route.name === 'timeline' && store.selectedSourceId === null }"
            type="button"
            @click="selectLibrarySource(null)"
          >
            <span class="nav-label">全部来源</span>
            <span class="nav-count">{{ store.photoCount.toLocaleString() }}</span>
          </button>
          <button
            v-for="s in store.sources"
            :key="s.id"
            class="nav-item sub"
            :class="{ active: route.name === 'timeline' && store.selectedSourceId === s.id }"
            type="button"
            :title="s.path"
            @click="selectLibrarySource(s.id)"
          >
            <span class="nav-label ellipsis">{{ s.alias || s.path }}</span>
            <span class="nav-count">{{ s.photoCount.toLocaleString() }}</span>
            <span v-if="!s.reachable" class="dot offline" title="路径不可达"></span>
          </button>
          <div v-if="store.sources.length === 0" class="nav-empty muted">还没有添加文件夹</div>
        </div>

        <div class="nav-section">管理</div>
        <button class="nav-item nav-toggle" type="button" :aria-expanded="catExpanded" @click="catExpanded = !catExpanded">
          <span class="nav-ico nav-caret" :class="{ open: catExpanded }" aria-hidden="true">▸</span>
          <span class="nav-label">智能分类</span>
          <span class="nav-count">{{ aiTags.length }}</span>
        </button>
        <div v-if="catExpanded" class="nav-sources">
          <RouterLink class="nav-item sub" :class="{ active: route.name === 'categories' && route.query.tagId == null }" to="/categories">
            <span class="nav-label">全部</span>
            <span class="nav-count">{{ aiTags.length }}</span>
          </RouterLink>
          <RouterLink
            v-for="t in aiTags"
            :key="'ai-' + t.id"
            class="nav-item sub"
            :class="{ active: isAiTag(t.id) }"
            :to="{ path: '/categories', query: { tagId: String(t.id), name: t.name } }"
            :title="`查看「${t.name}」分类下的照片`"
          >
            <span class="tag-dot-side" :style="{ background: t.color ?? '#534ab7' }"></span>
            <span class="nav-label ellipsis">{{ t.name }}</span>
            <span class="nav-count">{{ t.photoCount }}</span>
          </RouterLink>
          <div v-if="aiTags.length === 0" class="nav-empty muted">还没有 AI 分类标签</div>
        </div>
        <button class="nav-item nav-toggle" type="button" :aria-expanded="albumsExpanded" @click="albumsExpanded = !albumsExpanded">
          <span class="nav-ico nav-caret" :class="{ open: albumsExpanded }" aria-hidden="true">▸</span>
          <span class="nav-label">我的分类</span>
          <span class="nav-count">{{ userTags.length }}</span>
        </button>
        <div v-if="albumsExpanded" class="nav-sources">
          <RouterLink class="nav-item sub" :class="{ active: route.name === 'albums' && route.query.tagId == null }" to="/albums">
            <span class="nav-label">全部</span>
            <span class="nav-count">{{ userTags.length }}</span>
          </RouterLink>
          <RouterLink
            v-for="t in userTags"
            :key="'u-' + t.id"
            class="nav-item sub"
            :class="{ active: isUserTag(t.id) }"
            :to="{ path: '/albums', query: { tagId: String(t.id), name: t.name } }"
            :title="`查看「${t.name}」标签下的照片`"
          >
            <span class="tag-dot-side" :style="{ background: t.color ?? '#8a8a85' }"></span>
            <span class="nav-label ellipsis">{{ t.name }}</span>
            <span class="nav-count">{{ t.photoCount }}</span>
          </RouterLink>
          <div v-if="userTags.length === 0" class="nav-empty muted">还没有用户标签</div>
        </div>
        <button class="nav-item nav-toggle" type="button" :aria-expanded="peopleExpanded" @click="peopleExpanded = !peopleExpanded">
          <span class="nav-ico nav-caret" :class="{ open: peopleExpanded }" aria-hidden="true">▸</span>
          <span class="nav-label">人物与宠物</span>
        </button>
        <div v-if="peopleExpanded" class="nav-sources">
          <RouterLink class="nav-item sub" :class="{ active: route.name === 'people' && peopleKind() === 'person' }" :to="{ path: '/people', query: { kind: 'person' } }">
            <span class="nav-label">人物</span>
          </RouterLink>
          <RouterLink class="nav-item sub" :class="{ active: route.name === 'people' && peopleKind() === 'pet' }" :to="{ path: '/people', query: { kind: 'pet' } }">
            <span class="nav-label">宠物</span>
          </RouterLink>
        </div>
        <RouterLink class="nav-item" :class="{ active: route.name === 'models' }" to="/models">
          <span class="nav-ico" aria-hidden="true">◈</span><span class="nav-label">AI 模型与设置</span>
        </RouterLink>
        <RouterLink class="nav-item" :class="{ active: route.name === 'duplicates' }" to="/duplicates">
          <span class="nav-ico" aria-hidden="true">⧉</span><span class="nav-label">重复清理</span>
        </RouterLink>
        <RouterLink class="nav-item" :class="{ active: route.name === 'organize' }" to="/organize">
          <span class="nav-ico" aria-hidden="true">⇄</span><span class="nav-label">整理与导出</span>
        </RouterLink>

        <div class="nav-section">系统</div>
        <RouterLink class="nav-item" :class="{ active: route.name === 'sources' }" to="/sources">
          <span class="nav-ico" aria-hidden="true">⊞</span><span class="nav-label">来源管理</span>
        </RouterLink>
        <RouterLink class="nav-item" :class="{ active: route.name === 'settings' }" to="/settings">
          <span class="nav-ico" aria-hidden="true">⚙</span><span class="nav-label">设置</span>
        </RouterLink>
        <RouterLink class="nav-item" :class="{ active: route.name === 'about' }" to="/about">
          <span class="nav-ico" aria-hidden="true">ⓘ</span><span class="nav-label">关于</span>
        </RouterLink>
      </nav>

      <div class="side-foot muted">v{{ store.version || '0.1.0' }} · 纯本地</div>
    </aside>

    <div class="main">
      <main class="content">
        <RouterView />
      </main>
      <TaskBar />
    </div>

    <div class="toasts" aria-live="polite">
      <div v-for="t in store.toasts" :key="t.id" class="toast" :class="t.kind">{{ t.text }}</div>
    </div>
  </div>
</template>

<style scoped>
.shell {
  display: flex;
  height: 100vh;
  background: var(--bg);
}
.side {
  width: 240px;
  flex: 0 0 240px;
  display: flex;
  flex-direction: column;
  background: var(--bg-side);
  border-right: 1px solid var(--border);
  padding: 14px 10px 10px;
}
.brand {
  cursor: pointer;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 2px 8px 14px;
}
.brand-mark {
  width: 22px;
  height: 22px;
  border-radius: 6px;
  background: var(--accent);
  display: inline-block;
  position: relative;
}
.brand-mark::after {
  content: '';
  position: absolute;
  inset: 6px;
  border-radius: 3px;
  background: #fff;
  opacity: 0.85;
}
.brand-name {
  font-size: 15px;
  font-weight: 600;
  letter-spacing: 0.02em;
}
.search {
  position: relative;
  display: flex;
  align-items: center;
  margin: 0 4px 8px;
}
.search input {
  width: 100%;
  height: 30px;
  padding: 0 8px 0 28px;
  font-size: 12px;
  background: var(--bg-elev);
}
.i-search {
  position: absolute;
  left: 8px;
  font-style: normal;
  font-size: 13px;
  opacity: 0.5;
  pointer-events: none;
}
.tag-dot-side {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex: 0 0 8px;
  margin: 0 4px;
}
.nav-ico.sm {
  font-size: 11px;
}
.nav {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 2px;
  overflow-y: auto;
}
.nav-section {
  font-size: 11px;
  letter-spacing: 0.08em;
  color: var(--text-2);
  padding: 12px 10px 4px;
  text-transform: uppercase;
}
.nav-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  height: 32px;
  padding: 0 10px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text);
  text-decoration: none;
  text-align: left;
}
.nav-item:hover {
  background: rgba(0, 0, 0, 0.05);
}
.nav-item.active {
  background: var(--accent-soft);
  color: #2d2778;
  font-weight: 500;
}
.nav-item.sub {
  height: 28px;
  padding-left: 30px;
  font-size: 13px;
}
.nav-ico {
  width: 16px;
  text-align: center;
  opacity: 0.7;
  flex: 0 0 16px;
}
.nav-caret {
  transition: transform 0.15s;
}
.nav-caret.open {
  transform: rotate(90deg);
}
.nav-label {
  flex: 1;
  min-width: 0;
}
.nav-count {
  font-size: 12px;
  color: var(--text-2);
  font-variant-numeric: tabular-nums;
}
.nav-empty {
  padding: 6px 12px 6px 30px;
  font-size: 12px;
}
.nav-sources {
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.ellipsis {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  display: inline-block;
  flex: 0 0 7px;
}
.dot.offline {
  background: #d97706;
}
.side-foot {
  padding: 10px 10px 2px;
  font-size: 12px;
}
.main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
.content {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.toasts {
  position: fixed;
  right: 16px;
  bottom: 52px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  z-index: 50;
  pointer-events: none;
}
.toast {
  background: #2c2c2e;
  color: #fff;
  padding: 8px 12px;
  border-radius: 8px;
  font-size: 13px;
  max-width: 360px;
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.18);
}
.toast.error {
  background: var(--danger);
}
.toast.warn {
  background: #854f0b;
}
</style>
