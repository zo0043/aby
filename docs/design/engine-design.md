# 引擎设计（contracts / engine / data）

- 状态：草案 v0.1（研究文档，不含实现）；上游：`docs/specs/2026-11-06-ashare-sandbox.md`、`CONTEXT.md`、`docs/adr/0001`–`0010`
- 范围：`packages/contracts`、`packages/engine`、`packages/data`；host/client/web 只消费其输出
- 约束：TypeScript + Node 内置 `http` + Vitest；不引入框架；不依赖付费数据；引擎无 I/O

## 1. 模块边界与纯函数内核

| 包 | 允许依赖 | 禁止 | 职责 |
|---|---|---|---|
| `contracts` | 无（零运行时依赖、零 node 内置） | 任何 import | 领域类型、DTO、工具入参/出参、错误码、枚举 |
| `engine` | `contracts`、`node:crypto`（仅哈希） | `node:fs`/`http`/`net`/`process`、`data`、`host`、`web` | 纯函数推演：完整物化输入 → 事件时间线 + 终态 |
| `data` | `contracts`、`node:fs`、`node:crypto`、`node:child_process`（仅侧车） | `engine`、`host` | 快照读取校验、as-of 切片、就绪门禁、LLM 缓存、Python 侧车 |

依赖单向：`contracts ← engine ← host`，`contracts ← data ← host`；engine 与 data 互不 import，在 host 拼装。

```
┌────────────────────── host（I/O 编排）──────────────────────┐
│ http/SSE · 工具 · 命令 · 定时器 · LLM 调用 · 进程生命周期     │
└─────┬────────────────────────────────────────────┬──────────┘
   RunInput（已物化、深冻结）                    SnapshotHandle
┌─────▼──────────────────────┐    ┌────────────────▼─────────────┐
│ engine（纯、同步、可哈希）  │    │ data（fs / 子进程 / 缓存）    │
│ runScenario → RunResult    │    │ open → slice(asOf) → View     │
└─────┬──────────────────────┘    └────────────────┬─────────────┘
      └────────────► contracts ◄───────────────────┘
```

引擎内部（全部纯函数，自下而上）：

```
run/runScenario.ts · phases/{session,calendar}.ts · info/{buildPacket,channels,attention}.ts
psych/{update,params,biases}.ts · psych/{social,aggregate}.ts（同伴 / 社交图 / 群体指标）
policy/{rulePolicy,llmPolicy,llmReplay,utility}.ts（动作生成；LLM 仅缓存查表）
exec/{constraints,fees,lots,t1,ledger}.ts · market/{matching,pricing,impact,liquidity,limits,auction}.ts
market/{basket,arb}.ts（P1.5）· memory/memory.ts · checkpoint/{checkpoint,fork,hash}.ts
forecast/{forecast,score,metrics}.ts
```

**三条 I/O 隔离硬规则**：① 输入物化——`data` 预先把整天 as-of 切片组装成 `RunInput`，engine 不持有 reader、不接收回调、不 `await`；② 异步外置——LLM 不在内核，内核只在关键时点发 `LlmRequest`，未命中则降级规则，host 用「提议→解析→重跑」循环（每轮至少解析一条否则全降级，保证收敛）；③ 时间与随机外置——时间只来自 `Scenario.tradingDay + SessionCalendar`，随机只来自 `SeededRng`，源码扫描测试禁止 `Date.now`/`Math.random`/`node:fs`。

```ts
export function runScenario(input: RunInput): RunResult;              // 同步、纯
export function resumeFrom(cp: Checkpoint, input: RunInput): RunResult;
export function replayEvents(e: readonly EngineEvent[]): RunState;     // 事件 → 状态
// RunResult = { branchId, events, finalState, checkpoints, forecast, metrics, audit }
```

## 2. 核心类型草案（contracts）

金额用**整数分**（`Money`），股数整数，价格 `Price`（元，两位小数）；浮点只用于冲击与统计，写回前取整，使守恒测试不依赖浮点比较。

