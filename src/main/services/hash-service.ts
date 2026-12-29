import crypto from 'node:crypto'
import fs from 'node:fs'
import sharp from 'sharp'
import {
  colorSigToHex,
  dhash256FromGray,
  dhash256ToHex,
  dhashFromGray,
  dhashToHex
} from '../utils/image-hash'

export interface HashResult {
  sha256: string
  dhash: string
  /** 256 位感知哈希（64 位十六进制） */
  dhash256: string
  /** 8x8 RGB 缩略图签名（384 位十六进制），用于视觉相似的二次校验 */
  colorSig: string
  sharpness: number
}

/** 流式计算文件 SHA-256（与文件大小无关，不把整个文件读进内存） */
export function sha256File(absPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    const stream = fs.createReadStream(absPath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => resolve(hash.digest('hex')))
    stream.on('error', reject)
  })
}

/**
 * 感知哈希 + 清晰度：
 *  - dhash：9x8 灰度 → 64 位（兼容旧数据 / 粗筛）
 *  - dhash256：17x16 灰度 → 256 位（主判定，区分度远高于 64 位）
 *  - colorSig：8x8 RGB 缩略图（192 字节）→ 颜色签名（近重复的二次校验）
 *  - sharpness：256x256 灰度图的拉普拉斯方差
 * 用 sharp.clone() 复用同一次解码。
 */
export async function imageHashes(absPath: string): Promise<{
  dhash: string
  dhash256: string
  colorSig: string
  sharpness: number
}> {
  const src = sharp(absPath, { failOn: 'none', animated: false }).rotate()

  const d64 = await src
    .clone()
    .resize(9, 8, { fit: 'fill' })
    .greyscale()
    .raw()
    .toBuffer()
  const dhash = dhashToHex(dhashFromGray(d64, 9, 8))

  const d256 = await src
    .clone()
    .resize(17, 16, { fit: 'fill' })
    .greyscale()
    .raw()
    .toBuffer()
  const dhash256 = dhash256ToHex(dhash256FromGray(d256, 17, 16))

  const rgb = await src
    .clone()
    .resize(8, 8, { fit: 'fill' })
    .removeAlpha()
    .raw()
    .toBuffer()
  const colorSig = colorSigToHex(rgb)

  // 清晰度：Laplacian 方差
  let sharpness = 0
  try {
    const { data: g, info } = await src
      .clone()
      .resize(256, 256, { fit: 'inside' })
      .greyscale()
      .raw()
      .toBuffer({ resolveWithObject: true })
    const w = info.width
    const h = info.height
    let sum = 0
    let sumSq = 0
    let n = 0
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x
        const lap = 4 * g[i] - g[i - 1] - g[i + 1] - g[i - w] - g[i + w]
        sum += lap
        sumSq += lap * lap
        n++
      }
    }
    if (n > 0) {
      const mean = sum / n
      sharpness = Math.max(0, sumSq / n - mean * mean)
    }
  } catch {
    sharpness = 0
  }
  return { dhash, dhash256, colorSig, sharpness }
}

/** 计算并写回一张照片的 SHA-256 / 感知指纹 / 清晰度；失败返回错误 */
export async function hashPhoto(db: import('better-sqlite3').Database, photoId: number, absPath: string): Promise<HashResult> {
  const sha256 = await sha256File(absPath)
  const { dhash, dhash256, colorSig, sharpness } = await imageHashes(absPath)
  db.prepare(
    `UPDATE photos SET hash_sha256 = ?, dhash = ?, dhash256 = ?, color_sig = ?, sharpness = ?, hash_state = 1, updated_at = ? WHERE id = ?`
  ).run(sha256, dhash, dhash256, colorSig, sharpness, Date.now(), photoId)
  return { sha256, dhash, dhash256, colorSig, sharpness }
}

/** 最佳照片评分：分辨率面积 + 文件大小 + 清晰度 + 收藏/评分加权（越大越值得保留） */
export function bestScore(p: { width: number | null; height: number | null; sizeBytes: number | null; sharpness: number | null; favorite: boolean; rating: number }): number {
  const area = (p.width ?? 0) * (p.height ?? 0)
  const size = p.sizeBytes ?? 0
  const sharp = p.sharpness ?? 0
  return area * 1e-6 + Math.log10(Math.max(1, size)) * 2 + Math.min(sharp / 50, 20) + (p.favorite ? 15 : 0) + p.rating * 3
}
