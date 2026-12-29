<script setup lang="ts">
/**
 * 语义搜索 / 自动标签参数设置（共用组件）：
 * - 「AI 模型与设置」页的「语义搜索与自动标签参数」卡片
 * - 「人物与宠物」页的「语义搜索标签设置」弹窗
 * 数值参数持久化在 settings 表（主进程 AiService.getSemanticConfig/setSemanticConfig），
 * 保存后对语义搜索（时间线 / 模型页 / 人物页）与自动标签任务立即生效；修改词表或阈值后可点「保存并重新生成 AI 标签」。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import type { SemanticConfig } from '@shared/ai'
import { DEFAULT_PERSON_SEARCH_LABELS, DEFAULT_PET_SEARCH_LABELS } from '@shared/ai'
import { errMessage, useAppStore } from '../stores/app'
import type { Api } from '../api'

const props = defineProps<{ initialKind?: 'person' | 'pet' }>()
const emit = defineEmits<{ (e: 'saved', cfg: SemanticConfig): void }>()

const api = (window as unknown as { api: Api }).api
const app = useAppStore()

const cfg = ref<SemanticConfig | null>(null)
const saving = ref(false)
const labelTab = ref<'person' | 'pet'>(props.initialKind === 'pet' ? 'pet' : 'person')
const newSearchLabel = ref('')
const newVocabName = ref('')
const newVocabPrompt = ref('')

function cloneCfg(c: SemanticConfig): SemanticConfig {
  return {
    ...c,
    personSearchLabels: [...c.personSearchLabels],
    petSearchLabels: [...c.petSearchLabels],
    labels: c.labels.map((l) => ({ ...l }))
  }
}

const currentSearchLabels = computed<string[]>(() => {
  const c = cfg.value
  if (!c) return []
  return labelTab.value === 'person' ? c.personSearchLabels : c.petSearchLabels
})

function setCurrentSearchLabels(list: string[]): void {
  if (!cfg.value) return
  if (labelTab.value === 'person') cfg.value.personSearchLabels = list
  else cfg.value.petSearchLabels = list
}

function addSearchLabel(): void {
  if (!cfg.value) return
  const name = newSearchLabel.value.replace(/[\s,，、;；]+/g, ' ').trim().slice(0, 40)
  if (!name) return
  const list = currentSearchLabels.value
  if (list.some((x) => x.toLowerCase() === name.toLowerCase())) {
    newSearchLabel.value = ''
    return
  }
  setCurrentSearchLabels([...list, name])
  newSearchLabel.value = ''
}

function removeSearchLabel(name: string): void {
  setCurrentSearchLabels(currentSearchLabels.value.filter((x) => x !== name))
}

function resetSearchLabels(): void {
  if (!cfg.value) return
  setCurrentSearchLabels([...(labelTab.value === 'person' ? DEFAULT_PERSON_SEARCH_LABELS : DEFAULT_PET_SEARCH_LABELS)])
}

function addVocabLabel(): void {
  if (!cfg.value) return
  const name = newVocabName.value.trim().slice(0, 40)
  if (!name) return
  if (cfg.value.labels.some((l) => l.name.toLowerCase() === name.toLowerCase())) {
    newVocabName.value = ''
    return
  }
  const prompt = newVocabPrompt.value.trim().slice(0, 80) || name
  cfg.value.labels = [...cfg.value.labels, { name, prompt }]
  cfg.value.customLabels = true
  newVocabName.value = ''
  newVocabPrompt.value = ''
}

function removeVocabLabel(name: string): void {
  if (!cfg.value) return
  cfg.value.labels = cfg.value.labels.filter((l) => l.name !== name)
  cfg.value.customLabels = true
}

/** 恢复内置词表（由主进程回填内置 LABEL_PROMPTS） */
function restoreBuiltinVocab(): void {
  if (!cfg.value) return
  // 连同当前表单里的数值一起保存，避免恢复词表时丢掉尚未保存的参数修改
  void api.ai
    .setSemanticConfig({ ...cloneCfg(cfg.value), customLabels: false })
    .then((c) => {
      cfg.value = cloneCfg(c)
      app.toast('已恢复内置自动标签词表')
      emit('saved', c)
    })
    .catch((err) => app.toast(errMessage(err), 'error'))
}

