/**
 * 发布档位的有效值计算。
 *
 * 单独成文件只为一个原因：它是**纯函数、零依赖**，能被 Node 直接跑测试。
 * 这个判定曾经出过错（`autoPublish === true` 把头条/微信当成「不支持自动发布」），
 * 而错的表现是 UI 上一句看起来很正常的话，没有测试就没人会发现。
 */
import type { PublishMode } from './types.ts'

/**
 * 适配器声明的是能力上限，实际走哪一档还要看开关：
 * - `draft` 无论开关都只出草稿包
 * - `semi` 平台侧没有代点发布的路径，开关对它无效（不能因为开了开关就假装能全自动）
 * - `full` 只有开关打开才真的代点；关着就是半自动
 */
export function effectivePublishMode(mode: PublishMode, autoRelease: boolean): PublishMode {
  if (mode === 'draft') return 'draft'
  if (mode === 'semi') return 'semi'
  return autoRelease ? 'full' : 'semi'
}
