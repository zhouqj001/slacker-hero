/**
 * 对话里「把周四那条挪到周六」的确定性解析。
 *
 * 为什么不用模型：整期重排才需要理解人话（`/plan/chat`）；**单条改期**的目标很明确——
 * 一条计划、一个新时间。让模型参与只会引入「它理解错了但你不知道」的风险，
 * 而这里每一条结论都能指回「哪一天、几点、哪条计划」。
 *
 * 三条硬规则：
 *
 * 1. **只认一条。** 认出多条（一周里有两个周四）就列出来让用户点，绝不猜「大概是这条」。
 * 2. **改期不碰内容。** 只改 `scheduledAt`，文章/选题/状态一律不动。
 * 3. **撞时段要说。** 目标时段已有别的计划 → 明确指出冲突对象，让用户决定，不静默覆盖。
 *
 * 时间解析的取舍：只支持「周几 / 月-日 / 今天明天后天 / 具体时刻 / 推迟 N 天」这几种
 * 用户真会说的说法；说不出具体时间就回去问，**不默认一个时间**。
 */

/** 解析时能看到的计划（只取认条目、算冲突需要的字段）。 */
export interface MovePlanRef {
  id: string
  scheduledAt: number
  /** 选题或文章标题，用来认「把《手机充电》那条挪走」。空档没有标题。 */
  title: string | null
  /** 空档（没选文章）：挪它只是挪占位，要说清。 */
  empty: boolean
}

export type MoveParse =
  /** 认出了唯一一条 + 目标时间：出一张「from → to」的确认卡。 */
  | { kind: 'move'; planId: string; from: number; to: number; title: string | null; empty: boolean; unchanged: boolean }
  /**
   * 认出了目标时间，但认不出是哪一条（或有多条）：列候选让用户点。
   * `label` 是目标时段的人话（`周六`、`11/15 21:30`），只用于表头；
   * 每条候选的落点 `to` 在这里就算好——候选的日期不同，落点也不同，
   * 客户端点哪条就直接用哪条的 `to`，不要再自己算一遍。
   */
  | { kind: 'pick'; label: string; picks: { plan: MovePlanRef; to: number }[] }
  /** 认出了是哪一条，但没说清挪到什么时候：回去问时间，不猜。 */
  | { kind: 'pick-time'; planId: string; from: number; title: string | null }
  /** 不是改期（或完全没头绪）。 */
  | { kind: 'none' }

const CN_DIGIT: Record<string, number> = {
  零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
}

/** 「八」→8、「十二」→12、「1」→1。只覆盖用户真会说的个位/十位。 */
function toNum(raw: string): number | null {
  const s = raw.trim()
  if (s === '') return null
  if (/^\d+$/.test(s)) return Number(s)
  if (s === '十') return 10
  if (s.startsWith('十')) return 10 + (CN_DIGIT[s.slice(1)] ?? 0)
  const i = s.indexOf('十')
  if (i === 1) return (CN_DIGIT[s[0] ?? ''] ?? 0) * 10 + (s.length > 2 ? (CN_DIGIT[s[2] ?? ''] ?? 0) : 0)
  return CN_DIGIT[s] ?? null
}

/** 周几：0=周日。`一`→1 … `六`→6，`日/天`→0。 */
function toDow(raw: string): number | null {
  if (raw === '日' || raw === '天' || raw === '7' || raw === '七') return 0
  const n = toNum(raw)
  if (n === null || n < 1 || n > 6) return null
  return n
}

const DOW_RE = /(?:周|週|星期|礼拜|禮拜)\s*([一二三四五六日天1-7])/
const MD_RE = /(\d{1,2})\s*(?:[-/月])\s*(\d{1,2})\s*[日号]?/
const REL_DAY_RE = /(今天|今日|明天|明日|后天|後天)/
const TIME_COLON_RE = /(\d{1,2})\s*[:：]\s*(\d{1,2})/
const TIME_POINT_RE = /(凌晨|早上|早晨|上午|中午|下午|傍晚|晚上|夜里|晚上)?\s*(\d{1,2}|[一二三四五六七八九十]{1,3})\s*(?:点|時|时)\s*(半|\d{1,2}\s*分?|[一二三四五六七八九十]{1,3}\s*分)?/

/** 时刻解析结果：`hour` 为 null = 用户没说几点（改期时沿用原时分）。 */
interface ParsedTime {
  date: { kind: 'dow'; dow: number } | { kind: 'md'; month: number; day: number } | { kind: 'rel'; days: number } | null
  hour: number | null
  minute: number | null
}

