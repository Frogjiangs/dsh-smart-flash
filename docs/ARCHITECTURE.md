# DSH Smart Flash 架构设计

> 对应版本：**`v0.6.13`** · 适用宿主：**DeepSeek Harness Desktop (DSH) `0.3.x` / `0.4.x`** · 许可：**MIT**

从一条 DSH 请求出发，本文说明调度器如何选择账号、控制并发、处理断流并校验计费来源。末尾列出对应的源码入口。

---

## 1. 系统定位与总体分层架构

Smart Flash 在 DSH 中注册逻辑模型 `smart-flash-live/flash-1214`，按请求选择可用账号。内置三类订阅配置：OpenCode Go、Ollama Cloud 和 Qwen Token Plan（国际版 / 中国版）。Command Code 与 Synthetic 通过自定义主机识别并读取额度。DeepSeek 官方余额另按量计费，默认关闭。

- **选路**优先沿用原订阅，再结合可用容量、近期速度和额度判断是否换线。
- **流式处理**以首次有效输出提交为界。首个有效输出提交前，部分错误可触发静默换线。文本、推理或工具调用一旦提交，当前流内不再静默改道。若断流被标记为 `BROKEN`，由 DSH 决定是否重试，最多 2 次。
- **计费**在发送前核对线路和支付来源。T3 及其子任务、插件辅助请求、缓存保温只用订阅。

### 图 1：Smart Flash 五层架构与核心数据流总览

```mermaid
flowchart LR
    subgraph Host["DSH Desktop Host (0.3 / 0.4)"]
        H_LLM["llm/stream 与 llm-pi-ai/request-headers"]
        H_MSG["DeepSeek Account MessagesGate"]
        H_SET["settings / credentials / sessions"]
    end

    subgraph L5["L5 宿主组合根与驾驶舱 (subscription/index.ts)"]
        L5_ROOT["Host Composition Root (index.ts)"]
        L5_PROV["Provider Discovery & Lock (host-providers.ts)"]
        L5_WARM["In-Memory Cache Warmer (session-warmer.ts)"]
        L5_UI["Cockpit Panel & Settings UI (client*.tsx / panel-view.ts)"]
        L5_PORT["Read-Only Projection Port (bridge-port.ts)"]
    end

    subgraph L4["L4 流式适配、双门禁与额度抓取"]
        L4_STEP["Logical Step Loop (step.ts)"]
        L4_SEND["Physical Send & Watchdogs (send.ts)"]
        L4_GATE["AsyncLocalStorage Dual SendGate (send-gate.ts)"]
        L4_PAID["Durable Paid-Steps WAL (paid-steps.jsonl / paid-steps.ts)"]
        L4_HIST["Replay Envelope & Compaction (history.ts / compaction.ts)"]
        L4_QUOTA["Quota Readers & SSRF Guard (quota-adapters/readers.mjs)"]
    end

    subgraph L3["L3 调度与线路健康"]
        L3_QUEUE["4-Rank Priority Queue & Seats (lines.ts / lines-state.ts)"]
        L3_CHOOSE["Pure Routing Engine (choose.ts / allowance.ts / double-hours.ts)"]
        L3_HEALTH["Step-based concurrency and EWMA (line-health.ts)"]
    end

    subgraph L2["L2 线路登记、账号状态与本地存储"]
        L2_CHAN["Channel Registry & Billing Classification (channels.ts)"]
        L2_ACCT["Account Line & MessagesGate Core (account-line.ts / accounts.ts)"]
        L2_STORE["SQLite Endpoint Store & JSON State (src/endpoint-store.ts / state-files.ts)"]
    end

    subgraph L1["L1 供应商配置"]
        L1_PROF["Builtin Profiles & Custom Host Rules (profiles/builtin.ts)"]
    end

    subgraph Upstream["上游 LLM 线路"]
        UP_GO["OpenCode Go (共享 KV 池 / 2x 峰时)"]
        UP_OL["Ollama Cloud (隔离缓存 / 美元余额 / 2x 峰时)"]
        UP_CC["Command Code (隔离缓存 / cashOnly 防护 / 2x 峰时)"]
        UP_SYN["Synthetic (隔离缓存 / 65536 输出上限)"]
        UP_QW["Qwen Token Plan Global / CN (隔离缓存 / 384000 输出上限)"]
        UP_OFF["DeepSeek 官方余额 (默认关闭 / 锁定)"]
    end

    EXT["外部只读消费方 (如独立配套项目 harness-bridge)"]

    H_LLM --> L4_STEP
    H_SET --> L5_PROV
    L5_ROOT --> L3_QUEUE
    L5_ROOT --> L4_STEP
    L5_ROOT --> L5_WARM
    L5_ROOT --> L5_UI
    L5_ROOT --> L5_PORT
    L5_PORT -. "smartFlashSubscriptions (apiVersion: 1 同步只读投影)" .-> EXT

    L4_STEP --> L3_QUEUE
    L4_STEP --> L4_HIST
    L4_STEP --> L4_SEND
    L4_SEND --> L4_GATE
    L4_GATE --> L4_PAID
    L4_GATE --> H_LLM
    L4_GATE --> H_MSG
    L5_WARM --> L3_QUEUE

    L3_QUEUE --> L3_CHOOSE
    L3_QUEUE --> L3_HEALTH
    L3_HEALTH --> L4_QUOTA
    L3_QUEUE --> L2_STORE

    L2_CHAN --> L1_PROF
    L2_ACCT --> L2_CHAN
    L5_PROV --> L2_CHAN
    L3_CHOOSE --> L1_PROF

    H_LLM --> UP_GO
    H_LLM --> UP_OL
    H_LLM --> UP_CC
    H_LLM --> UP_SYN
    H_LLM --> UP_QW
    H_MSG --> UP_OFF
    L4_QUOTA --> UP_GO
    L4_QUOTA --> UP_OL
    L4_QUOTA --> UP_CC
    L4_QUOTA --> UP_SYN
```

