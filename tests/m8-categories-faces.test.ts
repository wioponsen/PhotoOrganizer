import { describe, expect, it } from 'vitest'
import { LABEL_PROMPTS } from '../src/main/services/ai-labels'
import { PET_SEMANTIC_QUERIES } from '../src/main/services/ai-service'
import { cosine } from '../src/main/services/clip-model'
import { clusterItems, dbscanCosine, FACE_CLUSTER_EPS, FACE_CLUSTER_MIN_PTS } from '../src/main/services/face-service'
import { ARCFACE_TEMPLATE, l2normalize, solveSimilarity, warpFaceTo112 } from '../src/main/services/face-pipeline'
import { BertWordPieceTokenizer } from '../src/main/services/bert-tokenizer'
import { openDatabase, getSchemaVersion } from '../src/main/db/database'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadModelSpec, SEMANTIC_MODEL_ID } from '../src/main/services/model-manager'

/** 用固定随机种子生成 n 维单位向量，便于构造可重复的嵌入 */
function vec(seed: number, dim = 128): Float32Array {
  let s = seed * 9301 + 49297
  const v = new Float32Array(dim)
  for (let i = 0; i < dim; i++) {
    s = (s * 9301 + 49297) % 233280
    v[i] = s / 233280 - 0.5
  }
  return l2normalize(v)
}

describe('AI 标签词表（Chinese-CLIP 中文零样本）', () => {
  it('AI 标签词表：中文 prompt 与名称一致、无重复、约 100 个', () => {
    expect(LABEL_PROMPTS.length).toBeGreaterThan(50)
    const names = new Set(LABEL_PROMPTS.map((l) => l.name))
    expect(names.size).toBe(LABEL_PROMPTS.length)
    for (const l of LABEL_PROMPTS) {
      expect(l.prompt).toBe(l.name)
      expect(/[\u3400-\u9fff]/.test(l.name)).toBe(true)
    }
    for (const n of ['海滩', '日落', '猫', '狗', '文档', '人像', '汽车', '花']) expect(names.has(n)).toBe(true)
  })
})

describe('人脸聚类（DBSCAN 余弦）与人脸对齐', () => {
  it('同人（相似度高）成簇，零散脸为噪声，minPts=2 时单张脸不建人物', () => {
    // 簇 A：seed 1 及其轻微扰动（与 seed 1 余弦 ~0.98）；簇 B：seed 2 及其扰动；噪声：seed 99
    const a = vec(1)
    const a1 = l2normalize(Float32Array.from(a, (v, i) => v + (i % 7 === 0 ? 0.01 : 0)))
    const a2 = l2normalize(Float32Array.from(a, (v, i) => v + (i % 5 === 0 ? -0.012 : 0)))
    const b = vec(2)
    const b1 = l2normalize(Float32Array.from(b, (v, i) => v + (i % 3 === 0 ? 0.01 : 0)))
    const noise = vec(99)
    const embs = [a, a1, a2, b, b1, noise]
    const labels = dbscanCosine(embs, FACE_CLUSTER_EPS, FACE_CLUSTER_MIN_PTS)
    expect(labels[0]).toBe(labels[1])
    expect(labels[0]).toBe(labels[2])
    expect(labels[3]).toBe(labels[4])
    expect(labels[0]).not.toBe(labels[3])
    expect(labels[5]).toBe(-1)
    expect(labels.filter((l) => l >= 0).length).toBe(5)
    // 单张孤立脸 minPts=2 → 噪声
    expect(dbscanCosine([vec(7)], 0.5, 2)).toEqual([-1])
    // 全部噪声
    expect(dbscanCosine([vec(11), vec(12), vec(13)], 0.999, 2)).toEqual([-1, -1, -1])
  })

  it('DBSCAN 不受输入顺序影响（同一批向量打乱后簇划分一致）', () => {
    const a = vec(1)
    const b = vec(2)
    const embs = [
      a,
      l2normalize(Float32Array.from(a, (v, i) => v + (i % 7 === 0 ? 0.01 : 0))),
      b,
      l2normalize(Float32Array.from(b, (v, i) => v + (i % 5 === 0 ? 0.01 : 0))),
      vec(50)
    ]
    const l1 = dbscanCosine(embs, FACE_CLUSTER_EPS, FACE_CLUSTER_MIN_PTS)
    const order = [4, 2, 0, 3, 1]
    const l2 = dbscanCosine(order.map((i) => embs[i]), FACE_CLUSTER_EPS, FACE_CLUSTER_MIN_PTS)
    // 同簇关系一致
    const same = (labels: number[], i: number, j: number) => labels[i] >= 0 && labels[i] === labels[j]
    for (let i = 0; i < embs.length; i++) {
      for (let j = 0; j < embs.length; j++) {
        const i2 = order.indexOf(i)
        const j2 = order.indexOf(j)
        expect(same(l2, i2, j2)).toBe(same(l1, i, j))
      }
    }
  })

  it('solveSimilarity：模板点对自身变换应为恒等；平移缩放后能正确还原', () => {
    const dst = ARCFACE_TEMPLATE
    const id = solveSimilarity(dst, dst)
    expect(id.a).toBeCloseTo(1, 6)
    expect(id.b).toBeCloseTo(0, 6)
    expect(id.tx).toBeCloseTo(0, 6)
    expect(id.ty).toBeCloseTo(0, 6)
    // 构造 src = 0.5 * dst + (10, 20)（放大 2 倍 + 平移）
    const src = dst.map(([x, y]) => [0.5 * x + 10, 0.5 * y + 20])
    const M = solveSimilarity(src, dst)
    expect(M.a).toBeCloseTo(2, 5)
    expect(M.b).toBeCloseTo(0, 5)
    // 验证 dst = M(src)（使用复形式 x' = a*x - b*y + tx）
    for (let k = 0; k < dst.length; k++) {
      expect(M.a * src[k][0] - M.b * src[k][1] + M.tx).toBeCloseTo(dst[k][0], 4)
      expect(M.b * src[k][0] + M.a * src[k][1] + M.ty).toBeCloseTo(dst[k][1], 4)
    }
  })

  it('l2normalize 与 cosine 一致（单位向量余弦=点积）', () => {
    const v = vec(3)
    let n = 0
    for (let i = 0; i < v.length; i++) n += v[i] * v[i]
    expect(Math.sqrt(n)).toBeCloseTo(1, 5)
    expect(cosine(v, v)).toBeCloseTo(1, 5)
  })
})

