<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useAppStore } from '../stores/app'
import { useLibraryStore } from '../stores/library'
import type { AlbumInfo } from '@shared/types'
import type { SmartAlbumRule, RuleCondition, RuleField, RuleOperator, RuleGroup } from '@shared/smart-album'
import { describeRule, validateRule } from '@shared/smart-album'

const api = (window as unknown as { api: import('../api').Api }).api
const app = useAppStore()
const lib = useLibraryStore()
/** 只管理用户标签（source != 'ai'）；AI 标签在「智能分类」的自动分类里展示 */
const userTags = computed(() => lib.tags.filter((t) => t.source !== 'ai'))

// ── 创建手动相册 ──
const newManualName = ref('')
async function createManual(): Promise<void> {
  const name = newManualName.value.trim()
  if (!name) return
  const ok = await lib.guarded(() => lib.createManualAlbum(name))
  if (ok) {
    newManualName.value = ''
    app.toast(`已创建相册「${ok.name}」`)
  }
}

// ── 智能相册构建器 ──
interface ConditionDraft {
  id: number
  field: RuleField
  op: RuleOperator
  valueText: string
  valueBool: boolean
  mode: 'and' | 'or'
}
let draftSeq = 0
const newSmartName = ref('')
const conditions = ref<ConditionDraft[]>([{ id: ++draftSeq, field: 'rating', op: 'gte', valueText: '4', valueBool: true, mode: 'and' }])

const FIELD_OPTIONS: { value: RuleField; label: string; kind: 'number' | 'bool' | 'text' | 'tag' }[] = [
  { value: 'rating', label: '评分（0-5）', kind: 'number' },
  { value: 'favorite', label: '收藏', kind: 'bool' },
  { value: 'tag', label: '标签', kind: 'tag' },
  { value: 'takenAt', label: '拍摄时间（时间戳）', kind: 'number' },
  { value: 'sourceId', label: '来源 ID', kind: 'number' },
  { value: 'cameraModel', label: '相机型号', kind: 'text' },
  { value: 'text', label: '文件名包含', kind: 'text' },
  { value: 'ext', label: '格式（jpg/png）', kind: 'text' },
  { value: 'width', label: '宽度 ≥', kind: 'number' },
  { value: 'height', label: '高度 ≥', kind: 'number' },
  { value: 'hasExif', label: '有 EXIF', kind: 'bool' },
  { value: 'hasGps', label: '有 GPS', kind: 'bool' }
]

function fieldKind(f: RuleField): 'number' | 'bool' | 'text' | 'tag' {
  return FIELD_OPTIONS.find((o) => o.value === f)?.kind ?? 'text'
}

function opsFor(field: RuleField): { value: RuleOperator; label: string }[] {
  const kind = fieldKind(field)
  if (kind === 'bool') return [{ value: 'eq', label: '为' }]
  if (kind === 'number') {
    return [
      { value: 'gte', label: '≥' },
      { value: 'lte', label: '≤' },
      { value: 'eq', label: '=' },
      { value: 'gt', label: '>' },
      { value: 'lt', label: '<' }
    ]
  }
  return [
    { value: 'eq', label: '等于' },
    { value: 'contains', label: '包含' },
    { value: 'ne', label: '不等于' }
  ]
}

function addCondition(): void {
  const prev = conditions.value[conditions.value.length - 1]
  conditions.value.push({ id: ++draftSeq, field: 'rating', op: 'gte', valueText: '4', valueBool: true, mode: prev?.mode ?? 'and' })
}
function removeCondition(id: number): void {
  conditions.value = conditions.value.filter((c) => c.id !== id)
  if (conditions.value.length === 0) addCondition()
}
function onFieldChange(c: ConditionDraft): void {
  const ops = opsFor(c.field)
  if (!ops.some((o) => o.value === c.op)) c.op = ops[0].value
  if (fieldKind(c.field) === 'number' && (c.valueText === '' || c.valueText === '4' || c.valueText === '5')) c.valueText = '0'
  if (fieldKind(c.field) === 'tag') c.valueText = c.valueText || userTags.value[0]?.name || ''
}

