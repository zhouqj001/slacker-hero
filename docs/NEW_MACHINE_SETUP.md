# 新机恢复指南（Linux / Windows / macOS）

本文回答一个问题：**换电脑后，怎么把 slacker-hero 恢复到能用的状态。**

仓库（GitHub）只保存**代码和配置**；你的**业务数据**（小说章节、设定、伏笔、媒体账号/文章、dsh 会话历史）不在 GitHub，而在一份单独的备份 zip 里。因此恢复分两部分：

- **A. 代码**：`git clone` + 依赖安装 + 构建，任何平台都可以，命令基本一致。
- **B. 数据**：把备份 zip 解包到对应目录。**只有希望连历史数据一起恢复时才需要**，否则可跳过，启动后是空项目。

---

## 0. 先准备两样东西

1. **GitHub 仓库**：`git@github.com:zhouqj001/slacker-hero.git`（分支 `main`）。
   无需 SSH 也可改用 HTTPS：`https://github.com/zhouqj001/slacker-hero.git`。
2. **数据备份包**：`slacker-backup-20261214.zip`（约 1.4G）。里面是 `.dsh-dev/`、项目 `.workbuddy/`、
   以及用户级 WorkBuddy 数据（IDENTITY/SOUL/USER.md、settings.json、skills、projects 对话历史）。

> 校验备份包完整性：`7z t slacker-backup-20261214.zip`（7-Zip / p7zip 均可）。

---

## 1. 通用前提：安装工具链

| 工具 | 版本 | 用途 |
|---|---|---|
| Node.js | ≥ 22（开发验证于 v22） | 前端/插件构建、dsh 运行时 |
| pnpm | ≥ 10 | 插件 workspace |
| Rust 稳定版 | 最新 stable | Tauri 后端编译 |
| Git | 任意 | 拉代码 |

Tauri 2 的系统前置依赖**按平台不同**，见下面各平台的步骤。

---

## 2-A. Linux（含 WSL2）

```bash
# ① 系统依赖（Debian/Ubuntu 示例）
sudo apt update
sudo apt install -y curl build-essential pkg-config libwebkit2gtk-4.1-dev \
  libayatana-appindicator3-dev librsvg2-dev

# Node.js / pnpm（若未装）
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
corepack enable && corepack prepare pnpm@latest --activate

# Rust
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
source $HOME/.cargo/env

# ② 拉代码
git clone git@github.com:zhouqj001/slacker-hero.git
cd slacker-hero

# ③ 装依赖 + 构建插件
npm run setup                          # 根依赖 + ui-slacker/novel bundle + 同步独立窗口资源
cd vendor/dsh-runtime && npm install   # dsh 运行时
cd ../..

# ④ 校验仓库自洽（应输出 ✓ 仓库一致性检查通过）
node shell/scripts/check-repo.cjs

# ⑤ 恢复数据（可选，见第 3 节）
# 把备份包解包到项目根目录，得到 .dsh-dev/ 与 .workbuddy/

# ⑥ 运行
npm run shell
```

## 2-B. Windows

> 建议用 **PowerShell 7**（或 Git Bash）。路径里避免中文和空格。

```powershell
# ① 系统前置
#   - Node.js 22：https://nodejs.org 下载 LTS 安装包
#   - pnpm：        corepack enable; corepack prepare pnpm@latest --activate
#   - Rust：        https://rustup.rs 安装，工具链选 stable-x86_64-pc-windows-msvc
#   - VS Build Tools：https://visualstudio.microsoft.com/visual-cpp-build-tools/
#       勾选「使用 C++ 的桌面开发」（含 MSVC + Windows 10/11 SDK）
#   - WebView2：    Windows 11 自带；Win10 需装 Evergreen Runtime
#       https://developer.microsoft.com/microsoft-edge/webview2/

# ② 拉代码
git clone https://github.com/zhouqj001/slacker-hero.git
cd slacker-hero

# ③ 装依赖 + 构建插件
npm run setup
cd vendor\dsh-runtime
npm install
cd ..\..

# ④ 校验仓库自洽
node shell\scripts\check-repo.cjs

# ⑤ 恢复数据（可选，见第 3 节）
#   用 7-Zip 把备份 zip 解压到项目根目录，得到 .dsh-dev/ 和 .workbuddy/

# ⑥ 运行
npm run shell
```

