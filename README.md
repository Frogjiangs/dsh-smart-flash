<div align="center">
  <img src="./docs/assets/logo.svg" width="80" height="80" alt="DSH Smart Flash" />
  <h1>DSH Smart Flash</h1>
  <p><strong>Pool multiple AI coding subscriptions into one smart, zero-surprise-bill model for DeepSeek Harness.</strong></p>

  <p>
    <a href="https://github.com/Frogjiangs/dsh-smart-flash/releases/tag/v0.6.13"><img src="https://img.shields.io/badge/Release-v0.6.13-2563eb?style=flat-square" alt="Release v0.6.13" /></a>
    <img src="https://img.shields.io/badge/DSH-0.3_%26_0.4-0ea5e9?style=flat-square" alt="DSH 0.3 & 0.4" />
    <img src="https://img.shields.io/badge/UI-EN_%2F_%E4%B8%AD%E6%96%87-10b981?style=flat-square" alt="UI EN / 中文" />
    <a href="./docs/BENCHMARKS.md"><img src="https://img.shields.io/badge/Tests-4%2C862_Passed-16a34a?style=flat-square" alt="Tests 4,862 Passed" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-64748b?style=flat-square" alt="MIT License" /></a>
  </p>

  <p align="center">
    <strong>English</strong> ·
    <a href="./README.zh-CN.md">简体中文</a> ·
    <a href="https://frogjiangs.github.io/dsh-smart-flash/">Live Showcase</a> ·
    <a href="https://github.com/Frogjiangs/dsh-smart-flash/releases/tag/v0.6.13">Download v0.6.13</a> ·
    <a href="./docs/INSTALL.md">Install Guide</a>
  </p>
</div>

<p align="center">
  <a href="./docs/assets/hero-cockpit-dark.png#gh-dark-mode-only"><img src="./docs/assets/hero-cockpit-dark.png#gh-dark-mode-only" alt="DSH Smart Flash live popover and routing cockpit" width="100%"></a>
  <a href="./docs/assets/hero-cockpit-light.png#gh-light-mode-only"><img src="./docs/assets/hero-cockpit-light.png#gh-light-mode-only" alt="DSH Smart Flash live popover and routing cockpit" width="100%"></a>
  <br />
  <sub><em>Live Home Popover &amp; Routing Cockpit — automatically follows your GitHub light/dark theme.</em></sub>
</p>

## ✨ Why Smart Flash?

Stop hitting 5-hour or weekly quota walls mid-task, juggling AI coding accounts by hand, or worrying about surprise API charges in DeepSeek Harness Desktop.

- ⚡ **One Entry, Multiple Subscriptions** — Pool OpenCode Go, Ollama Cloud, Qwen Token Plan, Command Code, and Synthetic into one `Flash 1214 · Smart Subscription` model; prefers warm-cache routes and shifts smoothly when an account slows down or fills up.
- 🛡️ **Zero Surprise API Bills** — DeepSeek Official Balance stays **OFF by default** with bidirectional Wallet / API Key source locking. Auxiliary tasks (titles, compaction), cache keep-warm, extra Smart Flash models, and external T3 jobs & their subagents stay strictly subscription-only.
- 🔁 **Pre-First-Token Silent Failover** — `429` rate limits, transient `5xx`, and eligible subscription request refusals reroute automatically before the first useful token commits, with no silent mid-stream reroute after output starts; foreground chats keep conditional last-seat protection over background tasks.
- 🌍 **Native Bilingual UI (`EN / 中文`)** — Instant live language switching across the quick popover, cockpit, settings, composer badge, and diagnostic views with zero host reload.

## 📸 Product Tour

### Per-Request Audit Trail & Multi-Model Controls

See every request's route, token count, and status at a glance — alongside the subscription-only multi-model menu (`Flash 1214`, `GLM 5.2`, `Kimi K3`, `Qwen4 Coder`), auto cache keep-warm, and compaction controls.

<p align="center">
  <a href="./docs/assets/home-popover-dark.png#gh-dark-mode-only"><img src="./docs/assets/home-popover-dark.png#gh-dark-mode-only" alt="Per-request audit trail, multi-model menu, and cache keep-warm controls" width="100%"></a>
  <a href="./docs/assets/home-popover.png#gh-light-mode-only"><img src="./docs/assets/home-popover.png#gh-light-mode-only" alt="Per-request audit trail, multi-model menu, and cache keep-warm controls" width="100%"></a>
</p>

### Pre-Send Billing Guardrails & Compaction

Catch an explicit `Official` / `官方` composer indicator before pressing Enter, paired with a fixed official concurrency cap and `256k / 512k / 1M` context compaction presets.

<p align="center">
  <a href="./docs/assets/composer-official-badge-dark.png#gh-dark-mode-only"><img src="./docs/assets/composer-official-badge-dark.png#gh-dark-mode-only" alt="Pre-send official balance badge in the composer with billing guardrails and compaction presets" width="100%"></a>
  <a href="./docs/assets/composer-official-badge.png#gh-light-mode-only"><img src="./docs/assets/composer-official-badge.png#gh-light-mode-only" alt="Pre-send official balance badge in the composer with billing guardrails and compaction presets" width="100%"></a>
</p>

## 🚀 Quick Start

Requires **DeepSeek Harness Desktop (Windows)** `0.3.0-rc.2+` (0.3 line) or `0.4.0-rc.1+` (0.4 line).

