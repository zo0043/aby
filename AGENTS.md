# AGENTS.md — 开发与审查约束

本文件供 AI Agent 与人类协作者参考，概述仓库结构与开发约束。

## 项目结构

- `packages/contracts` — 类型定义与 API 契约
- `packages/engine` — 博弈引擎（Agent 心理、撮合、评分）
- `packages/data` — 快照与 fixture 数据
- `packages/host` — 面板服务与 DSH 插件
- `packages/web` — 前端 UI
- `packages/client` — DSH 客户端 bundle
- `python/aby_data` — Python 数据侧车（baostock/akshare）
- `scripts/` — 构建、冒烟、验证脚本
- `docs/` — ODD、spec、design、tickets
- `data/snapshots/` — 快照数据（不入库，本地再生；勿手动修改）
- `data/reports/` — 回放报告（不入库，脚本生成；勿手动修改）

## 常用命令

```bash
# 新鲜 clone 第一步：再生数据（data/ 不入库；测试需要完整 20 日）
npm run fixture                      # 单日 2026-01-06
npx tsx scripts/make-series.ts 20    # 补齐其余 19 日

# TypeScript 类型检查（硬门槛）
npx tsc --noEmit

# 运行所有 Vitest 测试
npx vitest run

# 运行 Python 测试
PYTHONPATH=python python/.venv/bin/python -m pytest python/tests

# 构建
npm run build

# DSH 冒烟测试（20/20）
node scripts/dsh-smoke.mjs

# DSH 真实 profile 安装（写用户 ~/.dsh，属需用户确认的操作，勿自行执行）
dsh plugin --profile web add -w link:$(pwd)/packages/host
dsh --profile web --dump-config | grep -A 2 "id: aby-sandbox"

# UI 验证（360px/1440px 响应式；需先在另一终端起面板）
npx tsx scripts/serve-panel.ts       # 终端 1：写 .scratch/panel-tickets.json
node scripts/verify-ui.mjs           # 终端 2：headless Chrome 实测

# 20 日回放（在 /tmp 副本运行，避免覆盖仓库报告）
cp -r packages data config scripts /tmp/aby-replay/
cd /tmp/aby-replay && npx tsx scripts/replay-batch.ts

# 快照校验
PYTHONPATH=python python/.venv/bin/python -m aby_data validate data/snapshots/<date>
```

## 硬约束（必须遵守）

### 安全与隐私
- **不读取** `~/.dsh/.credentials.yaml` 或任何凭据文件
- **不碰** 真实 DSH_HOME/配置；安装类操作需用户确认
- **不重启/停止/占用** 仓库之外的本地服务（用户自己的其他进程）
- 所有验证服务用 `127.0.0.1` + ephemeral port
- 只清理自己启动的进程

### 数据完整性
- **不手动修改** 生成的 `data/snapshots/`、`data/reports/`、`.aby-runs/`、`.aby-cache/`；需要变更走生成脚本
- 这些目录已 gitignore，**不提交**
- 20 日回放必须在 `/tmp` 副本运行
- 真实数据刷新输出到临时目录，验证后再落位
- **不伪造** 任何数据；网络失败要记录精确错误

### 代码质量
- **不降低** 安全性
- **不删除/弱化** 测试来变绿
- 修复测试名不副实的问题时要**增强**为真实断言
- `npx tsc --noEmit` 是硬门槛，必须通过

### 定位
- 保持**自用研究工具**、本地 loopback、无券商下单的定位
- 不提供投资建议
- 所有数字都标注「模拟」或「fixture」

## 测试覆盖

- TypeScript: 225 项 Vitest / 24 文件（引擎、评分、数据、契约、Host、UI、对抗测试、行为内核 v2 及其审计补齐）
- Python: 98 项 pytest / 14 文件（适配器、清洗、readiness、词表情感派生、CLI）
- DSH 冒烟: 20/20
- UI 验证: 360px/1440px 响应式、无横向滚动、安全机制；`scripts/verify-ui.mjs` 的 `uxProbe` 实测字号下限、控件触控高度（桌面 ≥28px / 窄屏 ≥44px）、表格卡内堆叠、侧栏视觉顺序、粘性跳转条、术语表展开与两步删除

## 关键文件

- `packages/engine/src/constraints.ts` — 费用计算、订单校验
- `packages/engine/src/engine.ts` — 主引擎循环
- `packages/host/src/panelServer.ts` — 面板 HTTP 服务
- `python/aby_data/adapters/baostock.py` — BaoStock 数据适配器
- `python/aby_data/readiness.py` — 数据就绪状态计算
- `docs/ODD.md` — 设计文档与参数说明
- `docs/specs/2026-11-06-ashare-sandbox.md` — 规格说明
