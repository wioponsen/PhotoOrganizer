import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import type { SourceInfo, TaskInfo } from '@shared/types'
import type { Api } from '../api'

const api = (): Api => (window as unknown as { api: Api }).api

export interface ToastItem {
  id: number
  text: string
  kind: 'info' | 'warn' | 'error'
}

let toastSeq = 0

export const useAppStore = defineStore('app', () => {
  const sources = ref<SourceInfo[]>([])
  const tasks = ref<TaskInfo[]>([])
  const photoCount = ref(0)
  const dbPath = ref('')
  const version = ref('')
  const selectedSourceId = ref<number | null>(null)
  const favoriteOnly = ref(false)
  const minRating = ref(0)
  const toasts = ref<ToastItem[]>([])

  /** 侧栏可用的全部筛选条件（时间线过滤） */
  const activeFilterCount = computed(
    () => (selectedSourceId.value != null ? 1 : 0) + (favoriteOnly.value ? 1 : 0) + (minRating.value > 0 ? 1 : 0)
  )

  const runningTasks = computed(() => tasks.value.filter((t) => t.status === 'running' || t.status === 'pending'))
  const pausedTasks = computed(() => tasks.value.filter((t) => t.status === 'paused'))

  function toast(text: string, kind: ToastItem['kind'] = 'info'): void {
    const item: ToastItem = { id: ++toastSeq, text, kind }
    toasts.value.push(item)
    setTimeout(() => {
      toasts.value = toasts.value.filter((t) => t.id !== item.id)
    }, 3600)
  }

  async function refreshSources(): Promise<void> {
    sources.value = await api().sources.list()
  }

  async function refreshTasks(): Promise<void> {
    tasks.value = await api().tasks.list()
  }

  async function refreshAppInfo(): Promise<void> {
    const info = await api().app.info()
    photoCount.value = info.photoCount
    dbPath.value = info.dbPath
    version.value = info.version
  }

  function applyTaskUpdate(t: TaskInfo): void {
    const idx = tasks.value.findIndex((x) => x.id === t.id)
    if (idx >= 0) tasks.value[idx] = t
    else tasks.value.unshift(t)
    // 已完成/失败/取消的任务在任务栏隐藏（保留最近记录在设置页）
    if (t.status === 'done' || t.status === 'failed' || t.status === 'canceled') {
      if (t.type === 'SCAN') {
        refreshSources().catch(() => {})
        refreshAppInfo().catch(() => {})
      }
    }
  }

  async function addSourceByDialog(): Promise<void> {
    const picked = await api().sources.pickDirectory()
    if (picked.cancelled || !picked.path) return
    try {
      const info = await api().sources.add(picked.path)
      await refreshSources()
      toast(`已添加：${info.path}`)
      // 添加后自动开始扫描
      await api().sources.scan(info.id)
      void refreshTasks()
    } catch (err) {
      toast(errMessage(err), 'error')
    }
  }

  async function scanSource(id: number): Promise<void> {
    try {
      await api().sources.scan(id)
      await refreshTasks()
    } catch (err) {
      toast(errMessage(err), 'error')
    }
  }

  async function pauseTask(id: number): Promise<void> {
    await api().tasks.pause(id)
    await refreshTasks()
  }

  async function resumeTask(id: number): Promise<void> {
    await api().tasks.resume(id)
    await refreshTasks()
  }

  async function cancelTask(id: number): Promise<void> {
    await api().tasks.cancel(id)
    await refreshTasks()
  }

  function setSourceFilter(id: number | null): void {
    selectedSourceId.value = id
  }

  return {
    sources,
    tasks,
    photoCount,
    dbPath,
    version,
    selectedSourceId,
    favoriteOnly,
    minRating,
    toasts,
    activeFilterCount,
    runningTasks,
    pausedTasks,
    toast,
    refreshSources,
    refreshTasks,
    refreshAppInfo,
    applyTaskUpdate,
    addSourceByDialog,
    scanSource,
    pauseTask,
    resumeTask,
    cancelTask,
    setSourceFilter
  }
})

export function errMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === 'string') return err
  if (err && typeof err === 'object' && 'message' in err) return String((err as { message: unknown }).message)
  return String(err)
}
