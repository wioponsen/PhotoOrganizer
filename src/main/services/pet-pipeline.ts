import fs from 'node:fs'
import sharp from 'sharp'
import * as ort from 'onnxruntime-node'
import { loadModelSpec, modelFile, modelState, type ModelSpec } from './model-manager'
import { createOrtSession } from './onnx-session'

/**
 * 宠物检测模型：RF-DETR Nano（Roboflow，Apache-2.0，COCO 80 类）。
 * 输入 pixel_values [1,3,384,384]（RGB，ImageNet 均值/方差），输出 pred_boxes [1,300,4]（归一化 cx,cy,w,h）
 * 与 logits [1,300,91]（COCO 91 类 id，sigmoid 后为置信度）。NMS-free（DETR 系）。
 */
export const PET_DETECT_MODEL_ID = 'pet-detect-rfdetr-nano'
export const PET_REID_MODEL_ID = 'pet-reid-dinov2'
export const PET_DETECT_VERSION = 'rfdetr-nano-v1'
/** RF-DETR Nano 输入边长（官方 384×384） */
export const RFDETR_INPUT_SIZE = 384
/** RF-DETR 输出 query 数与 COCO 91 类别数（id 0 为占位，1..90 为 COCO 类别） */
export const RFDETR_NUM_QUERIES = 300
export const RFDETR_NUM_CLASSES = 91

/**
 * RF-DETR（COCO 91 类 id，含缺号；16..25）中动物类别的 id：
 * 16 bird, 17 cat, 18 dog, 19 horse, 20 sheep, 21 cow, 22 elephant, 23 bear, 24 zebra, 25 giraffe
 */
export const RFDETR_ANIMAL_CLASSES: Record<number, string> = {
  16: 'bird',
  17: 'cat',
  18: 'dog',
  19: 'horse',
  20: 'sheep',
  21: 'cow',
  22: 'elephant',
  23: 'bear',
  24: 'zebra',
  25: 'giraffe'
}

/** 同一张照片内同物种框 IoU 超过该值视为重复（同一只动物被多个 query 命中） */
const DET_DEDUPE_IOU = 0.55

const REID_SIZE = 224
const REID_MEAN = [0.485, 0.456, 0.406]
const REID_STD = [0.229, 0.224, 0.225]
const DET_MEAN = [0.485, 0.456, 0.406]
const DET_STD = [0.229, 0.224, 0.225]
export const PET_SCORE_THRESHOLD = 0.6
export const MAX_PETS_PER_PHOTO = 10

export interface PetBox {
  x: number
  y: number
  w: number
  h: number
  score: number
  species: string
}

/**
 * RF-DETR（DETR 系，NMS-free）输出解码。
 * boxes: [1, Q, 4]，为归一化 (cx, cy, w, h)（相对输入图 0..1）；logits: [1, Q, 91]，sigmoid 后为各类别置信度。
 * 每个 query 取置信度最高的类别；仅保留动物类别（id 16..25）且分数 ≥ scoreThreshold 的框。
 * 返回的坐标已按输入图尺寸 imgW×imgH 还原为像素；同物种重叠框可随后用 dedupeSameSpecies 去重。
 */
export function decodeRfdetr(
  boxes: Float32Array,
  logits: Float32Array,
  numQueries: number,
  numClasses: number,
  imgW: number,
  imgH: number,
  scoreThreshold: number = PET_SCORE_THRESHOLD
): PetBox[] {
  const out: PetBox[] = []
  for (let q = 0; q < numQueries; q++) {
    const base = q * numClasses
    let bestC = -1
    let bestLogit = -Infinity
    for (let c = 0; c < numClasses; c++) {
      const v = logits[base + c]
      if (v > bestLogit) {
        bestLogit = v
        bestC = c
      }
    }
    const species = RFDETR_ANIMAL_CLASSES[bestC]
    if (!species) continue
    const prob = 1 / (1 + Math.exp(-bestLogit))
    if (prob < scoreThreshold) continue
    const cx = boxes[q * 4] * imgW
    const cy = boxes[q * 4 + 1] * imgH
    const bw = boxes[q * 4 + 2] * imgW
    const bh = boxes[q * 4 + 3] * imgH
    const x = Math.max(0, Math.round(cx - bw / 2))
    const y = Math.max(0, Math.round(cy - bh / 2))
    const w = Math.max(1, Math.round(bw))
    const h = Math.max(1, Math.round(bh))
    if (w < 24 || h < 24) continue
    out.push({ x, y, w, h, score: Math.round(prob * 1000) / 1000, species })
  }
  return out
}

