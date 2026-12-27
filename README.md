<div align="center">
  <img src="./docs/assets/logo.svg" width="80" height="80" alt="DSH Smart Flash" />
  <h1>DSH Smart Flash</h1>
  <p><strong>Prompt-cache-aware multi-subscription router, adaptive concurrency scheduler, and hard billing-isolation engine for DeepSeek Harness Desktop.</strong></p>

  <p>
    <a href="https://github.com/Frogjiangs/dsh-smart-flash/releases/tag/v0.6.13"><img src="https://img.shields.io/badge/Release-v0.6.13-2563eb?style=flat-square" alt="Release v0.6.13" /></a>
    <a href="./docs/INSTALL.md"><img src="https://img.shields.io/badge/DSH-0.3_%26_0.4-0ea5e9?style=flat-square" alt="DSH 0.3 &amp; 0.4" /></a>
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

## ⚡ What Makes Smart Flash Different

A naive round-robin proxy shreds KV prefix caches on long coding threads, trips rate-limit storms with static caps, lets background agents starve live chat, and leaks metered API spend on edge cases. Smart Flash pools your AI coding subscriptions into one `Flash 1214 · Smart Subscription` model backed by a five-layer scheduling and billing-isolation engine:

### 🔥 Prompt-Cache Affinity & Auto Keep-Warm (Save Real Quota)

*Naive round-robin bounces multi-turn coding sessions across providers, invalidating KV prefix caches and paying full cold-prefill quota on every hop.*

- **Cache-topology-aware stickiness** — Distinguishes **shared-cache pools** (e.g., multiple OpenCode Go accounts sharing one KV cache, spilling over immediately when busy) from **isolated-cache pools** (waiting up to `15 s` for the warm account before spilling over to an idle same-route sibling) so long threads stay sticky on warm routes.
- **Idle auto keep-warm** — An in-memory LRU warmer (up to 64 active subscription sessions `≥ 4k` tokens) sends `maxTokens: 1` touches every **~4 min** (up to **4 h** foreground / **15 min** background, skipping accounts `< 5%` remaining), strictly subscription-only, writing zero chat history to disk, and yielding its slot immediately to foreground turns.
- **Auto context compaction (`256k / 512k / 1M`)** — Caps the declared window so long threads compact before cold re-reads burn quota; recommended **`512k`** compacts around **`~381k` tokens** on DSH 0.3 (`~461k` on DSH 0.4), cutting cold re-reads roughly in half when cache cannot be reused.

### 📈 Zero-Probe Adaptive Concurrency & 4-Tier Priority Queue

*Static concurrency caps either waste seats or hammer upstreams into cascading `429` waves, while flat queues let background agents starve interactive chat.*

- **Step-based adaptive concurrency** — Learns each non-fixed subscription account's safe concurrency purely from live request outcomes (zero synthetic concurrency probes): steps down `-1` (floor `1`, `≥ 120 s` between drops) on fresh `429` rate-limit bursts or 3 consecutive severe slowdowns, and steps back up `+1` toward your cap after sustained full-load healthy runs and a **5-minute hold** (doubling up to `60 min` on repeated drops).
- **4-tier priority queue with FIFO fairness** — Separates traffic into **4 strict priority tiers** (`Main Chat & Blocking Compaction` > `Auto-Continuation` > `Subagents & External T3 Jobs` > `Droppable Auxiliary` with a `0 ms` queue budget), enforcing **per-priority FIFO fairness** so equal-priority work runs in arrival order and droppable titles never stall live turns.
- **Conditional last-seat protection & fast wakeups** — Reserves the last healthy subscription seat for interactive foreground chats when capacity allows (plus soft reservation on active isolated accounts), waking queued requests immediately as reserved seats free up.

### ⚖️ Quota-Window Balancing, Peak Avoidance & Restart Persistence

*Hand-picking accounts strands expiring monthly allowances, piles turns onto slow or peak-priced routes, and loses cooldown memory on restart.*