async function load(): Promise<void> {
  try {
    cfg.value = cloneCfg(await api.ai.semanticConfig())
  } catch (err) {
    app.toast(errMessage(err), 'error')
  }
}

async function save(): Promise<void> {
  if (!cfg.value || saving.value) return
  saving.value = true
  try {
    const c = Number(cfg.value.labelThreshold)
    if (!Number.isFinite(c)) throw new Error('自动标签阈值必须是数字')
    const saved = await api.ai.setSemanticConfig(cloneCfg(cfg.value))
    cfg.value = cloneCfg(saved)
    app.toast('已保存语义搜索与自动标签参数')
    emit('saved', saved)
  } catch (err) {
    app.toast(errMessage(err), 'error')
  } finally {
    saving.value = false
  }
}

async function saveAndRetag(): Promise<void> {
  if (!cfg.value || saving.value) return
  saving.value = true
  try {
    const saved = await api.ai.setSemanticConfig(cloneCfg(cfg.value))
    cfg.value = cloneCfg(saved)
    await api.ai.retagAll()
    app.toast('已保存参数并开始重新生成 AI 标签')
    emit('saved', saved)
  } catch (err) {
    app.toast(errMessage(err), 'error')
  } finally {
    saving.value = false
  }
}

/** 恢复默认参数（不改变搜索标签与词表——用单独按钮恢复） */
async function resetDefaults(): Promise<void> {
  if (saving.value) return
  saving.value = true
  try {
    const saved = await api.ai.setSemanticConfig({
      labelThreshold: 0.4,
      maxLabelsPerPhoto: 6,
      searchLimit: 120,
      minScore: 0.4,
      topMargin: 0.045,
      fallbackTopN: 3,
      fallbackMinScore: 0.36,
      petSemanticLimit: 200
    })
    cfg.value = cloneCfg(saved)
    app.toast('已恢复默认数值参数')
    emit('saved', saved)
  } catch (err) {
    app.toast(errMessage(err), 'error')
  } finally {
    saving.value = false
  }
}

/** 当前生效的简单摘要（展示在参数区下方） */
const summary = computed(() => {
  const c = cfg.value
  if (!c) return ''
  return `标签阈值 ${c.labelThreshold} · 每张最多 ${c.maxLabelsPerPhoto} 个标签 · 搜索上限 ${c.searchLimit} 张`
})

let offLib: (() => void) | null = null
onMounted(async () => {
  await load()
  offLib = api.events.onLibraryChanged((p) => {
    if (p.reason === 'aiConfig') void load()
  })
})
onBeforeUnmount(() => offLib?.())

// 暴露给父组件（弹窗保存后可刷新外部配置）
defineExpose({ reload: load })
</script>