```ts
// ---- ids / 基础
type Ticker = string;    // '510300' | '000300' | '600519'
type TradingDay = string; type Instant = string;   // ISO8601 +08:00
type TickIndex = number;  // 连续竞价 0..47
type Money = number;      // 整数分
type Price = number; type Shares = number; type BranchId = string; // 'baseline' | 'B1'
type SourceTag = 'real' | 'proxy' | 'simulated';
type Session = 'pre_open'|'call_auction'|'morning'|'noon_break'|'afternoon'|'close_auction'|'closed';

// ---- 三时点与真伪（L1/L2）
type Sourced<T> = { status:'present'; value:T; publishedAt:Instant; availableAt:Instant;
    ingestedAt:Instant; source:SourceTag; origin:string }
  | { status:'missing'; reason:'not_published'|'fetch_failed'|'not_covered'|'stale';
      expectedAt?:Instant; source?:SourceTag };

// ---- 快照：data 实现，engine 只消费 MarketView
interface MarketSnapshot { manifest: SnapshotManifest; slice(asOf: Instant): MarketView }
interface SnapshotManifest { snapshotId:string; schemaVersion:string; engineVersion:string;
  baseDay:TradingDay; tradingDay:TradingDay; checksum:string;
  coverage: Record<DataCategory, { from:TradingDay; to:TradingDay;
    fetchedAt:Instant; lagDays:number; source:SourceTag }>;
  paramsVersion:string; agentTemplateVersion:string; seed:number;
  realWeightSource?: 'pcf'|'monthly_index'|'none' }
interface MarketView { asOf:Instant; tickIndex:TickIndex; session:Session; symbol:Ticker;
  bars5m: Sourced<readonly Bar[]>; quote: Sourced<Quote>;   // 只含 availableAt <= asOf
  priorClose:Price; limitUp:Price; limitDown:Price;
  news: readonly NewsItem[]; social: Sourced<SocialDigest>; fundFlow: Sourced<FundFlow>;
  basis: Sourced<BasisQuote>; readiness: ReadinessReport;
  audit: { rejectedFutureRecords:number; newestAvailableAt:Instant } }

// ---- L4 信息包
interface InformationPacket { packetId:string; hash:string; asOf:Instant; tickIndex:TickIndex;
  agentId:string; role:AgentRole; cohort:Cohort;
  market: { last:Price; ret1:number; ret5:number; vol20:number; volume:number;
            limitState:'none'|'up'|'down'; iopv?:Price };
  news: readonly NewsView[];                 // Top-K 摘要，带 tone 与 untrusted 标记
  social?: SocialDigest; channelWeights: Record<InfoChannel, number>;
  private: { cash:Money; positions:readonly PositionLot[]; pnlDay:Money;
             costBasis:Price; memoryDigest:MemoryDigest };
  flags: { missingChannels:InfoChannel[]; truncated:boolean; packetInjected:boolean } }

// ---- 三层心理
type AgentRole = 'retail_momentum'|'retail_value'|'retail_trapped'|'retail_leverage'
  |'hot_money'|'quant'|'mutual_fund'|'insurer'|'northbound_arb';
type Cohort = 'retail'|'hot_money'|'quant'|'institution'|'foreign';
interface Traits { riskAversion:number; lossAversion:number; overconfidence:number; herding:number;
  attention:number; disposition:number; patience:number; trust:number }
interface States { fear:number; greed:number; confidence:number; stress:number; regret:number } // [0,1]
interface Beliefs { expectedReturn:number; uncertainty:number; perceivedTone:number;
  perceivedCrowd:number; perceivedInstitution:number; anchorPrice:Price }
interface PositionLot { symbol:Ticker; qty:Shares; sellable:Shares; costPrice:Price; acquiredDay:TradingDay }
interface Portfolio { cash:Money; lots:readonly PositionLot[]; realizedPnlDay:Money }
interface AgentProfile { agentId:string; name:string; role:AgentRole; cohort:Cohort; llmEligible:boolean;
  paramsVersion:string; traits:Traits; infoPolicy:Record<InfoChannel,number>; initialCash:Money }
interface AgentState { agentId:string; states:States; beliefs:Beliefs; portfolio:Portfolio;
  memory:MemoryDigest; lastChange?:StateChangeReason }

// ---- 订单与成交
interface OrderIntent { orderId:string; agentId:string; tickIndex:TickIndex; symbol:Ticker;
  side:'buy'|'sell'; qty:Shares; type:'limit'|'market'|'auction'; limitPrice?:Price;
  tif:'tick'|'day'; conviction:number; decisionId:string }
interface Fill { fillId:string; orderId:string; agentId:string; tickIndex:TickIndex; symbol:Ticker;
  side:'buy'|'sell'; qty:Shares; price:Price; notional:Money; fees:FeeBreakdown;
  liquidity:'taker'|'maker'|'auction'; remainingQty:Shares }
interface Rejection { orderId:string; code:RejectionCode; detail:string }

// ---- 行情切片
interface MarketTick { tickIndex:TickIndex; session:Session; asOf:Instant; symbol:Ticker;
  open:Price; high:Price; low:Price; last:Price; volume:Shares; amount:Money; netImbalance:number;
  spread:Price; depthTop:Shares; limitState:'none'|'up'|'down';
  sealedVolume?:Shares; iopv?:Price; premium?:number; participants:number }

// ---- 事件（唯一真相）
type EngineEvent = { seq:number; branchId:BranchId; tickIndex:TickIndex; at:Instant; session:Session } & (
  | { type:'tick'; market:MarketTick }
  | { type:'packet'; agentId:string; packetHash:string; missing:InfoChannel[] }
  | { type:'state_delta'; agentId:string; delta:Partial<States>; cause:StateChangeReason }
  | { type:'decision'; agentId:string; decision:DecisionRecord }
  | { type:'order_intent'; intent:OrderIntent } | { type:'order_rejected'; rejection:Rejection }
  | { type:'fill'; fill:Fill } | { type:'limit_touch'; symbol:Ticker; side:'up'|'down'; sealedVolume:Shares }
  | { type:'news'; news:NewsView; audience:Audience } | { type:'intervention'; intervention:Intervention }
  | { type:'llm_request'|'llm_degraded'; agentId:string; cacheKey:string; reason?:string }
  | { type:'checkpoint'; checkpointId:string; stateHash:string }
  | { type:'process_metric'; metrics:ProcessMetrics }
  | { type:'close'; market:MarketTick; dailyReturn:number } | { type:'forecast'; forecast:Forecast });

// ---- 场景 / 检查点 / 分支 / 预测 / 评分
interface Scenario { scenarioId:string; tradingDay:TradingDay; snapshotId:string; seed:number;
  tickMinutes:5|1; agentTemplateId:string; interventions: readonly Intervention[];
  options:{ socialGraph:boolean; contagion:boolean; sentimentTemperature:number;
            closingAuction:boolean; arbT0:boolean; maxAgents:number } }
interface Intervention { interventionId:string; at:TickIndex; kind:'news'|'sentiment'; audience:Audience;
  payload:{ headline?:string; tone?:number; salience?:number; temperature?:number } }
interface Checkpoint { checkpointId:string; branchId:BranchId; tickIndex:TickIndex; asOf:Instant;
  stateHash:string; rngStreams:Record<string,number[]>; agents:readonly AgentState[];
  market:MarketTick; queue:readonly OrderIntent[]; eventSeq:number; llmCacheDigest:string;
  processMetrics:ProcessMetrics }
interface Branch { branchId:BranchId; runId:string; parentBranchId?:BranchId; forkCheckpointId?:string;
  createdAtTick:TickIndex; trigger:'baseline'|'news'|'sentiment'|'rollback';
  label:string; scored:boolean }                       // 仅 baseline 为 true
interface Forecast { forecastId:string; runId:string; branchId:BranchId; horizon:1|5; asOf:Instant;
  daily:{ pUp:number; pDown:number; pFlat:number; flatBand:number; quantiles:{ p10:number; p50:number; p90:number } };
  fiveDay?:{ p10:number; p50:number; p90:number; samples:number[] }; seeds:readonly number[];
  llmReusedAcrossSeeds:boolean; model:{ engineVersion:string; paramsVersion:string; llmModel?:string } }
interface Score { scoreId:string; forecastId:string; scored:boolean;
  blockedReason?:'counterfactual'|'leakage_risk'|'missing_truth';
  realized?:{ returnT:number; return5d:number }; direction:{ hit:boolean; predicted:'up'|'down'|'flat' };
  brier:{ multiclass:number; binary:number }; calibration:{ bins:CalibrationBin[]; ece:number };
  baselines:{ name:'random'|'hist_freq'|'persistence'; brier:number; hitRate:number }[];
  process:ProcessMetrics }
```

