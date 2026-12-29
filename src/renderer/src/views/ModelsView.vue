<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import type { AiDownloadConfig, AiDownloadProgress, AiStatus } from '@shared/ai'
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

const status = ref<AiStatus | null>(null)
// 三类模型各自独立的下载状态与进度，互不影响
type ModelKind = 'semantic' | 'face' | 'pet'
const downloading = ref<Record<ModelKind, boolean>>({ semantic: false, face: false, pet: false })
const progresses = ref<Record<ModelKind, AiDownloadProgress | null>>({ semantic: null, face: null, pet: null })
const savingMirror = ref(false)
const savingGpu = ref(false)
const embedding = ref(false)
const config = ref<AiDownloadConfig | null>(null)
const mirrorInput = ref('')
const viewerOpen = ref(false)
let offProgress: (() => void) | null = null
let offLib: (() => void) | null = null
let offTask: (() => void) | null = null
let statusTimer: number | null = null

// ── 语义搜索（原「人物与 AI」页的搜索框迁到这里） ──
const query = ref('')
const searching = ref(false)
const results = ref<{ photo: PhotoIndexItem; score: number }[]>([])
const hasSearched = ref(false)
let savedTimeline: {
  items: PhotoIndexItem[]
  total: number
  selectedId: number | null
  scope: typeof photoStore.scope
  maxPageReached: boolean
} | null = null

