<div align="center">
  <img src="./docs/assets/logo.svg" width="80" height="80" alt="DSH Smart Flash" />
  <h1>DSH Smart Flash</h1>
  <p><strong>在 DeepSeek Harness 里智能调度多个编程订阅，续聊复用缓存省额度，新对话优先选快账号。</strong></p>

  <p>
    <a href="https://github.com/Frogjiangs/dsh-smart-flash/releases/tag/v0.6.13"><img src="https://img.shields.io/badge/版本-v0.6.13-2563eb?style=flat-square" alt="版本 v0.6.13" /></a>
    <a href="./docs/INSTALL.md"><img src="https://img.shields.io/badge/DSH-0.3_%26_0.4-0ea5e9?style=flat-square" alt="DSH 0.3 &amp; 0.4" /></a>
    <img src="https://img.shields.io/badge/UI-中英双语-10b981?style=flat-square" alt="中英双语 UI" />
    <a href="./docs/BENCHMARKS.md"><img src="https://img.shields.io/badge/测试-4%2C862_项通过-16a34a?style=flat-square" alt="4,862 项测试通过" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-64748b?style=flat-square" alt="MIT License" /></a>
  </p>

  <p align="center">
    <a href="./README.md">English</a> ·
    <strong>简体中文</strong> ·
    <a href="https://frogjiangs.github.io/dsh-smart-flash/">在线双语官网</a> ·
    <a href="https://github.com/Frogjiangs/dsh-smart-flash/releases/tag/v0.6.13">下载 v0.6.13</a> ·
    <a href="./docs/INSTALL.md">安装指南</a>
  </p>
</div>

<p align="center">
  <a href="./docs/assets/zh/hero-cockpit-dark.png#gh-dark-mode-only"><img src="./docs/assets/zh/hero-cockpit-dark.png#gh-dark-mode-only" alt="Smart Flash 中文闪电面板与账号管理页，显示各订阅的剩余额度、并发占用和选路策略" width="100%" /></a>
  <a href="./docs/assets/zh/hero-cockpit-light.png#gh-light-mode-only"><img src="./docs/assets/zh/hero-cockpit-light.png#gh-light-mode-only" alt="Smart Flash 中文闪电面板与账号管理页，显示各订阅的剩余额度、并发占用和选路策略" width="100%" /></a>
  <br />
  <sub><em>实时快捷浮窗与路线驾驶舱 — 自动适配 GitHub 浅色 / 深色主题</em></sub>
</p>

## ⚡ 核心特色：它怎么真正帮你省额度、稳速度？

模型刚读完 20 万 Token 的代码。你只追问一句「这个函数在哪儿调用？」，轮询代理却换到了缓存不互通的账号。这 20 万 Token 就可能要再算一遍。

选用 **`Flash 1214 · 智能订阅`** 后，Smart Flash 会根据账号间的缓存共享方式，决定这轮该等原账号，还是换一个账号接着答。

### 🔥 热缓存亲和路由与全会话自动缓存保温

**续聊优先回原账号。** OpenCode Go 的多个账号共享 KV 前缀缓存。原账号满载，交给同池空闲账号仍有机会命中。对于缓存独立的账号，即使同线路还有空位，也可以先等原账号，最长 15 秒。

**空闲时自动保温。** 长对话约每 4 分钟发一次[保温请求](./subscription/session-warmer.ts)，输出上限为 1 个 Token。前台最长 4 小时，后台和子任务最长 15 分钟。只用订阅额度，不扣官方余额，不写进聊天记录，你一发消息就让路。

**自动压缩前文。** 支持 `256k / 512k / 1M` 三档的线路，推荐选 512k「省额」。DSH 0.3 约在 38 万 Token 时压缩。DSH 0.4 从 1M 调到 512k 后，[压缩点](./subscription/compaction.ts)从约 90 万提前到 46 万，未命中缓存时可少重读约一半前文。

### 📈 自适应并发与四档优先级队列

**无需另发探针测并发。** 调度器从真实请求中学习。比如 3 路并发遇到新一轮 `429` 限流或连续 3 次严重变慢，可降到 2 路。恢复等待从 5 分钟起，这时要跑满 2 路并顺利完成至少 4 次请求，才有机会加回 1 路。

