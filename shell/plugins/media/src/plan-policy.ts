/**
 * 「这条发布计划现在能不能执行」的唯一判定。
 *
 * 单独放一个无依赖的纯函数模块，是为了能被测试直接导入 —— `api.ts` 顶层依赖 dsh
 * 运行时，放进那里就测不了。
 */

export type PlanRunRejectCode = 'PLAN_ALREADY_PUBLISHED' | 'PLAN_NOT_APPROVED'

export interface PlanRunGate {
  ok: boolean
  code?: PlanRunRejectCode
  message?: string
}

/**
 * 人可以主动重跑的状态。
 *
 * - `degraded`：上次只走到「草稿包 / 填稿后等人点」，人还想再试一次；
 * - `failed`：上次执行抛异常；
 * - `publishing`：上次进程被杀，状态卡在中间（不重跑就永远卡着）。
 *
 * `planned`（待排槽还没选文章）、`pending-review`（文章未过审）不在其中：
 * 这两种情况的正确动作是补文章 / 去审批，不是硬跑。
 */
const RERUNNABLE: readonly string[] = ['approved', 'degraded', 'failed', 'publishing']

/**
 * @param state 计划当前状态
 * @param force 是否来自人在界面上的「现在发」点击。定时调度器恒传 false。
 */
export function gatePlanRun(state: string, force: boolean): PlanRunGate {
  // 已发布永不重跑：runPlanCore 不幂等，重跑就是重复发文，force 也不行。
  if (state === 'published') {
    return {
      ok: false,
      code: 'PLAN_ALREADY_PUBLISHED',
      message: '这条计划已经发布过了，重复执行会重复发文；需要重发请点平台标签新建一条计划',
    }
  }
  if (force) {
    if (!RERUNNABLE.includes(state)) {
      return { ok: false, code: 'PLAN_NOT_APPROVED', message: `计划状态为 ${state}，不能立即发布` }
    }
    return { ok: true }
  }
  if (state !== 'approved') {
    return { ok: false, code: 'PLAN_NOT_APPROVED', message: `计划状态为 ${state}，需先审核通过才能发布` }
  }
  return { ok: true }
}
