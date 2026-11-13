/**
 * LLM 生成管线：prompt 构建 + 严格 JSON 解析 + 错误映射。
 * 全部走 dsh 会话（askSession，api.ts），本文件只做纯函数。
 * 模板依据 docs/writer-plugin-plan.md §4 + §11（四层文风装配 /
 * 双层 AI 味闸 / 不确定性进管线 / 定稿回写出处 / 合并审稿）。
 */
import {
  ARCHETYPE_IDS,
  buildAiFlavorConstraints,
  buildDoctrineBlock,
  type Archetype,
} from './style.ts'
import { GENERIC_FINGERPRINT, type QualityStats } from './quality.ts'
import type { ChapterContext } from './context.ts'

/** LLM 失败信息（fail-closed：上层把它转成 SSE error 帧或 data.fail）。 */
export interface LlmErrorInfo {
  code: string
  zh: string
  action: string
}

export const LLM_ERROR_MAP: Record<string, LlmErrorInfo> = {
  AUTH:               { code: 'AUTH',               zh: 'LLM 鉴权失败',       action: '请检查 API Key 配置' },
  MISSING_CREDENTIAL: { code: 'MISSING_CREDENTIAL', zh: '未配置 API Key',     action: '请前往设置页配置' },
  QUOTA:              { code: 'QUOTA',              zh: '额度不足',           action: '请充值或更换账号' },
  RATE_LIMIT:         { code: 'RATE_LIMIT',         zh: '限流，稍后重试',     action: '已自动退避，请点击重试' },
  CONTEXT_WINDOW_EXCEEDED: { code: 'CONTEXT_WINDOW_EXCEEDED', zh: '内容过长超出上下文', action: '请缩短 prompt 或分段生成' },
  TIMEOUT:            { code: 'TIMEOUT',            zh: '生成超时',           action: '已保留已产出部分，可续写' },
  ABORTED:            { code: 'ABORTED',            zh: '生成被中断',         action: '已保留已产出部分，可续写' },
  STREAM_CLOSED:      { code: 'STREAM_CLOSED',      zh: '流被关闭',           action: '已保留已产出部分，可续写' },
  EMPTY_RESPONSE:     { code: 'EMPTY_RESPONSE',     zh: '服务返回空内容',     action: '草稿已保留，请稍后重试' },
  MALFORMED_RESPONSE: { code: 'MALFORMED_RESPONSE', zh: '服务返回异常',       action: '草稿已保留，请稍后重试' },
  SERVER:             { code: 'SERVER',             zh: '服务异常',           action: '草稿已保留，请稍后重试' },
  INVALID_REQUEST:    { code: 'INVALID_REQUEST',    zh: '请求参数错误',       action: '请检查输入后重试' },
  NO_SESSION:         { code: 'NO_SESSION',         zh: 'dsh 会话服务未就绪', action: '请重启后重试' },
  BLOCKED:            { code: 'BLOCKED',            zh: '会话回合被阻塞',     action: '可能在等待确认，请到 dsh 会话里处理后重试' },
}

/** 从 LlmFailure.code 或兜底 fallback 获取错误信息。 */
export function resolveLlmError(code: string): LlmErrorInfo {
  return LLM_ERROR_MAP[code] ?? { code, zh: `未知错误 (${code})`, action: '请稍后重试或查看日志' }
}

// ------------------------------------------------------------------
// 严格 JSON 解析：取首个 '{' 到最后一个 '}'，字段缺失返回 null（fail-closed）
// ------------------------------------------------------------------

/** 从任意文本中抠出 JSON 对象并解析；失败返回 null。 */
export function parseJsonLoose<T>(text: string): T | null {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    return JSON.parse(text.slice(start, end + 1)) as T
  } catch {
    return null
  }
}

// ------------------------------------------------------------------
// 默认文风卡（书新建时预填，可编辑）
// ------------------------------------------------------------------

export const DEFAULT_STYLE_CARD = [
  '【文风卡（最高优先级，全书一致）】',
  '- 网文正文腔：短句为主，动作与对话推进剧情，少用心理描写与静态描写。',
  '- 每段 1–3 行；段落之间空一行；禁止 Markdown 语法（番茄正文是纯文本）。',
  '- 禁止空洞形容词堆砌（如「无比强大」「恐怖如斯」连用）、禁止总结腔（如「这告诉我们」）、禁止排比抒情。',
  '- 对话要有信息量与性格，不写寒暄废话；数字与专有名词前后一致。',
  '- 视角：默认第三人称限制视角（跟随主角），不随意跳头。',
].join('\n')

// ------------------------------------------------------------------
// 新书向导：一次产出 JSON 提案（不落库，确认才 apply）
// ------------------------------------------------------------------

export interface WizardInput {
  genre: string
  idea: string
  /** 风格偏好（自由文本，可空）。 */
  style: string
  /** 节奏偏好：默认番茄口径。 */
  pace: string
}

/** 章纲草案条目（向导/续排/新卷共用；promise/uncertainty 二期新增）。 */
export interface BeatDraft {
  no: number
  title: string
  beat: string
  hook: string
  /** 本章给读者的承诺（期待会发生什么）。 */
  promise?: string
  /** 本章新增的不确定点（信息差/反常/两难…）。 */
  uncertainty?: string
  /** 回收哪一章的 promise（章号）。 */
  payoffOf?: number
  isCool?: boolean
  isClimax?: boolean
}

export interface WizardProposal {
  names: string[]
  intro: string
  protagonist: { name: string; summary: string; tags: string[] }
  outline: { logline: string; coreConflict: string }
  volume: { title: string; summary: string }
  /** 按题材推荐的风格原型 id（确认建书时落 book.archetype）。 */
  archetype?: string
  /** 全书规划总章数（立项规模，确认建书时落 book.targetChapters）。 */
  totalChapters?: number
  beats: BeatDraft[]
}

/** 新书向导 prompt（system + user 合并为一条提交；教义置顶）。 */
export function buildWizardPrompts(input: WizardInput): string {
  return [
    buildDoctrineBlock(null),
    '',
    '你是一位资深网文主编，为「番茄小说」平台策划一本新连载。请严格按 JSON 输出，不要输出任何其他文字。',
    '要求：',
    '- 简介 intro：150–300 字，前两句必须抓人（悬念/冲突/金手指三选一开场），纯文本，禁止背景铺垫式开头。',
    '- beats：前 12 章，其中第 1 章在 beat 里写明「开头 300 字内出现钩子（入口即事件）」，第 3 章为第一个小高潮（isClimax=true），第 10 章左右安排一个明确爽点（isCool=true）。',
    '- 每个 beat 必须给 promise（本章给读者的承诺：读者会期待发生什么）和 uncertainty（本章新增的不确定点）。uncertainty 形态要多样：信息差/想要而得不到/两难抉择/反常细节，不要全写成悬念。',
    '- 每隔 2–3 个 beat 让一个 beat 的 uncertainty 明确呼应前面 beat 的 promise（草蛇灰线），必要时用 payoffOf 标注回收哪一章的 promise。',
    '- 每个 beat 的 hook 字段写清章末钩子（让读者必须往下翻的理由）。',
    '- archetype：按题材从内置原型库选一个最合适的（sharp-tongue=毒舌老炮体，都市/现实向；deadpan=白描冷面体，悬疑/正剧；chatter=生活流唠嗑体，轻喜剧/日常）。',
    '- beat.no 从 1 连续递增；标题不超过 12 字。',
    '- totalChapters：全书规划总章数（立项规模就定死，连载体量感，60–300 取整；短篇题材可低至 40）。同时让 volume.summary 末尾注明「本卷预计写到第 X 章」。',
    'JSON 结构：',
    '{"names":["书名候选x5"],"archetype":"sharp-tongue","totalChapters":120,"intro":"简介","protagonist":{"name":"主角名","summary":"主角与核心金手指速写(80-150字)","tags":["主角团","其他标签"]},"outline":{"logline":"一句话故事","coreConflict":"核心矛盾"},"volume":{"title":"第一卷标题","summary":"第一卷卷纲摘要(100-200字)"},"beats":[{"no":1,"title":"","beat":"本章发生什么(60-120字)","hook":"章末钩子","promise":"本章承诺","uncertainty":"本章新增不确定点","isCool":false,"isClimax":false}]}',
    '',
    `题材：${input.genre}`,
    `一句话点子：${input.idea}`,
    input.style ? `风格偏好：${input.style}` : '',
    `节奏：${input.pace || '番茄口径（单章 2200–2800 字，十章一爽点，章末必有钩子）'}`,
  ].filter(Boolean).join('\n')
}