`EngineEvent` 是唯一真相：状态 = `events` 的 fold，checkpoint 只是缓存，面板读的都是投影。

## 3. 5 分钟 tick 生命周期

| 段 | 时钟 | tick | 说明 |
|---|---|---|---|
| 盘前 | 08:30–09:15 | — | 日切、就绪门禁、盘前 LLM（08:45 决策 / 09:00 汇总）、T-1 记忆迁移 |
| 开盘集合竞价 | 09:15–09:20 提交可撤；09:20–09:25 冻结 | 虚拟段 | 9:25 单一价成交，产生开盘价 |
| 上午连续竞价 | 09:30–11:30 | 24（`tick 0..23`） | 09:30–09:35 为 tick 0 |
| 午间 | 11:30–13:00 | — | 零成交事件；新闻入场、记忆压缩、午盘 LLM（11:35） |
| 下午连续竞价 | 13:00–15:00 | 24（`tick 24..47`） | P1.5 中 14:57–15:00 让位收盘竞价 |
| 收盘 | 15:00 | — | 收盘价、日收益、次日预测、过程指标 |

`tickMinutes = 1` 仅用于最新日 demo：48×5 拆为 240 个 1 分钟 tick，逻辑不变，图上标注粒度。

**单 tick 固定流水线（顺序不可换）**

```
1 感知 buildPacket(view, agent) → InformationPacket（hash / missing / audit）
2 心理 updateStates：先衰减回基线 → 叠加刺激 → 裁剪
3 信念 updateBeliefs（慢，可含 LLM 有界修正）
4 决策 rulePolicy | llmPolicy(cache) → OrderIntent[] 或 hold
5 约束 T+1 / 涨跌停 / 整手 / 现金 / 风控 → accepted | Rejection
6 撮合 clear(accepted, book, participationCap) → Fill[]（批量单一价）
7 价格 pricing(netImbalance, volume, prevPrice, fairValue, rng) → MarketTick
8 事件 emit(tick, fills, rejections, state_delta, decisions, llm_*)
9 记忆 memory.update(fills, pnl, regret) → MemoryDigest'
10 聚合 aggregate(states) → 群体指标（只读，不反写个体）
11 检查点 每 6 tick / 干预 / 竞价前后 saveCheckpoint（含 stateHash）
```

三条顺序性约束：① **tick 内决策使用上一 tick 收盘价**，本 tick 价格由本 tick 订单生成，Agent 无法对自己的成交价反应（避免自我实现的前视）；② 限价与涨跌停判定用 `prevClose`（tick 0 用竞价开盘价），不用本 tick 未知价；③ **情绪不进入第 6/7 步**，`pricing()` 入参无任何心理字段。

```ts
buildPacket(v:MarketView, a:AgentState, p:AgentProfile, inj:Intervention[], rng:SeededRng): InformationPacket;
updateStates(pkt:InformationPacket, prev:MarketTick, s:States, t:Traits, temp:number, peer:PeerSignal, rng:SeededRng): States;
updateBeliefs(pkt:InformationPacket, s:States, b:Beliefs, llm?:LlmBeliefDelta): Beliefs;
decide(pkt:InformationPacket, s:States, b:Beliefs, t:Traits, llm?:LlmDecision): DecisionRecord;   // 步骤 3/4
applyConstraints(intents:OrderIntent[], pf:Portfolio, m:MarketTick, rules:SymbolRules): { accepted:OrderIntent[]; rejected:Rejection[] };
clear(accepted:OrderIntent[], ctx:ClearContext): { fills:Fill[]; market:MarketTick };            // 步骤 5/6
```
集合竞价复用同一套函数，`clear()` 走 `auction.ts`：价格优先、同价时间优先，取最大成交量价；09:20–09:25 撤单 → `Rejection('AUCTION_FROZEN')`。

