import fs from 'node:fs'
import sharp from 'sharp'
import * as ort from 'onnxruntime-node'
import { loadModelSpec, modelFile, modelState, type ModelSpec } from './model-manager'
import { createOrtSession } from './onnx-session'

/** 人脸检测模型：SCRFD 10G（InsightFace buffalo_l det_10g） */
export const FACE_DETECT_MODEL_ID = 'face-scrfd'
/** 人脸特征嵌入模型：ArcFace R50（InsightFace buffalo_l w600k_r50，512 维） */
export const FACE_EMBED_MODEL_ID = 'face-arcface-r50'

/** SCRFD 输出解码参考：InsightFace SCRFD（stride 8/16/32，每个位置 2 个 anchor，bbox 为相对中心距离，landmarks 为相对中心偏移） */
const SCRFD_STRIDES = [8, 16, 32] as const
const SCRFD_ANCHORS = 2
/** SCRFD 解码最低分（InsightFace 默认 0.5，低于此值不当作人脸） */
export const SCRFD_SCORE_THRESHOLD = 0.5

/** 人脸检测输入尺寸（SCRFD 10G 固定 640×640：等比缩放后 padding 到正方形） */
const DET_SIZE = 640
/** 单张照片最多保留的人脸数（按面积从大到小取前 N 张） */
export const MAX_FACES_PER_PHOTO = 20
/** 最小人脸像素尺寸：原图上人脸框的宽高至少为此值，更小的不参与嵌入与聚类 */
export const MIN_FACE_SIZE = 24

/** ArcFace 5 点对齐模板（112×112 输出坐标） */
export const ARCFACE_TEMPLATE: [number, number][] = [
  [38.2946, 51.6963],
  [73.5318, 51.5014],
  [56.0252, 71.7366],
  [41.5493, 92.3655],
  [70.7299, 92.2041]
]
const ALIGN_SIZE = 112

export interface FaceBox {
  x: number
  y: number
  w: number
  h: number
  score: number
  /** 5 关键点：[右眼, 左眼, 鼻尖, 右嘴角, 左嘴角]，按 bbox 像素坐标 */
  landmarks?: number[]
}

const NMS_IOU = 0.4

function iou(a: FaceBox, b: FaceBox): number {
  const x1 = Math.max(a.x, b.x)
  const y1 = Math.max(a.y, b.y)
  const x2 = Math.min(a.x + a.w, b.x + b.w)
  const y2 = Math.min(a.y + a.h, b.y + b.h)
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1)
  if (inter <= 0) return 0
  return inter / (a.w * a.h + b.w * b.h - inter)
}

export function nms(boxes: FaceBox[], iouThresh = NMS_IOU): FaceBox[] {
  const sorted = [...boxes].sort((a, b) => b.score - a.score)
  const kept: FaceBox[] = []
  for (const b of sorted) {
    if (kept.every((k) => iou(k, b) < iouThresh)) kept.push(b)
  }
  return kept
}

export function decodeScrfd(
  outputs: Record<string, ort.Tensor>,
  inputW: number,
  inputH: number,
  scoreThreshold: number = SCRFD_SCORE_THRESHOLD
): FaceBox[] {
  const names = Object.keys(outputs)
  const tensors = names.map((n) => outputs[n])
  const scores = tensors.filter((t) => t.dims.length === 2 && t.dims[1] === 1)
  const bboxes = tensors.filter((t) => t.dims.length === 2 && t.dims[1] === 4)
  const kpss = tensors.filter((t) => t.dims.length === 2 && t.dims[1] === 10)
  if (scores.length < 3 || bboxes.length < 3) return []
  const boxes: FaceBox[] = []
  for (let si = 0; si < 3; si++) {
    const stride = SCRFD_STRIDES[si]
    const fw = Math.ceil(inputW / stride)
    const fh = Math.ceil(inputH / stride)
    const sc = scores[si].data as Float32Array
    const bb = bboxes[si].data as Float32Array
    const kp = kpss[si]?.data as Float32Array | undefined
    for (let i = 0; i < fw * fh; i++) {
      for (let a = 0; a < SCRFD_ANCHORS; a++) {
        const idx = i * SCRFD_ANCHORS + a
        const score = sc[idx]
        if (score < scoreThreshold) continue
        const cx = (i % fw) * stride
        const cy = Math.floor(i / fw) * stride
        const x1 = cx - bb[idx * 4] * stride
        const y1 = cy - bb[idx * 4 + 1] * stride
        const x2 = cx + bb[idx * 4 + 2] * stride
        const y2 = cy + bb[idx * 4 + 3] * stride
        const w = x2 - x1
        const h = y2 - y1
        if (w <= 0 || h <= 0) continue
        const landmarks: number[] = []
        if (kp) {
          for (let k = 0; k < 5; k++) {
            landmarks.push(cx + kp[idx * 10 + k * 2] * stride, cy + kp[idx * 10 + k * 2 + 1] * stride)
          }
        }
        boxes.push({ x: x1, y: y1, w, h, score, landmarks: landmarks.length === 10 ? landmarks : undefined })
      }
    }
  }
  // 阈值放宽到 0 时会有数千个低分框（大多数是背景噪声）；先按分数取前 300 再 NMS，避免 O(n²) 变慢
  const pool = boxes.length > 300 ? [...boxes].sort((a, b) => b.score - a.score).slice(0, 300) : boxes
  return nms(pool, 0.4)
}

