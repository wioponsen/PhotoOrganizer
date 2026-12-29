export type RuleOperator =
  | 'eq'
  | 'ne'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'between'
  | 'in'
  | 'contains'

export type RuleField =
  | 'rating'
  | 'favorite'
  | 'sourceId'
  | 'takenAt'
  | 'source'
  | 'cameraModel'
  | 'fileExt'
  | 'width'
  | 'height'
  | 'ext'
  | 'hasExif'
  | 'hasGps'
  | 'tag'
  | 'album'
  | 'text'

export interface RuleCondition {
  field: RuleField
  op: RuleOperator
  value?: unknown
}

export interface RuleGroup {
  and?: Array<RuleCondition | RuleGroup>
  or?: Array<RuleCondition | RuleGroup>
}

export type SmartAlbumRule = RuleGroup

export type RuleError = { path: string; message: string }

export interface ValidateResult {
  valid: boolean
  errors: RuleError[]
}

const OPS: RuleOperator[] = ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'between', 'in', 'contains']
const FIELDS: RuleField[] = [
  'rating', 'favorite', 'sourceId', 'takenAt', 'source', 'cameraModel', 'fileExt',
  'width', 'height', 'ext', 'hasExif', 'hasGps', 'tag', 'album', 'text'
]
const NUMERIC_FIELDS = new Set<RuleField>(['rating', 'sourceId', 'takenAt', 'width', 'height'])
const BOOL_FIELDS = new Set<RuleField>(['favorite', 'hasExif', 'hasGps'])

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

export function validateRule(rule: unknown, path = 'rule'): ValidateResult {
  const errors: RuleError[] = []
  const walk = (node: unknown, p: string, depth: number): void => {
    if (depth > 8) {
      errors.push({ path: p, message: '规则嵌套过深' })
      return
    }
    if (!isObject(node)) {
      errors.push({ path: p, message: '规则节点必须是对象' })
      return
    }
    const hasAnd = 'and' in node
    const hasOr = 'or' in node
    if (hasAnd && hasOr) {
      errors.push({ path: p, message: '同一节点不能同时包含 and 与 or' })
      return
    }
    if (hasAnd || hasOr) {
      const list = (hasAnd ? node.and : node.or) as unknown
      if (!Array.isArray(list) || list.length === 0) {
        errors.push({ path: p, message: `${hasAnd ? 'and' : 'or'} 必须是非空数组` })
        return
      }
      list.forEach((child, i) => walk(child, `${p}.${hasAnd ? 'and' : 'or'}[${i}]`, depth + 1))
      return
    }
    // 叶子条件
    const field = node.field
    const op = node.op
    if (typeof field !== 'string' || !FIELDS.includes(field as RuleField)) {
      errors.push({ path: p, message: `未知字段：${String(field)}` })
      return
    }
    if (typeof op !== 'string' || !OPS.includes(op as RuleOperator)) {
      errors.push({ path: p, message: `未知操作符：${String(op)}` })
      return
    }
    const val = node.value
    if (NUMERIC_FIELDS.has(field as RuleField)) {
      if (op === 'between') {
        if (!Array.isArray(val) || val.length !== 2 || !val.every((v) => typeof v === 'number' && Number.isFinite(v))) {
          errors.push({ path: p, message: 'between 需要两个数字' })
        }
      } else if (op === 'in') {
        if (!Array.isArray(val) || val.length === 0 || !val.every((v) => typeof v === 'number' && Number.isFinite(v))) {
          errors.push({ path: p, message: 'in 需要数字数组' })
        }
      } else if (typeof val !== 'number' || !Number.isFinite(val)) {
        errors.push({ path: p, message: '值必须是数字' })
      }
    } else if (BOOL_FIELDS.has(field as RuleField)) {
      if (typeof val !== 'boolean') errors.push({ path: p, message: '值必须是布尔值' })
    } else if (op === 'in' || op === 'between') {
      if (!Array.isArray(val) || val.length === 0) errors.push({ path: p, message: `${op} 需要数组` })
    } else if (typeof val !== 'string' && !(op === 'contains' && Array.isArray(val))) {
      errors.push({ path: p, message: '值必须是字符串' })
    }
  }
  walk(rule, path, 0)
  return { valid: errors.length === 0, errors }
}

export interface CompiledRule {
  where: string
  params: unknown[]
}

/**
 * 把规则编译为 SQL WHERE 片段（针对 photos 表，别名 p）。
 * 所有值都走参数绑定；字段与操作符走白名单，不拼接用户输入。
 * 无有效条件时返回空 where（匹配全部未缺失照片）。
 */
export function compileRule(rule: SmartAlbumRule | null | undefined): CompiledRule {
  if (!rule || typeof rule !== 'object') return { where: '', params: [] }
  if (!validateRule(rule).valid) return { where: '', params: [] }
  const params: unknown[] = []
  const sql = compileNode(rule as RuleGroup, params)
  return { where: sql, params }
}