常见坑：
- 首次 `npm run shell` 需要 Rust 首次编译，耗时较长，属正常。
- 若报 `error: linker ... not found` / `MSVC`，说明 VS Build Tools 没装或没选 C++ 桌面开发。
- 若 WebView2 缺失，Tauri 窗口起不来，装 Evergreen Runtime 后重试。

## 2-C. macOS

```bash
# ① 系统前置
xcode-select --install                 # Command Line Tools（含 clang / git）

# Homebrew（若未装）：https://brew.sh
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"

# Node.js / pnpm（Homebrew 示例）
brew install node@22 pnpm

# Rust
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
source $HOME/.cargo/env

# ② 拉代码
git clone git@github.com:zhouqj001/slacker-hero.git
cd slacker-hero

# ③ 装依赖 + 构建插件
npm run setup
cd vendor/dsh-runtime && npm install
cd ../..

# ④ 校验仓库自洽
node shell/scripts/check-repo.cjs

# ⑤ 恢复数据（可选，见第 3 节）

# ⑥ 运行
npm run shell
```

常见坑：
- macOS 不需要手动装 WebView2（系统用 WKWebView）。
- Apple Silicon（M 系列）首次 Rosetta / 编译较慢；若 VS Code 或终端提示安装 Rosetta，允许即可。
- Tauri 在 macOS 用 `.app` bundle；`npm run shell` 开发模式无需签名。

---

## 3. 恢复数据（把历史章节/账号/会话带过去）

**只在需要历史数据时做。** 若跳过，程序会以空项目启动，功能正常但没有旧内容。

### 3.1 解包

把 `slacker-backup-20261214.zip` 解压到**项目根目录**，确保解出来是这两个目录（以及用户级 WorkBuddy 内容）：

```
slacker-hero/
├── .dsh-dev/          # 业务数据：章节/账号/会话/伏笔……
├── .workbuddy/        # 项目记忆
└── ……（代码目录）
```

解压工具：Windows 用 7-Zip，macOS/Linux 用 `7z x slacker-backup-20261214.zip` 或系统归档工具。

### 3.2 修正绝对路径（重要）

dsh 的会话缓存和 workspace 里记的是**旧机器的绝对路径** `/home/ubuntu/Downloads/...`。换机后若用户名或路径不同，历史会话可能找不到工作目录。两种处理方式：

- **方案 A（最省事，推荐）**：新机上把项目放到**相同的路径** `/home/ubuntu/Downloads/slacker-hero`。
  - Linux：直接建这个目录再解包。
  - Windows / macOS：无法用这个路径时走方案 B。
- **方案 B（路径不同时）**：程序和数据不丢，只是在 dsh 里重新打开工作目录 / 新建会话指向新路径。
  编辑 `.dsh-dev/shell-home/storages/workspace.json`，把 `"path"` 字段改成新机器的实际项目路径；
  会话目录名 `--home-ubuntu-Downloads-slacker-hero--` 是历史命名，不影响数据本身。

### 3.3 用户级 WorkBuddy 数据

备份包里还含用户级 WorkBuddy 的 `IDENTITY.md`、`SOUL.md`、`USER.md`、`settings.json`、
`models.json`、`skills/`、`projects/`（对话历史）。若要连 WorkBuddy 的身份/记忆一起恢复，
把这些内容放回新机的 WorkBuddy 用户目录（通常是 `~/.workbuddy/`）。

---

## 4. 完成后自检

```bash
node shell/scripts/check-repo.cjs     # 仓库一致性：应全绿
npm run shell                          # 启动应用，确认标题栏/插件/数据都在
```

若换机后出现「首启即残」（英文界面、没有模型 provider、建会话失败），
说明 profile 种子配置没同步，跑一次：

```bash
node shell/scripts/sync-hotfix.cjs
```

（补丁脚本细节见 [`shell/scripts/README.md`](../shell/scripts/README.md)。）

---

## 5. 一句话总结

- **代码**：clone + `npm install`/`pnpm install` + `npm run shell`，三平台通用，Tauri 前置依赖按平台装。
- **数据**：从 `slacker-backup-20261214.zip` 解包 `.dsh-dev/` 和 `.workbuddy/`，路径尽量保持一致。
- **校验**：`check-repo.cjs` 全绿 + `npm run shell` 能起来，即恢复完成。
