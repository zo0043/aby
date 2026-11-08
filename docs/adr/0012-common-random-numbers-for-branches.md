# 反事实分支使用共同随机数（CRN）

基线、对照分支和反事实分支对同一 Agent、同一 tick 使用相同的随机数流；`branchId` 不再进入 `deriveSeed`。分支差异只能来自干预引起的状态、订单和价格路径，而不是重新抽签。

**Why**：v1 的种子包含 `branchId`，空干预分支也会走不同噪声，导致"消息导致 X"无法与随机路径区分，反事实方差被放大。CRN 是因果归因的前提。

**How to apply**：Agent 决策、市场噪声、篮子噪声的种子改用根种子 `scenario.seed`；LLM 缓存键保持不含 branch；干预通过修改状态/新闻/温度进入系统。分支事件日志仍带 `branchId`，因此 `eventLogHash` 必然不同；比较因果效果应使用 `stateHash`、终价、成交和情绪等状态指标。若未来需要独立重复实验，显式增加 `seedOffset`，不要退回按分支抽签。
