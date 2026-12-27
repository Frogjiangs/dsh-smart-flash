# Smart Flash v0.6.13 · 2026-12-27

**First public standalone open-source release.** Run Flash 1214 across subscriptions in DeepSeek Harness Desktop. Open the lightning panel to see which account answered and why. [Full changelog](../CHANGELOG.md)

**首个公开发布的独立开源版。** 在 DeepSeek Harness 桌面版用多个订阅账号运行 Flash 1214。打开闪电面板即可查看每次请求用了哪个账号、为什么选它。[完整更新日志](../CHANGELOG.md)

**Windows** · DSH 0.3 (≥ `0.3.0-rc.2`) or 0.4 (≥ `0.4.0-rc.1`)

## Highlights / 主要变化

- **English and Chinese** — The UI detects the host language. Switch live with `EN / 中文`. CLI diagnostics also support both languages.
  界面自动识别宿主语言，可随时切换中英文。命令行诊断也支持双语。
- **Routing** — Equal-priority requests queue in arrival order. Background jobs back off after silent timeouts. The composer keeps the **Official** badge visible even in narrow windows.
  同优先级按先来先服务排队。后台任务无响应超时后会延长重试间隔。预计使用官方余额时，窄输入栏也会显示「官方」。
- **Billing** — Official Balance is off by default. Enabling it locks the selected wallet or API key. T3 jobs, their descendants, Smart Flash auxiliary requests and cache warming use subscriptions only.
  官方余额默认关闭，开启后锁定所选登录钱包或 API Key。T3 任务及其子任务、插件辅助请求和缓存保温只走订阅。

Ordinary DSH child tasks can incur charges when Official Balance is enabled. Check provider overage settings separately.

开启官方余额后，普通 DSH 子任务也可能扣费。请另行检查订阅商的超额扣费设置。

## Download and verify / 下载与校验

Download the unsigned [plugin archive](./personal-dsh-smart-flash-0.6.13.tgz) and [SHA256SUMS](./SHA256SUMS) from this release. Run PowerShell in the download folder. Continue only if it prints `True`.

下载同一版本的未签名安装包和校验清单，在下载目录运行以下命令。仅当结果为 `True` 时继续安装。

```powershell
$File = 'personal-dsh-smart-flash-0.6.13.tgz'
$Expected = (Select-String -LiteralPath .\SHA256SUMS -Pattern '  personal-dsh-smart-flash-0\.6\.13\.tgz$').Line.Split(' ')[0]
(Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash -eq $Expected
```

## Install or upgrade / 安装与升级

- **Install / 安装** — In **Plugins → Add plugin → Install third-party plugin**, paste the archive path, install without extracting and enable the plugin. Open a new chat, add an account through the lightning panel and select **Flash 1214 · Smart Subscription**.
  在「插件 → 添加插件 → 安装第三方插件」中填入安装包路径，无需解压。启用后新建会话，点闪电按钮添加账号，选用「Flash 1214 · 智能订阅」。
- **Upgrade / 升级** — Keep your previous archive. Let active jobs finish, switch affected chats back to their previous model, then uninstall and reinstall. Quit and reopen DSH and check Official Balance before sending.
  保留旧包，等任务结束，将新旧会话切回原模型，再卸旧装新。彻底退出并重开 DSH，发送前核对官方余额开关。
- **Rollback / 回退** — Follow the same steps with a compatible archive. DSH 0.4 requires Smart Flash 0.6.11 or later. After removal, check the billing source under **Settings → Models → Auxiliary model**.
  按相同步骤换回旧包。DSH 0.4 需使用 Smart Flash 0.6.11 或更高兼容版本。卸载后，请在「设置 → 模型 → 辅助模型」核对计费来源。

[Installation guide / 安装指南](../docs/INSTALL.md) · [Billing and privacy / 计费与隐私](../SECURITY.md) · Harness Bridge is available separately / Harness Bridge 需单独安装。
