[English](./README.md) | [简体中文](./README.zh-CN.md)

<div align="center">

# Smart Flash

**面向 DeepSeek Harness 的多订阅 LLM 智能路由网关**

在 DeepSeek Harness（DSH）桌面端用多个订阅账号运行 Flash 1214。账号限流时可以换线或排队，<br/>打开闪电面板即可查看每条请求的账号、等待时间和缓存命中率。DeepSeek 官方余额默认关闭。

<p>
  <img alt="Smart Flash v0.6.13" src="https://img.shields.io/badge/Smart_Flash-v0.6.13-0f766e?style=flat-square" />
  <img alt="DSH 0.3 & 0.4" src="https://img.shields.io/badge/DSH-0.3_%26_0.4-334155?style=flat-square" />
  <img alt="4,862 tests passed" src="https://img.shields.io/badge/Tests-4%2C862_passing-15803d?style=flat-square" />
  <img alt="Platform Windows / Node 24" src="https://img.shields.io/badge/Platform-Windows_%2F_Node_24-475569?style=flat-square" />
  <img alt="License MIT" src="https://img.shields.io/badge/License-MIT-0284c7?style=flat-square" />
</p>

<p>
  <a href="./docs/ARCHITECTURE.md">架构设计</a> ·
  <a href="./docs/INSTALL.md">安装与使用</a> ·
  <a href="./docs/BENCHMARKS.md">实测数据</a> ·
  <a href="./SECURITY.md">计费与隐私</a> ·
  <a href="./docs/index.html">项目主页源码</a> ·
  <a href="./CHANGELOG.md">更新日志</a> ·
  <a href="./dist/RELEASE_NOTES.md">发布说明</a>
</p>

</div>

---

## 界面一览

**中英双语界面。** Smart Flash 自动识别语言，点 `EN / 中文` 即可即时切换。账号面板、快捷浮层、输入栏、设置和开发者诊断视图均支持中英文。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/hero-cockpit-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/hero-cockpit-light.png" />
    <img src="./docs/assets/hero-cockpit-light.png" alt="Smart Flash 路由驾驶舱与实时浮窗" width="100%" />
  </picture>
  <br />
  <sub><b>路由驾驶舱与实时浮窗</b> · 自动适配 GitHub 浅色 / 深色主题，并排呈现实时首页浮窗与线路账号管理视图（多账号窗口余量、并发水位与选路控制）</sub>
</p>

<details>
<summary>查看浅色 / 深色双主题全览图</summary>

<p align="center">
  <img src="./docs/assets/hero-cockpit-light.png" alt="Smart Flash 浅色路由驾驶舱与实时浮窗" width="100%" />
  <br />
  <sub><b>浅色主题</b> · 实时首页浮窗 + 线路与账号管理驾驶舱</sub>
</p>

<p align="center">
  <img src="./docs/assets/hero-cockpit-dark.png" alt="Smart Flash 深色路由驾驶舱与实时浮窗" width="100%" />
  <br />
  <sub><b>深色主题</b> · 深色首页浮窗 + 深色线路与账号管理驾驶舱</sub>
</p>

</details>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/home-popover-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/home-popover.png" />
    <img src="./docs/assets/home-popover.png" alt="Smart Flash 本会话逐笔请求审计与多模型订阅控制" width="100%" />
  </picture>
  <br />
  <sub><b>逐笔请求审计与多模型控制</b> · 左侧查看本会话每笔请求的路由去向、Token 与结果，右侧管理订阅多模型菜单、自动缓存保温与上下文压缩预设</sub>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/composer-official-badge-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/composer-official-badge.png" />
    <img src="./docs/assets/composer-official-badge.png" alt="Smart Flash 输入栏发前官方余额标识、计费护栏、自动缓存保温与上下文压缩控制" width="100%" />
  </picture>
  <br />
  <sub><b>发前计费护栏与压缩控制</b> · 输入栏在发送前显式展示官方余额标识，搭配固定并发上限、自动缓存保温与上下文压缩预设控制</sub>
</p>

更多界面视图：[浅色主视觉](./docs/assets/hero-cockpit-light.png) · [深色主视觉](./docs/assets/hero-cockpit-dark.png) · [应用内更新日志与多模型菜单](./docs/assets/version-release-light.png) · [深色请求遥测与计费护栏](./docs/assets/dsh040-real-window.png)

---

## 常见场景

| 常见痛点 | Smart Flash 的解法 |
|---|---|
| **多个账号来回切换** | 先看各账号的并发和可用额度，再按会话偏好自动选路。 |
| **长任务遇到限流或断流** | 记录首字延迟和吞吐，按负载调整并发。有效输出提交前可以换线，提交后的断流由宿主处理。 |
| **后台任务占满账号** | 按优先级和到达时间排队，在容量允许时为前台对话留位。 |
| **担心按量扣费** | 官方余额需手动开启。T3 任务及其子任务、插件辅助请求和缓存保温只走订阅。 |

