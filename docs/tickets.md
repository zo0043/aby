# Tickets

> 按章节追加，不覆盖其他章节。每个 ticket 是一个可独立验收的垂直切片；依赖未完成时不得开始。

## 数据

设计依据：`docs/design/data-design.md`；规格：`docs/specs/2026-11-06-ashare-sandbox.md`。

| ID | 垂直切片 | 交付物与验收 | 依赖 | 覆盖 |
|---|---|---|---|---|
| DATA-01 | 数据契约与公共信封 | `contracts` 中定义 manifest、公共信封、9 类记录 schema、`real/proxy/simulated`、错误类型；TS 与 Python 共用 JSON Schema；schema 测试通过 | 无 | US-43 |
| DATA-02 | 510300 预置 fixture | 生成 2026-01-06 最小快照：T-1 48 根 5 分钟 bar、新闻、情绪、资金流、持仓代理、日历、可选 sealed 对照结果、manifest；同 seed 两次 `snapshot_id` 一致；不联网 | DATA-01 | US-01、US-02 |
| DATA-03 | TS 快照读取与隔离 | `SnapshotStore` / `MarketSnapshot` 打开快照、校验和、`available_at <= asOf` 过滤、sealed 拒绝；篡改文件与注入未来记录均失败 | DATA-01、DATA-02 | US-03、US-43 |
| DATA-04 | 数据就绪门禁 | 六类 ready / stale / missing 判定、profile 阻断矩阵、`ReadinessReport` API 与 UI 灯映射；fixture 缺权重时按 ETF profile 不阻断 | DATA-03 | US-32 |
| DATA-05 | as-of 信息包 | 公共 / 类型 / 私有分层、信息不对称矩阵、`packet_hash`、同快照同 as-of 哈希一致、越权字段不可见 | DATA-03 | US-43 |
| DATA-06 | 缺失与 LLM 视图 | 缺情绪不填 0，σ 放大、注意力偏移；新闻 Top-K、长度上限、`<UNTRUSTED_NEWS>` 定界、输出 schema 校验 | DATA-05 | US-04、US-43 |
| DATA-07 | Python CLI 骨架 | `refresh` / `validate` / `manifest` / `fixture` 子命令、日期参数、stderr JSON 错误、退出码、限速与重试框架；无静默旧数据兜底 | DATA-01 | US-01 |
| DATA-08 | BaoStock 行情与日历 | 510300 5 分钟 / 日线 / 交易日历拉取清洗；48 根校验、去重、时区、单位；失败显式报错；fixture 之外的离线测试用录制响应 | DATA-07 | US-01、US-03 |
| DATA-09 | 新闻 / 情绪 / 资金流 | AkShare 新闻、股吧、资金流适配器；股吧限速与翻页上限；新闻 `available_at` 加保守延迟；情绪日聚合；清洗测试 | DATA-07 | US-01、US-32 |
| DATA-10 | 持仓代理 / ETF 净值 | 股东户数、两融、龙虎榜、ETF 份额与持仓代理估计；NAV / IOPV 口径与 proxy 标记；缺失不填 0 | DATA-07、DATA-09 | US-04、US-32 |
| DATA-11 | PCF / 权重（P1.5） | 上交所 PCF 每日采集与解析；历史 PCF 只读积累库；中证月度权重兜底并标 `proxy` + `lag_days`；断言 `available_at <= T-1 15:00` | DATA-07、DATA-10 | US-31、US-32 |
| DATA-12 | 校验、审计与 CI | checksum / schema / provenance / as-of / fixture 可复现 / Python 清洗全量测试；CI 跑 vitest + pytest；泄漏审计记录快照、窗口与拒绝数 | DATA-02 至 DATA-11 | US-01–04、US-31/32、US-43 |

建议顺序：DATA-01 → 02 → 03 → 04/05 → 06 → 07 → 08/09/10（可并行）→ 11 → 12。原型 P0 只需 DATA-01 至 DATA-06（fixture + TS 读取，不启动 Python）；DATA-07–10 是 P1 的真实刷新；DATA-11 进入 P1.5；DATA-12 随各阶段持续补齐。

## 引擎

设计依据：`docs/design/engine-design.md`；规格：`docs/specs/2026-11-06-ashare-sandbox.md`。

实现顺序按编号递增，前一个 ticket 的验收点通过后再开下一个。P0 = E-01..E-15，P1 = E-16，P1.5 = E-17..E-19，P2/P3 = E-20。

