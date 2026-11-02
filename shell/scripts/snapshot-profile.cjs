#!/usr/bin/env node
/**
 * 把「正在跑的那份 profile 配置」快照回仓库模板。
 *
 * 背景：`shell/dsh-profile/slacker/cordis.patch.yml` 是全新安装时的种子配置，
 * 但真正让这台机器可用的那一份在 `.dsh-dev/`（gitignored）里，比模板多出
 * 语言、主题、模型 provider、4 个 preset 覆盖块，共 600+ 行。差值只存在于本地，
 * 于是「换台机器/全新克隆」首启是英文界面、没有模型、建会话直接失败。
 *
 * 用法：
 *   node scripts/snapshot-profile.cjs                 # 从 .dsh-dev 快照进模板
 *   node scripts/snapshot-profile.cjs --check         # 只比对，不一致退出码 1
 *   node scripts/snapshot-profile.cjs --from <path>    # 指定源文件
 *   node scripts/snapshot-profile.cjs --drop ui-theme  # 额外丢弃某个条目（可重复）
 *
 * 脱敏：任何 `apiKey: <明文>` 行一律不写进模板（provider 只保留 apiKeyEnv 引用）。
 */
'use strict'

const fs = require('node:fs')
const path = require('node:path')

const repoRoot = path.resolve(__dirname, '..', '..')
const templatePath = path.join(repoRoot, 'shell', 'dsh-profile', 'slacker', 'cordis.patch.yml')
const defaultSnapshot = path.join(repoRoot, '.dsh-dev', 'shell-home', 'profiles', 'slacker', 'cordis.patch.yml')

const argv = process.argv.slice(2)
const CHECK = argv.includes('--check')
const fromArg = valueOf('--from') ?? defaultSnapshot
const extraDrop = allValues('--drop')

function valueOf (flag) {
  const i = argv.indexOf(flag)
  return i >= 0 ? argv[i + 1] : undefined
}
function allValues (flag) {
  const out = []
  argv.forEach((a, i) => { if (a === flag && argv[i + 1]) out.push(argv[i + 1]) })
  return out
}

/** 只因为这些行属于「本机偏好 / 本机路径」才不该进模板，其余都该进。 */
const DROP_IDS = new Set([
  ...extraDrop,
  // 个人工作区路径、账号选择这类，属于运行期状态而不是产品默认值
  'workspace',
  'workspace-root',
])

/**
 * 按 dsh 的 patch 结构切分：文件头 + 每个以 `- ` 开头的顶层条目。
 * 规则与 src-tauri/src/lib.rs 的 split_patch 保持一致（那边是唯一权威实现）。
 */
function splitPatch (text) {
  const header = []
  const entries = []
  let cur = null
  for (const line of text.split('\n')) {
    if (line.startsWith('- ') || line.trimEnd() === '-') {
      if (cur) entries.push(cur.join('\n'))
      cur = [line]
    } else if (cur) {
      cur.push(line)
    } else {
      header.push(line)
    }
  }
  if (cur) entries.push(cur.join('\n'))
  return { header: header.join('\n'), entries }
}

/** 条目身份：`- id: xxx`，或结构性的 insert 块（Rust 侧记作 #insert）。 */
function entryId (entry) {
  for (const line of entry.split('\n')) {
    if (line.startsWith('- insert:')) return '#insert'
    const m = /^- id:\s*(.+)$/.exec(line)
    if (m) return m[1].trim().replace(/^['"]|['"]$/g, '')
  }
  return null
}

/** 去掉明文密钥行；其余原样保留（包括缩进与 `!!js` 表达式）。 */
function sanitize (entry, id) {
  const dropped = []
  const kept = []
  for (const line of entry.split('\n')) {
    if (/^\s*apiKey:\s*\S/.test(line)) {
      dropped.push(id)
      continue
    }
    kept.push(line)
  }
  return { text: kept.join('\n'), dropped }
}

function main () {
  if (!fs.existsSync(fromArg)) {
    console.error(`源文件不存在：${path.relative(repoRoot, fromArg)}`)
    console.error('提示：先运行一次应用（`.dsh-dev` 会被生成），或用 --from 指定。')
    return 1
  }
  const snapshot = fs.readFileSync(fromArg, 'utf8')
  const template = fs.readFileSync(templatePath, 'utf8')

  const snap = splitPatch(snapshot)
  const tpl = splitPatch(template)
  const tplHeader = tpl.header
  const tplInsert = tpl.entries.find((e) => entryId(e) === '#insert')
  if (!tplInsert) {
    console.error('模板里没有 insert 块（挂载 novel/ui-slacker/media 的那一段），拒绝覆盖')
    return 1
  }

  const kept = []
  const dropped = []
  const secrets = []
  const seen = new Set()

  for (const entry of snap.entries) {
    const id = entryId(entry)
    if (id === null || id === '#insert') continue // insert 段用模板自己的
    if (seen.has(id)) continue
    if (DROP_IDS.has(id)) { dropped.push(`${id}（策略排除）`); continue }
    seen.add(id)
    const s = sanitize(entry, id)
    if (s.dropped.length > 0) secrets.push(id)
    kept.push(s.text.replace(/\n+$/, ''))
  }

  // 条目顺序：insert 固定第一，其余按运行期顺序追加
  const out = `${tplHeader.replace(/\n+$/, '')}\n${tplInsert.replace(/\n+$/, '')}\n${kept.join('\n')}\n`

  const lines = out.split('\n').length - 1
  const summary = `条目 ${kept.length + 1} 个（insert + ${kept.length}），${lines} 行`
  for (const d of dropped) console.log(`  · 跳过 ${d}`)
  for (const s of secrets) console.log(`  · 已剥离明文密钥：${s}`)

  if (CHECK) {
    const same = fs.readFileSync(templatePath, 'utf8') === out
    console.log(same ? `  ✅ 模板与运行期一致（${summary}）` : `  ✗ 模板落后于运行期（期望 ${summary}）`)
    if (!same) {
      console.log('  修复：node scripts/snapshot-profile.cjs')
      return 1
    }
    return 0
  }

  if (fs.readFileSync(templatePath, 'utf8') === out) {
    console.log(`  ✅ 模板已是最新（${summary}）`)
    return 0
  }
  fs.writeFileSync(templatePath, out)
  console.log(`  ✓ 已写入 ${path.relative(repoRoot, templatePath)}（${summary}）`)
  return 0
}

process.exit(main())