---

## 核心架构与调度机制

Smart Flash 在 DSH 的模型菜单中提供 `Flash 1214 · 智能订阅`。每次发送前都会检查目标线路和计费来源。

```mermaid
flowchart TB
    FG["DSH 前台主对话"] --> Queue
    SubAgent["派生子任务"] --> Queue
    Aux["辅助请求 (标题 / 摘要 / 缓存保温)"] --> Queue

    subgraph Gateway["Smart Flash 智能路由网关 (dsh-smart-flash v0.6.13)"]
        direction LR
        Queue["四档优先级与前台留位"]
        Router["缓存偏好、EWMA 评分与逐级并发调整"]
        Guard["校验线路与计费来源"]
        Stream["流式请求与超时处理"]
        Queue --> Router --> Guard --> Stream
    end

    Stream --> Pool["订阅线路"]
    Stream -.->|"手动开启且请求符合条件"| Official["DeepSeek 官方余额"]
    Gateway -.->|"只读容量投影 (officialBalanceServesT3: false)"| Bridge["可选外部编排生态 (Harness Bridge)"]
```

| 模块 | 核心机制与工程细节 |
|---|---|
| **缓存与选路** | 优先沿用原订阅。共享缓存池可直接分流，隔离账号有同路由空位时最多短等 15 秒。按成功样本更新首字和吞吐 EWMA，旧值权重 0.7，新值 0.3。 |
| **自动并发** | 自动并发按真实负载逐级增减。并发 ≥ 2 时，新一轮限流或连续 3 次严重退化可使上限减 1，最低为 1，两次降档至少间隔 120 秒。满载、健康完成数达到 `max(4, 2 × 当前上限)` 且等待期满后，上限加 1，最多恢复到配置值。恢复等待从 5 分钟开始，反复回落时翻倍，最长 60 分钟。 |
| **排队与留位** | 从高到低依次为前台与阻塞压缩、自动续步、后台子任务与 T3、可丢弃辅助请求。末档无空位即放弃。总容量仅 1 席时，后台也可能使用。 |
| **流式恢复** | `AsyncLocalStorage` 隔离每次发送。首个有效输出默认超时 45 秒，另计读入预算。输出后默认停滞超时 90 秒。首个有效输出提交前，部分错误可触发静默换线。文本、推理或工具调用一旦提交，当前流内不再静默改道。若断流被标记为 `BROKEN`，由 DSH 决定是否重试，最多 2 次。 |
| **后台选项** | 空闲时可用订阅额度保温，工作时可防止系统自动休眠。压缩前文时优先沿用原订阅，可选「长文」「省额」「超省额」。 |

> 完整模块设计、状态机流转与不变量定义请参阅 **[架构设计文档](./docs/ARCHITECTURE.md)**。

---

## 计费与隐私

开启官方余额后，普通 DSH 子任务也可能付费。订阅商的超额扣款和自动充值需在各自控制台单独关闭。详见[安全说明](./SECURITY.md)。

| 防护维度 | 默认策略与强制约束 |
|---|---|
| **官方余额** | 默认关闭。开启后锁定所选的登录钱包或 API Key，来源失效时不会自动改扣另一来源。下次请求预计使用官方余额时，输入栏显示「官方」。 |
| **仅限订阅** | T3 任务及其子任务、插件辅助请求、缓存保温和插件提供的其他模型不能使用官方余额。 |
| **第三方端点** | 未识别的自定义主机按量隔离。Command Code 仅剩充值余额时标记为 `cashOnly`，按订阅耗尽处理。 |
| **密钥与日志** | DSH 管理密钥。插件运行日志记录账号名、用途和用量等元数据，排除正文与密钥，最多保留 14 天或 64 MiB。 |
| **无安装脚本与离线可验** | 发行 `.tgz` 不含任何 `postinstall` 脚本（命令行固定 `--offline --ignore-scripts`），附带 `SHA256SUMS` 清单供本地校验。 |

### 供应商与接入方式

内置三类订阅配置：OpenCode Go、Ollama Cloud 和 Qwen Token Plan（国际版 / 中国版）。Command Code 与 Synthetic 通过自定义主机识别并读取额度。DeepSeek 官方余额另按量计费，默认关闭。

