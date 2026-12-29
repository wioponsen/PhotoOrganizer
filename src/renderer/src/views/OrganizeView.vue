<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import type { PhotoQuery } from '@shared/types'
import type {
  OrganizeBatchInfo,
  OrganizeMode,
  OrganizePreview,
  OrganizeResult,
  OrganizeTemplate,
  OrganizeUndoResult
} from '@shared/organize'
import { TEMPLATE_VARS } from '@shared/organize'
import { errMessage, useAppStore } from '../stores/app'
import { useLibraryStore } from '../stores/library'
import type { Api } from '../api'

const api = (window as unknown as { api: Api }).api
const app = useAppStore()
const lib = useLibraryStore()
/** 用户标签（智能相册/整理范围只用用户标签） */
const userTags = computed(() => lib.tags.filter((t) => t.source !== 'ai'))

// ── 范围 ──
type ScopeKind = 'all' | 'source' | 'album' | 'tag' | 'favorite' | 'rated'
const scopeKind = ref<ScopeKind>('all')
const scopeSourceId = ref<number | null>(null)
const scopeAlbumId = ref<number | null>(null)
const scopeTagId = ref<number | null>(null)
const scopeMinRating = ref(4)
const dateFrom = ref('')
const dateTo = ref('')

function dayStart(s: string): number | null {
  if (!s) return null
  const d = new Date(`${s}T00:00:00`)
  const t = d.getTime()
  return Number.isNaN(t) ? null : Math.floor(t / 1000)
}
function dayEndExclusive(s: string): number | null {
  if (!s) return null
  const d = new Date(`${s}T00:00:00`)
  const t = d.getTime()
  return Number.isNaN(t) ? null : Math.floor(t / 1000) + 86400
}

function buildQuery(): PhotoQuery {
  const q: PhotoQuery = { sort: 'taken_asc' }
  if (scopeKind.value === 'source' && scopeSourceId.value != null) q.sourceId = scopeSourceId.value
  if (scopeKind.value === 'album' && scopeAlbumId.value != null) q.albumId = scopeAlbumId.value
  if (scopeKind.value === 'tag' && scopeTagId.value != null) q.tagId = scopeTagId.value
  if (scopeKind.value === 'favorite') q.favoriteOnly = true
  if (scopeKind.value === 'rated') q.minRating = Math.max(1, Math.min(5, scopeMinRating.value || 1))
  const from = dayStart(dateFrom.value)
  const to = dayEndExclusive(dateTo.value)
  if (from != null) q.takenFrom = from
  if (to != null) q.takenTo = to
  return q
}

const scopeSummary = computed(() => {
  const q = buildQuery()
  const parts: string[] = []
  if (q.sourceId != null) {
    const s = app.sources.find((x) => x.id === q.sourceId)
    parts.push(`来源：${s ? s.alias || s.path : q.sourceId}`)
  }
  if (q.albumId != null) parts.push(`相册：${lib.albums.find((a) => a.id === q.albumId)?.name ?? q.albumId}`)
  if (q.tagId != null) parts.push(`标签：#${userTags.value.find((t) => t.id === q.tagId)?.name ?? q.tagId}`)
  if (q.favoriteOnly) parts.push('仅收藏')
  if (q.minRating) parts.push(`评分 ≥ ${q.minRating}`)
  if (dateFrom.value || dateTo.value) parts.push(`日期 ${dateFrom.value || '最早'} ~ ${dateTo.value || '最新'}`)
  return parts.length ? parts.join(' · ') : '全部照片'
})

// ── 整理模板 ──
const targetRoot = ref('')
const mode = ref<OrganizeMode>('copy')
const dirTemplate = ref('{year}/{year}-{month}')
const fileTemplate = ref('{yyyy-MM-dd}_{HHmmss}_{orig_name}')