**同档先进先出（FIFO）。** 前台对话与阻塞压缩 → 自动续步 → 后台子任务与外部 T3 任务 → 自动起标题等辅助请求。优先级依次降低，最后一档没空位就跳过。

**给前台留位。** 容量允许时，调度器为前台保留最后 1 个订阅空位。任何任务归还空位，队列就会立即检查谁能接上。

### ⚖️ 兼顾 5 小时、周、月额度，避开双倍计量时段

**三种分流策略。** 「按本月余额平分」把剩余比例除以距重置的天数，优先用余量多、快重置的账号，同时看 5 小时和本周额度。也可以拖动滑块自定比例，或按顺序用满一个再用下一个。

**新对话优先选快账号。** 自动均衡会用指数加权移动平均（EWMA）跟踪首字耗时和生成速度。有普通时段的空闲订阅可选时，新后台任务会优先避开 `2×` 计量高峰。

**重启后记得哪些账号用尽了。** DSH 重新打开时会恢复未过期的额度耗尽记录、已知的重置时间、近期速度评分和手动设置的并发上限。

### 🔁 首个有效输出前，按失败原因换线重试

**同样是 `429`，也要区分额度耗尽、上游故障和限流。** [错误分类](./subscription/failures.ts)覆盖十余种上游异常。遇到部分 `5xx` 或订阅接口兼容性导致的 `400 / 413 / 422`，可在首个有效输出前静默换一家订阅重试。

**按原因处理。** Command Code 返回 `403` 内容拒绝时，按单条请求拒绝处理（有其他订阅可换线重试），不暂停健康账号。OpenCode Go 缺少 `Global` 地区权限时，面板会提示去哪里开通。后台反复超时无响应时，按 1、2、4 分钟逐步延长重试间隔。

**文本、推理或工具调用一旦提交，当前流内就不再静默换线。** 部分中途断流会标为 `BROKEN`，由 DSH 决定是否重做，最多 2 次。

### 🔐 发出请求前用双门禁校验，锁定官方扣费来源

**DeepSeek 官方余额默认关闭。** 手动开启后，预计要付费时输入框会亮出「官方」，窄屏也保留。登录钱包和 API Key 二选一锁定，选定来源失效时不会改扣另一边。

**先记账，再放行。** `AsyncLocalStorage` 绑定每次发送尝试，API Key 与登录钱包分别校验。付费步骤预写到 `paid-steps.jsonl` 并同步落盘（`fdatasync / fsync`），中断重做时可据此拦下重复付费请求。

**这些请求只走订阅。** 起标题、压缩、保温、扩展模型、外部 T3 任务及其子任务都不能动用官方余额（`officialBalanceServesT3: false`）。Command Code 只剩充值余额时，按订阅用尽处理。

### 🧩 多模型共用调度器，每笔请求都有回执

在「后台选项」勾选账号已有的兼容模型，如 `GLM 5.2`、`Kimi K3`、`Qwen4 Coder`，就能和 `Flash 1214` 共用选路、排队和故障切换逻辑。只派给有该模型的账号，不改动 DSH 原有设置。

「本会话」逐笔列出实际账号、输入与输出 Token、供应商报告的缓存读取量和失败原因。想查一整天的运行情况，可用[离线诊断脚本](./scripts/log-summary.mjs)汇总本地日志。

支持 **DSH 0.3 和 0.4**，可原地升级。点 `EN / 中文` 即时切换面板语言，无需重启。两版桌面端各测 4 次，退出用时 **263–466 ms**。

## 🧠 底层如何运转：普通轮询代理 vs. Smart Flash

```mermaid
flowchart LR
    F["前台对话"] --> Q["四档优先级队列"]
    B["后台任务"] --> Q
    Q --> R["按缓存、额度和速度选路"]
    R --> S["可用订阅账号"]
    R -->|"仅限已授权的请求"| P["官方余额门禁与预写账本"]
    S --> U["提交输出并记录回执"]
    P --> U
    S -.->|"输出前遇到可重试错误"| Q
```

