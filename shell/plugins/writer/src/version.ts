/**
 * writer 存储域的版本矩阵（升级规程的唯一事实来源）。
 *
 * 为什么单独一个零依赖文件：`per-record` 布局的读侧会把「版本不在
 * compatibleVersions 里」的记录**当作不存在静默丢弃**——不报错、不迁移、不备份。
 * 现存 900+ 条记录（章/设定/伏笔/日志）全是 v2，一旦有人手滑把 `version` 升到 3
 * 而忘记声明兼容，第二天整个书架就空了，而且日志里什么都看不到。
 *
 * 所以把「升级」做成两件必须同时发生的事，并且由代码互相校验：
 *   1. 改 `WRITER_DOMAIN_VERSION`；
 *   2. 把新版本号 append 进 `RELEASED_DOMAIN_VERSIONS`。
 * `WRITER_COMPATIBLE_VERSIONS` 由二者**自动推导**（已发布且低于当前版本的全部版本），
 * 不需要人再手写一遍——漏写 compatibleVersions 这件事从根上不可能发生。
 * 第 1 步做完没做第 2 步，`assertVersionMatrix()` 会在模块加载时直接抛错，
 * 插件起不来（fail loud，好过静默清库）。
 *
 * 版本语义（§11.8）：结构变更一律「只加 optional 字段，读侧对缺失容错」，
 * 因此任何旧版本记录都能被新 schema 读；真要删改必填字段，就不能走这里，
 * 必须先写迁移脚本把数据转成新形状。
 */

/** 当前域版本（与 storage domain spec 的 `version` 一致）。升版本时同步改这里。 */
export const WRITER_DOMAIN_VERSION = 2

/**
 * 已随发布上线过的域版本（升序，含当前版本）。
 *
 * **发布过就要 append，不要删改历史条目**——它是「哪些记录可能存在于用户机器上」
 * 的清单，也是 compatibleVersions 的推导来源。
 *
 * 历史：
 * - 2: 二期 M1（教义/原型/beat 三字段/记忆出处/审稿合并/日志）随首个 writer 发行版落地。
 *      注意 v1 从未发布，仓库历史里 `version` 一开始就是 2，所以没有 1 这条。
 */
export const RELEASED_DOMAIN_VERSIONS = [2] as const

/**
 * 读侧应接受的旧版本 = 已发布过的、且低于目标版本的那些（纯函数，便于单测）。
 * 交给 `defineDomain({ compatibleVersions })`；当前 v2 且从未发过 v1，故为空。
 */
export function compatibleVersionsOf(
  version: number,
  released: readonly number[] = RELEASED_DOMAIN_VERSIONS,
): readonly number[] {
  return released.filter(v => v < version)
}

/** 当前生效的兼容列表（由上面两个常量推导，不手写）。 */
export const WRITER_COMPATIBLE_VERSIONS: readonly number[] =
  compatibleVersionsOf(WRITER_DOMAIN_VERSION, RELEASED_DOMAIN_VERSIONS)

/**
 * 校验版本矩阵自洽；返回问题描述，没问题返回 null（纯函数，便于单测）。
 */
export function versionMatrixError(
  version: number = WRITER_DOMAIN_VERSION,
  released: readonly number[] = RELEASED_DOMAIN_VERSIONS,
  compatible: readonly number[] = WRITER_COMPATIBLE_VERSIONS,
): string | null {
  if (!Number.isInteger(version) || version < 1) return `域版本必须是 >=1 的整数，当前 ${version}`
  if (!released.includes(version)) {
    return `域版本 ${version} 没有登记进 RELEASED_DOMAIN_VERSIONS（src/version.ts）——`
      + '直接升 version 会让旧记录被静默丢弃。请先把版本号 append 进去。'
  }
  for (const v of released) {
    if (v >= version) continue
    if (!compatible.includes(v)) {
      return `域版本升到 ${version}，但 compatibleVersions 未包含已发布的 v${v}——`
        + '旧记录读出来会被当成不存在。'
    }
  }
  for (const v of compatible) {
    if (!Number.isInteger(v) || v < 0 || v >= version) {
      return `compatibleVersions 里的 ${v} 非法（必须是 < ${version} 的非负整数）`
    }
  }
  return null
}

/** 模块加载期断言：矩阵不自洽就抛错，让插件加载失败而不是悄悄清空数据。 */
export function assertVersionMatrix(): void {
  const err = versionMatrixError()
  if (err) throw new Error(`[writer] 存储域版本矩阵不自洽：${err}`)
}
