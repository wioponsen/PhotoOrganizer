<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { DupGroupDetail, DupGroupInfo, DupKind, DupScanSummary, DupStatusFilter } from '@shared/duplicates'
import { errMessage, useAppStore } from '../stores/app'
import type { Api } from '../api'

const api = (window as unknown as { api: Api }).api
const app = useAppStore()

type Tab = 'all' | DupKind
const tab = ref<Tab>('all')
/** 表头上方的确认状态筛选：全部 / 已确认 / 未确认 */
const statusFilter = ref<DupStatusFilter>('all')
const groups = ref<DupGroupInfo[]>([])
const summary = ref<DupScanSummary | null>(null)
const loading = ref(false)
const scanning = ref(false)
const detail = ref<DupGroupDetail | null>(null)
const activeId = ref<number | null>(null)
const compareMode = ref(true)
const busy = ref(false)
const confirmTrash = ref(false)
const error = ref<string | null>(null)

const TABS: { value: Tab; label: string; key?: keyof DupScanSummary }[] = [
  { value: 'all', label: '全部' },
  { value: 'exact', label: '精确重复', key: 'exact' },
  { value: 'visual', label: '视觉相似', key: 'visual' },
  { value: 'burst', label: '连拍', key: 'burst' }
]

const STATUS_TABS: { value: DupStatusFilter; label: string; key: 'totalGroups' | 'confirmedGroups' | 'pendingGroups' }[] = [
  { value: 'all', label: '全部', key: 'totalGroups' },
  { value: 'resolved', label: '已确认', key: 'confirmedGroups' },
  { value: 'open', label: '未确认', key: 'pendingGroups' }
]

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`
}
function fmtDate(ts: number | null): string {
  if (!ts) return '—'
  const d = new Date(ts * 1000)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}
const KIND_LABEL: Record<DupKind, string> = { exact: '精确重复', visual: '视觉相似', burst: '连拍' }
const KIND_DESC: Record<DupKind, string> = {
  exact: '文件内容完全相同（SHA-256 一致）',
  visual: '内容高度相似（256 位感知哈希 + 颜色分布双重校验），通常是缩放、压缩或亮度微调后的副本',
  burst: '同一相机短时间内连续拍摄（可从中挑一张最好的保留）'
}

async function refresh(): Promise<void> {
  loading.value = true
  error.value = null
  try {
    const res = await api.duplicates.list(tab.value, 0, 500, statusFilter.value)
    groups.value = res.groups
    summary.value = res.summary
    if (groups.value.length === 0) {
      detail.value = null
      activeId.value = null
    } else if (activeId.value == null || !groups.value.some((g) => g.id === activeId.value)) {
      await selectGroup(groups.value[0].id)
    } else {
      await selectGroup(activeId.value)
    }
  } catch (err) {
    error.value = errMessage(err)
  } finally {
    loading.value = false
  }
}

async function selectGroup(id: number): Promise<void> {
  activeId.value = id
  confirmTrash.value = false
  try {
    detail.value = await api.duplicates.get(id)
  } catch (err) {
    app.toast(errMessage(err), 'error')
  }
}

async function runScan(): Promise<void> {
  if (scanning.value) return
  scanning.value = true
  error.value = null
  try {
    await api.duplicates.scan()
    // 任务在后台跑：轮询任务列表直到 HASH/DUPLICATE 完成
    await app.refreshTasks()
    const started = Date.now()
    while (Date.now() - started < 10 * 60 * 1000) {
      await new Promise((r) => setTimeout(r, 700))
      await app.refreshTasks()
      const active = app.tasks.some(
        (t) => (t.type === 'HASH' || t.type === 'DUPLICATE') && (t.status === 'running' || t.status === 'pending')
      )
      if (!active) break
    }
    await refresh()
  } catch (err) {
    error.value = errMessage(err)
  } finally {
    scanning.value = false
  }
}

const isResolved = computed(() => detail.value?.status === 'resolved')
const nonKeepIds = computed<number[]>(() => {
  const d = detail.value
  if (!d) return []
  return d.photos.filter((p) => !p.keepFlag).map((p) => p.photoId)
})
const nonKeepCount = computed(() => nonKeepIds.value.length)
const excludedCount = computed(() => detail.value?.photos.filter((p) => p.excluded).length ?? 0)

async function setKeep(photoId: number): Promise<void> {
  if (!detail.value || isResolved.value) return
  try {
    await api.duplicates.setKeep(detail.value.id, photoId)
    await selectGroup(detail.value.id)
    const g = groups.value.find((x) => x.id === detail.value!.id)
    if (g) {
      g.coverPhotoId = photoId
      g.keepPhotoId = photoId
    }
  } catch (err) {
    app.toast(errMessage(err), 'error')
  }
}

/** 确认保留：其余照片只写数据库屏蔽（excluded_at），不移动、不删除文件 */
async function confirmKeep(): Promise<void> {
  if (!detail.value || busy.value) return
  const d = detail.value
  const keepId = d.photos.find((p) => p.keepFlag)?.photoId ?? null
  busy.value = true
  try {
    const res = await api.duplicates.confirm(d.id, keepId)
    app.toast(`已确认保留：${res.excluded} 张重复照片已在数据库中标记为不显示（原文件仍在原处，可随时在「已确认」中重新选择）`)
    await refresh()
  } catch (err) {
    app.toast(errMessage(err), 'error')
  } finally {
    busy.value = false
  }
}

/** 已确认 → 重新选择：解除本组所有照片的屏蔽，回到未确认 */
async function reopen(): Promise<void> {
  if (!detail.value || busy.value) return
  const d = detail.value
  busy.value = true
  try {
    const res = await api.duplicates.reopen(d.id)
    app.toast(`已重新打开该分组：恢复了 ${res.restored} 张照片，可以重新挑选保留项`)
    // 面板切到「全部」并保持选中该组
    if (statusFilter.value === 'resolved') statusFilter.value = 'all'
    activeId.value = d.id
    await refresh()
  } catch (err) {
    app.toast(errMessage(err), 'error')
  } finally {
    busy.value = false
  }
}

/** 已确认详情里单张恢复（解除这一张的屏蔽，不改分组状态） */
async function unexcludeOne(photoId: number): Promise<void> {
  if (!detail.value || busy.value) return
  try {
    await api.duplicates.unexclude(photoId)
    app.toast('已恢复该照片（不再被屏蔽）')
    await refresh()
  } catch (err) {
    app.toast(errMessage(err), 'error')
  }
}

async function ignoreGroup(): Promise<void> {
  if (!detail.value) return
  try {
    await api.duplicates.setStatus(detail.value.id, 'ignored')
    app.toast('已忽略该分组')
    await refresh()
  } catch (err) {
    app.toast(errMessage(err), 'error')
  }
}

/** 显式物理删除（移入系统回收站，二次确认）：只有点两次才会执行，与「确认保留（屏蔽）」无关 */
async function trashSelected(): Promise<void> {
  if (!detail.value || busy.value) return
  if (!confirmTrash.value) {
    confirmTrash.value = true
    return
  }
  confirmTrash.value = false
  const ids = nonKeepIds.value
  if (ids.length === 0) return
  busy.value = true
  try {
    const res = await api.duplicates.trash(ids)
    if (res.ok > 0) app.toast(`已把 ${res.ok} 张移入系统回收站（可从系统回收站还原，应用内不可撤销）`)
    if (res.failed.length) app.toast(`${res.failed.length} 个文件移动失败：${res.failed[0].error}`, 'error')
    await refresh()
  } catch (err) {
    app.toast(errMessage(err), 'error')
  } finally {
    busy.value = false
  }
}

let offLib: (() => void) | null = null
onMounted(async () => {
  offLib = api.events.onLibraryChanged((p) => {
    if (p.reason === 'duplicates') refresh().catch(() => {})
  })
  await refresh()
})
onBeforeUnmount(() => offLib?.())

watch(tab, () => {
  activeId.value = null
  void refresh()
})
watch(statusFilter, () => {
  activeId.value = null
  void refresh()
})
</script>

<template>
  <section class="dup-page">
    <header class="dup-head">
      <div>
        <h1>重复清理</h1>
        <p class="muted">
          找出完全相同的文件、视觉相似的副本与连拍照片。每组里选好要保留的一张，点「确认保留」，其余重复照片只在数据库里标记为屏蔽（不移动、不删除任何文件），
          之后不再出现在时间线、相册、标签、搜索、整理和导出中。已确认的分组可在「已确认」里回看选择，并随时「重新选择」恢复。
        </p>
      </div>
      <div class="head-actions">
        <button class="btn primary" :disabled="scanning" @click="runScan">
          {{ scanning ? '分析中…' : '重新分析' }}
        </button>
      </div>
    </header>

    <div v-if="summary" class="summary-bar">
      <div class="sum-item">
        <span class="sum-num">{{ summary.totalGroups }}</span>
        <span class="muted">个分组</span>
      </div>
      <div class="sum-item">
        <span class="sum-num">{{ summary.pendingGroups }}</span>
        <span class="muted">未确认</span>
      </div>
      <div class="sum-item">
        <span class="sum-num">{{ summary.confirmedGroups }}</span>
        <span class="muted">已确认</span>
      </div>
      <div class="sum-item">
        <span class="sum-num">{{ summary.exact }}</span>
        <span class="muted">精确重复</span>
      </div>
      <div class="sum-item">
        <span class="sum-num">{{ summary.visual }}</span>
        <span class="muted">视觉相似</span>
      </div>
      <div class="sum-item">
        <span class="sum-num">{{ summary.burst }}</span>
        <span class="muted">连拍</span>
      </div>
      <div class="sum-item">
        <span class="sum-num">{{ summary.excludedPhotos }}</span>
        <span class="muted">张已屏蔽（{{ fmtBytes(summary.excludedBytes) }}）</span>
      </div>
    </div>

    <!-- 确认状态筛选：全部 / 已确认 / 未确认 -->
    <div class="status-tabs" role="tablist" aria-label="确认状态">
      <span class="muted status-label">确认状态：</span>
      <button
        v-for="s in STATUS_TABS"
        :key="s.value"
        class="status-tab"
        :class="{ active: statusFilter === s.value }"
        role="tab"
        :aria-selected="statusFilter === s.value"
        @click="statusFilter = s.value"
      >
        {{ s.label }}
        <span v-if="summary" class="tab-count">{{ summary[s.key] }}</span>
      </button>
    </div>

    <div class="tabs" role="tablist">
      <button
        v-for="t in TABS"
        :key="t.value"
        class="tab"
        :class="{ active: tab === t.value }"
        role="tab"
        :aria-selected="tab === t.value"
        @click="tab = t.value"
      >
        {{ t.label }}
        <span v-if="summary && t.key" class="tab-count">{{ summary[t.key] }}</span>
      </button>
    </div>

    <div v-if="error" class="err-box">{{ error }}</div>

    <div v-if="loading && groups.length === 0" class="empty muted">正在加载…</div>

    <div v-else-if="groups.length === 0" class="empty-box">
      <p class="empty-title">
        {{ statusFilter === 'resolved'
          ? '还没有已确认的分组'
          : statusFilter === 'open'
            ? (summary && summary.totalGroups > 0 ? '所有分组都已确认' : '没有未确认的分组')
            : (summary && summary.totalGroups === 0 ? '没有发现重复或相似的照片' : '当前分类下没有分组') }}
      </p>
      <p class="muted">
        {{ statusFilter === 'resolved'
          ? '在「未确认」中挑选保留的照片并点击「确认保留」后，分组会出现在这里，可随时回看并重新选择。'
          : '点击右上角「重新分析」计算文件哈希与感知指纹，生成精确重复、视觉相似与连拍分组。' }}
      </p>
    </div>

    <div v-else class="dup-layout">
      <aside class="group-list scroll-y" aria-label="重复分组列表">
        <button
          v-for="g in groups"
          :key="g.id"
          class="group-item"
          :class="{ active: activeId === g.id, confirmed: g.status === 'resolved' }"
          @click="selectGroup(g.id)"
        >
          <span class="group-cover">
            <img v-if="g.coverPhotoId != null" :src="`photo://thumb/${g.coverPhotoId}`" alt="" loading="lazy" />
          </span>
          <span class="group-info">
            <span class="group-kind" :data-kind="g.kind">{{ KIND_LABEL[g.kind] }}</span>
            <span class="group-meta muted">
              {{ g.photoCount }} 张
              <template v-if="g.status === 'resolved'"> · 已确认</template>
            </span>
            <span v-if="g.status === 'resolved' && g.excludedCount > 0" class="group-meta confirmed-meta muted">
              已屏蔽 {{ g.excludedCount }} 张
            </span>
          </span>
        </button>
      </aside>

      <main v-if="detail" class="detail">
        <div class="detail-head">
          <div>
            <h2>
              {{ KIND_LABEL[detail.kind] }}
              <span class="muted">· {{ detail.photos.length }} 张</span>
              <span v-if="detail.status === 'resolved'" class="resolved-badge">已确认保留</span>
            </h2>
            <p class="muted detail-desc">{{ KIND_DESC[detail.kind] }}</p>
          </div>
          <div class="detail-tools">
            <button class="btn small" @click="compareMode = !compareMode">{{ compareMode ? '列表视图' : '对比视图' }}</button>
            <button v-if="detail.status !== 'resolved'" class="btn small" @click="ignoreGroup">忽略此分组</button>
          </div>
        </div>

        <div v-if="detail.status === 'resolved'" class="resolved-banner">
          <span>
            已确认保留 {{ detail.keepPhotoId != null ? '1' : '0' }} 张，屏蔽 {{ excludedCount }} 张重复照片（文件未移动、未删除，只是不再显示、不参与导出）。确认时间：
            {{ detail.confirmedAt ? new Date(detail.confirmedAt).toLocaleString() : '—' }}
          </span>
          <button class="btn small primary" :disabled="busy" @click="reopen">重新选择（恢复全部并回到未确认）</button>
        </div>

        <div class="photos" :class="{ compare: compareMode }">
          <article
            v-for="p in detail.photos"
            :key="p.photoId"
            class="photo-card"
            :class="{ keep: p.keepFlag && !p.excluded, excluded: p.excluded, openCard: !isResolved }"
          >
            <div class="photo-frame" @click="setKeep(p.photoId)">
              <img v-if="p.thumbState === 1" :src="`photo://thumb/${p.photoId}`" :alt="p.fileName" loading="lazy" />
              <div v-else class="photo-placeholder">无预览</div>
              <span v-if="p.keepFlag && !p.excluded" class="keep-badge">★ 保留</span>
              <span v-else-if="p.excluded" class="excluded-badge">已屏蔽</span>
              <span v-else class="remove-badge">待清理</span>
            </div>
            <div class="photo-meta">
              <div class="file-name" :title="p.fileName">{{ p.fileName }}</div>
              <div class="meta-line muted">
                {{ p.width && p.height ? `${p.width}×${p.height}` : '—' }} · {{ fmtBytes(p.sizeBytes ?? 0) }} · {{ p.ext.toUpperCase() }}
              </div>
              <div class="meta-line muted">
                {{ fmtDate(p.takenAt) }}
                <span v-if="p.distance != null"> · 相似距离 {{ p.distance }}<template v-if="detail.kind === 'visual'">/256</template></span>
              </div>
              <div v-if="p.tags.length" class="meta-line tag-line" aria-label="标签">
                <span v-for="t in p.tags" :key="t.id" class="tag-chip" :title="t.name">
                  <span class="tag-chip-dot" :style="{ background: t.color ?? '#8a8a85' }"></span>{{ t.name }}
                </span>
              </div>
              <div class="meta-line">
                <span class="score" :title="'综合得分（分辨率/大小/清晰度/收藏/评分）'">得分 {{ p.score }}</span>
                <span v-if="p.favorite" class="mini-badge fav">♥</span>
                <span v-if="p.rating" class="mini-badge">{{ p.rating }}★</span>
                <button
                  v-if="!isResolved"
                  class="btn small keep-btn"
                  :class="{ primary: !p.keepFlag }"
                  @click="setKeep(p.photoId)"
                >
                  {{ p.keepFlag ? '保留中' : '保留这张' }}
                </button>
                <button
                  v-else-if="p.excluded"
                  class="btn small keep-btn"
                  :disabled="busy"
                  title="解除这一张的屏蔽，让它重新显示在图库中"
                  @click="unexcludeOne(p.photoId)"
                >
                  恢复这张
                </button>
                <span v-else class="kept-note">保留</span>
              </div>
            </div>
          </article>
        </div>

        <footer class="detail-foot">
          <template v-if="isResolved">
            <div class="foot-info">
              已确认：保留 <strong>1</strong> 张，屏蔽 <strong>{{ excludedCount }}</strong> 张（只改数据库状态，文件未动）。
            </div>
            <div class="foot-actions">
              <button class="btn primary" :disabled="busy" @click="reopen">重新选择</button>
            </div>
          </template>
          <template v-else>
            <div class="foot-info">
              <template v-if="nonKeepCount > 0">
                确认后将屏蔽 <strong>{{ nonKeepCount }}</strong> 张（保留 <strong>{{ detail.photos.length - nonKeepCount }}</strong> 张；不移动、不删除文件）
              </template>
              <template v-else>全部保留中？请点击某一张的「保留这张」设为保留项</template>
            </div>
            <div class="foot-actions">
              <button class="btn primary" :disabled="nonKeepCount === 0 || busy" @click="confirmKeep">
                确认保留（屏蔽其余 {{ nonKeepCount }} 张）
              </button>
              <button
                class="btn danger"
                :class="{ confirm: confirmTrash }"
                :disabled="nonKeepCount === 0 || busy"
                title="真正删除文件（进系统回收站），一般不需要：默认只需「确认保留」屏蔽即可"
                @click="trashSelected"
              >
                {{ confirmTrash ? '再次点击确认：移入回收站' : '移入系统回收站（物理删除）' }}
              </button>
            </div>
          </template>
        </footer>
      </main>
    </div>
  </section>