1. **Download the release** — Grab `personal-dsh-smart-flash-0.6.13.tgz` (keep compressed) and `SHA256SUMS` from [GitHub Releases](https://github.com/Frogjiangs/dsh-smart-flash/releases/tag/v0.6.13).
2. **Verify & install** — Add the `.tgz` in DSH via **Plugins → Add plugin → Install third-party plugin** (decline any install scripts). For CLI installation, quit DSH first (**Application → Quit**), replace `<DSH_INSTALL_DIR>` with your DSH installation folder, and run this in PowerShell from the download folder:

   ```powershell
   $Dsh = '<DSH_INSTALL_DIR>\resources\runtime\cli\bin\dsh.cmd'
   $File = 'personal-dsh-smart-flash-0.6.13.tgz'
   $Pattern = '  ' + [regex]::Escape($File) + '$'
   $Line = (Select-String -LiteralPath .\SHA256SUMS -Pattern $Pattern).Line
   if (-not $Line) { throw "No checksum found for $File" }
   $Expected = $Line.Split(' ')[0]
   $Actual = (Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash
   if ($Actual -eq $Expected) {
     & $Dsh plugin --profile desktop add $File --offline --ignore-scripts
   }
   ```

3. **Connect & send** — Open a new chat, click the ⚡ icon to add your first subscription (for new OpenCode Go accounts, enable **Global** under OpenCode `Settings → Privacy → Regions`), and select **`Flash 1214 · Smart Subscription`**.

> See the [full Installation & Upgrade Guide](./docs/INSTALL.md) for registry-based DSH CLI lookup, upgrades, and troubleshooting. If the ⚡ button is missing, use **Application → Quit** and reopen DSH.

## 🔌 Supported Providers

| Provider | Integration | Routing & Quota Behavior |
| --- | --- | --- |
| **OpenCode Go** | Built-in subscription | Quick-add in panel; quota windows & shared cache across Go accounts |
| **Ollama Cloud** | Built-in subscription | Quick-add in panel; session & weekly usage tracking where available |
| **Qwen Token Plan (Global / CN)** | Built-in subscription | Regional DSH profile + add to routing; peak-hour balancing rules |
| **Command Code** | Custom quota-aware host | Configure in DSH Models, then join routing; monthly plan required |
| **Synthetic** | Custom quota-aware host | Configure in DSH Models, then join routing; live quota reporting |
| **DeepSeek Official Balance** | Optional metered fallback (**Default OFF**) | Opt-in only; bidirectional Wallet / API Key lock; never serves T3 or auxiliary tasks |

> Unrecognized custom endpoints stay excluded from automatic routing and cache keep-warm. Check each subscription provider's own overage settings separately.

## 📊 Verified Reliability

| Automated Tests | Stress Simulation | Memory Stability | Desktop Shutdown |
| :---: | :---: | :---: | :---: |
| **4,862 Passed · 0 Failed**<br /><sub>473 files across DSH 0.3 &amp; 0.4 (9 skipped)</sub> | **1,800 Simulated Days**<br /><sub>0 routing-rule violations across 4 fault profiles</sub> | **0.204 MB / 1k Steps**<br /><sub>500×10 load run · 0 timers, listeners, or slot leaks</sub> | **263–466 ms Graceful Quit**<br /><sub>4 trials per host line · well under 2 s limit</sub> |

Also verified on `v0.6.13`: **710/710** UI checks across 122 scenarios, **17/17** in-place DSH 0.3 → 0.4 upgrade checks, and **22/22** joint companion bridge suites (**260/260** checks).

Deep dives: [Architecture](./docs/ARCHITECTURE.md) · [Benchmarks & Methods](./docs/BENCHMARKS.md) · [Security & Billing Policy](./SECURITY.md)

## 🗓️ Release Highlights & Companion

| Version | Date | Highlights |
| --- | --- | --- |
| **v0.6.13** | 2026&#8209;12&#8209;27 | First public standalone release: live bilingual `EN / 中文` UI & CLI diagnostics, per-priority FIFO fairness, and bidirectional official billing source locks. |
| **v0.6.12** | 2026&#8209;12&#8209;27 | Subscription-only cross-provider fallback for eligible request refusals and OpenCode Go `Global` region setup guidance. |
| **v0.6.11** | 2026&#8209;12&#8209;26 | DSH 0.4 support, in-place 0.3 → 0.4 migration, faster-account preference, and sub-second desktop shutdown. |
| **v0.6.0** | 2026&#8209;12&#8209;23 | Redesigned lightning cockpit, three routing strategies, subscription-only multi-model menu, and per-request receipts. |

See [CHANGELOG.md](./CHANGELOG.md) and [v0.6.13 Release Notes](./dist/RELEASE_NOTES.md) for the full history.

**Optional T3 Companion — [Harness Bridge](https://github.com/Frogjiangs/harness-bridge)** ([Interactive Showcase](https://frogjiangs.github.io/harness-bridge/))
The standalone release archive contains only `@personal/dsh-smart-flash`. Install Harness Bridge separately to dispatch local DSH tasks from T3 over stdio MCP while keeping T3 jobs strictly subscription-only (`officialBalanceServesT3: false`).

## 📄 License

Released under the [MIT License](./LICENSE). Builds on [@liyuk/dsh-quota-router](https://github.com/Liyuk/dsh-quota-router/tree/387ebe64c140e273e731c68c4b965a82b53c62ef) (`2.0.1`). Contributions are welcome — see [CONTRIBUTING.md](./CONTRIBUTING.md).