const PRESETS: { name: string; dir: string; file: string }[] = [
  { name: '按 年/月', dir: '{year}/{year}-{month}', file: '{yyyy-MM-dd}_{HHmmss}_{orig_name}' },
  { name: '按 年/月/日', dir: '{year}/{year}-{month}/{yyyy-MM-dd}', file: '{HHmmss}_{orig_name}' },
  { name: '按 日期 + 事件', dir: '{year}/{yyyy-MM-dd}_{event}', file: '{orig_name}' },
  { name: '按 年 + 相机', dir: '{year}/{camera}', file: '{yyyy-MM-dd}_{HHmmss}_{orig_name}' },
  { name: '平铺（只重命名）', dir: '', file: '{yyyy-MM-dd}_{HHmmss}_{orig_name}' }
]
function applyPreset(p: { dir: string; file: string }): void {
  dirTemplate.value = p.dir
  fileTemplate.value = p.file
  preview.value = null
}

const template = computed<OrganizeTemplate>(() => ({
  targetRoot: targetRoot.value.trim(),
  dirTemplate: dirTemplate.value.trim(),
  fileTemplate: fileTemplate.value.trim(),
  mode: mode.value
}))

async function pickTarget(): Promise<void> {
  try {
    const res = await api.organizer.pickTarget()
    if (!res.cancelled && res.path) {
      targetRoot.value = res.path
      preview.value = null
      executeResult.value = null
    }
  } catch (err) {
    app.toast(errMessage(err), 'error')
  }
}

// ── 预览 ──
const preview = ref<OrganizePreview | null>(null)
const previewing = ref(false)
const running = ref(false)
const executeResult = ref<OrganizeResult | null>(null)
const confirmed = ref(false)

async function runPreview(): Promise<void> {
  if (previewing.value) return
  if (!targetRoot.value.trim()) {
    app.toast('请先选择目标根目录', 'warn')
    return
  }
  previewing.value = true
  executeResult.value = null
  try {
    const res = await api.organizer.preview({ query: buildQuery() }, template.value, 300)
    preview.value = res
    confirmed.value = false
  } catch (err) {
    app.toast(errMessage(err), 'error')
  } finally {
    previewing.value = false
  }
}

async function runExecute(): Promise<void> {
  if (running.value) return
  if (!confirmed.value) {
    app.toast('请先勾选“我已知晓”确认执行', 'warn')
    return
  }
  running.value = true
  try {
    const res = await api.organizer.execute({ query: buildQuery() }, template.value, true)
    executeResult.value = res
    if (res.ok > 0) {
      app.toast(`整理完成：成功 ${res.ok} 张${res.renamed ? `（其中 ${res.renamed} 张因重名自动加后缀）` : ''}`, 'info')
    } else {
      app.toast('没有文件被整理，请查看失败原因', 'warn')
    }
    await refreshHistory()
    preview.value = null
    confirmed.value = false
  } catch (err) {
    app.toast(errMessage(err), 'error')
  } finally {
    running.value = false
  }
}

// ── 历史与回滚 ──
const history = ref<OrganizeBatchInfo[]>([])
const undoing = ref<string | null>(null)
const undoResult = ref<OrganizeUndoResult | null>(null)

async function refreshHistory(): Promise<void> {
  try {
    history.value = await api.organizer.history()
  } catch (err) {
    app.toast(errMessage(err), 'error')
  }
}

async function undoBatch(b: OrganizeBatchInfo): Promise<void> {
  if (undoing.value) return
  undoing.value = b.batchId
  try {
    const res = await api.organizer.undo(b.batchId)
    undoResult.value = res
    if (res.failed.length === 0) {
      app.toast(b.mode === 'move' ? `已回滚：${res.restored} 张照片移回原位` : `已删除 ${res.removedCopies} 个导出副本`, 'info')
    } else {
      app.toast(`回滚部分完成：${res.restored} 成功，${res.failed.length} 失败（${res.failed[0].error}）`, 'warn')
    }
    await refreshHistory()
    preview.value = null
  } catch (err) {
    app.toast(errMessage(err), 'error')
  } finally {
    undoing.value = null
  }
}

// ── 导出 ──
const exportDir = ref('')
const exportDirTemplate = ref('')
const exportFileTemplate = ref('')
const exporting = ref(false)
const exportResult = ref<{ ok: number; failed: { photoId: number; file: string; error: string }[]; targetDir: string; renamed: number } | null>(null)

async function pickExportDir(): Promise<void> {
  try {
    const res = await api.exporter.pickTarget()
    if (!res.cancelled && res.path) {
      exportDir.value = res.path
      exportResult.value = null
    }
  } catch (err) {
    app.toast(errMessage(err), 'error')
  }
}