/**
 * 解析单个 beat 条目（向导/续排/新卷共用）。no/title/beat 缺失 → null
 * （fail-closed）；promise/uncertainty/payoffOf 兼容缺省（旧格式仍可解析）。
 */
function parseBeatDraft(b: unknown): BeatDraft | null {
  const beat = b as Record<string, unknown>
  if (typeof beat['no'] !== 'number' || typeof beat['title'] !== 'string' || typeof beat['beat'] !== 'string') return null
  return {
    no: beat['no'],
    title: beat['title'],
    beat: beat['beat'],
    hook: typeof beat['hook'] === 'string' && beat['hook'] ? beat['hook'] : '章末留钩子',
    promise: typeof beat['promise'] === 'string' && beat['promise'] ? beat['promise'] : undefined,
    uncertainty: typeof beat['uncertainty'] === 'string' && beat['uncertainty'] ? beat['uncertainty'] : undefined,
    payoffOf: typeof beat['payoffOf'] === 'number' ? beat['payoffOf'] : undefined,
    isCool: beat['isCool'] === true,
    isClimax: beat['isClimax'] === true,
  }
}

/** 校验原型 id 是否在库内（不在则视为未推荐，调用方回落 recommendArchetype）。 */
export function parseArchetypeId(v: unknown): string | undefined {
  return typeof v === 'string' && ARCHETYPE_IDS.includes(v) ? v : undefined
}

/** 解析新书向导提案；字段缺失返回 null（PROPOSAL_INVALID）。 */
export function parseWizardProposal(text: string): WizardProposal | null {
  const raw = parseJsonLoose<Record<string, unknown>>(text)
  if (!raw) return null
  const names = raw['names']
  const intro = raw['intro']
  const protagonist = raw['protagonist'] as Record<string, unknown> | undefined
  const outline = raw['outline'] as Record<string, unknown> | undefined
  const volume = raw['volume'] as Record<string, unknown> | undefined
  const beats = raw['beats']
  if (!Array.isArray(names) || names.length === 0 || typeof intro !== 'string') return null
  if (!protagonist || typeof protagonist['name'] !== 'string') return null
  if (!outline || typeof outline['logline'] !== 'string' || typeof outline['coreConflict'] !== 'string') return null
  if (!volume || typeof volume['title'] !== 'string' || typeof volume['summary'] !== 'string') return null
  if (!Array.isArray(beats) || beats.length === 0) return null
  const parsedBeats: BeatDraft[] = []
  for (const b of beats) {
    const parsed = parseBeatDraft(b)
    if (!parsed) return null
    parsedBeats.push(parsed)
  }
  return {
    names: names.filter((n): n is string => typeof n === 'string').slice(0, 5),
    archetype: parseArchetypeId(raw['archetype']),
    totalChapters: typeof raw['totalChapters'] === 'number' && raw['totalChapters'] >= 1 ? Math.floor(raw['totalChapters']) : undefined,
    intro,
    protagonist: {
      name: protagonist['name'],
      summary: typeof protagonist['summary'] === 'string' ? protagonist['summary'] : '',
      tags: Array.isArray(protagonist['tags']) ? protagonist['tags'].filter((t): t is string => typeof t === 'string') : ['主角团'],
    },
    outline: { logline: outline['logline'], coreConflict: outline['coreConflict'] },
    volume: { title: volume['title'], summary: volume['summary'] },
    beats: parsedBeats,
  }
}

// ------------------------------------------------------------------
// 滚动续排 / 开新卷
// ------------------------------------------------------------------

export interface MoreBeatsInput {
  bookName: string
  genre: string
  logline: string
  coreConflict: string
  memorySummary: string
  /** 最近 5 个已排 beat 的摘要行。 */
  recentBeats: string[]
  /** 未回收伏笔行。 */
  openForeshadows: string[]
  startNo: number
  count: number
}

/** 卷内滚动续排：接在已有 beat 后生成 count 个新 beat。 */
export function buildMoreBeatsPrompts(input: MoreBeatsInput): string {
  return [
    buildDoctrineBlock(null),
    '',
    '你是网文主编，为一本连载小说续排章纲（beat）。严格按 JSON 输出，不要输出任何其他文字。',
    '规则：每 10 个 beat 里安排 1 个明确爽点（isCool=true）；每 30 个 1 个高潮（isClimax=true）。',
    '每个 beat 必须给 promise（本章给读者的承诺）与 uncertainty（本章新增的不确定点，形态多样：信息差/想要而得不到/两难/反常细节，不要全写成悬念）；适当时用 payoffOf 标注回收前文哪一章的 promise。每个 beat 的 hook 写清章末钩子（读者必须往下翻的理由）。',
    'JSON 结构：{"beats":[{"no":N,"title":"","beat":"本章发生什么(60-120字)","hook":"章末钩子","promise":"本章承诺","uncertainty":"本章新增不确定点","payoffOf":回收章号或省略,"isCool":false,"isClimax":false}]}',
    'title 必须写成「第N章 标题」格式（N 与 no 一致，如 no=34 则 title=「第34章 残纸落款」）。',
    '',
    `书名：${input.bookName}（题材：${input.genre}）`,
    `一句话故事：${input.logline}`,
    `核心矛盾：${input.coreConflict}`,
    input.memorySummary ? `剧情进展（全局摘要）：${input.memorySummary}` : '',
    '最近的章纲：',
    ...input.recentBeats,
    input.openForeshadows.length > 0 ? `未回收伏笔（适时推进，不要本章全收）：\n${input.openForeshadows.join('\n')}` : '',
    '',
    `请从第 ${input.startNo} 章开始续排 ${input.count} 个 beat（no 连续递增），衔接上文节奏。`,
  ].filter(Boolean).join('\n')
}

export interface NewVolumeInput extends MoreBeatsInput {
  /** 第几卷（从 1 起，调用方按 volumes.length+1 算）。 */
  volumeIndex: number
  finishedVolumes: string[]
}

/** 开新卷：出卷纲摘要 + 新卷 beat。 */
export function buildNewVolumePrompts(input: NewVolumeInput): string {
  return [
    buildDoctrineBlock(null),
    '',
    '你是网文主编，为一本连载小说开启新卷。严格按 JSON 输出，不要输出任何其他文字。',
    '输出：卷纲摘要（100–200 字，承接总纲与已完成卷）+ 前 12 个 beat。',
    '卷纲摘要末尾必须写「本卷预计写到第 X 章」（X 为本卷最后一章的章号）——上下文装配靠它判断本章属于第几卷。',
    '规则：第 1 个 beat 开新卷冲突（入口即事件）；第 6 个左右安排爽点；每个 beat 必须给 promise 与 uncertainty（形态多样，见写作教义），适当时用 payoffOf 标注回收前文 promise；每个 beat 的 hook 写清章末钩子。',
    'JSON 结构：{"volume":{"title":"卷标题","summary":"卷纲摘要"},"beats":[{"no":N,"title":"","beat":"","hook":"","promise":"","uncertainty":"","isCool":false,"isClimax":false}]}',
    '',
    `书名：${input.bookName}（题材：${input.genre}）`,
    `一句话故事：${input.logline}`,
    `核心矛盾：${input.coreConflict}`,
    input.memorySummary ? `剧情进展（全局摘要）：${input.memorySummary}` : '',
    input.finishedVolumes.length > 0 ? `已完成卷：\n${input.finishedVolumes.join('\n')}` : '',
    input.openForeshadows.length > 0 ? `未回收伏笔（新卷内推进或回收）：\n${input.openForeshadows.join('\n')}` : '',
    '',
    `新卷从第 ${input.startNo} 章开始（no 连续递增 12 个 beat）。`,
  ].filter(Boolean).join('\n')
}