## 4. 价格形成

### 4.1 P0/P1：510300 单标的

```
Q_t = Σ buyQty − Σ sellQty（本 tick 可成交部分）
V_t = V_exo,t + Σ fillQty              ADV_t = EWMA(|V|,20)      σ_t = EWMA(|r|,20)
冲击 Δp_imp  = P · clip(Y · σ_t · sign(Q_t) · sqrt(|Q_t|/ADV_t), −cap, +cap)
回归 Δp_fair = θ · (F_t − P)           // P0：IOPV/昨收；P1.5：篮子净值
噪声 ε_t ~ N(0, ν·σ_t)                 // SeededRng
P_t = clamp(round2(P + Δp_imp + Δp_fair + ε_t), limitDown, limitUp)
```

默认 `Y≈0.6`、`θ≈0.05`、`ν≈0.3`、`cap≈3%`，由 `paramsVersion` 覆盖并写 manifest；校准判据是 `模拟波动/真实同日波动 ∈ [0.5,2.0]`（S5 与 US-41 同一判据）。

**流动性**：不建订单簿，用参与率上限近似深度：`capPerTick = max(minLot, 0.15·V_t)`，`spread = max(0.001, 0.002 + k·σ_t)`，`depthTop = f(ADV_t, spread)`（用于排队与封单展示）。可成交价条件：买 `limitPrice >= P_t`、卖 `limitPrice <= P_t`；成交 `min(qty, capPerTick·priorityShare)`；价格优先，同价按 `seq`（决定论的时间优先）；余量入当日队列，`tif:'tick'` 末过期，`tif:'day'` 留到尾盘/封单。

**涨跌停**：`limitUp = round2(prevClose·(1+pct))`，`pct` 来自标的元数据（ETF 10%、主板 10%、双创 20%、ST 5%）。P0/P1：涨停买入/跌停卖出**不成交**，进 `sealed` 队列并记 `limit_touch`；反向单正常成交。

**T+1**：`PositionLot` 双计数——买入只增 `qty` 与 T1 锁定，日切 `sellable = qty`；卖出校验 `qty <= sellable`，违反 `Rejection('T1_LOCKED')`。

**费用**（分）：`commission = max(500, round(notional·0.00025))`；股票卖出 `stamp = round(notional·0.0005)`；股票双边 `transfer = round(notional·0.00001)`；510300 免印花税、免过户费。费用成交时从现金扣除，不进成本价。

**整手**：买入向下取整到 100 的倍数（<1 手拒绝 `LOT_SIZE`）；卖出允许零股，余额 <100 须一次清仓。

**收盘**：P0/P1 用 14:55–15:00 最后一根 bar 收盘；P1.5 走 §4.3 收盘竞价。

### 4.2 P1.5：Top 20 篮子 → 指数 → ETF 套利

- 篮子：`r_i,t = β_i·r_index,t + Δp_imp,i + ε_i,t`，权重取 T-1 可见的 PCF / 月度权重（`Σw_i = 1`）。
- 指数：`I_t = Σ w_i·p_i,t / divisor`；只用于展示、beta 与叙事，不作为下单标的（ADR-0004）。
- 净值：`NAV_t = (Σ n_i·p_i,t)/unitsPerBasket − liabilitiesPerUnit`，`n_i`、`unitsPerBasket` 来自 PCF。
- 溢价：`π_t = P_etf,t/NAV_t − 1`；`|π| > c ≈ 0.003`（费用 + 跟踪误差 + 冲击缓冲）时反向操作：溢价「买篮子→申购→卖 ETF」，折价「买 ETF→赎回→卖篮子」；受资金、`unitsPerBasket`、篮子可成交量三重约束，不足时按比例缩量（`arbPartialUnit`，ODD 标注）。
- `arbT0`（默认 true）表示一级申赎份额当日可卖——建模假设，不是监管断言，须写入 ODD 与 manifest。
- 套利反馈只走两条通道：ETF 订单进 `clear()`，篮子订单进成分股冲击；**禁止**把 `π` 直接写进 `P_etf` 方程。

### 4.3 封单排队与收盘竞价（P1.5）

- 封单：涨停维护 FIFO `{seq, agentId, qty}` 与 `sealedVolume`；每 tick 成交概率 `p_seal = min(1, matchedVolume/sealedVolume)`，按队列位置依次部分成交；`sealedVolume < 0.3·当日均封单` 或卖压超 `2·cap` 时触发 `limit_break`（炸板），价格回落 `γ ≈ 0.5–1.5%`。
- 收盘竞价：14:57–15:00 收单不可撤；15:00 取成交量最大价（并列取最接近前收），余量转次日队列；Agent 决策复用 `decide()`，但 `type:'auction'` 只用市价或对手价。

## 5. 心理模型

### 5.1 三层与本 tick 顺序

`traits`（初始化抽样，日漂移 ≤2%）→ `states`（每 tick）→ `beliefs`（每 tick，慢）。全部有界，越界 clip 并记 `state_clamped`（调试视图可见）。

### 5.2 状态方程（先衰减回基线，再叠加刺激，再裁剪）