describe('BERT WordPiece 分词器（Chinese-CLIP 文本塔）', () => {
  const vocab = ['[PAD]', '[UNK]', '[CLS]', '[SEP]', '的', '猫', '狗', '海', '星', '天空', 'hello', 'world', '.', ',', '##s']
  const tok = new BertWordPieceTokenizer(vocab.join('\n'), 12)

  it('中文逐字切分，[CLS]/[SEP] 与 PAD 对齐到 maxLen', () => {
    // tokenize 返回内容 token（不含 [CLS]/[SEP]）；encode 负责加首尾并 pad
    expect(tok.tokenize('海星')).toEqual(['海', '星'])
    const enc = tok.encode('海星')
    expect(enc.inputIds.length).toBe(12)
    expect(enc.attentionMask.length).toBe(12)
    expect(Array.from(enc.inputIds.slice(0, 4))).toEqual([2n, 7n, 8n, 3n])
    expect(Array.from(enc.inputIds.slice(4))).toEqual(new Array(8).fill(0n))
    expect(Array.from(enc.attentionMask.slice(0, 4))).toEqual([1n, 1n, 1n, 1n])
    expect(Array.from(enc.attentionMask.slice(4))).toEqual(new Array(8).fill(0n))
  })

  it('英文小写化 + WordPiece 续接子词；未知字符用 [UNK]', () => {
    expect(tok.tokenize('Hello worlds.')).toEqual(['hello', 'world', '##s', '.'])
    expect(tok.tokenize('猫狗')).toEqual(['猫', '狗'])
    expect(tok.tokenize('猫@狗')).toEqual(['猫', '[UNK]', '狗'])
  })

  it('超长文本截断到 maxLen-2 个 token', () => {
    const long = '猫'.repeat(30)
    // encode 的结果固定为 maxLen：首个 [CLS]、末个 [SEP]、中间 maxLen-2 个内容 token
    const enc = tok.encode(long)
    expect(enc.inputIds.length).toBe(12)
    expect(enc.inputIds[0]).toBe(2n)
    expect(enc.inputIds[11]).toBe(3n)
    expect(Array.from(enc.attentionMask)).toEqual(new Array(12).fill(1n))
  })
})

describe('迁移 0006 与模型清单', () => {
  it('新鲜数据库升级到版本 12，包含 groups / pets / group_templates 表', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'photoorg-m8-'))
    const db = openDatabase(path.join(dir, 'library.db'))
    expect(getSchemaVersion(db)).toBe(12)
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name)
    expect(tables).toContain('groups')
    expect(tables).toContain('pets')
    expect(tables).toContain('group_templates')
    // 0012：已废弃表被清理
    expect(tables).not.toContain('photo_categories')
    expect(tables).not.toContain('people')
    db.close()
  })

  it('模型清单包含 Chinese-CLIP、SCRFD、ArcFace、RF-DETR Nano、DINOv2，且文件/版本齐全', () => {
    const sem = loadModelSpec(SEMANTIC_MODEL_ID)
    expect(sem.id).toBe('chinese-clip-vit-b16')
    expect(sem.version).toBe('chinese-clip-vit-b16-q8-v1')
    expect(sem.dim).toBe(512)
    expect(sem.files.model.file).toBe('model_quantized.onnx')
    expect(sem.files.vocab.file).toBe('vocab.txt')
    expect(sem.files.model.size).toBeGreaterThan(50_000_000)
    const det = loadModelSpec('face-scrfd')
    const emb = loadModelSpec('face-arcface-r50')
    expect(det.version).toBe('scrfd-10g-v1')
    expect(emb.version).toBe('arcface-w600k-r50-v1')
    expect(emb.dim).toBe(512)
    expect(det.files.model.file).toBe('det_10g.onnx')
    expect(emb.files.model.file).toBe('w600k_r50.onnx')
    const petDet = loadModelSpec('pet-detect-rfdetr-nano')
    const petReid = loadModelSpec('pet-reid-dinov2')
    expect(petDet.files.model.file).toBe('model_fp16.onnx')
    expect(petDet.version).toBe('rfdetr-nano-v1')
    expect((petDet.license ?? '').includes('Apache-2.0')).toBe(true)
    expect(petReid.dim).toBe(384)
    expect(petReid.files.model.file).toBe('model_fp16.onnx')
  })
})