- **Three live routing strategies & multi-window tracking** — Switch live between **Balance** (monthly remaining quota & reset proximity), **Custom Ratio** sliders, and **Strict Priority Order**, while tracking **5-hour / weekly / monthly** windows across providers where exposed.
- **2× peak avoidance & EWMA speed routing** — In Balance mode, steers new background/T3 tasks away from **2× peak-hour** windows when an off-peak subscription is available (with a `150k`-token context guard before shifting existing threads). Per-account **EWMA speed** (`0.7` prior / `0.3` new sample on non-auxiliary turns) helps new chats prefer faster accounts and lets existing chats switch away from routes slower than 1.5× the fastest eligible route's 7-day median.
- **Restart persistence** — Persists exhausted windows, cooldowns, learned speed/concurrency caps, session picks, and custom limits across DSH restarts so rebooting never re-hits depleted accounts.

### 🔁 Pre-First-Token Silent Failover & Error-Shape Classifier

*Treating every error identically either drops recoverable turns or falsely pauses healthy accounts for prompt-level refusals.*

- **Error-shape classifier** — Splits `429` into quota exhaustion, upstream fault, and rate limit (honoring `Retry-After` or jittered local backoff), isolates transient `5xx`, keeps `403` content-policy refusals / explicit context-exceeded / invalid tool arguments from pausing healthy accounts, and surfaces OpenCode Go **`Global` region** setup guidance.
- **Stream watchdogs & silent-hang backoff** — Enforces `45 s` first-useful-token and `90 s` mid-stream stall watchdogs, applies **`1m / 2m / 4m`** per-account backoff on silent background timeouts, and runs a `12 s` all-silent offline probe on foreground chats to distinguish local disconnects from slow upstreams.
- **Clean commit boundary & cross-provider fallback** — Silently reroutes before the first useful token commits (including cross-provider subscription fallback for eligible `400/413/422` request refusals), and never silently switches routes mid-stream once output begins (if a stream breaks mid-answer, DSH handles any host-level retry, up to 2 attempts).

### 🔐 Hard Billing Isolation Engine (Not Just a Toggle)

*A UI checkbox alone cannot stop stray hooks, background jobs, or credential edits from quietly triggering metered charges.*

- **`AsyncLocalStorage` dual request gates** — DeepSeek Official Balance stays **OFF by default** and is enforced beneath the UI via API Key `request-headers` verification (URL/session/lease) and DeepSeek Wallet `MessagesGate` `prepare`/`header` validation (including DSH 0.4 narrowed `max_tokens`).
- **Durable WAL & bidirectional source locking** — Writes an **fsync WAL paid-step ledger (`paid-steps.jsonl`)** before paid dispatch and locks **Wallet vs. API Key** in both directions (with cold-start protection so removing a key or signing out never silently shifts charges to the other source).
- **Pre-send `Official` / `官方` composer badge** — Always alerts you before pressing Enter when a metered route is next, staying pinned even at `360 px` narrow widths.
- **Structural `Pay Never` boundary** — Blocks Smart Flash auxiliary tasks (titles/compaction), cache keep-warm, extra multi-model menu entries, external T3 jobs & descendants (`officialBalanceServesT3: false`), unrecognized custom hosts, and cash-only Command Code accounts from unintended charges *(ordinary DSH child tasks may still use Official Balance if you explicitly enable it)*.

### 🧩 Subscription Multi-Model Pooling, Per-Request Receipts & Dual-Host Polish

*Thin wrappers hardcode one model, hide which account answered, and break across host upgrades.*