function parseClock(text: string): { hour: number; minute: number } | null {
  const colon = TIME_COLON_RE.exec(text)
  if (colon !== null) {
    const h = Number(colon[1])
    const m = Number(colon[2])
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) return { hour: h, minute: m }
  }
  const point = TIME_POINT_RE.exec(text)
  if (point === null) return null
  const n = toNum(point[2] ?? '')
  if (n === null || n > 24) return null
  const prefix = point[1] ?? ''
  let hour = n
  // 「下午 3 点」「晚上 8 点」「傍晚 6 点」都要落在 12 小时制的下半场；
  // 「凌晨 12 点」是 0 点，「中午 12 点」是 12 点——不这样分会差半天。
  if (/凌晨/.test(prefix)) hour = n === 12 ? 0 : n
  else if (/中午/.test(prefix)) hour = n === 12 ? 12 : n + 12
  else if (/下午|傍晚|晚上|夜里/.test(prefix) && n < 12) hour = n + 12
  if (hour > 23) hour = hour % 24
  const tail = point[3] ?? ''
  const minute = tail === '' ? 0 : tail === '半' ? 30 : (toNum(tail.replace(/\s*分?$/, '')) ?? 0)
  return { hour, minute }
}

/** 从一段话里抽出「哪天 + 几点」。抽不到日期就返回 date=null（只改时刻）。 */
function parseWhen(text: string): ParsedTime {
  const clock = parseClock(text)
  const dowM = DOW_RE.exec(text)
  if (dowM !== null) {
    const dow = toDow(dowM[1] ?? '')
    if (dow !== null) return { date: { kind: 'dow', dow }, hour: clock?.hour ?? null, minute: clock?.minute ?? null }
  }
  const mdM = MD_RE.exec(text)
  if (mdM !== null) {
    const month = Number(mdM[1])
    const day = Number(mdM[2])
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return { date: { kind: 'md', month, day }, hour: clock?.hour ?? null, minute: clock?.minute ?? null }
    }
  }
  const relM = REL_DAY_RE.exec(text)
  if (relM !== null) {
    const days = relM[1] === '今天' || relM[1] === '今日' ? 0 : relM[1] === '明天' || relM[1] === '明日' ? 1 : 2
    return { date: { kind: 'rel', days }, hour: clock?.hour ?? null, minute: clock?.minute ?? null }
  }
  return { date: null, hour: clock?.hour ?? null, minute: clock?.minute ?? null }
}

/** 目标时刻（保留原计划的时分）。 */
function targetTs(when: ParsedTime, from: number, now: number): number {
  const src = new Date(from)
  const hour = when.hour ?? src.getHours()
  const minute = when.minute ?? src.getMinutes()
  const mk = (y: number, m: number, d: number): number => new Date(y, m, d, hour, minute, 0, 0).getTime()
  if (when.date === null) return mk(src.getFullYear(), src.getMonth(), src.getDate())
  if (when.date.kind === 'rel') {
    const base = new Date(now)
    return mk(base.getFullYear(), base.getMonth(), base.getDate() + when.date.days)
  }
  if (when.date.kind === 'md') {
    const y = new Date(now).getFullYear()
    const thisYear = mk(y, when.date.month - 1, when.date.day)
    return thisYear >= now ? thisYear : mk(y + 1, when.date.month - 1, when.date.day)
  }
  // 周几：以**被挪那条自己的日期**为锚往后数（不是从今天数）——
  // 「把 11/19 下周四那条挪到周六」要落到 11/21，落到 11/14 就是把它挪进过去。
  // 但结果必须晚于现在：只说了「周六」而今天就过了周六的点儿 → 顺延一周。
  const fromDay = new Date(from)
  const nowDay = new Date(now)
  const startBase = fromDay.getTime() >= new Date(nowDay.getFullYear(), nowDay.getMonth(), nowDay.getDate()).getTime()
    ? fromDay
    : nowDay
  for (let i = 0; i < 8; i++) {
    const d = new Date(startBase.getFullYear(), startBase.getMonth(), startBase.getDate() + i)
    if (d.getDay() !== when.date.dow) continue
    const ts = mk(d.getFullYear(), d.getMonth(), d.getDate())
    if (ts > now) return ts
  }
  const d = new Date(startBase.getFullYear(), startBase.getMonth(), startBase.getDate() + 7)
  return mk(d.getFullYear(), d.getMonth(), d.getDate())
}

// ---------------------------------------------------------------- 认条目

/** 「第 2 条」里的序号（按时间升序，从 1 开始）。 */
function ordinalOf(text: string): number | null {
  const m = /第\s*(\d+|[一二三四五六七八九十]{1,3})\s*(?:条|篇|个)/.exec(text)
  if (m === null) return null
  const n = toNum(m[1] ?? '')
  return n !== null && n > 0 ? n : null
}