async function runExport(): Promise<void> {
  if (exporting.value) return
  if (!exportDir.value.trim()) {
    app.toast('请先选择导出文件夹', 'warn')
    return
  }
  exporting.value = true
  exportResult.value = null
  try {
    const res = await api.exporter.run({
      query: buildQuery(),
      targetDir: exportDir.value.trim(),
      dirTemplate: exportDirTemplate.value.trim(),
      fileTemplate: exportFileTemplate.value.trim()
    })
    exportResult.value = res
    if (res.ok > 0) {
      app.toast(`导出完成：${res.ok} 张${res.renamed ? `（${res.renamed} 张重名已加后缀）` : ''}`, 'info')
    } else {
      app.toast('没有文件被导出，请查看失败原因', 'warn')
    }
  } catch (err) {
    app.toast(errMessage(err), 'error')
  } finally {
    exporting.value = false
  }
}

// ── 工具 ──
function fmtTime(ts: number): string {
  const d = new Date(ts)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}
function baseName(p: string): string {
  const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'))
  return i >= 0 ? p.slice(i + 1) : p
}
function fmtBytes(n: number | null): string {
  if (n == null) return '—'
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}
function appendVar(v: string): void {
  // 把变量追加到文件名模板末尾（不含扩展名时自动补 {ext} 由渲染器处理）
  fileTemplate.value = `${fileTemplate.value}${v}`
}
function conflictLabel(reason: 'dst_exists' | 'dup_in_plan' | null): string {
  if (reason === 'dst_exists') return '目标已存在 → 自动加后缀'
  if (reason === 'dup_in_plan') return '计划内重名 → 自动加后缀'
  return ''
}

onMounted(async () => {
  await Promise.all([lib.refreshAll().catch(() => {}), refreshHistory()])
})
</script>

