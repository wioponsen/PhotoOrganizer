import { app, BrowserWindow, shell } from 'electron'
import path from 'node:path'
import fs from 'node:fs'
import { openDatabase, type Db } from './db/database'
import { getAppPaths, ensureDirs, installModelsDir } from './paths'
import { SettingsRepo, backupIfNeeded } from './db/repos/settings'
import { SourcesRepo } from './db/repos/sources'
import { PhotosRepo } from './db/repos/photos'
import { TasksRepo } from './db/repos/tasks'
import { TaskManager } from './services/task-manager'
import { ProtocolService, PHOTO_SCHEME, registerPhotoScheme } from './services/protocol-service'
import { CacheService } from './services/cache-service'
import { registerIpc, registerM2Ipc } from './ipc/handlers'
import { registerM3Ipc } from './ipc/handlers-m3'
import { DuplicatesRepo } from './db/repos/duplicates'
import { HashTaskRunner } from './services/hash-task'
import { AiService } from './services/ai-service'
import { registerM4Ipc } from './ipc/handlers-m4'
import { FaceService } from './services/face-service'
import { PetService } from './services/pet-service'
import { registerM5Ipc } from './ipc/handlers-m5'
import { OrganizerService } from './services/organizer-service'
import { ExportService } from './services/export-service'
import { migrateLegacyModels } from './services/model-manager'
import { TagsRepo } from './db/repos/tags'
import { AlbumsRepo } from './db/repos/albums'
import { EVENTS } from '../shared/ipc'

let mainWindow: BrowserWindow | null = null
let db: Db | null = null
let taskManager: TaskManager | null = null

registerPhotoScheme()

// 主进程兜底：图片/协议流被渲染层取消时偶发的未捕获流错误（ERR_INVALID_STATE / ERR_STREAM_PREMATURE_CLOSE 等）
// 不应弹出 “A JavaScript error occurred in the main process” 阻塞对话框；记录日志后继续运行。
// 其它未捕获异常仍按原样打印（开发时可观察），但不让它杀掉主进程。
process.on('uncaughtException', (err) => {
  const e = err as NodeJS.ErrnoException
  console.error('[main] uncaughtException:', e?.code ?? '', err)
})
process.on('unhandledRejection', (reason) => {
  console.error('[main] unhandledRejection:', reason)
})

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    }
  })
}

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 640,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#18181c',
    title: '本地相册',
    icon: (() => {
      const p = path.join(__dirname, '../../resources/icon.png')
      return fs.existsSync(p) ? p : undefined
    })(),
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true
    }
  })

  win.on('ready-to-show', () => win.show())

  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })

  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('http://localhost') && !url.startsWith('file://')) e.preventDefault()
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    win.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    win.loadFile(path.join(__dirname, '../renderer/index.html'))
  }
  return win
}

