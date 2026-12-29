<script setup lang="ts">
import { onMounted, ref } from 'vue'
import type { AboutInfo } from '@shared/types'
import { errMessage, useAppStore } from '../stores/app'
import type { Api } from '../api'

const api = (window as unknown as { api: Api }).api
const app = useAppStore()
const about = ref<AboutInfo | null>(null)
const loading = ref(true)

onMounted(async () => {
  try {
    about.value = await api.app.about()
  } catch (err) {
    app.toast('读取关于信息失败：' + errMessage(err), 'error')
  } finally {
    loading.value = false
  }
})

/** 依赖库列表：运行时依赖（role 不以「构建」开头）在前，构建工具在后 */
const buildNames = new Set(['TypeScript', 'electron-vite', 'Vite', 'electron-builder', 'Vitest'])
const runtimeLibs = () => (about.value ? about.value.libraries.filter((l) => !buildNames.has(l.name)) : [])
const buildLibs = () => (about.value ? about.value.libraries.filter((l) => buildNames.has(l.name)) : [])
const models = () => (about.value ? about.value.models : [])

const licenseNotes: { name: string; license: string; note: string }[] = [
  {
    name: 'RF-DETR Nano（宠物检测）',
    license: 'Apache-2.0（Roboflow）',
    note: '检测代码与 Nano / Small / Medium / Large 权重均为 Apache-2.0，可商用、可闭源自托管；仅 Atto / Femto / Pico / XLarge / 2XL 为 Roboflow 平台协议（PML-1.0）。'
  },
  {
    name: 'ArcFace R50 / SCRFD（人脸）',
    license: 'InsightFace，WebFace600K 预训练',
    note: 'InsightFace 发布的 buffalo_l 权重标注为「仅供非商业研究用途」；商业用途前请自行确认授权。'
  },
  {
    name: 'Chinese-CLIP（语义）',
    license: 'Apache-2.0（OFA-Sys / Chinese-CLIP）',
    note: '模型权重由 Xenova 转换并量化后发布在 Hugging Face。'
  },
  {
    name: 'DINOv2-small（宠物个体特征）',
    license: 'Apache-2.0（Meta AI）',
    note: 'DINOv2 图像特征模型，微调权重来自 CatScan。'
  }
]

function fmtDate(): string {
  return new Date().getFullYear().toString()
}
</script>