---

## 2. 单次请求的完整生命周期

一次逻辑请求可能有多次发送尝试。`step.ts` 管理请求的截止时间和候选线路，`send.ts` 处理每次尝试的输出与结算。

### 图 2：选路、发送、输出提交与断流处理

```mermaid
sequenceDiagram
    autonumber
    participant Host as DSH 会话 (llm/stream)
    participant Step as 逻辑步循环 (step.ts)
    participant Router as 队列与选路 (lines.ts / choose.ts)
    participant Gate as 双门禁与账本 (send-gate.ts / paid-steps.ts)
    participant Health as 健康与并发调整 (line-health.ts)
    participant Up as 上游订阅 / 官方线路

    Host->>Step: 发起逻辑请求 (messages, purpose, signal)
    Step->>Step: approve() + analyzeHistory() + stepKey() 生成稳定步键
    Note over Step: 优先级分档: rank 0 主对话与压缩 / rank 1 自动续步 / rank 2 后台与 T3 / rank 3 可丢弃辅助
    Note over Step: 阻塞压缩优先沿用原订阅，并检查所需的上下文窗口

    loop 直到成功 / 终止 / 超过步截止时间 (主 2m 或 6h, 后台 6h, rank 3 为 0ms)
        Step->>Router: acquire(sessionId, signal, prefer, purpose, options)
        Router->>Router: 按 rank 与 asked 排序，缓存保温占座时 yieldWarm() 立即让路
        Router->>Router: choose() 结合缓存、余量、峰时与近期速度选路
        Router-->>Step: 授予物理席位 Seat (endpointId, provider, model, baseURL, admit, finish)

        Step->>Gate: 在 AsyncLocalStorage(LiveAttempt) 上下文中发起物理流调用
        alt API Key 线路 (pi-ai)
            Gate->>Gate: request-headers 前置校验: URL 白名单 / sessionId / 单次发送 / lease.admit()
        else DeepSeek 登录钱包 (MessagesGate)
            Gate->>Gate: prepare 校验 host/model/stream/思考档位 与 1<=max_tokens<=want.maxTokens
            Gate->>Gate: header 校验 lease.admit() 并 fsync 持久化写入 paid-steps.jsonl
        end

        Gate->>Up: 放行物理 HTTP 流式请求 (注入不透明 sessionToken)
        Note over Step,Up: 首个有效输出默认 45 秒，另计读入预算。输出后停滞默认 90 秒

        alt 分支 A - 成功完成 (stop / tool-calls / max-tokens)
            Up-->>Step: 流式 chunks + usage + finish
            Step->>Health: settle(ok) 回写 TTFT/TPS/近 20 笔缓存命中 (不含辅助请求)
            Step->>Step: 登记 SessionWarmer 内存保温快照并封装 LiveReplay 信封
            Step-->>Host: 透传流与终结块，返回
        else 分支 B - 有效输出提交前失败
            Up-->>Step: 错误响应 (outputCommitted = false)
            Step->>Health: 分类 429，区分额度、上游故障与限流
            Note over Step,Gate: 订阅请求兼容性拒绝可换供应商，明确超限、非法工具参数和内容拒绝直接结束
            Step->>Step: 可恢复时排除已拒线路，在截止时间内重新选路
        else 分支 C - 有效输出提交后流中断
            Up-->>Step: 中途断流或 90s 流停滞超时
            Step->>Health: 结算本次尝试，当前流内不再静默换线
            Step-->>Host: 部分断流标记为 BROKEN，由 DSH 决定是否重试，最多 2 次
        end
    end
```

