/** 文件名日期启发式解析：IMG_20240501_183000、2024-05-01 18.30.00、WeChat_20240501183000 等 */
const PATTERNS: RegExp[] = [
  // YYYYMMDD_HHMMSS / YYYYMMDDHHMMSS
  /(?:^|\D)((?:19|20)\d{2})(\d{2})(\d{2})[_\- .]?(\d{2})(\d{2})(\d{2})(?:\D|$)/,
  // YYYYMMDD_HHMM / YYYYMMDDHHMM（12 位，无分隔）
  /(?:^|\D)((?:19|20)\d{2})(\d{2})(\d{2})[_\- .]?(\d{2})(\d{2})(?:\D|$)/,
  // YYYY-MM-DD HH-MM-SS / YYYY-MM-DD_HH-MM-SS / YYYY-MM-DD HH.MM.SS
  /((?:19|20)\d{2})[-.](\d{1,2})[-.](\d{1,2})[ _T.-](\d{1,2})[-.:_](\d{2})[-.:_](\d{2})/,
  // YYYY-MM-DD HH-MM
  /((?:19|20)\d{2})[-.](\d{1,2})[-.](\d{1,2})[ _T.-](\d{1,2})[-.:_](\d{2})/,
  // YYYYMMDD（仅日期）
  /(?:^|\D)((?:19|20)\d{2})(\d{2})(\d{2})(?:\D|$)/,
  // YYYY-MM-DD
  /((?:19|20)\d{2})[-.](\d{1,2})[-.](\d{1,2})(?:\D|$)/
]

export function parseDateFromName(fileName: string): number | null {
  const base = fileName.replace(/\.[^.]+$/, '')
  for (const re of PATTERNS) {
    const m = re.exec(base)
    if (!m) continue
    const y = Number(m[1])
    const mo = Number(m[2])
    const d = Number(m[3])
    const hh = m[4] != null ? Number(m[4]) : 0
    const mm = m[5] != null ? Number(m[5]) : 0
    const ss = m[6] != null ? Number(m[6]) : 0
    if (mo < 1 || mo > 12 || d < 1 || d > 31 || hh > 23 || mm > 59 || ss > 59) continue
    const dt = new Date(y, mo - 1, d, hh, mm, ss)
    if (Number.isNaN(dt.getTime())) continue
    // 回读校验，避免 2024-02-31 这类非法日期
    if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) continue
    return Math.floor(dt.getTime() / 1000)
  }
  return null
}