### E-01 契约包骨架

- 范围：`packages/contracts/src/{ids,sourced,snapshot,info,agent,order,market,event,scenario,run,score}.ts`
- 依赖：无
- 验收点：
  - `pnpm -F contracts typecheck` 通过；`package.json` 无 `dependencies`，源码无 `node:` 前缀 import（脚本断言）。
  - engine-design §2 列出的全部类型可用且导出；`Money/Price/Shares` 语义注释齐全。
  - 一个 `tsd`/类型级用例通过：`EngineEvent` 的 `switch(type)` 穷尽性检查在遗漏 case 时编译失败。

### E-02 种子、规范化与哈希

- 范围：`engine/src/checkpoint/hash.ts`、`engine/src/random/sfc32.ts`
- 依赖：E-01
- 验收点：
  - `streamKey(seed, salt, agentId, tick, purpose, counter)` 对同一入参恒定；不同 `purpose` 得到不相关序列（卡方粗检）。
  - `canonicalJson` 对键序、浮点量化（1e-8）、金额整数稳定；同一对象两次序列化字节相等。
  - 固定测试向量：`eventLogHash` 与已知 SHA-256 值相等（跨机器稳定）。
  - 源码扫描测试：engine 包内不允许 `Math.random`、`Date.now`、`node:fs`。

### E-03 交易日历与阶段机

- 范围：`engine/src/phases/{calendar,session}.ts`
- 依赖：E-01
- 验收点：
  - `buildTickTable('2026-03-12')` 返回 48 个 tick，边界为 09:30–11:30 与 13:00–15:00；`tickMinutes=1` 返回 240 个。
  - 午间（11:30–13:00）不产生 `tick` 或 `fill` 事件。
  - 节假日、非 2026 年、LLM 知识截止前日期返回 `ScenarioRejected` 并带 `reason`。
  - 时间只来自日历：同入参在不同系统时区下输出相同。

### E-04 快照读取与 as-of 切片（data）

- 范围：`packages/data/src/{snapshotStore,manifest,asOfIndex,readiness}.ts` + 预置快照夹具
- 依赖：E-01
- 验收点：
  - `open(snapshotId).slice(asOf)` 只返回 `availableAt <= asOf` 的记录；构造一条未来记录时 `audit.rejectedFutureRecords > 0`。
  - 缺失字段返回 `{status:'missing'}`，序列化后不存在 `0`/`null` 占位；`ReadinessReport` 六类灯正确。
  - 权重快照断言 `availableAt <= T-1 15:00`；仅月度权重时 `lagDays` 有值。
  - manifest 记录 `checksum`、`engineVersion`、`seed`、`paramsVersion`、`agentTemplateVersion`。

### E-05 信息包构建

- 范围：`engine/src/info/{buildPacket,channels,attention}.ts`
- 依赖：E-04、E-02
- 验收点：
  - 同一 `(snapshot, asOf, agentId)` 两次构建 `hash` 相等；`asOf` 与 tick 不一致时抛错。
  - 越权字段不可见：散户包内不含季报/机构持仓通道，北向包内不含股吧通道（类型级 + 运行期断言）。
  - 缺失情绪数据：`flags.missingChannels` 含 `social`，且后续 σ 上调（与 E-06 联测）。
  - 新闻携带 `untrusted` 标记与 `availableAt`，LLM 包只含 Top-K。

### E-06 三层心理状态

- 范围：`engine/src/psych/{update,params}.ts`
- 依赖：E-05
- 验收点：
  - 单 tick：状态先向 `x_base` 衰减、再叠加刺激、最后 clip；三阶段可分别单测。
  - 无刺激时 10 个 tick 后 `|x − x_base|` 单调下降（半衰期符合参数表）。
  - 任取 1000 步，五状态恒在 `[0,1]`，`μ/σ/anchor` 有限且无 NaN。
  - 同种子同输入两次运行状态序列逐 tick 相等；`sentimentTemperature` 改变 F/G 但不改变任何价格相关输出。

### E-07 规则策略、效用与偏差归因