---

## 3. 核心工程设计与关键算法

### 3.1 四档优先级、缓存偏好与 EWMA 选路

`subscription/lines.ts` 保存排队和席位状态。`subscription/choose.ts` 读取请求、线路快照、选路规则与当前时间，返回调度决策。

1. **单队列按优先级和到达时间排序**
   - `rank = 0`：主会话前台消息与上下文压缩；
   - `rank = 1`：无人值守自动续步（`unattended`）；
   - `rank = 2`：后台子智能体与外部协同任务（如 T3 工作会话）；
   - `rank = 3`：可丢弃辅助请求（起标题、摘要等），排队配额 `0 ms`，全满即放弃不阻塞主路。
   - 同档按 `asked` 从早到晚排序。重试保留原始请求时间。
2. **缓存拓扑感知（Shared Pool vs Isolated Cache）**：
   - **共享缓存**。OpenCode Go 的原账号满载时，可直接分流到同路由的健康空闲账号。
   - **隔离缓存**。同路由有其他账号空闲时，可以先等原账号，最多 15 秒。是否命中前缀缓存由上游决定。
3. **前台留位**。`lastSeat()` 限制后台占用最后一个健康订阅席位，总容量 ≤ 1 时有例外。近 5 分钟内有活跃前台会话、上限 ≥ 2 的隔离账号也可软预留末席。`keepGood()` 优先保护状态良好的线路。
4. **峰时切换**。`double-hours.ts` 按供应商配置判断高峰时段。自动均衡模式可让新会话避开双倍计量时段。已有会话按峰时切换时还会检查上下文长度，阈值为 150,000 tokens。
5. **速度评分**。对非辅助成功请求按样本计算 EWMA，旧值占 0.7，新值占 0.3。吞吐样本要求至少 30 个输出 token 和 200 ms 生成时间。综合分取首字耗时加生成 500 个 token 的估计耗时，单笔样本限制在旧分的 ¼ 到 4 倍。自动均衡下，`quickOf()` 与 `quickerThan()` 结合 7 天内的线路分数中位数、1.5 倍慢速门槛与可用余量判断是否换线。

### 3.2 按真实负载逐级增减并发（step-based adaptive concurrency control）

`subscription/line-health.ts` 中的 `learn()` 跳过辅助请求。以下规则适用于自动调节的非付费线路。

自动并发按真实负载逐级增减。并发 ≥ 2 时，新一轮限流或连续 3 次严重退化可使上限减 1，最低为 1，两次降档至少间隔 120 秒。满载、健康完成数达到 `max(4, 2 × 当前上限)` 且等待期满后，上限加 1，最多恢复到配置值。恢复等待从 5 分钟开始，反复回落时翻倍，最长 60 分钟。

