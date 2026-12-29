import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  DEFAULT_HF_MIRROR,
  candidateUrls,
  migrateLegacyModels,
  rewriteToMirror
} from '../src/main/services/model-manager'

describe('模型镜像站地址改写', () => {
  const hf = 'https://huggingface.co/Xenova/clip-vit-base-patch32/resolve/main/onnx/model_quantized.onnx'
  const mirrored = 'https://hf-mirror.com/Xenova/clip-vit-base-patch32/resolve/main/onnx/model_quantized.onnx'

  it('把 huggingface.co 换成镜像站，路径与查询串不变', () => {
    expect(rewriteToMirror(hf, DEFAULT_HF_MIRROR)).toBe(mirrored)
    expect(rewriteToMirror('https://huggingface.co/a/b?download=true', 'https://hf-mirror.com/')).toBe(
      'https://hf-mirror.com/a/b?download=true'
    )
  })

  it('镜像地址为空时不改写；非 HF 域名不改写；非法 URL 原样返回', () => {
    expect(rewriteToMirror(hf, '')).toBe(hf)
    expect(rewriteToMirror(hf, null)).toBe(hf)
    expect(rewriteToMirror('https://example.com/x.onnx', DEFAULT_HF_MIRROR)).toBe('https://example.com/x.onnx')
    expect(rewriteToMirror('not a url', DEFAULT_HF_MIRROR)).toBe('not a url')
  })

  it('候选地址：镜像优先、官方兜底、去重', () => {
    expect(candidateUrls(hf, DEFAULT_HF_MIRROR)).toEqual([mirrored, hf])
    expect(candidateUrls(hf, '')).toEqual([hf])
    // 镜像等于官方源时不重复
    expect(candidateUrls(hf, 'https://huggingface.co')).toEqual([hf])
  })
})

describe('旧模型目录迁移', () => {
  it('只复制缺失或大小不同的文件，不删除旧文件', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'photoorg-mig-'))
    const legacy = path.join(root, 'old', 'clip-vit-b32')
    const target = path.join(root, 'new', 'clip-vit-b32')
    fs.mkdirSync(legacy, { recursive: true })
    fs.mkdirSync(target, { recursive: true })
    fs.writeFileSync(path.join(legacy, 'a.onnx'), 'AAAA')
    fs.writeFileSync(path.join(legacy, 'b.onnx'), 'BBBBBB')
    fs.writeFileSync(path.join(target, 'b.onnx'), 'bb') // size differs -> overwrite
    fs.writeFileSync(path.join(target, 'c.onnx'), 'CC') // not in legacy -> untouched

    const n = migrateLegacyModels(path.join(root, 'old'), path.join(root, 'new'))
    expect(n).toBe(2)
    expect(fs.readFileSync(path.join(target, 'a.onnx'), 'utf8')).toBe('AAAA')
    expect(fs.readFileSync(path.join(target, 'b.onnx'), 'utf8')).toBe('BBBBBB')
    expect(fs.readFileSync(path.join(target, 'c.onnx'), 'utf8')).toBe('CC')
    // 旧文件仍在
    expect(fs.existsSync(path.join(legacy, 'a.onnx'))).toBe(true)
    // 再跑一次不重复复制
    expect(migrateLegacyModels(path.join(root, 'old'), path.join(root, 'new'))).toBe(0)
    // 旧目录不存在时返回 0
    expect(migrateLegacyModels(path.join(root, 'nope'), path.join(root, 'new'))).toBe(0)
  })
})