| 供应商 | 计费类型 | 额度读取方式 | 跨账号前缀缓存 | 接入方式 | 关键适配特性 |
|---|---|---|---|---|---|
| **OpenCode Go** | 内置订阅 | 窗口用量 | 共享 | 面板加账号 | 新账号需在控制台启用 `Global` 地区 |
| **Ollama Cloud** | 内置订阅 | 实时额度/余额（兼容新旧接口） | 账号隔离 | 面板一键加账号 | 默认 3 并发上限、支持低余量预警与工作日峰时表 |
| **Command Code** | 自定义订阅 | 原生额度读取 | 账号隔离 | DSH 配置后一键入池 | 支持会话亲和头、内置 `cashOnly` 防误扣按量充值锁 |
| **Synthetic** | 自定义订阅 | 原生额度读取 | 账号隔离 | DSH 配置后一键入池 | 内置 64K（65,536）单轮输出上限保护 |
| **Qwen Token Plan（国际版 / 中国版）** | 内置订阅 | 暂无实时读数 | 账号隔离 | DSH 配置后加入选路 | 按密钥所属地区选择配置 |
| **DeepSeek 官方余额** | 按量（默认关） | 官方余额 | 账号隔离 | 手动开启 | 自动模式优先订阅，选「官方」可直接扣费 |
| **其他第三方兼容端** | 默认按量 | — | — | 自动拦截 | 触发六道防线拒绝自动入池，防止未知接口意外扣费 |

---

## 3 分钟上手

需要 Windows 桌面版 DSH 0.3（`0.3.0-rc.2` 起）或 0.4（`0.4.0-rc.1` 起），以及一个受支持的订阅账号。

### 1. 下载发行包并校验 `SHA256SUMS`

按[发布说明](./dist/RELEASE_NOTES.md)下载[插件安装包](./dist/personal-dsh-smart-flash-0.6.13.tgz)和 [SHA256SUMS](./dist/SHA256SUMS)，放在同一目录。安装包未签名，无需解压。请先用 PowerShell 校验。

```powershell
$Tgz = '<下载目录>\personal-dsh-smart-flash-0.6.13.tgz'
$Expected = (Select-String -LiteralPath '<下载目录>\SHA256SUMS' -Pattern 'personal-dsh-smart-flash-0\.6\.13\.tgz$').Line.Split(' ')[0]
(Get-FileHash -LiteralPath $Tgz -Algorithm SHA256).Hash -eq $Expected
```

> 确认输出 `True` 再继续。如果安装过程中提示「需要允许安装脚本」，请直接拒绝——本插件不含任何安装脚本。

### 2. 安装并启用插件（图形化 / 命令行二选一）

- **图形化安装（推荐）**：打开 DSH → 左侧 **「插件」** → 右上角 **「添加插件 → 安装第三方插件」** → 粘贴 `.tgz` 路径（去掉两端双引号）→ 看到版本 `0.6.13` 安装完成后点 **「立即启用」**。
- **命令行离线安装（备选）**：通过左上角 **「应用 → 退出」** 彻底退出 DSH，运行：

```powershell
& '<DSH 安装目录>\resources\runtime\cli\bin\dsh.cmd' plugin --profile desktop add '<下载目录>\personal-dsh-smart-flash-0.6.13.tgz' --offline --ignore-scripts
```

### 3. 添加订阅账号并切换模型

1. 在 DSH 点击 **「新会话」**，确认输入框右下方、模型菜单旁出现 **⚡ 闪电按钮**。
2. 点击闪电按钮 → **「加账号」**，选择 OpenCode Go 或 Ollama Cloud 并填入 API Key，等待密钥校验通过（OpenCode Go 新账号需先在控制台 `Settings › Privacy › Regions` 勾选 `Global`）。
3. 点击面板上的 **「选用」**，模型将自动切换为 **「Flash 1214 · 智能订阅」** 并成为后续新会话默认值。

### 4. 确认防扣费状态并发送首条消息

核对面板左下角 **「官方余额」** 显示 **「没开，不扣费」**，发送一条短消息后在面板「本会话」中即可查看该笔请求的真实路由账号、延迟、缓存命中率与用量。

> 多账号并发调优、Command Code / Synthetic 接入、DSH 0.3 → 0.4 升级注意项及彻底卸载与应急移除脚本，请参阅 **[安装与使用指南](./docs/INSTALL.md)**。

---

## 可选配套项目 Harness Bridge

