import path from 'node:path'
import type { OrganizeTemplate } from '../../shared/organize'

export interface TemplateContext {
  takenAt: number | null
  event: string | null
  camera: string | null
  ext: string
  origName: string
  seq: number
}

/** 校验模板/目标根目录的合法性（阻止 .. 逃逸与非法字符） */
export function validateTemplate(tpl: OrganizeTemplate): string[] {
  const errors: string[] = []
  if (!tpl.targetRoot || typeof tpl.targetRoot !== 'string') errors.push('请选择目标根目录')
  else if (!/^([a-zA-Z]:[\\/]|\/|\\\\)/.test(tpl.targetRoot)) errors.push('目标根目录必须是绝对路径')
  for (const [label, s] of [['目录模板', tpl.dirTemplate], ['文件名模板', tpl.fileTemplate]] as const) {
    if (s.includes('..')) errors.push(`${label}不能包含 ".."`)
    if (/[<>"|?*]/.test(s)) errors.push(`${label}不能包含 < > " | ? * 等非法字符`)
  }
  if (!tpl.fileTemplate || !tpl.fileTemplate.trim()) {
    // 允许留空（保持原文件名）
  }
  if (tpl.mode !== 'move' && tpl.mode !== 'copy') errors.push('未知操作模式')
  return errors
}

const PAD = (n: number, w = 2) => String(n).padStart(w, '0')

/** 把模板字符串渲染为路径片段（不处理 {seq}；{seq} 由调用方在目录确定后分配） */
export function renderTemplate(tpl: string, ctx: Omit<TemplateContext, 'seq'>): string {
  const d = ctx.takenAt != null ? new Date(ctx.takenAt * 1000) : null
  const safe = (s: string | null | undefined) => {
    const v = (s ?? '').trim().replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ')
    return v.length > 40 ? v.slice(0, 40) : v
  }
  const map: Record<string, string> = {
    '{year}': d ? String(d.getFullYear()) : '未分类',
    '{month}': d ? PAD(d.getMonth() + 1) : '00',
    '{day}': d ? PAD(d.getDate()) : '00',
    '{yyyy-MM-dd}': d ? `${d.getFullYear()}-${PAD(d.getMonth() + 1)}-${PAD(d.getDate())}` : '未知日期',
    '{HHmmss}': d ? `${PAD(d.getHours())}${PAD(d.getMinutes())}${PAD(d.getSeconds())}` : '000000',
    '{event}': safe(ctx.event) || '',
    '{place}': safe(ctx.event) || '',
    '{camera}': safe(ctx.camera) || '',
    '{ext}': ctx.ext.replace(/^\./, '').toLowerCase(),
    '{orig_name}': safe(ctx.origName) || 'photo'
  }
  let out = tpl
  for (const [k, v] of Object.entries(map)) {
    out = out.split(k).join(v)
  }
  // 清理连续/首尾分隔符
  out = out.replace(/[\\/]+/g, '/')
  out = out.replace(/^\/+|\/+$/g, '')
  return out
}

/** 渲染完整目标相对路径（带 {seq} 替换与扩展名处理） */
export function renderDestination(tpl: OrganizeTemplate, ctx: TemplateContext): string {
  const dir = renderTemplate(tpl.dirTemplate, ctx)
  let file = (tpl.fileTemplate ?? '').trim()
  if (!file) file = ctx.origName
  file = renderTemplate(file, ctx).split('{seq}').join(PAD(ctx.seq, 3))
  // 确保扩展名存在
  if (!/\.[a-zA-Z0-9]+$/.test(file)) file = `${file}.${ctx.ext.replace(/^\./, '').toLowerCase()}`
  const rel = dir ? `${dir}/${file}` : file
  return rel.replace(/\/+/g, '/')
}

/** 冲突时给文件名加 _1/_2... 后缀 */
export function withConflictSuffix(relPath: string, n: number): string {
  const idx = relPath.lastIndexOf('.')
  const slash = relPath.lastIndexOf('/')
  if (idx > slash) return `${relPath.slice(0, idx)}_${n}${relPath.slice(idx)}`
  return `${relPath}_${n}`
}

/** 判断相对路径是否位于 root 之下（用于安全校验，防止清理时越界删除） */
export function isInsideRoot(relOrAbs: string, root: string): boolean {
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '')
  const r = norm(root)
  const abs = norm(relOrAbs)
  const candidate = abs.startsWith('/') || /^[a-zA-Z]:\//.test(abs) ? abs : `${r}/${abs}`
  // 先做词法规范化（折叠 . 与 ..），再判断包含关系
  const lex = path.posix.normalize(candidate).replace(/\/+$/, '')
  return lex === r || lex.startsWith(r + '/')
}