/** 由 5 点对应关系求相似变换（src → dst）：dst = [a -b; b a] * src + [tx; ty] */
export function solveSimilarity(src: number[][], dst: number[][]): { a: number; b: number; tx: number; ty: number } {
  const n = src.length
  let mx = 0
  let my = 0
  let dx = 0
  let dy = 0
  for (let i = 0; i < n; i++) {
    mx += src[i][0]
    my += src[i][1]
    dx += dst[i][0]
    dy += dst[i][1]
  }
  mx /= n
  my /= n
  dx /= n
  dy /= n
  let den = 0
  let an = 0
  let bn = 0
  for (let i = 0; i < n; i++) {
    const sx = src[i][0] - mx
    const sy = src[i][1] - my
    const tx = dst[i][0] - dx
    const ty = dst[i][1] - dy
    den += sx * sx + sy * sy
    an += sx * tx + sy * ty
    bn += sx * ty - sy * tx
  }
  const a = den > 0 ? an / den : 1
  const b = den > 0 ? bn / den : 0
  return { a, b, tx: dx - (a * mx - b * my), ty: dy - (b * mx + a * my) }
}

/**
 * 把整张 RGB 图像按 5 点相似变换双线性 warp 到 112×112 对齐人脸（ArcFace 输入：RGB 0..255，CHW）。
 * 纯 JS 实现（~12544 像素 × 4 采样，约 1ms/脸），避免 sharp.affine 的限制。
 */
export function warpFaceTo112(
  rgb: Uint8Array,
  width: number,
  height: number,
  landmarks: number[],
  out: Float32Array = new Float32Array(3 * ALIGN_SIZE * ALIGN_SIZE)
): Float32Array {
  const src: number[][] = []
  for (let k = 0; k < 5; k++) src.push([landmarks[k * 2], landmarks[k * 2 + 1]])
  const M = solveSimilarity(src, ARCFACE_TEMPLATE)
  const det = M.a * M.a + M.b * M.b || 1
  const ia = M.a / det
  const ib = M.b / det
  const plane = ALIGN_SIZE * ALIGN_SIZE
  for (let v = 0; v < ALIGN_SIZE; v++) {
    for (let u = 0; u < ALIGN_SIZE; u++) {
      // 逆变换：dst (u,v) → src (xs,ys)
      // 正向 M = [a -b; b a]，逆矩阵 = 1/det * [a b; -b a]
      const xs = ia * (u - M.tx) + ib * (v - M.ty)
      const ys = -ib * (u - M.tx) + ia * (v - M.ty)
      const x0 = Math.floor(xs)
      const y0 = Math.floor(ys)
      const fx = xs - x0
      const fy = ys - y0
      const o = v * ALIGN_SIZE + u
      for (let c = 0; c < 3; c++) {
        const p00 = x0 >= 0 && y0 >= 0 && x0 < width && y0 < height ? rgb[(y0 * width + x0) * 3 + c] : 0
        const p10 = x0 + 1 >= 0 && y0 >= 0 && x0 + 1 < width && y0 < height ? rgb[(y0 * width + x0 + 1) * 3 + c] : 0
        const p01 = x0 >= 0 && y0 + 1 >= 0 && x0 < width && y0 + 1 < height ? rgb[((y0 + 1) * width + x0) * 3 + c] : 0
        const p11 = x0 + 1 >= 0 && y0 + 1 >= 0 && x0 + 1 < width && y0 + 1 < height ? rgb[((y0 + 1) * width + x0 + 1) * 3 + c] : 0
        out[c * plane + o] = p00 * (1 - fx) * (1 - fy) + p10 * fx * (1 - fy) + p01 * (1 - fx) * fy + p11 * fx * fy
      }
    }
  }
  return out
}

