/**
 * 「对话」的模型侧提示词：把账号真实状态压成一段人话现状，让模型**基于它**回答。
 *
 * 与 `plan/chat` 的分工很清楚：
 * - `plan/chat` 要模型输出结构化提案，服务端校验后落库；
 * - 这里只读：模型可以解释、判断、建议、把用户的话翻译成能执行的指令，
 *   但**不能改任何东西**。要改就告诉用户说哪句话，由工具去执行并让他确认。
 *
 * 这样一来「你看一下当前这个账号」得到的是真实状态，而不是一句「我接不住」，
 * 也不会有「模型说已经改好了、其实库里没动」这种最坏情况。
 */

/** 未来档期的一行。 */
export interface TalkAskPlan {
  /** 人话时间，如 `11/12 周四 20:00`。 */
  when: string
  /** 配了什么：文章标题 / 选题 / 空档。 */
  what: string
  /** 状态人话（待排 / 已排期 / 已批准 / 已发出 / 发送中 / 需人工）。 */
  state: string
}

/** 已发作品的一行表现。 */
export interface TalkAskWork {
  title: string
  /** 展现 / 阅读（平台没有的口径为 null，别补 0）。 */
  shows: number | null
  reads: number | null
  /** 额外一句（点赞、点击率等），没有就空串。 */
  extra: string
}

export interface TalkAskSnapshot {
  /** 账号显示名；跨账号视图时为「全部账号」。 */
  accountName: string
  platformLabel: string
  /** 登录态 + 发布档位一句话——「为什么没自动发」全靠这行。 */
  statusLine: string
  /** 今天（YYYY-MM-DD 周几）+ 当前时刻，模型据此说「明天」「这周四」。 */
  today: string
  now: string
  periodLabel: string
  target: number
  published: number
  /** 空档数：占了时段没选文章，到点一定发不出去。 */
  emptySlots: number
  slots: string[]
  pillars: string[]
  /** 未来档期（按时间升序，最多 12 条）。 */
  upcoming: TalkAskPlan[]
  /** 最近发出去的作品表现（最多 5 条）。 */
  works: TalkAskWork[]
  /** 账号概况里的可用数字，已是「标签：值」的人话。 */
  metrics: string[]
  /** 跨账号视图：每个账号一行概况。有值时按跨账号模式说话。 */
  peers: string[]
  /** 最近一次发布失败的原文（有值说明现在有卡住的东西）。 */
  lastFailure: string | null
}

function planLines(snapshot: TalkAskSnapshot): string[] {
  if (snapshot.upcoming.length === 0) return ['（未来没有排任何档期）']
  return snapshot.upcoming.map(p => `- ${p.when}｜${p.what}｜${p.state}`)
}

function workLines(snapshot: TalkAskSnapshot): string[] {
  if (snapshot.works.length === 0) return ['（还没有发出去的作品数据）']
  return snapshot.works.map(w => {
    const nums: string[] = []
    if (w.shows !== null) nums.push(`展现 ${w.shows}`)
    if (w.reads !== null) nums.push(`阅读 ${w.reads}`)
    if (w.extra !== '') nums.push(w.extra)
    return `- 《${w.title}》：${nums.length > 0 ? nums.join('，') : '还没有数据'}`
  })
}

function talkSystem(snapshot: TalkAskSnapshot): string {
  const cross = snapshot.peers.length > 0
  const head = cross
    ? [
      '你是「媒体工作台」里的多账号运营助手，正在和运营本人对话。',
      `你能看到的全部数据就是下面这份【账号现状】——${snapshot.peers.length} 个账号的汇总视图。`,
    ]
    : [
      `你是「媒体工作台」里「${snapshot.accountName}」这个账号的运营助手，正在和运营本人对话。`,
      '你能看到的全部数据就是下面这份【账号现状】：账号状态、发布节奏、未来档期、最近的表现。',
    ]
  return [
    ...head,
    '',
    '你能做：解释现在的状态、读数据、判断问题出在哪、给下一步建议、把他说的话翻译成本工具能执行的动作。',
    '你不能做：直接改任何数据（改计划、改设置、发布）。需要动的时候，明确告诉他「说一句什么」或「点哪里」，由工具执行并让他确认——绝不能说「已经改好了」。',
    '',
    '规则：',
    '1. 数字只能来自【账号现状】。现状里没有的，直接说「这个数据我这儿没有」，不要估算、不要补 0、不要编。',
    '2. 不要写「作为一个 AI」「根据你的数据」这类空话。先说结论，再说依据。',
    '3. 中文口语，像同事说话。不要 Markdown 标题，不要大段分点，除非他明确让你列出来。',
    '4. 一般 2~5 句。他说「看一下这个账号」时，挑 2~3 件最该他知道的事（比如这周还差几篇、有几个空档、有没有发失败的），别把现状整段念一遍。',
    '5. 他说的是「要做一件事」时，先判断现在能不能做；不能做就说清缺什么（没排档期 / 登录态失效 / 没设目标 / 没配文章）。',
    '6. 不确定就说「不确定，我看不到这个」，不要顺着他的话编一个理由。',
    '',
    '【账号现状】',
    `账号：${snapshot.accountName}（${snapshot.platformLabel}）`,
    `现在：${snapshot.today} ${snapshot.now}`,
    `状态：${snapshot.statusLine}`,
    `本期：${snapshot.periodLabel}，目标 ${snapshot.target > 0 ? `${snapshot.target} 篇` : '未设'}，已发出 ${snapshot.published} 篇，档期里 ${snapshot.emptySlots} 个空档`,
    `默认发布时段：${snapshot.slots.length > 0 ? snapshot.slots.join('、') : '未设'}`,
    `内容方向：${snapshot.pillars.length > 0 ? snapshot.pillars.join('、') : '未设'}`,
    ...(snapshot.metrics.length > 0 ? ['账号概况：', ...snapshot.metrics.map(m => `- ${m}`)] : []),
    ...(cross ? ['', '各账号：', ...snapshot.peers.map(p => `- ${p}`)] : []),
    '',
    '未来档期（时间｜配了什么｜状态）：',
    ...planLines(snapshot),
    '',
    '最近发出去的作品：',
    ...workLines(snapshot),
    ...(snapshot.lastFailure !== null ? ['', `最近一次失败：${snapshot.lastFailure}`] : []),
  ].join('\n')
}

/**
 * 构建对话用的 system/user。
 *
 * `history` 只用最近 8 句：dsh 会话本身有记忆，这里带上历史只为了让「会话丢了重建」
 * 时不至于断片；带太多会把现状挤到 prompt 末尾之外。
 */
export function buildTalkAskPrompts(
  snapshot: TalkAskSnapshot,
  text: string,
  history: readonly { role: 'user' | 'assistant'; text: string }[],
): { system: string; user: string } {
  const lines = history.slice(-8).map(t => `${t.role === 'user' ? '运营' : '你'}：${t.text}`)
  lines.push(`运营：${text}`)
  return {
    system: talkSystem(snapshot),
    user: `以下是这段对话最近的记录，最后一行是他这次说的：\n${lines.join('\n')}`,
  }
}
