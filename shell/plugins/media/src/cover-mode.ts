/**
 * 头条「展示封面」的就绪判定。
 *
 * 抽成纯函数是因为这条规则已经错过两次：旧实现把「程序上传成功」当成
 * 「封面就绪」，而头条会**自己**从正文图里凑封面（默认三图模式），
 * 于是上传失败 → 判未就绪 → 放弃整篇自动发布 → 文章卡在「等你手动点」上。
 *
 * 规则：
 * - 三图：必须凑满 3 张（不足 3 张平台不会让你发三图封面）；
 * - 单图：1 张即可；
 * - 无封面 / 识别不出模式：一律**不算**就绪 —— 宁可去传一次，也不发一篇没封面的文章。
 */
export function coverReadyFor(modeLabel: string, count: number): boolean {
  const mode = (modeLabel || '').trim()
  if (mode.includes('三图')) return count >= 3
  if (mode.includes('无封面')) return false
  return count >= 1
}