async function bootstrap(): Promise<void> {
  const paths = getAppPaths()
  ensureDirs(paths)
  // 旧版本把模型下载到 userData/models；现在默认放在程序安装目录下的 models。启动时把旧模型搬过来（仅复制缺失文件）。
  try {
    const legacy = path.join(paths.userData, 'models')
    if (path.resolve(legacy).toLowerCase() !== path.resolve(paths.modelsRoot).toLowerCase()) {
      const moved = migrateLegacyModels(legacy, paths.modelsRoot)
      if (moved > 0) console.log(`[models] migrated ${moved} legacy model file(s) → ${paths.modelsRoot}`)
    }
  } catch (e) {
    console.warn('[models] migrate legacy models failed:', e)
  }

  db = openDatabase(paths.dbPath)
  const settings = new SettingsRepo(db)
  const sourcesRepo = new SourcesRepo(db)
  const photosRepo = new PhotosRepo(db)
  const tasksRepo = new TasksRepo(db)
  const cache = new CacheService(db, paths)

  const broadcast = (channel: string, payload: unknown): void => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(channel, payload)
    }
  }

  taskManager = new TaskManager(db, paths, tasksRepo, sourcesRepo, (event, payload) => {
    if (event === 'taskUpdate') broadcast(EVENTS.TASK_UPDATE, payload)
    else broadcast(EVENTS.LIBRARY_CHANGED, payload)
  })
  taskManager.recoverOnStartup()

  // 缩略图 Worker 需要知道缓存目录
  taskManager.thumbWorker.ensureStarted()
  taskManager.thumbWorker.send({ type: 'init', dirs: { thumbsDir: paths.thumbsDir, previewsDir: paths.previewsDir } })

  const protocolService = new ProtocolService(db, paths, taskManager.thumbWorker)
  protocolService.register()

  registerIpc({
    db,
    paths,
    settings,
    sourcesRepo,
    photosRepo,
    tasksRepo,
    taskManager,
    cache,
    broadcast
  })
  registerM2Ipc({
    db,
    paths,
    settings,
    sourcesRepo,
    photosRepo,
    tasksRepo,
    taskManager,
    cache,
    broadcast,
    tagsRepo: new TagsRepo(db),
    albumsRepo: new AlbumsRepo(db)
  })
  const duplicatesRepo = new DuplicatesRepo(db)
  // 重复清理已改为数据库屏蔽（excluded_at），不再需要 FileOpService 的移动/待删除逻辑
  const hashRunner = new HashTaskRunner(db, tasksRepo, taskManager, (event, payload) => {
    if (event === 'taskUpdate') broadcast(EVENTS.TASK_UPDATE, payload)
    else broadcast(EVENTS.LIBRARY_CHANGED, payload)
  })
  taskManager.onHashNeeded = () => {
    try {
      const pending = (
        db!.prepare(`SELECT COUNT(*) AS c FROM photos WHERE hash_state = 0 AND missing_at IS NULL AND excluded_at IS NULL AND media_type = 'photo'`).get() as { c: number }
      ).c
      if (pending > 0) hashRunner.startHash()
    } catch (e) {
      console.warn('[hash] auto start failed:', e)
    }
  }
  const modelsLocation: 'install' | 'userdata' =
    path.resolve(paths.modelsRoot).toLowerCase() === path.resolve(installModelsDir()).toLowerCase() ? 'install' : 'userdata'
  const ai = new AiService(db, paths.modelsRoot, tasksRepo, (event, payload) => {
    if (event === 'taskUpdate') broadcast(EVENTS.TASK_UPDATE, payload)
    else if (event === 'modelProgress') broadcast(EVENTS.MODEL_PROGRESS, payload)
    else broadcast(EVENTS.LIBRARY_CHANGED, payload)
  }, settings, modelsLocation)
  try { ai.cleanupRemovedAiTags() } catch { /* ignore */ }
  // 应用已保存的 GPU 加速开关（默认关，纯 CPU）；必须在任何模型会话创建之前调用
  try { ai.applyGpuSetting() } catch (e) { console.warn('[ai] apply gpu setting failed:', e) }
  // 语义模型升级后（旧 CLIP → Chinese-CLIP），清空旧嵌入/标签/分类并按新模型重算
  try {
    if (ai.syncModelVersion()) console.log('[ai] embedding model changed → reset embeddings for recompute')
  } catch (e) {
    console.warn('[ai] sync model version failed:', e)
  }
  registerM5Ipc({
    db,
    paths,
    settings,
    sourcesRepo,
    photosRepo,
    tasksRepo,
    taskManager,
    cache,
    broadcast,
    organizer: new OrganizerService(db, photosRepo),
    exporter: new ExportService(db, photosRepo)
  })
  const face = new FaceService(
    db,
    paths.modelsRoot,
    tasksRepo,
    (event, payload) => {
      if (event === 'taskUpdate') broadcast(EVENTS.TASK_UPDATE, payload)
      else broadcast(EVENTS.LIBRARY_CHANGED, payload)
    },
    settings,
    paths.previewsDir
  )
  try {
    if (face.syncEmbeddingVersion()) console.log('[face] embedding version changed → reset faces for re-extract')
  } catch (e) {
    console.warn('[face] sync embedding version failed:', e)
  }
  // 聚类算法版本变化（加入小脸质量门限 / 簇精修）→ 仅清空人物分组归属，保留人脸与嵌入，稍后自动重新聚类
  try {
    if (face.syncClusterVersion()) console.log('[face] cluster version changed → reset groups for recluster')
  } catch (e) {
    console.warn('[face] sync cluster version failed:', e)
  }
  const pet = new PetService(
    db,
    paths.modelsRoot,
    tasksRepo,
    (event, payload) => {
      if (event === 'taskUpdate') broadcast(EVENTS.TASK_UPDATE, payload)
      else broadcast(EVENTS.LIBRARY_CHANGED, payload)
    },
    settings,
    paths.previewsDir
  )
  try {
    if (pet.syncDetectVersion()) console.log('[pet] detection model changed → reset pets for re-detect')
  } catch (e) {
    console.warn('[pet] sync detect version failed:', e)
  }
  registerM4Ipc({
    db,
    paths,
    settings,
    sourcesRepo,
    photosRepo,
    tasksRepo,
    taskManager,
    cache,
    broadcast,
    ai,
    face,
    pet
  })
  registerM3Ipc({
    db,
    paths,
    settings,
    sourcesRepo,
    photosRepo,
    tasksRepo,
    taskManager,
    cache,
    broadcast,
    duplicatesRepo,
    hashRunner
  })

  // 启动时补聚类：旧版 minPts=2 留下的孤立人脸/宠物（未成组）按新规则各自成组，无需重新识别
  try { face.reclusterIfUnassigned(); pet.reclusterIfUnassigned() } catch (e) { console.warn('[recluster] failed', e) }

  // TaskBar 统一任务控制：pause/resume/cancel 按 taskId 分派到 AI/FACE/PET/HASH 服务
  taskManager.taskControls = [
    {
      pause: (id) => ai.pauseTask(id),
      resume: (id) => ai.resumeTask(id),
      cancel: (id) => ai.cancelTask(id)
    },
    {
      pause: (id) => face.pauseTask(id),
      resume: (id) => face.resumeTask(id),
      cancel: (id) => face.cancelTask(id)
    },
    {
      pause: (id) => pet.pauseTask(id),
      resume: (id) => pet.resumeTask(id),
      cancel: (id) => pet.cancelTask(id)
    },
    {
      pause: (id) => hashRunner.pauseTask(id),
      resume: (id) => hashRunner.resumeTask(id),
      cancel: (id) => hashRunner.cancelTask(id)
    }
  ]

  // 每日备份（不阻塞窗口显示）
  backupIfNeeded(db, paths.backupDir).catch((e) => console.warn('[backup] failed:', e))

  mainWindow = createWindow()

  // 若数据库里已有待处理的缩略图，启动后自动续跑
  mainWindow.webContents.once('did-finish-load', () => {
    setTimeout(() => {
      try {
        taskManager?.startThumbs()
        taskManager?.onHashNeeded?.()
        // 若 AI 模型已就绪且存在待嵌入照片，启动后自动续跑
        const st = ai.status()
        if (st.clip.ready && st.embeddedCount < st.totalPhotos && !st.running) {
          setTimeout(() => {
            try { ai.startEmbed() } catch (e) { console.warn('[ai] auto start failed:', e) }
          }, 4000)
        }
        // 若人脸模型已就绪且人脸嵌入版本升级后有待重新识别的照片，启动后自动续跑（重新检测 + 聚类）
        const fst = face.status()
        if (fst.ready && fst.pendingPhotos > 0 && !fst.running) {
          setTimeout(() => {
            try { face.start() } catch (e) { console.warn('[face] auto start failed:', e) }
          }, 4500)
        }
      } catch (e) {
        console.warn('[thumbs] auto start failed:', e)
      }
    }, 1500)
  })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) mainWindow = createWindow()
  })
}

app.whenReady().then(bootstrap).catch((err) => {
  console.error('[bootstrap] fatal:', err)
  app.quit()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', () => {
  try {
    taskManager?.shutdown()
  } catch {
    /* ignore */
  }
  try {
    db?.close()
  } catch {
    /* ignore */
  }
})

export { PHOTO_SCHEME }