</template>

<style scoped>
.dup-page {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  padding: 22px 24px 0;
}
.dup-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 20px;
}
.dup-head h1 {
  font-size: 20px;
  font-weight: 600;
  margin: 0 0 4px;
}
.dup-head p {
  margin: 0;
  font-size: 12px;
  max-width: 720px;
  line-height: 1.5;
}
.head-actions {
  display: flex;
  gap: 8px;
  flex-shrink: 0;
}
.summary-bar {
  display: flex;
  gap: 22px;
  flex-wrap: wrap;
  margin: 14px 0 10px;
  padding: 10px 14px;
  background: var(--bg-elev);
  border: 1px solid var(--border);
  border-radius: 10px;
}
.sum-item {
  display: flex;
  align-items: baseline;
  gap: 5px;
  font-size: 12px;
}
.sum-num {
  font-size: 17px;
  font-weight: 600;
  color: var(--text);
  font-variant-numeric: tabular-nums;
}
.status-tabs {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 6px;
}
.status-label {
  font-size: 12px;
}
.status-tab {
  border: 1px solid var(--border);
  background: var(--bg-elev);
  border-radius: 999px;
  padding: 3px 12px;
  font-size: 12px;
  color: var(--text-2);
  display: inline-flex;
  align-items: center;
  gap: 5px;
  cursor: pointer;
}
.status-tab.active {
  color: #fff;
  background: var(--accent);
  border-color: var(--accent);
  font-weight: 500;
}
.status-tab.active .tab-count {
  background: rgba(255, 255, 255, 0.25);
  color: #fff;
}
.tabs {
  display: flex;
  gap: 4px;
  border-bottom: 1px solid var(--border);
  margin-bottom: 12px;
}
.tab {
  border: none;
  background: transparent;
  padding: 8px 12px;
  font-size: 13px;
  color: var(--text-2);
  border-bottom: 2px solid transparent;
  margin-bottom: -1px;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  cursor: pointer;
}
.tab.active {
  color: #2d2778;
  border-bottom-color: var(--accent);
  font-weight: 500;
}
.tab-count {
  font-size: 11px;
  background: #e3e3de;
  border-radius: 999px;
  padding: 0 6px;
  color: var(--text-2);
}
.err-box {
  background: #fcebeb;
  color: #791f1f;
  border-radius: 8px;
  padding: 8px 12px;
  font-size: 13px;
  margin-bottom: 10px;
}
.empty {
  padding: 60px 0;
  text-align: center;
}
.empty-box {
  padding: 60px 20px;
  text-align: center;
}
.empty-title {
  font-size: 16px;
  font-weight: 500;
  margin: 0 0 6px;
  color: var(--text);
}
.dup-layout {
  flex: 1;
  min-height: 0;
  display: flex;
  gap: 14px;
  padding-bottom: 14px;
}
.group-list {
  width: 220px;
  flex: 0 0 220px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-right: 4px;
}
.group-item {
  display: flex;
  align-items: center;
  gap: 10px;
  border: 1px solid var(--border);
  background: var(--bg-elev);
  border-radius: 8px;
  padding: 6px;
  text-align: left;
  cursor: pointer;
}
.group-item.active {
  border-color: var(--accent);
  background: var(--accent-soft);
}
/* 已确认的分组在「全部」里整行变灰（仍然可点开回看） */
.group-item.confirmed:not(.active) {
  opacity: 0.5;
  background: #f1f1ee;
  filter: grayscale(1);
}
.group-item.confirmed.active {
  background: #ececea;
  filter: grayscale(0.85);
}
.group-cover {
  width: 54px;
  height: 54px;
  border-radius: 5px;
  overflow: hidden;
  background: #e7e7e2;
  flex: 0 0 54px;
}
.group-cover img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
.group-info {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.group-kind {
  font-size: 12px;
  font-weight: 500;
}
.group-kind[data-kind='exact'] {
  color: #993c1d;
}
.group-kind[data-kind='visual'] {
  color: #534ab7;
}
.group-kind[data-kind='burst'] {
  color: #0f6e56;
}
.group-meta {
  font-size: 11px;
}
.confirmed-meta {
  color: #6a6a64;
}
.detail {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  background: var(--bg-elev);
  border: 1px solid var(--border);
  border-radius: 10px;
  overflow: hidden;
}
.detail-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  padding: 12px 14px;
  border-bottom: 1px solid var(--border);
}
.detail-head h2 {
  font-size: 15px;
  margin: 0;
  font-weight: 600;
}
.resolved-badge {
  display: inline-block;
  margin-left: 8px;
  font-size: 11px;
  font-weight: 500;
  padding: 1px 8px;
  border-radius: 999px;
  background: #e3e3de;
  color: var(--text-2);
  vertical-align: middle;
}
.detail-desc {
  margin: 4px 0 0;
  font-size: 12px;
}
.detail-tools {
  display: flex;
  gap: 6px;
}
.resolved-banner {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  padding: 8px 14px;
  background: #f1f1ee;
  border-bottom: 1px solid var(--border);
  font-size: 12px;
  color: var(--text-2);
}
.photos {
  flex: 1;
  overflow-y: auto;
  padding: 12px;
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-content: flex-start;
}
.photos.compare {
  flex-wrap: nowrap;
  overflow-x: auto;
}
.photo-card {
  border: 1px solid var(--border);
  border-radius: 8px;
  overflow: hidden;
  width: 220px;
  display: flex;
  flex-direction: column;
  background: #fff;
}
.photos.compare .photo-card {
  flex: 1 1 0;
  min-width: 180px;
  max-width: 380px;
}
.photo-card.keep {
  border-color: var(--ok);
  box-shadow: 0 0 0 1px var(--ok);
}
/* 已屏蔽（遗弃）的照片：整卡变灰、可预览但不可再被选为关联之外的保留项 */
.photo-card.excluded {
  opacity: 0.55;
  filter: grayscale(1);
  background: #f4f4f1;
}
.photo-frame {
  position: relative;
  height: 180px;
  background: #e7e7e2;
  display: flex;
  align-items: center;
  justify-content: center;
}
.photo-card.openCard .photo-frame {
  cursor: pointer;
}
.photos.compare .photo-frame {
  height: 300px;
}
.photo-frame img {
  width: 100%;
  height: 100%;
  object-fit: contain;
  display: block;
}
.photo-placeholder {
  color: #9a9a94;
  font-size: 12px;
}
.keep-badge,
.remove-badge,
.excluded-badge {
  position: absolute;
  top: 6px;
  left: 6px;
  font-size: 11px;
  padding: 2px 7px;
  border-radius: 999px;
  color: #fff;
}
.keep-badge {
  background: var(--ok);
}
.remove-badge {
  background: rgba(0, 0, 0, 0.55);
}
.excluded-badge {
  background: #6a6a64;
}
.photo-meta {
  padding: 8px 10px 10px;
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: 12px;
}
.file-name {
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.meta-line {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}
.score {
  font-size: 11px;
  color: var(--text-2);
  margin-right: auto;
}
.mini-badge {
  font-size: 11px;
  background: #faeeda;
  color: #633806;
  border-radius: 4px;
  padding: 0 5px;
}
.mini-badge.fav {
  background: #fbeaf0;
  color: #72243e;
}
.tag-line {
  gap: 4px;
}
.tag-chip {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  max-width: 100%;
  padding: 0 6px 0 5px;
  border-radius: 999px;
  background: #f1f1ee;
  color: var(--text);
  font-size: 11px;
  line-height: 1.6;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tag-chip-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex: 0 0 6px;
}
.keep-btn {
  margin-left: 4px;
}
.kept-note {
  font-size: 11px;
  color: var(--ok);
  font-weight: 500;
  margin-left: auto;
}
.detail-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 14px;
  border-top: 1px solid var(--border);
  background: #fafaf8;
  flex-wrap: wrap;
}
.foot-info {
  font-size: 13px;
}
.foot-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
.foot-actions .btn.danger.confirm {
  background: #a32d2d;
  color: #fff;
  border-color: #a32d2d;
}
</style>