- **退化判定**。低并发时学习基线。吞吐低于基线的 50%，或首字耗时高于 `max(3 × 基线, 基线 + 3 秒)`，可计为严重退化。未缓存输入达到 100,000 tokens 时豁免首字退化判断。连续退化计数按 5 分钟半衰期衰减。
- **限流与冷却**。`classify429()` 区分额度耗尽、上游异常与限流，只有最后一类可触发限流降档。常规本地退避从 2 秒起翻倍，限流上限 30 秒，其他一般为 60 秒，另加 ±20% 抖动。上游指定等待时间时遵循其指示。

### 3.3 `AsyncLocalStorage` 与发单校验

每次物理尝试都绑定一个 `LiveAttempt`，覆盖流的创建、读取和关闭。`send-gate.ts` 在发送前核对目标、会话、租约和计费来源。

- **上下文精准归属**：`step.ts` 在 `live.context.run(record, ...)` 作用域内发起物理流请求；任何独立嵌套调用若不是当前尝试的重发，都会通过 `detached()` 剥离上下文，避免误伤其他插件或原生请求。
- **双门禁机制**：
  1. **API Key 线路门禁（`llm-pi-ai/request-headers`，`prepend: true`）**：作为最外层同步拦截器，核对调用次数（`headerCalls === 1`）、生命周期未关闭、目标 `baseURL` 严格匹配已批准的通道地址、`sessionId` 一致，按通道规则注入不透明 SHA-256 `x-opencode-session`（该请求头不含原始会话 ID），最后调用 `lease.admit()`。
  2. **DeepSeek 登录钱包双钩门禁（`MessagesGate`：`prepare` + `header`）**：`prepare` 校验主机 `api.deepseek.com`、`model`、`stream: true`、思考档位，并在 DSH 0.4 长对话自动收窄输出预算时兼容放行合法整数 `1 <= max_tokens <= want.maxTokens`（仍严格拦截调大/0/非整数）；`header` 校验 `prepare` 恰好通过一次、完成 `lease.admit()`，并在真正发出前触发 `paid-steps.jsonl` 持久化落盘。
- **流式切换与重试**。`send.ts` 分开记录有效输出 `outputCommitted` 和上游已报告的用量 `billedUsage`。
  - 提交前，429、部分上游故障及订阅请求的 400/413/422 兼容性拒绝可触发换线。请求类拒绝归还席位，不惩罚线路健康。明确的上下文超限、非法工具参数与内容拒绝直接结束。
  - 首个有效输出提交前，部分错误可触发静默换线。文本、推理或工具调用一旦提交，当前流内不再静默改道。若断流被标记为 `BROKEN`，由 DSH 决定是否重试，最多 2 次。
- **超时与断网判断**
  - 首个有效输出默认 45 秒，另计读入预算，快速尝试可缩短。输出后的流停滞超时默认 90 秒。
  - 后台长静默线路自动引入 `1 / 2 / 4 min` 递增退避避免 6 小时重试风暴；
  - 用户前台新消息启用 `OFFLINE_MS = 12_000` ms 全线无声探测，在全线静默时主动探活以区分「本机断网」与「单家慢响应」。
- **密钥全链路脱敏（`hide-keys.ts` & `secret-shape.ts`）**：
  - 覆盖 `llm-pi-ai` 共享表及独立 `@deepseek-ai/dsh-llm-pi-ai/provider` 行的密钥收集，监听 `loader/volatile-update` 与 `llm/adapters-updated` 动态更新；错误文案、日志与面板输出统一脱敏 `sk-` / `oc_sk_` / `syn_` / `cmd_` / `oc_` 等凭据形态（同时保护 `cmd_zdr_no_providers` 等错误码不被误杀）。

### 3.4 压缩、缓存保温与资源清理

1. **压缩窗口与原订阅偏好**（`compaction.ts`、`step.ts`、`choose.ts`）
   - DSH 0.3 压缩触发阈值为 `min(0.8 * W, W - out - 65,536)`（尊重模型实际 `outputCap`）；DSH 0.4 起改为 `min(0.9 * W, W - 32,768)` 并动态下调 `max_tokens`。
   - 阻塞压缩保留原订阅偏好，并检查上下文窗口和线路可用性。原账号不可用时可以改走其他订阅。
