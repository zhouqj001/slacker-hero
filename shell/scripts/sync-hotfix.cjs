#!/usr/bin/env node
/**
 * 把 shell/dsh-hotfix 里的整文件补丁，同步到本机所有 dsh 副本。
 *
 * 为什么需要：dsh 的同一份包在磁盘上有多份拷贝（vendor runtime、profile 的
 * node_modules、打包产物、dev 产物），任何 `pnpm install` 都会把它从 tarball
 * 还原成上游版本，补丁随之丢失。丢一个就够用不了：dsh-scope 身份分裂会让
 * 第二个会话创建失败，dsh-app-boot 缺补丁会让设置页存不了模型配置。
 *
 * 漂移防护：hotfix.json 记了「原版哈希」和「补丁版哈希」。目标文件
 *   = 原版 → 覆盖
 *   = 补丁版 → 跳过
 *   = 都不是 → 说明上游换版本了，拒绝写入（除非 --force），避免拿旧补丁盖新代码
 *
 * 用法：
 *   node scripts/sync-hotfix.cjs            # 同步
 *   node scripts/sync-hotfix.cjs --check    # 只体检，不一致则退出码 1
 *   node scripts/sync-hotfix.cjs --force    # 忽略哈希漂移强制覆盖
 */
'use strict'

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const repoRoot = path.resolve(__dirname, '..', '..')
const hotfixDir = path.join(repoRoot, 'shell', 'dsh-hotfix')
const metaPath = path.join(hotfixDir, 'hotfix.json')

const argv = new Set(process.argv.slice(2))
const CHECK = argv.has('--check')
const FORCE = argv.has('--force')

const c = {
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex')

/** 所有可能出现 @deepseek-ai/* 副本的目录（相对仓库根）。 */
const TARGET_ROOTS = [
  'vendor/dsh-runtime/node_modules/@deepseek-ai',
  'shell/dsh-profile/slacker/node_modules/@deepseek-ai',
  '.dsh-dev/shell-home/profiles/slacker/node_modules/@deepseek-ai',
  'shell/src-tauri/resources/runtime/dsh/node_modules/@deepseek-ai',
  'shell/src-tauri/target/debug/resources/runtime/dsh/node_modules/@deepseek-ai',
]

function main () {
  if (!fs.existsSync(metaPath)) {
    console.log(c.yellow('未找到 shell/dsh-hotfix/hotfix.json，跳过 dsh 补丁同步'))
    return 0
  }
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'))
  const pkgs = Object.keys(meta.packages ?? {})
  if (pkgs.length === 0) return 0

  const targets = TARGET_ROOTS
    .map((rel) => ({ rel, abs: path.join(repoRoot, rel) }))
    .filter((t) => fs.existsSync(t.abs))

  if (targets.length === 0) {
    console.log(c.dim('  (没有找到任何 dsh 副本，跳过)'))
    return 0
  }

  let written = 0
  let skipped = 0
  const problems = []
  const drifted = []

  for (const pkg of pkgs) {
    const spec = meta.packages[pkg]
    const srcPath = path.join(hotfixDir, pkg, 'lib', 'index.js')
    if (!fs.existsSync(srcPath)) {
      problems.push(`${pkg}: 仓库里没有补丁文件 ${path.relative(repoRoot, srcPath)}`)
      continue
    }
    const src = fs.readFileSync(srcPath)
    const srcHash = sha256(src)
    if (srcHash !== spec.patchedSha256) {
      problems.push(`${pkg}: 补丁文件哈希与 hotfix.json 记录不符（文件被手工改过？）`)
      continue
    }

    for (const t of targets) {
      const pkgDir = path.join(t.abs, pkg)
      const dstPath = path.join(pkgDir, 'lib', 'index.js')
      if (!fs.existsSync(dstPath)) continue // 这个副本没装该包，正常

      // 版本核对：上游换了大版本还硬套旧补丁，等于用 0.2 的代码盖掉新代码
      const installedVersion = readVersion(pkgDir)
      if (installedVersion !== null && installedVersion !== meta.upstreamVersion && !FORCE) {
        drifted.push(`${pkg}@${installedVersion}（补丁针对 ${meta.upstreamVersion}）@ ${t.rel}`)
        continue
      }

      const cur = fs.readFileSync(dstPath)
      const curHash = sha256(cur)
      if (curHash === spec.patchedSha256) {
        skipped += 1
        continue
      }
      if (curHash !== spec.pristineSha256 && !FORCE) {
        drifted.push(`${pkg}@ ${t.rel}：内容既非上游原版也非补丁版`)
        continue
      }
      if (CHECK) {
        problems.push(`${pkg}@ ${t.rel}：未打补丁`)
        continue
      }
      fs.writeFileSync(dstPath, src)
      written += 1
      if (!CHECK) console.log(c.dim(`  ✓ ${pkg} → ${t.rel}`))
    }
  }

  // 旧版本的调试补丁残留体检（这两个包不该有任何本地改动）
  for (const pkg of ['dsh-config-editor', 'dsh-settings']) {
    for (const t of targets) {
      const dstPath = path.join(t.abs, pkg, 'lib', 'index.js')
      if (!fs.existsSync(dstPath)) continue
      if (fs.readFileSync(dstPath, 'utf8').includes('hotfix-trace')) {
        problems.push(`${pkg}@ ${t.rel}：含旧版调试 trace 残留，需还原（在 profile 里跑一次 pnpm install --force）`)
      }
    }
  }

  for (const d of drifted) console.log(c.yellow(`  ⚠ 漂移跳过 ${d}`))
  for (const p of problems) console.log(c.red(`  ✗ ${p}`))

  const total = written + skipped
  const summary = CHECK
    ? `${skipped} 个副本已同步，${problems.length} 个待处理`
    : `已写入 ${written} 个文件，${skipped} 个本就一致`
  const bad = problems.length > 0 || drifted.length > 0
  console.log(bad ? c.yellow(`  dsh hotfix: ${summary}`) : c.green(`  ✅ dsh hotfix: ${summary}`))
  if (CHECK && bad) return 1
  if (drifted.length > 0 && !FORCE) return 1
  if (total === 0 && !CHECK) {
    console.log(c.dim('  (所有副本都没装这些包，无事可做)'))
  }
  return 0
}

/** 读 package.json 的 version；读不到返回 null。 */
function readVersion (pkgDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8')).version ?? null
  } catch {
    return null
  }
}

process.exit(main())