function draftToRule(): { rule: SmartAlbumRule; error: string | null } {
  if (conditions.value.length === 0) return { rule: {}, error: '至少添加一个条件' }
  // 同组内混用 and/or 不允许：取第一个条件的关系，其余条件必须一致才能编译
  const groups: RuleGroup[] = []
  let currentOp: 'and' | 'or' | null = null
  let currentList: (RuleCondition | RuleGroup)[] = []
  const flush = () => {
    if (currentList.length && currentOp) groups.push(currentOp === 'and' ? { and: currentList } : { or: currentList })
    currentList = []
  }
  for (const c of conditions.value) {
    const cond = buildCondition(c)
    if (!cond.ok) return { rule: {}, error: cond.error }
    if (currentOp == null) {
      currentOp = c.mode
      currentList.push(cond.condition)
    } else if (currentOp === c.mode) {
      currentList.push(cond.condition)
    } else {
      // 关系变化 → 新开一组；组之间用 or 连接（同层顶层）
      flush()
      currentOp = c.mode
      currentList.push(cond.condition)
    }
  }
  flush()
  const rule: SmartAlbumRule = groups.length === 1 ? groups[0] : { or: groups }
  const v = validateRule(rule)
  if (!v.valid) return { rule, error: v.errors[0]?.message ?? '规则无效' }
  return { rule, error: null }
}

function buildCondition(c: ConditionDraft): { ok: true; condition: RuleCondition } | { ok: false; error: string } {
  const kind = fieldKind(c.field)
  if (kind === 'bool') return { ok: true, condition: { field: c.field, op: 'eq', value: c.valueBool } }
  if (kind === 'number') {
    const n = Number(c.valueText)
    if (!Number.isFinite(n)) return { ok: false, error: '请输入数字' }
    return { ok: true, condition: { field: c.field, op: c.op, value: n } }
  }
  const text = c.valueText.trim()
  if (!text) return { ok: false, error: '请输入内容' }
  if (c.field === 'tag') {
    const tag = userTags.value.find((t) => t.name.toLowerCase() === text.toLowerCase())
    if (!tag) return { ok: false, error: `标签「${text}」不存在` }
    return { ok: true, condition: { field: 'tag', op: 'eq', value: tag.name } }
  }
  return { ok: true, condition: { field: c.field, op: c.op, value: text } }
}

const draftError = ref<string | null>(null)
const draftPreview = computed(() => {
  const { rule, error } = draftToRule()
  return { text: error ? '' : describeRule(rule), error }
})

async function createSmart(): Promise<void> {
  const name = newSmartName.value.trim()
  if (!name) {
    app.toast('请填写智能相册名称', 'warn')
    return
  }
  const { rule, error } = draftToRule()
  if (error) {
    draftError.value = error
    return
  }
  draftError.value = null
  const ok = await lib.guarded(() => lib.createSmartAlbum(name, rule))
  if (ok) {
    newSmartName.value = ''
    app.toast(`已创建智能相册「${ok.name}」`)
    return
  }
}

// ── 已有相册操作 ──
const renamingId = ref<number | null>(null)
const renameText = ref('')
const editingRuleId = ref<number | null>(null)
const editRuleText = ref('')
const editRuleError = ref<string | null>(null)
const confirmRemoveId = ref<number | null>(null)