describe('宠物语义类别候选（M11：语义筛选后再识别，避免全库遍历）', () => {
  it('常见动物/宠物类别查询词覆盖 11 类且无重复，含猫狗鸟等', () => {
    expect(PET_SEMANTIC_QUERIES.length >= 11).toBe(true)
    expect(new Set(PET_SEMANTIC_QUERIES).size).toBe(PET_SEMANTIC_QUERIES.length)
    for (const q of ['宠物', '猫', '狗', '鸟', '马', '羊', '牛', '大象', '熊', '斑马', '长颈鹿']) {
      expect(PET_SEMANTIC_QUERIES.includes(q)).toBe(true)
    }
  })
})

describe('人脸/人物分组：单张人脸也成组（M11 用户反馈）', () => {
  it('clusterItems：同一人的多张脸聚为一组，孤立/单张人脸也各自单独成组', () => {
    const a = vec(1)
    const a1 = l2normalize(Float32Array.from(a, (v, i) => v + (i % 7 === 0 ? 0.01 : 0)))
    const b = vec(2)
    const c = vec(3)
    const items = [
      { id: 1, groupId: null, emb: a },
      { id: 2, groupId: null, emb: a1 },
      { id: 3, groupId: null, emb: b },
      { id: 4, groupId: null, emb: c }
    ]
    const { newGroups } = clusterItems(items, { eps: FACE_CLUSTER_EPS, minPts: FACE_CLUSTER_MIN_PTS })
    // 4 张脸 → 3 个新组：{1}、{2,3}、{4} 或按 DBSCAN 顺序等价的分组；按成员集合断言
    expect(newGroups.length).toBe(3)
    const groupOf = (id: number): number => newGroups.findIndex((g) => g.members.includes(id))
    expect(groupOf(1)).toBeGreaterThanOrEqual(0)
    expect(groupOf(1)).toBe(groupOf(2))
    expect(groupOf(3) !== groupOf(1)).toBe(true)
    expect(groupOf(4) !== groupOf(1)).toBe(true)
    expect(groupOf(3) !== groupOf(4)).toBe(true)
    for (const it of items) expect(groupOf(it.id)).toBeGreaterThanOrEqual(0)
  })
})

describe('人脸对齐 warpFaceTo112（M12：修正逆变换方向）', () => {
  it('模板关键点位置应映射回源图中对应的人脸关键点像素', () => {
    const W = 200
    const H = 120
    const rgb = new Uint8Array(W * H * 3)
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 3
        rgb[i] = Math.round((x / W) * 255)
        rgb[i + 1] = Math.round((y / H) * 255)
        rgb[i + 2] = 128
      }
    }
    const lm = [50, 40, 80, 42, 65, 60, 52, 80, 78, 82]
    const out = warpFaceTo112(rgb, W, H, lm)
    for (let k = 0; k < 5; k++) {
      const u = Math.round(ARCFACE_TEMPLATE[k][0])
      const v = Math.round(ARCFACE_TEMPLATE[k][1])
      const i = v * 112 + u
      const ex = Math.abs(out[i] - (lm[k * 2] / W) * 255)
      const ey = Math.abs(out[112 * 112 + i] - (lm[k * 2 + 1] / H) * 255)
      expect(ex < 8).toBe(true)
      expect(ey < 8).toBe(true)
    }
  })
})

describe('宠物检测解码（RF-DETR Nano / COCO 91 类）', () => {
  it('RFDETR_ANIMAL_CLASSES 覆盖 10 种 COCO 动物（id 16..25）', async () => {
    const pet = await import('../src/main/services/pet-pipeline')
    expect(Object.keys(pet.RFDETR_ANIMAL_CLASSES).length).toBe(10)
    expect(pet.RFDETR_ANIMAL_CLASSES[17]).toBe('cat')
    expect(pet.RFDETR_ANIMAL_CLASSES[18]).toBe('dog')
    expect(pet.RFDETR_ANIMAL_CLASSES[16]).toBe('bird')
    expect(pet.RFDETR_ANIMAL_CLASSES[25]).toBe('giraffe')
    expect(pet.PET_DETECT_MODEL_ID).toBe('pet-detect-rfdetr-nano')
    expect(pet.PET_DETECT_VERSION).toBe('rfdetr-nano-v1')
    expect(pet.RFDETR_INPUT_SIZE).toBe(384)
  })
  it('decodeRfdetr：归一化 cx/cy/w/h + 91 类 logits sigmoid、阈值过滤、非动物忽略', async () => {
    const pet = await import('../src/main/services/pet-pipeline')
    const nc = 91
    const n = 3
    const boxes = new Float32Array(n * 4)
    const logits = new Float32Array(n * nc)
    // q0: cat (17) logit 3.0 → sigmoid ≈ 0.95，框中心 (0.5,0.5) 宽高 (200/400, 160/400)，画布 400×400
    boxes.set([0.5, 0.5, 0.5, 0.4], 0); logits[0 * nc + 17] = 3.0
    // q1: dog (18) logit -1 → 0.27，低于 0.6 阈值
    boxes.set([0.25, 0.25, 0.2, 0.2], 4); logits[1 * nc + 18] = -1.0
    // q2: person (1) 0.99，非动物
    boxes.set([0.1, 0.1, 0.1, 0.1], 8); logits[2 * nc + 1] = 5.0
    const res = pet.decodeRfdetr(boxes, logits, n, nc, 400, 400, 0.6)
    expect(res.length).toBe(1)
    expect(res[0].species).toBe('cat')
    expect(res[0].x).toBe(100)
    expect(res[0].y).toBe(120)
    expect(res[0].w).toBe(200)
    expect(res[0].h).toBe(160)
    expect(res[0].score > 0.94 && res[0].score < 0.96).toBe(true)
  })
})

