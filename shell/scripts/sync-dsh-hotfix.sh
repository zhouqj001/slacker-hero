#!/usr/bin/env bash
# 兼容入口：真正的实现在 scripts/sync-hotfix.cjs。
#
# 旧版本这个脚本把仓库路径写死成 /home/ubuntu/...、并且把两个纯调试日志的
# 「补丁」也当成需要同步的文件（dsh-config-editor / dsh-settings），换台机器
# 就跑不了。现在统一走 node 版本：跨平台、带哈希漂移校验、覆盖全部 dsh 副本。
#
#   bash scripts/sync-dsh-hotfix.sh            # 同步
#   bash scripts/sync-dsh-hotfix.sh --check    # 只体检
set -uo pipefail
exec node "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/sync-hotfix.cjs" "$@"