export interface PetCandidate {
  x: number
  y: number
  w: number
  h: number
  score: number
  species: string
  area: number
  embedding: Float32Array
}

/** 同物种去重：同一只动物被多个 query 命中时保留置信度最高者（跨物种保留，供人工合并/剔除） */
export function dedupeSameSpecies(boxes: PetBox[], iouThresh = DET_DEDUPE_IOU): PetBox[] {
  const out: PetBox[] = []
  const sorted = [...boxes].sort((a, b) => b.score - a.score)
  const iou = (a: PetBox, b: PetBox): number => {
    const x1 = Math.max(a.x, b.x)
    const y1 = Math.max(a.y, b.y)
    const x2 = Math.min(a.x + a.w, b.x + b.w)
    const y2 = Math.min(a.y + a.h, b.y + b.h)
    const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1)
    return inter <= 0 ? 0 : inter / (a.w * a.h + b.w * b.h - inter)
  }
  for (const b of sorted) {
    if (out.every((k) => k.species !== b.species || iou(k, b) < iouThresh)) out.push(b)
  }
  return out
}

export class PetPipeline {
  private det: ort.InferenceSession | null = null
  private reid: ort.InferenceSession | null = null
  private readonly detSpec: ModelSpec
  private readonly reidSpec: ModelSpec
  constructor(private readonly modelsRoot: string) {
    this.detSpec = loadModelSpec(PET_DETECT_MODEL_ID)
    this.reidSpec = loadModelSpec(PET_REID_MODEL_ID)
  }

  state(): { ready: boolean; reason?: string } {
    const d = modelState(this.modelsRoot, this.detSpec)
    const e = modelState(this.modelsRoot, this.reidSpec)
    const ready = d === 'ready' && e === 'ready'
    return {
      ready,
      reason: ready ? undefined : d === 'partial' || e === 'partial' ? '宠物模型文件不完整，请重新下载' : '宠物模型未下载'
    }
  }

  private async ensure(): Promise<void> {
    if (!this.det) {
      const p = modelFile(this.modelsRoot, 'model', this.detSpec)
      if (!fs.existsSync(p)) throw new Error('宠物检测模型未就绪（RF-DETR Nano）')
      this.det = await createOrtSession(p, { logSeverityLevel: 3 })
    }
    if (!this.reid) {
      const p = modelFile(this.modelsRoot, 'model', this.reidSpec)
      if (!fs.existsSync(p)) throw new Error('宠物个体特征模型未就绪（DINOv2）')
      this.reid = await createOrtSession(p, { logSeverityLevel: 3 })
    }
  }

  async release(): Promise<void> {
    await this.det?.release().catch(() => {})
    await this.reid?.release().catch(() => {})
    this.det = null
    this.reid = null
  }