<template>
  <div v-if="cfg" class="semantic-settings">
    <p class="muted small">
      以下参数会立即影响语义搜索、自动标签（智能分类）与人物/宠物语义筛选；默认值来自 Chinese-CLIP 的实测阈值。
    </p>

    <!-- 数值参数 -->
    <div class="param-grid">
      <label class="param">
        <span class="param-name">自动标签阈值 <code>LABEL_THRESHOLD</code></span>
        <input v-model.number="cfg.labelThreshold" type="number" min="0.05" max="0.95" step="0.01" aria-label="自动标签阈值" />
        <span class="param-hint">相似度 ≥ 此值才打标签（默认 0.40；调低标签更多，调高更严格）</span>
      </label>
      <label class="param">
        <span class="param-name">每张最多 AI 标签数 <code>MAX_LABELS_PER_PHOTO</code></span>
        <input v-model.number="cfg.maxLabelsPerPhoto" type="number" min="1" max="30" step="1" aria-label="每张最多 AI 标签数" />
        <span class="param-hint">单张照片最多保留的自动标签数（默认 6）</span>
      </label>
      <label class="param">
        <span class="param-name">语义搜索返回上限 <code>SEMANTIC_SEARCH_LIMIT</code></span>
        <input v-model.number="cfg.searchLimit" type="number" min="10" max="1000" step="10" aria-label="语义搜索返回上限" />
        <span class="param-hint">时间线 / 模型页 / 人物页语义搜索最多返回的结果数（默认 120）</span>
      </label>
      <label class="param">
        <span class="param-name">语义搜索绝对下限 <code>SEMANTIC_MIN_SCORE</code></span>
        <input v-model.number="cfg.minScore" type="number" min="0" max="1" step="0.01" aria-label="语义搜索绝对下限" />
        <span class="param-hint">cutoff 不低于此分数（默认 0.40；无关照片约 0.36）</span>
      </label>
      <label class="param">
        <span class="param-name">相对 top1 容差 <code>SEMANTIC_TOP_MARGIN</code></span>
        <input v-model.number="cfg.topMargin" type="number" min="0" max="0.5" step="0.005" aria-label="相对 top1 容差" />
        <span class="param-hint">cutoff = max(绝对下限, top1 − 容差)（默认 0.045）</span>
      </label>
      <label class="param">
        <span class="param-name">保底相近张数 <code>SEMANTIC_FALLBACK_TOP_N</code></span>
        <input v-model.number="cfg.fallbackTopN" type="number" min="0" max="20" step="1" aria-label="保底相近张数" />
        <span class="param-hint">始终保留最相近的前 N 张（默认 3）</span>
      </label>
      <label class="param">
        <span class="param-name">保底分数下限 <code>SEMANTIC_FALLBACK_MIN_SCORE</code></span>
        <input v-model.number="cfg.fallbackMinScore" type="number" min="0" max="1" step="0.01" aria-label="保底分数下限" />
        <span class="param-hint">保底 N 张的最低分数（默认 0.36）</span>
      </label>
      <label class="param">
        <span class="param-name">宠物语义每类候选上限 <code>PET_SEMANTIC_LIMIT</code></span>
        <input v-model.number="cfg.petSemanticLimit" type="number" min="10" max="1000" step="10" aria-label="宠物语义每类候选上限" />
        <span class="param-hint">每个动物类别语义搜索最多取多少张候选（默认 200）</span>
      </label>
    </div>

    <!-- 默认语义搜索标签 -->
    <section class="block">
      <h3>默认语义搜索标签 <span class="muted small">（「仅语义搜索结果」与宠物语义筛选使用）</span></h3>
      <div class="seg" role="tablist" aria-label="标签类别">
        <button type="button" class="seg-btn" :class="{ active: labelTab === 'person' }" role="tab" :aria-selected="labelTab === 'person'" @click="labelTab = 'person'">
          人物默认标签（{{ cfg.personSearchLabels.length }}）
        </button>
        <button type="button" class="seg-btn" :class="{ active: labelTab === 'pet' }" role="tab" :aria-selected="labelTab === 'pet'" @click="labelTab = 'pet'">
          宠物默认标签（{{ cfg.petSearchLabels.length }}）
        </button>
      </div>
      <div class="chip-list" aria-label="默认语义搜索标签">
        <span v-for="name in currentSearchLabels" :key="name" class="chip">
          {{ name }}
          <button type="button" class="chip-x" :title="`移除标签「${name}」`" :aria-label="`移除 ${name}`" @click="removeSearchLabel(name)">×</button>
        </span>
        <span v-if="currentSearchLabels.length === 0" class="muted small">暂无默认标签</span>
      </div>
      <div class="add-row">
        <input v-model="newSearchLabel" type="text" :placeholder="labelTab === 'person' ? '添加人物搜索词，例如：宠物合影…' : '添加宠物搜索词，例如：仓鼠…'" aria-label="添加默认语义搜索标签" @keydown.enter.prevent="addSearchLabel" />
        <button type="button" class="btn small" :disabled="!newSearchLabel.trim()" @click="addSearchLabel">添加</button>
        <button type="button" class="btn small" @click="resetSearchLabels">恢复默认标签</button>
      </div>
    </section>

    <!-- 自动标签词表 -->
    <section class="block">
      <h3>自动标签词表 <span class="muted small">（智能分类的零样本标签；当前 {{ cfg.labels.length }} 个，{{ cfg.customLabels ? '自定义' : '内置' }}）</span></h3>
      <div class="chip-list vocab-list" aria-label="自动标签词表">
        <span v-for="l in cfg.labels" :key="l.name" class="chip vocab-chip" :title="l.prompt !== l.name ? `提示词：${l.prompt}` : l.name">
          {{ l.name }}
          <button type="button" class="chip-x" :title="`移除标签「${l.name}」`" :aria-label="`移除 ${l.name}`" @click="removeVocabLabel(l.name)">×</button>
        </span>
      </div>
      <div class="add-row">
        <input v-model="newVocabName" type="text" placeholder="标签名，例如：日出" aria-label="新自动标签名" @keydown.enter.prevent="addVocabLabel" />
        <input v-model="newVocabPrompt" type="text" placeholder="提示词（可选，默认同标签名）" aria-label="新自动标签提示词" @keydown.enter.prevent="addVocabLabel" />
        <button type="button" class="btn small" :disabled="!newVocabName.trim()" @click="addVocabLabel">添加标签</button>
        <button type="button" class="btn small" @click="restoreBuiltinVocab">恢复内置词表</button>
      </div>
      <p class="muted small hint-inline">提示：词表或阈值修改后，需点下方「保存并重新生成 AI 标签」才会按新词表重算已有照片的 AI 标签。</p>
    </section>

    <div class="actions-row">
      <button type="button" class="btn primary" :disabled="saving" @click="save">{{ saving ? '保存中…' : '保存参数' }}</button>
      <button type="button" class="btn" :disabled="saving" @click="saveAndRetag">保存并重新生成 AI 标签</button>
      <button type="button" class="btn" :disabled="saving" @click="resetDefaults">恢复默认数值</button>
      <span class="muted small summary">{{ summary }}</span>
    </div>
  </div>
  <div v-else class="muted small">正在加载语义参数…</div>
