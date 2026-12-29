import fs from 'node:fs'

/**
 * BERT WordPiece 分词器（Chinese-CLIP 文本侧使用，词表为 21128 行的 vocab.txt）。
 *
 * 规则对齐 HuggingFace tokenizers 的 BertNormalizer + BertPreTokenizer + WordPiece：
 *  - clean_text：去掉控制字符，把 \t/\n/\r/空白 归一为空格
 *  - handle_chinese_chars：CJK 字符两侧加空格（中文逐字切分）
 *  - NFD 去重音 + 小写
 *  - 标点单独成 token
 *  - WordPiece 贪心最长匹配，续接子词加 `##` 前缀；无法匹配用 [UNK]
 *  - 输出 [CLS] + tokens[:maxLen-2] + [SEP] + PAD 到 maxLen（52），并返回 attention_mask
 *
 * 与 CLIP 的 BPE 分词器不同：中文在这里是“逐字”子词，天然支持中文语义。
 */
export class BertWordPieceTokenizer {
  private readonly vocab = new Map<string, number>()
  readonly clsId: number
  readonly sepId: number
  readonly padId: number
  readonly unkId: number
  readonly maxLen: number

  constructor(vocabText: string, maxLen = 52) {
    const lines = vocabText.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].length > 0) this.vocab.set(lines[i], i)
    }
    this.clsId = this.vocab.get('[CLS]') ?? 101
    this.sepId = this.vocab.get('[SEP]') ?? 102
    this.padId = this.vocab.get('[PAD]') ?? 0
    this.unkId = this.vocab.get('[UNK]') ?? 100
    this.maxLen = maxLen
  }

  static fromFile(filePath: string, maxLen = 52): BertWordPieceTokenizer {
    return new BertWordPieceTokenizer(fs.readFileSync(filePath, 'utf8'), maxLen)
  }

  private static cleanText(text: string): string {
    let out = ''
    for (const ch of text) {
      const cp = ch.codePointAt(0) as number
      if (
        cp === 0 ||
        cp === 0xfffd ||
        (cp >= 0x0001 && cp <= 0x0008) ||
        (cp >= 0x000b && cp <= 0x000c) ||
        (cp >= 0x000e && cp <= 0x001f) ||
        (cp >= 0x007f && cp <= 0x009f)
      ) {
        continue
      }
      if (cp === 0x0009 || cp === 0x000a || cp === 0x000d || cp === 0x0020) {
        out += ' '
        continue
      }
      out += ch
    }
    return out
  }

  private static isChinese(cp: number): boolean {
    return (
      (cp >= 0x4e00 && cp <= 0x9fff) ||
      (cp >= 0x3400 && cp <= 0x4dbf) ||
      (cp >= 0x20000 && cp <= 0x2a6df) ||
      (cp >= 0x2a700 && cp <= 0x2b73f) ||
      (cp >= 0x2b740 && cp <= 0x2b81f) ||
      (cp >= 0x2b820 && cp <= 0x2ceaf) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0x2f800 && cp <= 0x2fa1f)
    )
  }

  private static handleChinese(text: string): string {
    let out = ''
    for (const ch of text) {
      const cp = ch.codePointAt(0) as number
      out += BertWordPieceTokenizer.isChinese(cp) ? ` ${ch} ` : ch
    }
    return out
  }

  private static isPunct(ch: string): boolean {
    const cp = ch.codePointAt(0) as number
    return (
      (cp >= 33 && cp <= 47) ||
      (cp >= 58 && cp <= 64) ||
      (cp >= 91 && cp <= 96) ||
      (cp >= 123 && cp <= 126)
    )
  }

  private static preTokenize(text: string): string[] {
    const toks: string[] = []
    let cur = ''
    for (const ch of text) {
      if (/\s/.test(ch)) {
        if (cur) {
          toks.push(cur)
          cur = ''
        }
        continue
      }
      if (BertWordPieceTokenizer.isPunct(ch)) {
        if (cur) {
          toks.push(cur)
          cur = ''
        }
        toks.push(ch)
      } else {
        cur += ch
      }
    }
    if (cur) toks.push(cur)
    return toks
  }

  private wordpiece(word: string): number[] {
    if (word.length > 100) return [this.unkId]
    const out: number[] = []
    let start = 0
    while (start < word.length) {
      let end = word.length
      let found: number | null = null
      while (start < end) {
        const sub = (start > 0 ? '##' : '') + word.slice(start, end)
        const id = this.vocab.get(sub)
        if (id !== undefined) {
          found = id
          break
        }
        end--
      }
      if (found === null) return [this.unkId]
      out.push(found)
      start = end
    }
    return out
  }

  /** 把文本编码为定长 maxLen 的 input_ids / attention_mask（BigInt64Array，供 ONNX 使用） */
  encode(text: string): { inputIds: BigInt64Array; attentionMask: BigInt64Array } {
    const normalized = BertWordPieceTokenizer.handleChinese(
      BertWordPieceTokenizer.cleanText(text).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    )
    const toks = BertWordPieceTokenizer.preTokenize(normalized)
    const ids: number[] = []
    for (const w of toks) ids.push(...this.wordpiece(w))
    const truncated = ids.slice(0, this.maxLen - 2)
    const seq = [this.clsId, ...truncated, this.sepId]
    const mask = seq.map(() => 1)
    while (seq.length < this.maxLen) {
      seq.push(this.padId)
      mask.push(0)
    }
    return {
      inputIds: BigInt64Array.from(seq.map((v) => BigInt(v))),
      attentionMask: BigInt64Array.from(mask.map((v) => BigInt(v)))
    }
  }

  /** 返回 token 字符串列表（调试/测试用） */
  tokenize(text: string): string[] {
    const normalized = BertWordPieceTokenizer.handleChinese(
      BertWordPieceTokenizer.cleanText(text).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    )
    return BertWordPieceTokenizer.preTokenize(normalized).flatMap((w) => {
      const ids = this.wordpiece(w)
      const inv = new Map<number, string>()
      for (const [k, v] of this.vocab) if (!inv.has(v)) inv.set(v, k)
      return ids.map((id) => inv.get(id) ?? '[UNK]')
    })
  }
}
