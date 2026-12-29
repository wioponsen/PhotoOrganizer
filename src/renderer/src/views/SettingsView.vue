<script setup lang="ts">
import { onMounted, ref } from 'vue'
import type { CacheStats } from '@shared/types'
import { errMessage, useAppStore } from '../stores/app'

const api = (window as unknown as { api: import('../api').Api }).api
const app = useAppStore()
const stats = ref<CacheStats | null>(null)
const busy = ref(false)

async function refresh(): Promise<void> {
  stats.value = await api.cache.stats()
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`
}

async function clearCache(): Promise<void> {
  if (busy.value) return
  busy.value = true
  try {
    const res = await api.cache.clear()
    app.toast(`已清理 ${res.removedFiles} 个缓存文件，缩略图将在后台重新生成`)
    await refresh()
  } catch (err) {
    app.toast(errMessage(err), 'error')
  } finally {
    busy.value = false
  }
}

onMounted(() => {
  void refresh()
  void app.refreshTasks()
})
</script>

<template>
  <section class="page scroll-y">
    <header class="page-head">
      <h1>设置</h1>
    </header>

    <div class="card">
      <h2>图库</h2>
      <dl>
        <dt>照片数量</dt>
        <dd>{{ app.photoCount.toLocaleString() }} 张</dd>
        <dt>数据库文件</dt>
        <dd class="mono">{{ app.dbPath }}</dd>
        <dt>应用版本</dt>
        <dd>{{ app.version || '0.1.0' }}</dd>
      </dl>
      <p class="muted small">数据库每日自动备份在用户数据目录 backup 文件夹，保留最近 7 份。</p>
    </div>

    <div class="card">
      <h2>缩略图缓存</h2>
      <div v-if="stats" class="cache-stats">
        <div class="stat">
          <span class="stat-num">{{ stats.thumbsFiles.toLocaleString() }}</span>
          <span class="muted">张缩略图</span>
          <span class="muted">· {{ fmtBytes(stats.thumbsBytes) }}</span>
        </div>
        <div class="stat">
          <span class="stat-num">{{ stats.previewsFiles.toLocaleString() }}</span>
          <span class="muted">张预览图</span>
          <span class="muted">· {{ fmtBytes(stats.previewsBytes) }}</span>
        </div>
      </div>
      <p class="muted small">缓存可随时清理，清理后只影响显示速度，不影响原图与数据库索引。</p>
      <button class="btn" :disabled="busy" @click="clearCache">清理缩略图缓存</button>
    </div>

    <div class="card">
      <h2>最近任务记录</h2>
      <p v-if="app.tasks.length === 0" class="muted">暂无任务记录</p>
      <table v-else class="task-table">
        <thead>
          <tr>
            <th>类型</th>
            <th>说明</th>
            <th>状态</th>
            <th>进度</th>
            <th>开始时间</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="t in app.tasks.slice(0, 30)" :key="t.id">
            <td>{{ t.type }}</td>
            <td>{{ t.label || '—' }}</td>
            <td>
              <span class="status" :data-s="t.status">{{ statusLabel(t.status) }}</span>
            </td>
            <td>{{ t.done.toLocaleString() }} / {{ t.total.toLocaleString() }}<span v-if="t.failed"> · 失败 {{ t.failed }}</span></td>
            <td>{{ t.startedAt ? new Date(t.startedAt).toLocaleString() : '—' }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>

<script lang="ts">
function statusLabel(s: string): string {
  const map: Record<string, string> = {
    pending: '等待中',
    running: '进行中',
    paused: '已暂停',
    done: '已完成',
    failed: '失败',
    canceled: '已取消'
  }
  return map[s] ?? s
}
export default { methods: { statusLabel } }
</script>

<style scoped>
.page {
  height: 100%;
  padding: 28px 32px 40px;
  max-width: 1100px;
  width: 100%;
  margin: 0 auto;
}
.page-head h1 {
  font-size: 22px;
  font-weight: 600;
  margin: 0 0 20px;
}
.card {
  background: var(--bg-elev);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 18px 20px;
  margin-bottom: 16px;
}
.card h2 {
  font-size: 15px;
  font-weight: 600;
  margin: 0 0 12px;
}
dl {
  display: grid;
  grid-template-columns: 110px 1fr;
  row-gap: 8px;
  column-gap: 12px;
  margin: 0 0 10px;
  font-size: 13px;
}
dt {
  color: var(--text-2);
}
dd {
  margin: 0;
}
.mono {
  font-family: Consolas, 'Cascadia Mono', monospace;
  font-size: 12px;
  word-break: break-all;
}
.small {
  font-size: 12px;
  line-height: 1.6;
  margin: 8px 0 12px;
}
.cache-stats {
  display: flex;
  gap: 32px;
  margin-bottom: 6px;
}
.stat {
  display: flex;
  align-items: baseline;
  gap: 4px;
  font-size: 13px;
}
.stat-num {
  font-size: 20px;
  font-weight: 600;
  color: var(--text);
}
.task-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}
.task-table th {
  text-align: left;
  font-weight: 500;
  color: var(--text-2);
  padding: 6px 8px;
  border-bottom: 1px solid var(--border);
}
.task-table td {
  padding: 6px 8px;
  border-bottom: 1px solid #eee;
}
.status[data-s='done'] {
  color: var(--ok);
}
.status[data-s='failed'] {
  color: var(--danger);
}
.status[data-s='running'] {
  color: var(--accent);
}
.status[data-s='paused'] {
  color: #854f0b;
}
</style>
