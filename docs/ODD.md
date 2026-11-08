# ODD：A 股可视化博弈沙盘（510300 原型）

ODD = Overview / Design concepts / Details。本文记录沙盘在什么条件下成立、哪些参数是拟合的、哪些结论不能从中得出。

## 1. Overview

- **目的**：自用研究工具，观察散户 / 游资 / 量化 / 机构在消息、情绪与资金流下的博弈过程；次日与 5 日预测是过程副产品，不构成投资建议。
- **范围**：510300（沪深 300 ETF）单标的，5 分钟 tick，48 个连续竞价 tick + 开盘集合竞价 + 收盘集合竞价；30 Agent 原型，可扩到 100 Agent。
- **输入**：不可变快照（L0–L4），每条记录带 `published_at` / `available_at` / `ingested_at` 与 `real` / `proxy` / `simulated` 标记。
- **输出**：事件时间线、Agent 状态、分组资金流、次日方向概率、Brier / 校准分桶、过程指标、收盘复盘。
- **不在范围**：真实下单、券商接入、多用户、逐笔 / Level-2、完整订单簿、付费数据、移动端。
- **数据现实**：仓库内预置快照全部是 **fixture 合成数据**；真实 2026 数据需通过 `python -m aby_data refresh` 采集。所有基于合成数据的命中率 / Brier 只用于验证机制，不构成统计结论。

## 2. Design concepts

### 2.1 三层 Agent 心理

| 层 | 内容 | 更新频率 |
|---|---|---|
| 特质 Traits | 风险厌恶、损失厌恶、过度自信、羊群、注意力、处置、耐心、信任 | 固定（同种子可复现） |
| 状态 States | 恐惧、贪婪、信心、压力、后悔 | 每 tick 衰减；正向温度提高唤醒与风险偏好，收益 / 波动 / 新闻 / 社交 / PnL 驱动，裁剪到 [0,1] |
| 信念 Beliefs | 期望收益 μ、不确定性 σ、感知语气、群体情绪、机构立场、锚定价格 | 慢变；新闻按来源可信度与年龄衰减，社交语气二次影响 |
| 行为阶段 BehaviorStage | 正常、补仓、绝望、割肉、回本再入场、两融强平、赎回、游资撤退 | 离散阈值迁移；跨日保留 |

参考点 = 0.7×持仓成本 + 0.3×持仓峰值。回本带（约 −2%~+3%）产生密集卖出；深亏产生处置性持有；极端亏损与高压力触发割肉。情绪温度只偏移感知与状态更新，不直接改价格。价格只由订单与撮合产生。

### 2.2 信息包与防泄漏

- 每个 Agent 每 tick 从快照按 `available_at <= asOf` 组装 `InformationPacket`；信息渠道按角色 `INFO_POLICY` 裁剪（公共 / 本类型 / 私有）。
- 信息包哈希、快照 ID 写入事件日志；同快照同 as-of 重放得到相同哈希。
- 缺失字段标 `missing`，不填 0；缺失情绪提高不确定性并转移注意力。
- 收盘真实结果放在 `sealed/`，不进入 `MarketSnapshot`，仅在推演结束后用于评分；显式读取可复用 `MarketSnapshot.readVisible()`，`availableAt > asOf` 抛 `FutureDataError`。泄漏探针在无行情输入下让模型猜方向，20 日样本用二项检验与 Wilson 区间判断。

### 2.3 市场微观结构

- T+1、100 股整手、涨跌停（510300 按 10%）、佣金 / 印花税 / 过户费、开盘与收盘集合竞价、涨停封单 FIFO 与炸板。
- 开盘与收盘集合竞价都由限价单集合发现清算价；Agent 在竞价提交带溢价的限价，未成交余量进入残余队列，下一 tick 续挂。清算价取最大成交量候选，成交量并列时取最接近参考价者（交易所平票规则）。
- 价格冲击按平方根律 `sign(imb)·1.5·σ·sqrt(|imb|/depth)`，噪声 `0.4·σ`；波动率使用基线 + 已实现波动混合，产生波动聚集。
- 收盘竞价取最大成交量价格，收盘价进入次日 `priorClose`。
- ETF 套利：`premium = ETF / IOPV - 1`，超过阈值时北向套利 Agent 通过订单表达；套利只通过订单影响价格，`advanceMarket()` 不直接读溢价。IOPV 不是贴着 ETF 价造的随机游走：竞价用快照 `baseline/nav.json` 的真实 NAV（`pricing.ts` 的 `iopv = nav ?? priorClose`），盘中每个 tick 用 PCF 篮子按成分价格重算 NAV（`engine.ts` 的 `basket.nav → nextMarket.iopv`），因此溢价是算出来的量而非装饰；真实刷新中 2026-11-06 的 NAV 为 4.191（`sourceMark=real`）。