- 范围：`engine/src/policy/{rulePolicy,utility}.ts`、`engine/src/psych/biases.ts`
- 依赖：E-06
- 验收点：
  - 九类角色的阈值行为表驱动测试通过（给定状态 → 期望动作/不动作）。
  - `DecisionRecord` 含 `U` 各分项、触发阈值、信息包 hash、`decisionId`；无自由文本思维链。
  - 七类偏差各有方向性用例：处置（盈利更易卖）、损失厌恶（下跌抛压放大）、过度自信（仓位更大）、羊群、FOMO（正动量追高）、锚定、注意力（配额截断）。
  - 同类 Agent 换角色参数后行为分布出现预期位移（不要求精确值）。

### E-08 约束、费用与资金守恒

- 范围：`engine/src/exec/{constraints,fees,lots,t1,ledger}.ts`
- 依赖：E-01
- 验收点：
  - 拒绝码全覆盖：`T1_LOCKED`、`LIMIT_UP`/`LIMIT_DOWN`、`LOT_SIZE`、`INSUFFICIENT_CASH`、`RISK_BLOCK`、`AUCTION_FROZEN`。
  - 每笔成交后 `cash + Σ(qty·costPrice) + feesPaid` 与初始值相差 0（整数分）；随机 1e4 笔属性测试。
  - 费用：佣金最低 5 元、卖出印花税、过户费、ETF 免印花税与过户费各一例。
  - 日切后 `sellable = qty`；当日买入当日卖出必被拒。

### E-09 撮合与 ETF 价格形成

- 范围：`engine/src/market/{matching,pricing,impact,liquidity,limits}.ts`
- 依赖：E-08、E-03
- 验收点：
  - 价格优先、同价按 `seq`；成交价按 0.01 取整；`limitPrice` 不满足不成交。
  - 涨停买入/跌停卖出不成交并进队列，产生 `limit_touch`；反向单正常成交。
  - 冲击系数向量测试：给定 `Q/ADV/σ` 输出单调、对称、有界。
  - 合成序列下模拟波动/目标波动 ∈ [0.5, 2.0]；无订单时价格只受 `Δp_fair` 与噪声影响。
  - `clear()` 入参签名不含任何心理字段（类型级断言 + 同订单不同状态等哈希）。

### E-10 事件日志、状态折叠与 replay 等价

- 范围：`engine/src/run/runScenario.ts`（事件部分）、`engine/src/event/{append,fold}.ts`
- 依赖：E-09、E-07
- 验收点：
  - `runScenario` 输出 48 个 `tick` 事件、事件 `seq` 连续、`branchId` 一致。
  - `replayEvents(result.events)` 的 `stateHash` 与原状态相等。
  - 同 `(snapshot, seed, llmCache)` 两次运行三级哈希全等；改一个种子则哈希不同。
  - 30 Agent × 48 tick 纯函数耗时 < 2s（CI 机器基准，允许 2× 松弛）。

### E-11 Checkpoint 与 fork

- 范围：`engine/src/checkpoint/{checkpoint,fork}.ts`、`engine/src/run/resumeFrom.ts`
- 依赖：E-10
- 验收点：
  - 每 6 tick、干预、竞价前后产生 checkpoint，`stateHash` 与折叠结果一致。
  - `fork@k` 无干预跑到收盘：`k` 之后事件哈希 == 基线；`k` 之前事件字节相等。
  - 带干预 fork：`k` 之前哈希不变，分支 `scored=false`，基线可继续。
  - 从任意 checkpoint `resumeFrom` 与全量重跑结果一致（属性测试，随机 k）。

### E-12 LLM 适配、缓存与降级

- 范围：`engine/src/policy/{llmPolicy,llmReplay}.ts`、`data/src/llmCache.ts`
- 依赖：E-11
- 验收点：
  - 缓存键 = `sha256(promptTemplateHash|model|inputDigest|decisionPoint|agentId)`；温度 0；命中路径完全决定论。
  - 未命中：记 `llm_missing` 并走规则；host 补调后仅重算受影响 tick。
  - 非法输出（schema 失败/数量越界/价格越界/未知字段）→ `Rejection('LLM_INVALID')` + `llm_degraded`。
  - 信念修正裁剪到 `±0.5σ`；单次基线调用数在 20–32（原型夹具），记录 token 用量。
  - 新闻作为不可信块注入，尝试覆盖指令时输出 schema 不变（对抗夹具）。

### E-13 次日预测与评分

