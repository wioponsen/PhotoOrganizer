import fs from 'node:fs'
import sharp from 'sharp'
import * as ort from 'onnxruntime-node'
import { BertWordPieceTokenizer } from './bert-tokenizer'
import { SEMANTIC_MODEL_ID, loadModelSpec, modelDir, modelFile, modelState, type ModelSpec } from './model-manager'
import { createOrtSession } from './onnx-session'
import { cosine, float32ToBuffer, bufferToFloat32 } from './clip-model'

export { SEMANTIC_MODEL_ID, cosine, float32ToBuffer, bufferToFloat32 }

const SIZE = 224
const MAX_LEN = 52
const MEAN = [0.48145466, 0.4578275, 0.40821073]
const STD = [0.26862954, 0.26130258, 0.27577711]
function l2norm(v: Float32Array): Float32Array {
  let s = 0
  for (let i = 0; i < v.length; i++) s += v[i] * v[i]
  const n = Math.sqrt(s) || 1
  const out = new Float32Array(v.length)
  for (let i = 0; i < v.length; i++) out[i] = v[i] / n
  return out
}

/** 预处理：直接 resize 到 224×224（Chinese-CLIP 的 feature extractor：do_center_crop=false, resample=BICUBIC），RGB 归一化 CHW */
export async function preprocessForChineseClip(absPath: string): Promise<Float32Array> {
  const buf = await sharp(absPath, { failOn: 'none', animated: false })
    .rotate()
    .resize(SIZE, SIZE, { fit: 'fill' })
    .removeAlpha()
    .toColorspace('srgb')
    .raw()
    .toBuffer()
  const f32 = new Float32Array(3 * SIZE * SIZE)
  const plane = SIZE * SIZE
  for (let i = 0, p = 0; i < plane; i++, p += 3) {
    f32[i] = (buf[p] / 255 - MEAN[0]) / STD[0]
    f32[plane + i] = (buf[p + 1] / 255 - MEAN[1]) / STD[1]
    f32[2 * plane + i] = (buf[p + 2] / 255 - MEAN[2]) / STD[2]
  }
  return f32
}

export interface ChineseClipState {
  ready: boolean
  reason?: string
  dim: number
  version: string
  modelDir: string
  id: string
  name?: string
}

/**
 * Chinese-CLIP ViT-B/16（OFA-Sys/chinese-clip-vit-base-patch16，Xenova ONNX 量化版）推理封装。
 *
 * 为什么不用 CLIP ViT-B/32：CLIP 的文本塔只在英文上训练、词表是 BPE 英文；
 * 中文只能逐字节编码成无语义 token，中文查询明显弱于英文。
 * Chinese-CLIP 用中文 BERT（WordPiece，中文逐字）+ 中英双语对比学习，中文原生可用。
 *
 * ONNX 是合并模型（vision + text 两支）：输入 input_ids[1,52] / attention_mask[1,52] / pixel_values[1,3,224,224]；
 * 输出 image_embeds[1,512] 与 text_embeds[1,512]（分别只依赖对应分支，onnxruntime 会剪枝另一支）。
 */
export class ChineseClipModel {
  private session: ort.InferenceSession | null = null
  private tokenizer: BertWordPieceTokenizer | null = null
  readonly spec: ModelSpec
  private readonly zeroPixel = new ort.Tensor('float32', new Float32Array(3 * SIZE * SIZE), [1, 3, SIZE, SIZE])
  private readonly zeroIds = new ort.Tensor('int64', new BigInt64Array(MAX_LEN), [1, MAX_LEN])
  private readonly zeroMask = new ort.Tensor('int64', new BigInt64Array(MAX_LEN), [1, MAX_LEN])

  constructor(
    private readonly modelsRoot: string,
    spec: ModelSpec = loadModelSpec(SEMANTIC_MODEL_ID)
  ) {
    this.spec = spec
  }

  state(): ChineseClipState {
    const st = modelState(this.modelsRoot, this.spec)
    return {
      ready: st === 'ready',
      reason: st === 'ready' ? undefined : st === 'partial' ? '模型文件不完整，请重新下载' : '模型未下载',
      dim: this.spec.dim,
      version: this.spec.version,
      modelDir: modelDir(this.modelsRoot, this.spec.id),
      id: this.spec.id,
      name: this.spec.name
    }
  }

  async load(): Promise<void> {
    if (this.session && this.tokenizer) return
    if (modelState(this.modelsRoot, this.spec) !== 'ready') throw new Error('Chinese-CLIP 模型未就绪（需要先下载模型）')
    this.tokenizer = BertWordPieceTokenizer.fromFile(modelFile(this.modelsRoot, 'vocab', this.spec), MAX_LEN)
    this.session = await createOrtSession(modelFile(this.modelsRoot, 'model', this.spec))
  }

  /** 图像嵌入 → 归一化 512 维 */
  async embedImage(absPath: string): Promise<Float32Array> {
    await this.load()
    const pixel = await preprocessForChineseClip(absPath)
    const out = await this.session!.run({
      input_ids: this.zeroIds,
      attention_mask: this.zeroMask,
      pixel_values: new ort.Tensor('float32', pixel, [1, 3, SIZE, SIZE])
    })
    return l2norm(new Float32Array(out.image_embeds.data as Float32Array))
  }

  /** 文本嵌入（中文/英文）→ 归一化 512 维 */
  async embedText(text: string): Promise<Float32Array> {
    await this.load()
    const { inputIds, attentionMask } = this.tokenizer!.encode(text)
    const out = await this.session!.run({
      input_ids: new ort.Tensor('int64', inputIds, [1, MAX_LEN]),
      attention_mask: new ort.Tensor('int64', attentionMask, [1, MAX_LEN]),
      pixel_values: this.zeroPixel
    })
    return l2norm(new Float32Array(out.text_embeds.data as Float32Array))
  }

  async release(): Promise<void> {
    await this.session?.release().catch(() => {})
    this.session = null
    this.tokenizer = null
  }

  /** 读 vocab 文本（单测用） */
  static readVocab(vocabPath: string): string {
    return fs.readFileSync(vocabPath, 'utf8')
  }
}
