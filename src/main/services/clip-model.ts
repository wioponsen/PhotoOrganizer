/**
 * 向量工具（浮点向量 ↔ Buffer、余弦相似度）。
 * 旧版 CLIP ViT-B/32 推理类（ClipModel）与 BPE 分词器已随模型升级移除；语义模型统一使用 ChineseClipModel。
 */
export function cosine(a: Float32Array, b: Float32Array): number {
  let d = 0
  for (let i = 0; i < a.length; i++) d += a[i] * b[i]
  return d
}

export function float32ToBuffer(v: Float32Array): Buffer {
  return Buffer.from(v.buffer, v.byteOffset, v.byteLength)
}

export function bufferToFloat32(b: Buffer): Float32Array {
  return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4)
}