- 范围：`engine/src/forecast/{forecast,score}.ts`
- 依赖：E-11
- 验收点：
  - `Forecast.daily` 有 `pUp/pDown/pFlat`、`flatBand`、`p10/p50/p90`；`N` 个种子、`llmReusedAcrossSeeds` 正确。
  - 已知夹具：方向命中、三分类/二分类 Brier、10 桶校准与 ECE 数值与手算一致。
  - 仅 `branch.scored` 计分；反事实返回 `blockedReason='counterfactual'`。
  - 三条基线（random/hist_freq/persistence）可算并与主预测并列输出。

### E-14 过程指标与审计

- 范围：`engine/src/forecast/metrics.ts`、`engine/src/audit.ts`
- 依赖：E-10
- 验收点：
  - 八项指标（换手率、波动率、涨停家数、量–波相关、订单流自相关、处置效应强度、羊群指数、分歧度）在合成夹具上有期望符号/量级。
  - 审计报告含快照版本、信息窗口、`rejectedFutureRecords`、LLM 缓存摘要、token 用量。
  - 过程失真超阈值时 `processDistorted=true`（阈值来自 manifest，可配置）。

### E-15 面板投影读模型

- 范围：`engine/src/projection/{timeline,flow,decisions,sentiment}.ts`
- 依赖：E-10
- 验收点：
  - 资金流投影按类型汇总 == 对应 `fill` 事件汇总（对账恒等式，属性测试）。
  - 分时线与 tick 表一一对应；涨跌停/竞价/午休标记正确。
  - 决策流可按类型/动作/置信度筛选，且每条可回指 `decisionId → fill`。
  - 新闻流区分 `real/proxy/simulated`，情绪曲线区分真实代理与模拟。

### E-16 P1：A/B 传染开关与分支运行接口

- 范围：`engine/src/psych/{social,aggregate}.ts`、`engine/src/run/branchRunner.ts`
- 依赖：E-13、E-15
- 验收点：
  - `contagion=false` 时 `peerBuy/peerSell` 恒 0；同场景最大回撤差 < 阈值，且无级联。
  - 开启后同类订单相关性上升（可复现的 A/B 差异）。
  - 群体指标（温度/分歧度/羊群指数/脆弱度）tick 级输出，且不反写个体（同 tick 输入哈希不变）。
  - 分支列表最多 5 条活跃，超出归档；删除分支不影响基线哈希。

### E-17 P1.5：篮子、指数与申赎套利

- 范围：`engine/src/market/{basket,arb}.ts`
- 依赖：E-09、E-04
- 验收点：
  - `NAV = (Σ n_i·p_i)/unitsPerBasket − liabilities` 与夹具一致；指数 `Σ w_i p_i / divisor` 归一化正确。
  - 无套利时溢价可偏离；开启后 `|π|` 中位数 < 2c，且套利单受资金/单位/可成交量三重上限。
  - 套利反馈只通过订单进入价格（`pricing()` 无 `π` 参数）。
  - 100 Agent × 48 tick < 5s。

### E-18 P1.5：封单排队与收盘竞价

- 范围：`engine/src/market/{sealQueue,auction}.ts`
- 依赖：E-17
- 验收点：
  - 涨停封单 FIFO：按位置部分成交，`p_seal = min(1, matched/sealed)`；`sealed < 0.3·均封单` 触发 `limit_break` 且价格回落 `γ`。
  - 收盘竞价：14:57–15:00 不可撤，15:00 取最大成交量价（并列取最接近前收），余量转次日。
  - 收盘价进入次日 `priorClose` 与涨跌停计算；同种子两次运行封单与竞价事件哈希一致。

### E-19 P1.5：社交图级传染

- 范围：`engine/src/psych/socialGraph.ts`
- 依赖：E-16
- 验收点：
  - 有向加权图构建（散户聚类、游资/大 V 领袖、机构弱连接）；`e_ij = w_ij·strength_j·susceptibility_i`。
  - 阈值 `θ_i` 由 `herding` 与 `stress` 给出；超阈值按 `1−exp(−k·excess)` 跟随。
  - 扩散路径可导出（源 Agent → 被影响 Agent → tick），面板可回放。
  - 关闭传染后同场景无扩散；开启后级联规模显著大于关闭（固定夹具有具体断言）。

### E-20 P2/P3：5 日滚动、批量回放与恢复

