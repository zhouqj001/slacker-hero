/**
 * 「按文案点按钮」的挑选规则（纯函数、零 DOM 依赖，能被 Node 直跑测试）。
 *
 * 为什么单独抽出来：
 * 2026-11-07 两次全自动发布都没点成，落盘的诊断里明明有「预览并发布」这个按钮
 * ——`textContent` 命中、`disabled=false`、`getBoundingClientRect()` 正常——
 * 点击侧却报「没找到文字严格等于的按钮」。
 *
 * 根因是两侧口径不一致：诊断扫的是 `textContent`，点击侧走 Playwright locator
 * 拿 `innerText` 再比一次；而头条编辑器是 React 应用，自动保存状态从
 * 「草稿保存中」翻成「已保存」时会整段重渲染，locator 在取 `innerText` 那一刻已经
 * stale，异常被 `catch` 成空串，三个候选全被跳过，于是「按钮明明在，就是点不到」。
 *
 * 现在把挑选规则收进这一个函数，两侧共用同一套归一化 + 比较口径，
 * 「诊断里看得到的按钮，点击就一定找得到」就成了可测的不变量。
 */

/** 页面内扫出来的一个候选按钮（只带挑选要用的字段）。 */
export interface ButtonCand {
  /** 扫描时打在元素上的唯一标记，点击时靠它捞回同一个 DOM 节点。 */
  key: string
  /** 原始 textContent（未归一化）。 */
  label: string
  /** 相对视口的顶边，px。 */
  top: number
  /** 高度，px；<=0 视为不可见。 */
  height: number
  disabled: boolean
}

/** 文案归一化：抹掉所有空白（含全角空格），只留下能比对的字。 */
export function normLabel(s: string | null | undefined): string {
  return (s ?? '').replace(/[\s\u00a0\u3000]+/g, '')
}

export interface PickOptions {
  /** 允许点下去的文案，归一化后**精确**比较。 */
  want: string[]
  /** 命中后仍要排除的文案（拿到归一化后的文本）。 */
  reject?: (label: string) => boolean
  /**
   * 只看视口哪一段：
   * - `any`：整页；
   * - `bottom`：下方 45%（头条的「预览并发布」在底部工具栏，页面上半部分可能有同文案的模板）。
   */
  zone?: 'any' | 'bottom'
  /** 视口高度，`zone: 'bottom'` 时用来算分界。 */
  viewportHeight: number
  /**
   * 精确匹配落空时，是否允许退一步做「包含」匹配。
   * 默认关：多一个字符就可能点到「定时发布」，这个口子必须显式开。
   */
  allowContains?: boolean
}

/**
 * 从候选里挑出「就是要点的那个」，没有合适的返回 null。
 *
 * 同文案命中多个时取**最靠下**的：头条工具栏在 DOM 末尾，页面顶部/浮层里
 * 偶尔有同名的模板节点，取最后一个才落在用户真能点到的位置。
 */
export function pickButton(cands: ButtonCand[], o: PickOptions): ButtonCand | null {
  const floor = o.zone === 'bottom' ? o.viewportHeight * 0.45 : -Infinity
  const usable = cands.filter(c => {
    if (c.height <= 0) return false
    if (c.disabled) return false
    if (normLabel(c.label) === '') return false
    if (c.top < floor) return false
    return true
  })
  const wanted = o.want.map(normLabel).filter(t => t !== '')
  const accepted = (c: ButtonCand) => {
    const t = normLabel(c.label)
    if (o.reject?.(t) === true) return false
    if (wanted.includes(t)) return true
    if (o.allowContains === true) return wanted.some(w => t.includes(w))
    return false
  }
  // 从后往前找：DOM 靠后的通常是真正在工具栏上的那个
  for (let i = usable.length - 1; i >= 0; i--) {
    const c = usable[i]
    if (c !== undefined && accepted(c)) return c
  }
  return null
}

/**
 * 发布按钮的文案（只认全等）。头条底部工具栏同时有
 * 「预览」「定时发布」「预览并发布」，点错前两个的后果是弹预览 / 把稿子排到未来。
 */
export const RELEASE_LABELS = ['预览并发布']

/** 点「预览并发布」之后可能弹的二次确认。 */
export const RELEASE_CONFIRM_LABELS = ['确认发布', '确定发布', '立即发布', '确认并发布']

/**
 * 任何情况下都不许点的文案：`定时发布` 会把稿子排到未来，
 * `预览` 只是弹预览，`取消/关闭/返回` 是反作用。
 */
export function neverClickRelease(label: string): boolean {
  const t = normLabel(label)
  return /定时发布|取消|关闭|返回|^预览$/.test(t)
}