/** 认条目的关键词：去掉指代与虚词，剩下的实字拿去匹配标题。 */
function keywords(text: string): string {
  return text
    .replace(/[把將将]|那(?:一)?(?:条|篇|个)|这(?:一)?(?:条|篇|个)|的|帮我|一下|挪|移|改|调|换|到|成|至|为|时间|日期|计划|排期/g, ' ')
    .replace(/[，。,.!?！？、\s]+/g, '')
    .trim()
}

/** 某条计划「落在第几周」的周几。 */
function dowOf(ts: number): number {
  return new Date(ts).getDay()
}

function mdOf(ts: number): { month: number; day: number } {
  const d = new Date(ts)
  return { month: d.getMonth() + 1, day: d.getDate() }
}

/**
 * 在 `left` 里认「要挪哪一条」。
 *
 * 顺序即优先级：越具体的越先认（日期 > 序号 > 标题字），
 * 因为「周四那条《手机充电》」里日期比标题更能锁定。
 */
function locate(left: string, plans: MovePlanRef[], now: number): MovePlanRef[] {
  const text = left.trim()
  const sorted = [...plans].sort((a, b) => a.scheduledAt - b.scheduledAt)
  if (sorted.length === 0) return []
  // 不带指代（「挪到周六」）：一条就是它，多条全部列出来让用户点。
  if (text === '') return sorted
  const dowM = DOW_RE.exec(text)
  if (dowM !== null) {
    const dow = toDow(dowM[1] ?? '')
    if (dow !== null) {
      const hit = sorted.filter(p => dowOf(p.scheduledAt) === dow)
      if (hit.length > 0) return hit
    }
  }
  const mdM = MD_RE.exec(text)
  if (mdM !== null) {
    const month = Number(mdM[1])
    const day = Number(mdM[2])
    const hit = sorted.filter(p => {
      const { month: m, day: d } = mdOf(p.scheduledAt)
      return m === month && d === day
    })
    if (hit.length > 0) return hit
  }
  const ord = ordinalOf(text)
  if (ord !== null && ord <= sorted.length) {
    const one = sorted[ord - 1]
    if (one !== undefined) return [one]
  }
  const kw = keywords(text)
  if (kw.length >= 2) {
    const hit = sorted.filter(p => (p.title ?? '').includes(kw))
    if (hit.length > 0) return hit
    // 「手机充电那条」这类长说法：退一步按标题里的连续两字命中
    const hit2 = sorted.filter(p => {
      const t = p.title ?? ''
      for (let i = 0; i + 2 <= kw.length; i++) if (t.includes(kw.slice(i, i + 2))) return true
      return false
    })
    if (hit2.length > 0) return hit2
  }
  // 认不出来但只排了一条：就是它（用户说「挪一下」时的常态）
  return sorted.length === 1 ? sorted : []
}

// ---------------------------------------------------------------- 对外

/** 改期的动作词。认「把…挪/改/调/换/提前/推迟」，但「改发布节奏」不算。 */
const MOVE_VERB_RE = /往后?\s*推|往前?\s*挪|往后?\s*挪|推后|挪|移(?:到|至)|改(?:到|成|为|期|时间)|调(?:到|至|成)|换(?:到|成)|提前(?:到|至)?|推迟(?:到|至)?|延后(?:到|至)?/

/** 「推迟 2 天」「提前 1 小时」——相对原计划挪，不是挪到某一天。 */
const DURATION_RE = /([一二两三四五六七八九十\d]{1,3})\s*(个?\s*小时|钟头|天)/

/**
 * 是不是「整期重排」而不是「挪一条」。
 *
 * 「这周改成 5 篇」「调一下节奏」「目标是 8 篇」——这些要理解人话、要重算整期，
 * 归 `/plan/chat`；在这里拦掉，别让单条改期把整期需求吃掉一半。
 * 反例：「把周四那篇挪到周六」——带了具体指代（周几），是单条，放行。
 */
function isBatchRequest(raw: string): boolean {
  if (/(?:改|调|定|设|变)(?:成|为)?\s*(?:\d+|[一二两三四五六七八九十]+)\s*篇/.test(raw)) return true
  const hasAnchor = DOW_RE.test(raw) || MD_RE.test(raw)
  return !hasAnchor && /节奏|目标|整体|总量|每期|本期|这周|本周/.test(raw)
}

/**
 * 解析一句改期。
 *
 * `ctx.now` 显式传入（不在函数里读 `Date.now()`），这样测试能钉死边界：
 * 今天就是周六时，「挪到周六」必须落到下周六。
 */
