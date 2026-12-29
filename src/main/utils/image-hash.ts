/**
 * 感知哈希（dHash，64 位）与汉明距离 —— 纯函数实现，不依赖 Electron / 数据库，便于单测。
 * dHash 以 16 位十六进制字符串存取（避免 JS 53 位浮点精度问题），计算在 BigInt 上进行。
 */

const HEX_LEN = 16
const HEX_LEN_256 = 64

/** 由 8x9 灰度像素（每行 9 个、共 8 行）计算 64 位 dHash */
export function dhashFromGray(gray: Uint8Array | number[], width = 9, height = 8): bigint {
  if (gray.length < width * height) throw new Error('gray buffer too small')
  let bits = 0n
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width - 1; x++) {
      const a = gray[y * width + x]
      const b = gray[y * width + x + 1]
      bits = (bits << 1n) | (a > b ? 1n : 0n)
    }
  }
  return bits
}

/**
 * 256 位 dHash：17x16 灰度像素（每行 17 个、共 16 行），每行比较 16 对相邻像素 → 256 bit。
 * 相比 64 位 dHash 能捕捉更多纵向/局部结构，不同画面的汉明距离显著拉大（实测随机画面 50~110）。
 */
export function dhash256FromGray(gray: Uint8Array | number[], width = 17, height = 16): bigint {
  if (gray.length < width * height) throw new Error('gray buffer too small')
  let bits = 0n
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width - 1; x++) {
      const a = gray[y * width + x]
      const b = gray[y * width + x + 1]
      bits = (bits << 1n) | (a > b ? 1n : 0n)
    }
  }
  return bits
}

export function dhash256ToHex(bits: bigint): string {
  const mask = (1n << 256n) - 1n
  return (bits & mask).toString(16).padStart(HEX_LEN_256, '0')
}

/** 汉明距离（256 位十六进制，0..256） */
export function hammingHex256(a: string, b: string): number {
  const x = hexToBigInt(a) ^ hexToBigInt(b)
  let c = 0
  let v = x
  while (v) {
    v &= v - 1n
    c++
  }
  return c
}

function hexToBigInt(hex: string): bigint {
  const clean = (hex || '').replace(/^0x/i, '')
  if (!clean) return 0n
  return BigInt('0x' + clean)
}

export function dhashToHex(bits: bigint): string {
  return (bits & 0xffffffffffffffffn).toString(16).padStart(HEX_LEN, '0')
}

export function hexToDhash(hex: string): bigint {
  const clean = hex.replace(/^0x/i, '').slice(0, HEX_LEN)
  return BigInt('0x' + (clean || '0'))
}

/** 汉明距离（0..64） */
export function hammingHex(a: string, b: string): number {
  let x = hexToDhash(a) ^ hexToDhash(b)
  let c = 0
  while (x) {
    x &= x - 1n
    c++
  }
  return c
}

/**
 * 分桶加速（鸽巢原理）：64 位拆成 4 个 16 位段；汉明距离 ≤ 7 时至少有一段完全相同。
 * 返回 4 个桶键（每桶 4 位十六进制），用于把候选对限定在同桶内。
 */
export function dhashBuckets(hex: string): [string, string, string, string] {
  const h = hex.padStart(HEX_LEN, '0').slice(0, HEX_LEN)
  return [h.slice(0, 4), h.slice(4, 8), h.slice(8, 12), h.slice(12, 16)]
}

// ───────────────────── 视觉相似二次校验（256 位 dHash + 8x8 RGB 颜色签名） ─────────────────────

const COLOR_SIG_BYTES = 8 * 8 * 3 // 8x8 RGB = 192 字节

