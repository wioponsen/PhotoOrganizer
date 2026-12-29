import { utilityProcess, type UtilityProcess } from 'electron'
import path from 'node:path'
import type { WorkerInMessage, WorkerOutMessage } from './protocol'
import type { WorkerJob } from './protocol'

export type WorkerOutHandler = (msg: WorkerOutMessage) => void

/**
 * 启动 utilityProcess 子进程并带上任务名（dev 与 build 产物路径由 electron-vite 处理）。
 * 子进程通过 `process.parentPort` 与主进程通信。
 */
export function forkWorker(name: 'workers/scan.worker' | 'workers/thumb.worker'): UtilityProcess {
  const entry = path.join(__dirname, `${name}.js`)
  return utilityProcess.fork(entry, [], { serviceName: `photo-organizer-${name}` })
}

export class WorkerHandle {
  private proc: UtilityProcess | null = null
  private listeners = new Set<WorkerOutHandler>()

  constructor(private readonly name: 'workers/scan.worker' | 'workers/thumb.worker') {}

  get alive(): boolean {
    return this.proc != null
  }

  onMessage(fn: WorkerOutHandler): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  ensureStarted(): UtilityProcess {
    if (this.proc) return this.proc
    const proc = forkWorker(this.name)
    proc.on('message', (msg: WorkerOutMessage) => {
      for (const fn of this.listeners) fn(msg)
    })
    proc.on('exit', (code) => {
      this.proc = null
      if (code !== 0 && code != null) {
        for (const fn of this.listeners) fn({ type: 'error', message: `worker exited: ${code}` })
      }
    })
    this.proc = proc
    return proc
  }

  send(msg: WorkerInMessage): void {
    this.ensureStarted().postMessage(msg)
  }

  stop(): void {
    if (!this.proc) return
    try {
      this.proc.postMessage({ type: 'shutdown' } satisfies WorkerInMessage)
    } catch {
      /* ignore */
    }
    setTimeout(() => {
      try {
        this.proc?.kill()
      } catch {
        /* ignore */
      }
    }, 1500).unref?.()
    this.proc = null
  }
}

export type { WorkerJob }
