<script setup lang="ts">
/**
 * 人物与宠物：左侧栏通过「人物 / 宠物」子栏目切换（路由 query.kind）。
 * 右侧用文件浏览器方式显示每个主体：先显示分组文件夹（人物 / 宠物），双击进入分组 → 显示照片；双击照片打开查看器。
 * 分组列表可在「关注分组 / 全部分组」之间切换：关注分组 = 已命名的分组（命名即关注）；改名时可从已命名标签下拉中选择。
 * 顶部提供「自动识别分组」：可识别全部（仅未识别增量）或仅语义搜索结果中的照片（不扫描全库）。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import type { AiStatus, PersonInfo, SemanticConfig } from '@shared/ai'
import type { PhotoIndexItem } from '@shared/types'
import { errMessage, useAppStore } from '../stores/app'
import { usePhotoStore } from '../stores/photos'
import type { Api } from '../api'
import PhotoTile from '../components/PhotoTile.vue'
import PhotoViewer from '../components/PhotoViewer.vue'
import SemanticSettingsForm from '../components/SemanticSettingsForm.vue'

const api = (window as unknown as { api: Api }).api
const app = useAppStore()
const photoStore = usePhotoStore()
const router = useRouter()
const route = useRoute()

/** 左侧栏「人物 / 宠物」子栏目：由路由 query.kind 决定（默认人物） */
const kind = computed<'person' | 'pet'>(() => (route.query.kind === 'pet' ? 'pet' : 'person'))

const status = ref<AiStatus | null>(null)
const viewerOpen = ref(false)
let offLib: (() => void) | null = null
let offTask: (() => void) | null = null
let statusTimer: number | null = null
let savedTimeline: { items: PhotoIndexItem[]; total: number; selectedId: number | null; scope: typeof photoStore.scope } | null = null

// ── 宠物/人物 分组数据 ──
const people = ref<PersonInfo[]>([])
const pets = ref<PersonInfo[]>([])
const showHidden = ref(false)
const SPECIES_ZH: Record<string, string> = {
  bird: '鸟', cat: '猫', dog: '狗', horse: '马', sheep: '羊', cow: '牛', elephant: '大象', bear: '熊', zebra: '斑马', giraffe: '长颈鹿'
}

/** 当前子栏目对应的分组列表 */
const groups = computed<PersonInfo[]>(() => (kind.value === 'pet' ? pets.value : people.value))

/** 分组列表视图：「关注分组」只显示已命名（关注）的分组；「全部分组」显示全部 */
type GroupFilter = 'followed' | 'all'
const groupFilter = ref<GroupFilter>('followed')
/** 当前分组列表中已命名的标签（去重、按出现顺序），供改名时下拉选择 */
const namedLabels = computed<string[]>(() => {
  const seen = new Set<string>()
  for (const p of groups.value) {
    const n = (p.name ?? '').trim()
    if (n) seen.add(n)
  }
  return [...seen]
})
/** 当前视图实际显示的分组 */
const visibleGroups = computed<PersonInfo[]>(() =>
  groupFilter.value === 'followed' ? groups.value.filter((p) => !!p.followed) : groups.value
)

function groupLabel(p: PersonInfo): string {
  if (p.name && p.name.trim()) return p.name
  if (p.kind === 'pet') {
    const sp = p.species ? SPECIES_ZH[p.species] ?? p.species : '宠物'
    return `${sp} #${p.id}`
  }
  return `未命名人物 #${p.id}`
}
/** 封面图版本号：每次识别/清空/刷新分组时递增，避免浏览器缓存旧 id 的裁剪图（id 在重识别后会复用） */
const coverVersion = ref(0)
function bumpCoverVersion(): void {
  coverVersion.value++
}
function coverUrl(p: PersonInfo): string {
  if (p.coverId == null) return ''
  const base = p.kind === 'pet' ? `photo://pet/${p.coverId}` : `photo://face/${p.coverId}`
  return `${base}?v=${coverVersion.value}-${p.count}`
}

/** 双击进入的分组（文件夹） */
const enteredGroup = ref<PersonInfo | null>(null)
const groupPhotos = ref<PhotoIndexItem[]>([])
const groupItems = ref<{ photoId: number; itemId: number }[]>([])
const groupLoading = ref(false)
const groupStarted = ref<number | null>(null)
/** 勾选的照片（用于批量移出分组） */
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
  const idx = groupPhotos.value.findIndex((x) => x.id === id)
  if (ev?.shiftKey && lastAnchorIndex >= 0 && idx >= 0) {
    const [a, b] = lastAnchorIndex < idx ? [lastAnchorIndex, idx] : [idx, lastAnchorIndex]
    const next = new Set(checkedIds.value)
    for (let i = a; i <= b; i++) next.add(groupPhotos.value[i].id)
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
  for (const it of groupPhotos.value) next.add(it.id)
  checkedIds.value = next
}
function clearChecked(): void {
  checkedIds.value = new Set()
  lastAnchorIndex = -1
}
function onSelectGroupPhoto(id: number, ev: MouseEvent): void {
  // 与时间线一致：按住 Ctrl/Shift 或已有勾选时点卡片切换勾选；否则仅记录起始照片（不影响双击打开）
  if (ev.ctrlKey || ev.metaKey || ev.shiftKey || checkedCount.value > 0) {
    toggleChecked(id, ev)
    return
  }
  groupStarted.value = id
}
/** 把勾选的照片移出当前人物/宠物分组（删除这些照片在该分组下的人脸/宠物记录） */
async function removeCheckedFromGroup(): Promise<void> {
  const g = enteredGroup.value
  const ids = [...checkedIds.value]
  if (!g || ids.length === 0) return
  try {
    const n = g.kind === 'pet' ? await api.pets.removePhotosFromGroup(g.id, ids) : await api.faces.removePhotosFromGroup(g.id, ids)
    clearChecked()
    await refresh()
    // 刷新当前分组照片列表；若该组因移空被删除则返回分组列表
    const cur = groups.value.find((p) => p.id === g.id)
    if (cur) await loadGroupPhotos(cur)
    else leaveGroup()
    app.toast(`已从「${groupLabel(g)}」移出 ${ids.length} 张照片（${n} 条记录）`)
  } catch (err) {
    app.toast(errMessage(err), 'error')
  }
}