| 真实痛点 | 普通多号轮询代理 | DSH Smart Flash |
| --- | --- | --- |
| 长对话前缀缓存 | 轮到独立账号时，可能重读整段前文 | 续聊优先原账号，原账号满载可同池分流，空闲时保温 |
| 高并发撞 `429` | 固定并发下，重试可能再次撞限流 | 区分限流、额度耗尽和上游故障，逐级调整并发 |
| 后台任务抢前台 | 先到的批量任务可能占满空位 | 四档排队，容量允许时为前台留 1 位 |
| 官方按量防误扣 | 轮询顺序本身无法约束付费来源 | 默认关闭，授权后锁定来源，发送前记账 |
| 重启与异常处理 | 重启从头轮询，可能再选到已用尽的账号 | 恢复耗尽记录和上限，按错误原因等待、换线或提示处理 |

## 📸 核心界面一览

### 这轮用了哪个账号，多少前文命中了缓存？

打开 ⚡ →「本会话」，对照相邻两笔回执，看续聊有没有换账号、多少输入 Token 来自缓存。遇到限流，还能看出这次请求是在等、正在重试，还是已经失败。

<p align="center">
  <a href="./docs/assets/zh/home-popover-dark.png#gh-dark-mode-only"><img src="./docs/assets/zh/home-popover-dark.png#gh-dark-mode-only" alt="中文快捷浮窗中的会话请求明细、账号用量和订阅模型菜单" width="100%" /></a>
  <a href="./docs/assets/zh/home-popover.png#gh-light-mode-only"><img src="./docs/assets/zh/home-popover.png#gh-light-mode-only" alt="中文快捷浮窗中的会话请求明细、账号用量和订阅模型菜单" width="100%" /></a>
</p>

### 发消息前看清计费来源，按对话长度选压缩档位

看到「官方」就知道下一条预计要付费。去「管理线路和账号 → 后台选项」查看当前线路的实际压缩点。一次要读很多文件可保留默认的「长文」，常换线可选「省额」或「超省额」。

<p align="center">
  <a href="./docs/assets/zh/composer-official-badge-dark.png#gh-dark-mode-only"><img src="./docs/assets/zh/composer-official-badge-dark.png#gh-dark-mode-only" alt="中文输入框旁的官方计费标识、缓存保温开关和上下文压缩选项" width="100%" /></a>
  <a href="./docs/assets/zh/composer-official-badge.png#gh-light-mode-only"><img src="./docs/assets/zh/composer-official-badge.png#gh-light-mode-only" alt="中文输入框旁的官方计费标识、缓存保温开关和上下文压缩选项" width="100%" /></a>
</p>

## 🚀 3 分钟快速上手

准备一个订阅账号和 Windows 桌面版 DSH 0.3（`0.3.0-rc.2` 起）或 0.4（`0.4.0-rc.1` 起）。