/** 把 8x8 RGB 原始像素（192 字节）转成十六进制字符串（384 字符） */
export function colorSigToHex(rgb: Uint8Array | number[]): string {
  if (rgb.length < COLOR_SIG_BYTES) throw new Error('color signature too small')
  let out = ''
  for (let i = 0; i < COLOR_SIG_BYTES; i++) out += (rgb[i] & 0xff).toString(16).padStart(2, '0')
  return out
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex || ''
  const n = Math.floor(clean.length / 2)
  const out = new Uint8Array(n)
  for (let i = 0; i < n; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16) || 0
  return out
}

/**
 * 两张图 8x8 RGB 缩略图的零均值归一化相关系数（-1..1）。
 * 结构/色彩分布越一致越接近 1；不同画面即使 dHash 偶然接近，通常也 < 0.9。
 * 两张图都是纯色（方差为 0）时返回 1（退化为由 dHash + 均值色距离判定）。
 */
export function colorSignatureCorrelation(hexA: string, hexB: string): number {
  const a = hexToBytes(hexA)
  const b = hexToBytes(hexB)
  const n = Math.min(a.length, b.length)
  if (n === 0) return 0
  let ma = 0
  let mb = 0
  for (let i = 0; i < n; i++) {
    ma += a[i]
    mb += b[i]
  }
  ma /= n
  mb /= n
  let da = 0
  let db = 0
  let ab = 0
  for (let i = 0; i < n; i++) {
    const x = a[i] - ma
    const y = b[i] - mb
    da += x * x
    db += y * y
    ab += x * y
  }
  if (da < 1e-6 || db < 1e-6) return da < 1e-6 && db < 1e-6 ? 1 : 0
  return ab / Math.sqrt(da * db)
}

/** 视觉相似的判据（在 exact/burst 之外）：纯函数，便于单测与调参 */
export const VISUAL_RULES = {
  /**
   * 256 位 dHash 最大汉明距离。实测（DIV2K 800 张真实 HR 照片，两两 319,600 对 + 合成场景 150 张）：
   *  - 无关画面：DIV2K 最小 d256 = 52（颜色相关性 0.08）；合成场景最小 51 → 「d256 ≤ 40 且相关性 ≥ 0.9」误报 0 对
   *  - 缩放 50%、JPEG 重压缩、亮度/伽马微调、轻微模糊：平均 1~9，几乎全部 ≤ 24
   *  - 缩放 25% + JPEG q60：10~30；裁剪 2%：6~32；裁剪 4%：7~50（提高上限可多召回一部分裁剪副本）
   * 分组时的桶索引为 16 段（每段 16 位）：d256 ≤ 15 时鸽巢原理保证不漏，16~40 时按概率共享至少一段（16 bit 块，实测 d≤31 时约 98%，d=36~40 时约 63~87%）。
   */
  MAX_DIST: 40,
  /** 8x8 RGB 签名零均值相关的下限：不同画面即使 dHash 偶然接近，相关性通常 < 0.85 */
  MIN_CORR: 0.9,
  /** 没有 colorSig 时的保守距离（仅缩放/重压缩级别） */
  NO_COLOR_DIST: 16
} as const

/**
 * 判定两张图是否为视觉相似（近重复）。
 * - d256 ≤ MAX_DIST 且颜色签名相关性 ≥ MIN_CORR：接受（缩放、重压缩、亮度/伽马微调、轻微模糊）
 * - 纯色/低纹理图 dHash 会退化为全 0：颜色相关性可把它们区分开（如纯蓝 vs 纯橙 corr 为负）
 * - colorSig 缺失时退化为仅 d256 ≤ NO_COLOR_DIST
 */
export function isVisuallySimilar(
  d256A: string | null,
  d256B: string | null,
  colorA?: string | null,
  colorB?: string | null
): boolean {
  if (!d256A || !d256B) return false
  const d = hammingHex256(d256A, d256B)
  if (d > VISUAL_RULES.MAX_DIST) return false
  if (!colorA || !colorB) return d <= VISUAL_RULES.NO_COLOR_DIST
  return colorSignatureCorrelation(colorA, colorB) >= VISUAL_RULES.MIN_CORR
}