Smart Flash 的独立安装包只包含 `@personal/dsh-smart-flash`。如需通过本机 MCP 从 T3 派发 DSH 任务，请单独安装独立仓库 [Frogjiangs/harness-bridge](https://github.com/Frogjiangs/harness-bridge)（[在线官网](https://frogjiangs.github.io/harness-bridge/)）发布的插件。

**Harness Bridge v0.4.102 × Smart Flash v0.6.13** 联合真窗验证共 **10 组，22/22 套、260/260 项首次运行全部通过**。覆盖 DSH 0.3 和 0.4、0.3 → 0.4 原地升级及两个插件换包。Bridge 通过 `accounts[].endpointIds` 显示易读的账号名。`officialBalanceServesT3: false` 生效，T3 任务转用官方余额 **0 次**。

---

## 工程质量与实测数据

以下是 Smart Flash v0.6.13 的实测结果。两版宿主重复运行的单测只计一次。

| 验证维度 | 实测结果 | 覆盖说明 |
|---|---|---|
| **单元测试** | **4,862 通过 / 9 跳过 / 0 失败** | 两版 DSH 各运行 470 个文件，各通过 4,857 项。Windows 另测 3 个文件，5 项通过。 |
| **发布检查** | **13 项通过** | 含计费隔离、故障注入、长上下文及类型检查。 |
| **界面** | **710/710 项通过** | 122 个场景，覆盖浅深主题、窄屏与缩放。 |
| **1,800 局一日模拟压测** | **0 次规则违规** | 常规 900 局、慢 Go 300 局、重启 300 局、半天换版 300 局。换版组主对话未答 439 → 142，后台未答 275 → 20。 |
| **内存与资源** | 后半程堆增长 **0.204 MB / 千步** | 500 会话 × 10 步，末千步增长 0.062 MB。残留计时器、监听器净增和泄漏槽位均为 0。 |
| **桌面窗口与升级** | 两版各 **8/8** 套，升级 **17/17** 项 | 退出各测 4 次，0.3.0-rc.2 为 263–292 ms，0.4.0-rc.1 为 422–466 ms。 |

> 压测数据、对照组明细与复现方法见 **[实测数据报告](./docs/BENCHMARKS.md)**。

---

## 仓库结构

```text
.
├── src/                      # DSH 宿主适配入口、远端通信契约与端点管理
├── subscription/             # 智能路由核心引擎与交互界面
│   ├── profiles/             # 声明式供应商静态档案（峰时表、输出上限、缓存共享属性）
│   ├── quota-adapters/       # 多平台原生额度读取适配器
│   ├── storage/              # 状态持久化与损坏隔离保护
│   └── *.ts / *.tsx          # 选路、逐级并发调整、发送校验、流式处理与界面
├── tests/                    # 473 份测试套件（单测、安全攻击回归、长程压测与视觉审计）
├── docs/                     # 架构设计、安装手册、实测数据与界面截图资源
│   ├── ARCHITECTURE.md
│   ├── INSTALL.md
│   ├── BENCHMARKS.md
│   ├── index.html
│   └── assets/
├── dist/                     # 离线发行构建产物（插件包与 SHA256SUMS）
├── SECURITY.md               # 计费防线、脱敏规则与安全边界说明
├── LICENSE                   # MIT License
├── README.md                 # English homepage
└── README.zh-CN.md           # 中文文档（当前页）
```

---

## 版本时间线

| 版本 | 日期 | 主要变化 |
| --- | --- | --- |
| **0.6.13** | 2026-12-27 | 首个公开发布的独立开源版。界面与命令行诊断支持中英文，同优先级先进先出，官方余额锁定扣费来源。 |
| 0.6.12 | 2026-12-27 | 遇到部分请求拒绝时可换另一家订阅重试，提示如何为 OpenCode Go 启用 **Global**。 |
| 0.6.11 | 2026-12-26 | 支持 DSH 0.4 和从 0.3 原地升级，新对话优先选快账号，桌面实测退出耗时不到 1 秒。 |
| 0.6.5 | 2026-12-26 | 重启后保留并发上限和额度耗尽状态，自动并发逐级恢复，新增防休眠开关。 |
| 0.6.0 | 2026-12-23 | 闪电面板改版，新增三种账号分配策略、多模型菜单和逐笔请求回执。 |
| 0.4.0–0.4.70 | 2026-12-21 至 2026-12-23 | 支持同一家多账号、共享额度并发上限、Qwen Token Plan、自定义主机额度、缓存保温与压缩预设。 |
| 0.3.0–0.3.17 | 2026-12-17 至 2026-12-21 | 后台刷新额度、四档优先级排队，官方余额默认关闭并提供扣费审计日志。 |
| 0.2.0–0.2.27 | 2026-12-16 至 2026-12-17 | 统一调度 OpenCode Go 和 Ollama Cloud，支持首个有效输出前换线及桥接端只读查询。 |

[完整更新日志](./CHANGELOG.md) · [v0.6.13 发布说明](./dist/RELEASE_NOTES.md)

---

## 开源许可与致谢

- 本项目基于 **[MIT License](./LICENSE)** 开源发布。
- Smart Flash 基于 [@liyuk/dsh-quota-router 2.0.1](https://github.com/Liyuk/dsh-quota-router/tree/387ebe64c140e273e731c68c4b965a82b53c62ef) 开发，沿用上游 MIT 许可。
