# DSH Smart Flash 架构设计

**v0.6.13** · DeepSeek Harness Desktop（DSH）**0.3.x / 0.4.x** · [实测与复现](./BENCHMARKS.md) · [安全与计费](../SECURITY.md)

DSH 向逻辑模型 `smart-flash-live/flash-1214` 发起请求。Smart Flash 用一个**逻辑步**管理可能发生的多次**物理尝试**。每次尝试先借一个并发席位，发送前再核验权限，结束时归还席位并更新线路状态。

| 设计问题 | 调度器如何决定 |
| --- | --- |
| [长对话该留在哪个账号](#缓存亲和与空闲保温) | 共享提示词缓存的账号可立即分流，缓存隔离时可短等原账号。EWMA 识别慢线，空闲时约每 4 分钟用订阅保温。 |
| [并发上限如何随负载变化](#四档队列与自适应并发) | 四档队列共用席位。只用真实请求结果逐席调整并发，无需另发模型请求测容量。 |
| [上游出错后能否换线](#首个有效输出前的静默切换) | 结合错误码、响应正文和输出状态判断。首次有效输出一经提交，当前流就不再静默换线。 |
| [谁能动用官方余额](#计费隔离与出站校验) | 两条发送路径都要核验租约。官方余额默认关闭，启用后锁定扣费来源，发送前同步写入步骤账本。 |
| [如何核对模块边界](#五层模块图与源码索引) | **L1 → L5** 共 **80** 个生产模块，最长 **592** 行，**409** 条静态依赖，**0** 个依赖环。 |

## 一次请求的时序

[逻辑步](../subscription/step.ts)持有步骤键、截止时间和已排除的线路。[物理尝试](../subscription/send.ts)持有本次租约、输出提交状态和用量。换线时，逻辑步保留原有的截止时间，下一次尝试重新申请席位。

```mermaid
sequenceDiagram
    participant H as "DSH"
    participant S as "逻辑步"
    participant Q as "队列与选路"
    participant A as "物理尝试"
    participant G as "发送门禁"
    participant U as "上游"
    H->>S: 发起逻辑请求
    S->>S: 分析历史，确定步骤键与截止时间
    loop 仍可尝试且未超时
        S->>Q: 按优先级申请席位
        Q-->>S: 返回线路和租约
        S->>A: 创建独立的流
        A->>G: 核验目标、会话和计费来源
        G->>Q: 发送前复核租约
        opt 使用官方余额
            G->>G: 同步写入付费步骤标记
        end
        G-->>A: 放行
        A->>U: 发送请求
        alt 提交前遇到可换线的失败
            U-->>A: 限流或临时故障
            A->>Q: 归还席位，更新冷却并唤醒队列
            A-->>S: 携带失败原因重新选路
        else 已有有效输出
            U-->>A: 文本、推理或工具调用
            A-->>H: 提交输出并继续转发
            A->>Q: 结束时结算并归还席位
            A-->>H: 正常结束或报告断流
        end
    end
```

## 缓存亲和与空闲保温

### 原账号满了，等还是换

[历史回放](../subscription/history.ts)从上次成功的订阅响应中找回账号。[choose](../subscription/choose.ts) 用请求、线路快照、规则和当前时间做纯函数决策，返回 `take`、`wait` 或 `end`。在原账号健康但已满、同路由另有空位时，[供应商配置](../subscription/profiles/builtin.ts)决定等待策略。

| 缓存拓扑 | 同一段长对话的下一步 |
| --- | --- |
| **共享池**，如 OpenCode Go 多账号 | A 满、B 空时可立即选 B。跨账号回放还要核对路由、模型和账号绑定。 |
| **隔离池**，如 Ollama Cloud 多账号 | 可以等 A 释放席位，最多 **15 秒**。短等到期后可转给同路由的 B。 |

**何时值得换到更快的线路？** [线路健康模块](../subscription/line-health.ts)对非辅助成功样本做指数加权移动平均（EWMA），旧值占 0.7，新值占 0.3。速度分为首个有效输出耗时加上生成 500 个 token 的预计用时，越低越快。单次样本限在旧分的 ¼ 到 4 倍。吞吐采样要求至少 30 个输出 token 和 200 ms 生成时间。

自动均衡下，用户发来新消息时，调度器按路由取近 7 天内有效账号分数的中位数。原路由耗时分超过可选最快路由的 **1.5 倍**，且快线有实测分数、空位和足够余量，才会因速度换线。另有一条峰时规则，已知上下文需求不超过 150,000 token 时，可从双倍计量订阅切到普通计量订阅。

### 保温如何给前台让路

[SessionWarmer](../subscription/session-warmer.ts) 在内存中按最近使用顺序（LRU）保留最多 64 个订阅会话快照，默认输入门槛为 4,000 token。会话空闲期间，保温器约每 **4 分钟**用原请求前缀发起一次 `maxTokens: 1` 的订阅请求。它在内部读取响应，不向聊天记录追加消息。

- 前台连续空闲满 **4 小时**、后台或子任务满 **15 分钟**就停止。已知额度耗尽或剩余低于 5% 时跳过。
- 同一会话有主请求到来时，立即中止该会话的保温。其他会话遇到争用时，队列先模拟释放保温席位。若能让真实请求使用订阅或避免付费，就立即让位。[保温与末席回归用例](../tests/r6/service/session-warmer-capacity.spec.ts)

### 缓存未命中时，压缩限制重读量

前缀能否命中由上游决定。[压缩档位](../subscription/contracts.ts)控制向 DSH 声明的窗口 `W`。在支持百万上下文的线路上可选 **256k / 512k / 1M**。全量档跟随在用线路中最小的有效窗口。阻塞压缩沿用原订阅偏好，同时检查线路可用性和窗口大小。

| 宿主 | [压缩触发点](../subscription/compaction.ts)（向下取整） | 示例 · W = 512,000 |
| --- | --- | --- |
| DSH 0.3 | `min(0.8 × W, W − 预留输出 − 65,536)` | 预留 65,536 时为 **380,928**（约 381k） |
| DSH 0.4 | `min(0.9 × W, W − 32,768)` | **460,800**（约 461k），宿主可下调输出预算 |

## 四档队列与自适应并发

[Lines](../subscription/lines.ts) 把[不同用途的请求](../subscription/sessions.ts)放进同一个队列，先按 `rank`，再按原始到达时间 `asked` 排序。同档按 FIFO 检查，重试保留原始时间。每个请求的候选线路可能不同，等待某一账号的请求不会挡住其他账号上的工作。

| 优先级 | 请求 | 排队行为 |
| --- | --- | --- |
| `rank 0` | 前台主对话、前台阻塞压缩 | 优先选路，可使用预留席位 |
| `rank 1` | 无人值守的自动续步 | 排在前台之后，先于后台子任务 |
| `rank 2` | 后台子任务、T3 工作会话 | 受末席保护约束 |
| `rank 3` | 标题、时间线报告等可丢弃辅助请求 | 等待预算 **0 ms**，无可用席位就放弃 |

**预占和放行分开。** 调度器同时检查线路、账号组和全局上限。同一账号的多把 Key 共享组上限。即使已经预占，若发送前用户下调上限，`lease.admit()` 仍可拒绝。归还席位时先更新健康状态，再立即唤醒队列。冷却到期等没有释放事件的情况由定时器处理。

**何时留一席？** [lastSeat](../subscription/choose.ts) 在有效订阅总容量大于 1 时，限制 `rank ≥ 2` 占用最后一个可用订阅席位。近 5 分钟服务过前台、上限至少为 2 的隔离账号还可单独留一席。自动选路时，后台不能因订阅席位被预留而改走官方余额。

### 用真实请求学习容量

[learn](../subscription/line-health.ts) 跳过辅助请求，只对自动调节的非付费线路改变上限。借出席位时记录是否满载和请求期间的并发峰值，归还时结合结果决定是否调档。**学习并发上限无需额外发送模型探测请求**。额度刷新和断网检查单独进行。

| 动作 | 条件与幅度 |
| --- | --- |
| **降一席** | 并发峰值至少为 2，遇到新一轮限流或连续 3 次严重退化。两次降档至少间隔 120 秒，最低为 1。 |
| **恢复一席** | 经历过满载，成功计数达到 `max(4, 2 × 当前上限)`，健康指标达标且等待期已满。初始等待 **5 分钟**，恢复后反复回落可翻倍至 60 分钟。恢复不超过配置上限。 |
| **冷却与复查** | 上游故障、额度耗尽与限流分开处理。三类 `429` 中，只有限流能触发降档。优先采用上游等待时间，本地常规退避从 2 秒起翻倍，限流上限 30 秒，其他一般为 60 秒，另加 ±20% 抖动。 |

例如，上限从 4 降到 3 后，至少要积累 **6 次成功**，并满足满载、健康和等待条件，才能回到 4。多条线路的恢复动作还要[至少间隔 15 秒](../subscription/lines-state.ts)。

严重退化以低并发基线为参照。吞吐低于基线的 50%，或首个有效输出耗时超过 `max(3 × 基线, 基线 + 3 秒)` 就可计入。未缓存输入达到 100,000 token 时，跳过首个输出耗时的退化判定，避免把长前文读入误判为拥塞。

## 首个有效输出前的静默切换

**收到 HTTP 200 后，流里的第一条消息仍可能是限流错误。** [sendOnce](../subscription/send.ts) 暂存空文本块等流事件，分别记录上游是否已报告非零用量（`billedUsage`）和是否已提交有效输出（`outputCommitted`）。非空文本、推理增量或工具调用等有效事件触发提交。此后即使上游断开，也不会在当前流里拼接另一家的回答。

### 同一个状态码，为什么处理不同

[failures.ts](../subscription/failures.ts) 识别错误形态，[send.ts](../subscription/send.ts) 结合提交状态和计费类型判断能否继续，[step.ts](../subscription/step.ts) 负责排除线路并重新排队。[refusal-shapes.ts](../tests/r6/service/refusal-shapes.ts) 收录 **63 个回归样例**，覆盖十余种错误形态，包括网关错误页、连接重置和 HTTP 200 流内报错。

| 提交前收到的信号 | 处理 |
| --- | --- |
| `429` | `classify429` 区分额度耗尽、上游故障和请求限流。分别处理额度复查、故障冷却和限流退避，允许时换线。 |
| 临时 `5xx`，或 `400` 表示模型暂不可用 | 按上游故障处理，优先尝试其他可用线路。 |
| `403` 携带 `content_policy_refused` 等请求级信息 | 归还席位，账号不因这条消息被暂停。普通权限拒绝则会暂停线路。 |
| OpenCode Go 工作区拒绝当前区域 | `line400` 识别要求选择 `Global` 的提示，暂停受影响线路，并指引用户到 **Settings → Privacy → Regions** 修改设置。 |
| 订阅端的 `400 / 413 / 422` 兼容性拒绝 | 排除已拒路由，在截止时间内可改试另一家订阅。请求级拒绝不惩罚线路健康。 |
| `CONTEXT_WINDOW_EXCEEDED`、`INVALID_TOOL_ARGUMENTS` 或 `CONTENT_REFUSED` | 直接结束这次请求，交给宿主处理。 |

### 超时与断流

- **提交前**默认等 45 秒，另计前文读入预算。前台新消息可先短试，所有线路都无响应时检查连通性。后台任务长时间等待时，被暂时排除的静默订阅按 **1 分钟、2 分钟、4 分钟**依次延长重试间隔，其他线路可先接手。[静默线路回归用例](../tests/r6/service/silent-line-returns.spec.ts)
- **提交后**默认连续 90 秒没有新进展便终止流。部分断流会标记为 `BROKEN`，由 DSH 决定是否重做整个逻辑步，[最多 2 次](../subscription/flash-model.ts)。重做沿用原步骤键，仍受付费账本约束。

## 计费隔离与出站校验

### 先限定候选线路

- **订阅池**内置 OpenCode Go、Ollama Cloud、Qwen Token Plan（国际版和中国版）。Command Code 与 Synthetic 由[自定义主机规则](../subscription/profiles/builtin.ts)识别。未知兼容商按 `payg` 分类，不作为订阅候选。[额度读取器](../subscription/quota-adapters/readers.mjs)将只剩充值余额的 Command Code 账号判为 `cashOnly`，按订阅耗尽处理。
- **仅用订阅**的请求包括 T3 工作会话及其子任务、插件辅助请求、保温和非 Flash 扩展模型。启用官方余额后，普通 DSH 子任务可使用官方余额。[宿主入口](../subscription/index.ts)沿父会话链识别 T3，在申请席位和放行租约时都检查订阅限制。
- **官方余额**需显式开启。[createOfficialLocks](../subscription/host-providers.ts) 按端点记录获准来源，[officialProvider](../subscription/account-line.ts) 执行双向锁定。删除已绑定的 API Key 供应商不会改扣登录钱包。锁定钱包后，新增 Key 或退出登录也不会改扣 Key。冷启动时等供应商配置就绪再推断来源。官方余额不足时[自动关闭](../subscription/owner-settings.ts)。

### 两条出站路径，共用一次发送许可

[createLive](../subscription/live-state.ts) 用 `AsyncLocalStorage` 将建流、读取和关闭绑定到同一个 `LiveAttempt`。[installSendGate](../subscription/send-gate.ts) 在实际发送前拦截这次尝试，拒绝重复发送和已关闭的尝试。

| 路径 | 最后一次同步检查 |
| --- | --- |
| API Key · `llm-pi-ai/request-headers` | 按供应商、模型和会话定位尝试。确认实际地址与租约一致且在通道允许列表内，按需写入不透明会话标识。 |
| 登录钱包 · [MessagesGate](../subscription/account-line.ts) | `prepare` 核对主机、会话、模型、流式标记和思考档位。DSH 0.4 可以调低输出预算，只接受满足 `1 ≤ max_tokens ≤ want.maxTokens` 的安全整数。`header` 要求前置检查恰好成功一次。 |

两条路径最终都调用 `lease.admit()`。如果自动选路刚选中官方余额，发送前已有符合条件的订阅空位，租约会被拒绝，逻辑步可以重新选路。

### 官方请求先记账，再发送

[付费步骤账本](../subscription/paid-steps.ts)以会话和[步骤键](../subscription/request.ts)标识同一步。桌面端用 `paid-steps.jsonl` 作预写日志（WAL）。

1. **查重。** 已有标记时，逻辑步只申请订阅，发送门禁也会拒绝重复使用官方余额。
2. **落盘。** 租约通过后、网络发送前追加标记，调用 `fdatasyncSync` 同步。系统不支持时回退到 `fsyncSync`。同步失败就取消本次发送。
3. **处理不确定结果。** 只有 [notTaken](../subscription/send.ts) 确认该次请求未被受理，才撤销标记。若写入后进程中断，重启时保留标记，即使请求可能还没发出。这项取舍减少重复付费尝试，实际扣费以供应商账单为准。

### Bridge 能看到什么

[smartFlashSubscriptions](../subscription/bridge-port.ts)（`apiVersion: 1`）通过 `project(sessionId)` 同步返回只读快照。容量 `lines` 只计启用的订阅，并受用户总上限约束。调用方能看到 `officialBalanceEnabled`，但 **`officialBalanceServesT3: false`** 始终成立。

派发与回执按主请求、辅助请求分开记录。等待信息包含原因、时间和可选路由，失败信息只传[公开错误码](../subscription/failures.ts)。`refresh()` 发起异步读数，调用方收到 `onLinesChanged` 通知后再取快照。此接口无需传递提示词、密钥或原始错误正文。调用方可用 `observeDispatch` 监听已放行的派发，用 `observeWait` 监听排队状态。

## 五层模块图与源码索引

下面选取一条贯穿五层的静态依赖链。箭头从**被导入的模块**指向**使用它的模块**。例如 `step.ts` 导入 `lines.ts`，运行时释放席位引起的队列唤醒不增加反向导入。

```mermaid
flowchart LR
    P["L1 · builtin.ts"] --> C["L2 · channels.ts"]
    C --> L["L3 · lines.ts"]
    D["choose.ts"] --> L
    H["line-health.ts"] --> L
    L --> S["L4 · step.ts"]
    G["send-gate.ts"] --> S
    A["send.ts"] --> S
    S --> R["L5 · index.ts"]
    W["session-warmer.ts"] --> R
    B["bridge-port.ts"] --> R
```

**统计口径。** `src/` 与 `subscription/` 下共 **80 个生产模块**，含类型声明，不计样式、脚本和测试。最长的 [lines.ts](../subscription/lines.ts) 为 **592 行**。按起点和终点去重，项目内静态导入及再导出共 **409 条边**，含类型依赖，**0 个依赖环**。[架构回归测试](../tests/r6/nextgen-lock/inv-12-arch-dag-and-no-hardcode.spec.ts)分别对运行时依赖图和含类型的依赖图执行 Tarjan 强连通分量检查，并约束宿主依赖和单模块 600 行上限。

| 层次 | 职责 | 源码入口与导出符号 |
| --- | --- | --- |
| **L1** 供应商配置 | 声明缓存共享、峰时和自定义主机规则 | [builtin.ts](../subscription/profiles/builtin.ts) · `BUILTIN_PROFILE_DEFS`、`CUSTOM_HOST_RULES` |
| **L2** 线路与存储 | 分类计费方式，管理端点配置 | [channels.ts](../subscription/channels.ts) · `createChannelRegistry`，[endpoint-store.ts](../src/endpoint-store.ts) · `LocalEndpointStore` |
| **L3** 调度与反馈 | 分配席位、选路、学习并发 | [lines.ts](../subscription/lines.ts) · `Lines`，[choose.ts](../subscription/choose.ts) · `choose`，[line-health.ts](../subscription/line-health.ts) · `learn` |
| **L4** 流式适配 | 区分逻辑步、物理尝试与出站校验 | [step.ts](../subscription/step.ts) · `installLiveAdapter`，[send.ts](../subscription/send.ts) · `sendOnce`，[send-gate.ts](../subscription/send-gate.ts) · `installSendGate` |
| **L5** 宿主与面板 | 组装服务、管理保温、展示状态 | [index.ts](../subscription/index.ts) · `apply`，[session-warmer.ts](../subscription/session-warmer.ts) · `SessionWarmer`，[client-panel.tsx](../subscription/client-panel.tsx) · `PanelContent` |

**退出与清理。** 插件停用时，[宿主入口](../subscription/index.ts)取消在途请求，停止保温与调度，关闭本地存储和运行日志，释放防休眠句柄。桌面退出各测 4 次，DSH 0.3.0-rc.2 耗时 263–292 ms，0.4.0-rc.1 耗时 422–466 ms。

进一步核对可从[账号上限、缓存与恢复](../tests/r6/nextgen-lock/inv-01-03-caps-and-pool.spec.ts)、[跨供应商换线](../tests/r6/service/another-provider.spec.ts)和[计费隔离](../tests/r6/nextgen-lock/inv-04-06-security-paid.spec.ts)三组用例入手。[性能与稳定性报告](./BENCHMARKS.md)另列出 1,800 局一日模拟和 5,000 步资源压测的方法与结果。