export interface BeatsProposal {
  volume?: { title: string; summary: string }
  beats: BeatDraft[]
}

/** 解析续排/新卷提案。 */
export function parseBeatsProposal(text: string, withVolume: boolean): BeatsProposal | null {
  const raw = parseJsonLoose<Record<string, unknown>>(text)
  if (!raw) return null
  const beats = raw['beats']
  if (!Array.isArray(beats) || beats.length === 0) return null
  const parsedBeats: BeatDraft[] = []
  for (const b of beats) {
    const parsed = parseBeatDraft(b)
    if (!parsed) return null
    parsedBeats.push(parsed)
  }
  if (withVolume) {
    const volume = raw['volume'] as Record<string, unknown> | undefined
    if (!volume || typeof volume['title'] !== 'string' || typeof volume['summary'] !== 'string') return null
    return { volume: { title: volume['title'], summary: volume['summary'] }, beats: parsedBeats }
  }
  return { beats: parsedBeats }
}

// ------------------------------------------------------------------
// 逐章生成：四层文风装配 + 召回升级（plan §4.2 + §11.2 + §11.4）
// 装配顺序：[写作教义+风格原型] → [作者档案] → [叙述契约] → [文风卡]
//   → [本章任务] → [设定装配] → [前情] → [伏笔] → [去AI味硬约束] → [输出要求]
// ------------------------------------------------------------------

/** 设定条目（装配输入的最小面）。 */
export interface AssembleSetting {
  kind: string
  name: string
  summary: string
  tags: string[]
  state?: string
  /** 角色知情边界（kind=character；审稿 KNOWLEDGE_LEAK 的判定依据）。 */
  knownBy?: string[]
  /** 失效条目（出处章节被重写/大改）：召回降级为仅名称+待复核标记。 */
  stale?: boolean
}

export interface ChapterPromptInput {
  styleCard: string
  /** 风格原型（book.archetype；null = 一期通用腔，只出教义）。 */
  archetype: Archetype | null
  /** 作者档案（global KV；审美取向/题材偏好/口头禅禁忌，可空）。 */
  authorProfile: string
  /** 叙述契约（book.narrator：人称/限知范围/时距/时态，可空）。 */
  narrator: string
  chapterNo: number
  chapterTitle: string
  beatText: string
  hookText: string
  /** 本章给读者的承诺（beat.promise，可空）。 */
  promise: string
  /** 本章核心不确定点（beat.uncertainty，可空）。 */
  uncertainty: string
  isCool: boolean
  targetWords: number
  /** 黄金三章专项要求（第 1–3 章）。 */
  goldenRule: string
  /** 分层检索产物（P0 必读 / P1 相关 / P2 背景 + 仅名称设定）。 */
  context: ChapterContext
  /** 上一稿质检问题（重写时逐条修复，可空）。 */
  repairNotes?: string[]
}

/**
 * 组装单章 prompt。上下文由 context.ts 分层检索后传入：
 * P0 必读 / P1 相关 / P2 背景 / 仅名称，不再全量注入设定。
 */
export function buildChapterPrompts(input: ChapterPromptInput): string {
  const parts: string[] = []
  // 四层装配 1+2：写作教义（写什么）+ 风格原型（怎么写）
  parts.push(buildDoctrineBlock(input.archetype))
  // 3：作者档案
  if (input.authorProfile) parts.push(`\n【作者档案（作者一贯的审美与禁忌）】\n${input.authorProfile.slice(0, 600)}`)
  // 4：叙述契约
  if (input.narrator) parts.push(`【叙述契约（全书一致）】${input.narrator}`)
  // 5：文风卡
  parts.push(input.styleCard)
  parts.push('')
  parts.push(`【本章任务】第 ${input.chapterNo} 章《${input.chapterTitle}》`)
  parts.push(`剧情任务：${input.beatText}`)
  if (input.promise) parts.push(`本章承诺（读者会期待发生的事，必须兑现或推进）：${input.promise}`)
  if (input.uncertainty) parts.push(`本章核心不确定点（围绕它展开，可再加新的）：${input.uncertainty}`)
  parts.push(`章末钩子：${input.hookText}`)
  if (input.isCool) parts.push('本章是爽点章：必须给出明确的情绪爆点/打脸/收获，压—扬曲线在章内完成。')
  if (input.goldenRule) parts.push(input.goldenRule)
  parts.push('写法自检：第一段就要有事发生（入口即事件）；每 ~500 字回头检查是否制造了新的不确定（信息差/两难/反常/想要而得不到）；细节落到具体名词、精确数字、可感知动作上。')
  parts.push(`目标字数：本章正文（含标点）不得低于 ${input.targetWords} 字，写到 ${input.targetWords}–${input.targetWords + 800} 字之间。字数不足视为任务未完成——用具体情节、动作与对话撑够篇幅，不要注水，也不要提前收束本章。`)
  // 重写修复清单：只列问题，不重写无关段落
  if (input.repairNotes && input.repairNotes.length > 0) {
    parts.push('\n【上一稿质检问题（逐条修复，不要重写无关段落）】')
    for (const line of input.repairNotes) parts.push(`- ${line}`)
  }
  // 分层上下文
  if (input.context.p0.length > 0) parts.push(`\n【上下文·必读】\n${input.context.p0.map(i => i.text).join('\n')}`)
  if (input.context.p1.length > 0) parts.push(`【上下文·相关】\n${input.context.p1.map(i => i.text).join('\n')}`)
  if (input.context.p2.length > 0) parts.push(`【上下文·背景（仅作一致性参照，不要展开）】\n${input.context.p2.map(i => i.text).join('\n')}`)
  if (input.context.nameOnly.length > 0) parts.push(`【其余已有设定（仅名称，如需提及请与前文一致）】${input.context.nameOnly.join('、')}`)
  // 渐进开放：超前的设定只给名字，明确禁止点破，否则等于把本卷的悬念提前拆了
  if (input.context.withheld.length > 0) {
    const lines = input.context.withheld.map(w => `${w.name}（第 ${w.fromVolume} 卷起揭晓）`)
    parts.push([
      '【本卷尚未揭晓的设定（可埋线、可让读者感到不对劲，但**不得写出其内容、不得点破、不得让角色说出真相**）】',
      lines.join('、'),
    ].join('\n'))
  }
  // 四层装配 6：去 AI 味硬约束（阈值随原型指纹）
  parts.push(buildAiFlavorConstraints(input.archetype))
  parts.push([
    '\n【输出要求】',
    '1. 直接输出本章正文：纯文本段落，不要任何 Markdown 语法、不要输出章节标题行。',
    '2. 每段 1–3 行，段落之间空一行。',
    '3. 正文写完后，另起一行输出结尾承诺强度自评标记：[[HOOK:ok]] 或 [[HOOK:bad]]（ok = 结尾让读者必须往下翻；bad = 平收或只是套路悬念）。',
    '4. 不要调用任何工具、不要输出执行计划、任务总结或任何解释。',
  ].join('\n'))
  return parts.join('\n')
}

/** 剥离结尾自评标记，返回 {content, hookOk}。找不到标记时 hookOk 为 undefined。 */
export function stripHookMark(text: string): { content: string; hookOk?: boolean } {
  const m = text.match(/\[\[HOOK:(ok|bad)\]\]/)
  if (!m) return { content: text.trim(), hookOk: undefined }
  return { content: text.replace(m[0], '').trim(), hookOk: m[1] === 'ok' }
}

