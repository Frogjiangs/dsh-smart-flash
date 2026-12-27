<div align="center">
  <img src="./docs/assets/logo.svg" width="80" height="80" alt="DSH Smart Flash" />
  <h1>DSH Smart Flash</h1>
  <p><strong>在 DeepSeek Harness 里把多个 AI 编程包月订阅合成一条「智能线路」，自动挑快避慢，默认不扣官方余额。</strong></p>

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
  <a href="./docs/assets/zh/hero-cockpit-dark.png#gh-dark-mode-only"><img src="./docs/assets/zh/hero-cockpit-dark.png#gh-dark-mode-only" alt="Smart Flash 中文闪电面板与账号管理页，显示各订阅的剩余额度、并发占用和选路策略" width="100%"></a>
  <a href="./docs/assets/zh/hero-cockpit-light.png#gh-light-mode-only"><img src="./docs/assets/zh/hero-cockpit-light.png#gh-light-mode-only" alt="Smart Flash 中文闪电面板与账号管理页，显示各订阅的剩余额度、并发占用和选路策略" width="100%"></a>
  <br />
  <sub><em>实时快捷浮窗与路线驾驶舱 — 自动适配 GitHub 浅色 / 深色主题</em></sub>
</p>

## ✨ 为什么需要 Smart Flash？

代码写到一半，当前账号的 5 小时额度或周额度用完了，别家的订阅却还闲着，手动换线既打断思路，又怕选错线路、误扣官方余额。

- ⚡ **多订阅合一，自动挑快避慢** — 在 `Flash 1214 · 智能订阅` 里统一使用 OpenCode Go、Ollama Cloud、Qwen Token Plan、Command Code 和 Synthetic。续聊优先沿用原账号，尽量复用热缓存；线路变慢或满载时自动换线。
- 🛡️ **官方余额默认关闭** — 手动开启后，登录钱包和 API Key 双向二选一锁定，选定来源失效时不改扣另一边；T3 任务及其子任务、自动起标题和缓存保温只走订阅。
- 🔁 **首个有效输出前自动换线重试** — 遇到 `429` 限流、部分 `5xx` 错误或特定订阅请求被拒时，可换一条订阅线路静默重试；前台对话优先于后台任务，容量允许时保留最后一个空位。
- 🌍 **原生中英双语界面** — 在面板顶栏或设置页点 `EN / 中文`，快捷浮窗、管理面板、请求审计和开发者诊断同步切换，无需重启 DSH。

## 📸 核心界面一览

### 逐笔请求审计与多模型控制

在「本会话」逐笔查看账号、输入输出 Token 数和请求结果。在「后台选项」勾选想用的模型，它们就会出现在模型菜单里。

<p align="center">
  <a href="./docs/assets/zh/home-popover-dark.png#gh-dark-mode-only"><img src="./docs/assets/zh/home-popover-dark.png#gh-dark-mode-only" alt="中文快捷浮窗中的会话请求明细、账号用量和订阅模型菜单" width="100%"></a>
  <a href="./docs/assets/zh/home-popover.png#gh-light-mode-only"><img src="./docs/assets/zh/home-popover.png#gh-light-mode-only" alt="中文快捷浮窗中的会话请求明细、账号用量和订阅模型菜单" width="100%"></a>
</p>

### 发前计费提醒与上下文压缩

下一条消息预计会扣官方余额时，输入框会显示「官方」。长对话可以按需选择「长文」「省额」或「超省额」压缩预设。

<p align="center">
  <a href="./docs/assets/zh/composer-official-badge-dark.png#gh-dark-mode-only"><img src="./docs/assets/zh/composer-official-badge-dark.png#gh-dark-mode-only" alt="中文输入框旁的官方计费标识、缓存保温开关和上下文压缩选项" width="100%"></a>
  <a href="./docs/assets/zh/composer-official-badge.png#gh-light-mode-only"><img src="./docs/assets/zh/composer-official-badge.png#gh-light-mode-only" alt="中文输入框旁的官方计费标识、缓存保温开关和上下文压缩选项" width="100%"></a>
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

## 📊 实测验证概览

| DSH 0.3 / 0.4 单元测试 | 1,800 局一日模拟 | 5,000 步内存测试 | 桌面端退出耗时 |
| :---: | :---: | :---: | :---: |
| **4,862 通过**<br /><sub>9 跳过，0 失败</sub> | **0 次规则违规**<br /><sub>含慢线、重启和换版</sub> | **0.204 MB / 千步**<br /><sub>后半程堆增长，0 个槽位泄漏</sub> | **263–466 ms**<br /><sub>两版各测 4 次</sub> |

单测跨版本去重，含 5 项 Windows 补测。与 Harness Bridge v0.4.102 联合验证，**22/22 套桌面真窗测试通过**，覆盖原地升级和插件换包。

[架构设计](./docs/ARCHITECTURE.md) · [实测数据与复现方法](./docs/BENCHMARKS.md) · [安全与隐私](./SECURITY.md)

## 🗓️ 版本演进与配套生态

| 版本 | 主要变化 |
| --- | --- |
| **v0.6.13** | 首个独立开源版，支持中英实时切换，锁定官方扣费来源 |
| **v0.6.12** | 部分请求被拒后可跨供应商重试，新增 OpenCode Go 地区提示 |
| **v0.6.11** | 支持 DSH 0.4 和从 0.3 原地升级，新对话优先选快账号 |
| **v0.6.0** | 闪电面板改版，新增三种账号分配策略、多模型菜单和逐笔回执 |

[查看完整更新日志 →](./CHANGELOG.md)

想从 T3 派发任务给 DSH？单独安装 [Frogjiangs/harness-bridge](https://github.com/Frogjiangs/harness-bridge)（[在线官网](https://frogjiangs.github.io/harness-bridge/)），通过本机 MCP 配对后即可派发任务、查看进度。

## 📄 开源许可

DSH Smart Flash 采用 [MIT License](./LICENSE)，基于 [@liyuk/dsh-quota-router 2.0.1](https://github.com/Liyuk/dsh-quota-router/tree/387ebe64c140e273e731c68c4b965a82b53c62ef) 开发。感谢上游作者的工作！

欢迎按[贡献指南](./CONTRIBUTING.md)提交问题、改进文档或贡献代码。