async function loadGroupPhotos(p: PersonInfo): Promise<void> {
  groupLoading.value = true
  try {
    let list: { photoId: number; itemId: number }[]
    if (p.kind === 'pet') {
      const res = await api.pets.groupPhotos(p.id)
      list = res.map((x) => ({ photoId: x.photoId, itemId: x.itemId }))
      groupItems.value = list
    } else {
      const res = await api.faces.personPhotos(p.id)
      list = res.map((x) => ({ photoId: x.photoId, itemId: x.faceId }))
      groupItems.value = []
    }
    // 一次批量查索引项（按分组照片顺序排列），避免逐张 getDetail 的大量 IPC 往返
    const res = await api.photos.index({ ids: list.map((x) => x.photoId), sort: 'taken_desc' }, 0, Math.max(1, list.length))
    const byId = new Map(res.items.map((it) => [it.id, it]))
    groupPhotos.value = list.map((x) => byId.get(x.photoId)).filter((it): it is PhotoIndexItem => !!it)
  } catch (err) {
    app.toast(errMessage(err), 'error')
  } finally {
    groupLoading.value = false
  }
}

async function enterGroup(p: PersonInfo): Promise<void> {
  enteredGroup.value = p
  groupStarted.value = null
  clearChecked()
  await loadGroupPhotos(p)
}

function leaveGroup(): void {
  enteredGroup.value = null
  groupPhotos.value = []
  groupItems.value = []
  groupStarted.value = null
  clearChecked()
}

function openGroupPhoto(p: PhotoIndexItem): void {
  groupStarted.value = p.id
  if (!savedTimeline) {
    savedTimeline = {
      items: [...photoStore.items],
      total: photoStore.total,
      selectedId: photoStore.selectedId,
      scope: { ...photoStore.scope }
    }
  }
  photoStore.items = groupPhotos.value
  photoStore.total = groupPhotos.value.length
  photoStore.maxPageReached = true
  photoStore.selectedId = p.id
  viewerOpen.value = true
}

function closeViewer(): void {
  viewerOpen.value = false
  photoStore.selectedId = null
  photoStore.maxPageReached = false
  if (savedTimeline) {
    photoStore.items = savedTimeline.items
    photoStore.total = savedTimeline.total
    photoStore.selectedId = savedTimeline.selectedId
    photoStore.scope = savedTimeline.scope
    savedTimeline = null
  }
}

// 关闭查看器时：把照片顺序按“从当前查看的那张开始”轮转，方便继续左右浏览
watch(viewerOpen, (open) => {
  if (open) return
  const started = groupStarted.value
  groupStarted.value = null
  if (started != null && groupPhotos.value.length > 1) {
    const idx = groupPhotos.value.findIndex((x) => x.id === started)
    if (idx > 0) groupPhotos.value = [...groupPhotos.value.slice(idx), ...groupPhotos.value.slice(0, idx)]
  }
})

// 切换「人物 / 宠物」子栏目时退出已进入的分组，并清掉未完成的改名/合并状态（id 在另一栏可能指向别的分组）
watch(kind, () => {
  leaveGroup()
  renamingId.value = null
  mergeFrom.value = null
})

// ── 分组管理（改名 / 合并 / 隐藏 / 剔除） ──
const renamingId = ref<number | null>(null)
const renameText = ref('')
const mergeFrom = ref<number | null>(null)
const splitId = ref(0)

