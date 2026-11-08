# data/

本目录的行情快照与回放报告**不入库**（体积与数据源许可原因），clone 后本地再生。

## 再生 fixture（合成数据，标注 fixture）

```bash
npm run fixture                      # 单日：data/snapshots/2026-01-06
npx tsx scripts/make-series.ts 20    # 补齐其余 19 日（跳过已存在目录；测试套件需要完整 20 日）
```

## 真实数据刷新（免费公开源）

```bash
python3 -m venv python/.venv
python/.venv/bin/pip install -e 'python[baostock,akshare,network]'
PYTHONPATH=python python/.venv/bin/python -m aby_data refresh --replay-date 2026-01-06 --out data/snapshots/2026-01-06
PYTHONPATH=python python/.venv/bin/python -m aby_data validate data/snapshots/2026-01-06
```

- 来源：baostock（行情/历史 PCF）、akshare（新闻/情绪代理）；失败时保留旧快照并告警，`manifest.missing` 记录精确错误，不填 0、不伪造。
- 持仓/散户情绪为代理指标，manifest 标 `proxy` / `degraded`。
- 回放报告由 `npm run replay:batch` 生成到 `data/reports/`；批量实验建议在 `/tmp` 副本运行。

## 目录约定

- `snapshots/<date>/` — JSONL/JSON + manifest（含 checksum、readiness、sources）。
- `reports/` — 回放评分报告。
- `pcf-history/` — 历史 PCF 缓存（可选）。