2. **缓存保温**（`session-warmer.ts`）
   - 内存 LRU（上限 64 个活跃订阅会话，上下文 `>= 4,000` tokens 纳入），空闲满 **4 分钟** 轻触一次 `maxTokens: 1` 续热 KV 缓存；前台连续空闲 **4 小时**、后台/子任务 **15 分钟** 自动止停；剩余额度 `< 5%` 自动跳过；
   - 拥有独立 `AsyncLocalStorage` 订阅门禁，绝不触碰官方余额或按量商，不写聊天历史磁盘；一旦真实请求排队或发送，调度器立即调用 `yieldSeat()` 中止在途保温让出并发位。
3. **退出与清理**（`index.ts`、`lines.ts`、`session-warmer.ts`）
   - 调度计时器调用 `.unref?.()`，允许 Node 在其他工作结束后退出。
   - 停用时取消在途调用、归还席位、停止保温、关闭本地存储并释放防休眠句柄。桌面退出各测 4 次，DSH 0.3.0-rc.2 为 263–292 ms，0.4.0-rc.1 为 422–466 ms，检查阈值为 2 秒。

### 3.5 官方余额与出站计费校验

以下规则约束 Smart Flash 的发送行为。第三方订阅的超额扣费由服务商控制。

| 防线层级 | 核心机制 | 关键源码位置 |
|---|---|---|
| **防线 1 · 默认关停与显式审批** | DeepSeek 官方余额初始 `enabled: false`，必须经用户在面板显式开启（`paidApproved: true`）；额度不足（HTTP 402）时自动关闭并落盘，重启时读取已保存的关闭状态 | `subscription/owner-settings.ts`, `subscription/host-providers.ts` (`planForDesktop`) |
| **防线 2 · 未知兼容商按量隔离与 SSRF 拦截** | 不在 `profiles/builtin.ts` 内置或 `CUSTOM_HOST_RULES` 白名单的第三方 OpenAI 兼容商一律判为 `billing: 'payg'` 拒绝入池；自定义 URL 严禁明文 `http://`、本机回环、私网与云元数据地址 | `subscription/profiles/builtin.ts`, `subscription/channels.ts` (`isSafePublicHttpsUrl`), `subscription/quota-adapters/readers.mjs` |
| **防线 3 · 只用订阅的请求** | T3 及其子任务、插件辅助请求、缓存保温与非 Flash 扩展模型不能使用官方余额。启用官方余额后，普通 DSH 子任务可跟随主会话付费 | `subscription/lines.ts`、`subscription/step.ts`、`subscription/session-warmer.ts` |
| **防线 4 · 供应商充值现金防护** | Command Code 若无有效月套餐而仅有按量充值余额，额度读取器标记 `cashOnly` 并视作订阅已用完，避免将充值余额当作订阅额度 | `subscription/quota-adapters/readers.mjs` |
| **防线 5 · 双向锁定官方计费来源** | 绑定 DeepSeek API Key 时，删除该供应商不会静默回落到 DeepSeek 登录钱包；反向绑定 DeepSeek 登录钱包时，新增 API Key 或登出账号也不会静默切扣 API Key；冷启动设置未就绪（`rows === undefined`）时不误锁 | `subscription/account-line.ts` (`officialProvider`), `subscription/host-providers.ts` (`createOfficialLocks` / `seedFromPlan`) |
| **防线 6 · 出站校验与付费步骤记录** | 发送前核对租约。官方请求在放行前持久化步骤标记，减少中断后重复发送的风险。实际费用以服务商账单为准 | `subscription/send-gate.ts`、`subscription/paid-steps.ts` |

---

## 4. 跨插件只读投影接口（`subscription/bridge-port.ts`）

Smart Flash 可独立运行。独立仓库 `harness-bridge` 发布的配套插件通过 Cordis 服务 `smartFlashSubscriptions`（`apiVersion: 1`）读取订阅容量、账号映射和调度状态。