describe('「关于」致谢信息（AboutInfo）', () => {
  it('模型清单：loadModelManifest 返回全部条目，且每个条目带名称/版本/协议', async () => {
    const { loadModelManifest } = await import('../src/main/services/model-manager')
    const list = loadModelManifest()
    expect(list.length).toBe(5)
    const ids = list.map((m) => m.id)
    for (const id of ['chinese-clip-vit-b16', 'face-scrfd', 'face-arcface-r50', 'pet-detect-rfdetr-nano', 'pet-reid-dinov2']) {
      expect(ids.includes(id)).toBe(true)
    }
    for (const m of list) {
      expect(!!m.name && !!m.version && !!m.license).toBe(true)
    }
    const rfdetr = list.find((m) => m.id === 'pet-detect-rfdetr-nano')!
    expect((rfdetr.license ?? '').includes('Apache-2.0')).toBe(true)
    // 模型清单里不再有 YOLO11m（AGPL-3.0）
    expect(ids.includes('pet-detect-yolo11m')).toBe(false)
  })

  it('buildAboutInfo：返回版本、运行时版本、依赖库（含协议）与模型清单', async () => {
    const { buildAboutData } = await import('../src/main/services/about-info')
    const info = buildAboutData('/tmp/models-test', () => null)
    expect(info.modelsDir).toBe('/tmp/models-test')
    expect(info.libraries.length >= 14).toBe(true)
    const names = info.libraries.map((l) => l.name)
    for (const n of ['Electron', 'Vue', 'better-sqlite3（SQLite）', 'sharp（libvips）', 'ONNX Runtime', 'exifr']) {
      expect(names.includes(n)).toBe(true)
    }
    for (const l of info.libraries) {
      expect(!!l.version && !!l.license).toBe(true)
    }
    const sharp = info.libraries.find((l) => l.name.startsWith('sharp'))!
    expect(sharp.license.includes('Apache-2.0')).toBe(true)
    // 「关于」页只列当前实际使用的模型，旧版保留兼容（YuNet/SFace/YOLOS/CLIP）不再出现
    const ids = info.models.map((m) => m.id)
    expect(ids.length).toBe(5)
    for (const id of ['chinese-clip-vit-b16', 'face-scrfd', 'face-arcface-r50', 'pet-detect-rfdetr-nano', 'pet-reid-dinov2']) {
      expect(ids.includes(id)).toBe(true)
    }
    expect(ids.includes('face-yunet')).toBe(false)
    expect(ids.includes('pet-detect-yolos')).toBe(false)
    expect(ids.includes('pet-detect-yolo11m')).toBe(false)
    expect(info.models.every((m) => m.active)).toBe(true)
  })
})

describe('人脸表列（0010 det_score 保留；0012 清理废弃列）', () => {
  it('faces 表保留 det_score，不再有 person_id / cluster_skipped', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'photoorg-m8-'))
    const db = openDatabase(path.join(dir, 'library.db'))
    const cols = (db.prepare('PRAGMA table_info(faces)').all() as { name: string }[]).map((r) => r.name)
    expect(cols).toContain('det_score')
    expect(cols).not.toContain('person_id')
    expect(cols).not.toContain('cluster_skipped')
    db.close()
  })
})

