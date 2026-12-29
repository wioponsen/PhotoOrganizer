import { describe, expect, it } from 'vitest'
import { dhashBuckets } from '../src/main/utils/image-hash'
import { nms } from '../src/main/services/face-pipeline'
import { LABEL_PROMPTS } from '../src/main/services/ai-labels'
import { cosine } from '../src/main/services/clip-model'

describe('AI 词表与向量工具', () => {
  it('标签词表非空、无重复、字段完整', () => {
    expect(LABEL_PROMPTS.length).toBeGreaterThan(50)
    const names = new Set(LABEL_PROMPTS.map((l) => l.name))
    expect(names.size).toBe(LABEL_PROMPTS.length)
    for (const l of LABEL_PROMPTS) {
      expect(l.name.length).toBeGreaterThan(0)
      // Chinese-CLIP 中文文本塔：prompt 为中文（含 CJK 字符）
      expect(l.prompt).toMatch(/[\u3400-\u9fff]/)
    }
  })
  it('余弦相似度与向量维度', () => {
    const a = new Float32Array([1, 0, 0])
    const b = new Float32Array([1, 0, 0])
    const c = new Float32Array([0, 1, 0])
    expect(cosine(a, b)).toBeCloseTo(1)
    expect(cosine(a, c)).toBeCloseTo(0)
  })
})

describe('人脸检测后处理（NMS）', () => {
  it('NMS 抑制重叠框、保留高分框', () => {
    const boxes = [
      { x: 0, y: 0, w: 100, h: 100, score: 0.9 },
      { x: 5, y: 5, w: 100, h: 100, score: 0.8 },
      { x: 200, y: 200, w: 100, h: 100, score: 0.7 }
    ]
    const kept = nms(boxes)
    expect(kept.length).toBe(2)
    expect(kept[0].score).toBe(0.9)
    expect(kept.some((b) => b.score === 0.7)).toBe(true)
  })
  it('dhashBuckets 与分桶定义一致', () => {
    expect(dhashBuckets('0123456789abcdef')).toEqual(['0123', '4567', '89ab', 'cdef'])
  })
})

describe('语义搜索 / 自动标签可调参数（SemanticConfig）', () => {
  it('默认值、持久化、范围夹取、自定义词表与恢复内置词表', async () => {
    const fs = await import('node:fs')
    const os = await import('node:os')
    const path = await import('node:path')
    const { openDatabase } = await import('../src/main/db/database')
    const { SettingsRepo } = await import('../src/main/db/repos/settings')
    const { TasksRepo } = await import('../src/main/db/repos/tasks')
    const { AiService } = await import('../src/main/services/ai-service')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'photoorg-m4-'))
    const db = openDatabase(path.join(dir, 'library.db'))
    const settings = new SettingsRepo(db)
    const ai = new AiService(db, path.join(dir, 'models'), new TasksRepo(db), () => {}, settings)

    const def = ai.getSemanticConfig()
    expect(def.labelThreshold).toBeCloseTo(0.4)
    expect(def.maxLabelsPerPhoto).toBe(6)
    expect(def.searchLimit).toBe(120)
    expect(def.personSearchLabels.length).toBeGreaterThan(0)
    expect(def.petSearchLabels).toContain('猫')
    expect(def.labels.length).toBe(LABEL_PROMPTS.length)
    expect(def.customLabels).toBe(false)

    // 部分更新 + 越界夹取
    const saved = ai.setSemanticConfig({ labelThreshold: 0.55, maxLabelsPerPhoto: 99, searchLimit: 1 })
    expect(saved.labelThreshold).toBeCloseTo(0.55)
    expect(saved.maxLabelsPerPhoto).toBe(30) // 夹到上限
    expect(saved.searchLimit).toBe(10) // 夹到下限
    // 持久化（新的 AiService 实例读回同样设置）
    const again = new AiService(db, path.join(dir, 'models'), new TasksRepo(db), () => {}, settings)
    expect(again.getSemanticConfig().labelThreshold).toBeCloseTo(0.55)
    expect(again.getSemanticConfig().maxLabelsPerPhoto).toBe(30)

    // 默认搜索标签可增删；空列表回落到默认
    const s2 = ai.setSemanticConfig({ personSearchLabels: ['人像', '合影', ' 人像 ', ''] })
    expect(s2.personSearchLabels).toEqual(['人像', '合影'])
    expect(ai.setSemanticConfig({ personSearchLabels: [] }).personSearchLabels.length).toBeGreaterThan(0)

    // 自定义词表（去重）与恢复内置词表
    const s3 = ai.setSemanticConfig({ labels: [{ name: '自定义A', prompt: '自定义A' }, { name: '自定义A', prompt: '重复' }, { name: '自定义B', prompt: '提示B' }] })
    expect(s3.customLabels).toBe(true)
    expect(s3.labels.map((l) => l.name)).toEqual(['自定义A', '自定义B'])
    expect(s3.labels[1]?.prompt).toBe('提示B')
    const s4 = ai.setSemanticConfig({ customLabels: false })
    expect(s4.customLabels).toBe(false)
    expect(s4.labels.length).toBe(LABEL_PROMPTS.length)
    expect(s4.labelThreshold).toBeCloseTo(0.55) // 其余参数保留
    db.close()
  })

  it('pickSemanticHits 按可配置阈值/容差/保底参数截断', async () => {
    const { pickSemanticHits } = await import('../src/main/services/ai-service')
    const scored = [
      { id: 1, score: 0.5 },
      { id: 2, score: 0.45 },
      { id: 3, score: 0.41 },
      { id: 4, score: 0.38 },
      { id: 5, score: 0.3 }
    ]
    const def = pickSemanticHits(scored, 100)
    // 默认：cutoff = max(0.4, 0.5-0.045)=0.455，但前 3 张且 >=0.36 的保底保留 → 1、2、3
    expect(def.map((x) => x.id)).toEqual([1, 2, 3])
    // 调低绝对下限、加大容差 → 更多结果
    const loose = pickSemanticHits(scored, 100, { minScore: 0.3, topMargin: 0.2, fallbackTopN: 0, fallbackMinScore: 0.36 })
    expect(loose.map((x) => x.id)).toEqual([1, 2, 3, 4, 5])
    // 保底前 N 张：即使都在 cutoff 以下，只要 >= fallbackMinScore 也保留
    const fb = pickSemanticHits(scored, 100, { minScore: 0.9, topMargin: 0.0, fallbackTopN: 2, fallbackMinScore: 0.36 })
    expect(fb.map((x) => x.id)).toEqual([1, 2])
    // limit 截断
    expect(pickSemanticHits(scored, 2, { minScore: 0.3, topMargin: 0.5, fallbackTopN: 0, fallbackMinScore: 0.36 }).length).toBe(2)
  })
})