<template>
  <section class="page scroll-y">
    <header class="page-head">
      <h1>整理与导出</h1>
    </header>

    <!-- 1. 范围 -->
    <div class="card">
      <h2>1. 选择范围</h2>
      <div class="row">
        <label class="radio"><input v-model="scopeKind" type="radio" value="all" /> 全部照片</label>
        <label class="radio"><input v-model="scopeKind" type="radio" value="source" /> 按来源</label>
        <label class="radio"><input v-model="scopeKind" type="radio" value="album" /> 按相册</label>
        <label class="radio"><input v-model="scopeKind" type="radio" value="tag" /> 按标签</label>
        <label class="radio"><input v-model="scopeKind" type="radio" value="favorite" /> 仅收藏</label>
        <label class="radio"><input v-model="scopeKind" type="radio" value="rated" /> 评分</label>
      </div>
      <div class="row">
        <template v-if="scopeKind === 'source'">
          <select v-model="scopeSourceId" aria-label="选择来源">
            <option :value="null">请选择来源…</option>
            <option v-for="s in app.sources" :key="s.id" :value="s.id">{{ s.alias || s.path }}</option>
          </select>
        </template>
        <template v-if="scopeKind === 'album'">
          <select v-model="scopeAlbumId" aria-label="选择相册">
            <option :value="null">请选择相册…</option>
            <option v-for="a in lib.albums" :key="a.id" :value="a.id">{{ a.name }}{{ a.kind === 'smart' ? '（智能）' : '' }}</option>
          </select>
        </template>
        <template v-if="scopeKind === 'tag'">
          <select v-model="scopeTagId" aria-label="选择标签">
            <option :value="null">请选择标签…</option>
            <option v-for="t in userTags" :key="t.id" :value="t.id"># {{ t.name }}</option>
          </select>
        </template>
        <template v-if="scopeKind === 'rated'">
          <select v-model.number="scopeMinRating" aria-label="最低评分">
            <option :value="1">≥ 1 星</option>
            <option :value="2">≥ 2 星</option>
            <option :value="3">≥ 3 星</option>
            <option :value="4">≥ 4 星</option>
            <option :value="5">5 星</option>
          </select>
        </template>
      </div>
      <div class="row">
        <span class="muted">拍摄日期</span>
        <input v-model="dateFrom" type="date" aria-label="开始日期" />
        <span class="muted">至</span>
        <input v-model="dateTo" type="date" aria-label="结束日期" />
        <span class="muted hint">留空表示不限</span>
      </div>
      <p class="scope-summary">当前范围：<strong>{{ scopeSummary }}</strong></p>
    </div>

    <!-- 2. 目标与模板 -->
    <div class="card">
      <h2>2. 目标目录与模板</h2>
      <div class="row">
        <input v-model="targetRoot" class="grow" type="text" placeholder="目标根目录（绝对路径），例如 D:\Photos\整理后" aria-label="目标根目录" />
        <button class="btn" type="button" @click="pickTarget">选择目录…</button>
      </div>
      <div class="row">
        <label class="radio"><input v-model="mode" type="radio" value="copy" /> 复制模式（原文件保持不动）</label>
        <label class="radio"><input v-model="mode" type="radio" value="move" /> 移动模式（移动原文件，可回滚）</label>
      </div>
      <div class="row">
        <span class="muted label">目录模板</span>
        <input v-model="dirTemplate" class="grow mono" type="text" placeholder="{year}/{year}-{month}" aria-label="目录模板" />
      </div>
      <div class="row">
        <span class="muted label">文件名模板</span>
        <input v-model="fileTemplate" class="grow mono" type="text" placeholder="{yyyy-MM-dd}_{HHmmss}_{orig_name}" aria-label="文件名模板" />
      </div>
      <div class="row presets">
        <span class="muted label">常用方案</span>
        <button v-for="p in PRESETS" :key="p.name" class="btn small" type="button" @click="applyPreset(p)">{{ p.name }}</button>
      </div>
      <div class="vars">
        <span class="muted">可用变量（点击追加到文件名模板）：</span>
        <button v-for="v in TEMPLATE_VARS" :key="v.token" class="var-chip" type="button" :title="v.desc" @click="appendVar(v.token)">
          {{ v.token }}
        </button>
      </div>
      <p class="muted hint">
        示例：目录 <code>{{ dirTemplate || '（根目录）' }}</code> ／ 文件 <code>{{ fileTemplate || '（保持原文件名）' }}</code>
      </p>
      <div class="row actions">
        <button class="btn primary" type="button" :disabled="previewing || running" @click="runPreview">
          {{ previewing ? '计算中…' : '预览结果' }}
        </button>
        <span v-if="preview" class="muted">共 {{ preview.total }} 张，冲突 {{ preview.conflicts }} 张</span>
      </div>
    </div>

    <!-- 预览结果 -->
    <div v-if="preview" class="card">
      <h2>3. 预览</h2>
      <div v-if="preview.errors.length" class="error-box">
        <div v-for="(e, i) in preview.errors" :key="i">{{ e }}</div>
      </div>
      <template v-else>
        <div class="row stats">
          <span class="badge ok">将处理 {{ preview.total }} 张</span>
          <span v-if="preview.conflicts" class="badge warn">冲突 {{ preview.conflicts }} 张（自动加后缀）</span>
          <span v-if="preview.truncated" class="muted">仅展示前 {{ preview.items.length }} 条</span>
        </div>
        <div class="preview-table">
          <div class="pt-head">
            <span>源文件</span><span>目标路径</span><span>大小</span><span>备注</span>
          </div>
          <div v-for="it in preview.items" :key="it.photoId" class="pt-row">
            <span class="ellipsis" :title="it.srcPath">{{ baseName(it.srcPath) }}</span>
            <span class="ellipsis mono" :title="it.dstPath">{{ it.dstPath.slice(targetRoot.replace(/[\\/]+$/, '').length).replace(/^[\\/]+/, '') }}</span>
            <span class="muted num">{{ fmtBytes(it.sizeBytes) }}</span>
            <span :class="it.conflict ? 'warn-text' : 'muted'">{{ conflictLabel(it.conflictReason) || '—' }}</span>
          </div>
        </div>
        <div class="execute-box">
          <label class="confirm">
            <input v-model="confirmed" type="checkbox" />
            <span>
              我已知晓：<strong>{{ mode === 'move' ? '将移动原文件到目标目录' : '将复制文件到目标目录' }}</strong>，处理 {{ preview.total }} 张；
              执行后可在此页“整理历史”中回滚。
            </span>
          </label>
          <div class="row actions">
            <button class="btn primary" type="button" :disabled="!confirmed || running || preview.total === 0" @click="runExecute">
              {{ running ? '执行中…' : mode === 'move' ? `执行移动（${preview.total} 张）` : `执行复制（${preview.total} 张）` }}
            </button>
          </div>
        </div>
      </template>
    </div>

    <!-- 执行结果 -->
    <div v-if="executeResult" class="card">
      <h2>执行结果</h2>
      <div class="row">
        <span class="badge ok">成功 {{ executeResult.ok }} 张</span>
        <span v-if="executeResult.renamed" class="badge warn">重名自动加后缀 {{ executeResult.renamed }} 张</span>
        <span v-if="executeResult.failed.length" class="badge danger">失败 {{ executeResult.failed.length }} 张</span>
        <span class="muted">批次 {{ executeResult.batchId }}</span>
      </div>
      <div v-if="executeResult.failed.length" class="error-box">
        <div v-for="(f, i) in executeResult.failed.slice(0, 20)" :key="i">
          {{ f.srcPath || '(无)' }} — {{ f.error }}
        </div>
        <div v-if="executeResult.failed.length > 20" class="muted">…其余 {{ executeResult.failed.length - 20 }} 条未显示</div>
      </div>
    </div>

    <!-- 历史 -->
    <div class="card">
      <h2>整理历史与回滚</h2>
      <div v-if="history.length === 0" class="empty muted">还没有整理批次。</div>
      <div v-else class="history">
        <div v-for="b in history" :key="b.batchId" class="h-row">
          <span class="h-time muted">{{ fmtTime(b.createdAt) }}</span>
          <span class="badge" :class="b.mode === 'move' ? 'warn' : 'ok'">{{ b.mode === 'move' ? '移动' : '复制' }}</span>
          <span class="num">{{ b.count }} 张</span>
          <span class="ellipsis muted grow" :title="b.targetRoot">{{ b.targetRoot }}</span>
          <span v-if="b.undone" class="muted">已撤销</span>
          <button v-else class="btn small" type="button" :disabled="undoing === b.batchId" @click="undoBatch(b)">
            {{ undoing === b.batchId ? '回滚中…' : b.mode === 'move' ? '移回原位' : '删除副本' }}
          </button>
        </div>
      </div>
      <div v-if="undoResult && undoResult.failed.length" class="error-box">
        <div v-for="(f, i) in undoResult.failed.slice(0, 10)" :key="i">{{ f.srcPath }} — {{ f.error }}</div>
      </div>
    </div>

    <!-- 导出 -->
    <div class="card">
      <h2>导出到文件夹</h2>
      <div class="row">
        <input v-model="exportDir" class="grow" type="text" placeholder="导出文件夹（绝对路径）" aria-label="导出文件夹" />
        <button class="btn" type="button" @click="pickExportDir">选择文件夹…</button>
      </div>
      <div class="row">
        <span class="muted label">子目录（可选）</span>
        <input v-model="exportDirTemplate" class="grow mono" type="text" placeholder="留空 = 平铺到导出文件夹" aria-label="导出子目录模板" />
      </div>
      <div class="row">
        <span class="muted label">重命名（可选）</span>
        <input v-model="exportFileTemplate" class="grow mono" type="text" placeholder="留空 = 保持原文件名" aria-label="导出文件名模板" />
      </div>
      <div class="row actions">
        <button class="btn primary" type="button" :disabled="exporting" @click="runExport">
          {{ exporting ? '导出中…' : `导出「${scopeSummary}」` }}
        </button>
      </div>
      <div v-if="exportResult" class="row">
        <span class="badge ok">成功 {{ exportResult.ok }} 张</span>
        <span v-if="exportResult.renamed" class="badge warn">重名加后缀 {{ exportResult.renamed }} 张</span>
        <span v-if="exportResult.failed.length" class="badge danger">失败 {{ exportResult.failed.length }} 张</span>
        <span class="muted ellipsis" :title="exportResult.targetDir">→ {{ exportResult.targetDir }}</span>
      </div>
      <div v-if="exportResult && exportResult.failed.length" class="error-box">
        <div v-for="(f, i) in exportResult.failed.slice(0, 20)" :key="i">{{ f.file }} — {{ f.error }}</div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.page {
  height: 100%;
  padding: 28px 32px 48px;
  max-width: 1280px;
  width: 100%;
  margin: 0 auto;
}
.page-head h1 {
  font-size: 22px;
  font-weight: 600;
  margin: 0 0 6px;
}
.page-head p {
  margin: 0 0 14px;
  font-size: 13px;
  line-height: 1.6;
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
  margin: 0 0 10px;
}
.row {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 8px;
  flex-wrap: wrap;
}
.radio {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 13px;
  cursor: pointer;
}
.grow {
  flex: 1;
  min-width: 200px;
}
.label {
  font-size: 12px;
  width: 84px;
  flex: 0 0 84px;
}
.mono {
  font-family: 'Cascadia Code', Consolas, 'Courier New', monospace;
  font-size: 12px;
}
input[type='date'] {
  font: inherit;
  height: 32px;
  padding: 0 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg-elev);
  color: var(--text);
}
.hint {
  font-size: 12px;
  line-height: 1.6;
  margin: 6px 0 8px;
}
.hint code {
  background: #f1f1ef;
  padding: 1px 5px;
  border-radius: 4px;
  font-size: 12px;
}
.scope-summary {
  margin: 6px 0 0;
  font-size: 13px;
}
.vars {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin: 6px 0 4px;
  font-size: 12px;
}
.var-chip {
  border: 1px solid var(--border);
  background: #f7f7f5;
  border-radius: 999px;
  padding: 2px 9px;
  font-size: 12px;
  font-family: Consolas, monospace;
  color: var(--text);
}
.var-chip:hover {
  border-color: var(--accent);
  color: var(--accent);
}
.btn {
  display: inline-flex;
  align-items: center;
  height: 32px;
  padding: 0 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg-elev);
  color: var(--text);
}
.btn:hover {
  border-color: #b9b9b3;
}
.btn.primary {
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
}
.btn.primary:hover {
  background: #453d9e;
}
.btn.small {
  height: 26px;
  padding: 0 8px;
  font-size: 12px;
}
.btn:disabled {
  opacity: 0.45;
  cursor: default;
}
.badge {
  font-size: 12px;
  padding: 2px 8px;
  border-radius: 999px;
  white-space: nowrap;
}
.badge.ok {
  background: #e1f5ee;
  color: #085041;
}
.badge.warn {
  background: #faeeda;
  color: #854f0b;
}
.badge.danger {
  background: #fdecec;
  color: var(--danger);
}
.actions {
  margin-top: 6px;
}
.stats {
  margin-bottom: 10px;
}
.preview-table {
  border: 1px solid var(--border);
  border-radius: 8px;
  overflow: hidden;
  max-height: 360px;
  overflow-y: auto;
  font-size: 12px;
}
.pt-head,
.pt-row {
  display: grid;
  grid-template-columns: 1.1fr 2.2fr 70px 1fr;
  gap: 10px;
  padding: 6px 10px;
  align-items: center;
}
.pt-head {
  position: sticky;
  top: 0;
  background: #f4f4f2;
  color: var(--text-2);
  font-weight: 500;
  border-bottom: 1px solid var(--border);
}
.pt-row {
  border-bottom: 1px solid #efefec;
}
.pt-row:last-child {
  border-bottom: none;
}
.pt-row:nth-child(even) {
  background: #fbfbfa;
}
.ellipsis {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.num {
  font-variant-numeric: tabular-nums;
}
.warn-text {
  color: #854f0b;
}
.execute-box {
  margin-top: 12px;
  padding-top: 10px;
  border-top: 1px dashed var(--border);
}
.confirm {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  font-size: 13px;
  line-height: 1.5;
  cursor: pointer;
}
.confirm input {
  margin-top: 3px;
}
.error-box {
  background: #fdecec;
  color: var(--danger);
  border-radius: 8px;
  padding: 8px 10px;
  font-size: 12px;
  line-height: 1.7;
  margin: 6px 0;
}
.empty {
  font-size: 13px;
  padding: 6px 0;
}
.history {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.h-row {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 13px;
  padding: 6px 0;
  border-bottom: 1px solid #efefec;
}
.h-row:last-child {
  border-bottom: none;
}
.h-time {
  width: 128px;
  flex: 0 0 128px;
  font-size: 12px;
}
</style>
