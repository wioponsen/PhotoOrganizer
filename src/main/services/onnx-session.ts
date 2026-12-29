import * as ort from 'onnxruntime-node'

/**
 * ONNX Runtime 会话创建（统一入口）：支持按需启用 GPU 执行提供者（Windows DirectML / macOS CoreML / Linux CUDA），
 * 不可用时自动回退到 CPU；所有 AI 推理（语义 / 人脸 / 宠物）都通过这里创建会话。
 *
 * - 设置项 `ai.gpuAcceleration` = '1' 时启用 GPU（默认关闭，避免无独显/老显卡机器上的兼容问题）
 * - Windows 使用 DirectML（随 onnxruntime-node 预编译分发，需 DirectML.dll + dxcompiler.dll）
 * - 若 GPU 会话创建/预热失败（无 DX12 设备、驱动报错等），记录一次并在本进程内降级为纯 CPU
 * - 结果缓存在模块级变量中，避免每次推理重复判断
 */
export type GpuBackend = 'dml' | 'cuda' | 'coreml'

interface GpuState {
  enabled: boolean
  active: boolean
  backend: GpuBackend | null
  reason: string
}

let gpuRequested = false
let gpuFailed = false
let gpuActive = false
let gpuBackend: GpuBackend | null = null
let gpuReason = '未开启'

/** 当前平台的 GPU 后端名（仅按平台/架构判断，不保证真有可用显卡） */
export function platformGpuBackend(): GpuBackend | null {
  if (process.platform === 'win32') return 'dml'
  if (process.platform === 'darwin') return 'coreml'
  if (process.platform === 'linux' && process.arch === 'x64') return 'cuda'
  return null
}

/** 是否开启了 GPU 加速（由 main 启动时 / 设置变更时调用 configureGpuAcceleration） */
export function configureGpuAcceleration(enabled: boolean): void {
  if (enabled === gpuRequested) return
  gpuRequested = enabled
  gpuFailed = false
  gpuActive = false
  gpuBackend = enabled ? platformGpuBackend() : null
  gpuReason = enabled ? (gpuBackend ? `准备使用 ${gpuBackend}` : '当前平台不支持 GPU 加速') : '未开启'
  if (enabled && !gpuBackend) gpuFailed = true
}

export function gpuAccelerationStatus(): GpuState {
  return { enabled: gpuRequested, active: gpuActive, backend: gpuBackend, reason: gpuReason }
}

/** 标记 GPU 不可用（例如会话创建/预热抛错），后续会话全部走 CPU */
export function markGpuUnavailable(reason: string): void {
  if (gpuFailed) return
  gpuFailed = true
  gpuActive = false
  gpuReason = `GPU 不可用，已回退 CPU：${reason}`
  console.warn('[onnx] GPU acceleration unavailable → CPU:', reason)
}

/**
 * 创建 ONNX 会话：
 * - 未开启 GPU：纯 CPU
 * - 已开启 GPU 且平台支持：`[gpuBackend, 'cpu']`（不支持的算子由 CPU EP 兜底）；创建失败自动回退 CPU
 * - 额外 options（如 logSeverityLevel）透传
 */
export async function createOrtSession(
  modelPath: string,
  options: { logSeverityLevel?: 0 | 1 | 2 | 3 | 4; preferCpu?: boolean } = {}
): Promise<ort.InferenceSession> {
  const base: Record<string, unknown> = {}
  if (options.logSeverityLevel != null) base.logSeverityLevel = options.logSeverityLevel
  const wantGpu = gpuRequested && !gpuFailed && !options.preferCpu && gpuBackend != null
  if (wantGpu) {
    try {
      const session = await ort.InferenceSession.create(modelPath, {
        ...base,
        executionProviders: [gpuBackend!, 'cpu']
      } as ort.InferenceSession.SessionOptions)
      if (!gpuActive) {
        gpuActive = true
        gpuReason = `已启用 ${gpuBackend}（DirectML/CoreML/CUDA）`
        console.log('[onnx] GPU acceleration active:', gpuBackend)
      }
      return session
    } catch (err) {
      markGpuUnavailable(err instanceof Error ? err.message : String(err))
    }
  }
  return ort.InferenceSession.create(modelPath, { ...base, executionProviders: ['cpu'] } as ort.InferenceSession.SessionOptions)
}
