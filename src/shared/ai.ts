/** M4 AI 相关共享类型（主进程与渲染层共用） */

export interface AiModelInfo {
  ready: boolean
  reason?: string
  dim: number
  version: string
  modelDir: string
  /** 模型 id / 显示名（Chinese-CLIP 起提供） */
  id?: string
  name?: string
}

export interface AiDownloadProgress {
  file: string
  got: number
  total: number
  index: number
  count: number
  /** 正在下载哪一类模型（用于在「AI 模型与设置」页把进度显示在对应板块） */
  kind?: 'semantic' | 'face' | 'pet'
}

export interface AiStatus {
  clip: AiModelInfo
  /** 已生成嵌入的照片数 / 总照片数 */
  embeddedCount: number
  totalPhotos: number
  /** 当前是否有 AI 后台任务在跑 */
  running: boolean
  /** 人脸模型与人物聚类状态（M7） */
  face?: FaceStatus
  /** 宠物检测与个体分组状态（M8） */
  pet?: PetStatus
  /** GPU 加速（DirectML/CoreML/CUDA）状态 */
  gpu?: GpuStatus
}

export interface GpuStatus {
  /** 用户是否开启了 GPU 加速 */
  enabled: boolean
  /** 当前是否真的在用 GPU（会话已用 GPU 后端创建成功） */
  active: boolean
  /** 当前平台对应的 GPU 后端（win32=dml，darwin=coreml，linux x64=cuda）；null 表示不可用 */
  backend: 'dml' | 'cuda' | 'coreml' | null
  /** 状态说明（未开启 / 已启用 / 回退 CPU 的原因） */
  reason: string
}

export interface PetStatus {
  ready: boolean
  reason?: string
  totalPets: number
  groupCount: number
  pendingPhotos: number
  running: boolean
}

export interface FaceStatus {
  ready: boolean
  reason?: string
  totalFaces: number
  peopleCount: number
  /** 还没做人脸检测的照片数 */
  pendingPhotos: number
  running: boolean
}

/** 人物 / 宠物个体分组（groups 表） */
export interface PersonInfo {
  id: number
  kind: 'person' | 'pet'
  name: string | null
  /** 封面条目 id（人物为人脸 id，宠物为 pets.id） */
  coverId: number | null
  species: string | null
  /** 组内条目数（人脸张数 / 宠物出现次数） */
  count: number
  photoCount: number
  hidden: boolean
  /** 是否为「关注分组」：给分组命名即视为关注（name 非空） */
  followed: boolean
}

/** 模型下载配置（镜像站） */
export interface AiDownloadConfig {
  /** 当前使用的镜像站（空字符串表示只用官方 HuggingFace 源） */
  mirror: string
  /** 默认镜像站（用于“恢复默认”） */
  defaultMirror: string
  /** 模型目录（实际使用的位置） */
  modelDir: string
  /** 模型目录是否可写（安装目录只读时回退到用户数据目录） */
  modelDirWritable: boolean
  /** 模型放置策略：install=程序安装目录下 models；userdata=回退到用户目录 */
  modelsLocation: 'install' | 'userdata'
  /** 是否开启 GPU 加速（重启后对新会话生效） */
  gpuAcceleration: boolean
  /** 当前平台是否支持 GPU 加速 */
  gpuSupported: boolean
}

/** 语义搜索默认返回上限（主进程 semanticSearch 默认值；可在「AI 模型与设置 → 语义搜索参数」中调整） */
export const SEMANTIC_SEARCH_LIMIT = 120

/** 语义搜索 / 自动标签的数值参数默认值（可持久化覆盖） */
export const DEFAULT_SEMANTIC_PARAMS = {
  /** 零样本自动标签相似度阈值（Chinese-CLIP 实测相关 0.40~0.49，无关 0.34~0.39） */
  labelThreshold: 0.4,
  /** 每张照片最多保留的 AI 标签数 */
  maxLabelsPerPhoto: 6,
  /** 语义搜索返回结果上限 */
  searchLimit: SEMANTIC_SEARCH_LIMIT,
  /** 语义搜索绝对分数下限（cutoff 不低于此值） */
  minScore: 0.4,
  /** 语义搜索相对 top1 的容差：cutoff = max(minScore, top1 - topMargin) */
  topMargin: 0.045,
  /** 保底保留最相近的前 N 张（分数 >= fallbackMinScore 时） */
  fallbackTopN: 3,
  /** 保底分数下限 */
  fallbackMinScore: 0.36,
  /** 宠物语义类别筛选时每个类别的候选照片上限 */
  petSemanticLimit: 200
}

/** 人物「仅语义搜索结果」默认搜索标签 */
export const DEFAULT_PERSON_SEARCH_LABELS = ['人像', '人物', '合影', '自拍', '小孩', '婴儿', '婚礼', '人群']

/** 宠物语义类别筛选默认标签（常见动物类别） */
export const DEFAULT_PET_SEARCH_LABELS = [
  '宠物',
  '猫',
  '狗',
  '鸟',
  '马',
  '羊',
  '牛',
  '大象',
  '熊',
  '斑马',
  '长颈鹿',
  '兔子',
  '仓鼠'
]

/**
 * 语义搜索 / 自动标签可调参数（「AI 模型与设置」与「人物与宠物 → 语义搜索标签设置」共用；存 settings 表）
 */
export interface SemanticConfig {
  /** 零样本自动标签的相似度阈值（LABEL_THRESHOLD） */
  labelThreshold: number
  /** 每张照片最多打多少个 AI 标签（MAX_LABELS_PER_PHOTO） */
  maxLabelsPerPhoto: number
  /** 语义搜索返回结果上限（SEMANTIC_SEARCH_LIMIT） */
  searchLimit: number
  /** 语义搜索绝对分数下限（pickSemanticHits cutoff 下限） */
  minScore: number
  /** 语义搜索相对 top1 的容差 */
  topMargin: number
  /** 保底保留最相近的前 N 张 */
  fallbackTopN: number
  /** 保底分数下限 */
  fallbackMinScore: number
  /** 宠物语义类别筛选时每个类别的候选照片上限 */
  petSemanticLimit: number
  /** 人物「仅语义搜索结果」的默认搜索标签 */
  personSearchLabels: string[]
  /** 宠物语义类别筛选的默认标签 */
  petSearchLabels: string[]
  /** 自动标签（智能分类）词表 */
  labels: LabelPrompt[]
  /** 词表是否为用户自定义（false 表示使用内置词表） */
  customLabels: boolean
}

export interface SemanticHit {
  id: number
  score: number
}

export interface AiTaskResult {
  ok: number
  failed: number
}

/** AI 标签词表项：中文提示词（Chinese-CLIP 中文文本塔）+ 中文显示名 */
export interface LabelPrompt {
  name: string
  prompt: string
  group?: string
}

/** 宠物语义类别候选识别结果：先用常见动物类别做语义搜索得到候选照片，再只在这些照片上做宠物检测 */
export interface PetSemanticStartResult {
  taskId: number | null
  candidates: number
  queries: string[]
  perQuery: { query: string; count: number }[]
  message?: string
}