- **`project(sessionId): SubscriptionProjection`**（同步无阻塞，永不返回 Promise）：
  - `lines` 只统计已启用的订阅容量，考虑自动调整后的并发上限和用户配置的总上限，排除官方余额。
  - `officialBalanceEnabled` 与 `officialBalanceServesT3: false`：显式告知调用方官方余额状态，并声明其绝不服务于 T3 外部任务。
  - `accounts[]`（`LiveAccountMeter`）：按同一凭据合并后的账号级余量、并发与可用性视图，并附带 `endpointIds` 映射。
  - `subscriptionRoutes`：当前已启用订阅路由白名单（自动排除按量与未知计费线路），用于约束外部只能切往合法订阅路线。
  - `active` / `lastDispatch` / `lastReceipt` / `auxiliary`：主请求与辅助请求严格分轨；仅在门禁放行后才出现 `active`，已结算租约才写入 `lastReceipt`。
  - `waiting`（`SubscriptionWait`）与 `lastFailureCode`（`UpstreamPublicCode`）：仅输出闭合枚举码与时间戳，**绝不透传原始上游错误文本、提示词内容或 API Key**。
- **`refresh()`**：非阻塞触发一次后台订阅余量刷新，立即返回，新读数通过 `onLinesChanged` 与下一次 `project()` 异步送达。
- **`observeDispatch(sessionId, receive, { subscriptionOnly, onFailure })` 与 `observeWait(...)`**：允许外部调用方监听某会话的派发落点、等待状态与闭合失败码；当传入 `subscriptionOnly: true` 时，该会话及其派生子智能体链路均被锁定为纯订阅执行。
- **`followPick(sessionId, parentSessionId)` / `onLinesChanged(cb)` / `linesVersion()`**：支持并行工作会话多跳传递跟随主会话线路偏好，并通过合并回调与单调版本号实现容量变化的实时缓存失效。

---

## 5. 关键设计取舍

| 决策 | 原因 |
|---|---|
| `choose.ts` 负责决策，`lines.ts` 管理状态 | 同一套选路逻辑可用于运行时和离散事件模拟。见 [1,800 局一日模拟压测](./BENCHMARKS.md)。 |
| 按真实请求逐级调整并发 | 单次调整一个席位，恢复等待随重复回落延长，减少并发反复震荡。 |
| 以有效输出提交为换线边界 | 避免在同一条流里混入两个供应商的文本或工具调用。宿主重试前仍需考虑工具执行结果。 |
| 通过只读接口共享容量 | Bridge 可以显示账号名和可用席位，无需读取订阅密钥或直接访问调度器状态。 |

---

## 6. 源码索引

