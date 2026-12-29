<script setup lang="ts">
import { computed } from 'vue'
import type { TaskInfo } from '@shared/types'
import { useAppStore } from '../stores/app'

const store = useAppStore()

const list = computed<TaskInfo[]>(() => [...store.runningTasks, ...store.pausedTasks])

function labelOf(t: TaskInfo): string {
  if (t.type === 'SCAN') return t.label || '扫描'
  if (t.type === 'THUMB') return '生成缩略图'
  if (t.type === 'FACE') return t.label || '人脸检测与人物聚类'
  if (t.type === 'PET') return t.label || '宠物识别与个体分组'
  return t.label || t.type
}

function pct(t: TaskInfo): string {
  if (t.type === 'SCAN') return t.done > 0 ? `${t.done.toLocaleString()} 张` : '扫描中…'
  if (t.total > 0) return `${t.done.toLocaleString()} / ${t.total.toLocaleString()}`
  return t.done > 0 ? `${t.done.toLocaleString()} 张` : '处理中…'
}

function percent(t: TaskInfo): number | null {
  if (t.type !== 'THUMB' || t.total <= 0) return null
  return Math.min(100, Math.round((t.done / t.total) * 100))
}
</script>

<template>
  <footer class="taskbar" aria-label="后台任务">
    <span v-if="list.length === 0" class="task-idle muted">没有正在进行的任务</span>
    <div v-else class="task-list">
      <div v-for="t in list" :key="t.id" class="task-item">
        <span class="task-dot" :data-status="t.status"></span>
        <span class="task-label">{{ labelOf(t) }}</span>
        <span class="task-progress">{{ pct(t) }}</span>
        <span class="task-bar">
          <span
            v-if="percent(t) != null"
            class="task-bar-fill"
            :style="{ width: percent(t) + '%' }"
          ></span>
          <span v-else class="task-bar-fill indeterminate"></span>
        </span>
        <button
          v-if="t.status === 'paused'"
          class="btn small"
          @click="store.resumeTask(t.id)"
        >
          继续
        </button>
        <button v-else class="btn small" @click="store.pauseTask(t.id)">暂停</button>
        <button class="btn small danger" @click="store.cancelTask(t.id)">取消</button>
      </div>
    </div>
  </footer>
</template>

<style scoped>
.taskbar {
  height: 38px;
  flex: 0 0 38px;
  border-top: 1px solid var(--border);
  background: var(--bg-elev);
  display: flex;
  align-items: center;
  padding: 0 12px;
  font-size: 12px;
}
.task-idle {
  font-size: 12px;
}
.task-list {
  display: flex;
  gap: 20px;
  align-items: center;
  width: 100%;
  overflow-x: auto;
}
.task-item {
  display: flex;
  align-items: center;
  gap: 8px;
  white-space: nowrap;
}
.task-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--accent);
}
.task-dot[data-status='paused'] {
  background: #d97706;
}
.task-label {
  font-weight: 500;
}
.task-progress {
  color: var(--text-2);
  font-variant-numeric: tabular-nums;
}
.task-bar {
  width: 140px;
  height: 4px;
  border-radius: 2px;
  background: #e3e3df;
  overflow: hidden;
  display: inline-block;
}
.task-bar-fill {
  display: block;
  height: 100%;
  background: var(--accent);
  border-radius: 2px;
  transition: width 0.3s ease;
}
.task-bar-fill.indeterminate {
  width: 35%;
  animation: task-indeterminate 1.2s ease-in-out infinite;
}
@keyframes task-indeterminate {
  0% {
    transform: translateX(-100%);
  }
  100% {
    transform: translateX(300%);
  }
}
</style>