### 2.4 社交传染

- 有向加权图：散户环形近邻 + 跨角色弱连带、游资接力环、游资 / 量化 → 散户、机构 → 前 8 散户与前 4 领袖、领袖 → 机构。
- 阈值 `θ_i = clamp(0.045 + 0.12·(1-herding_i) - 0.02·stress_i, 0.03, 0.18)`；买卖压力先合成净压力，|净压力| 不超过阈值时买卖跟随同时归零。
- 跟随强度 `follow = (1 - exp(-8·excess)) × f(susceptibility) × f(trust)`；支持两跳传播，路径记录 `root / depth / via`。
- 影响力随方向准确性动态变化：`influence = 基础角色影响力 × (0.5 + 0.5×credibility)`，credibility 按 3% EWMA 更新并夹在 [0.2,1]。
- 新闻先按来源可信度与年龄衰减，再通过邻居感知语气二次传播（两步流）。
- 关闭 `socialGraph` 后同一场景不产生扩散；面板提供 A/B 对照、最大级联深度、深度直方图与主要源头。

### 2.5 决策与 LLM

- 规则策略为主；关键角色（游资、量化、公募、北向等）在关键 tick 调用 LLM。
- 新闻用 `<UNTRUSTED_NEWS>` 定界；LLM 只能输出 JSON；订单经 schema、数量、价格、涨跌停、T+1、现金校验，非法输出降级为规则决策并记录 `llm_degraded`。
- LLM 缓存键：`sha256(templateHash | model | inputDigest | decisionPoint | agentId)`；缓存只存结果，不存提示词正文。
- 信息渠道按 `infoPolicy` 权重真实接通，权重不再只是声明：`information.ts` 把 `moneyflow → view.fundFlow`（真实快照为 `sourceMark=real` 的资金流 + 两融）、`fundamentals → holdings` 代理（`degraded`/`proxy`）、`orderflow →` 本 tick 撮合买卖量（`engine.ts` 的 `lastCohortFlow`，按 tick 重置而非全轮累计）折算成 `signals.*`，并乘上各角色的 `channelWeights`；权重 >0 而取不到值的渠道写入 `flags.missingChannels`，Agent 按「读不到」处理，不填 0。`present 但字段全空` 的记录（真实 holdings 曾如此）在就绪度里如实降级。

## 3. Details

### 3.1 状态更新（摘要）

```
fear'     = clamp(ρ_f·fear     + (1-ρ_f)·0.22 + 2.4·max(0,-ret)·lossScale + 0.12·neg + 0.08·peerSell + 0.02·temp - 0.03·pos)
greed'    = clamp(ρ_g·greed    + (1-ρ_g)·0.22 + 2.2·max(0,ret) + 0.12·pos + 0.08·peerBuy + 0.07·temp - 0.03·neg + 0.1·attention·ret5)
confidence'=clamp(ρ_c·confidence+(1-ρ_c)·0.5 + 0.08·pnl + 0.06·(tone-0.5) + 0.05·(peerBuy-peerSell) + 0.02·temp)
stress'   = clamp(ρ_s·stress   + (1-ρ_s)·0.06 + 0.35·|ret|·30 + 0.25·drawdown + 0.08·missing + 0.05·feeImpact)
regret'   = clamp(ρ_r·regret   + (1-ρ_r)·0.03 + 0.35·realizedLoss + 0.16·missedRally)
```

ρ 不再全局固定：按角色给出基准（散户动量 0.80、价投 0.90、被套 0.92、杠杆 0.78、游资 0.82、量化 0.88、公募 0.92、险资 0.94、北向 0.86），再按注意力提高响应速度、按耐心降低速度，夹在 [0.68, 0.97]。完整角色参数见 `config/psychology.json`，其 SHA-256 写入每个快照 manifest 的 `parameters.sha256`。

打分侧新增参考点项：`ref = 0.7·cost + 0.3·peak`；回本带 `0.28·exp(-((r-0.005)/0.018)^2)` 加到卖出分；深亏 `lossAversion·|r|·0.55` 从卖出分扣除（处置性持有）；`regret` 同时驱动踏空追买与浮盈回吐卖出。

