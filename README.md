[English](./README.md) | [简体中文](./README.zh-CN.md)

# Smart Flash

**Run Flash 1214 across multiple subscriptions in DeepSeek Harness Desktop.**

When one account hits a limit, Smart Flash can use another eligible account or queue the request. Open the lightning panel to see which account answered, why it was chosen and how much context came from cache.

**v0.6.13** · Windows · DSH 0.3 & 0.4 · [Install](./docs/INSTALL.md) · [Architecture](./docs/ARCHITECTURE.md) · [Benchmarks](./docs/BENCHMARKS.md) · [Billing & privacy](./SECURITY.md) · [Release notes](./dist/RELEASE_NOTES.md) · [Changelog](./CHANGELOG.md) · [MIT](./LICENSE)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/hero-cockpit-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/hero-cockpit-light.png" />
    <img src="./docs/assets/hero-cockpit-light.png" alt="Smart Flash routing cockpit and live popover" width="100%" />
  </picture>
  <br />
  <sub><b>Routing Cockpit &amp; Live Popover</b> — Follows your GitHub light/dark theme automatically. Side-by-side Live Home Popover and Manage Routes &amp; Accounts cockpit with real-time quota windows, concurrency watermarks, and routing controls.</sub>
</p>

<details>
<summary>View both Light and Dark theme heroes</summary>

<p align="center">
  <img src="./docs/assets/hero-cockpit-light.png" alt="Smart Flash Light Studio Hero — Live Home Popover and Manage Routes and Accounts cockpit" width="100%" />
  <br />
  <sub><b>Light Theme</b> — Live Home Popover + Manage Routes &amp; Accounts cockpit</sub>
</p>

<p align="center">
  <img src="./docs/assets/hero-cockpit-dark.png" alt="Smart Flash Dark Studio Hero — Dark Home Popover and Dark Manage Cockpit" width="100%" />
  <br />
  <sub><b>Dark Theme</b> — Dark Home Popover + Dark Manage Routes &amp; Accounts cockpit</sub>
</p>

</details>

**English and Chinese UI.** Smart Flash detects your locale. Switch languages live with `EN / 中文` across the dashboard, quick panel, composer, settings and developer diagnostics.

**DeepSeek pay-as-you-go is off by default.** Leave **官方余额** (Official balance) off to keep Smart Flash on subscriptions. Check your provider's overage settings separately.

## 3-Minute Quick Start for DSH 0.3 & 0.4

Use Windows Desktop **0.3.0-rc.2 or later in 0.3**, or **0.4.0-rc.1 or later in 0.4**. Note your current model before switching. The steps include the Chinese labels to help you match the screenshots.

1. **Install the archive.** Download the unsigned [plugin archive](./dist/personal-dsh-smart-flash-0.6.13.tgz) and [SHA256SUMS](./dist/SHA256SUMS) from the same release. Compare the archive's SHA-256 digest with its entry. In **Plugins → Add plugin → Install third-party plugin**, paste the archive path without quotes. Keep the file compressed. Choose **Install**, then **Enable now**. Decline any request to run installation scripts.
2. **Connect a subscription.** Open a new chat, click the lightning icon and choose **加账号** (Add account). Pick OpenCode Go or Ollama Cloud and validate your key. For a new Go workspace, enable **Global** under **Settings → Privacy → Regions** in the OpenCode console. Already configured in DSH? Use the existing account.
3. **Verify the first request.** Click **选用** to select **Flash 1214 · 智能订阅**. Check that **官方余额** reads **没开，不扣费**. Send a short, non-sensitive message. Reopen the panel and find the account under **本会话** (This session). The model selection also applies to new chats.

<details>
<summary>Verify the archive in PowerShell</summary>

Run this in the download folder. Continue only if it prints `True`.

```powershell
$File = 'personal-dsh-smart-flash-0.6.13.tgz'
$Expected = (Select-String -LiteralPath .\SHA256SUMS -Pattern '  personal-dsh-smart-flash-0\.6\.13\.tgz$').Line.Split(' ')[0]
(Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash -eq $Expected
```

</details>

If the lightning button is missing, use **Application → Quit** and reopen DSH. Closing the window can leave the desktop process running.

## Inspect a request

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/home-popover-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/home-popover.png" />
    <img src="./docs/assets/home-popover.png" alt="Smart Flash per-request telemetry audit trail, multi-model menu, and background compaction controls" width="100%" />
  </picture>
  <br />
  <sub><b>Per-Request Audit Trail &amp; Multi-Model Controls</b> — Every request's route, token counts, and outcome alongside subscription-only multi-model menu, auto cache keep-warm, and compaction presets.</sub>
</p>