function startRename(a: AlbumInfo): void {
  renamingId.value = a.id
  renameText.value = a.name
}
async function saveRename(a: AlbumInfo): Promise<void> {
  const name = renameText.value.trim()
  if (!name) return
  const ok = await lib.guarded(() => lib.renameAlbum(a.id, name))
  if (ok !== undefined) renamingId.value = null
}
function startEditRule(a: AlbumInfo): void {
  editingRuleId.value = a.id
  editRuleText.value = a.ruleJson ?? '{}'
  editRuleError.value = null
}
async function saveRule(a: AlbumInfo): Promise<void> {
  let parsed: unknown
  try {
    parsed = JSON.parse(editRuleText.value)
  } catch {
    editRuleError.value = 'JSON 格式错误'
    return
  }
  const v = validateRule(parsed)
  if (!v.valid) {
    editRuleError.value = v.errors.map((e) => e.message).join('；')
    return
  }
  editRuleError.value = null
  const ok = await lib.guarded(() => lib.updateAlbumRule(a.id, parsed as SmartAlbumRule))
  if (ok !== undefined) editingRuleId.value = null
}
async function remove(a: AlbumInfo): Promise<void> {
  if (confirmRemoveId.value !== a.id) {
    confirmRemoveId.value = a.id
    return
  }
  confirmRemoveId.value = null
  const ok = await lib.guarded(() => lib.removeAlbum(a.id))
  if (ok !== undefined) app.toast(`已删除相册「${a.name}」`)
}

function ruleText(a: AlbumInfo): string {
  try {
    return describeRule(a.ruleJson ? JSON.parse(a.ruleJson) : null) || '（无条件）'
  } catch {
    return '（规则无法解析）'
  }
}

// ── 标签管理 ──
const newTagName = ref('')
async function createTag(): Promise<void> {
  const name = newTagName.value.trim()
  if (!name) return
  const ok = await lib.guarded(() => lib.createTag(name))
  if (ok) {
    newTagName.value = ''
    app.toast(`已创建标签「${ok.name}」`)
  }
}

const editingTagId = ref<number | null>(null)
const tagEditText = ref('')
const confirmRemoveTagId = ref<number | null>(null)
const mergeFromId = ref<number | null>(null)
const mergeIntoId = ref<number | null>(null)

function startEditTag(t: { id: number; name: string }): void {
  editingTagId.value = t.id
  tagEditText.value = t.name
}
async function saveEditTag(id: number): Promise<void> {
  const name = tagEditText.value.trim()
  if (!name) return
  const ok = await lib.guarded(() => lib.renameTag(id, name))
  if (ok !== undefined) editingTagId.value = null
}
async function removeTag(id: number, name: string): Promise<void> {
  if (confirmRemoveTagId.value !== id) {
    confirmRemoveTagId.value = id
    return
  }
  confirmRemoveTagId.value = null
  const ok = await lib.guarded(() => lib.removeTag(id))
  if (ok !== undefined) app.toast(`已删除标签「${name}」`)
}
async function doMerge(): Promise<void> {
  if (mergeFromId.value == null || mergeIntoId.value == null || mergeFromId.value === mergeIntoId.value) {
    app.toast('请选择两个不同的标签', 'warn')
    return
  }
  const from = userTags.value.find((t) => t.id === mergeFromId.value)
  const into = userTags.value.find((t) => t.id === mergeIntoId.value)
  const ok = await lib.guarded(() => lib.mergeTags(mergeFromId.value!, mergeIntoId.value!))
  if (ok !== undefined) {
    app.toast(`已将「${from?.name}」合并到「${into?.name}」`)
    mergeFromId.value = null
    mergeIntoId.value = null
  }
}