// ------------------------------------------------------------------
// 审稿合并：单次 askSession 合并三类审查（plan §11.5）
//   AI 味（按原型校准）+ 不确定密度（500 字分窗）+ 连续性（时间/知情）
// ------------------------------------------------------------------

/** 审稿所需的设定切片（character 条目带 knownBy 才能查知情越界）。 */
export interface ReviewSetting {
  kind: string
  name: string
  summary: string
  /** 该角色已知信息边界（KNOWLEDGE_LEAK 判定依据）。 */
  knownBy?: string[]
}

/** 时间锚（与 domain TimelineAnchor 同构，相对表述全 string）。 */
export interface ReviewAnchor {
  scene?: string
  start: string
  gap: string
  duration: string
  end: string
}

export interface ReviewInput {
  chapterNo: number
  chapterTitle: string
  content: string
  archetype: Archetype | null
  /** 第一层程序闸结果：统计指纹 + 命中词表（AI 校准用，不要重复报同位置）。 */
  firstLayer: { stats: QualityStats; flavorHits: string[] }
  settings: ReviewSetting[]
  /** 未完整注入的其余设定（仅名称，供一致性参照）。 */
  otherSettingNames?: string[]
  /** 最近几章时间锚（供对照检测时间漂移），近章在前。 */
  recentTimelines: { no: number; anchors: ReviewAnchor[] }[]
  /** 最近几章摘要（供连续性参照），近章在前。 */
  recentSummaries: { no: number; summary: string }[]
}

/** 审稿 issue。level：block=事实错误（时间线硬矛盾/知情越界）；文风一律 warn/info。 */
export interface ReviewIssue {
  level: 'block' | 'warn' | 'info'
  code: string
  message: string
  /** 原文逐字摘录（≤60 字），没有原文依据的问题不允许带此字段外的话。 */
  evidence?: string
  /** 具体到句的改法。 */
  suggestion?: string
}

/** 500 字分窗的不确定密度记录。 */
export interface ReviewWindow {
  window: string
  hasNew: boolean
  note?: string
}

export interface ReviewResult {
  issues: ReviewIssue[]
  windows: ReviewWindow[]
  /** 结尾承诺强度（AI 复核，可与生成自评 [[HOOK]] 交叉）。 */
  hookStrength?: 'ok' | 'bad'
}

/** 审稿合并 prompt：按原型指纹校准期望，全部 issue 必须带原文依据。 */
export function buildReviewPrompts(input: ReviewInput): string {
  const fp = input.archetype?.fingerprint ?? GENERIC_FINGERPRINT
  const styleName = input.archetype ? `${input.archetype.name}（${input.archetype.id}）` : '通用腔（未指定原型）'
  const parts: string[] = []
  parts.push([
    '你是通俗小说的审稿编辑。对给定章节做三类审查，合并成一份 JSON 报告，不要输出任何其他文字：',
    'A. AI 味文风（AI_TONE / DIALOGUE / EMOTION / STRUCTURE）',
    'B. 不确定密度（UNCERTAINTY_FLAT）——按 ~500 字分窗逐窗检查',
    'C. 连续性（TIMELINE_DRIFT / KNOWLEDGE_LEAK）',
    '',
    'JSON 结构：',
    '{"issues":[{"level":"block|warn|info","code":"AI_TONE|DIALOGUE|EMOTION|STRUCTURE|UNCERTAINTY_FLAT|TIMELINE_DRIFT|KNOWLEDGE_LEAK","message":"问题概述","evidence":"原文逐字摘录≤60字","suggestion":"具体到句的改法"}],"windows":[{"window":"1","hasNew":true,"note":"该窗新增的不确定点"}],"hookStrength":"ok|bad"}',
    '',
    '硬规则：',
    '- 每个 issue 必须带 evidence（从正文逐字摘录 ≤60 字）；找不到原文依据就不要报这条。suggestion 必须具体到句，不要写「加强描写」这类空话。',
    '- block 只留给事实错误：TIMELINE_DRIFT（时间线硬矛盾）、KNOWLEDGE_LEAK（角色说了不该知道的信息）。文风问题一律 warn 或 info，永远不许 block。',
    '- 第一层程序闸已命中以下词表，你可以复核但不要重复罗列相同位置：' + (input.firstLayer.flavorHits.join('、') || '（无）'),
    '- 第一层统计（供校准，不必复述）：句长标准差 ' + input.firstLayer.stats.sentenceStd.toFixed(1) + '，段落变异系数 ' + input.firstLayer.stats.paraCv.toFixed(2) + '，疑似排比组 ' + input.firstLayer.stats.parallelismRuns + '，疑似升华式结尾段 ' + input.firstLayer.stats.sublimationParas + '。',
    '',
    `原型校准（本章按「${styleName}」的期望审查，不要用别的腔调标准苛责）：`,
    `- 口语词密度期望 ${fp.colloquialPer1k[0]}–${fp.colloquialPer1k[1]} 个/千字；低于下限才报 AI_TONE（书面腔）。`,
    `- 具体细节（名词+数字+动作）期望 ≥ ${fp.concreteDetailPer1kMin} 处/千字；不足才报 STRUCTURE。`,
    `- 句长波动期望标准差 ≥ ${fp.sentenceLenStdMin}，段落节奏变异系数 ≥ ${fp.paraCvMin}；明显低于才报 AI_TONE，且必须指出重复的句式节奏并给改写句。`,
    '- 对话审查 DIALOGUE：各角色说话方式是否可区分、是否都在「传声筒」（只为解释设定）；情感审查 EMOTION：情绪是否被直接说破而非通过动作细节呈现。',
    '',
    '不确定密度审查：把正文按每约 500 字分窗（从第 1 窗编号，windows 数组必须覆盖全部正文），逐窗判断该窗是否「新增」了不确定——信息差/两难/反常/想要而得不到，悬念钩子只是其中一种。连续 2 窗无新增 → 加一条 UNCERTAINTY_FLAT（level=warn）。注意：日常细节里的小不对劲也算新增，不要只认强钩子。',
    '',
    '连续性审查：',
    '- 对照下方近章时间锚，本章若与之矛盾（如时长/先后/昼夜对不上）报 TIMELINE_DRIFT。',
    '- 对照角色 knownBy 边界：角色提到/利用了他不该知道的信息报 KNOWLEDGE_LEAK（level=block）。',
  ].join('\n'))

  if (input.recentTimelines.length > 0) {
    parts.push('\n【近章时间锚（近章在前）】')
    for (const t of input.recentTimelines) {
      const lines = t.anchors.map(a => `  - ${a.scene ? `${a.scene}：` : ''}开始=${a.start}；间隔=${a.gap}；时长=${a.duration}；结束=${a.end}`)
      parts.push(`第 ${t.no} 章：\n${lines.join('\n')}`)
    }
  }
  const chars = input.settings.filter(s => s.kind === 'character')
  if (chars.length > 0) {
    parts.push('\n【角色知情边界（knownBy = 该角色已知道的信息）】')
    for (const c of chars) {
      parts.push(`- ${c.name}：${c.summary.slice(0, 80)}${c.knownBy && c.knownBy.length > 0 ? `。已知道：${c.knownBy.join('；')}` : '。（无已知信息记录，谨慎判 KNOWLEDGE_LEAK）'}`)
    }
  }
  if (input.otherSettingNames && input.otherSettingNames.length > 0) {
    parts.push(`\n【其余设定名称（未在正文出现，仅供一致性参照）】${input.otherSettingNames.join('、')}`)
  }
  if (input.recentSummaries.length > 0) {
    parts.push('\n【近章摘要（连续性参照）】')
    for (const s of input.recentSummaries) parts.push(`- 第 ${s.no} 章：${s.summary.slice(0, 150)}`)
  }
  parts.push(`\n第 ${input.chapterNo} 章《${input.chapterTitle}》正文：`)
  parts.push(input.content)
  return parts.join('\n')
}

