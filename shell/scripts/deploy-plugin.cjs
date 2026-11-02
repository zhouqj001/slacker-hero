#!/usr/bin/env node
/**
 * 把一个插件从源码改到「应用里能跑」的状态。
 *
 * 这条链路以前是散在 /tmp 里的一只手写脚本，丢了之后每次改插件都要靠记忆拼：
 *   tsdown → npm pack → 拷进 deps/ → pnpm install → 同步 hotfix → 重启
 * 漏掉任何一步的表现都很隐蔽：插件静默不挂载、全路由 404、控制台一个字都不报。
 * 所以这里把每一步和它的自检都固化下来。
 *
 * 用法：
 *   node scripts/deploy-plugin.cjs media
 *   node scripts/deploy-plugin.cjs media writer   # 多个一起
 *   node scripts/deploy-plugin.cjs --all
 *   node scripts/deploy-plugin.cjs media --skip-build   # 只重新分发，不重新打包
 *
 * 不做的事：不重启应用。写完最后一行会提示你重开（或标题栏 ⋯ 里重启）。
 */
'use strict'

const { spawnSync } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const shellDir = path.resolve(__dirname, '..')
const repoRoot = path.dirname(shellDir)
const devProfile = path.join(repoRoot, '.dsh-dev', 'shell-home', 'profiles', 'slacker')

const ALL = ['novel', 'ui-slacker', 'media', 'writer']

const c = {
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
}

const argv = process.argv.slice(2)
const SKIP_BUILD = argv.includes('--skip-build')
const targets = argv.includes('--all') ? ALL : argv.filter((a) => !a.startsWith('-'))

if (targets.length === 0) {
  console.error('用法：node scripts/deploy-plugin.cjs <插件名…|--all>\n可选：novel ui-slacker media writer')
  process.exit(1)
}
for (const t of targets) {
  if (!ALL.includes(t)) {
    console.error(`未知插件：${t}（可选：${ALL.join(' / ')}）`)
    process.exit(1)
  }
}

const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')
const rel = (p) => path.relative(repoRoot, p)

function run (cmd, args, cwd) {
  const r = spawnSync(cmd, args, { cwd, stdio: 'inherit', shell: process.platform === 'win32' })
  if (r.status !== 0) {
    console.error(c.red(`\n✗ 失败：${cmd} ${args.join(' ')}（退出码 ${r.status}）`))
    process.exit(r.status ?? 1)
  }
}

/** 步骤 1：打包。产物缺失或没更新都算失败——静默用旧产物是这里最贵的坑。 */
function build (name) {
  const dir = path.join(shellDir, 'plugins', name)
  const out = path.join(dir, 'lib', 'index.mjs')
  if (SKIP_BUILD) {
    if (!fs.existsSync(out)) {
      console.error(c.red(`✗ ${name}: 没有构建产物 ${rel(out)}，去掉 --skip-build`))
      process.exit(1)
    }
    return
  }
  const before = fs.existsSync(out) ? fs.statSync(out).mtimeMs : 0
  console.log(c.dim(`  · tsdown @ ${name}`))
  run(path.join(dir, 'node_modules/.bin/tsdown'), [], dir)
  if (!fs.existsSync(out)) {
    console.error(c.red(`✗ ${name}: tsdown 跑完仍没有 ${rel(out)}`))
    process.exit(1)
  }
  if (fs.statSync(out).mtimeMs <= before) {
    console.error(c.red(`✗ ${name}: 产物没有更新，tsdown 可能没真正重打包`))
    process.exit(1)
  }
}

/** 步骤 2：产物自检——打包器解析失败只会留下 UNRESOLVED 字样，运行时才炸。 */
function checkBundle (name) {
  const libDir = path.join(shellDir, 'plugins', name, 'lib')
  for (const f of fs.readdirSync(libDir)) {
    if (!f.endsWith('.mjs') && !f.endsWith('.js')) continue
    const text = fs.readFileSync(path.join(libDir, f), 'utf8')
    const bad = text.match(/UNRESOLVED|Could not resolve|Cannot find module/g)
    if (bad) {
      console.error(c.red(`✗ ${name}/lib/${f} 含未解析的导入（${bad[0]}），插件会在挂载时静默失败`))
      process.exit(1)
    }
  }
}