function fmtBytes(n: number): string {
  if (!n) return '0 B'
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`
}
const progressPct = (kind: ModelKind): number => {
  const p = progresses.value[kind]
  if (!p || !p.total) return 0
  return Math.min(100, Math.round((p.got / p.total) * 100))
}
const progressText = (kind: ModelKind): string => {
  const p = progresses.value[kind]
  if (!p) return ''
  return `正在下载 ${p.file}（${p.index + 1}/${p.count}）· ${fmtBytes(p.got)} / ${p.total ? fmtBytes(p.total) : '未知大小'}`
}

async function loadConfig(): Promise<void> {
  try {
    config.value = await api.ai.downloadConfig()
    mirrorInput.value = config.value.mirror
  } catch (err) {
    app.toast(errMessage(err), 'error')
  }
}

async function refreshStatus(): Promise<void> {
  try {
    status.value = await api.ai.status()
  } catch (err) {
    app.toast(errMessage(err), 'error')
  }
}

async function saveMirror(value: string | null): Promise<void> {
  if (savingMirror.value) return
  savingMirror.value = true
  try {
    const c = await api.ai.setMirror(value)
    config.value = c
    mirrorInput.value = c.mirror
    app.toast(value === null ? '已恢复默认镜像站' : c.mirror ? '已保存镜像站设置' : '已切换为仅使用官方源')
  } catch (err) {
    app.toast(errMessage(err), 'error')
  } finally {
    savingMirror.value = false
  }
}

const gpuBadgeText = computed(() => {
  if (!config.value) return ''
  if (!config.value.gpuSupported) return '当前平台不支持'
  if (!config.value.gpuAcceleration) return '已关闭（纯 CPU）'
  if (status.value?.gpu?.active) return 'GPU 加速中'
  return '已开启（GPU 初始化中，失败会自动回退 CPU）'
})
const gpuBadgeClass = computed(() => {
  if (!config.value || !config.value.gpuAcceleration) return 'warn'
  return status.value?.gpu?.active ? 'ok' : 'warn'
})

async function toggleGpu(enabled: boolean): Promise<void> {
  if (savingGpu.value || !config.value) return
  savingGpu.value = true
  try {
    config.value = await api.ai.setGpu(enabled)
    status.value = await api.ai.status().catch(() => status.value)
    app.toast(enabled ? '已开启 GPU 加速，下次识别/嵌入时生效' : '已关闭 GPU 加速，将使用 CPU 推理')
  } catch (err) {
    app.toast('切换 GPU 加速失败：' + errMessage(err), 'error')
  } finally {
    savingGpu.value = false
  }
}

async function download(kind: ModelKind = 'semantic'): Promise<void> {
  if (downloading.value[kind]) return
  downloading.value[kind] = true
  progresses.value[kind] = null
  try {
    status.value = await api.ai.downloadModel(kind)
    const ready = kind === 'face' ? !!status.value.face?.ready : kind === 'pet' ? !!status.value.pet?.ready : status.value.clip.ready
    app.toast(ready ? (kind === 'face' ? '人脸模型下载完成' : kind === 'pet' ? '宠物模型下载完成' : '模型下载完成') : '下载结束，但模型文件仍不完整，请重试')
    await refreshStatus()
  } catch (err) {
    status.value = await api.ai.status().catch(() => status.value)
    app.toast('下载失败：' + errMessage(err), 'error')
  } finally {
    downloading.value[kind] = false
    progresses.value[kind] = null
  }
}

async function startEmbed(): Promise<void> {
  if (embedding.value) return
  embedding.value = true
  try {
    await api.ai.startEmbed()
    app.toast('已开始后台生成图像嵌入，进度会自动刷新')
    await refreshStatus()
    startStatusPolling()
  } catch (err) {
    app.toast(errMessage(err), 'error')
  } finally {
    embedding.value = false
  }
}

function startStatusPolling(): void {
  if (statusTimer != null) return
  statusTimer = window.setInterval(() => {
    if (!status.value?.running) stopStatusPolling()
    void refreshStatus()
  }, 800)
}
function stopStatusPolling(): void {
  if (statusTimer != null) {
    window.clearInterval(statusTimer)
    statusTimer = null
  }
}

async function regenerateTags(): Promise<void> {
  try {
    await api.ai.retagAll()
    app.toast('已开始重新生成 AI 标签')
  } catch (err) {
    app.toast(errMessage(err), 'error')
  }
}

async function search(): Promise<void> {
  const q = query.value.trim()
  if (!q || searching.value) return
  if (!status.value?.clip.ready) {
    app.toast('请先下载语义模型', 'warn')
    return
  }
  if (!status.value.embeddedCount) {
    app.toast('还没有生成图像嵌入，请先点击「生成图像嵌入」', 'warn')
    return
  }
  searching.value = true
  hasSearched.value = true
  try {
    const hits = await api.ai.semanticSearch(q, undefined, app.selectedSourceId)
    const res = await api.photos.index({ ids: hits.map((h) => h.id), sort: 'taken_desc' }, 0, Math.max(1, hits.length))
    const byId = new Map(res.items.map((it) => [it.id, it]))
    results.value = hits
      .filter((h) => byId.has(h.id))
      .map((h) => ({ photo: byId.get(h.id)!, score: h.score }))
  } catch (err) {
    app.toast(errMessage(err), 'error')
  } finally {
    searching.value = false
  }
}

function openResult(r: { photo: PhotoIndexItem }): void {
  if (!savedTimeline) {
    savedTimeline = {
      items: [...photoStore.items],
      total: photoStore.total,
      selectedId: photoStore.selectedId,
      scope: { ...photoStore.scope },
      maxPageReached: photoStore.maxPageReached
    }
  }
  photoStore.items = results.value.map((x) => x.photo)
  photoStore.total = results.value.length
  photoStore.maxPageReached = true
  photoStore.selectedId = r.photo.id
  viewerOpen.value = true
}
function closeViewer(): void {
  viewerOpen.value = false
  photoStore.selectedId = null
  if (savedTimeline) {
    photoStore.items = savedTimeline.items
    photoStore.total = savedTimeline.total
    photoStore.selectedId = savedTimeline.selectedId
    photoStore.scope = savedTimeline.scope
    photoStore.maxPageReached = savedTimeline.maxPageReached
    savedTimeline = null
  } else {
    photoStore.maxPageReached = false
    void photoStore.reload()
  }
}

/** 在当前语义搜索结果上直接发起人物/宠物识别（限定范围） */
async function recognizeResults(kind: 'face' | 'pet'): Promise<void> {
  const ids = results.value.map((r) => r.photo.id)
  if (ids.length === 0) return
  try {
    if (kind === 'face') await api.faces.start(ids)
    else await api.pets.start(ids)
    app.toast(`已在 ${ids.length} 张搜索结果上开始${kind === 'face' ? '人脸' : '宠物'}识别（限定的照片会重新识别一遍），完成后到「人物与宠物」查看分组`)
  } catch (err) {
    app.toast(errMessage(err), 'error')
  }
}


onMounted(async () => {
  offProgress = api.events.onModelProgress((p) => {
    const k: ModelKind = p.kind ?? 'semantic'
    if (!downloading.value[k]) downloading.value[k] = true
    progresses.value[k] = p
  })
  offLib = api.events.onLibraryChanged((p) => {
    if (p.reason === 'embeddings' || p.reason === 'tags' || p.reason === 'aiModel' || p.reason === 'aiConfig') {
      void refreshStatus()
    }
  })
  offTask = api.events.onTaskUpdate((t) => {
    if (t.type === 'AI_EMBED' || t.type === 'AI_TAG' || t.type === 'FACE' || t.type === 'PET') {
      if (t.status === 'done' || t.status === 'failed' || t.status === 'canceled' || t.status === 'paused') void refreshStatus()
    }
  })
  await Promise.all([refreshStatus(), loadConfig()])
  if (status.value?.running) startStatusPolling()
})
onBeforeUnmount(() => {
  offProgress?.()
  offLib?.()
  offTask?.()
  stopStatusPolling()
  if (viewerOpen.value) closeViewer()
})
</script>

<template>
  <section class="page scroll-y">
    <header class="page-head">
      <h1>AI 模型与设置</h1>
      <p class="muted">全部推理都在本机完成，不上传任何照片。</p>
    </header>

    <!-- 1. 模型镜像 -->
    <div v-if="config" class="card">
      <h2>模型镜像</h2>
      <div class="row">
        <input v-model="mirrorInput" class="mirror-input" type="text" placeholder="例如 https://hf-mirror.com（留空 = 仅官方源）" aria-label="模型镜像站地址" />
        <button class="btn primary" type="button" :disabled="savingMirror" @click="saveMirror(mirrorInput)">保存</button>
        <button class="btn" type="button" :disabled="savingMirror || config.mirror === config.defaultMirror" @click="saveMirror(null)">恢复默认</button>
      </div>
      <p class="muted hint">当前生效：<code>{{ config.mirror || '（未使用镜像，直连 huggingface.co）' }}</code></p>
      <div class="row">
        <span class="muted">模型保存位置：</span>
        <span class="mono small" :title="config.modelDir">{{ config.modelDir }}</span>
        <span v-if="config.modelsLocation === 'userdata'" class="badge warn" title="安装目录不可写，已自动改用用户数据目录">已回退到用户目录</span>
        <span v-else class="badge ok">程序安装目录 / models</span>
      </div>
    </div>

    <!-- 1b. GPU 加速（Windows DirectML） -->
    <div v-if="config" class="card">
      <h2>GPU 加速</h2>
      <div class="row">
        <span class="badge" :class="gpuBadgeClass">{{ gpuBadgeText }}</span>
        <label class="gpu-toggle">
          <input type="checkbox" :checked="config.gpuAcceleration" :disabled="savingGpu || !config.gpuSupported" @change="toggleGpu(($event.target as HTMLInputElement).checked)" />
          <span>使用 GPU 推理（Windows DirectML）</span>
        </label>
      </div>
      <p class="muted hint">
        开启后语义嵌入 / 自动标签 / 人脸 / 宠物识别会优先用显卡推理，不支持的算子自动回落到 CPU；没有可用 DX12 显卡或驱动报错时自动退回 CPU。切换后已加载的模型会重新加载（下一次任务生效）。
      </p>
      <p v-if="status?.gpu" class="muted hint">状态：{{ status.gpu.reason }}</p>
    </div>

    <!-- 2. 语义模型 -->
    <div v-if="status" class="card">
      <h2>语义模型（Chinese-CLIP）</h2>
      <div class="row">
        <span class="badge" :class="status.clip.ready ? 'ok' : 'warn'">
          {{ status.clip.ready ? '已就绪' : status.clip.reason || '未下载' }}
        </span>
        <span class="muted">{{ status.clip.name || 'Chinese-CLIP' }} · 维度 {{ status.clip.dim }} · 版本 {{ status.clip.version }}</span>
      </div>
      <div class="row progress-row">
        <span class="muted">图像嵌入：{{ status.embeddedCount }} / {{ status.totalPhotos }}</span>
        <div class="bar"><span class="bar-fill" :style="{ width: (status.totalPhotos ? Math.round((status.embeddedCount / status.totalPhotos) * 100) : 0) + '%' }"></span></div>
        <span v-if="status.running" class="muted small">生成中…</span>
      </div>
      <div v-if="progresses.semantic" class="row progress-row">
        <span class="muted small">{{ progressText('semantic') }}</span>
        <div class="bar"><span class="bar-fill" :style="{ width: progressPct('semantic') + '%' }"></span></div>
      </div>
      <div class="row actions">
        <button v-if="!status.clip.ready" class="btn primary" :disabled="downloading.semantic" @click="download('semantic')">
          {{ downloading.semantic ? '下载中…' : '下载语义模型（约 182 MB）' }}
        </button>
        <button v-if="status.clip.ready" class="btn" :disabled="embedding" @click="startEmbed">{{ embedding ? '启动中…' : '生成图像嵌入' }}</button>
        <button v-if="status.clip.ready" class="btn" :disabled="!!status.running" @click="regenerateTags">重新生成 AI 标签</button>
        <span v-if="status.running" class="muted">后台任务进行中，可在底部任务栏查看进度</span>
      </div>
    </div>

    <!-- 3. 人脸模型 -->
    <div v-if="status" class="card">
      <h2>人脸模型（SCRFD + ArcFace）</h2>
      <div class="row">
        <span class="badge" :class="status.face?.ready ? 'ok' : 'warn'">{{ status.face?.ready ? '人脸模型已就绪' : status.face?.reason || '人脸模型未下载' }}</span>
        <span class="muted small">SCRFD 10G 检测 + ArcFace R50 512 维人脸特征（约 191 MB）</span>
        <span class="spacer"></span>
        <button v-if="!status.face?.ready" class="btn primary" :disabled="downloading.face" @click="download('face')">
          {{ downloading.face ? '下载中…' : '下载人脸模型（约 191 MB）' }}
        </button>
        <span v-else class="muted small">已检测 {{ status.face.totalFaces }} 张人脸 · {{ status.face.peopleCount }} 个人物</span>
      </div>
      <div v-if="progresses.face" class="row progress-row">
        <span class="muted small">{{ progressText('face') }}</span>
        <div class="bar"><span class="bar-fill" :style="{ width: progressPct('face') + '%' }"></span></div>
      </div>
    </div>

    <!-- 4. 宠物模型 -->
    <div v-if="status" class="card">
      <h2>宠物模型（RF-DETR Nano + DINOv2）</h2>
      <div class="row">
        <span class="badge" :class="status.pet?.ready ? 'ok' : 'warn'">{{ status.pet?.ready ? '宠物模型已就绪' : status.pet?.reason || '宠物模型未下载' }}</span>
        <span class="muted small">RF-DETR Nano 动物检测 + DINOv2 宠物个体特征（约 98 MB）</span>
        <span class="spacer"></span>
        <button v-if="!status.pet?.ready" class="btn primary" :disabled="downloading.pet" @click="download('pet')">
          {{ downloading.pet ? '下载中…' : '下载宠物模型（约 98 MB）' }}
        </button>
        <span v-else class="muted small">已检测 {{ status.pet.totalPets }} 个宠物 · {{ status.pet.groupCount }} 个分组</span>
      </div>
      <div v-if="progresses.pet" class="row progress-row">
        <span class="muted small">{{ progressText('pet') }}</span>
        <div class="bar"><span class="bar-fill" :style="{ width: progressPct('pet') + '%' }"></span></div>
      </div>
    </div>

    <!-- 4b. 语义搜索与自动标签参数 -->
    <div class="card">
      <h2>语义搜索与自动标签参数</h2>
      <SemanticSettingsForm />
    </div>

    <!-- 5. 语义搜索 -->
    <div class="card">
      <h2>语义搜索</h2>
      <form class="search-row" @submit.prevent="search">
        <input v-model="query" type="text" placeholder="用自然语言描述，例如：海边的日落、人像、一只猫…" aria-label="语义搜索关键词" />
        <button class="btn primary" :disabled="searching || !query.trim()" type="submit">{{ searching ? '搜索中…' : '搜索' }}</button>
      </form>
      <div v-if="hasSearched && !searching && results.length === 0" class="empty muted">没有找到相关照片，换个说法试试。</div>
      <template v-if="results.length">
        <div class="row result-actions">
          <span class="muted small">找到 {{ results.length }} 张；可在这些结果上直接识别：</span>
          <button class="btn small" :disabled="!status?.face?.ready" @click="recognizeResults('face')">仅识别人脸 → 人物</button>
          <button class="btn small" :disabled="!status?.pet?.ready" @click="recognizeResults('pet')">仅识别宠物 → 宠物</button>
          <button class="btn small" @click="router.push({ path: '/people', query: { kind: 'person' } })">去「人物」查看</button>
          <button class="btn small" @click="router.push({ path: '/people', query: { kind: 'pet' } })">去「宠物」查看</button>
          <span v-if="!status?.face?.ready || !status?.pet?.ready" class="muted small">（对应模型需先在此页下载）</span>
        </div>
        <div class="results">
          <div v-for="r in results" :key="r.photo.id" class="result-item">
            <PhotoTile :photo="r.photo" :size="140" :selected="viewerOpen && photoStore.selectedId === r.photo.id" @select="openResult(r)" @open="openResult(r)" />
            <span class="score">相似度 {{ (r.score * 100).toFixed(0) }}%</span>
          </div>
        </div>
      </template>
    </div>

    <PhotoViewer v-if="viewerOpen" @close="closeViewer" />
  </section>
</template>

<style scoped>
.page {
  height: 100%;
  padding: 28px 32px 48px;
  max-width: 1200px;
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
.actions {
  margin-top: 12px;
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
.progress-row {
  gap: 12px;
}
.bar {
  flex: 1;
  min-width: 160px;
  height: 6px;
  background: #e7e7e2;
  border-radius: 3px;
  overflow: hidden;
}
.bar-fill {
  display: block;
  height: 100%;
  background: var(--accent);
  border-radius: 3px;
  transition: width 0.3s;
}
.search-row {
  display: flex;
  gap: 8px;
}
.search-row input {
  flex: 1;
}
.hint {
  font-size: 12px;
  margin: 6px 0 0;
  line-height: 1.6;
}
.gpu-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  cursor: pointer;
}
.hint code {
  background: #f1f1ef;
  padding: 1px 5px;
  border-radius: 4px;
  font-size: 12px;
}
.mono {
  font-family: Consolas, 'Cascadia Mono', monospace;
  font-size: 12px;
  word-break: break-all;
}
.small {
  font-size: 12px;
}
.spacer {
  flex: 1;
}
.mirror-input {
  flex: 1;
  min-width: 260px;
}
.empty {
  padding: 12px 0 2px;
  font-size: 13px;
}
.result-actions {
  margin-top: 10px;
}
.results {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  margin-top: 10px;
}
.result-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
  align-items: center;
}
.score {
  font-size: 11px;
  color: var(--text-2);
}
</style>
