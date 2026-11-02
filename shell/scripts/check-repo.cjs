#!/usr/bin/env node
/**
 * 仓库一致性自检 —— 只读文件，不跑 pnpm / npm install，可在干净 clone 上执行。
 *
 * 存在的理由：这个仓库有几条「在本机看不出来、换机器才炸」的约束，它们都
 * 属于配置与产物的一致性，而不是业务逻辑，所以用编译器和交互测试都拦不住：
 *
 *   1. deps/*.tgz 的 sha512 必须与 pnpm-lock.yaml 的 integrity 一致。
 *      npm pack 每次产出的 tgz 字节都不同（gzip 头带时间戳），重打后必然过期；
 *      开发机刻意不走 pnpm install，所以这个问题只在别人 clone 时
 *      以 ERR_PNPM_TARBALL_INTEGRITY 的形式出现。
 *   2. dsh-hotfix/hotfix.json 的 patchedSha256 必须等于对应 lib/index.js 的
 *      实际哈希。sync-hotfix 靠三态哈希决定「覆盖/跳过/拒绝」，哈希对不上
 *      会直接拒绝同步，等于补丁静默失效。
 *   3. profile 模板里每个 file: 依赖都要指向真实存在的 tgz，否则首启 pnpm 装不上。
 *   4. cordis.patch.yml 里 insert 的自有插件必须在 dependencies 里声明。
 *
 * 用法：node scripts/check-repo.cjs [--quiet]
 * 退出码：0 全绿 / 1 有不一致
 */
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const shellDir = path.resolve(__dirname, '..')
const repoRoot = path.resolve(shellDir, '..')
const profileDir = path.join(shellDir, 'dsh-profile', 'slacker')
const depsDir = path.join(profileDir, 'deps')
const hotfixDir = path.join(shellDir, 'dsh-hotfix')
const quiet = process.argv.includes('--quiet')

const problems = []
const notes = []

const fail = (msg) => problems.push(msg)
const note = (msg) => notes.push(msg)

function sha(file, algo) {
  return crypto.createHash(algo).update(fs.readFileSync(file)).digest('base64')
}
function sha256Hex(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

/* ------------------------------------------------------------------ */
/* 1. deps tgz ↔ pnpm-lock integrity                                  */
/* ------------------------------------------------------------------ */
function checkLockIntegrity() {
  const lockPath = path.join(profileDir, 'pnpm-lock.yaml')
  if (!fs.existsSync(lockPath)) {
    fail('缺少 shell/dsh-profile/slacker/pnpm-lock.yaml')
    return
  }
  if (!fs.existsSync(depsDir)) {
    fail('缺少 shell/dsh-profile/slacker/deps 目录')
    return
  }
  const lock = fs.readFileSync(lockPath, 'utf8')
  const tarballs = fs.readdirSync(depsDir).filter((f) => f.endsWith('.tgz'))
  if (tarballs.length === 0) fail('deps 下没有任何 tgz')

  for (const name of tarballs) {
    const file = path.join(depsDir, name)
    // 整行匹配：tarball 在行中间、integrity 在它前面，只截 tarball 之后会拿不到 digest。
    const line = lock.split('\n').find((l) => l.includes(`tarball: file:deps/${name}`))
    if (!line) {
      fail(`${name} 在 pnpm-lock.yaml 里没有对应条目`)
      continue
    }
    const m = line.match(/integrity:\s*(sha512-[^,}\s]+)/)
    if (!m) {
      fail(`${name} 的 lock 条目没有 integrity 字段`)
      continue
    }
    const actual = `sha512-${sha(file, 'sha512')}`
    if (actual !== m[1]) {
      fail(
        `${name} 的 integrity 与 lock 不符（重打过 tgz 却没同步 lock 就会出现）\n` +
          `    实际: ${actual}\n` +
          `    lock: ${m[1]}`,
      )
    }
  }
}

/* ------------------------------------------------------------------ */
/* 2. hotfix.json ↔ dsh-hotfix/<pkg>/lib/index.js                      */
/* ------------------------------------------------------------------ */
function checkHotfixHashes() {
  const metaPath = path.join(hotfixDir, 'hotfix.json')
  if (!fs.existsSync(metaPath)) {
    // hotfix 目录是可选能力：打包后的安装包不带它，此处不应判定为错误。
    note('未找到 shell/dsh-hotfix/hotfix.json，跳过补丁哈希校验')
    return
  }
  let meta
  try {
    meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'))
  } catch (e) {
    fail(`hotfix.json 不是合法 JSON: ${e.message}`)
    return
  }
  const pkgs = meta.packages || {}
  const names = Object.keys(pkgs)
  if (names.length === 0) fail('hotfix.json 里没有任何包')

  for (const name of names) {
    const entry = pkgs[name]
    const file = path.join(hotfixDir, name, 'lib', 'index.js')
    if (!fs.existsSync(file)) {
      fail(`hotfix.json 声明了 ${name}，但 ${name}/lib/index.js 不存在`)
      continue
    }
    const actual = sha256Hex(file)
    if (entry.patchedSha256 !== actual) {
      fail(
        `${name} 的 patchedSha256 与文件实际哈希不符（改完补丁忘了更新 hotfix.json）\n` +
          `    实际: ${actual}\n` +
          `    声明: ${entry.patchedSha256}`,
      )
    }
  }
  // 反向：目录里多出来的包没有登记，sync-hotfix 会漏掉它。
  if (fs.existsSync(hotfixDir)) {
    for (const dir of fs.readdirSync(hotfixDir)) {
      const pkgJson = path.join(hotfixDir, dir, 'package.json')
      if (!fs.existsSync(pkgJson)) continue
      if (!pkgs[dir]) fail(`目录 ${dir}/ 有补丁但 hotfix.json 没登记，同步时会被忽略`)
    }
  }
}