### 3.2 决策与撮合

1. 组装信息包 → 更新心理 → 参考点效用打分（动量 / 价值 / 处置 / 回本带 / 损失厌恶 / 后悔 / 阶段 / 羊群 / 注意力）→ 目标权重定仓 → 生成订单。
2. 订单按价格 / 数量 / T+1 / 现金 / 涨跌停校验；T+1 锁定、现金不足、整手取整或 `patience` 冷却抑制时保留 `intentAction` / `intentQty` 与 `constraints`（`t1-locked`、`lot-rounding`、`cooldown`、`arb-*`），不静默记为观望。规则、LLM 与套利三条路径的决策记录字段一致。
3. 成交扣费并更新持仓；买入佣金计入成本，已实现盈亏为买卖双向净额。
4. 涨停封单进入 FIFO 队列；封单量跌破阈值触发炸板。
5. 开盘 / 收盘竞价独立撮合，限价集合发现价格，残余委托下一 tick 续挂。
6. 两融 Agent 有真实负债与日息；维持担保比例 `(现金 + 持仓市值) / 融资负债` 跌破 130% 时价格不敏感地强制平仓。公募在净值回撤与同业压力（同角色群体的平均收益差，剔除自身）下产生赎回压力并被动卖出。

### 3.3 事件与可复现

- 所有随机数由 `deriveSeed(scenario.seed, agent, tick, purpose)` 派生，**不包含 branchId**（共同随机数 CRN）；同快照 + 同种子 + 同 Agent/tick → 相同噪声。分支差异只能来自干预引起的状态、订单和价格路径。
- 同快照 + 同种子 + 同分支 → 相同事件日志哈希与状态哈希；空干预分支的 `stateHash` 与基线一致。
- 每 tick 一个 checkpoint；崩溃后从最近 checkpoint 恢复，合并后的事件日志哈希与不中断运行一致。Checkpoint 保存残余委托与最大级联深度。
- 取消运行不写结果、不产生评分。

## 4. 参数

### 4.1 角色参数（区间，运行时按种子采样）

| 角色 | 风险厌恶 | 损失厌恶 | 过度自信 | 羊群 | 注意力 | 处置 | 耐心 | 信任 | 现金（元） | 仓位 |
|---|---|---|---|---|---|---|---|---|---|---|
| 打板/追涨 | 0.05–0.20 | 1.8–2.5 | 0.70–0.90 | 0.70–0.90 | 0.70–0.95 | 0.30–0.50 | 0.10–0.25 | 0.40–0.70 | 30万–200万 | 0.45–0.80 |
| 价投/定投 | 0.50–0.70 | 1.5–2.2 | 0.30–0.50 | 0.20–0.40 | 0.30–0.55 | 0.40–0.60 | 0.70–0.90 | 0.50–0.80 | 50万–300万 | 0.50–0.85 |
| 被套/躺平 | 0.60–0.80 | 2.0–3.0 | 0.20–0.40 | 0.30–0.50 | 0.20–0.40 | 0.70–0.90 | 0.60–0.85 | 0.30–0.60 | 10万–80万 | 0.70–0.95 |
| 融资杠杆 | 0.00–0.10 | 1.8–2.6 | 0.70–0.90 | 0.70–0.90 | 0.60–0.90 | 0.30–0.50 | 0.10–0.20 | 0.40–0.70 | 10万–60万 | 0.85–1.00 |
| 游资/大户 | 0.05–0.25 | 1.2–1.8 | 0.60–0.80 | 0.40–0.60 | 0.75–0.95 | 0.20–0.40 | 0.20–0.40 | 0.50–0.80 | 2000万–1亿 | 0.20–0.55 |
| 量化 | 0.40–0.60 | 1.0–1.4 | 0.50–0.70 | 0.10–0.20 | 0.80–1.00 | 0.10–0.20 | 0.40–0.60 | 0.70–0.90 | 5000万–2亿 | 0.50–0.75 |
| 公募 | 0.60–0.80 | 1.0–1.5 | 0.30–0.50 | 0.10–0.30 | 0.40–0.60 | 0.20–0.35 | 0.80–0.95 | 0.60–0.85 | 5亿–20亿 | 0.75–0.92 |
| 险资 | 0.75–0.90 | 1.0–1.3 | 0.20–0.40 | 0.05–0.15 | 0.20–0.40 | 0.10–0.20 | 0.90–1.00 | 0.50–0.80 | 20亿–100亿 | 0.80–0.95 |
| 北向/套利 | 0.40–0.60 | 1.0–1.3 | 0.50–0.70 | 0.10–0.20 | 0.80–1.00 | 0.10–0.20 | 0.30–0.50 | 0.70–0.90 | 1亿–5亿 | 0.30–0.60 |

