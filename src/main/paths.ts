import fs from 'node:fs'
import path from 'node:path'
import { app } from 'electron'

export interface AppPaths {
  userData: string
  dbPath: string
  cacheDir: string
  thumbsDir: string
  previewsDir: string
  backupDir: string
  logsDir: string
  modelsRoot: string
}

/**
 * 程序安装目录下的 models 文件夹（用户要求模型下载在安装路径）。
 * - 安装版（NSIS）：exe 位于 <安装目录>，process.resourcesPath 为 <安装目录>/resources → 取 <安装目录>/models
 * - 便携版 / 免安装：exe 同目录
 * - 开发模式（electron 直接运行 .）：resourcesPath 指向 node_modules/electron/dist → 用项目根目录的 models
 * - 若该目录不可写（例如安装到 Program Files 且无写权限）则回退到 userData/models
 */
export function installModelsDir(): string {
  if (process.env.PHOTO_MODELS_DIR) return path.resolve(process.env.PHOTO_MODELS_DIR)
  const resources = process.resourcesPath || ''
  if (app.isPackaged) {
    // 便携版（electron-builder portable）运行时会解包到临时目录，用 PORTABLE_EXECUTABLE_DIR 指回便携 exe 所在目录
    const portableDir = process.env.PORTABLE_EXECUTABLE_DIR
    const appDir = portableDir ? path.resolve(portableDir) : resources ? path.resolve(resources, '..') : path.dirname(app.getPath('exe'))
    return path.join(appDir, 'models')
  }
  // 开发模式：__dirname 为 out/main → 项目根目录
  const devRoot = path.resolve(__dirname, '..', '..')
  const devModels = path.join(devRoot, 'models')
  // 开发模式若项目根不可写，退回 userData/models
  return writable(devModels) ? devModels : path.join(app.getPath('userData'), 'models')
}

function writable(dir: string): boolean {
  try {
    fs.mkdirSync(dir, { recursive: true })
    const probe = path.join(dir, `.write-test-${process.pid}`)
    fs.writeFileSync(probe, '')
    fs.unlinkSync(probe)
    return true
  } catch {
    return false
  }
}

export function getAppPaths(): AppPaths {
  const userData = app.getPath('userData')
  const cacheDir = path.join(userData, 'cache')
  const installModels = installModelsDir()
  const modelsRoot = writable(installModels) ? installModels : path.join(userData, 'models')
  return {
    userData,
    dbPath: path.join(userData, 'library.db'),
    cacheDir,
    thumbsDir: path.join(cacheDir, 'thumbs'),
    previewsDir: path.join(cacheDir, 'previews'),
    backupDir: path.join(userData, 'backup'),
    logsDir: path.join(userData, 'logs'),
    modelsRoot
  }
}

export function ensureDirs(p: AppPaths): void {
  for (const d of [p.userData, p.cacheDir, p.thumbsDir, p.previewsDir, p.backupDir, p.logsDir, p.modelsRoot]) {
    try {
      fs.mkdirSync(d, { recursive: true })
    } catch (e) {
      console.warn('[paths] cannot create dir:', d, e instanceof Error ? e.message : e)
    }
  }
}

/** 缩略图文件名：<id % 1024>/<id>_<size>.webp（与 thumb.worker 保持一致，勿改为导入 worker 模块） */
export function thumbFile(dir: string, id: number, size: number): string {
  return path.join(dir, String(id % 1024).padStart(4, '0'), `${id}_${size}.webp`)
}