const REVIEW_LEVELS = ['block', 'warn', 'info'] as const
const REVIEW_CODES = ['AI_TONE', 'DIALOGUE', 'EMOTION', 'STRUCTURE', 'UNCERTAINTY_FLAT', 'TIMELINE_DRIFT', 'KNOWLEDGE_LEAK'] as const

/** 解析审稿合并结果；含 UNCERTAINTY_FLAT 程序侧兜底（AI 漏报但分窗数据显示连续 2 窗无新增时补一条）。 */
export function parseReviewResult(text: string): ReviewResult {
  const out: ReviewResult = { issues: [], windows: [] }
  const raw = parseJsonLoose<Record<string, unknown>>(text)
  if (!raw) return out
  if (Array.isArray(raw['issues'])) {
    for (const it of raw['issues']) {
      const rec = it as Record<string, unknown>
      if (typeof rec['code'] !== 'string' || typeof rec['message'] !== 'string') continue
      const lv = typeof rec['level'] === 'string' && (REVIEW_LEVELS as readonly string[]).includes(rec['level'])
        ? rec['level'] as ReviewIssue['level'] : 'info'
      const code = (REVIEW_CODES as readonly string[]).includes(rec['code']) ? rec['code'] : 'AI_TONE'
      out.issues.push({
        level: lv,
        code,
        message: rec['message'],
        evidence: typeof rec['evidence'] === 'string' && rec['evidence'].trim() ? rec['evidence'].slice(0, 60) : undefined,
        suggestion: typeof rec['suggestion'] === 'string' && rec['suggestion'].trim() ? rec['suggestion'] : undefined,
      })
    }
  }
  if (Array.isArray(raw['windows'])) {
    for (const w of raw['windows']) {
      const rec = w as Record<string, unknown>
      if (rec['window'] === undefined) continue
      out.windows.push({
        window: String(rec['window']),
        hasNew: rec['hasNew'] === true,
        note: typeof rec['note'] === 'string' ? rec['note'] : undefined,
      })
    }
  }
  if (raw['hookStrength'] === 'ok' || raw['hookStrength'] === 'bad') out.hookStrength = raw['hookStrength']
  // 兜底：AI 没报 UNCERTAINTY_FLAT，但分窗数据显示连续 2 窗无新增 → 程序补一条
  let flatRun = 0
  let flatFrom = 0
  for (let i = 0; i < out.windows.length; i++) {
    flatRun = out.windows[i].hasNew ? 0 : flatRun + 1
    if (flatRun >= 2) { flatFrom = i - 1; break }
  }
  if (flatRun >= 2 && !out.issues.some(i => i.code === 'UNCERTAINTY_FLAT')) {
    out.issues.push({
      level: 'warn',
      code: 'UNCERTAINTY_FLAT',
      message: `第 ${flatFrom + 1}–${flatFrom + 2} 窗（约 ${(flatFrom) * 500 + 1}–${(flatFrom + 2) * 500} 字）连续无新增不确定点`,
      suggestion: '在平段中埋一个小不对劲：反常细节、人物的小算盘、没被回答的问题',
    })
  }
  return out
}

// ------------------------------------------------------------------
// 段级改写（M2）：选中一段 → 按一句话要求改写，只动这一段
//   与「重新生成本章」的区别：不重写整章、不动章纲、不落质检，
//   改完把文本回填到选区，交给人工判断（程序不自动采纳）。
// ------------------------------------------------------------------

export interface RewriteInput {
  /** 选中原文（已由调用方 trim 与长度校验）。 */
  text: string
  /** 用户改写要求，一句话（如「更紧凑」「加强冲突」「去掉解说腔」）。 */
  instruction: string
  chapterNo?: number
  /** 本章任务与章末钩子（给改写定方向，可空）。 */
  beatText?: string
  hookText?: string
  /** 选区在已保存正文里的前文末尾（≤200 字，可空）。 */
  before?: string
  /** 选区后文开头（≤200 字，可空）。 */
  after?: string
  /** 正文里实际出现的设定（只给相关的几条，避免把全量设定塞进来）。 */
  settings?: ReviewSetting[]
  /** 目标字数（默认按原文长度算）。 */
  targetWords?: number
  archetype?: Archetype | null
  /** 文风卡（book.styleCard，可空）。 */
  styleCard?: string
}

/** 改写目标字数的下限/上限（按原文长度推导，允许 ±30% 浮动）。 */
export function rewriteWordBudget(len: number): { min: number; max: number } {
  const base = Math.max(30, len)
  return { min: Math.round(base * 0.7), max: Math.round(base * 1.3) }
}

/**
 * 段级改写 prompt。刻意不复用整章生成的教义块：改写要「贴着原文改」，
 * 塞进全套写作教义会诱导模型另起炉灶重写整段情节。
 */
export function buildRewritePrompts(input: RewriteInput): string {
  const budget = rewriteWordBudget(input.text.length)
  const parts: string[] = []
  parts.push([
    '你是通俗小说的改稿编辑。按作者要求改写给定段落，**只输出改写后的正文**。',
    '不要解释改了什么、不要加标题、不要用 Markdown、不要用引号把整段包起来，也不要输出「改写后：」这类前缀。',
  ].join('\n'))

  parts.push([
    '\n【硬约束（违反即视为任务失败）】',
    '1. 只改这一段：保留全部人名、地名、专有名词、数字与原作设定，不得新增原作没有的人物、情节或设定。',
    '2. 维持原有叙述人称、时距与限知范围，不得切换到别的角色视角。',
    '3. 段的开头要承接前文最后一个动作/情绪，段的结尾不要提前收束本章（不要写成总结句）。',
    `4. 字数控制在 ${budget.min}–${budget.max} 字之间（原文 ${input.text.length} 字）。`,
    '5. 不要把原文改写成大纲、台词表或分点罗列，也不要在结尾加任何说明性括号。',
  ].join('\n'))

  if (input.styleCard) parts.push(`\n【文风要求】\n${input.styleCard.slice(0, 800)}`)
  if (input.chapterNo != null) parts.push(`【本章定位】第 ${input.chapterNo} 章`)
  if (input.beatText) parts.push(`本章剧情任务：${input.beatText}`)
  if (input.hookText) parts.push(`章末钩子：${input.hookText}`)
  if (input.settings && input.settings.length > 0) {
    const lines = input.settings.map(s => `- ${s.name}（${s.kind}）：${s.summary}`)
    parts.push(`【相关设定（保持一致，不要展开解释）】\n${lines.join('\n')}`)
  }
  if (input.before) parts.push(`【前文末尾（衔接用，不要复述）】\n…${input.before}`)
  if (input.after) parts.push(`【后文开头（不要与之重复）】\n${input.after}…`)

  parts.push(`\n【改写要求】${input.instruction}`)
  parts.push(`\n【待改写原文】\n${input.text}`)
  return parts.join('\n')
}

/**
 * 清洗改写输出：标题行 / 代码围栏 / 「改写后：」前缀 / 整体包裹的引号。
 * 返回空串表示这次输出不可用（由调用方按 EMPTY_RESPONSE 处理，不静默替换选区）。
 */
export function parseRewriteText(raw: string): string {
  let t = raw.trim()
  if (!t) return ''
  // 整段代码围栏
  const fence = /^```[a-zA-Z]*\n([\s\S]*?)\n```$/.exec(t)
  if (fence) t = fence[1].trim()
  // 行内围栏
  t = t.replace(/^```[a-zA-Z]*\s*/u, '').replace(/```\s*$/u, '').trim()
  // 「改写后：」/「改写如下：」等前缀（只剥开头一处）
  t = t.replace(/^(改写后|改写如下|修改后|改后)\s*[:：]\s*/u, '')
  // 去掉整体包裹的 ASCII 引号（模型偶尔会加）。
  // 刻意不处理 「」『』“”：中文小说整段就是一句对白时会合法地以引号首尾，
  // 剥掉会把对白符号吃掉。
  const wrapped = /^"([\s\S]*)"$/u.exec(t)
  if (wrapped) t = wrapped[1].trim()
  return t.trim()
}

