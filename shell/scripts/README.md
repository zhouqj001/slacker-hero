# 构建与部署脚本

改完代码到「应用里真的跑起来」有三条容易断的链，各对应一个脚本。三个都是幂等的，可以反复跑。

| 脚本 | 用途 | 什么时候跑 |
|---|---|---|
| `deploy-plugin.cjs <插件>` | 打包 → 自检 → 重做 tgz → 分发进 dev profile → 同步 hotfix | 改了 `shell/plugins/*` |
| `sync-hotfix.cjs` | 把 `shell/dsh-hotfix` 的整文件补丁盖到全部 dsh 副本 | 任何 pnpm/npm 操作之后、或怀疑补丁丢了 |
| `snapshot-profile.cjs` | 把运行期 profile 配置快照回仓库模板 | 在设置页改了语言/主题/模型，想让别人也拿到 |
| `check-repo.cjs` | 只读体检：tgz↔lock、hotfix 哈希、`file:` 指针、挂载一致性 | 提交前；CI 的 `repo-guards` 也跑它 |

## deploy-plugin.cjs

```bash
node scripts/deploy-plugin.cjs media          # 单个
node scripts/deploy-plugin.cjs --all          # 四个插件一起
node scripts/deploy-plugin.cjs media --skip-build   # 只重新分发，不重新打包
```

顺序与自检：

1. `tsdown` 打包，并**检查产物 mtime 真的更新了**（防止 tsdown 静默跳过）
2. 扫描产物里的 `UNRESOLVED` / `Could not resolve`（打包解析失败只在运行时炸）
3. 扫描 `.table('...')` 的表名必须是 snake_case —— 写成 camelCase 会让插件**静默不挂载**，全路由 404 且零日志
4. 重做 `shell/dsh-profile/slacker/deps/*.tgz`（打安装包和全新安装都用它）
5. **同步 `pnpm-lock.yaml` 里各 tgz 的 integrity**（见下）
6. 分发进 `.dsh-dev/shell-home/profiles/slacker/node_modules/@slacker/<name>`，逐个比对哈希；路由数下降会告警
7. 同步 hotfix

第 6 步刻意不走 `pnpm install`：dev 机上不一定有 pnpm，而且它会把整个 node_modules 重建——应用正在跑的时候等于当场拆地基。按 `npm pack` 的 `files` 约定直接替换包目录，结果与 install 逐字节一致。

### 第 5 步为什么必须存在

`npm pack` 每次产出的 tgz 字节都不同（gzip 头里带时间戳），所以**重建 tgz 之后 lock 里记的 sha512 必然过期**。pnpm 在 `--frozen-lockfile` 下（CI 与生产安装的默认行为）会直接报 `ERR_PNPM_TARBALL_INTEGRITY` 装不上插件。

而这个脚本本身不走 pnpm，所以这个坑**永远不在开发机暴露**——只会在别人克隆仓库、或打安装包给新机器时炸。实测本仓库曾有 3 个包的 integrity 与 tgz 不符（media / ui-slacker / writer），novel 恰好一致。脚本现在每次重建 tgz 后自动改写 lock，并在收尾复核，不符就非零退出。

跑完需要重开应用（标题栏 ⋯ → 重启）。

## sync-hotfix.cjs

```bash
node scripts/sync-hotfix.cjs          # 同步
node scripts/sync-hotfix.cjs --check  # 只体检，不一致退出码 1
node scripts/sync-hotfix.cjs --force  # 上游版本变了仍要强制覆盖
```

为什么每次 pnpm 操作后都要跑：这些补丁打在 `node_modules` 里，而那里是 gitignored 且会被 `pnpm install` 从 tarball 还原。丢一个就够用不了——`dsh-scope` 丢会让第二个会话创建失败，`dsh-app-boot` 丢会让设置页存不了模型配置。

细节见 [`shell/dsh-hotfix/README.md`](../dsh-hotfix/README.md)。

## snapshot-profile.cjs

```bash
node scripts/snapshot-profile.cjs          # 运行期 → 模板
node scripts/snapshot-profile.cjs --check  # 只比对
```

模板 `shell/dsh-profile/slacker/cordis.patch.yml` 是全新安装的种子配置，运行期那份在 `.dsh-dev/`（gitignored）。两者不同步的表现是：**换台机器首启即残**（英文界面、没有模型 provider、建会话失败）。

脚本会剥掉任何 `apiKey: <明文>`，只留 `apiKeyEnv` 引用。条目按 id 合并，`insert` 块（挂载三个插件）始终用模板自己的那份。

## check-repo.cjs

```bash
node scripts/check-repo.cjs            # 全绿退出 0，有不一致退出 1
node scripts/check-repo.cjs --quiet    # 只输出问题
```

只读文件、不装依赖，所以能在干净 clone 上和 CI 里跑。检查四件「本机看不出来、换机器才炸」的事：

1. `deps/*.tgz` 的 sha512 与 `pnpm-lock.yaml` 的 integrity 一致（见上一节）
2. `dsh-hotfix/hotfix.json` 的 `patchedSha256` 等于对应 `lib/index.js` 的实际哈希——对不上时 `sync-hotfix` 会拒绝同步，补丁等于静默失效；反向也查：目录里有补丁但没登记同样报错
3. profile 模板里每个 `file:` 依赖指向真实存在的 tgz，`dsh.profile.bundles` 非空
4. `cordis.patch.yml` 挂的 `@slacker/*` 插件都在 profile dependencies 里声明过

CI 的 `repo-guards` job 跑的就是它。

## 冷启动验收

改完模板后必须验：新建一个空 home，把模板放进去，用模板 profile 起一次 dsh，看日志有没有报错。

```bash
rm -rf /tmp/coldhome && mkdir -p /tmp/coldhome/profiles/slacker
P=$PWD/.dsh-dev/shell-home/profiles/slacker
ln -s "$P/node_modules" /tmp/coldhome/profiles/slacker/node_modules   # 借用已装好的依赖
cp "$P/package.json" "$P/cordis.yml" /tmp/coldhome/profiles/slacker/
cp shell/dsh-profile/slacker/cordis.patch.yml /tmp/coldhome/profiles/slacker/
DSH_HOME=/tmp/coldhome node vendor/dsh-runtime/node_modules/@deepseek-ai/dsh/lib/bin.js \
  --profile slacker --host 127.0.0.1 --port 41777 --no-open
```

正常只有两行输出（media 调度器就绪 + 带 token 的 URL）。出现 `already registered` 或
`profile reload requires the root Include entry` 说明 hotfix 没生效。
