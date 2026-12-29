<script setup lang="ts">
import { onMounted, ref } from 'vue'
import type { SourceInfo } from '@shared/types'
import { errMessage, useAppStore } from '../stores/app'

const api = (window as unknown as { api: import('../api').Api }).api
const app = useAppStore()
const confirmRemoveId = ref<number | null>(null)

onMounted(() => {
  app.refreshSources().catch(() => {})
})

async function add(): Promise<void> {
  await app.addSourceByDialog()
}

async function remove(s: SourceInfo): Promise<void> {
  if (confirmRemoveId.value !== s.id) {
    confirmRemoveId.value = s.id
    return
  }
  confirmRemoveId.value = null
  try {
    await api.sources.remove(s.id)
    if (app.selectedSourceId === s.id) app.setSourceFilter(null)
    await app.refreshSources()
    await app.refreshAppInfo()
    app.toast(`已移除来源：${s.path}（索引记录已删除，原文件不受影响）`)
  } catch (err) {
    app.toast(errMessage(err), 'error')
  }
}

async function toggle(s: SourceInfo): Promise<void> {
  await api.sources.setEnabled(s.id, !s.enabled)
  await app.refreshSources()
}

async function relocate(s: SourceInfo): Promise<void> {
  try {
    await api.sources.relocate(s.id)
    await app.refreshSources()
    app.toast('已重新定位来源路径')
  } catch (err) {
    if (errMessage(err).includes('已取消')) return
    app.toast(errMessage(err), 'error')
  }
}

function fmtTime(ts: number | null): string {
  if (!ts) return '从未扫描'
  const d = new Date(ts)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

function isScanning(s: SourceInfo): boolean {
  // 直接用任务 payload 里的 sourceId（不再用 label 反推，避免别名重名时误标）
  return app.tasks.some(
    (t) => t.type === 'SCAN' && (t.status === 'running' || t.status === 'pending') && t.sourceId === s.id
  )
}
</script>

<template>
  <section class="page scroll-y">
    <header class="page-head">
      <div>
        <h1>来源管理</h1>
        <p class="muted">只建立索引与缩略图缓存，<strong>不会移动、重命名或删除原文件</strong>。</p>
      </div>
      <button class="btn primary" @click="add">＋ 添加文件夹</button>
    </header>

    <div v-if="app.sources.length === 0" class="empty-card">
      <p class="empty-title">还没有挂载任何来源</p>
      <p class="muted">支持本地磁盘、移动硬盘、NAS 映射盘等任意目录。</p>
      <button class="btn primary" @click="add">选择照片文件夹</button>
    </div>

    <ul v-else class="source-list">
      <li v-for="s in app.sources" :key="s.id" class="source-card" :class="{ offline: !s.reachable }">
        <div class="source-main">
          <div class="source-title">
            <span class="path">{{ s.alias ? `${s.alias} · ${s.path}` : s.path }}</span>
            <span v-if="!s.reachable" class="badge warn">路径不可达</span>
            <span v-if="!s.enabled" class="badge muted">已停用</span>
            <span v-if="isScanning(s)" class="badge accent">扫描中…</span>
          </div>
          <div class="source-meta muted">
            <span>{{ s.photoCount.toLocaleString() }} 张照片</span>
            <span v-if="s.missingCount > 0" class="warn-text">· {{ s.missingCount.toLocaleString() }} 张暂时缺失</span>
            <span>· 上次扫描：{{ fmtTime(s.lastScanAt) }}</span>
            <span v-if="!s.enabled" class="warn-text">· 已停用（已索引的照片仍会显示，但不会重新扫描）</span>
          </div>
        </div>
        <div class="source-actions">
          <button class="btn" :disabled="!s.reachable || !s.enabled || isScanning(s)" :title="!s.enabled ? '来源已停用，启用后才能扫描' : ''" @click="app.scanSource(s.id)">重新扫描</button>
          <button v-if="!s.reachable" class="btn" @click="relocate(s)">重新定位</button>
          <button class="btn" @click="toggle(s)">{{ s.enabled ? '停用' : '启用' }}</button>
          <button class="btn" :class="{ danger: confirmRemoveId === s.id }" @click="remove(s)">
            {{ confirmRemoveId === s.id ? '确认移除？' : '移除' }}
          </button>
        </div>
      </li>
    </ul>

    <p class="foot-note muted">
      移除只删除索引记录，不会删除磁盘上的照片。
    </p>
  </section>
</template>

<style scoped>
.page {
  height: 100%;
  padding: 28px 32px 40px;
  max-width: 1200px;
  width: 100%;
  margin: 0 auto;
}
.page-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 24px;
  margin-bottom: 24px;
}
.page-head h1 {
  font-size: 22px;
  font-weight: 600;
  margin: 0 0 6px;
}
.page-head p {
  margin: 0;
  font-size: 13px;
  line-height: 1.6;
}
.empty-card {
  background: var(--bg-elev);
  border: 1px dashed var(--border);
  border-radius: 12px;
  padding: 48px 24px;
  text-align: center;
}
.empty-title {
  font-size: 16px;
  font-weight: 500;
  margin: 0 0 6px;
  color: var(--text);
}
.empty-card .btn {
  margin-top: 14px;
}
.source-list {
  list-style: none;
  padding: 0;
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.source-card {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 16px;
  background: var(--bg-elev);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 14px 16px;
}
.source-card.offline {
  border-color: #e6c07a;
  background: #fffaf0;
}
.source-main {
  min-width: 0;
  flex: 1;
}
.source-title {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  font-weight: 500;
}
.source-title .path {
  word-break: break-all;
}
.badge {
  font-size: 11px;
  padding: 1px 7px;
  border-radius: 999px;
  font-weight: 400;
}
.badge.warn {
  background: #faeeda;
  color: #633806;
}
.badge.muted {
  background: #efefef;
  color: #5e5e5e;
}
.badge.accent {
  background: var(--accent-soft);
  color: #2d2778;
}
.source-meta {
  margin-top: 6px;
  font-size: 12px;
  display: flex;
  flex-wrap: wrap;
  gap: 4px 6px;
}
.warn-text {
  color: #854f0b;
}
.source-actions {
  display: flex;
  gap: 6px;
  flex-shrink: 0;
  flex-wrap: wrap;
  justify-content: flex-end;
}
.foot-note {
  margin-top: 20px;
  font-size: 12px;
  line-height: 1.6;
}
</style>