</template>

<style scoped>
.semantic-settings {
  font-size: 13px;
}
.param-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: 10px 16px;
  margin: 10px 0 14px;
}
.param {
  display: grid;
  grid-template-columns: 1fr 110px;
  gap: 2px 8px;
  align-items: center;
}
.param-name {
  font-size: 12.5px;
  grid-column: 1 / 2;
}
.param-name code {
  background: #f1f1ef;
  padding: 0 4px;
  border-radius: 4px;
  font-size: 11px;
  color: var(--text-2);
}
.param input {
  height: 28px;
  width: 100%;
  grid-column: 2 / 3;
  grid-row: 1 / 2;
}
.param-hint {
  grid-column: 1 / -1;
  font-size: 11px;
  color: var(--text-2);
  line-height: 1.5;
}
.block {
  margin-top: 14px;
  padding-top: 12px;
  border-top: 1px solid var(--border);
}
.block h3 {
  font-size: 13px;
  font-weight: 600;
  margin: 0 0 8px;
}
.seg {
  display: inline-flex;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  overflow: hidden;
  margin-bottom: 8px;
}
.seg-btn {
  border: none;
  background: transparent;
  height: 26px;
  padding: 0 10px;
  font-size: 12px;
  color: var(--text-2);
}
.seg-btn.active {
  background: var(--accent-soft);
  color: #2d2778;
  font-weight: 500;
}
.chip-list {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  margin-bottom: 8px;
}
.vocab-list {
  max-height: 160px;
  overflow-y: auto;
  padding: 2px;
}
.chip {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  background: #f1f1ee;
  border-radius: 999px;
  padding: 1px 4px 1px 8px;
  font-size: 12px;
}
.chip-x {
  border: none;
  background: transparent;
  color: #8a8a85;
  font-size: 13px;
  line-height: 1;
  padding: 0 3px;
  border-radius: 50%;
}
.chip-x:hover {
  background: #dcdcd8;
  color: #333;
}
.add-row {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  align-items: center;
}
.add-row input {
  height: 26px;
  font-size: 12px;
  min-width: 160px;
  flex: 1 1 160px;
}
.actions-row {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
  margin-top: 16px;
  padding-top: 12px;
  border-top: 1px solid var(--border);
}
.summary {
  margin-left: auto;
}
.hint-inline {
  margin: 6px 0 0;
}
.small {
  font-size: 12px;
}
</style>
