# DSH Smart Flash v0.6.13

**Reuse cached tokens. Keep live chats first.** Select **Flash 1214 · Smart Subscription** in DeepSeek Harness Desktop (DSH). Smart Flash favors the last account for a long chat and can switch routes if a provider stalls. Open the lightning panel to see which account answered and how many tokens came from cache.

**长对话复用缓存，新消息优先响应。** 在 DeepSeek Harness 桌面版选择「Flash 1214 · 智能订阅」。Smart Flash 优先沿用上次的订阅账号，遇到线路卡顿时可自动换线。点开闪电面板，就能看到这次用了哪个账号、命中了多少缓存。

**First public standalone open-source release / 首个公开发布的独立开源版** · 2026-12-27 · Windows · DSH 0.3 (`0.3.0-rc.2`+) or 0.4 (`0.4.0-rc.1`+)

[Download / 下载](./personal-dsh-smart-flash-0.6.13.tgz) · [SHA256SUMS](./SHA256SUMS) · [Install / 安装](../docs/INSTALL.md) · [Changelog / 更新日志](../CHANGELOG.md)

## v0.2.0 → v0.6.13 · Core features / 核心能力

**Reuse cached prompts / 复用前文缓存**

With prompt-cache affinity, a busy account can hand off immediately within a shared cache pool. For separate caches, Smart Flash can wait up to **15 seconds** for the original account. Idle keep-warm automatically sends a request capped at **one output token** about every four minutes for eligible chats. It uses subscription quota and yields to live requests. Choose **256k / 512k / 1M** compaction presets to limit how much context a cache miss forces the model to reread.

共享缓存的账号忙时可立即分流。缓存分账号时，Smart Flash 最多等原账号 15 秒，争取复用前文。符合条件的长对话空闲后，约每 4 分钟自动保温一次，最多生成 1 个 token。保温会消耗订阅额度，前台请求到来时会让路。选 256k 或 512k 可提前压缩，减少缓存未命中时要重读的前文，选 1M 可保留更多上下文。

**Adaptive concurrency and a 4-tier queue / 自适应并发与四级队列**

Smart Flash learns from live traffic with **zero synthetic concurrency probes**. Rate limits or repeated severe slowdowns can cut one slot. Sustained healthy traffic at capacity can restore it after a wait. The queue serves live chats and blocking compaction first, then continuations, background jobs and optional auxiliary work.

并发调节无需额外发送测速请求。遇到限流或连续严重降速时可逐路下调，满载稳定并度过等待期后逐路恢复。四级队列优先处理主对话和阻塞式压缩，再处理自动续步、后台任务和可跳过的辅助请求。

**Silent failover before the first useful token / 首个有效输出前静默切路**

Smart Flash distinguishes **10+ failure patterns**, including three kinds of `429`. It can silently reroute on eligible failures such as `503` or try another subscription provider for certain `400`, `413` and `422` responses. Explicit context overflow, invalid tool arguments and content refusals stop the request. Once text, reasoning or tool output starts, silent failover stops for that stream. DSH may retry a broken step up to twice.

Smart Flash 能区分十多种错误，单是 `429` 就分额度耗尽、上游故障和限流。首个有效输出前，部分错误可自动换线。明确的上下文超限、工具参数无效或内容拒绝会直接停止。正文、推理或工具调用开始后，当前流不再静默切路。部分断流可由 DSH 重做，最多两次。

**Billing isolation before dispatch / 发送前核验计费来源**

**Official Balance is off by default.** `AsyncLocalStorage` ties each streaming attempt to its approved route. Before sending, Smart Flash verifies the route and records paid steps in a write-ahead log (WAL). T3 jobs and their descendants, auxiliary requests, cache warming and additional models use subscriptions only.

**官方余额默认关闭。** 每次尝试独立绑定获准线路，发送前核验，付费步骤先写入预写日志。T3 任务及其子任务、插件辅助请求、保温和额外模型只走订阅。

> **When enabled, ordinary DSH child tasks can incur charges.** Check provider overage settings separately. [Billing and privacy](../SECURITY.md)
>
> **开启后，普通 DSH 子任务也可能扣费。** 订阅商的超额计费需另行检查。

**Pool subscriptions across models / 多模型共用订阅调度**

Flash 1214 and other compatible models share one router and queue. Balance by quota, set custom ratios or rank accounts. OpenCode Go, Ollama Cloud and Qwen Token Plan have built-in profiles. Smart Flash also recognizes Command Code and Synthetic custom hosts.

兼容模型共用选路和排队机制，可按月度余量均衡、按自定比例分配或按顺序使用账号。内置 OpenCode Go、Ollama Cloud 和 Qwen Token Plan（国际版与中国版），另可识别 Command Code 和 Synthetic 自定义主机。

**Live `EN / 中文`** · Switch the interface language without restarting DSH. CLI diagnostics support both languages. 界面可即时切换中英文，命令行诊断也支持双语。

## New in v0.6.13 / 本版更新

