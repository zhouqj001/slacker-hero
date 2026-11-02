# dsh 本地补丁（slacker-hero）

dsh `0.2.0-rc.2` 有 3 个缺陷会直接打断这个应用的主流程，上游修复之前用「整文件覆盖」的方式打补丁。

**为什么是整文件而不是 diff**：这些补丁要在应用启动时由 Rust 应用（`sync_dsh_hotfix`），运行环境里没有 `git`、也不该为了打补丁引入 patch 引擎。整文件覆盖只需 `fs::copy`。代价是每个包多几百 KB，用 `hotfix.json` 里的哈希做漂移防护来换安全。

## 目录约定

```
hotfix.json              上游版本 + 每个包「原版 / 补丁版」的 sha256
patches/*.diff           人看的改动（review 用，不参与运行）
<包名>/lib/index.js      补丁后的整文件（唯一事实源）
<包名>/package.json     上游原版清单，用来核对版本
```

## 三个补丁

| 包 | 症状 | 修法 |
|---|---|---|
| `dsh-scope` | 建第二个会话必失败：`tool "xxx" is already registered` | scope 身份改用 `Symbol.for("dsh.scope")`，两个内部表挂 `globalThis` |
| `dsh-system-prompt` | 建会话失败：`prompt section "context:file-reference" is already registered` | 同名 section/context/variable 注册改为覆盖（`ReplaceableEntries`） |
| `dsh-app-boot` | 设置页保存模型配置报 `profile reload requires the root Include entry` | bootstrap 注册表挂 `globalThis`；查不到时沿 `ctx.root` 与 loader 的 root Include 行兜底 |

三个是连锁的：`dsh-scope` 的身份分裂让注册落进全局层 → 触发 `dsh-system-prompt` 的重复注册报错；同一份模块在磁盘上有两个副本（`vendor/dsh-runtime` 与 profile 的 `node_modules`）是两者共同的根因。

## 已移除的补丁

历史上还打过 `dsh-config-editor` 和 `dsh-settings` 两个「补丁」，实测**只往 `/tmp/opencode/hotfix-trace.txt` 写调试日志，没有任何功能改动**，且那个目录早已不存在。已回退成上游原版。如果发现这两个包的 `lib/index.js` 里出现 `hotfix-trace`，说明是旧版本残留，跑一次 `node scripts/sync-hotfix.cjs --revert-traced` 即可。

## 用法

```bash
# 从仓库同步到全部 dsh 副本（vendor / profile / 打包产物 / dev 产物）
node scripts/sync-hotfix.cjs

# 只体检不写盘：退出码非 0 表示有不一致
node scripts/sync-hotfix.cjs --check

# 上游漂移导致哈希对不上、确认要覆盖时
node scripts/sync-hotfix.cjs --force
```

应用每次启动也会调用一次（`src-tauri/src/lib.rs` 的 `sync_dsh_hotfix`），因为**任何 `pnpm install` 都会把这些文件从 tarball 还原成上游版本**（应用内装插件、dshmarket 升级、`pnpm add -w` 都会触发）。

## 上游修好之后怎么退场

1. 升级 `vendor/dsh-runtime` 里的 dsh 版本。
2. `node scripts/sync-hotfix.cjs --check`：若上游已修复，`sync` 会因哈希不匹配而拒绝写入（这正是期望行为，不会用旧补丁盖新代码）。
3. 删掉 `hotfix.json` 里对应的包，或者整个 `shell/dsh-hotfix/` 目录，再删 `lib.rs` 里的 `HOTFIX_PKGS` 常量条目。

## 重新生成

补丁是用脚本对 npm 上游原版做定点替换生成的，不是手工编辑的产物。需要重做时：下载对应版本 tarball → 解出 `lib/index.js` → 对 `patches/*.diff` 里的三处改动重新定点替换 → 更新 `hotfix.json` 的两个哈希。