- 范围：`engine/src/run/{roll,replayBatch}.ts`、`engine/src/run/{resume,cancel}.ts`
- 依赖：E-17、E-18
- 验收点：
  - 日切迁移：`sellable`、anchor、后悔、信念按规则继承；F/G/S 衰减至基线；记忆压缩为摘要。
  - 5 日累计分布 `p10/p50/p90` 与真实 `T..T+4` 对照可用；20 日回放输出训练/验证/测试切分元数据。
  - 崩溃后从最近 checkpoint 恢复，三级哈希与不中断运行一致。
  - 取消后不产出评分、不写入 run 结果；重复触发同 `(snapshot, seed)` 结果相同。

## DSH / UI

设计依据：`docs/design/dsh-ui-design.md`；规格：`docs/specs/2026-11-06-ashare-sandbox.md`（2.2/2.3/2.4/2.6、US-16..27、US-38/39/40/42/46）。
顺序按编号递增；UI-01..UI-06 不依赖面板，可先行；UI-07 起需要 Client 与 Web 才能验收。

### UI-01 契约与 DTO 同步

- 范围：`contracts/src/dsh/{http.ts,tools.ts}`、JSON Schema 导出。
- 依赖：E-01
- 验收点：
  - 6 个工具的入参/出参 schema 与面板 DTO 同源，schema 快照测试通过。
  - 错误信封 `{error:{code,message,details?,requestId}}` 与工具错误码表集中定义。
  - `real/proxy/simulated` 标记在 DTO 中必填，缺失即 schema 失败。

### UI-02 Host 外壳与面板监听器

- 范围：`packages/host/src/{index,http/server,security/ticket}.ts`。
- 依赖：UI-01
- 验收点：
  - `name/inject/Config/apply` 可被 fake ctx 装载；只 `listen(0,'127.0.0.1')`。
  - `/sandbox/config` 签发 32 字节 ticket：TTL 60s、一次性、绑定端口；`POST /api/session` 可兑换 token。
  - 面板源 `http.origin` 产出 `http://127.0.0.1:<port>`；dispose 后端口释放（再次 bind 成功）。

### UI-03 路由表与静态托管

- 范围：`src/http/routes/{panel,config,session,health}.ts`、`web/dist` 托管。
- 依赖：UI-02
- 验收点：
  - exact/prefix 表与设计一致，重复 `(kind,path)` 注册即抛错；exact 优先于同前缀。
  - 静态：`index.html` `no-store`、带 hash 资源 `immutable`、未知路径回落 `index.html`（深链可用）。
  - `/sandbox/config` 在同源 GET 下 200 且含 `panelUrl`；跨源/missing Origin 被拒。

### UI-04 SSE 状态流

- 范围：`src/http/sse.ts` + `/sandbox/api/events`。
- 依赖：UI-03
- 验收点：
  - 事件帧符合 SSE 规范，`id` 单调；15s 心跳。
  - `Last-Event-ID`/`since` 可从 ring buffer 补发，越界回 `hello` + 全量快照。
  - 断连只减引用计数、不终止 run；dispose 关连接且不泄漏。

### UI-05 工具：run 与 get_state

- 范围：`src/tools/{run,get-state}.ts`，接引擎 stub。
- 依赖：UI-02、E-05
- 验收点：
  - `defineTool` schema 与 UI-01 一致；`waitMs` 内完成返回 `done`，否则 `running` + 进度。
  - `exec.signal` 取消后不落半成品 run；`get_state` 声明并发安全。
  - 日期不可用/非交易日返回可读错误码（不填假数据）。

### UI-06 工具：注入、情绪与分支

- 范围：`src/tools/{inject-news,set-sentiment}.ts`、分支存储。
- 依赖：UI-05
- 验收点：
  - 提交时停在指定 tick 并 fork，基线不受影响；分支标记 `scored:false`。
  - 第 6 条活跃分支返回 `branches-exhausted`；删除分支不影响基线。
  - 受众枚举生效，受影响 Agent 数可回读。

### UI-07 工具：评分与泄漏探针

- 范围：`src/tools/{score,leakage-probe}.ts`。
- 依赖：UI-06、E-12
- 验收点：
  - 只对 `base` 评分；反事实返回 `not-scorable`；输出含 Brier、校准桶、随机游走基线与单日样本免责。
  - 探针 20 日输出命中率、二项 p、CI 与结论；`timeoutMs` 600s 且不可并发。
  - 显著高于 50% 时回写「存在泄漏风险」标记，评分降级为过程参考。

### UI-08 `/sandbox` 命令