// ------------------------------------------------------------------
// 全书体检（跨章一致性快检：与单章审稿互补，只报跨章矛盾）
// ------------------------------------------------------------------

/** 全书体检单章输入：章文 + 精简上下文（设定面/近章摘要/时间锚/未回收伏笔）。 */
export interface InspectInput {
  bookName: string
  chapterNo: number
  chapterTitle: string
  content: string
  settings: { kind: string; name: string; summary: string; knownBy?: string[] }[]
  recentSummaries: { no: number; summary: string }[]
  recentTimelines: { no: number; anchors: ReviewAnchor[] }[]
  openForeshadows: { desc: string; plantedAt: number; suggestPayoffAt?: number }[]
  /**
   * 长章分段信息（超长正文按段分别送审时给出）：
   * `index` 从 1 起，`count` 为总段数。缺省 = 整章一次送审。
   */
  segment?: { index: number; count: number }
}

/** 体检 issue（type 中文标签由前端映射；LENGTH 仅程序侧产出）。 */
export interface InspectIssue {
  severity: 'high' | 'mid' | 'low'
  type: 'CONTINUITY' | 'TIMELINE' | 'CHARACTER' | 'FORESHADOW' | 'STYLE' | 'LENGTH'
  message: string
  /** 本章正文逐字摘录（≤60 字）。 */
  evidence?: string
}

/** 全书体检 prompt：快检口径——宁缺毋滥，只报有依据的跨章矛盾，不报文风细节与剧情建议。 */
export function buildInspectPrompts(input: InspectInput): string {
  const parts: string[] = []
  const seg = input.segment
  const segNote = seg && seg.count > 1
    ? `\n注意：本章正文较长，本次只送审第 ${seg.index}/${seg.count} 段（段间有重叠）；只报本段内有原文依据的问题，不要臆测未送审部分。`
    : ''
  parts.push([
    `你是连载小说《${input.bookName}》的连续性审校，对给定章节做跨章一致性快检，输出 JSON（无问题输出 {"issues":[]}），不要输出任何其他文字。`,
    '',
    '只报「有本章原文或前文/设定依据的确定问题」，宁缺毋滥：不报文风细节、不报剧情建议、不报单章内的表达问题（那是审稿编辑的事）。',
    '类型：',
    '- CHARACTER：人物姓名/称谓/关系/能力与人设前后矛盾（对照设定集与前文摘要）',
    '- TIMELINE：时间线硬矛盾（昼夜/时长/先后对不上，对照近章时间锚）',
    '- CONTINUITY：情节/物品/位置与前文矛盾（如上一章明确在 A 地、本章无交代出现在 B 地）',
    '- FORESHADOW：本章明显应当回收的伏笔被遗忘（对照未回收伏笔账，仅在情节点明确对应时才报）',
    '- STYLE：明显文风漂移（人称突变/叙述视角跳跃，而非措辞差异）',
    '严重度：high=硬矛盾（必须改）；mid=疑似矛盾（需作者复核）；low=轻微瑕疵。',
    '',
    '硬规则：每条 issue 必须带 evidence（从本章正文逐字摘录 ≤60 字），message 说清与哪一章或哪条设定矛盾；给不出依据就不要报。',
    'JSON 结构：',
    '{"issues":[{"severity":"high|mid|low","type":"CHARACTER|TIMELINE|CONTINUITY|FORESHADOW|STYLE","message":"问题描述（指明矛盾对象）","evidence":"原文逐字摘录≤60字"}]}',
    segNote,
  ].filter(line => line !== '').join('\n'))
  if (input.settings.length > 0) {
    parts.push('\n【设定集】')
    for (const s of input.settings.slice(0, 12)) {
      parts.push(`- [${s.kind}] ${s.name}：${s.summary.slice(0, 100)}${s.knownBy && s.knownBy.length > 0 ? `。已知道：${s.knownBy.join('；')}` : ''}`)
    }
  }
  if (input.recentSummaries.length > 0) {
    parts.push('\n【近章摘要（近章在前）】')
    for (const s of input.recentSummaries) parts.push(`- 第 ${s.no} 章：${s.summary.slice(0, 150)}`)
  }
  if (input.recentTimelines.length > 0) {
    parts.push('\n【近章时间锚（近章在前）】')
    for (const t of input.recentTimelines) {
      const lines = t.anchors.map(a => `  - ${a.scene ? `${a.scene}：` : ''}开始=${a.start}；间隔=${a.gap}；时长=${a.duration}；结束=${a.end}`)
      parts.push(`第 ${t.no} 章：\n${lines.join('\n')}`)
    }
  }
  if (input.openForeshadows.length > 0) {
    parts.push('\n【未回收伏笔账】')
    for (const f of input.openForeshadows.slice(0, 20)) {
      parts.push(`- 第 ${f.plantedAt} 章埋下：${f.desc.slice(0, 80)}${f.suggestPayoffAt ? `（建议第 ${f.suggestPayoffAt} 章前后回收）` : ''}`)
    }
  }
  parts.push(`\n第 ${input.chapterNo} 章《${input.chapterTitle}》正文：`)
  parts.push(input.content)
  return parts.join('\n')
}

const INSPECT_SEVERITIES = ['high', 'mid', 'low'] as const
const INSPECT_TYPES = ['CONTINUITY', 'TIMELINE', 'CHARACTER', 'FORESHADOW', 'STYLE'] as const

/** 体检解析结果：`parsed=false` 表示模型没给出可解析的 JSON（≠ 没问题）。 */
export interface InspectParseResult {
  issues: InspectIssue[]
  parsed: boolean
}

/** 解析体检结果（不再静默吞错：结构异常由调用方按「审查失败」处理，可重试）。 */
export function parseInspectResult(text: string): InspectParseResult {
  const raw = parseJsonLoose<Record<string, unknown>>(text)
  if (!raw || !Array.isArray(raw['issues'])) return { issues: [], parsed: false }
  const out: InspectIssue[] = []
  for (const it of raw['issues']) {
    const rec = it as Record<string, unknown>
    if (typeof rec['message'] !== 'string' || !rec['message'].trim()) continue
    const sev = typeof rec['severity'] === 'string' && (INSPECT_SEVERITIES as readonly string[]).includes(rec['severity'])
      ? rec['severity'] as InspectIssue['severity'] : 'mid'
    const type = typeof rec['type'] === 'string' && (INSPECT_TYPES as readonly string[]).includes(rec['type'])
      ? rec['type'] as InspectIssue['type'] : 'CONTINUITY'
    out.push({
      severity: sev,
      type,
      message: rec['message'].slice(0, 300),
      evidence: typeof rec['evidence'] === 'string' && rec['evidence'].trim() ? rec['evidence'].slice(0, 60) : undefined,
    })
  }
  return { issues: out, parsed: true }
}

// ------------------------------------------------------------------
// 定稿回写：一次 askSession 提取结构化记忆（plan §4.2 + §11.4 出处/时间锚）
// ------------------------------------------------------------------

export interface FinalizeInput {
  chapterNo: number
  chapterTitle: string
  content: string
  /** 现有设定条目名列表（避免重复建条目）。 */
  knownSettings: string[]
  /**
   * 仍未回收的伏笔清单（按编号传入 prompt）。
   * 让模型从**已有编号**里挑本章真正兑现的，而不是自己编描述——编号匹配不会错位。
   */
  openForeshadows?: { no: number; desc: string; plantedAt: number }[]
}

