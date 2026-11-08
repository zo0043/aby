export const SANDBOX_SKILL_NAME = 'ashare-sandbox'

export const SANDBOX_SKILL_DESCRIPTION = '用本地 A 股多 Agent 博弈沙盘回放 2026 交易日，查看散户/机构资金与情绪，并给出带免责声明的次日/5 日过程性预测。'

export const SANDBOX_SKILL_CONTENT = `# A 股可视化博弈沙盘

当用户询问 A 股（尤其是 510300 / 沪深 300）次日或未来 5 日走势、散户情绪、资金博弈时，使用本沙盘。

## 先确认

- 这是自用研究工具，不接券商、不真实下单、不构成投资建议。
- 只使用快照中 \`available_at <= 决策时刻\` 的数据；不要向用户宣称使用了未来数据。
- 快照可能是 fixture 合成数据；面板/返回中的 \`simulated\` / \`proxy\` 标记必须保留。

## 推荐流程

1. 读取可用日期与就绪状态：\`sandbox_get_state\` 之前先 \`sandbox_run\`；或调用面板 API \`GET /api/config\` 查看 \`dates\` 与 \`readiness\`。
2. 运行基线：\`sandbox_run({ date: "2026-01-06" })\`。等待返回 runId 与 tick 47。
3. 读取状态：\`sandbox_get_state({ runId })\`，关注 \`forecast\`、\`processMetrics\`、\`social.paths\`。
4. 读取评分：\`sandbox_score({ runId })\`，向用户展示方向命中、Brier、ECE、校准分桶与过程指标；预测分位数是对当日盘面的重采样区间，必须与「不构成统计结论」一起说明，不要把它读成对未来漂移的预测。
5. 收盘复盘：\`sandbox_review({ runId })\`，输出消息、情绪、资金、关键 Agent、次日情景五段叙事；不要编造叙事中没有的事件。
5. 如用户要求多日稳健性：\`sandbox_batch_replay({ days: 20 })\` 或 \`sandbox_rolling5\`；样本不足时明确说明。
6. 如用户要求泄漏检查：\`sandbox_leakage_probe({ days: 20 })\`；未配置模型时结论是 insufficient-evidence，不要伪造命中率。
7. 如用户要求情景干预：\`sandbox_inject_news\`（利多/利空 + 受众）或 \`sandbox_set_sentiment\`（-100..100）。分支不计分，基线保留。
8. 如用户要求对照传染：\`sandbox_contagion_ab({ runId })\`；展示价格、换手、情绪与级联差异。
9. 定时任务：\`sandbox_schedule_job({ action: "create", at: "15:10", date: "latest" })\`。

## 参数速查

- \`date\`：\`YYYY-MM-DD\` 或 \`next\`（取最新快照）。
- \`atTick\`：tick 序号或 \`HH:MM\`。
- \`tone\`：0 利空 ~ 1 利多。
- \`audience\`：\`all | retail | institution | northbound\`。
- \`days\`：批量回放天数，默认 20。

## 解读边界

- 预测来自 3 个随机种子的规则/LLM 混合模拟；LLM 决策只生成一次并缓存。
- 新闻 \`tone\`/\`salience\` 在真实快照里是侧车词表派生值（\`fieldMarks: proxy\`），不是来源字段；免费源只给文本。超过一到两个交易日的标题会按市场时间衰减到接近中性，不要把 \`tone=0.85\` 念成「今日利多」。
- 如果 Brier 未跑赢随机基线，直接说明「未跑赢基线」，不要包装成准确预测。
- 如果过程指标（波动率、换手、涨停家数）明显偏离，标记「过程失真」。
- 结尾附一句：模拟复盘，不构成投资建议。
`