describe('人脸筛选项 / 重新聚类建组', () => {
  it('人脸筛选项：只保留最小像素尺寸（24px）与单图最多 20 张脸（回退到仅检测→嵌入→DBSCAN）', async () => {
    const fp = await import('../src/main/services/face-pipeline')
    expect(fp.MIN_FACE_SIZE).toBe(24)
    expect(fp.MAX_FACES_PER_PHOTO).toBe(20)
    expect(fp.SCRFD_SCORE_THRESHOLD).toBe(0.5)
    expect('filterFacesOnPersons' in fp).toBe(false)
    // 原来的相对面积/清晰度筛查与 Laplacian 清晰度函数已删除
    expect('screenFacesInPhoto' in fp).toBe(false)
    expect('laplacianVariance' in fp).toBe(false)
    expect('FACE_SCREEN_AREA_RATIO' in fp).toBe(false)
    expect('FACE_SCREEN_SHARPNESS_RATIO' in fp).toBe(false)
    expect('FACE_MIN_SHARPNESS' in fp).toBe(false)
    expect('FACE_SCORE_THRESHOLD' in fp).toBe(false)
  })

  it('FaceService.recluster：新簇真正建组并写回 group_id；单脸仍单独成组；不再按置信度/尺寸跳过', async () => {
    const { FaceService } = await import('../src/main/services/face-service')
    const { float32ToBuffer } = await import('../src/main/services/clip-model')
    const { TasksRepo } = await import('../src/main/db/repos/tasks')
    const { SettingsRepo } = await import('../src/main/db/repos/settings')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'photoorg-face-'))
    const db = openDatabase(path.join(dir, 'library.db'))
    const now = Date.now()
    db.prepare("INSERT INTO sources (id, path, enabled, created_at) VALUES (1, '/tmp', 1, ?)").run(now)
    const insP = db.prepare(
      "INSERT INTO photos (source_id, rel_path, abs_path, file_name, ext, media_type, width, height, created_at, updated_at) VALUES (1, ?, ?, 'x.jpg', 'jpg', 'photo', 4000, 3000, ?, ?)"
    )
    const insF = db.prepare(
      'INSERT INTO faces (photo_id, bbox, embedding, quality, det_score, group_id) VALUES (?, ?, ?, ?, ?, NULL)'
    )
    const a = vec(1)
    const a1 = l2normalize(Float32Array.from(a, (v, i) => v + (i % 7 === 0 ? 0.01 : 0)))
    const b = vec(2)
    const b1 = l2normalize(Float32Array.from(b, (v, i) => v + (i % 5 === 0 ? 0.012 : 0)))
    const noise = vec(99)
    const lowDet = vec(50)
    const embs = [a, a1, b, b1, noise, lowDet]
    for (let i = 0; i < embs.length; i++) {
      const pid = Number(insP.run('p' + i, '/tmp/p' + i + '.jpg', now, now).lastInsertRowid)
      const det = i === 5 ? 0.4 : 0.9
      insF.run(pid, JSON.stringify({ x: 0.2, y: 0.2, w: 0.2, h: 0.2 }), float32ToBuffer(embs[i]), 0.04, det)
    }
    const svc = new FaceService(db, '/tmp/nomodels', new TasksRepo(db), () => {}, new SettingsRepo(db))
    const res = svc.recluster()
    // 4 个人物组：{a,a1}、{b,b1}、{noise 单脸}、{lowDet 单脸}（低置信度脸也参与聚类）
    expect(res.people).toBe(4)
    expect(res.faces).toBe(6)
    expect(res.unassigned).toBe(0)
    const rows = db.prepare('SELECT id, group_id FROM faces ORDER BY id').all() as {
      id: number
      group_id: number | null
    }[]
    expect(rows[0].group_id).not.toBeNull()
    expect(rows[0].group_id).toBe(rows[1].group_id)
    expect(rows[2].group_id).not.toBeNull()
    expect(rows[2].group_id).toBe(rows[3].group_id)
    expect(rows[2].group_id).not.toBe(rows[0].group_id)
    // 单脸（孤立）单独成组
    expect(rows[4].group_id).not.toBeNull()
    expect(rows[4].group_id).not.toBe(rows[0].group_id)
    expect(rows[4].group_id).not.toBe(rows[2].group_id)
    // 低置信度脸不再被跳过：单独成组
    expect(rows[5].group_id).not.toBeNull()
    // 人物列表能看到这 4 个组（2 个 2 张照片 + 2 个单脸）
    const people = svc.listPeople(true)
    expect(people.length).toBe(4)
    expect(people.filter((p) => p.photoCount === 2).length).toBe(2)
    expect(people.filter((p) => p.photoCount === 1).length).toBe(2)
    expect(people.every((p) => p.coverId != null)).toBe(true)
    // 未命名 → 不是关注分组；命名后 → followed=true（关注意味着已命名），改名/清空同步
    expect(people.every((p) => p.followed === false)).toBe(true)
    expect(svc.renamePerson(people[0].id, ' 张三 ')).toBe(true)
    const after = svc.listPeople(true)
    expect(after.find((p) => p.id === people[0].id)?.followed).toBe(true)
    expect(after.find((p) => p.id === people[0].id)?.name).toBe('张三')
    expect(after.filter((p) => p.followed).length).toBe(1)
    expect(svc.renamePerson(people[0].id, '   ')).toBe(true)
    expect(svc.listPeople(true).find((p) => p.id === people[0].id)?.followed).toBe(false)
    // 再次运行不会把已分好的组拆散，也不需要再补聚类
    expect(svc.reclusterIfUnassigned()).toBeNull()
    db.close()
  })

  it('FaceService.recluster：21 张不同人的单脸照片 → 21 个单脸人物组（不再全部当作杂类清空）', async () => {
    const { FaceService } = await import('../src/main/services/face-service')
    const { float32ToBuffer } = await import('../src/main/services/clip-model')
    const { TasksRepo } = await import('../src/main/db/repos/tasks')
    const { SettingsRepo } = await import('../src/main/db/repos/settings')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'photoorg-face-'))
    const db = openDatabase(path.join(dir, 'library.db'))
    const now = Date.now()
    db.prepare("INSERT INTO sources (id, path, enabled, created_at) VALUES (1, '/tmp', 1, ?)").run(now)
    const insP = db.prepare(
      "INSERT INTO photos (source_id, rel_path, abs_path, file_name, ext, media_type, width, height, created_at, updated_at) VALUES (1, ?, ?, 'x.jpg', 'jpg', 'photo', 4000, 3000, ?, ?)"
    )
    const insF = db.prepare(
      'INSERT INTO faces (photo_id, bbox, embedding, quality, det_score, group_id) VALUES (?, ?, ?, ?, ?, NULL)'
    )
    for (let i = 0; i < 21; i++) {
      const pid = Number(insP.run('p' + i, '/tmp/p' + i + '.jpg', now, now).lastInsertRowid)
      insF.run(pid, JSON.stringify({ x: 0.2, y: 0.2, w: 0.2, h: 0.2 }), float32ToBuffer(vec(i + 1)), 0.04, 0.9)
    }
    const svc = new FaceService(db, '/tmp/nomodels', new TasksRepo(db), () => {}, new SettingsRepo(db))
    const res = svc.recluster()
    expect(res.people).toBe(21)
    expect(res.faces).toBe(21)
    expect(res.unassigned).toBe(0)
    const people = svc.listPeople(true)
    expect(people.length).toBe(21)
    expect(people.every((p) => p.photoCount === 1 && p.coverId != null)).toBe(true)
    db.close()
  })

  it('syncClusterVersion：规则升级时清空未关注分组归属，等待重新聚类', async () => {
    const { FaceService, FACE_CLUSTER_VERSION } = await import('../src/main/services/face-service')
    const { TasksRepo } = await import('../src/main/db/repos/tasks')
    const { SettingsRepo } = await import('../src/main/db/repos/settings')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'photoorg-face-'))
    const db = openDatabase(path.join(dir, 'library.db'))
    const now = Date.now()
    db.prepare("INSERT INTO sources (id, path, enabled, created_at) VALUES (1, '/tmp', 1, ?)").run(now)
    const pid = Number(
      db
        .prepare(
          "INSERT INTO photos (source_id, rel_path, abs_path, file_name, ext, media_type, width, height, created_at, updated_at) VALUES (1, 'p0', '/tmp/p0.jpg', 'x.jpg', 'jpg', 'photo', 4000, 3000, ?, ?)"
        )
        .run(now, now).lastInsertRowid
    )
    db.prepare("INSERT INTO groups (id, kind, name, hidden, created_at) VALUES (1, 'person', NULL, 0, ?)").run(now)
    db.prepare('INSERT INTO faces (photo_id, bbox, embedding, quality, det_score, group_id) VALUES (?, ?, ?, ?, ?, 1)').run(
      pid,
      JSON.stringify({ x: 0.2, y: 0.2, w: 0.2, h: 0.2 }),
      Buffer.alloc(512 * 4),
      0.04,
      0.9
    )
    const settings = new SettingsRepo(db)
    settings.set('face.clusterVersion', 'person-first-v3')
    const svc = new FaceService(db, '/tmp/nomodels', new TasksRepo(db), () => {}, settings)
    expect(svc.syncClusterVersion()).toBe(true)
    const row = db.prepare('SELECT group_id FROM faces WHERE id = 1').get() as { group_id: number | null }
    expect(row.group_id).toBeNull()
    // 旧分组也被清掉，等待 reclusterIfUnassigned 重聚
    expect((db.prepare("SELECT COUNT(*) AS c FROM groups WHERE kind = 'person'").get() as { c: number }).c).toBe(0)
    expect(settings.get('face.clusterVersion', '')).toBe(FACE_CLUSTER_VERSION)
    // 版本没变时不再重置
    expect(svc.syncClusterVersion()).toBe(false)
    db.close()
  })
})

