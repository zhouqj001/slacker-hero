/**
 * 导出文件名的归一化（纯函数，带单测）。
 *
 * 为什么单独一个文件：这条路径的入参来自 HTTP（`POST /api/media/export` 的 filename），
 * 而落盘目标是工作文件夹。名字里带 `../` 就能写到文件夹外面去——这种事实在太好发生，
 * 所以把「怎么从用户给的名字得到安全文件名」变成一个没有 IO、可以钉死边界的函数。
 *
 * 规则：
 * - 只取最后一段（`/` 与 `\` 都算分隔符），路径前缀一律丢弃；
 * - 扩展名只允许 `.md / .csv / .txt / .json`，其余（含没有扩展名）一律 `.md`；
 * - 去掉前导点（`..` / `.hidden` 变成了普通名字），去掉各平台非法字符；
 * - 名字段限长 60（不含扩展名），空则兜底 `export`。
 *
 * 重名不在这里处理：那是文件系统的事（见 workspace.ts 的 `writeExportFile`），
 * 这里只保证「名字本身」不会变成一条路径。
 */

/** 允许的导出扩展名。别的类型不要在这个入口里写。 */
export const EXPORT_EXTS = ['.md', '.csv', '.txt', '.json'] as const

/** 名字段最长多少字符（不含扩展名）。 */
export const EXPORT_BASE_MAX = 60

/** 各平台通用的非法文件名字符（`<>:"/\|?*` + 控制字符）。 */
const ILLEGAL = /[\\/:*?"<>|\u0000-\u001f]+/g

/**
 * 把「一个可能是路径的字符串」压成安全的 `{ base, ext }`。
 *
 * @example
 * exportFileName('../../etc/passwd')        // { base: 'passwd', ext: '.md' }
 * exportFileName('今日头条-对话-2026-11-10.md') // 原样保留
 * exportFileName('a/b.exe')                 // { base: 'b', ext: '.md' }
 */
export function exportFileName(raw: string): { base: string; ext: string } {
  const last = raw.split(/[\\/]/).pop() ?? ''
  const dot = last.lastIndexOf('.')
  const extRaw = dot > 0 ? last.slice(dot).toLowerCase() : ''
  const nameRaw = dot > 0 ? last.slice(0, dot) : last
  const ext = (EXPORT_EXTS as readonly string[]).includes(extRaw) ? extRaw : '.md'
  const base = nameRaw
    .replace(ILLEGAL, ' ')
    .replace(/^[\s.]+/, '') // 前导点/空格：`..`、`.hidden` 都不该原样落成文件
    .replace(/\s+/g, ' ')
    .trim()
  return { base: (base === '' ? 'export' : base).slice(0, EXPORT_BASE_MAX), ext }
}