When the next request is due to use the official balance, the composer shows an explicit pre-send official badge (**Official** / **官方**). A yellow **官方余额** label in request history identifies a paid route. Official Balance toggles, auto cache keep-warm, and context compaction presets sit together in the controls view.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/composer-official-badge-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/composer-official-badge.png" />
    <img src="./docs/assets/composer-official-badge.png" alt="Smart Flash pre-send official balance badge in the composer paired with billing guardrails, auto cache keep-warm, and context compaction controls" width="100%" />
  </picture>
  <br />
  <sub><b>Pre-Send Billing Guardrails &amp; Compaction Controls</b> — Pre-send Official Balance badge in the composer paired with fixed billing caps, auto cache keep-warm, and context compaction presets.</sub>
</p>

More views: [Light cockpit](./docs/assets/hero-cockpit-light.png) · [Dark cockpit](./docs/assets/hero-cockpit-dark.png) · [Release notes &amp; multi-model menu](./docs/assets/version-release-light.png) · [Dark telemetry &amp; guardrails](./docs/assets/dsh040-real-window.png)

## Providers and billing

Smart Flash has three built-in subscription families — OpenCode Go, Ollama Cloud and Qwen Token Plan (Global and CN). It also recognizes two custom hosts with quota reporting, Command Code and Synthetic. DeepSeek official balance is a separate, optional metered route.

| Provider | How to connect | Routing behavior |
| --- | --- | --- |
| OpenCode Go | Add account in the panel | Subscription with quota windows and shared cache across Go accounts |
| Ollama Cloud | Add account in the panel | Subscription with session and weekly usage where available |
| Command Code | Configure in DSH Models, then choose **加入选路** | A cash-only balance cannot stand in for a monthly plan |
| Synthetic | Configure in DSH Models, then choose **加入选路** | Recognized subscription with quota reporting |
| Qwen Token Plan (Global / CN) | Configure the matching regional profile in DSH and add it to routing | Peak-hour rules, no live quota reader |
| DeepSeek official balance | Explicitly enable **官方余额** | Metered. Auto mode prefers subscriptions and can use paid capacity when they are busy or unavailable |
| Unrecognized custom endpoint | Kept outside the subscription pool | Treated as metered and excluded from automatic routing and cache warming |

**Two keys for one account?** Mark them as sharing quota so they share the same concurrency limit. Choose independent quota only for separate accounts. A reading of `1/5` means one of five request slots is busy.

When you enable official balance, Smart Flash locks the selected wallet or API key. If that source becomes unavailable, it will not silently charge the other one.

T3 jobs and their child tasks, auxiliary requests routed by Smart Flash and cache warming stay subscription-only. Ordinary DSH child tasks can follow a paid parent route when official balance is enabled. See [Security and billing](./SECURITY.md) before turning it on.

## How routing works

```mermaid
flowchart TB
  subgraph CP["Control Plane · inside DSH"]
    Settings["Lightning panel"] --> Policy["Account groups, limits and billing policy"]
    Meters["Quota and cooldowns"] --> Policy
  end
  subgraph DP["Data Plane · per request"]
    Chat["DSH request"] --> Pick["Choose an eligible account"]
    Pick -->|Busy| Wait["Cancellable queue"]
    Wait -->|Capacity returns| Pick
    Pick -->|Available| Gate["Check route and billing source"]
    Gate -->|Subscription| Sub["Subscription provider"]
    Gate -->|Enabled and eligible| Paid["DeepSeek official balance"]
  end
  Policy --> Pick
  Policy --> Gate
  Pick -.->|Route and status| Settings
```

### Choosing an account

Smart Flash prefers the previous subscription, including during blocking compaction. When a shared-cache account fills up, another eligible account can take the request immediately. If accounts have isolated caches and a sibling is free, the scheduler can wait up to 15 seconds for the original account. Cache hits depend on the provider.

The scheduler uses a per-sample exponentially weighted moving average (EWMA) for time to first token and throughput (70% previous value, 30% new sample). Throughput samples require at least 30 output tokens and 200 ms of generation. In automatic balancing mode, recent median scores, quota and peak-hour rules help decide when to switch.

### Managing contention

One queue orders requests by priority, then arrival time. Foreground turns and blocking compaction come first, followed by automatic continuations, background work and T3, then optional auxiliary requests. Optional requests yield immediately if no slot is free. The scheduler protects the last slot for interactive work when capacity permits. You can cancel a queued request in DSH. Maximum wait is six hours.

**Step-based adaptive concurrency control** adjusts automatic subscription limits using real requests.

- **Step down by one.** At concurrency 2 or higher, a fresh rate-limit burst or three consecutive severe slowdowns can reduce the limit. The minimum is one slot, with at least 120 seconds between reductions.
- **Step up by one.** Recovery requires full utilization, healthy performance, at least `max(4, 2 × current limit)` successful completions and a five-minute initial wait. Repeated setbacks double the wait up to 60 minutes. The configured cap still applies.

### Handling a broken stream