function startRename(p: PersonInfo): void {
  renamingId.value = p.id
  renameText.value = p.name ?? ''
}
/** 改名时从「已命名的标签」下拉中选择（选中即填入输入框，仍需回车/点击别处保存） */
function pickRenameLabel(e: Event): void {
  const v = (e.target as HTMLSelectElement).value
  if (v) renameText.value = v
  ;(e.target as HTMLSelectElement).value = ''
}
/** 改名行失焦：只有焦点移到行内以外的地方才自动保存（点右侧「已命名标签」下拉时不保存） */
function onRenameFocusOut(e: FocusEvent, p: PersonInfo): void {
  const next = e.relatedTarget as Node | null
  const row = e.currentTarget as HTMLElement
  if (next && row.contains(next)) return
  void saveRename(p)
}
async function saveRename(p: PersonInfo): Promise<void> {
  const name = renameText.value.trim()
  renamingId.value = null
  try {
    if (p.kind === 'pet') await api.pets.renameGroup(p.id, name || null)
    else await api.faces.renamePerson(p.id, name || null)
    if (enteredGroup.value?.id === p.id) enteredGroup.value = { ...enteredGroup.value, name: name || null }
    await refresh()
    if (!name) app.toast('已取消命名（不再是关注分组）')
    else app.toast(`已命名为「${name}」（已加入关注分组）`)
  } catch (err) {
    app.toast(errMessage(err), 'error')
  }
}

async function toggleHide(p: PersonInfo): Promise<void> {
  try {
    if (p.kind === 'pet') await api.pets.hideGroup(p.id, !p.hidden)
    else await api.faces.hidePerson(p.id, !p.hidden)
    if (enteredGroup.value?.id === p.id && !p.hidden) leaveGroup()
    await refresh()
    // 隐去当前分组后，进行中的合并/改名状态清掉
    if (mergeFrom.value === p.id) mergeFrom.value = null
    if (renamingId.value === p.id) renamingId.value = null
    app.toast(p.hidden ? '已恢复显示' : '已隐藏（勾选“显示已隐藏”可恢复）')
  } catch (err) {
    app.toast(errMessage(err), 'error')
  }
}

function beginMerge(p: PersonInfo): void {
  mergeFrom.value = p.id
  app.toast(`选择要并入「${groupLabel(p)}」的另一个${p.kind === 'pet' ? '宠物' : '人物'}分组（再次点击取消）`)
}
async function pickMergeTarget(target: PersonInfo): Promise<void> {
  const from = mergeFrom.value
  if (from == null) return
  if (target.id === from) {
    mergeFrom.value = null
    return
  }
  try {
    if (target.kind === 'pet') await api.pets.mergeGroups(from, target.id)
    else await api.faces.mergePeople(from, target.id)
    mergeFrom.value = null
    if (enteredGroup.value?.id === from) enteredGroup.value = target
    await refresh()
    app.toast(`已合并到「${groupLabel(target)}」`)
  } catch (err) {
    app.toast(errMessage(err), 'error')
  }
}

/** 从当前分组里剔除一个误聚的条目（不是同一个人 / 同一只宠物） */
async function splitItem(): Promise<void> {
  const itemId = splitId.value
  const g = enteredGroup.value
  if (!itemId || !g) return
  splitId.value = 0
  try {
    if (g.kind === 'pet') await api.pets.removeItem(itemId)
    else await api.faces.detachFace(itemId)
    await refresh()
    const cur = groups.value.find((p) => p.id === g.id)
    if (cur) await enterGroup(cur)
    else leaveGroup()
    app.toast('已剔除这个条目')
  } catch (err) {
    app.toast(errMessage(err), 'error')
  }
}

// ── 自动识别分组（范围：人物/宠物默认按语义类别筛选候选，不扫描全库；也可选全部增量或仅语义搜索结果） ──
type ScopeMode = 'all' | 'semantic' | 'pet-semantic'
const recognizeScope = ref<ScopeMode>(kind.value === 'pet' ? 'pet-semantic' : 'all')
const recognizeQuery = ref('')
const recognizeBusy = ref(false)

// ── 语义搜索标签设置（默认标签 + 自动标签参数；点击「语义搜索标签设置…」弹出） ──
const semanticCfg = ref<SemanticConfig | null>(null)
const labelSettingsOpen = ref(false)
/** 当前子栏目（人物/宠物）的默认语义搜索标签 */
const defaultSearchLabels = computed<string[]>(() => {
  const c = semanticCfg.value
  if (!c) return []
  return kind.value === 'pet' ? c.petSearchLabels : c.personSearchLabels
})
/** 首次打开「仅语义搜索结果」时若还没填搜索词，用第一个默认标签预填 */
function applyDefaultSearchLabel(): void {
  if (!recognizeQuery.value.trim() && defaultSearchLabels.value.length > 0) {
    recognizeQuery.value = defaultSearchLabels.value[0]
  }
}
async function loadSemanticConfig(): Promise<void> {
  try {
    semanticCfg.value = await api.ai.semanticConfig()
  } catch {
    /* ignore：配置加载失败时界面仍可用手动输入 */
  }
}
function openLabelSettings(): void {
  labelSettingsOpen.value = true
  window.addEventListener('keydown', onLabelDialogKey)
}
function closeLabelSettings(): void {
  labelSettingsOpen.value = false
  window.removeEventListener('keydown', onLabelDialogKey)
}
function onLabelDialogKey(e: KeyboardEvent): void {
  if (e.key === 'Escape') {
    e.stopPropagation()
    closeLabelSettings()
  }
}
function onSemanticSaved(cfg: SemanticConfig): void {
  semanticCfg.value = cfg
  // 已保存的默认标签可能变化：当前搜索词不在新的默认标签里且原为空时，补成第一个默认标签
  if (recognizeScope.value === 'semantic' && !recognizeQuery.value.trim()) applyDefaultSearchLabel()
}