export interface FaceEmbeddingRaw {
  /** 归一化 bbox（0..1，相对正立后的原图；已裁剪到 [0,1]） */
  x: number
  y: number
  w: number
  h: number
  score: number
  /** 人脸区域占整图的面积比例（quality 用） */
  area: number
  /** ArcFace 512 维未归一化输出（入库前会 L2 归一化） */
  embedding: Float32Array
}

export interface FacePipelineResult {
  width: number
  height: number
  faces: FaceEmbeddingRaw[]
}

/**
 * 人脸流水线：SCRFD 10G 检测（640×640）→ 5 点相似变换对齐到 112×112 → ArcFace R50 512 维嵌入。
 * 会话懒加载并复用（同一进程内只创建一次）；多图串行调用安全（本服务按串行任务调度）。
 */
export class FacePipeline {
  private scrfd: ort.InferenceSession | null = null
  private arcface: ort.InferenceSession | null = null
  private readonly detSpec: ModelSpec
  private readonly embSpec: ModelSpec

  constructor(private readonly modelsRoot: string) {
    this.detSpec = loadModelSpec(FACE_DETECT_MODEL_ID)
    this.embSpec = loadModelSpec(FACE_EMBED_MODEL_ID)
  }

  state(): { ready: boolean; reason?: string } {
    const d = modelState(this.modelsRoot, this.detSpec)
    const e = modelState(this.modelsRoot, this.embSpec)
    const ready = d === 'ready' && e === 'ready'
    let reason: string | undefined
    if (!ready) {
      if (d === 'partial' || e === 'partial') reason = '人脸模型文件不完整，请重新下载'
      else reason = '人脸模型未下载'
    }
    return { ready, reason }
  }

  private async ensure(): Promise<void> {
    if (!this.scrfd) {
      const p = modelFile(this.modelsRoot, 'model', this.detSpec)
      if (!fs.existsSync(p)) throw new Error('SCRFD 人脸检测模型未就绪')
      this.scrfd = await createOrtSession(p, { logSeverityLevel: 3 })
    }
    if (!this.arcface) {
      const p = modelFile(this.modelsRoot, 'model', this.embSpec)
      if (!fs.existsSync(p)) throw new Error('ArcFace 人脸特征模型未就绪')
      this.arcface = await createOrtSession(p, { logSeverityLevel: 3 })
    }
  }

  async release(): Promise<void> {
    await this.scrfd?.release().catch(() => {})
    await this.arcface?.release().catch(() => {})
    this.scrfd = null
    this.arcface = null
  }