- 范围：`src/commands/sandbox.ts`。
- 依赖：UI-02
- 验收点：
  - 语法表全覆盖（open/url/run/inject/sentiment/state/score/probe/help）；未知子命令与参数错误返回可读 `kind:'error'`，不产生模型消息。
  - `rawInput` 前导空白被正确裁剪，标题保留原文。
  - `invocation.signal` 取消返回「已取消」，不留运行中的 run。

### UI-09 Client 插件

- 范围：`src/client/index.ts`、`lib/client.js`（ModuleLoader bundle）。
- 依赖：UI-03、UI-08
- 验收点：
  - `decorate({name:'sandbox', available, ui:{kind:'action', run}})` 注册成功；无 host 行时不触发。
  - 取 `/sandbox/config` 后 `openTab('browser',{params:{url}})`，URL 带 ticket/theme/locale。
  - 取址失败时打印可读提示并提示 `/sandbox url`；bundle 形状满足 `window.__ModuleLoader__.load`。

### UI-10 profile patch 与真实 DSH 冒烟

- 范围：`examples/profile/{package.json,cordis.patch.yml}`、冒烟脚本。
- 依赖：UI-09
- 验收点：
  - `dsh plugin add` 后 `--dump-config` 含 our 行 + `ui-sidebar-right` + `ui-sidebar-browser`。
  - 临时 `DSH_HOME` 启动 Web profile：端口仅 127.0.0.1，`/sandbox/config` 200，`/plugins/<id>/client.js` 可取。
  - 卸载后无残留端口与临时文件。

### UI-11 面板骨架

- 范围：`packages/web/{index.html,vite.config.ts,src/main.tsx,src/api,src/hooks,src/theme}`。
- 依赖：UI-04
- 验收点：
  - ticket 交换 + `sessionStorage` token + `replaceState` 去 ticket；401 显示「重新打开」。
  - `useSse` 用 fetch 流解析并按 `id` 续传；URL `?run&branch&t` 与状态双向同步。
  - 360px 下页面零横向滚动，控件 ≥44px 触达。

### UI-12 六面板与交互

- 范围：`src/panels/*`、`src/components/*`。
- 依赖：UI-11
- 验收点：
  - P1..P6 覆盖 US-16/17/18/19/20/21；真伪标记有颜色 + 文字双编码，色盲模式可用。
  - 注入/温度→分支→切回基线的完整交互；分支列表格式「B1 · 14:05 · 触发」。
  - 评分区对反事实灰显；未跑赢基线有红字；空/错/降级态齐全。

### UI-13 全屏工作台与深链

- 范围：`src/layout/Workbench.tsx`、`window.open` 入口。
- 依赖：UI-12
- 验收点：
  - `?view=full` 渲染 205/1fr/286 三栏，≥1200px 不换行；侧栏与全屏共享同一 run 状态。
  - 全屏按钮在新窗口打开且带 `noopener`；深链可直接恢复 run/branch/tick。

### UI-14 安全硬化

- 范围：`src/security/*`、LLM 订单校验、新闻定界。
- 依赖：UI-12
- 验收点：
  - Origin/Host/`Sec-Fetch-Site`/自定义 header 四道校验全部生效；`401/403` 无副作用。
  - 新闻进入 LLM 必带 `<<<UNTRUSTED_NEWS>>>` 定界，超长截断。
  - 非法订单（数量非整手、超涨跌停、超资金、T+1 违规）被拒并记 `order.rejected`，降级为规则决策。

### UI-15 测试矩阵

- 范围：`packages/host/test/*`、`packages/web/e2e/*`。
- 依赖：UI-13、UI-14
- 验收点：
  - fake ctx 冒烟断言 6 工具、命令、路由表与 dispose 归还。
  - HTTP 契约 + SSE（补发、越界、dispose）跑在 CI。
  - Playwright 主路径 × 360/1440 两档，断言 `scrollWidth <= innerWidth`。

### UI-16 生命周期、恢复与 Desktop 探针

- 范围：`src/http/server.ts` dispose、checkpoint 恢复、Desktop 取址探针。
- 依赖：UI-15
- 验收点：
  - 启用/禁用/卸载后端口、SSE、临时文件、子进程全部清理；崩溃后从最近 checkpoint 恢复。
  - 缺失 `webServer` 时插件仍能启动，A 桥缺席且不报错；`/sandbox url` 可给出可用地址。
  - 记录 Desktop 载体结论（能否取址、是否需走 `ctx.remote`），作为 P1 输入。