### 4.2 其他关键参数

| 参数 | 值 | 位置 |
|---|---|---|
| 初始状态区间 | fear 0.08–0.28 / greed 0.08–0.32 / confidence 0.42–0.65 / stress 0.04–0.16 | `config/psychology.json` |
| 情绪半衰期 | 按角色 ρ ∈ [0.68, 0.97]，注意力提高响应、耐心降低响应 | `psychology.ts` |
| 参考点 | `0.7×成本 + 0.3×持仓峰值` | `psychology.ts` |
| 回本带 | 中心 +0.5%，宽度 1.8%，幅度 0.28 | `psychology.ts` |
| 传染阈值 | `0.045 + 0.12(1-herding) − 0.02·stress`，夹在 [0.03,0.18] | `social.ts` |
| 跟随强度 | `(1 − exp(−8·excess)) × (0.45+0.55·susceptibility) × (0.6+0.4·trust)` | `social.ts` |
| 两跳衰减 | 0.8 × 中间节点影响力 × 上游压力 | `social.ts` |
| 可信度更新 | 方向正确 +3%·(1−cred)，错误 −3%·cred，夹在 [0.2,1] | `engine.ts` / `social.ts` / `roll.ts` |
| 两融 | 初始负债 = 自有资金 50%，日息 1.5bp，维持担保比例 `(现金+市值)/负债` < 130% 触发强平 | `agents.ts` / `constraints.ts` |
| 公募赎回 | `r' = 0.85r + 0.13·max(0,−pnl×12) + 0.02·peerGap`，peerGap = 同角色群体平均收益率 − 自身（剔除自身） | `psychology.ts` / `engine.ts` |
| 仓位 | 目标权重 = 角色上限 × 风险容量 × 信心；RA 越高目标越低 | `psychology.ts` |
| 套利阈值 | 0.15% 溢价 / 折价 | `engine.ts` |
| 成交费 | 佣金万 2.5（最低 5 元）、卖出印花税万 5、股票过户费十万分之一；510300 ETF 免印花税、免过户费 | `constraints.ts` |
| 涨跌停 | ±10%，按标的最小价位取整 | `constraints.ts` |
| 价格冲击 | `sign(imb)·1.5·σ·sqrt(|imb|/depth)`，噪声 `0.4·σ` | `pricing.ts` |
| 波动率 | `0.55×基线 + 0.45×近 13 价已实现波动`，夹在 [0.0004,0.03] | `pricing.ts` |
| 新闻衰减 | 45 分钟半衰期；来源可信度 0.55–1.0 | `information.ts` |
| 情绪温度 | 半衰期 6 个 5 分钟 tick；按 audience 过滤；买入分 `+0.7×temp`、卖出分 `−0.45×temp`（temp 归一到 ±1） | `engine.ts` / `psychology.ts` |
| 日内参与率 | 开盘 / 尾盘 1.25×，午间 0.8×；同时缩放买入规模与目标权重再平衡卖出（再平衡系数夹在 0.5–1.5），不节流应激 / 割肉类紧急卖出 | `psychology.ts` |
| 群体指标 | 每 tick `group_state` 事件带类型化 `polarization / participation / cascadeDepth`（`psy-2026.02` 之前的历史事件缺省） | `engine.ts` / `contracts` |
| LLM 关键 tick | −1、0、24、47 | `agents.ts` |
| 单日 tick | 48 根 5 分钟 + 集合竞价 | `time.ts` |

## 5. 校准

### 5.1 协议

- 快照按交易日排序后 60% 训练 / 20% 验证 / 20% 测试；测试日不参与调参。
- 过程指标：换手率、波动率、涨停家数、成交量–波动率相关、订单流自相关、处置效应、羊群指数、情绪分歧度、极化度、参与率、最大级联深度、强平次数、回本带卖出占比。
- 评分基线：三分类随机基线 Brier=2/3、hitRate=1/3；20 日回放额外给出池化分桶 ECE。
- 泄漏探针：20 个交易日、无行情输入、二项检验 + Wilson 95% 区间；未配置模型时明确返回 `insufficient-evidence`。