  /**
   * 检测宠物 → 裁剪 → 个体嵌入（384 维，L2 归一化，未归一化存）。
   * 检测：RF-DETR Nano 固定 384×384（等比缩放居中 padding，RGB，ImageNet 均值/方差），
   * 解码 91 类中的 10 种动物（id 16..25）；框为相对 384 输入的归一化 cx,cy,w,h，按 letterbox 还原到原图坐标；
   * 裁切：在原图上按检测框外扩 15% 取块，送入 DINOv2 224×224。
   */
  async extract(absPath: string): Promise<PetCandidate[]> {
    await this.ensure()
    const prepared = await sharp(absPath, { failOn: 'none', animated: false })
      .rotate()
      .removeAlpha()
      .toColorspace('srgb')
      .raw()
      .toBuffer({ resolveWithObject: true })
    const W = prepared.info.width
    const H = prepared.info.height
    if (!W || !H) return []

    // 1) 检测输入：RF-DETR Nano 固定 384×384，等比缩放后居中放入（黑边），RGB + ImageNet 归一化
    const S = RFDETR_INPUT_SIZE
    const sc = Math.min(S / W, S / H)
    const dw = Math.max(1, Math.round(W * sc))
    const dh = Math.max(1, Math.round(H * sc))
    const offX = Math.floor((S - dw) / 2)
    const offY = Math.floor((S - dh) / 2)
    const small = await sharp(prepared.data, { raw: { width: W, height: H, channels: 3 } })
      .resize(dw, dh, { fit: 'fill' })
      .raw()
      .toBuffer()
    const inp = new Float32Array(3 * S * S)
    const plane = S * S
    for (let y = 0; y < dh; y++) {
      for (let x = 0; x < dw; x++) {
        const i = (y + offY) * S + (x + offX)
        const p = (y * dw + x) * 3
        inp[i] = (small[p] / 255 - DET_MEAN[0]) / DET_STD[0]
        inp[plane + i] = (small[p + 1] / 255 - DET_MEAN[1]) / DET_STD[1]
        inp[2 * plane + i] = (small[p + 2] / 255 - DET_MEAN[2]) / DET_STD[2]
      }
    }
    const inputName = this.det!.inputNames[0] ?? 'pixel_values'
    const out = await this.det!.run({ [inputName]: new ort.Tensor('float32', inp, [1, 3, S, S]) })
    // Hugging Face 导出的输出名为 pred_boxes / logits；若名字不同则按形状兜底
    let boxesT = out.pred_boxes
    let logitsT = out.logits
    if (!boxesT || !logitsT) {
      for (const t of Object.values(out)) {
        if (t.dims[t.dims.length - 1] === RFDETR_NUM_CLASSES) logitsT = t
        else if (t.dims[t.dims.length - 1] === 4) boxesT = t
      }
    }
    const boxes = boxesT.data as Float32Array
    const logits = logitsT.data as Float32Array
    const numQueries = boxesT.dims[1] ?? RFDETR_NUM_QUERIES
    const numClasses = logitsT.dims[2] ?? RFDETR_NUM_CLASSES
    // 解码结果的坐标是 384 输入图的像素坐标（相对归一化框 × 384）→ 减去 padding 偏移、除以 sc 还原到原图坐标
    let dets = decodeRfdetr(boxes, logits, numQueries, numClasses, S, S)
      .map((b) => ({
        x: (b.x - offX) / sc,
        y: (b.y - offY) / sc,
        w: b.w / sc,
        h: b.h / sc,
        score: b.score,
        species: b.species
      }))
      .filter((b) => b.x + b.w > 0 && b.y + b.h > 0 && b.x < W && b.y < H)
    dets = dedupeSameSpecies(dets)
    if (dets.length === 0) return []
    dets.sort((a, b) => b.w * b.h - a.w * a.h)
    if (dets.length > MAX_PETS_PER_PHOTO) dets = dets.slice(0, MAX_PETS_PER_PHOTO)

    // 2) 原图裁切（外扩 15%）→ DINOv2 224×224
    const result: PetCandidate[] = []
    for (const d of dets) {
      const pad = Math.round(Math.max(d.w, d.h) * 0.15)
      const left = Math.max(0, Math.round(d.x) - pad)
      const top = Math.max(0, Math.round(d.y) - pad)
      const right = Math.min(W, Math.round(d.x + d.w) + pad)
      const bottom = Math.min(H, Math.round(d.y + d.h) + pad)
      const cw = Math.max(1, right - left)
      const ch = Math.max(1, bottom - top)
      const crop = await sharp(prepared.data, { raw: { width: W, height: H, channels: 3 } })
        .extract({ left, top, width: cw, height: ch })
        .resize(REID_SIZE, REID_SIZE, { fit: 'fill' })
        .raw()
        .toBuffer()
      const rf = new Float32Array(3 * REID_SIZE * REID_SIZE)
      for (let i = 0, p = 0; i < REID_SIZE * REID_SIZE; i++, p += 3) {
        rf[i] = (crop[p] / 255 - REID_MEAN[0]) / REID_STD[0]
        rf[REID_SIZE * REID_SIZE + i] = (crop[p + 1] / 255 - REID_MEAN[1]) / REID_STD[1]
        rf[2 * REID_SIZE * REID_SIZE + i] = (crop[p + 2] / 255 - REID_MEAN[2]) / REID_STD[2]
      }
      const ro = await this.reid!.run({ pixel_values: new ort.Tensor('float32', rf, [1, 3, REID_SIZE, REID_SIZE]) })
      const embedding = new Float32Array(ro.pooler_output.data as Float32Array)
      const nx = Math.max(0, d.x / W)
      const ny = Math.max(0, d.y / H)
      const nw = Math.min(1 - nx, d.w / W)
      const nh = Math.min(1 - ny, d.h / H)
      result.push({
        x: nx,
        y: ny,
        w: Math.max(0.001, nw),
        h: Math.max(0.001, nh),
        score: d.score,
        species: d.species,
        area: Math.max(0.001, nw) * Math.max(0.001, nh),
        embedding
      })
    }
    return result
  }
}