const currentReady = computed(() => (kind.value === 'pet' ? !!status.value?.pet?.ready : !!status.value?.face?.ready))
const currentRunning = computed(() => (kind.value === 'pet' ? !!status.value?.pet?.running : !!status.value?.face?.running))
const semanticReady = computed(() => !!status.value?.clip.ready)

// 切换人物/宠物时重置范围（宠物默认语义类别候选；人物默认全部照片增量，可另选「仅语义搜索结果」）
watch(kind, (k) => {
  recognizeScope.value = k === 'pet' ? 'pet-semantic' : 'all'
  recognizeQuery.value = ''
})

// 切到「仅语义搜索结果」且没有输入时，自动填入该子栏目的第一个默认搜索标签（对用户可见，不再是空白）
watch(recognizeScope, (s) => {
  if (s === 'semantic') applyDefaultSearchLabel()
})

/** 宠物：先按常见动物/宠物类别做语义搜索得到候选照片，再只在候选中做宠物检测与个体分组 */
async function startPetSemantic(): Promise<void> {
  const res = await api.pets.startSemantic()
  if (res.message || res.taskId == null) {
    app.toast(res.message || '没有找到候选照片', 'warn')
    return
  }
  app.toast(
    `已按常见动物类别（${res.queries.slice(0, 6).join('、')}${res.queries.length > 6 ? ' 等' : ''}）筛选出 ${res.candidates} 张候选照片，并开始宠物识别与分组`
  )
  await refresh()
}

async function startRecognize(): Promise<void> {
  if (recognizeBusy.value) return
  if (!currentReady.value) {
    app.toast(kind.value === 'pet' ? '宠物模型未就绪，请到「AI 模型与设置」下载' : '人脸模型未就绪，请到「AI 模型与设置」下载', 'warn')
    return
  }
  if (kind.value === 'pet' && recognizeScope.value === 'pet-semantic' && semanticReady.value === false) {
    app.toast('语义模型未就绪，无法按常见动物类别筛选候选；请到「AI 模型与设置」下载语义模型并生成图像嵌入', 'warn')
    return
  }
  let ids: number[] | null = null
  if (recognizeScope.value === 'semantic') {
    let q = recognizeQuery.value.trim()
    if (!q) {
      applyDefaultSearchLabel()
      q = recognizeQuery.value.trim()
    }
    if (!q) {
      app.toast('请输入语义搜索词，或在「语义搜索标签设置」中添加默认标签（例如：人像、人物、猫、狗）', 'warn')
      return
    }
    if (!semanticReady.value) {
      app.toast('语义模型未就绪，无法按语义结果识别；请到「AI 模型与设置」下载并生成嵌入', 'warn')
      return
    }
    recognizeBusy.value = true
    try {
      // 与时间线 / AI 模型页语义搜索使用同一配置（返回上限 / 阈值见语义搜索标签设置）与当前来源路径过滤，
      // 保证「各处看到的语义搜索结果」与「限定识别的照片」数量一致
      const hits = await api.ai.semanticSearch(q, undefined, app.selectedSourceId)
      ids = hits.map((h) => h.id)
    } catch (err) {
      app.toast(errMessage(err), 'error')
      recognizeBusy.value = false
      return
    }
    if (ids.length === 0) {
      app.toast('语义搜索没有找到相关照片，换一个词试试，或改用「全部照片」范围', 'warn')
      recognizeBusy.value = false
      return
    }
  }
  if (kind.value === 'pet' && recognizeScope.value === 'pet-semantic') {
    recognizeBusy.value = true
    try {
      await startPetSemantic()
    } catch (err) {
      app.toast(errMessage(err), 'error')
    } finally {
      recognizeBusy.value = false
    }
    return
  }
  try {
    if (kind.value === 'pet') await api.pets.start(ids)
    else await api.faces.start(ids)
    app.toast(
      ids
        ? `已对 ${ids.length} 张语义搜索结果开始${kind.value === 'pet' ? '宠物' : '人脸'}识别（含已识别过的照片重算），完成后自动聚类`
        : `已开始${kind.value === 'pet' ? '宠物' : '人脸'}识别（仅处理尚未识别的照片），进度在底部任务栏`
    )
    await refresh()
  } catch (err) {
    app.toast(errMessage(err), 'error')
  } finally {
    recognizeBusy.value = false
  }
}

async function resetRecognize(): Promise<void> {
  if (recognizeBusy.value) return
  const isPet = kind.value === 'pet'
  if (
    !window.confirm(
      `确定清空全部${isPet ? '宠物' : '人脸和人物'}结果并重新识别吗？\n（关注分组及其已保存的特征模板会保留，重新识别后仍按关注模板自动认回）`
    )
  )
    return
  recognizeBusy.value = true
  try {
    if (isPet) await api.pets.reset()
    else await api.faces.reset()
    leaveGroup()
    await refresh()
    if (isPet) {
      // 宠物重新识别同样先按常见动物类别语义筛选候选，避免全库遍历
      if (semanticReady.value) await startPetSemantic()
      else await api.pets.start()
      app.toast('已清空并重新开始宠物识别（关注分组保留，按模板认回）')
    } else {
      await api.faces.start()
      app.toast('已清空并重新开始人脸识别（关注分组保留，按模板认回）')
    }
  } catch (err) {
    app.toast(errMessage(err), 'error')
  } finally {
    recognizeBusy.value = false
  }
}