### 5.2 当前结果（合成 fixture，20 日）

| 指标 | 值 |
|---|---|
| 已评分日 | 20 |
| 方向命中率 | 40.0% |
| 平均 Brier（多分类） | 0.639 |
| 平均 ECE | 0.508 |
| 池化 ECE（按桶样本加权） | 0.175 |
| T..T+4 累计真值覆盖 | 16 / 20 日（尾部 4 日窗口不完整，面板显示「—」），均值 +0.458% |
| 训练 / 验证 / 测试 | 12 / 4 / 4 日 |
| 训练命中率 | 41.7% |
| 验证命中率 | 25.0% |
| 测试命中率 | 50.0% |

上表为 `scripts/replay-batch.ts`（seed 42，每种子 3 次集成，`roster-30`）在 `/tmp` 副本的复跑（2026-11-07，耗时 8,570 ms）。命中率 40.0% 与随机基线 33.3%、平均 Brier 0.639 与随机基线 0.667 的差距都在 20 个样本的噪声量级内，因此这批数字只证明管线可跑，不证明预测能力；池化 ECE 0.175 同样受「多数日概率贴在 1/3」影响。面板内「运行 20 日回放」（单种子、当前社交开关）与脚本口径不同，数值不可互比。

单日校准 100 Agent（2026-01-06）：模拟日收益 −0.12% vs 真值 +1.24%，换手 1.68（baseline 比，目标 0.5–2.0），波动率 0.090%，参与率 0.454，极化度 0.968，最大级联深度 2，强平 0 次，回本带卖出占比 0.205，卖出量占比 53.2%。20 日批量数据与校准记录见 `data/reports/replay-batch.json`、`data/reports/calibration.json`，并写入各快照 manifest 的 `calibration`。

**行为验收探针**（`psy-2026.02` 补齐 7 项审计缺口后复跑）：

- 处置效应打分接缝：浮盈 / 浮亏卖出打分比 3.38（规格 ≥1.5）；情绪温度 +40 的买入打分比 1.68（规格 ≥1.2）。
- 账户级 Odean 口径：PGR 0.684 / PLR 0.750，比值 0.913（含全部角色的汇总口径 0.926）。低于 Odean 文献的 1.5 量级——买卖被量化 / 机构的目标权重再平衡与「不交易」稀释，属模型已知偏差，未靠调阈值掩盖。
- 情绪温度的订单侧：开盘 12 个 tick 内买入委托额比 1.275，随 6 tick 半衰期衰减到收盘 0.973。
- 价格冲击接缝：大额单相对无冲击路径 3.00×（规格 ≥2×）。
- 观测完整性：20 日共 29,400 条决策记录，`contributions / intentAction / intentQty / constraints` 缺失 0 条；社交传染路径 11,732 条，最大深度 2 跳。
- 开盘集合竞价：20 / 20 日清算价落在与参考价同宽的最大成交量平台上，平票规则取最接近参考价者，故开盘价等于前收；价格发现体现在盘中连续竞价与收盘竞价。

> 行为内核 v2 修正了种子未含交易日导致的固定噪声路径，并使买卖规模对称、目标仓位内生化；平方根冲击提高到 1.5σ、噪声降至 0.4σ 后价格更由订单流驱动。20 日 fixture 上模拟日收益均值 +0.04%、标准差 0.29%，同期 fixture 真值均值 +0.212%/日、标准差 0.733%；该样本整体偏多，命中率与均值都受样本方向影响，不能外推为预测能力。详见本节解释边界。

> 仓库内 `data/reports/replay-batch.json` 与 `calibration.json` 是 v1 历史批次（只读，未随 v2 重算）；上表来自 `psy-2026.02` 在 `/tmp` 副本的 20 日复跑。

**注**：§5.3 早期 calibration 示例中 Brier=0.5877 为历史快照值，当前以 §5.2 的 20 日回放为准（manifest 未随 batch 重算）。

ETF 篮子（2026-02-02 运行，fixture PCF，3 只代理成分）：NAV/IOPV 4.432、ETF 收盘 4.391（折价 −0.93%）、指数 4040.79（基准 4000）；NAV/IOPV 与溢价进入套利决策，fixture 权重明确标 `proxy`。

5 日滚动（2026-01-27..2026-02-02，3 个种子、Agent 状态跨日传递，2026-11-07 于 `/tmp` 副本复跑）：累计收益 p10 / p50 / p90 = +0.62% / +1.26% / +1.86%，真实 T..T+4 = +2.96%（按各日 sealed 收盘对 priorClose 连乘）。样本只有 3 条链，仅用于验证状态传递与分布管线。