```
x' = x_base + ρ_x·(x − x_base) + Σ_k w_k·s_k,   clip [0,1]

F' = F_b + ρF(F−F_b) + αF·max(0,−r)/σ_t + βF·neg + γF·peer_sell + δF·temp
G' = G_b + ρG(G−G_b) + αG·max(0, r)/σ_t + βG·pos + γG·peer_buy  + δG·temp
C' = C_b + ρC(C−C_b) + ηC·PnL_norm + θC·(tone−0.5) + ιC·(peer_buy−peer_sell)
S' = S_b + ρS(S−S_b) + ζS·σ_realized + κS·drawdown + λS·missingPenalty
R' = R_b + ρR(R−R_b) + losses_realized + regret_gap      // regret_gap = (P−anchor)/anchor 的正部
```

`r` 除以 `σ_t` 归一化；`PnL_norm = pnlDay/(0.02·equity)`；`neg/pos` 为新闻语气强度加权和；`temp ∈ [−1,1]` 只进入感知权重与 F/G，**不进价格**。

### 5.3 信念

```
μ' = μ + λμ(signal−μ) + ν(G−F) + λL·Δμ_llm       clip ±3σ_daily
σ' = σ_b + ρσ(σ−σ_b) + a·σ_realized + b·|tone−0.5| + c·regime + penalty(missing)
anchor' = anchor + κ(P−anchor), κ≈0.05
toneP' = toneP + λT(tone_eff−toneP);  crowdP' += λC(peerBuy−peerSell−crowdP);  instP' += λI(instSignal−instP)
```

`signal = Σ_channel weight·channelSignal`（量价、新闻语气、资金流、社媒、溢价/基差）。`missingPenalty` 提高 σ 并把注意力转向量价——缺失不是「中性」。

### 5.4 分类参数（`psych/params.ts` 默认值，区间写 manifest）

| 角色 | λrisk | 损失厌恶 | 过度自信 | 羊群 | 半衰期 | 主要偏差 |
|---|---|---|---|---|---|---|
| retail_momentum | 0.85 | 2.1 | 0.80 | 0.80 | 3–5 tick | FOMO / 过度自信 / 羊群 |
| retail_value | 0.40 | 1.8 | 0.40 | 0.30 | 日 | 锚定 / 损失厌恶 |
| retail_trapped | 0.30 | 2.5 | 0.30 | 0.40 | 日 | 处置 / 后悔 |
| retail_leverage | 0.95 | 2.2 | 0.80 | 0.80 | 小时 | 恐慌 / 过度自信 |
| hot_money | 0.85 | 1.5 | 0.70 | 0.50 | 3–5 tick | 动量 / 打板 / 止损 |
| quant | 0.50 | 1.2 | 0.60 | 0.15 | 3–5 tick | 反转 / 风控阈值 |
| mutual_fund | 0.30 | 1.3 | 0.40 | 0.20 | 日–周 | 排名 / 风格约束 |
| insurer | 0.18 | 1.1 | 0.30 | 0.10 | 周 | 估值 / 政策 |
| northbound_arb | 0.50 | 1.1 | 0.60 | 0.15 | 3–5 tick | 溢价 / 基差 |

派生：`αF = 0.6·attention·(1+lossAversion)/2`，`γ = 0.4·herding`，`ηC = 0.3·(1+overconfidence)`，`λμ = 0.25·trust`。30 个 Agent 的抽样值写 `snapshots/<id>/agents.json` 并计入 manifest。

### 5.5 偏差 → 参数 → 后果

| 偏差 | 实现位置 | 公式/开关 | 可观察量 |
|---|---|---|---|
| 处置效应 | 卖出概率 | `p_sell *= 1 + disposition·tanh(profit/cost)` | 盈利单持有短于亏损单 |
| 损失厌恶 | 效用 | `U -= λ_LA·max(0,−E[ret])` | 下跌抛压非线性 |
| 过度自信 | σ 与仓位 | `σ̂ = σ(1−0.4·oc)`，`qty *= 1+0.5·oc` | 换手与集中度上升 |
| 羊群 | 效用 + 同伴 | `h = 0.4·herding` | 同向订单占比 |
| FOMO | 效用 | `bFOMO = 0.5·attention·max(0,mom5)` | 尾盘追涨 |
| 锚定 | 参考价 | 以 `costPrice` 或 `prevHigh` 为锚 | 回本抛压、前高压制 |
| 注意力 | 感知 | 每 tick 只看 Top-`quota` 新闻 | 反应滞后 |

```
U_buy  = μ̂/σ̂ − λrisk − cost_bps/1e4 + h(peerBuy−peerSell) + bFOMO − anchorDrag
U_sell = −μ̂/σ̂ − λrisk − cost_bps/1e4 − h(peerBuy−peerSell) + dispositionTerm + anchorRelief
conviction = sigmoid((U−θ_role)/τ);  qty = lot(equity·conviction·sizeMult/P);  U 分项写入 DecisionRecord
```

### 5.6 同伴信号 / 社交图 / 群体指标

- **P0/P1 简化**：不建图。`peerBuy = 同类上一 tick 买入金额/同类成交额`，`peerSell` 同理；同类汇总在 tick 末计算、下一 tick 生效（防同 tick 循环依赖）。`contagion=false` 时恒为 0，供 A/B。
- **P1.5 社交图**：有向加权图（散户聚类、游资/大 V 领袖、机构弱连接）；`e_ij = w_ij·actionStrength_j·susceptibility_i`，`Σ_{j卖出} w_ij > θ_i` 时按 `1−exp(−k·excess)` 跟随；`θ_i` 由 `herding` 与 `stress` 给出。
- **群体指标**：群情温度 `Σ w_i(G_i−F_i)/Σ w_i`（资金加权）、分歧度 = 加权标准差、羊群指数 = 同向订单占比 − 0.5、脆弱度 = `P(stress>0.7)`。只读，不回写个体。
- **情绪只通过订单影响价格**：`pricing()` 不接受情绪参数；测试用同一订单序列 + 不同 Agent 状态跑两遍，价格路径哈希必须一致。