- **Subscription multi-model pooling** — Extends the same smart routing, failover, and queueing core to compatible subscription models (**`Flash 1214`**, **`GLM 5.2`**, **`Kimi K3`**, **`Qwen4 Coder`**) without mutating DSH settings.
- **Per-request receipts & redacted run logs** — Logs every request's route, tokens, cache telemetry, and closed failure codes alongside rotating credential-redacted local logs (`14 days` or `64 MiB`, masking `sk-` / `oc_sk_` / `syn_` / `cmd_` / `oc_` patterns).
- **DSH 0.3 & 0.4 parity + live `EN / 中文`** — Supports both **DSH 0.3 & 0.4** with in-place upgrade, a synchronous read-only projection port (`smartFlashSubscriptions`) for companion plugins, `263–466 ms` graceful shutdown, and instant live **`EN / 中文`** UI & CLI diagnostics.

## 🧠 Under the Hood: Naive Proxy vs. Smart Flash

Every request moves through deterministic priority queueing, cache-and-speed-aware route selection, and an `AsyncLocalStorage` billing gate before touching an upstream socket:

```mermaid
flowchart LR
    REQ["Incoming DSH Request"] --> Q["4-Tier Priority Queue"]
    WARM["Idle Keep-Warm (4m / Sub-Only)"] -.->|"Yields to live turns"| Q
    Q --> R["Cache-Aware + EWMA Router"]
    R --> G["AsyncLocalStorage Billing Gate"]
    G -->|"Default subscription path"| SUB["Subscription Pool (Shared / Isolated Cache)"]
    G -->|"Opt-in + source-locked + WAL"| OFF["Optional Official Fallback (Default OFF)"]
    SUB -.->|"Pre-first-token failover"| R
```

> See [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) for the full 5-layer module graph, sequence diagram, and source index.

### Naive Proxy vs. Smart Flash

| Scenario | Typical Round-Robin Proxy | DSH Smart Flash |
| --- | --- | --- |
| **Long-session KV cache** | Rotates accounts per turn, busting prefix caches and forcing cold re-reads | Separates shared vs. isolated cache pools, stays sticky on warm accounts, runs idle keep-warm (`~4 min`), and compacts early (`512k` preset) |
| **Rate limits & concurrency** | Fixed caps and blind retries trigger cascading `429` waves | Step-based concurrency from live traffic (`-1` on bursts/slowdowns, `+1` after 5-min hold) + `429` error-shape classifier & `Retry-After` backoff |
| **Background agents vs. live chat** | Flat queue lets subagents and external jobs starve interactive turns | 4-tier priority queue (`Main > Auto-Continue > Subagents/T3 > Droppable Aux`) with per-tier FIFO, conditional last-seat protection, and `0 ms` aux drop |
| **Payment safety** | Single UI toggle risks silent fallback to metered API or wallet spend | Default-OFF Official Balance + `AsyncLocalStorage` dual gates, `paid-steps.jsonl` WAL, bidirectional Wallet/Key locks, `Pay Never` for T3/aux/warm, and `Official` composer badge |
| **App restarts** | Resets cooldowns, limits, and affinity — re-hitting exhausted accounts | Persists exhausted windows, cooldowns, learned caps/speeds, and session picks across restarts with `263–466 ms` graceful shutdown |

## 📸 Product Tour

### Per-Request Audit Trail, Multi-Model Pooling & Keep-Warm Controls

Inspect every turn's winning account, input/output tokens, cache telemetry, and closed status code — alongside the subscription-only multi-model menu (`Flash 1214`, `GLM 5.2`, `Kimi K3`, `Qwen4 Coder`), auto keep-warm toggle, and live routing controls.

<p align="center">
  <a href="./docs/assets/home-popover-dark.png#gh-dark-mode-only"><img src="./docs/assets/home-popover-dark.png#gh-dark-mode-only" alt="Per-request audit trail, multi-model menu, and cache keep-warm controls" width="100%"></a>
  <a href="./docs/assets/home-popover.png#gh-light-mode-only"><img src="./docs/assets/home-popover.png#gh-light-mode-only" alt="Per-request audit trail, multi-model menu, and cache keep-warm controls" width="100%"></a>
  <br />
  <sub><em>Per-request route &amp; token audit trail, subscription multi-model menu, keep-warm toggle, and live strategy switches.</em></sub>