| 工程机制 / 核心能力 | 仓库真实源码路径 | 关键符号 / 入口点 |
|---|---|---|
| **L1 声明式厂商档案（端点、峰时、共享缓存、输出上限、自定义白名单）** | `subscription/profiles/builtin.ts` | `BUILTIN_PROFILE_DEFS`, `CUSTOM_HOST_RULES`, `hasSharedAccountCache`, `maxOutputCapOf`, `peakHoursFor` |
| **L2 线路注册、未知按量商分类与 SSRF 防护** | `subscription/channels.ts` | `createChannelRegistry`, `discoverChannels`, `isSafePublicHttpsUrl`, `isAllowedChannel` |
| **L2 本地 SQLite 端点持久化存储** | `src/endpoint-store.ts`, `src/endpoints.ts` | `LocalEndpointStore`, `EndpointPlan`, `LIMIT_GUARD` |
| **L3 四档优先级队列、席位管理与防 100Hz 空转定时** | `subscription/lines.ts`, `subscription/lines-state.ts`, `subscription/sessions.ts` | `Lines`, `acquire`, `serve`, `arm`, `WAIT`, `ACTIVE_HOME_MS`, `WORK_SESSION_PREFIX` |
| **L3 纯函数选路（缓存拓扑、2× 峰时避让、EWMA 快车道、末席闭合）** | `subscription/choose.ts`, `subscription/allowance.ts`, `subscription/double-hours.ts` | `choose`, `placesOf`, `lastSeat`, `keepGood`, `quickOf`, `quickerThan`, `share`, `effectiveAllowanceOf`, `doubleNow` |
| **L3 逐级并发调整、EWMA 速度与故障冷却** | `subscription/line-health.ts` | `learn`, `read`, `spentOf`, `failRead`, `DEGRADED_STREAK`, `DEC_GAP_MS`, `COLD_PREFILL_EXEMPT_TOKENS`, `RECOVER_HOLD_MS` |
| **L4 逻辑步循环、有效输出提交前切路、断网探活与静音退避** | `subscription/step.ts`, `subscription/failures.ts`, `subscription/endings.ts` | `installLiveAdapter`, `serve`, `OFFLINE_MS`, `classify429`, `line400`, `mustPay`, `publicFailureCode` |
| **L4 物理流发送、45s 首字 / 90s 停滞看门狗与输出提交边界** | `subscription/send.ts`, `subscription/wait-for.ts` | `sendOnce`, `judge`, `conclude`, `broken`, `notTaken`, `FIRST_TOKEN_TIMEOUT_MS`, `STREAM_STALL_TIMEOUT_MS` |
| **L4 `AsyncLocalStorage` 双门禁与 DSH 0.4 `max_tokens` 校验** | `subscription/send-gate.ts`, `subscription/account-line.ts` | `installSendGate`, `messagesPrepare`, `messagesHeader`, `MessagesGate`, `sessionToken` |
| **L4 持久化单步防重扣预写账本** | `subscription/paid-steps.ts`, `subscription/files.ts` | `paidSteps`, `PAID_STEPS_FILE`, `appendDurable`, `compactJournal` |
| **L4 逻辑回放信封、自动压缩偏好与跨 DSH 窗口公式** | `subscription/history.ts`, `subscription/compaction.ts`, `subscription/replay-epoch.ts` | `wrapLiveReplay`, `projectLiveHistory`, `analyzeHistory`, `declaredContextWindow`, `compactionTriggerTokens` |
| **L4 全链路密钥收集与日志/错误脱敏** | `subscription/hide-keys.ts`, `subscription/secret-shape.ts`, `subscription/run-log.ts` | `hideKeys`, `hideSecrets`, `typedKey`, `createRunLog` |
| **L4 多厂商实时额度抓取适配器与 `cashOnly` 防护** | `subscription/quota-adapters/readers.mjs`, `subscription/native.mjs` | `QUOTA_READERS`, `confirmGoCatalog`, `commandMeter`, `createSubscriptionReader` |
| **L5 双向锁定官方余额与热配置感知** | `subscription/host-providers.ts`, `subscription/account-line.ts`, `subscription/owner-settings.ts` | `createOfficialLocks`, `seedFromPlan`, `officialProvider`, `configuredSettings`, `disableOfficialInsufficient` |
| **L5 会话缓存保温** | `subscription/session-warmer.ts`, `subscription/storage/v2-store.ts` | `SessionWarmer`, `DEFAULT_WARM_INTERVAL_MS`, `DEFAULT_WARM_MAX_SESSIONS`, `writeKeepWarm` |
| **L5 跨插件同步只读投影契约（面向 `harness-bridge` 等）** | `subscription/bridge-port.ts` | `SUBSCRIPTIONS_SERVICE`, `SUBSCRIPTIONS_API_VERSION`, `SubscriptionDispatches`, `SubscriptionProjection` |
| **L5 宿主入口组合根、防休眠与 退出清理** | `subscription/index.ts`, `subscription/keep-awake.ts`, `subscription/host-commands.ts` | `apply`, `createKeepAwake`, `createRemoteHandler` |
| **L5 透明驾驶舱面板、窄屏折叠与状态视图** | `subscription/client.tsx`, `subscription/client-panel.tsx`, `subscription/client-home.tsx`, `subscription/client-manage.tsx`, `subscription/panel-view.ts` | `ClientPanel`, `view`, `waiting`, `statusOf` |