## 6. 确定性、可复现与分支

**种子层次（无共享顺序流）**

```
streamKey = sha256(runSeed | branchSalt | agentId | tickIndex | purpose | counter)
rng       = sfc32(streamKey 前 4 个字)
```

每个 `(agent, tick, purpose)` 一条独立子流，`purpose ∈ {decision, noise, sampling, auction}`。新增一次抽样不会移动其他 Agent 的序列——这是分支重跑与「加日志不破坏历史」的前提。

**事件溯源与哈希**：事件日志是唯一真相，`replayEvents(events)` 必须复现 `stateHash`（属性测试）。规范化用 `canonicalJson`（键排序、价格两位、金额整数、浮点先量化到 `1e-8`）；三级哈希 `inputDigest`（manifest.checksum + scenario + 模板 + paramsVersion + seed）、`stateHash`、`eventLogHash`。US-02 的「完全一致」= 三者全等。

**检查点与 fork**：每 6 tick、每次干预、竞价前后存 checkpoint（含 `rngStreams` 计数器、队列、`llmCacheDigest`）。`fork(cp, intervention)` 设 `branchSalt = hash(parentSalt|branchId)`；`tick <= forkTick` 的事件直接引用父分支不重算。等价性定理（测试）：`fork@k` 无干预跑到收盘的三级哈希 == 基线；干预后 `k` 之前事件哈希不变。`scored` 仅 baseline 为 true。

**LLM 缓存与降级**：键 = `sha256(promptTemplateHash|model|inputDigest|decisionPoint|agentId)`，温度 0。内核只查表：命中出决策，未命中记 `llm_missing` 走规则，host 补调后从 checkpoint 重跑受影响 tick。非法输出（schema 失败、数量/价格越界）→ `Rejection('LLM_INVALID')` + 规则降级 + `llm_degraded`；信念修正裁剪到 `±0.5σ`。多次模拟：LLM 在种子 `s0` 解析一次、其余复用（US-11），`llmReusedAcrossSeeds = true`。新闻在宿主侧包成不可信数据块（定界符 + 指令层级），engine 只看到 `LlmDecision`。

## 7. 评分

| 项 | 定义 | 备注 |
|---|---|---|
| 次日方向 | `flatBand = 0.2%`：`r>band → up`，`r<−band → down`，否则 flat | band 写 manifest |
| 概率 | `p_c = (n_c+1)/(N+3)`，`N = 3..5` 种子；`p10/p50/p90` 来自另一条接缝：把本次会话的 5 分钟收益按 192 条路径重采样（后续会话只去对数漂移、不给方向），只回答「这种盘面再来一遍会落在哪」 | 概率=模型信念，区间=盘面重放；两者都须在 UI 标注含义 |
| Brier | 三分类 `Σ_c(p_c−y_c)²`；二分类把 flat 折叠 0.5/0.5 | 主指标 + 可比指标 |
| 校准 | 10 桶（`P(up)`），每桶 `n/平均置信/实际频率/贡献`，`ECE = Σ(n_b/N)|acc_b−conf_b|` | `n<5` 标样本不足 |
| 5 日档 | 逐日滚动真值 `T..T+4`；预测档为同一条路径再复合 4 个无漂移会话，故周中位数≈日中位数、只更宽 | P2 |
| 过程指标 | 换手率、波动率、涨停家数、量–波相关、订单流自相关、处置效应强度、羊群指数、分歧度 | 超阈值标「过程失真」 |
| 基线 | `random`(50/50)、`hist_freq`（扩张窗口）、`persistence`（昨日方向） | 均不用未来数据 |
| 计分资格 | `branch.scored` + 泄漏探针通过 + 有真实结果 | 反事实返回 `blockedReason:'counterfactual'` |

`scoreForecast(forecast, truth, cfg)` 为纯函数，`truth` 由 data 提供（回放读快照，live 读 T 日结果）。

## 8. 分阶段模块与验收

| 阶段 | 模块 | 验收标准（可测） |
|---|---|---|
| **P0** | contracts 核心；packet builder；psych update；rule policy；constraints/fees/ledger；ETF pricing+matching；event log+hash；checkpoint；次日方向 forecast；purity/determinism 守护 | 30×48 < 2s；同种子 `eventLogHash` 相等；未来记录拒绝并抛错；每笔成交后现金+持仓成本+费用守恒（整数分）；T+1 与涨停不成交各有反例；48 tick 完整、午间零成交；状态 ∈ [0,1] 无 NaN |
| **P1** | 全量偏差；简化同伴 + contagion 开关；群体指标；决策归因；分支 fork；真实结果评分；面板投影读模型 | 基线输出三概率 + 分位；`contagion=false` 无级联（回撤差 < 阈值）；fork 等价性通过；规则-only < 2s、含 LLM < 60s；八项过程指标产出 |
| **P1.5** | 篮子/指数/申赎套利；100 Agent；社交图；封单排队；收盘竞价；校准 harness | 套利开启后 `|π|` 中位数 < 2c；100×48 < 5s；收盘价由竞价产生且成交量最大；封单排队位置与炸板可复现；过程指标落区间 |
| **P2** | 5 日滚动、日切迁移、20 日回放、校准分桶、训练/验证/测试切分 | 5 日分布与真实 `T..T+4` 对照；日切后 `sellable`/anchor/后悔/信念按规则迁移；测试日不参与调参（元数据断言）；Brier 与 ECE 表输出 |
| **P3** | 幂等 `runScenario`、恢复与取消、定时触发接口 | 崩溃后从 checkpoint 恢复哈希一致；取消不产出评分；同 `(snapshot, seed)` 重复触发结果相同 |

