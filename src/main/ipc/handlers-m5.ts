import { dialog, ipcMain } from 'electron'
import { IPC, EVENTS } from '../../shared/ipc'
import type {
  OrganizePreview,
  OrganizeResult,
  OrganizeScope,
  OrganizeTemplate,
  OrganizeUndoResult,
  OrganizeBatchInfo
} from '../../shared/organize'
import type { OrganizerService } from '../services/organizer-service'
import type { ExportService, ExportOptions, ExportResult } from '../services/export-service'
import type { IpcDeps } from './handlers'

export interface M5Deps extends IpcDeps {
  organizer: OrganizerService
  exporter: ExportService
}

export function registerM5Ipc(deps: M5Deps): void {
  const { organizer, exporter, broadcast } = deps

  ipcMain.handle(IPC.ORG_PICK_TARGET, async (): Promise<{ path: string | null; cancelled: boolean }> => {
    const res = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'], title: '选择整理目标根目录' })
    if (res.canceled || res.filePaths.length === 0) return { path: null, cancelled: true }
    return { path: res.filePaths[0], cancelled: false }
  })

  ipcMain.handle(IPC.ORG_PREVIEW, (_e, scope: OrganizeScope, tpl: OrganizeTemplate): OrganizePreview => {
    return organizer.preview(scope, tpl)
  })

  ipcMain.handle(IPC.ORG_EXECUTE, (_e, scope: OrganizeScope, tpl: OrganizeTemplate, confirmed: boolean): OrganizeResult => {
    // 执行前必须显式确认（防止误触）；由界面在预览后二次确认
    if (!confirmed) throw new Error('需要确认后执行')
    const res = organizer.execute(scope, tpl)
    broadcast(EVENTS.LIBRARY_CHANGED, { reason: 'organized' })
    return res
  })

  ipcMain.handle(IPC.ORG_UNDO, (_e, batchId: string): OrganizeUndoResult => {
    const res = organizer.undo(batchId)
    broadcast(EVENTS.LIBRARY_CHANGED, { reason: 'organized' })
    return res
  })

  ipcMain.handle(IPC.ORG_HISTORY, (): OrganizeBatchInfo[] => organizer.history())

  ipcMain.handle(IPC.EXPORT_PICK_TARGET, async (): Promise<{ path: string | null; cancelled: boolean }> => {
    const res = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'], title: '选择导出文件夹' })
    if (res.canceled || res.filePaths.length === 0) return { path: null, cancelled: true }
    return { path: res.filePaths[0], cancelled: false }
  })

  ipcMain.handle(IPC.EXPORT_RUN, (_e, opts: ExportOptions): ExportResult => {
    return exporter.export(opts)
  })
}
