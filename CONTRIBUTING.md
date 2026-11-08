# Contributing

欢迎 Issue 与 PR。本项目是自用研究沙盘，贡献前请先读 [docs/ODD.md](docs/ODD.md) 与 [CONTEXT.md](CONTEXT.md) 对齐术语。

## 开发 setup

```bash
npm ci
npm run fixture
npx tsx scripts/make-series.ts 20
npm run build
npm run typecheck && npm test
```

Python 侧车：`python3 -m venv python/.venv && python/.venv/bin/pip install -e 'python[dev]'`，测试 `PYTHONPATH=python python/.venv/bin/python -m pytest python/tests`。

## 硬门槛

- `npx tsc --noEmit` 必须通过；CI 会跑 typecheck → vitest → build → pytest。
- 不删除/弱化测试来变绿；名不副实的测试要增强为真实断言。
- 不提交 `data/snapshots/`、`data/reports/`、`.aby-runs/`、`.aby-cache/`、`.scratch/`（已 gitignore）；需要数据时在本地再生。
- 不伪造数据：网络失败记录精确错误，缺失标 `missing`/`degraded`，不填 0。
- 保持本地 loopback、无券商下单的定位；所有数字标注「模拟」或「fixture」。
- 20 日回放等批量实验在 `/tmp` 副本运行，避免覆盖仓库报告。

## 风格

- TypeScript ESM、vitest；Python 3.11+、pytest。
- 默认不写注释；只在 WHY 不显然时写一行。
- 术语以 CONTEXT.md 为准；不可逆决策记 ADR（`docs/adr/`）。