## 9. 测试矩阵（US-01..US-47）

| US | 层 | 归属 / 关键断言 |
|---|---|---|
| US-01 / US-04 | 集成 + 单元 | data：刷新返回路径/覆盖/校验和，失败显式报错不静默顶替；缺失走 `{status:'missing'}`，序列化无 0 占位 |
| US-02 / US-30 | 属性 + 黄金 | engine：同快照同种子同缓存 → 三级哈希全等；`rejectedFutureRecords` 写入审计报告且 CI 常驻 |
| US-03 | 单元（盘前/盘中/收盘） | engine：注入 `availableAt > asOf` → `FutureDataError` |
| US-05 / US-06 | 黄金 | engine：非交易日/训练截止前拒绝并给原因；48 tick、午间零成交、1 分钟模式 240 tick |
| US-07 | 单元 | engine：30/100 阵容数量与资金分布符合模板；换手率比值可算 |
| US-08 | 属性 | engine：T+1、涨停不成交、整手、费用守恒、队列不丢单 |
| US-09 | 契约 | engine：`LlmDecision` schema 校验、越界裁剪、缺失降级、调用数 20–32 |
| US-10 | 集成 | engine：ETF 冲击自洽；P1.5 篮子加权与「溢价→反向订单」 |
| US-11 | 黄金 | engine：三概率 + 分位 + 5 日分布；3–5 种子且 LLM 只解析一次 |
| US-12 | 单元 | engine：决策含阈值、变量、信息包 hash、成交回指；不存思维链 |
| US-13 / US-14 / US-15 | 属性 + 集成 | engine：从 `viewTick` fork、`k` 前哈希不变、`scored=false`；温度只改 F/G 与感知权重（同订单序列同价格哈希）；任意 checkpoint 重入等幂、删分支不影响基线 |
| US-16 / US-17 / US-18 | 集成 + 单元 | projection：分时对齐时间轴、涨跌停/竞价/午休标记；资金流 = 该类型 fill 汇总（对账恒等式）；决策流排序与筛选 |
| US-19 / US-20 / US-22 | 单元 + 契约 | projection：新闻带三时点与受众、真实与模拟分列；干预全部写事件并可预览受众；`SourceTag` 必填、proxy 不得标 real |
| US-21 / US-28 / US-29 | 单元 | score：单日样本标注、未跑赢基线标记、仅基线计分；已知夹具下命中/Brier/分桶；三条基线均可算 |
| US-23 / US-24 / US-25 / US-26 | 冒烟 + 契约 + E2E | host / web（引擎只暴露 `runTradingDay` 纯入口与 handler），引擎侧断言入参 schema |
| US-27 | 集成 | host 调度 + engine 幂等（P3）；失败保留上次快照不产假预测 |
| US-31 / US-32 | 单元 | data：权重 `availableAt <= T-1 15:00`、月度权重输出 `lagDays`；六类就绪灯、关键类缺失 `canRun=false` |
| US-33 / US-34 | 集成 | host+data：探针命中率/p 值/CI，`p≤0.05` 评分降级；engine：20 日批量、训练/验证/测试切分 |
| US-35 / US-36 | 单元（P1.5） | engine：封单量/排队位置/成交概率/炸板阈值；竞价单一价、不可撤、收盘与次日衔接 |
| US-37 | 属性（P1.5） | engine：传染开关 A/B 差异、扩散路径可导出、关闭后无级联 |
| US-38 | 契约 | engine：非法 LLM 订单被拒并记录；host：token + Origin 校验 |
| US-39 / US-40 | E2E + 集成 | web 响应式（不涉引擎）；host 叙事只引用事件 id，不编造 |
| US-41 / US-47 | 单元 + 黄金 | engine.metrics：八项指标与阈值标记；训练/留出/测试切分、ODD 字段与 manifest 参数齐全、失真标记 |
| US-42 | 集成 | engine：checkpoint 恢复哈希一致、取消无半成品评分；host：端口/子进程清理 |
| US-43 / US-44 | 属性 | engine：信息包 hash 稳定、无越权字段、缺失标 missing 且 σ 上调；状态衰减—刺激—裁剪、同种子同序列、温度不触价 |
| US-45 / US-46 | 单元 + 集成 | engine：七类偏差方向性用例与贡献字段非空；projection：聚合情绪/羊群/分歧度、分支情绪分叉对齐 |

单元/属性/黄金用例放 `packages/engine/test/{unit,property,golden}`；集成放 `packages/*/test/integration`；E2E 归 web 的 Playwright。

## 10. 实现顺序与 ticket

见 `docs/tickets.md`「引擎」章节：E-01 → E-20，按 `契约 → 数据读取桩 → 纯内核骨架 → 约束与撮合 → 心理 → 分支 → 评分 → P1.5` 递进，每个 ticket 带可执行验收点。
**需写入 ODD 的建模假设**：`arbT0`（申赎份额当日可卖）、ETF 免过户费、`flatBand=0.2%`、参与率上限 0.15、`Y/θ/ν`、炸板回落 `γ`、`llmReusedAcrossSeeds` 的方差低估风险。