1. **下载安装包。** 从 [v0.6.13 发布页](https://github.com/Frogjiangs/dsh-smart-flash/releases/tag/v0.6.13) 下载 `personal-dsh-smart-flash-0.6.13.tgz` 和 `SHA256SUMS`，放在同一目录。按[安装指南](./docs/INSTALL.md)核对 SHA-256，无需解压。

2. **安装并启用。** 打开 DSH 的「插件 → 添加插件 → 安装第三方插件」，粘贴 `.tgz` 的完整路径，安装后点「立即启用」。

   也可以从「应用 → 退出」关闭 DSH，在下载目录打开 PowerShell，替换安装目录后运行以下命令。

   ```powershell
   $Dsh = '<DSH 安装目录>\resources\runtime\cli\bin\dsh.cmd'
   $Tgz = '.\personal-dsh-smart-flash-0.6.13.tgz'
   & $Dsh plugin --profile desktop add $Tgz --offline --ignore-scripts
   ```

3. **接入订阅。** 新建会话，点输入框旁的 ⚡ →「加账号」，添加 OpenCode Go 或 Ollama Cloud，点「选用」切到 `Flash 1214 · 智能订阅`。发条消息，回到「本会话」查看实际用的账号。

[完整安装指南 · 其他订阅接入、升级与卸载 →](./docs/INSTALL.md)

## 🔌 支持的供应商与计费边界

| 供应商 | 接入方式 | 额度与计费 |
| --- | --- | --- |
| **OpenCode Go** | 内置订阅 | 显示窗口用量，新账号需在控制台启用 `Global` 地区 |
| **Ollama Cloud** | 内置订阅 | 显示当前会话和本周剩余额度 |
| **Qwen Token Plan** | 内置订阅 | 按密钥选择国际版或中国版，暂无实时额度读数 |
| **Command Code** | 自定义主机 | 可读取订阅额度，只剩充值余额时视为订阅用尽 |
| **Synthetic** | 自定义主机 | 可读取订阅额度，单轮输出上限为 65,536 Token |
| **DeepSeek 官方余额** | 按量计费，默认关闭 | 手动开启后，普通 DSH 对话及其子任务都可能付费 |

> **只想用包月额度？** 保持「官方余额」关闭，在各订阅平台关闭超额付费和自动充值。[查看计费与隐私说明](./SECURITY.md)

## 📊 实测验证与工程底座

| DSH 0.3 / 0.4 单元测试 | 1,800 局一日模拟 | 5,000 步内存测试 | 桌面端退出耗时 |
| :---: | :---: | :---: | :---: |
| **4,862 通过**<br /><sub>9 跳过，0 失败</sub> | **0 次规则违规**<br /><sub>含慢线、重启和换版</sub> | **0.204 MB / 千步**<br /><sub>后半程堆增长，0 个槽位泄漏</sub> | **263–466 ms**<br /><sub>两版各测 4 次</sub> |

单测覆盖 **473 个规格文件**，跨宿主版本去重，含 5 项 Windows 补测。桌面验证使用真实 DSH 窗口和模拟上游。

在 1,800 局模拟中，900 局采用常规负载。用相同随机种子对比，v0.6.13 比 v0.6.12 **少调用了 102 次官方余额**。

**五层架构，零循环依赖。** 从供应商配置、账号与存储，到调度与线路健康、流式发送与计费校验，再到宿主与面板，模块依赖构成有向无环图（DAG）。`src/` 与 `subscription/` 共 **80 个源码文件**（含类型声明，不计样式），最长 **592 行**。

- **710/710 项 UI 检查通过**，覆盖 122 个场景，含深浅主题、360 px 窄屏和 200% 缩放。
- **17/17 项原地升级检查通过**，从 DSH 0.3 升到 0.4 后，旧会话能接着聊，账号和并发上限保留。
- **22/22 套 Harness Bridge v0.4.102 真窗联测通过**，共 **260/260 项**，涵盖双插件换包，T3 任务使用官方余额 0 次。

[架构设计](./docs/ARCHITECTURE.md) · [实测数据与复现方法](./docs/BENCHMARKS.md) · [安全与隐私](./SECURITY.md)

## 🗓️ 版本演进与配套生态

| 版本 | 主要变化 |
| --- | --- |
| **v0.6.13** | 首个独立开源版，锁定官方扣费来源，同档请求先进先出，支持中英实时切换 |
| **v0.6.12** | 部分订阅请求被拒后可跨供应商重试，新增 OpenCode Go 地区提示 |
| **v0.6.11** | 支持 DSH 0.4 和从 0.3 原地升级，新对话优先选快账号 |
| **v0.6.5** | 重启保留耗尽记录和并发上限，满载恢复后逐级增加并发 |
| **v0.6.0** | 闪电面板改版，新增三种账号分配策略、多模型菜单和逐笔回执 |
| **v0.4.x** | 支持同一供应商多账号、自动缓存保温与三档前文压缩 |
| **v0.3.x** | 引入四档队列、前台留位和官方付费步骤预写账本 |
| **v0.2.x** | 将 OpenCode Go 和 Ollama Cloud 合成一条智能订阅线路 |

[查看完整更新日志 →](./CHANGELOG.md)

想从 T3 派发任务给 DSH？单独安装 [Frogjiangs/harness-bridge](https://github.com/Frogjiangs/harness-bridge)（[在线官网](https://frogjiangs.github.io/harness-bridge/)），通过本机 MCP 配对后即可派发任务、查看进度。

## 📄 开源许可

DSH Smart Flash 采用 [MIT License](./LICENSE)，基于 [@liyuk/dsh-quota-router 2.0.1](https://github.com/Liyuk/dsh-quota-router/tree/387ebe64c140e273e731c68c4b965a82b53c62ef) 开发。感谢上游作者的工作！

欢迎按[贡献指南](./CONTRIBUTING.md)提交问题、改进文档或贡献代码。