async function refresh(): Promise<void> {
  try {
    status.value = await api.ai.status()
    const fl = await api.faces.listPeople(showHidden.value)
    people.value = fl
    const pl = await api.pets.listGroups(showHidden.value)
    pets.value = pl
    bumpCoverVersion()
    if (enteredGroup.value) {
      const cur = groups.value.find((p) => p.id === enteredGroup.value!.id)
      if (cur) enteredGroup.value = cur
      else leaveGroup()
    }
  } catch (err) {
    app.toast(errMessage(err), 'error')
  }
}

function startStatusPolling(): void {
  if (statusTimer != null) return
  statusTimer = window.setInterval(() => {
    if (!status.value?.face?.running && !status.value?.pet?.running) stopStatusPolling()
    void refresh()
  }, 1000)
}
function stopStatusPolling(): void {
  if (statusTimer != null) {
    window.clearInterval(statusTimer)
    statusTimer = null
  }
}

function goModels(): void {
  void router.push('/models')
}

onMounted(async () => {
  offLib = api.events.onLibraryChanged((p) => {
    if (p.reason === 'faces' || p.reason === 'pets' || p.reason === 'groups' || p.reason === 'aiModel' || p.reason === 'embeddings') {
      void refresh()
    }
    if (p.reason === 'aiConfig') void loadSemanticConfig()
  })
  offTask = api.events.onTaskUpdate((t) => {
    if (t.type === 'FACE' || t.type === 'PET') {
      if (t.status === 'done' || t.status === 'failed' || t.status === 'canceled' || t.status === 'paused') {
        void refresh()
        if (t.status === 'done' && enteredGroup.value) void loadGroupPhotos(enteredGroup.value)
      } else {
        startStatusPolling()
      }
    }
  })
  await Promise.all([refresh(), loadSemanticConfig()])
  if (status.value?.face?.running || status.value?.pet?.running) startStatusPolling()
})
onBeforeUnmount(() => {
  offLib?.()
  offTask?.()
  stopStatusPolling()
  window.removeEventListener('keydown', onLabelDialogKey)
  if (viewerOpen.value) closeViewer()
})
</script>