  /**
   * 检测 → 对齐 → 嵌入。失败/无人脸返回 faces=[]。
   * 检测：SCRFD 10G（640×640，等比缩放居中 padding，BGR (x-127.5)/128）；
   * 对齐：5 点相似变换 warp 到 112×112；
   * 嵌入：ArcFace R50（BGR (x-127.5)/128，512 维 L2 归一化后存库）。
   * @param absPath 原始照片路径（自动按 EXIF 旋转，与缩略图一致）
   */
  async extract(absPath: string): Promise<FacePipelineResult> {
    await this.ensure()
    const scoreThreshold = SCRFD_SCORE_THRESHOLD
    const maxFaces = MAX_FACES_PER_PHOTO

    // 1) 原图（正立）：统一读一次，检测图由它缩放而来
    const full = await sharp(absPath, { failOn: 'none', animated: false })
      .rotate()
      .removeAlpha()
      .toColorspace('srgb')
      .raw()
      .toBuffer({ resolveWithObject: true })
    const W = full.info.width
    const H = full.info.height
    if (!W || !H) return { width: W, height: H, faces: [] }

    // 2) 检测输入：等比缩放并居中放入 640×640 黑底画布（SCRFD 官方做法：输入尺寸 640×640，BGR，(x-127.5)/128）
    const scale = Math.min(DET_SIZE / W, DET_SIZE / H)
    const dw = Math.max(1, Math.round(W * scale))
    const dh = Math.max(1, Math.round(H * scale))
    const offX = Math.floor((DET_SIZE - dw) / 2)
    const offY = Math.floor((DET_SIZE - dh) / 2)
    const small = await sharp(full.data, { raw: { width: W, height: H, channels: 3 } })
      .resize(dw, dh, { fit: 'fill' })
      .raw()
      .toBuffer()
    const detInp = new Float32Array(3 * DET_SIZE * DET_SIZE)
    const plane = DET_SIZE * DET_SIZE
    for (let y = 0; y < dh; y++) {
      for (let x = 0; x < dw; x++) {
        const i = (y + offY) * DET_SIZE + (x + offX)
        const p = (y * dw + x) * 3
        detInp[i] = (small[p + 2] - 127.5) / 128
        detInp[plane + i] = (small[p + 1] - 127.5) / 128
        detInp[2 * plane + i] = (small[p] - 127.5) / 128
      }
    }
    const inputName = this.scrfd!.inputNames[0] ?? 'input.1'
    const detOut = (await this.scrfd!.run({
      [inputName]: new ort.Tensor('float32', detInp, [1, 3, DET_SIZE, DET_SIZE])
    })) as Record<string, ort.Tensor>
    const rawBoxes = decodeScrfd(detOut, DET_SIZE, DET_SIZE, scoreThreshold)
    // 输入图坐标 → 原图坐标（减去居中 padding 偏移，再除以缩放比例）
    const toX = (v: number): number => (v - offX) / scale
    const toY = (v: number): number => (v - offY) / scale
    let boxes: FaceBox[] = rawBoxes
      .map((b) => ({
        x: toX(b.x),
        y: toY(b.y),
        w: b.w / scale,
        h: b.h / scale,
        score: b.score,
        landmarks: b.landmarks ? b.landmarks.map((v, k) => (k % 2 === 0 ? toX(v) : toY(v))) : undefined
      }))
      .filter((b) => b.w >= MIN_FACE_SIZE && b.h >= MIN_FACE_SIZE && b.landmarks && b.landmarks.length === 10)
    if (boxes.length === 0) return { width: W, height: H, faces: [] }
    // 只保留最小像素尺寸以上的脸，再按面积从大到小保留 maxFaces 张
    boxes.sort((a, b) => b.w * b.h - a.w * a.h)
    if (boxes.length > maxFaces) boxes = boxes.slice(0, maxFaces)

    // 3) 对齐 + ArcFace R50 嵌入（512 维）
    const faces: FaceEmbeddingRaw[] = []
    const aligned = new Float32Array(3 * ALIGN_SIZE * ALIGN_SIZE)
    for (const b of boxes) {
      warpFaceTo112(full.data, W, H, b.landmarks!, aligned)
      // InsightFace ArcFace 预处理：BGR（模型按 cv2 BGR 顺序训练；对齐输出是 RGB，需交换红蓝通道），(x - 127.5) / 128
      const inp = new Float32Array(aligned.length)
      const ap = ALIGN_SIZE * ALIGN_SIZE
      for (let i = 0; i < ap; i++) {
        inp[i] = (aligned[2 * ap + i] - 127.5) / 128
        inp[ap + i] = (aligned[ap + i] - 127.5) / 128
        inp[2 * ap + i] = (aligned[i] - 127.5) / 128
      }
      const arcInputName = this.arcface!.inputNames[0] ?? 'data'
      const out = await this.arcface!.run({ [arcInputName]: new ort.Tensor('float32', inp, [1, 3, ALIGN_SIZE, ALIGN_SIZE]) })
      const outTensor = out[this.arcface!.outputNames[0]] ?? Object.values(out)[0]
      const embedding = new Float32Array(outTensor.data as Float32Array)
      const fx = Math.max(0, Math.min(1, b.x / W))
      const fy = Math.max(0, Math.min(1, b.y / H))
      const fw = Math.max(0.001, Math.min(1 - fx, b.w / W))
      const fh = Math.max(0.001, Math.min(1 - fy, b.h / H))
      faces.push({ x: fx, y: fy, w: fw, h: fh, score: b.score, area: fw * fh, embedding })
    }
    return { width: W, height: H, faces }
  }
}

export function l2normalize(v: Float32Array): Float32Array {
  let s = 0
  for (let i = 0; i < v.length; i++) s += v[i] * v[i]
  const n = Math.sqrt(s)
  if (n <= 1e-12) return v.slice()
  const out = new Float32Array(v.length)
  for (let i = 0; i < v.length; i++) out[i] = v[i] / n
  return out
}