/** 定稿回写 prompt：提取本章摘要/人物状态变化/新设定/新伏笔/知情更新/时间锚/已回收伏笔，全部带原文出处。 */
export function buildFinalizePrompts(input: FinalizeInput): string {
  const openFores = input.openForeshadows ?? []
  const lines = [
    '你是小说连载的记忆管理员。阅读本章正文，提取结构化记忆。严格按 JSON 输出，不要输出任何其他文字。',
    'JSON 结构：',
    '{"summary":"本章摘要(80-150字,第三人称,含关键结果)","paidForeshadows":[已回收伏笔的编号],"characterStateChanges":[{"name":"已有设定中的角色名","state":"本章结束时的状态(位置/伤势/实力/关系变化)","quote":"支撑该状态的原文摘录(≤60字)"}],"knowledgeUpdates":[{"name":"角色名","fact":"该角色本章新得知的事实(一句话)"}],"newSettings":[{"kind":"character|world|item|faction","name":"","summary":"50-100字","tags":["标签"],"quote":"该条目首次出现的原文摘录(≤60字)"}],"newForeshadows":[{"desc":"新埋伏笔描述","suggestPayoffAt":预估回收章号,"quote":"埋伏笔处的原文摘录(≤60字)"}],"timeline":[{"scene":"场景名(可省略)","start":"该场景开始时的时间表述","gap":"与上一场景的时间间隔","duration":"场景持续时长","end":"场景结束时的时间表述"}],"hookOk":true/false}',
    '规则：',
    '- paidForeshadows 只能填【待回收伏笔清单】里的编号（整数数组）。只填本章正文里**明确兑现、揭晓或彻底关闭**的；只是提到、铺垫、暗示但没兑现的一律不填。没有就填 []。',
    '- characterStateChanges 只写已有设定条目里的角色；newSettings 只收本章新出现且后续会用到的条目（3 个以内）。',
    '- quote 一律逐字摘录原文、不超过 60 字；找不到就省略该字段，不要编造。',
    '- knowledgeUpdates 只记「角色第一次知道」的信息差（谁知道了什么秘密/消息），公共事件不用记（3 个以内）。',
    '- timeline 按场景顺序列时间锚，时间表述用相对说法（如「入夜」「第三天上午」「约半炷香」），不要编造具体日期。',
    '- summary 要能独立当「前情提要」用。',
    '',
    `第 ${input.chapterNo} 章《${input.chapterTitle}》正文：`,
    input.content,
    '',
    `已有设定条目：${input.knownSettings.join('、') || '（无）'}`,
  ]
  if (openFores.length > 0) {
    lines.push(
      '',
      '【待回收伏笔清单】（paidForeshadows 只能引用这里的编号）',
      ...openFores.map(f => `[${f.no}] 第 ${f.plantedAt} 章埋下：${f.desc}`),
    )
  }
  return lines.join('\n')
}

/** 时间锚（与 domain TimelineAnchor 同构；LLM 缺 gap/duration 时程序兜底空串）。 */
export interface FinalizeAnchor {
  scene?: string
  start: string
  gap: string
  duration: string
  end: string
}

export interface FinalizeExtract {
  summary: string
  /** 本章回收的伏笔编号（对应 buildFinalizePrompts 传入的 openForeshadows[].no）。 */
  paidForeshadowNos: number[]
  characterStateChanges: { name: string; state: string; quote?: string }[]
  knowledgeUpdates: { name: string; fact: string }[]
  newSettings: { kind: string; name: string; summary: string; tags: string[]; quote?: string }[]
  newForeshadows: { desc: string; suggestPayoffAt?: number; quote?: string }[]
  timeline: FinalizeAnchor[]
}

/** 解析定稿回写提取；summary 缺失即视为失败（fail-closed，正文保留、标「摘要未提取」）。 */
export function parseFinalizeExtract(text: string): FinalizeExtract | null {
  const raw = parseJsonLoose<Record<string, unknown>>(text)
  if (!raw) return null
  if (typeof raw['summary'] !== 'string' || !raw['summary'].trim()) return null
  const out: FinalizeExtract = {
    summary: raw['summary'].trim(),
    paidForeshadowNos: [],
    characterStateChanges: [],
    knowledgeUpdates: [],
    newSettings: [],
    newForeshadows: [],
    timeline: [],
  }
  // 已回收伏笔：只收正整数编号，去重；调用方再按清单长度过滤（越界一律丢弃，宁少不多）
  const paid = raw['paidForeshadows']
  if (Array.isArray(paid)) {
    for (const v of paid) {
      const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v.trim()) : NaN
      if (Number.isInteger(n) && n > 0 && !out.paidForeshadowNos.includes(n)) out.paidForeshadowNos.push(n)
    }
  }
  // 出处 quote：逐字摘录 ≤60 字，缺失/非字符串一律省略（sourceChapterNo 由程序侧填，不需 LLM）
  const quoteOf = (rec: Record<string, unknown>): string | undefined =>
    typeof rec['quote'] === 'string' && rec['quote'].trim() ? rec['quote'].slice(0, 60) : undefined
  const states = raw['characterStateChanges']
  if (Array.isArray(states)) {
    for (const s of states) {
      const rec = s as Record<string, unknown>
      if (typeof rec['name'] === 'string' && typeof rec['state'] === 'string') {
        out.characterStateChanges.push({ name: rec['name'], state: rec['state'], quote: quoteOf(rec) })
      }
    }
  }
  const knowledge = raw['knowledgeUpdates']
  if (Array.isArray(knowledge)) {
    for (const k of knowledge) {
      const rec = k as Record<string, unknown>
      if (typeof rec['name'] === 'string' && typeof rec['fact'] === 'string' && rec['fact'].trim()) {
        out.knowledgeUpdates.push({ name: rec['name'], fact: rec['fact'].slice(0, 100) })
      }
    }
  }
  const settings = raw['newSettings']
  if (Array.isArray(settings)) {
    for (const s of settings) {
      const rec = s as Record<string, unknown>
      if (typeof rec['name'] === 'string' && typeof rec['summary'] === 'string') {
        const kind = typeof rec['kind'] === 'string' && ['character', 'world', 'item', 'faction'].includes(rec['kind'])
          ? rec['kind'] : 'world'
        out.newSettings.push({
          kind,
          name: rec['name'],
          summary: rec['summary'],
          tags: Array.isArray(rec['tags']) ? rec['tags'].filter((t): t is string => typeof t === 'string') : [],
          quote: quoteOf(rec),
        })
      }
    }
  }
  const foreshadows = raw['newForeshadows']
  if (Array.isArray(foreshadows)) {
    for (const f of foreshadows) {
      const rec = f as Record<string, unknown>
      if (typeof rec['desc'] === 'string') {
        out.newForeshadows.push({
          desc: rec['desc'],
          suggestPayoffAt: typeof rec['suggestPayoffAt'] === 'number' ? rec['suggestPayoffAt'] : undefined,
          quote: quoteOf(rec),
        })
      }
    }
  }
  const timeline = raw['timeline']
  if (Array.isArray(timeline)) {
    for (const t of timeline) {
      const rec = t as Record<string, unknown>
      // start/end 是锚点最小集；gap/duration 缺失兜底空串（相对表述，无法推断就留空）
      if (typeof rec['start'] === 'string' && rec['start'].trim() && typeof rec['end'] === 'string' && rec['end'].trim()) {
        out.timeline.push({
          scene: typeof rec['scene'] === 'string' && rec['scene'].trim() ? rec['scene'] : undefined,
          start: rec['start'].trim(),
          gap: typeof rec['gap'] === 'string' ? rec['gap'].trim() : '',
          duration: typeof rec['duration'] === 'string' ? rec['duration'].trim() : '',
          end: rec['end'].trim(),
        })
      }
    }
  }
  return out
}

// ------------------------------------------------------------------
// 全局滚动摘要压缩（plan ②）：旧摘要 + 本章摘要 → ≤300 字
// ------------------------------------------------------------------