</p>

### Pre-Send Billing Guardrails & Auto Context Compaction

Catch an explicit `Official` / `官方` composer indicator before pressing Enter (pinned even at `360 px` narrow widths), paired with bidirectional Wallet / API Key locks, a fixed official concurrency cap, and `256k / 512k / 1M` compaction presets.

<p align="center">
  <a href="./docs/assets/composer-official-badge-dark.png#gh-dark-mode-only"><img src="./docs/assets/composer-official-badge-dark.png#gh-dark-mode-only" alt="Pre-send official balance badge in the composer with billing guardrails and compaction presets" width="100%"></a>
  <a href="./docs/assets/composer-official-badge.png#gh-light-mode-only"><img src="./docs/assets/composer-official-badge.png#gh-light-mode-only" alt="Pre-send official balance badge in the composer with billing guardrails and compaction presets" width="100%"></a>
  <br />
  <sub><em>Pre-send Official / 官方 composer indicator (pinned at 360 px), fixed official concurrency cap, and 256k / 512k / 1M compaction presets.</em></sub>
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

Built-in support for **3 subscription providers** plus **2 custom quota-aware hosts** and optional (default-OFF) metered fallback:

| Provider | Integration | Routing & Quota Behavior |
| --- | --- | --- |
| **OpenCode Go** | Built-in subscription | Quick-add in panel; quota windows, 2× peak rules & shared KV cache across Go accounts |
| **Ollama Cloud** | Built-in subscription | Quick-add in panel; isolated cache with session & weekly usage tracking where available |
| **Qwen Token Plan (Global / CN)** | Built-in subscription | Regional DSH profile + add to routing; isolated cache & peak-hour balancing rules |
| **Command Code** | Custom quota-aware host | Configure in DSH Models, then join routing; monthly plan required (`cashOnly` guard) |
| **Synthetic** | Custom quota-aware host | Configure in DSH Models, then join routing; live quota reporting (`65,536` output cap) |
| **DeepSeek Official Balance** | Optional metered fallback (**Default OFF**) | Opt-in only; bidirectional Wallet / API Key lock + WAL; never serves T3 or auxiliary tasks |

> Unrecognized custom endpoints stay classified as metered and excluded from automatic routing and cache keep-warm. Check each subscription provider's own overage settings separately.

## 📊 Verified Engineering Rigor

| Automated Tests | Stress Simulation | Memory Stability | Desktop Shutdown |
| :---: | :---: | :---: | :---: |
| **4,862 Passed · 0 Failed**<br /><sub>473 files across DSH 0.3 &amp; 0.4 (9 skipped)</sub> | **1,800 Simulated Days**<br /><sub>0 routing-rule violations across 4 fault profiles</sub> | **0.204 MB / 1k Steps**<br /><sub>500×10 load run · 0 timers, listeners, or slot leaks</sub> | **263–466 ms Graceful Quit**<br /><sub>4 trials per host line · well under 2 s limit</sub> |

Enforced in CI & desktop release gates on `v0.6.13`:
- **5-layer acyclic architecture** — **80 modules ≤ 592 lines · 0 cyclic dependencies** (Tarjan SCC = 0 on both runtime and type graphs), shrink-only host-boundary allowlists, and 0 violations across 400-seed randomized state-machine fuzz invariants.
- **Multi-viewport UI & in-place upgrade gates** — **710/710** light/dark UI & geometry checks across 122 scenarios (`1280` / `580` / `360 px` / `200%` zoom) and **17/17** in-place DSH 0.3 → 0.4 upgrade checks.
- **Joint companion bridge verification** — **22/22** joint Harness Bridge suites (**260/260** checks) across DSH 0.3, 0.4, in-place upgrade, and plugin swap matrices.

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