describe('关注（门禁式）模板：命名即持久化特征，新数据优先与关注匹配', () => {
  it('matchFollowTemplate：相似度低于阈值不命中；双关注组得分接近时不硬认', async () => {
    const { matchFollowTemplate, FACE_FOLLOW_MIN_COS } = await import('../src/main/services/follow-templates')
    const dim = 64
    const base = (seed: number): Float32Array => {
      const v = new Float32Array(dim)
      let s = seed * 7919 + 13
      for (let i = 0; i < dim; i++) {
        s = (s * 9301 + 49297) % 233280
        v[i] = s / 233280 - 0.5
      }
      return l2normalize(v)
    }
    const a = base(1)
    const b = base(2)
    const near = (v: Float32Array, eps: number): Float32Array => {
      const x = Float32Array.from(v)
      x[0] += eps
      return l2normalize(x)
    }
    const tA = { groupId: 1, centroid: a, samples: [a] }
    const tB = { groupId: 2, centroid: b, samples: [b] }
    // 与 A 接近（余弦 > 阈值）→ 命中组 1
    const hit = matchFollowTemplate([tA, tB], near(a, 0.02), 'person')
    expect(hit?.groupId).toBe(1)
    expect(hit!.score >= FACE_FOLLOW_MIN_COS).toBe(true)
    // 随机新向量 → 不命中
    expect(matchFollowTemplate([tA, tB], base(3), 'person')).toBeNull()
    // A 同时出现在两个关注组（重复命名）→ 分差太小不硬认
    const dup = matchFollowTemplate([tA, { groupId: 3, centroid: a, samples: [a] }], near(a, 0.02), 'person')
    expect(dup).toBeNull()
  })

  it('FaceService：给分组命名后模板写入 group_templates；清空重识别保留关注分组与模板，新脸按模板认回', async () => {
    const { FaceService } = await import('../src/main/services/face-service')
    const { float32ToBuffer } = await import('../src/main/services/clip-model')
    const { TasksRepo } = await import('../src/main/db/repos/tasks')
    const { SettingsRepo } = await import('../src/main/db/repos/settings')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'photoorg-follow-'))
    const db = openDatabase(path.join(dir, 'library.db'))
    const now = Date.now()
    db.prepare("INSERT INTO sources (id, path, enabled, created_at) VALUES (1, '/tmp', 1, ?)").run(now)
    const insP = db.prepare(
      "INSERT INTO photos (source_id, rel_path, abs_path, file_name, ext, media_type, width, height, created_at, updated_at) VALUES (1, ?, ?, 'x.jpg', 'jpg', 'photo', 4000, 3000, ?, ?)"
    )
    const insF = db.prepare('INSERT INTO faces (photo_id, bbox, embedding, quality, det_score, group_id) VALUES (?, ?, ?, ?, ?, ?)')
    const basis = (seed: number): Float32Array => {
      const v = new Float32Array(128)
      let s = seed * 7919 + 13
      for (let i = 0; i < 128; i++) {
        s = (s * 9301 + 49297) % 233280
        v[i] = s / 233280 - 0.5
      }
      return l2normalize(v)
    }
    const near = (v: Float32Array, eps: number): Float32Array => {
      const x = Float32Array.from(v)
      x[0] += eps
      return l2normalize(x)
    }
    let n = 0
    const addFace = (emb: Float32Array, gid: number | null = null): number => {
      const pid = Number(insP.run('p' + n++, '/tmp/p' + n + '.jpg', now, now).lastInsertRowid)
      insF.run(pid, JSON.stringify({ x: 0.1, y: 0.1, w: 0.2, h: 0.2 }), float32ToBuffer(emb), 0.04, 0.9, gid)
      return pid
    }
    const A = basis(1)
    const B = basis(2)
    const svc = new FaceService(db, '/tmp/nomodels', new TasksRepo(db), () => {}, new SettingsRepo(db))
    addFace(near(A, 0.01))
    addFace(near(A, 0.02))
    addFace(near(B, 0.01))
    addFace(near(B, 0.02))
    svc.recluster()
    // 找到 A 的组并命名 → 写入 1 条质心 + 2 条样本
    const groups = db.prepare(`SELECT id FROM groups WHERE kind = 'person'`).all() as { id: number }[]
    const simTo = (gid: number, vec: Float32Array): number => {
      const e = db.prepare('SELECT embedding FROM faces WHERE group_id = ? LIMIT 1').get(gid) as { embedding: Buffer }
      const v = new Float32Array(e.embedding.buffer, e.embedding.byteOffset, e.embedding.byteLength / 4)
      return v.reduce((acc, x, i) => acc + x * vec[i], 0)
    }
    const gA = groups.find((g) => simTo(g.id, A) > 0.8)!
    svc.renamePerson(gA.id, '张三')
    expect((db.prepare('SELECT COUNT(*) AS c FROM group_templates WHERE group_id = ?').get(gA.id) as { c: number }).c).toBe(3)
    // 清空并重新识别：关注分组与模板保留，face_state 复位
    svc.resetAll()
    expect(db.prepare('SELECT name FROM groups WHERE id = ?').get(gA.id)).toEqual({ name: '张三' })
    expect((db.prepare('SELECT COUNT(*) AS c FROM group_templates WHERE group_id = ?').get(gA.id) as { c: number }).c).toBe(3)
    expect((db.prepare('SELECT COUNT(*) AS c FROM faces').get() as { c: number }).c).toBe(0)
    // 新数据：2 张张三 + 1 张陌生人 → 张三按模板自动认回，陌生人单独成组
    addFace(near(A, 0.03))
    addFace(near(A, -0.03))
    addFace(basis(99))
    svc.recluster()
    expect((db.prepare('SELECT COUNT(*) AS c FROM faces WHERE group_id = ?').get(gA.id) as { c: number }).c).toBe(2)
    const people = svc.listPeople(true)
    expect(people.find((p) => p.id === gA.id)?.followed).toBe(true)
    expect(people.find((p) => p.id === gA.id)?.photoCount).toBe(2)
    expect(people.filter((p) => !p.followed).length).toBe(1)
    // 取消命名 → 模板删除
    svc.renamePerson(gA.id, '')
    expect((db.prepare('SELECT COUNT(*) AS c FROM group_templates WHERE group_id = ?').get(gA.id) as { c: number }).c).toBe(0)
    db.close()
  })

  it('FaceService.removePhotosFromPerson：批量把勾选照片移出分组，只影响该组；移空未命名分组删除', async () => {
    const { FaceService } = await import('../src/main/services/face-service')
    const { float32ToBuffer } = await import('../src/main/services/clip-model')
    const { TasksRepo } = await import('../src/main/db/repos/tasks')
    const { SettingsRepo } = await import('../src/main/db/repos/settings')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'photoorg-rmgroup-'))
    const db = openDatabase(path.join(dir, 'library.db'))
    const now = Date.now()
    db.prepare("INSERT INTO sources (id, path, enabled, created_at) VALUES (1, '/tmp', 1, ?)").run(now)
    const insP = db.prepare(
      "INSERT INTO photos (source_id, rel_path, abs_path, file_name, ext, media_type, width, height, created_at, updated_at) VALUES (1, ?, ?, 'x.jpg', 'jpg', 'photo', 4000, 3000, ?, ?)"
    )
    const insF = db.prepare('INSERT INTO faces (photo_id, bbox, embedding, quality, det_score, group_id) VALUES (?, ?, ?, ?, ?, ?)')
    const basis = (seed: number): Float32Array => {
      const v = new Float32Array(64)
      let s = seed * 7919 + 13
      for (let i = 0; i < 64; i++) {
        s = (s * 9301 + 49297) % 233280
        v[i] = s / 233280 - 0.5
      }
      return l2normalize(v)
    }
    const near = (v: Float32Array, eps: number): Float32Array => {
      const x = Float32Array.from(v)
      x[0] += eps
      return l2normalize(x)
    }
    const A = basis(1)
    const B = basis(2)
    const pid = (n: number): number => Number(insP.run('p' + n, '/tmp/p' + n + '.jpg', now, now).lastInsertRowid)
    const pA1 = pid(1)
    const pA2 = pid(2)
    const pA3 = pid(3)
    const pB1 = pid(4)
    insF.run(pA1, JSON.stringify({ x: 0.1, y: 0.1, w: 0.2, h: 0.2 }), float32ToBuffer(near(A, 0.01)), 0.04, 0.9, null)
    insF.run(pA2, JSON.stringify({ x: 0.1, y: 0.1, w: 0.2, h: 0.2 }), float32ToBuffer(near(A, 0.02)), 0.04, 0.9, null)
    insF.run(pA3, JSON.stringify({ x: 0.1, y: 0.1, w: 0.2, h: 0.2 }), float32ToBuffer(near(A, 0.03)), 0.04, 0.9, null)
    insF.run(pB1, JSON.stringify({ x: 0.1, y: 0.1, w: 0.2, h: 0.2 }), float32ToBuffer(near(B, 0.01)), 0.04, 0.9, null)
    insF.run(pB1, JSON.stringify({ x: 0.4, y: 0.4, w: 0.2, h: 0.2 }), float32ToBuffer(near(B, 0.02)), 0.04, 0.9, null)
    const svc = new FaceService(db, '/tmp/nomodels', new TasksRepo(db), () => {}, new SettingsRepo(db))
    svc.recluster()
    const groups = db.prepare(`SELECT id FROM groups WHERE kind = 'person'`).all() as { id: number }[]
    const simTo = (gid: number, vec: Float32Array): number => {
      const e = db.prepare('SELECT embedding FROM faces WHERE group_id = ? LIMIT 1').get(gid) as { embedding: Buffer }
      const v = new Float32Array(e.embedding.buffer, e.embedding.byteOffset, e.embedding.byteLength / 4)
      return v.reduce((acc, x, i) => acc + x * vec[i], 0)
    }
    const gA = groups.find((g) => simTo(g.id, A) > 0.8)!
    const gB = groups.find((g) => simTo(g.id, B) > 0.8)!
    // 移出 pA2：只删 gA 里 pA2 的脸，不影响 gB 及 gA 的其他成员
    expect(svc.removePhotosFromPerson(gA.id, [pA2])).toBe(1)
    expect((db.prepare('SELECT COUNT(*) AS c FROM faces WHERE group_id = ?').get(gA.id) as { c: number }).c).toBe(2)
    expect((db.prepare('SELECT COUNT(*) AS c FROM faces WHERE group_id = ?').get(gB.id) as { c: number }).c).toBe(2)
    // 一次移出 pA1 + pA3 → gA 变空且未命名 → 组被删除
    expect(svc.removePhotosFromPerson(gA.id, [pA1, pA3])).toBe(2)
    expect(db.prepare('SELECT id FROM groups WHERE id = ?').get(gA.id)).toBeUndefined()
    expect((db.prepare('SELECT COUNT(*) AS c FROM faces WHERE group_id = ?').get(gB.id) as { c: number }).c).toBe(2)
    // 不存在的组 / 空 ids 安全返回 0
    expect(svc.removePhotosFromPerson(gA.id, [pB1])).toBe(0)
    expect(svc.removePhotosFromPerson(gB.id, [])).toBe(0)
    db.close()
  })
})