**解释边界**：fixture 的收益路径由种子生成，命中率与 ECE 不稳定是预期现象；这些数字只证明评分 / 校准 / 过程指标管线可用，不能外推为真实预测能力。

### 5.4 PCF 积累与收盘后自动刷新

- 历史 PCF 只从上交所当前接口逐日积累：`refresh --pcf-history <dir>` 将当日真实 PCF 原子写入 `<tradeDate>/<etf>.json`；同一交易日内容冲突时拒绝覆盖，相同内容幂等。
- 回放加载只接受 `asOf <= baselineAsOf` 的文档；最新可见的 PCF 与中证月度兜底按 `asOf` 取新，旧 PCF 不会压过更新的月度权重。未来 PCF、其他 ETF、proxy 月度权重都不能进入积累库。
- `pcf-history list/import` 可审计积累库，并从已校验快照导入 `baseline/pcf.json`（仅 `real`）。
- 收盘后定时任务（`sandbox_schedule_job` / `/sandbox schedule`）可选 `refresh`：15:00 后目标为下一交易日（盘前为当日），运行前调用 `python -m aby_data refresh`（固定 argv、无 shell），目标快照已存在则跳过；刷新失败只记录 `lastStatus=failed` 与错误，不运行、不评分、不生成假预测。
- 安全：HTTP 面板同时校验 Host、Origin（写操作必填）、`Sec-Fetch-Site`、`x-sandbox-request`；ticket 一次性兑换 token，SSE/JSON API 只认 header token；错误信封带 `requestId`。

### 5.5 评分口径、LLM 计量与审计

- 次日方向 `flatBand = 0.2%`（来自 manifest `flatBand`，缺省 0.002）；三分类概率 `p_c = (n_c + 1) / (N + 3)`，只由实际跑过的 N 个种子的日收益投票得到；三分类 Brier 为主指标，二分类把 flat 折叠为 0.5/0.5。
- `p10/p50/p90`、`intervalWidth`、`medianReturn`、`samples` 来自另一条来源：把本次会话自己的 5 分钟收益做 192 条路径的自助重采样（`packages/engine/src/forecast.ts`），再叠加市场模块自身的每 tick 波动冲击；5 日档是同一条路径再复合 4 个「去掉对数漂移」的会话，因此周中位数≈日中位数而区间更宽。`sampled=false` 表示没有可重采样的盘面，此时分位数退化为点估计，UI 与叙事都如实说明。方向概率与区间含义不同，不可互相替代：重采样中心永远贴着本次会话的涨跌，用它当概率会把「今天跌了」变成「明天必跌」。
- 校准固定 10 桶（`P(up)`），桶内记录样本数、平均置信与实际频率，按样本数加权得到 ECE；样本 < 5 在 UI 标「样本不足」。
- 基线：`random`（50/50，三分类 Brier = 0.5）、`hist_freq`（扩张窗口方向频率 + 拉普拉斯）、`persistence`（昨日方向）；三者只用 `priorReturn/historyReturns`，不使用未来数据。
- LLM 缓存跨种子复用：种子 s0 解析的决策以 `seed-reuse` 键写入同一缓存，其余种子命中并计入 `cacheHits`；`LlmMetrics` 记录真实调用数、缓存命中、降级与输入/输出 token。DSH 适配器从流式 `usage` chunk 读取 token 数。
- `GET /api/runs/:runId/audit` 与面板「审计」卡输出：快照版本、信息窗口、`rejectedFutureRecords`、LLM 缓存摘要/调用/降级/token、`eventLogHash`、`stateHash`。评分脚注区分两种情况：`manifest.fixture?.synthetic===true` 时标「合成夹具：评分流程仅用于演示，不计入准确率」；真实快照但 `sealed.scoringAllowed=false` 时标「该快照未启用真值评分，仅供过程参考」。
- 过程失真阈值来自 manifest `processThresholds`（涨停 tick 上限、相对基线波动率上下限，缺省 `{limitUpCountMax: 10, volatilityRatioMin: 0.5, volatilityRatioMax: 2}`），引擎 `explainProcessDistortion()`（`packages/engine/src/metrics.ts`）同时写入布尔位 `Score.processDistorted` 与结构化说明 `Score.processDistortion`（触发项、比值、阈值）；面板只渲染引擎给出的这句结论，不自行重算，因此文案里的倍数与徽标判定必然同源。基线波动率由引擎从快照历史 5 分钟 bar 估计。处置效应按卖出成交的已实现盈亏方向度量，而非特质均值。
- 主题：客户端把 DSH 主题放入 `theme` query，面板初始化为 `data-theme`，无参数时回退 `prefers-color-scheme`；`prefers-reduced-motion` 关闭动画。CI（`.github/workflows/ci.yml`）依次跑 typecheck、vitest、build 与 pytest。