## 11. 行为内核 v2（2026-11-06）

上游：`docs/specs/2026-11-06-agent-behavior-v2.md`、ADR-0012、ADR-0013。本节记录相对 v0.1 的实现变更；接口仍以 `contracts` 为准。

### 11.1 可信度地基

- **会计**：`applyFill` 把买入费用计入 `costPrice`，已实现盈亏为买卖双边净额；`portfolioEquity = cash + 市值 − marginDebt`；`markToMarket` 返回权益、盈亏比、回撤并维护 `equityPeak`；日切重置 `dayStartEquity`、`feesPaidDay`。
- **确定性**：决策 / 市场 / 篮子种子均含 `tradingDay`，但不再含 `branchId`（CRN，ADR-0012）；无操作分支与基线共享同一随机路径。
- **观测**：`DecisionRecord.contributions/intentAction/intentQty/constraints/behaviorStage` 覆盖规则、LLM、ETF 套利三条路径；冷却抑制不再记为裸 `hold`，改写 `constraints: ['cooldown']` 与被抑制的意图（纯代码移动，不消耗随机数）。`ProcessMetrics` 增加参与率、极化度、级联深度、强平次数、回本带卖出占比，并同步为类型化的 `group_state` 事件字段。
- **评分**：三分类随机基线 Brier=2/3、hitRate=1/3；5 日真值要求 5 根 sealed bar，`fiveDayTruthWindows()` 由逐日真值连乘出 T..T+4 并写入 `Score.realized.return5d`；批量输出池化 ECE。

### 11.2 行为内核

- **参考点**：`referencePrice = 0.7×cost + 0.3×peakPrice`；盈亏、回本、处置、后悔均相对参考点计算（前景理论价值函数）。
- **目标仓位**：按角色给出仓位上下限与风险容量/信念，`target = floor + (cap−floor)×riskCapacity×conviction`；买卖统一按权重缺口（2% 容忍、每 tick 20%）定量，压力/处置只提高卖出紧迫度。
- **生命周期**：`normal → adding → hopeless → capitulation → reenter`；杠杆账户另有 `margin_call`，基金另有 `redemption`；阶段影响打分、卖出比例与再入场阈值。
- **机构约束**：两融日息 1.5bp 资本化、维持担保比例 `(cash + 市值) / marginDebt` 低于 130% 触发强平（`margin-*` 订单、`margin_call` 事件）；公募赎回压力 `0.85r + 0.13·max(0,−pnl×12) + 0.02·peerGap`，peerGap 由 `peerCohortPnlRatio()` 给出（同角色群体均值、剔除自身），赎回卖出按阶段放大。
- **时间性**：角色化衰减系数；开盘/尾盘参与率 1.25×、午间 0.8×，同时缩放买入规模与目标权重再平衡卖出（系数夹在 0.5–1.5），应激 / 割肉类紧急卖出不受参与率节流；情绪温度按受众与半衰期作用，只偏移状态与感知（买入分 `+0.7×temp`、卖出分 `−0.45×temp`）。
- **新闻**：45 分钟半衰期显著度、来源可信度与 Agent 信任加权；散户受注意力门控。

### 11.3 社会结构

- 异质有向图：散户环形近邻、游资接力、领袖→散户、机构弱连接；边权随影响力/易感性/信任/声誉逐 tick 刷新。
- 传染：直接 + 二跳，净压力可抵消；阈值 `clamp(0.045+0.12(1−herding)−0.02·stress, 0.03, 0.18)`；路径记录 `root/depth/via`，输出最大级联深度。
- 声誉：由当前 tick 行动方向与群体一致性更新，向 0.5 均值回归，可信度夹在 [0.2, 1]（`engine.ts` / `social.ts` / `roll.ts` 同口径）；两步新闻语气传播（新闻→领袖→跟随者）。

### 11.4 微观结构

- 冲击：`sign(imb)×1.5×vol×sqrt(|imb|/depth)` 平方根定律；噪声 `0.4×vol`；波动率取 `0.55×baseline + 0.45×recentVolatility`。
- 集合竞价：开盘/收盘统一按最大成交量价格撮合，成交量并列时取最接近参考价者（交易所平票规则）；未成交余量写入 `Checkpoint.pendingOrders` 转入下一 tick。fixture 的限价单分布在参考价附近形成等成交量平台，故 20 日回放的开盘清算价恒等于前收，跳空体现在盘中路径。
- 匹配：部分成交保留残余单，不丢失排队信息。

### 11.5 验证口径

`npx tsc --noEmit`、`npx vitest run`（225 项 / 24 文件）、`pytest`（98 项 / 14 文件）、`npm run build`、DSH 冒烟 20/20、`verify-ui.mjs` 360/1440。20 日 fixture 回放（`/tmp` 副本，2026-11-07 复跑，8,570 ms）命中 40.0% / Brier 0.639 / ECE 0.508 / 池化 ECE 0.175，训练·验证·测试命中 41.7% / 25.0% / 50.0%，T..T+4 真值覆盖 16 / 20 日、均值 +0.458%；5 日滚动（2026-01-27…02-02，seed 42，3 种子）链式累计 p10/p50/p90 = +0.62%/+1.26%/+1.86%，真值 +2.96%。命中率与随机基线 1/3、Brier 与随机基线 0.667 的差距都在 20 样本噪声内，且 5 日滚动只有 3 条链样本，以上仅证明管线可用，不外推为预测能力。