export interface CompressSummaryInput {
  oldSummary: string
  newSummary: string
  /** 压缩到的章号（写入 book.memoryThroughChapter）。 */
  throughNo: number
  targetChars?: number
}

/** 滚动摘要压缩 prompt：合并旧全局摘要与本章摘要，保留未回收线索。 */
export function buildCompressSummaryPrompts(input: CompressSummaryInput): string {
  const target = input.targetChars ?? 300
  return [
    '你是小说连载的记忆管理员。把「旧全局摘要」与「本章摘要」合并成一段新的滚动摘要。严格按 JSON 输出，不要输出任何其他文字。',
    'JSON 结构：{"summary":"新的滚动摘要"}',
    `规则：不超过 ${target} 字；保留主线进展、关键人物状态变化、尚未回收的伏笔；删除已完结的细节与重复表述；不要编造正文之外的信息。`,
    '',
    `旧全局摘要：${input.oldSummary.trim() || '（无）'}`,
    `本章摘要（第 ${input.throughNo} 章）：${input.newSummary.trim()}`,
  ].join('\n')
}

/** 解析压缩结果；summary 缺失返回 null（调用方 fail-soft 保留旧摘要）。 */
export function parseCompressSummary(text: string): string | null {
  const raw = parseJsonLoose<Record<string, unknown>>(text)
  if (!raw || typeof raw['summary'] !== 'string' || !raw['summary'].trim()) return null
  return raw['summary'].trim().slice(0, 400)
}

// ------------------------------------------------------------------
// 章节摘要补全（历史数据回填：只出摘要，不产待确认条目）
// ------------------------------------------------------------------

/** 单章摘要提取输入。 */
export interface ChapterSummaryInput {
  chapterNo: number
  chapterTitle: string
  content: string
  /** 摘要字数上限（默认 150）。 */
  targetChars?: number
}

/**
 * 摘要提取 prompt：只读正文，只输出一段前情提要。
 *
 * 与 buildFinalizePrompts 的区别在于**只要摘要**：不带设定清单、不带伏笔清单、
 * 不要求其余字段。历史章批量回填是「一章一次调用」，prompt 越小越快；
 * 也不会因为模型顺手多提几条设定，在待确认区堆出几百条没人看的垃圾。
 */
export function buildChapterSummaryPrompts(input: ChapterSummaryInput): string {
  const target = input.targetChars ?? 150
  return [
    '你在给一部长篇小说写「每章前情提要」。阅读下面这一章正文，写一段摘要。',
    '严格按 JSON 输出，不要输出任何其他文字：{"summary":"..."}',
    '规则：',
    `- 长 80-${target} 字，第三人称客观陈述，不要用「本章」「作者」「读者」这类元叙述。`,
    '- 说清这一章发生了什么：谁做了什么、结果如何、结尾留下什么悬念。',
    '- 只写正文里明确写出来的事，不要推测动机，不要补充正文之外的信息。',
    '- 人名、地名、称谓沿用正文原词，不要换说法。',
    '- summary 要能独立当「前情提要」用：单独看这一段就知道剧情推进到哪了。',
    '',
    `第 ${input.chapterNo} 章《${input.chapterTitle.trim() || '无标题'}》正文：`,
    input.content,
  ].join('\n')
}

/** 解析摘要补全结果；缺失/空返回 null（调用方记一次失败，下次再补）。 */
export function parseChapterSummary(text: string): string | null {
  const raw = parseJsonLoose<Record<string, unknown>>(text)
  if (!raw || typeof raw['summary'] !== 'string' || !raw['summary'].trim()) return null
  return raw['summary'].trim().slice(0, 400)
}

// ------------------------------------------------------------------
// 记忆条目复核（出处章被重写后，按当前正文重提取一条记录）
// ------------------------------------------------------------------

/** 一条待复核记忆（设定或伏笔）在 prompt 里的投影。 */
export interface MemoryRefreshInput {
  /** 条目类别：决定用词（设定 / 伏笔）。 */
  kind: 'setting' | 'foreshadow'
  /** 条目名（伏笔用描述的前 20 字）。 */
  name: string
  /** 旧摘要（伏笔是描述全文）。 */
  oldSummary: string
  /** 旧原文摘录（可能没有）。 */
  oldQuote?: string
  /** 出处章号与标题。 */
  chapterNo: number
  chapterTitle?: string
  /** 出处章当前正文。 */
  content: string
}

/** 复核结论：三态，避免「模型没话说」被当成「内容没变」。 */
export type MemoryRefreshState = 'same' | 'updated' | 'absent'

export interface MemoryRefreshResult {
  /** false = 没拿到可解析的 JSON（调用方按失败处理，不改记忆也不清标记）。 */
  parsed: boolean
  state: MemoryRefreshState
  /** 新的摘要（state='updated' 才有）。 */
  summary?: string
  /** 新的原文摘录（state='updated' 才有）。 */
  quote?: string
  /** 一句话判断依据（给用户看，说明为什么这么判）。 */
  note?: string
}

/**
 * 复核 prompt：只依据当前正文，判断这条旧记录「还成立 / 需要改写 / 已不存在」。
 *
 * 刻意不让模型输出「删除」：删记忆是高危动作，absent 只做提示，条目的去留始终由作者决定。
 */
export function buildMemoryRefreshPrompts(input: MemoryRefreshInput): string {
  const label = input.kind === 'setting' ? '设定' : '伏笔'
  const stateHint = input.kind === 'setting' ? '设定（人物/地点/物品/规则/关系）' : '伏笔（埋设的悬念）'
  return [
    '你在维护一部长篇小说的' + label + '台账。下面这条' + label + '是从旧版正文里提取的，但它的出处章节后来被重写了。',
    '请只依据【当前正文】判断这条记录现在的状态，不要用常识补全，不要引入正文里没有的信息。',
    '严格按 JSON 输出，不要输出任何其他文字：',
    '{"state":"same|updated|absent","summary":"...","quote":"...","note":"..."}',
    'state 取值：',
    '- same：当前正文与旧摘要一致，不需要修改（summary/quote 可省略）',
    '- updated：按当前正文改写 summary（≤120 字，只写正文支持的事实；伏笔写清「埋了什么、指向什么」），'
      + 'quote 逐字摘取正文原句（≤60 字，必须能在正文里一字不差找到）',
    '- absent：当前正文里找不到这条记录了（被删掉、或改成了别的东西）',
    'note：一句话说明判断依据（≤40 字），会展示给作者。',
    '',
    '【条目类别】' + stateHint,
    '【条目名】' + input.name,
    '【旧摘要】' + (input.oldSummary.trim() || '（无）'),
    '【旧摘录】' + (input.oldQuote?.trim() || '（无）'),
    '',
    '【当前正文（第 ' + input.chapterNo + ' 章' + (input.chapterTitle ? ' ' + input.chapterTitle : '') + '）】',
    input.content,
  ].join('\n')
}

/**
 * 解析复核结果。state 缺失或非法 → `parsed:false`（调用方按「模型没答上来」处理，
 * 既不更新记忆，也不清 stale 标记——静默清除等于把风险藏起来）。
 */
export function parseMemoryRefreshResult(text: string): MemoryRefreshResult {
  const raw = parseJsonLoose<Record<string, unknown>>(text)
  if (!raw) return { parsed: false, state: 'same' }
  const st = raw['state']
  if (st !== 'same' && st !== 'updated' && st !== 'absent') return { parsed: false, state: 'same' }
  const summary = typeof raw['summary'] === 'string' ? raw['summary'].trim().slice(0, 300) : ''
  const quote = typeof raw['quote'] === 'string' ? raw['quote'].trim().slice(0, 120) : ''
  const note = typeof raw['note'] === 'string' ? raw['note'].trim().slice(0, 80) : ''
  return {
    parsed: true,
    state: st,
    ...(summary ? { summary } : {}),
    ...(quote ? { quote } : {}),
    ...(note ? { note } : {}),
  }
}