/* ------------------------------------------------------------------ */
/* 3. profile 模板的 file: 依赖指向真实文件                            */
/* ------------------------------------------------------------------ */
function checkProfilePointers() {
  const pkgPath = path.join(profileDir, 'package.json')
  if (!fs.existsSync(pkgPath)) {
    fail('缺少 shell/dsh-profile/slacker/package.json')
    return
  }
  let pkg
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
  } catch (e) {
    fail(`profile package.json 不是合法 JSON: ${e.message}`)
    return
  }
  const deps = pkg.dependencies || {}
  for (const [name, spec] of Object.entries(deps)) {
    if (!String(spec).startsWith('file:')) continue
    const rel = String(spec).slice('file:'.length)
    const target = path.join(profileDir, rel)
    if (!fs.existsSync(target)) fail(`profile 依赖 ${name} 指向的 ${rel} 不存在`)
  }
  const bundles = pkg.dsh?.profile?.bundles
  if (!Array.isArray(bundles) || bundles.length === 0) {
    fail('profile package.json 缺少 dsh.profile.bundles（或为空）—— 首启装不出界面')
  }

  /* 4. cordis.patch.yml 的 insert 插件必须在 dependencies 里 */
  const patchPath = path.join(profileDir, 'cordis.patch.yml')
  if (!fs.existsSync(patchPath)) return
  const yml = fs.readFileSync(patchPath, 'utf8')
  // 只认 @slacker/* 自有插件：第三方插件的挂载由 bundle 负责，不在这里声明。
  const owned = new Set(
    Object.keys(deps).filter((n) => n.startsWith('@slacker/')),
  )
  const referenced = new Set(
    [...yml.matchAll(/name:\s*(@slacker\/[A-Za-z0-9._-]+)/g)].map((m) => m[1]),
  )
  for (const name of referenced) {
    if (!owned.has(name)) {
      fail(`cordis.patch.yml 挂了 ${name}，但 profile dependencies 里没声明它`)
    }
  }
}

/* ------------------------------------------------------------------ */
/* 5. 脚本语法（node --check 覆盖不到的 CJS 入口可直接 require 检查）   */
/* ------------------------------------------------------------------ */
function checkScriptSyntax() {
  const dir = path.join(shellDir, 'scripts')
  if (!fs.existsSync(dir)) return
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.cjs'))) {
    const full = path.join(dir, file)
    try {
      // 只做语法解析，不执行（vm 编译阶段，不触发副作用）。
      new (require('node:vm').Script)(fs.readFileSync(full, 'utf8'), { filename: full })
    } catch (e) {
      fail(`scripts/${file} 语法错误: ${e.message}`)
    }
  }
}

/**
 * 5. 每个平台适配器都必须声明 `publishMode`。
 *
 * 接口上它是必填的，但插件只跑 tsdown（rolldown/esbuild，**不做类型检查**），
 * 所以漏写不会在构建时爆掉——只会在运行期变成 `undefined`，然后被 UI 当成
 * 「这个平台不会发布」。上一版的 `autoPublish` 就是这么漏的：头条和微信都没写，
 * 结果唯一能全自动的头条在账号页显示「自动发布未接入」。这里做一次静态兜底。
 */
function checkPublishModes() {
  const dir = path.join(shellDir, 'plugins', 'media', 'src', 'platforms')
  if (!fs.existsSync(dir)) return
  const declared = []
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
    const src = fs.readFileSync(path.join(dir, file), 'utf8')
    // 平台适配器有两种写法：对象字面量（wechat/toutiao/zhihu/xiaohongshu）
    // 与工厂构造（social.ts 的 createDraftFirstAdapter）。两种都必须在源文件里
    // 出现 publishMode 声明 —— 工厂只有一个，它产出的适配器共用同一档。
    const names = [...src.matchAll(/export const (\w+Adapter)\b/g)].map((m) => m[1])
    if (names.length === 0) continue
    const hit = /publishMode:\s*'(full|semi|draft)'/.exec(src)
    if (!hit) {
      fail(`platforms/${file} 的 ${names.join('/')} 没有声明 publishMode（必填：full/semi/draft）`)
      continue
    }
    for (const n of names) declared.push(`${n.replace(/Adapter$/, '')}=${hit[1]}`)
  }
  if (declared.length < 5) fail(`只扫到 ${declared.length} 个适配器（应为 5 个），publishMode 检查可能失效`)
  else note(`发布档位：${declared.sort().join(' ')}`)
}

checkLockIntegrity()
checkHotfixHashes()
checkProfilePointers()
checkScriptSyntax()
checkPublishModes()

if (!quiet) {
  for (const n of notes) console.log(`  · ${n}`)
}

if (problems.length === 0) {
  if (!quiet) console.log('\n✓ 仓库一致性检查通过')
  process.exit(0)
}
console.error(`\n✗ 发现 ${problems.length} 处不一致：\n`)
for (const p of problems) console.error(`  - ${p}`)
console.error(`\n修复后再提交（仓库根目录：${repoRoot}）`)
process.exit(1)