function fmtDate(ts: number): string {
  const d = new Date(ts)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

let offLibChanged: (() => void) | null = null
let libRefreshTimer: number | null = null
onMounted(async () => {
  await lib.refreshAll()
  refreshAlbumCounts()
  offLibChanged = api.events.onLibraryChanged((p) => {
    if (p.reason !== 'albums' && p.reason !== 'photoUpdate' && p.reason !== 'duplicates') return
    if (libRefreshTimer != null) clearTimeout(libRefreshTimer)
    libRefreshTimer = window.setTimeout(() => {
      libRefreshTimer = null
      lib.refreshAll().catch(() => {})
    }, 400)
  })
})
onBeforeUnmount(() => {
  if (timer) clearTimeout(timer)
  if (libRefreshTimer != null) clearTimeout(libRefreshTimer)
  offLibChanged?.()
})

// 智能相册没有持久化 photoCount 时，按需查询一次总数
const albumCounts = ref<Record<number, number>>({})
const smartCoverFallback = ref<Record<number, number>>({})
let timer: number | null = null
async function refreshAlbumCounts(): Promise<void> {
  smartCoverFallback.value = {}
  for (const a of lib.albums) {
    if (a.kind !== 'smart' || albumCounts.value[a.id] != null) continue
    try {
      const res = await api.photos.index({ albumId: a.id }, 0, 1)
      albumCounts.value[a.id] = res.total
      if (a.coverPhotoId == null && res.items[0]) smartCoverFallback.value[a.id] = res.items[0].id
    } catch {
      /* ignore */
    }
  }
}
watch(
  () => lib.albums.map((a) => `${a.id}:${a.ruleJson}`).join('|'),
  () => {
    if (timer) clearTimeout(timer)
    timer = window.setTimeout(() => {
      albumCounts.value = {}
      void refreshAlbumCounts()
    }, 200)
  }
)
</script>

<template>
  <div class="albums-embed">
    <header class="page-head">
      <h2 class="embed-title">我的相册与标签</h2>
    </header>

    <!-- 手动相册 -->
    <section class="block">
      <div class="block-head">
        <h2>手动相册 <span class="count">{{ lib.manualAlbums.length }}</span></h2>
        <div class="inline-form">
          <input v-model="newManualName" type="text" placeholder="新相册名称…" aria-label="新相册名称" @keydown.enter.prevent="createManual" />
          <button class="btn primary" :disabled="!newManualName.trim()" @click="createManual">创建相册</button>
        </div>
      </div>

      <div v-if="lib.manualAlbums.length === 0" class="empty-line muted">还没有手动相册</div>
      <ul v-else class="album-grid">
        <li v-for="a in lib.manualAlbums" :key="a.id" class="album-card">
          <RouterLink class="album-cover" :to="{ path: '/timeline', query: { albumId: String(a.id), title: a.name } }">
            <img v-if="a.coverPhotoId != null" :src="`photo://thumb/${a.coverPhotoId}`" alt="" loading="lazy" />
            <span v-else class="cover-empty" aria-hidden="true">▤</span>
            <span class="album-count">{{ a.photoCount }} 张</span>
          </RouterLink>
          <div class="album-meta">
            <template v-if="renamingId === a.id">
              <input v-model="renameText" type="text" class="rename-input" aria-label="相册名" @keydown.enter.prevent="saveRename(a)" @keydown.esc="renamingId = null" />
              <div class="row-actions">
                <button class="btn small primary" @click="saveRename(a)">保存</button>
                <button class="btn small" @click="renamingId = null">取消</button>
              </div>
            </template>
            <template v-else>
              <RouterLink class="album-name" :to="{ path: '/timeline', query: { albumId: String(a.id), title: a.name } }">{{ a.name }}</RouterLink>
              <div class="row-actions">
                <button class="btn small" @click="startRename(a)">重命名</button>
                <button class="btn small" :class="{ danger: confirmRemoveId === a.id }" @click="remove(a)">
                  {{ confirmRemoveId === a.id ? '确认删除？' : '删除' }}
                </button>
              </div>
            </template>
          </div>
        </li>
      </ul>
    </section>

    <!-- 智能相册 -->
    <section class="block">
      <div class="block-head">
        <h2>智能相册 <span class="count">{{ lib.smartAlbums.length }}</span></h2>
      </div>

      <div class="smart-builder">
        <div class="builder-row">
          <label class="lbl" for="smart-name">相册名称</label>
          <input id="smart-name" v-model="newSmartName" type="text" placeholder="例如：四星以上精选" class="name-input" />
        </div>
        <div v-for="(c, i) in conditions" :key="c.id" class="builder-row cond-row">
          <span class="cond-index">{{ i + 1 }}</span>
          <select v-if="i > 0" v-model="c.mode" aria-label="与上一条件的关系" class="mode-select">
            <option value="and">且</option>
            <option value="or">或</option>
          </select>
          <select v-model="c.field" aria-label="字段" @change="onFieldChange(c)">
            <option v-for="f in FIELD_OPTIONS" :key="f.value" :value="f.value">{{ f.label }}</option>
          </select>
          <select v-if="fieldKind(c.field) === 'number'" v-model="c.op" aria-label="操作符">
            <option v-for="o in opsFor(c.field)" :key="o.value" :value="o.value">{{ o.label }}</option>
          </select>
          <select v-else-if="fieldKind(c.field) === 'text'" v-model="c.op" aria-label="操作符">
            <option v-for="o in opsFor(c.field)" :key="o.value" :value="o.value">{{ o.label }}</option>
          </select>
          <template v-if="fieldKind(c.field) === 'bool'">
            <select v-model="c.valueBool" aria-label="取值">
              <option :value="true">是</option>
              <option :value="false">否</option>
            </select>
          </template>
          <template v-else-if="fieldKind(c.field) === 'tag'">
            <select v-model="c.valueText" aria-label="标签">
              <option v-if="userTags.length === 0" value="">（还没有标签）</option>
              <option v-for="t in userTags" :key="t.id" :value="t.name">{{ t.name }}</option>
            </select>
          </template>
          <template v-else>
            <input v-model="c.valueText" type="text" class="val-input" placeholder="值" aria-label="值" />
          </template>
          <button class="btn small" title="删除条件" @click="removeCondition(c.id)">✕</button>
        </div>
        <div class="builder-foot">
          <button class="btn small" @click="addCondition">＋ 添加条件</button>
          <span v-if="draftPreview.error" class="err">{{ draftPreview.error }}</span>
          <span v-else-if="draftPreview.text" class="preview muted">预览：{{ draftPreview.text }}</span>
          <span class="spacer"></span>
          <button class="btn primary" :disabled="!newSmartName.trim()" @click="createSmart">创建智能相册</button>
        </div>
        <p v-if="draftError" class="err">{{ draftError }}</p>
      </div>

      <div v-if="lib.smartAlbums.length === 0" class="empty-line muted">还没有智能相册</div>
      <ul v-else class="album-grid">
        <li v-for="a in lib.smartAlbums" :key="a.id" class="album-card smart">
          <RouterLink class="album-cover" :to="{ path: '/timeline', query: { albumId: String(a.id), title: a.name } }">
            <img v-if="a.coverPhotoId != null || smartCoverFallback[a.id] != null" :src="`photo://thumb/${a.coverPhotoId ?? smartCoverFallback[a.id]}`" alt="" loading="lazy" />
            <span v-else class="cover-empty" aria-hidden="true">✦</span>
            <span class="album-count">{{ albumCounts[a.id] != null ? `${albumCounts[a.id]} 张` : '…' }}</span>
          </RouterLink>
          <div class="album-meta">
            <template v-if="renamingId === a.id">
              <input v-model="renameText" type="text" class="rename-input" aria-label="相册名" @keydown.enter.prevent="saveRename(a)" @keydown.esc="renamingId = null" />
              <div class="row-actions">
                <button class="btn small primary" @click="saveRename(a)">保存</button>
                <button class="btn small" @click="renamingId = null">取消</button>
              </div>
            </template>
            <template v-else>
              <RouterLink class="album-name" :to="{ path: '/timeline', query: { albumId: String(a.id), title: a.name } }">{{ a.name }}</RouterLink>
              <div class="rule-line muted">{{ ruleText(a) }}</div>
              <div class="row-actions">
                <button class="btn small" @click="startRename(a)">重命名</button>
                <button class="btn small" @click="startEditRule(a)">编辑规则</button>
                <button class="btn small" :class="{ danger: confirmRemoveId === a.id }" @click="remove(a)">
                  {{ confirmRemoveId === a.id ? '确认删除？' : '删除' }}
                </button>
              </div>
            </template>
          </div>
          <div v-if="editingRuleId === a.id" class="rule-editor">
            <textarea v-model="editRuleText" rows="6" spellcheck="false" aria-label="规则 JSON"></textarea>
            <div class="row-actions">
              <button class="btn small primary" @click="saveRule(a)">保存规则</button>
              <button class="btn small" @click="editingRuleId = null">取消</button>
            </div>
            <p v-if="editRuleError" class="err">{{ editRuleError }}</p>
          </div>
        </li>
      </ul>
    </section>

    <!-- 标签 -->
    <section class="block">
      <div class="block-head">
        <h2>我的标签 <span class="count">{{ userTags.length }}</span></h2>
        <div class="inline-form">
          <input v-model="newTagName" type="text" placeholder="新标签名称…" aria-label="新标签名称" @keydown.enter.prevent="createTag" />
          <button class="btn primary" :disabled="!newTagName.trim()" @click="createTag">创建标签</button>
        </div>
      </div>

      <div v-if="userTags.length >= 2" class="merge-row">
        <span class="lbl">合并标签：</span>
        <select v-model.number="mergeFromId" aria-label="被合并标签">
          <option :value="null" disabled>选择被合并标签</option>
          <option v-for="t in userTags" :key="t.id" :value="t.id">{{ t.name }}（{{ t.photoCount }}）</option>
        </select>
        <span class="muted">→</span>
        <select v-model.number="mergeIntoId" aria-label="目标标签">
          <option :value="null" disabled>选择保留标签</option>
          <option v-for="t in userTags" :key="t.id" :value="t.id">{{ t.name }}（{{ t.photoCount }}）</option>
        </select>
        <button class="btn small" :disabled="mergeFromId == null || mergeIntoId == null || mergeFromId === mergeIntoId" @click="doMerge">合并</button>
      </div>

      <div v-if="userTags.length === 0" class="empty-line muted">还没有标签</div>
      <ul v-else class="tag-grid">
        <li v-for="t in userTags" :key="t.id" class="tag-card">
          <span class="tag-dot" :style="{ background: t.color ?? '#8a8a85' }"></span>
          <template v-if="editingTagId === t.id">
            <input v-model="tagEditText" type="text" class="rename-input" aria-label="标签名" @keydown.enter.prevent="saveEditTag(t.id)" @keydown.esc="editingTagId = null" />
            <button class="btn small primary" @click="saveEditTag(t.id)">保存</button>
            <button class="btn small" @click="editingTagId = null">取消</button>
          </template>
          <template v-else>
            <RouterLink class="tag-name" :to="{ path: '/albums', query: { tagId: String(t.id), name: t.name } }">{{ t.name }}</RouterLink>
            <span class="tag-count muted">{{ t.photoCount }} 张</span>
            <span class="tag-created muted">{{ fmtDate(t.createdAt) }}</span>
            <span class="spacer"></span>
            <button class="btn small" @click="startEditTag(t)">重命名</button>
            <button class="btn small" :class="{ danger: confirmRemoveTagId === t.id }" @click="removeTag(t.id, t.name)">
              {{ confirmRemoveTagId === t.id ? '确认删除？' : '删除' }}
            </button>
          </template>
        </li>
      </ul>
    </section>
  
  </div>
</template>

<style scoped>
.albums-embed .block:first-of-type { margin-top: 4px; }
.page {
  height: 100%;
  padding: 28px 32px 48px;
  max-width: 1600px;
  width: 100%;
  margin: 0 auto;
}
.embed-title {
  font-size: 16px;
  font-weight: 600;
  margin: 0 0 6px;
}
.embed-title {
  font-size: 16px;
  font-weight: 600;
  margin: 0 0 6px;
}
.page-head h1 {
  font-size: 22px;
  font-weight: 600;
  margin: 0 0 6px;
}
.page-head p {
  margin: 0 0 10px;
  font-size: 13px;
}
.block {
  margin-top: 26px;
}
.block-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
  margin-bottom: 8px;
}
.block-head h2 {
  font-size: 16px;
  font-weight: 600;
  margin: 0;
}
.count {
  font-size: 12px;
  font-weight: 400;
  color: var(--text-2);
  background: #e3e3de;
  border-radius: 999px;
  padding: 1px 7px;
  margin-left: 4px;
}
.inline-form {
  display: flex;
  gap: 6px;
}
.inline-form input {
  width: 220px;
}
.hint {
  font-size: 12px;
  line-height: 1.6;
  margin: 4px 0 12px;
}
.empty-line {
  padding: 18px 0;
  font-size: 13px;
}
.album-grid {
  list-style: none;
  padding: 0;
  margin: 0;
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
  gap: 12px;
}
.album-card {
  background: var(--bg-elev);
  border: 1px solid var(--border);
  border-radius: 10px;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}