### 5.3 参数与校准集写入

每个快照 manifest 包含：

```json
{
  "parameters": { "path": "config/psychology.json", "sha256": "ce3bea…" },
  "calibration": {
    "paramsVersion": "psy-2026.02",
    "synthetic": true,
    "trainDates": ["…"],
    "validationDates": ["…"],
    "testDates": ["…"],
    "metrics": { "scoredDays": 20, "hitRate": 0.40, "meanBrier": 0.6389, "meanEce": 0.5083, "pooledEce": 0.175 }
  }
}
```

示例为 v2 批量写入格式；仓库内既有 fixture 快照 manifest 仍保留 `psy-2026.01`，未因本次行为升级重算（`data/snapshots/` 只读）。

## 6. 验证

| 验收项 | 命令 / 证据 |
|---|---|
| 类型检查 | `npx tsc --noEmit` 通过 |
| 单元 / 集成测试 | `npx vitest run`（225 项 / 24 文件，含引擎、评分口径、数据、契约 schema 快照、Host、UI、对抗测试、行为内核 v2 与其审计补齐）。Host 测试全部显式传 `runStorePath`（临时目录），不再往仓库 `data` 同级的 `.aby-runs` 写运行工件 |
| Python 侧车 | `PYTHONPATH=python python/.venv/bin/python -m pytest python/tests`（98 项 / 14 文件，含历史 PCF、无未来选择、幂等/冲突、词表情感派生） |
| 快照校验 | `PYTHONPATH=python python3 -m aby_data validate data/snapshots/2026-01-06` |
| 确定性 / 未来数据隔离 | `engine.test.ts`、`snapshot.test.ts`（`FutureDataError` 盘前/盘中/收盘） |
| 评分口径 / 审计 | `scoring.test.ts`（10 桶、手算 Brier/ECE、三条基线）、`panel.test.ts`（`getAudit`） |
| 崩溃恢复哈希一致 | `panel.test.ts` 持久化用例 |
| 20 日回放 | `npx tsx scripts/replay-batch.ts` |
| 行为验收探针 | §5.2 探针表：处置接缝 3.38×、温度打分 1.68×、冲击 3.00×、29,400 / 29,400 条决策记录带 v2 观测字段 |
| 浏览器实测 | `scripts/verify-ui.mjs` + Playwright 截图（360 / 1440）；面板内 20 日回放逐日表含 T..T+4 真值列（16 日有值、4 日「—」）。UX 不变量由脚本实测断言：最小字号 ≥10px 且低于下限元素 0 个、可点控件高度 ≥28px（360px 下 ≥44px）且 `controlsUnder28` 为空、360px 无横向溢出、表格在卡内堆叠（`stacked: true`）而非横向滚动、侧栏视觉顺序为「次日方向 → 真实结果对照 → 分时 → 群体情绪 → 时间轴 → 收盘总结 → 分层资金流 → 消息」、粘性跳转条 8 个目标（点击后目标卡 top=56px）、术语表可展开且 10 条 dt/dd 渲染、分支删除两步确认、`pageErrors`/非预期 `consoleErrors` 为空 |
| DSH 冒烟 | `node scripts/dsh-smoke.mjs`（20/20）。一次性 `DSH_HOME` 的 profile patch 末尾追加 `id: aby-sandbox` 的 config 覆盖，把 `runStorePath`/`schedulerPath`/`llmCachePath` 钉在临时 home 内：插件这三个默认值取 `process.cwd()`，而冒烟以仓库根目录启动 dsh，此前每次跑都会往受保护的 `.aby-runs` 落一份 ~14 MB 运行工件 |
| 真实 profile 安装 | 2026-11-07 装入本地真实 web profile（dsh 0.2.2-rc.1，`engines.dsh` 命中）：`dsh plugin --profile web add -w link:<repo>/packages/host` + patch 层 insert `aby-sandbox`（全绝对路径）+ `ui-sidebar-browser disabled: false`；`--dump-config` 可见本插件行与侧栏行，与 profile 既有插件并列组合，未卸载 |
| 真实 profile 侧栏端到端 | 2026-11-07 headless Chrome（`channel: 'chrome'`）对已登录的真实 web profile 实例跑通整链：`/?token=…` 落地已登录应用（无登录弹窗）→ 输入 `/sandbox` → 命令面板出现本插件条目 → 回车后右侧栏挂出面板 iframe（ticket + theme + locale 参数）→ 在 frame 内点「运行复盘」→ 新运行 `run-2026-01-06-42-34`（49 checkpoints = 1 开盘竞价 + 47 连续竞价 + 1 收盘竞价，5735 events，`status: done`）→ 次日方向卡与真实结果对照卡渲染。证据为本地 headless 流程脚本与截图（不入库）；可复跑入口见 `scripts/verify-ui.mjs` 与 `scripts/dsh-smoke.mjs` |
| CI | `.github/workflows/ci.yml`：typecheck → vitest → build → pytest |