export function parseMove(text: string, ctx: { now: number; plans: MovePlanRef[] }): MoveParse {
  const raw = text.trim()
  if (raw === '') return { kind: 'none' }
  const verb = MOVE_VERB_RE.exec(raw)
  if (verb === null) return { kind: 'none' }
  if (isBatchRequest(raw)) return { kind: 'none' }
  // 左半 = 指代（哪一条），右半 = 目标（挪到哪）
  const left = raw.slice(0, verb.index)
  const right = raw.slice(verb.index + verb[0].length)
  const verbText = verb[0]

  // 相对挪：「往后推 2 天」「提前 1 小时」——右半没说具体日期，只说了量。
  // 这种必须拿到「原计划」才能算，所以先认条目。
  const dur = DURATION_RE.exec(right)
  const picked = locate(left, ctx.plans, ctx.now)
  if (dur !== null && !/(?:周|星期|礼拜)/.test(right) && parseClock(right) === null) {
    const n = toNum(dur[1] ?? '')
    if (n === null || n === 0) return { kind: 'none' }
    const isHour = /小时|钟头/.test(dur[2] ?? '')
    const unit = isHour ? 3_600_000 : 86_400_000
    const back = /提前|往前/.test(verbText) ? -1 : 1
    if (picked.length !== 1) {
      return picked.length === 0
        ? { kind: 'none' }
        : {
          kind: 'pick',
          label: `${back > 0 ? '往后' : '往前'} ${n}${isHour ? ' 小时' : ' 天'}`,
          picks: picked.map(p => ({ plan: p, to: p.scheduledAt + back * n * unit })),
        }
    }
    const one = picked[0] as MovePlanRef
    const to = one.scheduledAt + back * n * unit
    return {
      kind: 'move', planId: one.id, from: one.scheduledAt, to,
      title: one.title, empty: one.empty, unchanged: false,
    }
  }

  const when = parseWhen(right)
  if (when.date === null && when.hour === null) {
    // 认出了条目但没说时间：回去问，绝不默认。
    if (picked.length === 1) {
      const one = picked[0] as MovePlanRef
      return { kind: 'pick-time', planId: one.id, from: one.scheduledAt, title: one.title }
    }
    return { kind: 'none' }
  }
  if (picked.length !== 1) {
    // 目标日期/时刻都是确定的，缺的只是「哪一条」——每条候选各自算落点。
    return picked.length === 0
      ? { kind: 'none' }
      : {
        kind: 'pick',
        label: whenLabelText(when),
        picks: picked.map(p => ({ plan: p, to: targetTs(when, p.scheduledAt, ctx.now) })),
      }
  }
  const one = picked[0] as MovePlanRef
  // 只改时刻（没说日期）时，目标日期取被挪那条自己的日期，所以必须拿到条目之后才定。
  const to = targetTs(when, one.scheduledAt, ctx.now)
  return {
    kind: 'move', planId: one.id, from: one.scheduledAt, to,
    title: one.title, empty: one.empty, unchanged: to === one.scheduledAt,
  }
}

/** 目标时段的人话：`11/15`、`11/15 21:30`、`周四`、`21:30`。 */
function whenLabelText(when: ParsedTime): string {
  const day = when.date === null
    ? ''
    : when.date.kind === 'md'
      ? `${when.date.month}/${when.date.day}`
      : when.date.kind === 'dow'
        ? `周${['日', '一', '二', '三', '四', '五', '六'][when.date.dow]}`
        : when.date.days === 0 ? '今天' : when.date.days === 1 ? '明天' : '后天'
  const clock = when.hour === null
    ? ''
    : `${String(when.hour).padStart(2, '0')}:${String(when.minute ?? 0).padStart(2, '0')}`
  return [day, clock].filter(x => x !== '').join(' ')
}

/** 目标时段是否已被同账号的**别的**计划占住（与后端 slotKeyOf 同口径：同一分钟）。 */
export function findClash(to: number, selfId: string, plans: MovePlanRef[]): MovePlanRef | null {
  const d = new Date(to)
  for (const p of plans) {
    if (p.id === selfId) continue
    const x = new Date(p.scheduledAt)
    if (x.getFullYear() === d.getFullYear() && x.getMonth() === d.getMonth() &&
      x.getDate() === d.getDate() && x.getHours() === d.getHours() && x.getMinutes() === d.getMinutes()) {
      return p
    }
  }
  return null
}

/** 一句话说清「从哪挪到哪」，卡片与回执共用，避免两处措辞不一致。 */
export function moveSentence(from: number, to: number): string {
  const f = new Date(from)
  const t = new Date(to)
  const sameDay = f.getFullYear() === t.getFullYear() && f.getMonth() === t.getMonth() && f.getDate() === t.getDate()
  const hm = (d: Date): string => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  const day = (d: Date): string => `${d.getMonth() + 1}/${d.getDate()}`
  return sameDay ? `${day(f)} ${hm(f)} → ${hm(t)}` : `${day(f)} ${hm(f)} → ${day(t)} ${hm(t)}`
}