.album-cover {
  position: relative;
  display: block;
  height: 140px;
  background: #e7e7e2;
  text-decoration: none;
}
.album-cover img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
.cover-empty {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 30px;
  color: #9a9a94;
}
.album-card.smart .album-cover {
  background: #eeedfe;
}
.album-count {
  position: absolute;
  right: 8px;
  bottom: 8px;
  background: rgba(0, 0, 0, 0.55);
  color: #fff;
  font-size: 12px;
  padding: 1px 7px;
  border-radius: 999px;
}
.album-meta {
  padding: 10px 12px 12px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.album-name {
  font-weight: 500;
  color: var(--text);
  text-decoration: none;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.album-name:hover {
  text-decoration: underline;
}
.rule-line {
  font-size: 12px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.row-actions {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}
.rename-input {
  width: 100%;
}
.smart-builder {
  background: var(--bg-elev);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 14px 16px;
  margin-bottom: 14px;
}
.builder-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
  flex-wrap: wrap;
}
.lbl {
  font-size: 13px;
  color: var(--text-2);
  min-width: 64px;
}
.name-input {
  width: 260px;
}
.cond-index {
  width: 20px;
  height: 20px;
  border-radius: 50%;
  background: var(--accent-soft);
  color: #2d2778;
  font-size: 12px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.mode-select {
  width: 56px;
}
.val-input {
  width: 140px;
}
.builder-foot {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin-top: 4px;
}
.spacer {
  flex: 1;
}
.preview {
  font-size: 12px;
}
.err {
  color: var(--danger);
  font-size: 12px;
  margin: 4px 0 0;
}
.rule-editor {
  padding: 0 12px 12px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.rule-editor textarea {
  width: 100%;
  font-family: Consolas, 'Cascadia Mono', monospace;
  font-size: 12px;
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 6px 8px;
  resize: vertical;
}
.merge-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 12px;
  flex-wrap: wrap;
}
.tag-grid {
  list-style: none;
  padding: 0;
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.tag-card {
  display: flex;
  align-items: center;
  gap: 10px;
  background: var(--bg-elev);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 8px 12px;
  font-size: 13px;
}
.tag-dot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  flex: 0 0 10px;
}
.tag-name {
  font-weight: 500;
  color: var(--text);
  text-decoration: none;
}
.tag-name:hover {
  text-decoration: underline;
}
.tag-count {
  font-size: 12px;
  min-width: 52px;
}
.tag-created {
  font-size: 12px;
}
.tag-card .rename-input {
  width: 200px;
}
</style>