function compileNode(node: RuleGroup | RuleCondition, params: unknown[]): string {
  if ('and' in node && Array.isArray(node.and) && node.and.length) {
    return '(' + node.and.map((c) => compileNode(c, params)).join(' AND ') + ')'
  }
  if ('or' in node && Array.isArray(node.or) && node.or.length) {
    return '(' + node.or.map((c) => compileNode(c, params)).join(' OR ') + ')'
  }
  return compileLeaf(node as RuleCondition, params)
}

function compileLeaf(c: RuleCondition, params: unknown[]): string {
  const { field, op, value } = c
  switch (field) {
    case 'rating':
    case 'width':
    case 'height':
    case 'sourceId':
    case 'takenAt': {
      const col = field === 'sourceId' ? 'p.source_id' : field === 'takenAt' ? 'p.taken_at' : `p.${field}`
      return compare(col, op, value, params)
    }
    case 'favorite':
    case 'hasExif':
    case 'hasGps': {
      const col = field === 'favorite' ? 'p.favorite' : field === 'hasExif' ? 'p.has_exif' : 'p.gps_lat'
      if (field === 'hasGps') {
        return value ? 'p.gps_lat IS NOT NULL' : 'p.gps_lat IS NULL'
      }
      return `${col} = ${value ? 1 : 0}`
    }
    case 'source':
      return compare('s.path', op, value, params)
    case 'cameraModel':
      return compare('p.camera_model', op, value, params)
    case 'fileExt':
    case 'ext':
      return compare('p.ext', op, value, params)
    case 'tag': {
      const v = typeof value === 'string' ? value : ''
      params.push(v)
      return `EXISTS (SELECT 1 FROM photo_tags pt JOIN tags t ON t.id = pt.tag_id WHERE pt.photo_id = p.id AND t.name = ?)`
    }
    case 'album': {
      const v = typeof value === 'number' ? value : Number(value)
      params.push(v)
      return `EXISTS (SELECT 1 FROM album_photos ap WHERE ap.photo_id = p.id AND ap.album_id = ?)`
    }
    case 'text': {
      const v = String(value ?? '').trim()
      if (!v) return '1 = 1'
      const like = `%${escapeLike(v)}%`
      // 两个占位符要各压入一个参数（之前只 push 一次，导致 SQLite 报 Too few parameter values）
      params.push(like, like)
      return `(p.file_name LIKE ? ESCAPE '\\' OR p.camera_model LIKE ? ESCAPE '\\')`
    }
    default:
      return '1 = 1'
  }
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (m) => '\\' + m)
}

function compare(col: string, op: RuleOperator, value: unknown, params: unknown[]): string {
  switch (op) {
    case 'eq':
      params.push(value)
      return `${col} = ?`
    case 'ne':
      params.push(value)
      return `${col} != ?`
    case 'gt':
      params.push(value)
      return `${col} > ?`
    case 'gte':
      params.push(value)
      return `${col} >= ?`
    case 'lt':
      params.push(value)
      return `${col} < ?`
    case 'lte':
      params.push(value)
      return `${col} <= ?`
    case 'between': {
      const arr = Array.isArray(value) ? value : [0, 0]
      params.push(arr[0], arr[1])
      return `${col} BETWEEN ? AND ?`
    }
    case 'in': {
      const arr = Array.isArray(value) ? value : [value]
      if (arr.length === 0) return '0 = 1'
      params.push(...arr)
      return `${col} IN (${arr.map(() => '?').join(', ')})`
    }
    case 'contains': {
      if (Array.isArray(value)) return '0 = 1'
      params.push(`%${escapeLike(String(value ?? ''))}%`)
      return `${col} LIKE ? ESCAPE '\\'`
    }
    default:
      return '1 = 1'
  }
}

/** 返回规则的简要中文描述，用于相册卡片展示 */
export function describeRule(rule: SmartAlbumRule | null | undefined): string {
  if (!rule) return ''
  const parts: string[] = []
  const labelOf = (c: RuleCondition): string => {
    const v = Array.isArray(c.value) ? c.value.join('~') : String(c.value ?? '')
    const opText: Record<RuleOperator, string> = {
      eq: '=', ne: '≠', gt: '>', gte: '≥', lt: '<', lte: '≤', between: '介于', in: '属于', contains: '包含'
    }
    const fieldText: Record<string, string> = {
      rating: '评分', favorite: '收藏', sourceId: '来源ID', takenAt: '拍摄时间', source: '来源路径',
      cameraModel: '相机', fileExt: '扩展名', ext: '扩展名', width: '宽度', height: '高度',
      hasExif: '有EXIF', hasGps: '有位置', tag: '标签', album: '相册', text: '名称'
    }
    return `${fieldText[c.field] ?? c.field}${opText[c.op] ?? c.op}${v}`
  }
  for (const node of rule.and ?? []) {
    parts.push('and' in node ? `(${describeRule(node)})` : labelOf(node as RuleCondition))
  }
  for (const node of rule.or ?? []) {
    parts.push('or' in node ? `(${describeRule(node)})` : labelOf(node as RuleCondition))
  }
  const joiner = rule.and ? ' 且 ' : ' 或 '
  return parts.join(joiner)
}