<template>
  <section class="page scroll-y">
    <header class="page-head">
      <h1>{{ kind === 'pet' ? '宠物' : '人物' }}</h1>
    </header>

    <!-- 自动识别分组 -->
    <div class="card">
      <div class="row">
        <span class="muted small">自动识别 {{ kind === 'pet' ? '宠物' : '人脸与人物' }}</span>
        <select v-model="recognizeScope" aria-label="识别范围" :disabled="recognizeBusy">
          <option v-if="kind === 'pet'" value="pet-semantic">常见动物类别语义筛选（推荐，不扫描全库）</option>
          <option value="all">全部照片（仅尚未识别的，增量）</option>
          <option value="semantic">仅语义搜索结果（不扫描全库）</option>
        </select>
        <template v-if="recognizeScope === 'semantic'">
          <input
            v-model="recognizeQuery"
            class="scope-query"
            type="text"
            :placeholder="kind === 'pet' ? '语义搜索词，例如：猫、狗' : '语义搜索词，例如：人像、人物'"
            aria-label="语义搜索词"
            :disabled="recognizeBusy"
            @keydown.enter.prevent="startRecognize"
          />
        </template>
        <button class="btn primary" type="button" :disabled="recognizeBusy || currentRunning" @click="startRecognize">
          {{ recognizeBusy ? '处理中…' : currentRunning ? '识别中…' : '开始自动识别' }}
        </button>
        <button class="btn" type="button" title="设置语义搜索默认标签与自动标签参数（阈值 / 词表 / 结果上限）" @click="openLabelSettings">
          语义搜索标签设置…
        </button>
        <span class="spacer"></span>
        <button class="btn small" :disabled="recognizeBusy || currentRunning" @click="resetRecognize">清空并重新识别</button>
        <button class="btn small" type="button" @click="goModels">AI 模型与设置 →</button>
      </div>
      <!-- 仅语义搜索结果：显示默认语义搜索标签（点击即填入搜索词；可在「语义搜索标签设置…」中增删） -->
      <div v-if="recognizeScope === 'semantic'" class="row scope-labels">
        <span class="muted small">默认标签：</span>
        <template v-if="defaultSearchLabels.length">
          <button
            v-for="label in defaultSearchLabels"
            :key="label"
            type="button"
            class="scope-label-chip"
            :class="{ active: recognizeQuery.trim() === label }"
            :title="`使用「${label}」进行语义搜索`"
            :disabled="recognizeBusy"
            @click="recognizeQuery = label"
          >
            {{ label }}
          </button>
        </template>
        <span v-else class="muted small">还没有默认标签，请点击「语义搜索标签设置…」添加</span>
        <button type="button" class="link-btn" @click="openLabelSettings">编辑默认标签…</button>
      </div>
      <div v-else-if="recognizeScope === 'pet-semantic'" class="row scope-labels">
        <span class="muted small">
          默认标签：{{ defaultSearchLabels.join('、') || '（未设置）' }}
        </span>
        <button type="button" class="link-btn" @click="openLabelSettings">编辑默认标签…</button>
      </div>
      <div class="row">
        <template v-if="kind === 'pet'">
          <span class="badge" :class="status?.pet?.ready ? 'ok' : 'warn'">{{ status?.pet?.ready ? '宠物模型已就绪' : status?.pet?.reason || '宠物模型未下载' }}</span>
          <span class="muted small">已检测 {{ status?.pet?.totalPets ?? 0 }} 个宠物 · {{ status?.pet?.groupCount ?? 0 }} 个分组 · 未识别照片 {{ status?.pet?.pendingPhotos ?? 0 }} 张</span>
        </template>
        <template v-else>
          <span class="badge" :class="status?.face?.ready ? 'ok' : 'warn'">{{ status?.face?.ready ? '人脸模型已就绪' : status?.face?.reason || '人脸模型未下载' }}</span>
          <span class="muted small">
            已检测 {{ status?.face?.totalFaces ?? 0 }} 张人脸 · {{ status?.face?.peopleCount ?? 0 }} 个人物
            · 未识别照片 {{ status?.face?.pendingPhotos ?? 0 }} 张
          </span>
        </template>
        <span class="spacer"></span>
        <label class="muted small check-line">
          <input v-model="showHidden" type="checkbox" @change="refresh()" /> 显示已隐藏
        </label>
      </div>
    </div>

    <!-- 文件浏览器：分组文件夹列表 -->
    <div v-if="!enteredGroup" class="browser">
      <div class="browser-bar">
        <div class="seg" role="tablist" aria-label="分组视图">
          <button
            class="seg-btn"
            :class="{ active: groupFilter === 'followed' }"
            role="tab"
            :aria-selected="groupFilter === 'followed'"
            type="button"
            @click="groupFilter = 'followed'"
          >
            关注分组
          </button>
          <button
            class="seg-btn"
            :class="{ active: groupFilter === 'all' }"
            role="tab"
            :aria-selected="groupFilter === 'all'"
            type="button"
            @click="groupFilter = 'all'"
          >
            全部分组
          </button>
        </div>
        <span class="path-text">{{ groupFilter === 'followed' ? '关注分组' : '全部分组' }}（{{ kind === 'pet' ? '宠物' : '人物' }}）</span>
        <span class="muted small">
          {{ visibleGroups.length }} 个分组 · 双击文件夹进入
          <template v-if="groupFilter === 'followed'"> · 给分组命名即加入关注（特征会保存，后续新照片优先匹配）</template>
        </span>
      </div>
      <div v-if="groupLoading && groups.length === 0" class="empty muted">正在加载…</div>
      <div v-else-if="visibleGroups.length === 0" class="empty muted">
        <template v-if="groupFilter === 'followed' && groups.length > 0">
          <p class="empty-line">暂无关注分组：点击「全部分组」，给想要关注的分组命名（或在「改名」里从已命名标签下拉中选择）即可。</p>
          <button class="btn small" type="button" @click="groupFilter = 'all'">查看全部分组</button>
        </template>
        <template v-else>
          <p class="empty-line">
            {{ currentRunning
              ? '正在检测与聚类，完成后会在这里显示文件夹…'
              : (kind === 'pet'
                ? (status?.pet?.totalPets ? '暂时没有聚出宠物分组。' : '还没有宠物分组。点击上方「开始自动识别」（默认先按常见动物类别语义筛选候选照片）。')
                : (status?.face?.totalFaces ? '暂时没有聚出人物分组。' : '还没有人物分组。点击上方「开始自动识别」，可只对语义搜索结果识别。')) }}
          </p>
        </template>
      </div>
      <div v-else class="folder-grid">
        <div
          v-for="p in visibleGroups"
          :key="p.id"
          class="folder-card"
          :class="{ 'merge-source': mergeFrom === p.id, merging: mergeFrom != null && mergeFrom !== p.id }"
          role="button"
          tabindex="0"
          :title="`${groupLabel(p)}（双击进入）`"
          :aria-label="`${groupLabel(p)} 文件夹`"
          @dblclick="mergeFrom != null ? pickMergeTarget(p) : enterGroup(p)"
          @keydown.enter.prevent="mergeFrom != null ? pickMergeTarget(p) : enterGroup(p)"
          @click="mergeFrom != null ? pickMergeTarget(p) : undefined"
        >
          <div class="folder-icon">
            <img v-if="p.coverId != null" :src="coverUrl(p)" :alt="groupLabel(p)" loading="lazy" draggable="false" />
            <span v-else class="folder-ico" aria-hidden="true">{{ p.kind === 'pet' ? '🐾' : '👤' }}</span>
          </div>
          <div class="folder-meta">
            <template v-if="renamingId === p.id">
              <div class="rename-row" @click.stop @focusout="onRenameFocusOut($event, p)">
                <input
                  v-model="renameText"
                  class="person-name-input"
                  type="text"
                  :placeholder="p.kind === 'pet' ? '给宠物起个名字' : '输入名字'"
                  maxlength="24"
                  autofocus
                  @keydown.enter.prevent.stop="saveRename(p)"
                  @keydown.esc.prevent.stop="renamingId = null"
                />
                <select
                  class="rename-pick"
                  aria-label="从已命名的标签选择"
                  title="已命名的标签"
                  @mousedown.stop
                  @change="pickRenameLabel($event)"
                >
                  <option value="">已命名标签…</option>
                  <option v-for="n in namedLabels" :key="n" :value="n">{{ n }}</option>
                </select>
              </div>
            </template>
            <template v-else>
              <span class="folder-name ellipsis" :title="groupLabel(p)">{{ groupLabel(p) }}</span>
            </template>
            <span class="folder-count">
              {{ p.photoCount }} 张照片<template v-if="p.followed"> · 关注</template>
            </span>
          </div>
          <div class="folder-actions" @click.stop>
            <button class="mini-btn" title="改名" @click="startRename(p)">改名</button>
            <button v-if="mergeFrom == null" class="mini-btn" title="合并到另一个分组" @click="beginMerge(p)">合并</button>
            <button class="mini-btn" title="隐藏" @click="toggleHide(p)">{{ p.hidden ? '显示' : '隐藏' }}</button>
          </div>
        </div>
      </div>
      <div v-if="mergeFrom != null" class="row merge-bar">
        <span class="muted small">正在把另一个分组合并到「{{ groupLabel(groups.find((x) => x.id === mergeFrom) || ({ id: mergeFrom, kind: kind, name: null, coverId: null, species: null, count: 0, photoCount: 0, hidden: false, followed: false } as PersonInfo)) }}」：点击目标文件夹完成合并</span>
        <button class="btn small" @click="mergeFrom = null">取消</button>
      </div>
    </div>

    <!-- 文件浏览器：进入的分组（照片列表） -->
    <div v-else class="browser">
      <div class="browser-bar">
        <button class="btn small" type="button" @click="leaveGroup">← 返回分组</button>
        <span class="path-text">{{ groupLabel(enteredGroup) }}</span>
        <span class="muted small">{{ groupPhotos.length }} 张照片 · 双击照片打开查看器</span>
        <span class="spacer"></span>
        <label v-if="enteredGroup.kind === 'pet' && groupItems.length" class="muted small">
          <select v-model.number="splitId" class="split-select" aria-label="选择要剔除的宠物条目">
            <option :value="0">这条记录…</option>
            <option v-for="f in groupItems" :key="f.itemId" :value="f.itemId">照片 #{{ f.photoId }}</option>
          </select>
          <button class="btn small" :disabled="!splitId" @click="splitItem">不是同一只，剔除</button>
        </label>
        <template v-if="renamingId === enteredGroup.id">
          <div class="rename-row" @click.stop @focusout="onRenameFocusOut($event, enteredGroup)">
            <input
              v-model="renameText"
              class="person-name-input"
              type="text"
              :placeholder="enteredGroup.kind === 'pet' ? '给宠物起个名字' : '输入名字'"
              maxlength="24"
              autofocus
              @keydown.enter.prevent.stop="saveRename(enteredGroup)"
              @keydown.esc.prevent.stop="renamingId = null"
            />
            <select class="rename-pick" aria-label="从已命名的标签选择" title="已命名的标签" @mousedown.stop @change="pickRenameLabel($event)">
              <option value="">已命名标签…</option>
              <option v-for="n in namedLabels" :key="n" :value="n">{{ n }}</option>
            </select>
          </div>
        </template>
        <button v-else class="btn small" @click="startRename(enteredGroup)">改名</button>
        <button class="btn small" @click="beginMerge(enteredGroup)">合并到别的分组</button>
      </div>
      <div v-if="groupLoading" class="empty muted">正在加载…</div>
      <div v-else-if="groupPhotos.length === 0" class="empty muted">没有可显示的照片（可能已从磁盘移除）。</div>
      <template v-else>
        <div v-if="checkedCount > 0" class="batchbar" role="toolbar" aria-label="批量操作">
          <span class="batch-count">已选择 {{ checkedCount }} 张</span>
          <button class="btn small" @click="checkAllLoaded()">全选已加载</button>
          <button class="btn small" @click="clearChecked()">取消选择</button>
          <span class="batch-sep"></span>
          <button class="btn small danger" @click="removeCheckedFromGroup">移出「{{ groupLabel(enteredGroup) }}」</button>
        </div>
        <div class="photo-grid">
          <PhotoTile
            v-for="p in groupPhotos"
            :key="p.id"
            :photo="p"
            :size="170"
            :selected="viewerOpen && photoStore.selectedId === p.id"
            :checked="checkedIds.has(p.id)"
            @select="(ev) => onSelectGroupPhoto(p.id, ev)"
            @open="openGroupPhoto(p)"
            @toggle-check="(ev) => toggleChecked(p.id, ev)"
          />
        </div>
      </template>
    </div>

    <PhotoViewer v-if="viewerOpen" @close="closeViewer" />

    <!-- 语义搜索标签设置弹窗（默认搜索标签 + 自动标签阈值 / 词表 / 语义搜索参数） -->
    <div
      v-if="labelSettingsOpen"
      class="label-dialog-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="语义搜索标签设置"
      @click.self="closeLabelSettings"
    >
      <div class="label-dialog">
        <header class="label-dialog-head">
          <h2>语义搜索标签设置</h2>
          <button type="button" class="btn small" title="关闭 (Esc)" @click="closeLabelSettings">✕ 关闭</button>
        </header>
        <div class="label-dialog-body scroll-y">
          <SemanticSettingsForm :initial-kind="kind" @saved="onSemanticSaved" />
        </div>
      </div>
    </div>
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
.card {
  background: var(--bg-elev);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 14px 16px;
  margin-bottom: 14px;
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
.small {
  font-size: 12px;
}
.scope-query {
  flex: 1;
  min-width: 220px;
}
.scope-labels {
  gap: 6px;
  margin: 2px 0 0;
}
.scope-label-chip {
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text);
  border-radius: 999px;
  padding: 1px 9px;
  font-size: 12px;
  line-height: 1.7;
}
.scope-label-chip:hover:not(:disabled) {
  border-color: var(--accent);
  background: var(--accent-soft);
}
.scope-label-chip.active {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: #2d2778;
  font-weight: 500;
}
.link-btn {
  border: none;
  background: transparent;
  color: var(--accent);
  font-size: 12px;
  padding: 0 2px;
  text-decoration: underline;
}
.label-dialog-backdrop {
  position: fixed;
  inset: 0;
  z-index: 95;
  background: rgba(17, 17, 19, 0.5);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
}
.label-dialog {
  width: min(900px, 100%);
  max-height: min(86vh, 780px);
  background: var(--bg-elev);
  color: var(--text);
  border-radius: 12px;
  box-shadow: 0 18px 60px rgba(0, 0, 0, 0.35);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.label-dialog-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 16px;
  border-bottom: 1px solid var(--border);
  flex: 0 0 auto;
}
.label-dialog-head h2 {
  font-size: 15px;
  font-weight: 600;
  margin: 0;
}
.label-dialog-body {
  padding: 14px 18px 18px;
  overflow-y: auto;
  min-height: 0;
}
.check-line {
  display: flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
}
.empty {
  padding: 24px 0;
  font-size: 13px;
}
/* ── 文件浏览器 ── */
.browser {
  background: var(--bg-elev);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 12px 14px 16px;
  min-height: 200px;
}
.browser-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 2px 2px 12px;
  border-bottom: 1px solid var(--border);
  margin-bottom: 12px;
  flex-wrap: wrap;
}
.path-text {
  font-size: 14px;
  font-weight: 600;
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
  height: 28px;
  padding: 0 10px;
  font-size: 13px;
  color: var(--text-2);
  cursor: pointer;
}
.seg-btn.active {
  background: var(--accent-soft);
  color: #2d2778;
  font-weight: 500;
}
.rename-row {
  display: flex;
  align-items: center;
  gap: 4px;
  width: 100%;
}
.rename-pick {
  flex: 0 0 auto;
  max-width: 84px;
  height: 24px;
  font-size: 11px;
  padding: 0 2px;
}
.folder-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: 12px;
}
.folder-card {
  width: 100%;
  min-width: 0;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--bg);
  padding: 10px 10px 8px;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  align-items: center;
  user-select: none;
  transition: border-color 0.12s, box-shadow 0.12s;
}
.folder-card:hover {
  border-color: var(--accent);
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.06);
}
.folder-card:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}
.folder-card.merge-source {
  opacity: 0.5;
}
.folder-card.merging {
  outline: 1px dashed var(--accent);
}
.folder-icon {
  position: relative;
  width: 118px;
  height: 96px;
  border-radius: 8px;
  overflow: hidden;
  background: #ecebe6;
  display: flex;
  align-items: center;
  justify-content: center;
}
.folder-icon img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
.folder-ico {
  font-size: 34px;
  opacity: 0.55;
}
.folder-meta {
  width: 100%;
  padding-top: 8px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.folder-name {
  font-size: 13px;
  font-weight: 500;
}
.folder-count {
  font-size: 11px;
  color: var(--text-2);
}
.person-name-input {
  width: 100%;
  height: 24px;
  font-size: 12px;
  padding: 0 4px;
}
.folder-actions {
  display: flex;
  gap: 4px;
  margin-top: 6px;
}
.mini-btn {
  border: 1px solid var(--border);
  background: var(--bg-elev);
  color: var(--text-2);
  border-radius: 6px;
  font-size: 11px;
  padding: 1px 6px;
  cursor: pointer;
  line-height: 1.5;
}
.mini-btn:hover {
  color: var(--text);
  border-color: var(--accent);
}
.empty-line {
  margin: 0 0 8px;
}
.merge-bar {
  margin-top: 12px;
  margin-bottom: 0;
}
.split-select {
  height: 24px;
  font-size: 12px;
  margin-right: 6px;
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