### 已知限制

1. 预置快照是 fixture；真实数据需刷新，且 PCF 仅 3 只成分股（标 `proxy` / `degraded`）。
2. 预置 PCF 只覆盖 3 只成分股；篮子 NAV / 指数 / 套利链路已接通，但真实 Top 20 权重需在数据刷新后由 PCF 或中证月度权重提供。
3. 批量回放的 5 日分布使用重叠窗口的日收益累积；`/sandbox roll5` 才使用真实的 5 日滚动链。样本量不足时只作展示。
4. LLM 真实调用需要 DSH 凭据；未配置时规则降级，泄漏探针返回证据不足。显著泄漏结论会把后续评分降级为过程参考。
5. 定时数据刷新需要本地 Python 3.11+ 与 `baostock`/`akshare`/`requests`；刷新失败时任务保留旧快照并告警，不生成预测。
6. 侧栏浏览器载体已在**真实 web profile 的已登录实例**里由 headless Chrome 跑通整条链路（见 §6「真实 profile 侧栏端到端」）：`/sandbox` → 右侧栏 iframe → 点「运行复盘」→ 新运行落盘 → 次日方向与真实结果对照渲染。仍未覆盖的是 **Desktop profile** 的载体（本次只测 web profile），以及人工鼠标在 GUI 里的观感（自动化用的是真实 Chrome 内核，但窗口尺寸固定 1600×1000）。该次运行 `llmMetrics = {calls: 0, cacheHits: 0, degraded: 72}`：DSH 的 `llm` 服务已注入，但插件默认 provider/model 为 `deepseek-official` / `deepseek-v4-flash`，与该 profile 实际配置的 provider/model（个人别名）不一致，故 72 次关键角色决策全部走规则降级；要用真实 LLM 需在 patch 里显式设 `llmProvider` / `llmModel`。
7. 新闻数据（`stock_news_em`）只返回最近约 10 条，2026-11-06 严格刷新实际得到 5 条；股吧情绪（`stock_guba_em`）在部分 AkShare 版本不可用。ETF 的资金流与持仓明细按个股口径的接口不覆盖 510300（`Push2` 限流），因此 `manifest.missing` 会同时记录 `moneyflow`/`holdings_proxy` 的 `SOURCE_ERROR` 子项，而 `readiness` 仍按已拿到的部分给出 `ready`/`degraded`。`--partial` 刷新会将缺失数据标为 `missing`/`degraded`，不填 0、不伪造。
8. 快照落盘格式为 JSONL/JSON + manifest；Parquet/SQLite 输出尚未实现（README 已说明）。
9. 处置效应只在决策接缝级达标（卖出分比 3.38×）；账户级 Odean PGR/PLR 0.913，未达文献 1.5 量级，成因是目标权重再平衡与不交易角色稀释成交量（§5.2 探针）。
10. 行为内核 v2 的校准与验收主要发生在合成 fixture 上；真实快照端到端已跑通（2026-11-06 严格刷新 → 面板运行 → 参与评分：`sealed.scoringAllowed=true`，4.120 收盘 −1.79%、方向命中、Brier 0.167、576 条重采样路径 P10 −2.48%～P90 −0.75%），但只有 1 个真实交易日，且该次运行 LLM 调用为 0（规则降级路径），真实 LLM + 多日真值对照仍未覆盖。
11. 自用研究工具；任何数字都不构成投资建议。