<template>
  <section class="page scroll-y">
    <header class="page-head">
      <h1>关于</h1>
      <p class="muted">本地相册 · 纯本地运行的照片整理软件</p>
    </header>

    <div v-if="loading" class="empty muted">正在读取版本信息…</div>

    <template v-else-if="about">
      <div class="card hero-card">
        <div class="hero-mark" aria-hidden="true"></div>
        <div class="hero-text">
          <div class="app-name">{{ about.name || '本地相册' }}</div>
          <div class="app-version">
            <span class="badge ok">版本 {{ about.version }}</span>
            <span class="muted small">纯本地 · 不上传任何照片</span>
          </div>
        </div>
      </div>

      <div class="card">
        <h2>运行环境</h2>
        <dl>
          <dt>软件版本</dt>
          <dd><strong>{{ about.version }}</strong></dd>
          <dt>Electron</dt>
          <dd>{{ about.electron || '—' }}</dd>
          <dt>Chromium</dt>
          <dd>{{ about.chrome || '—' }}</dd>
          <dt>Node.js</dt>
          <dd>{{ about.node || '—' }}</dd>
          <dt>项目协议</dt>
          <dd>MIT（本软件自身代码）</dd>
        </dl>
      </div>

      <div class="card">
        <h2>致谢 · 开源软件</h2>
        <p class="muted small">本软件使用了以下开源库，感谢作者与社区的无私分享。协议以各库的 LICENSE 文件为准。</p>
        <table class="about-table">
          <thead>
            <tr>
              <th>库</th>
              <th>版本</th>
              <th>协议</th>
              <th>用途</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="l in runtimeLibs()" :key="'rt-' + l.name">
              <td class="name">{{ l.name }}</td>
              <td class="mono">{{ l.version || '—' }}</td>
              <td><span class="license">{{ l.license || '—' }}</span></td>
              <td class="role">{{ l.role }}</td>
            </tr>
          </tbody>
        </table>
        <details class="build-libs">
          <summary>构建与测试工具（{{ buildLibs().length }}）</summary>
          <table class="about-table">
            <tbody>
              <tr v-for="l in buildLibs()" :key="'bd-' + l.name">
                <td class="name">{{ l.name }}</td>
                <td class="mono">{{ l.version || '—' }}</td>
                <td><span class="license">{{ l.license || '—' }}</span></td>
                <td class="role">{{ l.role }}</td>
              </tr>
            </tbody>
          </table>
        </details>
      </div>

      <div class="card">
        <h2>致谢 · AI 模型</h2>
        <p class="muted small">
          模型不随安装包分发，首次使用时按需下载到本机（{{ about.modelsDir }}），全部推理都在本机完成（默认 CPU，Windows 上可开启 GPU 加速）。
        </p>
        <table class="about-table">
          <thead>
            <tr>
              <th>模型</th>
              <th>协议</th>
              <th>用途</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="m in models()" :key="'m-' + m.id">
              <td class="name">
                {{ m.name }}
                <div class="mono muted tiny">{{ m.id }} · {{ m.version }}</div>
              </td>
              <td><span class="license">{{ m.license || '—' }}</span></td>
              <td class="role">{{ m.role }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div class="card">
        <h2>协议说明</h2>
        <ul class="license-notes">
          <li v-for="n in licenseNotes" :key="n.name">
            <strong>{{ n.name }}</strong>：<span class="license">{{ n.license }}</span>
            <div class="muted small">{{ n.note }}</div>
          </li>
        </ul>
        <p class="muted small">
          第三方库与模型的版权归各自作者所有；本软件的源代码以 MIT 协议发布。AI 生成的人物/宠物分组与语义搜索结果仅供整理参考。
        </p>
      </div>

      <div class="foot muted small">© {{ fmtDate() }} 本地相册 · 感谢所有开源作者</div>
    </template>

    <div v-else class="empty muted">未能读取版本信息</div>
  </section>
</template>

<style scoped>
.page {
  height: 100%;
  padding: 28px 32px 48px;
  max-width: 1100px;
  width: 100%;
  margin: 0 auto;
}
.page-head h1 {
  font-size: 22px;
  font-weight: 600;
  margin: 0 0 6px;
}
.page-head p {
  margin: 0 0 16px;
  font-size: 13px;
  line-height: 1.6;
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
.hero-card {
  display: flex;
  align-items: center;
  gap: 16px;
}
.hero-mark {
  width: 56px;
  height: 56px;
  border-radius: 14px;
  flex: 0 0 56px;
  background:
    radial-gradient(circle at 68% 34%, #ffd88a 0 12%, transparent 13%),
    linear-gradient(160deg, #6f66d6 0%, #4b44a8 100%);
  position: relative;
  overflow: hidden;
}
.hero-mark::after {
  content: '';
  position: absolute;
  left: 10%;
  right: 10%;
  bottom: 14%;
  height: 42%;
  background: #ffffff;
  clip-path: polygon(0 100%, 30% 34%, 48% 66%, 68% 18%, 100% 100%);
  opacity: 0.92;
}
.app-name {
  font-size: 20px;
  font-weight: 600;
  line-height: 1.3;
}
.app-version {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 4px;
}
.badge {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 8px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 500;
}
.badge.ok {
  background: #e3f4ec;
  color: var(--ok);
}
dl {
  display: grid;
  grid-template-columns: 110px 1fr;
  row-gap: 8px;
  column-gap: 12px;
  margin: 0;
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
  margin: 0 0 12px;
}
.tiny {
  font-size: 11px;
  line-height: 1.5;
  margin-top: 2px;
}
.about-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
  margin-bottom: 6px;
}
.about-table th {
  text-align: left;
  font-weight: 500;
  color: var(--text-2);
  padding: 6px 8px;
  border-bottom: 1px solid var(--border);
  white-space: nowrap;
}
.about-table td {
  padding: 8px;
  border-bottom: 1px solid #eee;
  vertical-align: top;
}
.about-table tr:last-child td {
  border-bottom: none;
}
.name {
  font-weight: 500;
  min-width: 160px;
}
.role {
  color: var(--text-2);
  font-size: 12px;
  line-height: 1.5;
}
.license {
  display: inline-block;
  font-size: 12px;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--accent-soft);
  color: #2d2778;
  white-space: nowrap;
}
.build-libs {
  margin-top: 8px;
}
.build-libs summary {
  cursor: pointer;
  font-size: 12px;
  color: var(--text-2);
  padding: 4px 0 8px;
  user-select: none;
}
.license-notes {
  margin: 0 0 12px;
  padding-left: 18px;
  font-size: 13px;
  line-height: 1.7;
}
.license-notes li {
  margin-bottom: 10px;
}
.license-notes .small {
  margin: 2px 0 0;
}
.foot {
  text-align: center;
  padding: 4px 0 8px;
}
</style>