/**
 * 步骤 3：表名守约。
 * dsh 的数据表名必须是 snake_case —— 写成 camelCase 会让插件静默不挂载，
 * 全路由 404 且没有任何日志，是这个项目最贵的一个坑。
 */
function checkTableNames (name) {
  const srcDir = path.join(shellDir, 'plugins', name, 'src')
  const bad = []
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) { walk(p); continue }
      if (!/\.tsx?$/.test(e.name)) continue
      const text = fs.readFileSync(p, 'utf8')
      for (const m of text.matchAll(/\.table\(\s*['"]([^'"]+)['"]/g)) {
        if (!/^[a-z][a-z0-9_]*$/.test(m[1])) bad.push(`${rel(p)}: ${m[1]}`)
      }
    }
  }
  if (fs.existsSync(srcDir)) walk(srcDir)
  if (bad.length > 0) {
    console.error(c.red(`✗ ${name}: 表名必须 snake_case，否则插件会静默不挂载：`))
    for (const b of bad) console.error(`    ${b}`)
    process.exit(1)
  }
}

/**
 * 步骤 5：把新包分发到正在用的 dev profile。
 *
 * 官方链路是 pnpm install，但 dev 机上不一定有 pnpm，而且它会重建整个
 * node_modules（应用在跑的时候等于当场拆地基）。这里改成按 npm pack 的
 * `files` 约定直接替换包目录——和 install 出来的结果逐字节一致。
 */
function distribute (name) {
  const srcDir = path.join(shellDir, 'plugins', name)
  const pkg = JSON.parse(fs.readFileSync(path.join(srcDir, 'package.json'), 'utf8'))
  const dstDir = path.join(devProfile, 'node_modules', ...pkg.name.split('/'))
  if (!fs.existsSync(path.dirname(dstDir))) {
    console.log(c.yellow(`  · 跳过分发：${rel(path.dirname(dstDir))} 不存在（应用还没在 dev 下跑过一次？）`))
    return null
  }
  const files = pkg.files ?? ['lib']
  let routesBefore = 0
  const prevMain = path.join(dstDir, pkg.main ?? 'lib/index.mjs')
  if (fs.existsSync(prevMain)) routesBefore = countRoutes(fs.readFileSync(prevMain, 'utf8'))

  for (const f of files) {
    fs.rmSync(path.join(dstDir, f), { recursive: true, force: true })
    fs.cpSync(path.join(srcDir, f), path.join(dstDir, f), { recursive: true })
  }
  fs.copyFileSync(path.join(srcDir, 'package.json'), path.join(dstDir, 'package.json'))

  const mainRel = pkg.main ?? 'lib/index.mjs'
  const built = path.join(srcDir, mainRel)
  const landed = path.join(dstDir, mainRel)
  if (sha(built) !== sha(landed)) {
    console.error(c.red(`✗ ${name}: 分发后哈希不一致 ${rel(landed)}`))
    process.exit(1)
  }
  return { routesBefore, routesAfter: countRoutes(fs.readFileSync(landed, 'utf8')), size: fs.statSync(landed).size }
}

/** 粗略路由计数：打包产物里每个 `'/api/<plugin>/…'` 字符串算一条。 */
function countRoutes (text) {
  return new Set(text.match(/\/api\/[a-z0-9/_-]+/gi) ?? []).size
}

/**
 * 步骤 4.5：把 deps/*.tgz 的真实 integrity 同步进 pnpm-lock.yaml。
 *
 * npm pack 每次产出的 tgz 字节都不同（gzip 头里带时间戳），所以重建 tgz 之后
 * lock 里记的 sha512 必然过期。pnpm 在 --frozen-lockfile 下（CI 和生产安装的
 * 默认行为）会直接 ERR_PNPM_TARBALL_INTEGRITY 装不上插件；而这个脚本本身不走
 * pnpm，坑不会在本机暴露，只在别人克隆仓库、或重装应用时炸。
 */
