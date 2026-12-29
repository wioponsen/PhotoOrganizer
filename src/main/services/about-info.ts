import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import type { AboutInfo, AboutLibrary, AboutModel } from '../../shared/types'
import { loadModelManifest } from './model-manager'

interface LibDef {
  pkg: string
  name: string
  version: string
  license: string
  role: string
}

/**
 * 运行时依赖（开发模式下可从 node_modules 的 package.json 读到实时版本；打包后这些库已打进 bundle 或
 * asar，node_modules 里可能没有，故内置换一份兜底版本号，发布新版本时同步更新即可）。
 */
const RUNTIME_LIBS: LibDef[] = [
  { pkg: 'electron', name: 'Electron', version: '45.8.2', license: 'MIT', role: '桌面应用框架（主进程 / 渲染进程 / 自定义协议）' },
  { pkg: 'vue', name: 'Vue', version: '3.5.48', license: 'MIT', role: '界面框架' },
  { pkg: 'vue-router', name: 'Vue Router', version: '5.7.6', license: 'MIT', role: '页面路由' },
  { pkg: 'pinia', name: 'Pinia', version: '4.1.1', license: 'MIT', role: '状态管理' },
  { pkg: '@tanstack/vue-virtual', name: '@tanstack/vue-virtual', version: '3.14.4', license: 'MIT', role: '时间线虚拟滚动' },
  { pkg: 'better-sqlite3', name: 'better-sqlite3（SQLite）', version: '13.2.0', license: 'MIT', role: '本地图库数据库' },
  { pkg: 'sharp', name: 'sharp（libvips）', version: '0.35.6', license: 'Apache-2.0（libvips: LGPL-3.0-or-later）', role: '缩略图 / 预览图生成、图像预处理' },
  { pkg: 'onnxruntime-node', name: 'ONNX Runtime', version: '1.31.1', license: 'MIT', role: '本地 AI 模型推理（CPU）' },
  { pkg: 'exifr', name: 'exifr', version: '7.1.3', license: 'MIT', role: 'EXIF 元数据解析' }
]

/** 开发与构建工具（只读版本号用于致谢，运行时不需要） */
const BUILD_LIBS: LibDef[] = [
  { pkg: 'typescript', name: 'TypeScript', version: '5.9.3', license: 'Apache-2.0', role: '类型检查与构建' },
  { pkg: 'electron-vite', name: 'electron-vite', version: '6.0.0', license: 'MIT', role: '构建与开发服务器' },
  { pkg: 'vite', name: 'Vite', version: '8.4.5', license: 'MIT', role: '前端构建工具' },
  { pkg: 'electron-builder', name: 'electron-builder', version: '26.18.0', license: 'MIT', role: 'Windows 安装包打包' },
  { pkg: 'vitest', name: 'Vitest', version: '5.1.2', license: 'MIT', role: '单元测试' }
]

/** 当前实际使用中的模型（旧版保留兼容的模型在「关于」里标注） */
const ACTIVE_MODELS = new Set([
  'chinese-clip-vit-b16',
  'face-scrfd',
  'face-arcface-r50',
  'pet-detect-rfdetr-nano',
  'pet-reid-dinov2'
])

/** 从 node_modules/<pkg>/package.json 读取实际安装的版本与 license，读不到时用兜底值 */
export function readPkgMeta(pkg: string): { version: string; license: string } | null {
  const candidates = [
    path.join(__dirname, '../../node_modules', pkg, 'package.json'),
    path.join(process.resourcesPath ?? '', 'app.asar.unpacked/node_modules', pkg, 'package.json')
  ]
  for (const c of candidates) {
    try {
      if (!fs.existsSync(c)) continue
      const j = JSON.parse(fs.readFileSync(c, 'utf8')) as { version?: string; license?: string | { type?: string } }
      const lic = typeof j.license === 'string' ? j.license : j.license?.type ?? ''
      return { version: j.version ?? '', license: lic }
    } catch {
      /* try next */
    }
  }
  return null
}

export function aboutLibraryList(defs: LibDef[], readMeta: (pkg: string) => { version: string; license: string } | null = readPkgMeta): AboutLibrary[] {
  return defs.map((d) => {
    const meta = readMeta(d.pkg)
    return {
      name: d.name,
      version: meta?.version || d.version,
      license: meta?.license || d.license,
      role: d.role
    }
  })
}

/** 构建「关于」信息（纯数据部分，不依赖 electron 运行时版本；便于单元测试） */
export function buildAboutData(modelsDir: string, readMeta: (pkg: string) => { version: string; license: string } | null = readPkgMeta): Omit<AboutInfo, 'name' | 'version' | 'electron' | 'chrome' | 'node'> {
  // 「关于」页只列当前实际使用的模型（清单里为旧版保留兼容的条目不再展示）
  const models: AboutModel[] = loadModelManifest()
    .filter((m) => ACTIVE_MODELS.has(m.id))
    .map((m) => ({
      id: m.id,
      name: m.name,
      version: m.version,
      license: m.license ?? '',
      role: m.note ?? '',
      active: true
    }))
  const libraries = [...aboutLibraryList(RUNTIME_LIBS, readMeta), ...aboutLibraryList(BUILD_LIBS, readMeta)]
  return { libraries, models, modelsDir }
}

/**
 * 「关于」信息：软件版本、运行时版本、依赖库与 AI 模型的协议致谢。
 * 依赖版本在运行时从 node_modules 下的 package.json 读取；模型信息来自随包分发的 resources/model-manifest.json。
 */
export function buildAboutInfo(modelsDir: string): AboutInfo {
  const data = buildAboutData(modelsDir)
  return {
    name: app.getName(),
    version: app.getVersion(),
    electron: process.versions.electron ?? '',
    chrome: process.versions.chrome ?? '',
    node: process.versions.node ?? '',
    ...data
  }
}