- **Fairer queues / 排队更有序** — Equal-priority requests now run in arrival order. Background jobs back off for 1, 2 and then 4 minutes after repeated silent timeouts. 同级请求先到先服务，后台连续无响应时逐步延长重试间隔。
- **Visible billing / 扣费来源看得见** — The **Official** badge stays visible even at 360 px when a paid route is next. If the selected **Login Wallet** or **API Key** becomes unavailable, charges cannot silently shift to the other source. 即将使用官方余额时，窄屏也显示「官方」。所选钱包或 API Key 失效后，不会悄悄改扣另一方。
- **Bilingual controls / 双语操作** — The UI detects the host language at startup. Use `--lang=en` for English diagnostics in the subscription checker and log summary. 界面启动时自动识别宿主语言，查订阅和汇总日志时可用 `--lang=en` 输出英文。
- **Better quota handling / 额度识别更准** — Weekly-only and unmetered accounts now rotate in Balance mode. Command Code `cashOnly` accounts count as exhausted. 均衡模式也会轮换仅有周额度或不限量的账号，只有充值余额的 Command Code 账号视为订阅已用完。

## Measured results / 实测结果

| Test / 测试 | Result / 结果 |
| --- | --- |
| Smart Flash · 473 Vitest files including Windows tests / 含 Windows 补测 | **4,862 passed / 通过 · 9 skipped / 跳过 · 0 failed / 失败** |
| 1,800 simulated workdays / 1,800 局一日模拟 | **0** rule violations / 零违规 |
| 300 slow-provider simulations · v0.6.12 → v0.6.13 / 慢线路组 | Worst background wait / 后台最长等待 **158.8 → 102.3 min** |
| 900 normal-load simulations · same comparison / 常规组 | **102 fewer** Official Balance fallbacks / 官方余额兜底减少 102 次 |
| 122 UI scenarios / 界面场景 | **710/710** layout and state checks passed / 布局与状态检查通过 |

[Benchmark methods and results / 测试方法与数据](../docs/BENCHMARKS.md)

**Optional companion / 可选配套插件** · [Harness Bridge v0.4.102](https://github.com/Frogjiangs/harness-bridge) connects T3 to DSH over local MCP. **22/22 joint desktop suites passed** with simulated providers across DSH 0.3, 0.4 and upgrades. Install it separately. 通过本机 MCP 从 T3 派发任务需另装 Harness Bridge。两款插件使用模拟上游完成 22 套桌面联合测试，全部通过。

## Verify and install on Windows / Windows 校验与安装

Save the unsigned archive and `SHA256SUMS` above in one folder. Run this block in PowerShell there. By default it **only verifies** the archive. For CLI installation, quit DSH, replace `<DSH_INSTALL_DIR>` and set `$Install = $true` before running.

将上方未签名安装包和校验清单放在一起，在该目录打开 PowerShell。默认只校验。若要通过命令行安装，先彻底退出 DSH，替换安装目录并把 `$Install` 改为 `$true`，再执行整段。

```powershell
& {
    $ErrorActionPreference = 'Stop'
    $Install = $false
    $Dsh = '<DSH_INSTALL_DIR>\resources\runtime\cli\bin\dsh.cmd'
    $File = 'personal-dsh-smart-flash-0.6.13.tgz'
    $Pattern = '^([0-9a-fA-F]{64})  ' + [regex]::Escape($File) + '$'
    $Line = Select-String -LiteralPath .\SHA256SUMS -Pattern $Pattern
    if ($null -eq $Line -or @($Line).Count -ne 1) {
        throw 'Expected one checksum for the archive.'
    }
    $Hash = (Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash
    if ($Hash -ne $Line.Matches[0].Groups[1].Value) {
        throw 'SHA-256 mismatch.'
    }
    'SHA-256 OK'
    if (-not $Install) { return }
    if (-not (Test-Path -LiteralPath $Dsh -PathType Leaf)) {
        throw 'Check the DSH installation folder.'
    }
    $Tgz = (Get-Item -LiteralPath $File).FullName
    & $Dsh plugin --profile desktop add $Tgz --offline --ignore-scripts
    if ($LASTEXITCODE -ne 0) { throw 'Installation failed.' }
}
```

**Install in DSH / 界面安装** · After `SHA-256 OK`, open **Plugins → Add plugin → Install third-party plugin** and paste the `.tgz` path without extracting it. Enable the plugin, start a new chat and add an account from the lightning panel.

看到 `SHA-256 OK` 后，在「插件 → 添加插件 → 安装第三方插件」中填入安装包路径，无需解压。启用后新建会话，点闪电按钮添加账号，选择「Flash 1214 · 智能订阅」。

**Upgrade or roll back / 升级与回退** · Keep the old archive. Finish active jobs, switch affected chats back to their previous model, then uninstall and install the desired version. Restart DSH and check Official Balance before sending. DSH 0.4 requires v0.6.11 or later. After removal, check the billing source under **Settings → Models → Auxiliary model**.

保留旧包，等任务结束，将相关会话切回原模型，再卸旧装新。重启 DSH，发送前检查官方余额开关。DSH 0.4 需使用 v0.6.11 或更高版本。卸载后在「设置 → 模型 → 辅助模型」核对计费来源。