function syncLockIntegrity () {
  const depsDir = path.join(shellDir, 'dsh-profile', 'slacker', 'deps')
  const locks = [
    path.join(shellDir, 'dsh-profile', 'slacker', 'pnpm-lock.yaml'),
    path.join(devProfile, 'pnpm-lock.yaml'),
  ]
  const digests = new Map()
  for (const f of fs.readdirSync(depsDir)) {
    if (!f.endsWith('.tgz')) continue
    digests.set(
      f,
      'sha512-' + crypto.createHash('sha512').update(fs.readFileSync(path.join(depsDir, f))).digest('base64'),
    )
  }

  let touched = 0
  for (const lockPath of locks) {
    if (!fs.existsSync(lockPath)) continue
    const lines = fs.readFileSync(lockPath, 'utf8').split('\n')
    let changed = false
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/tarball: file:deps\/([^}\s]+\.tgz)/)
      if (!m) continue
      const want = digests.get(m[1])
      if (!want) continue
      const next = lines[i].replace(/integrity: sha512-[^,\s]+/, `integrity: ${want}`)
      if (next !== lines[i]) {
        lines[i] = next
        changed = true
        touched += 1
      }
    }
    if (changed) {
      fs.writeFileSync(lockPath, lines.join('\n'))
      console.log(c.dim(`  · 已同步 lock integrity：${rel(lockPath)}`))
    }
  }

  // 收尾核对：模板 lock 里不许再有对不上的 integrity
  const tplLock = locks[0]
  if (fs.existsSync(tplLock)) {
    const text = fs.readFileSync(tplLock, 'utf8')
    const stale = []
    for (const [f, d] of digests) {
      const esc = f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      // integrity 在 tarball 之前，必须整行取，不能从 tarball: 起截
      const line = text.match(new RegExp(`^.*tarball: file:deps/${esc}.*$`, 'm'))?.[0]
      if (line && !line.includes(d)) stale.push(f)
    }
    if (stale.length > 0) {
      console.error(c.red(`✗ lock 里仍有 integrity 不符：${stale.join(', ')}（全新安装会失败）`))
      process.exit(1)
    }
  }
  return touched
}

function main () {
  console.log(c.bold(`部署插件：${targets.join(', ')}`))

  for (const name of targets) {
    build(name)
    checkBundle(name)
    checkTableNames(name)
    console.log(c.green(`  ✓ ${name} 打包与自检通过`))
  }

  // 重新生成 deps/*.tgz + 改写模板 package.json 的 file: 指针
  console.log(c.dim('  · 重新生成 deps/*.tgz'))
  run(process.execPath, [path.join(shellDir, 'scripts', 'pack-runtime.cjs'), '--tgz-only'], shellDir)

  // tgz 变了，lock 里的 sha512 就必然过期；不同步的话全新安装会校验失败
  syncLockIntegrity()

  for (const name of targets) {
    const r = distribute(name)
    if (!r) continue
    const drop = r.routesBefore > 0 && r.routesAfter < r.routesBefore
      ? c.yellow(`  ⚠ 路由数下降 ${r.routesBefore} → ${r.routesAfter}`)
      : c.dim(`  路由 ${r.routesAfter} 条`)
    console.log(`  ✓ ${name} 已分发（${(r.size / 1024).toFixed(0)} KB）${drop}`)
  }

  // 每次 pnpm 操作都会把 dsh 补丁还原成上游版本，必须跟在后面补一刀
  console.log(c.dim('  · 同步 dsh hotfix'))
  run(process.execPath, [path.join(shellDir, 'scripts', 'sync-hotfix.cjs')], shellDir)

  // 收尾核对：模板 package.json 的 file: 指针必须真的指向存在的 tgz
  const tplPkg = JSON.parse(fs.readFileSync(path.join(shellDir, 'dsh-profile', 'slacker', 'package.json'), 'utf8'))
  const broken = Object.entries(tplPkg.dependencies ?? {})
    .filter(([dep, spec]) => dep.startsWith('@slacker/') && spec.startsWith('file:'))
    .filter(([, spec]) => !fs.existsSync(path.join(shellDir, 'dsh-profile', 'slacker', spec.slice('file:'.length))))
    .map(([dep, spec]) => `${dep} → ${spec}`)
  if (broken.length > 0) {
    console.error(c.red(`✗ 模板依赖指向不存在的文件：${broken.join('; ')}`))
    process.exit(1)
  }

  console.log(c.green('\n✅ 完成。重开应用生效（窗口标题栏 ⋯ → 重启），或用 Ctrl+C 停掉 dev 后重新 `npm run dev`。'))
}

main()