`AsyncLocalStorage` tracks each send attempt through stream creation, reads and closure. The default first-output timeout is 45 seconds plus an input budget. After output begins, the default stall timeout is 90 seconds. Before the first useful output, eligible failures can trigger silent rerouting. Once text, reasoning or a tool call is committed, Smart Flash stops switching routes within that stream. For a `BROKEN` stream, DSH decides whether to retry the step, up to twice. Check tool results before manually resuming.

Optional **cache warming** resends context while idle and requests at most one output token. It consumes subscription quota. Manage it in **管理线路和账号 → 后台选项**.

## Verified results for v0.6.13

The two host runs covered the same 470 test files. Five more tests passed across three Windows-specific files. Counting each test once gives **4,862 passed, 9 skipped and 0 failed across 473 files**. See [benchmark methods and results](./docs/BENCHMARKS.md).

| Check | Recorded result |
| --- | --- |
| DSH 0.3 and 0.4 | **4,857 passed**, 0 failed and 9 skipped on each host line. Host and client type checks passed on both |
| Desktop windows | 8/8 scenarios on each of 0.3.0-rc.5 and 0.4.0-rc.1 |
| In-place upgrade | 17/17 checks from 0.3.0-rc.2 to 0.4.0-rc.1 with existing data |
| One-day load simulations | 1,800 simulated days with zero routing-rule violations. The 300 mid-day upgrade runs reduced unanswered foreground turns from 439 to 142 and background tasks from 275 to 20 |
| Memory under load | 500 sessions × 10 steps. Heap growth of 0.204 MB per 1,000 steps in the second half and 0.062 in the last 1,000. No residual timers, added listeners or leaked slots after unload |
| UI checks | 710/710 checks passed across 122 scenarios, including narrow windows and theme changes |
| Desktop shutdown | Four trials per version. 263–292 ms on 0.3.0-rc.2 and 422–466 ms on 0.4.0-rc.1, below the 2-second threshold |

## Repository structure

| Directory | Contents |
| --- | --- |
| `src/` | Shared account types and host–client communication |
| `subscription/` | DSH entry point, scheduler, billing checks, quota adapters and panel |
| `tests/` | Routing, failure recovery, billing and UI regression tests |
| `scripts/` | Development and diagnostic utilities |
| `docs/` | [Project page source](./docs/index.html), installation, architecture, benchmarks and screenshots |
| `dist/` | Installable release archive and checksums |

## Optional companion for T3

The standalone archive contains only `@personal/dsh-smart-flash`. Install Harness Bridge separately from the independent [Frogjiangs/harness-bridge](https://github.com/Frogjiangs/harness-bridge) repository ([live showcase](https://frogjiangs.github.io/harness-bridge/)) to dispatch local DSH tasks from T3 over MCP.

**Harness Bridge v0.4.102 × Smart Flash v0.6.13** passed **260/260 checks (22/22 suites in 10 groups)** on the first run. Tests used real DSH 0.3 and 0.4 desktop windows, upgraded 0.3 to 0.4 and replaced both plugin packages. Bridge displayed friendly account names via `accounts[].endpointIds`. With `officialBalanceServesT3: false`, no T3 request fell back to the official balance.

## Release Timeline

| Version | Date | Key milestones |
| --- | --- | --- |
| **0.6.13** | 2026-12-27 | First public standalone open-source release. Bilingual UI and CLI diagnostics, FIFO within each priority and billing source locks. |
| 0.6.12 | 2026-12-27 | Subscription-only fallback for eligible request refusals and OpenCode Go **Global** setup guidance. |
| 0.6.11 | 2026-12-26 | DSH 0.4 support, in-place upgrades from 0.3, preference for faster accounts and sub-second shutdown in desktop trials. |
| 0.6.5 | 2026-12-26 | Persistent account limits and exhaustion status, gradual concurrency recovery and keep-awake controls. |
| 0.6.0 | 2026-12-23 | Redesigned lightning cockpit, three account strategies, a multi-model menu and per-request receipts. |
| 0.4.0–0.4.70 | 2026-12-21 to 2026-12-23 | Multiple accounts, shared quota limits, Qwen profiles, custom host quotas, cache warming and compaction presets. |
| 0.3.0–0.3.17 | 2026-12-17 to 2026-12-21 | Non-blocking quota updates, four queue priorities and opt-in Official Balance with an audit log. |
| 0.2.0–0.2.27 | 2026-12-16 to 2026-12-17 | Unified OpenCode Go and Ollama Cloud routing, early stream failover and read-only bridge access. |

[Full changelog](./CHANGELOG.md) · [v0.6.13 release notes](./dist/RELEASE_NOTES.md)

## MIT License & attribution

Smart Flash builds on [@liyuk/dsh-quota-router 2.0.1](https://github.com/Liyuk/dsh-quota-router/tree/387ebe64c140e273e731c68c4b965a82b53c62ef). It retains the upstream [MIT License](./LICENSE).
