# Changelog

All notable changes to Smart Flash are documented here using [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/). Earlier releases are grouped by milestone.

## [Unreleased]

## [0.6.13] - 2026-12-27

**First public standalone open-source release** of Smart Flash for DeepSeek Harness Desktop (DSH). See the [release notes](./dist/RELEASE_NOTES.md) for downloads and upgrades.

### Added

- English and Chinese across the UI and CLI diagnostics. The UI detects the host locale and switches live with `EN / 中文`. Use `--lang=en` for English CLI output.
- Harness Bridge can map accounts to endpoints with `accounts[].endpointIds` and request fresh quota readings with non-blocking `refresh()`. The subscription view now reports `officialBalanceServesT3: false`.
- Support for legacy Ollama session and weekly balance windows.

### Changed

- Requests at the same priority (0–3) now run in arrival order (FIFO). Background requests back off after repeated silent timeouts.
- Worst-case background waits fell 13%–42% versus 0.6.12 in normal, slow-provider and restart scenarios. These accounted for 1,500 of the [1,800 simulated days](./docs/BENCHMARKS.md).
- Quota balancing now rotates accounts on weekly-only and unmetered plans.
- The send gate accepts lower output limits from DSH 0.4 when `max_tokens` is a safe integer satisfying `1 <= max_tokens <= approvedCap`.

### Fixed

- Resolved nine cockpit display and sync issues. Narrow composers keep the **Official** badge visible, pending receipts explain when a retry is underway, fresh readings clear refresh errors and Settings finishes loading on cold starts.
- Stopped a 100 Hz idle loop when the scheduler excluded exhausted routes.
- Preserved startup configuration when the endpoint store could not be read.
- Command Code `403` content refusals no longer pause the account as a permission failure.
- Filtered known Cloudflare errors (`520`–`526`, `529` and `530`) from upstream difference reports.

### Security

- Locked Official Balance to the selected **Login Wallet** or **API Key**. If either source becomes unavailable, Smart Flash cannot silently charge the other.
- Command Code accounts marked `cashOnly` are treated as having exhausted their subscription.
- Extended API-key redaction to `oc_sk_`, `syn_` and `cmd_` prefixes and standalone provider rows.

## [0.6.12] - 2026-12-27

### Added

- Eligible `400`, `413` and `422` refusals before the first useful output can trigger a retry with another subscription provider. This fallback never uses Official Balance. If alternatives are unavailable, full or paused, the panel explains why.
- OpenCode Go `400` and `403` responses indicating a missing **Global** region now point to **Settings → Privacy → Regions** in the OpenCode console.

### Changed

- Failed requests show the cause first. Next-chat hints explain which account is likely to answer and how speed affected the choice.

## [0.6.11] - 2026-12-26

### Added

- Support for DSH `0.4.0-rc.1`, with verified in-place upgrades from DSH 0.3. Titles, timelines and other auxiliary requests stay on subscriptions.

### Changed

- New chats favor faster accounts. Sending a new message can move an existing chat off a noticeably slower route.
- Graceful shutdown fell from about 5 seconds to under 1 second. [Four runs per host](./docs/BENCHMARKS.md) took 263–292 ms on DSH `0.3.0-rc.2` and 422–466 ms on `0.4.0-rc.1`.

## [0.6.5] - 2026-12-26

### Changed

- Custom concurrency caps and exhausted account states now survive restarts.
- Cost warnings include a one-click Official Balance switch. Keep-awake controls can prevent sleep while work is running.
- Automatic concurrency can recover one slot at a time after an initial five-minute wait and enough healthy completions at full load, up to the configured cap.

## [0.6.0] - 2026-12-23

### Added

- Redesigned the lightning cockpit with three account strategies — **Balance by monthly quota**, **Custom ratio** and **Priority order**.
- Additional models in the subscription menu share Smart Flash routing and queueing and use subscriptions only.
- Per-request receipts record the selected account and outcome. Upstream difference reports flag unexpected provider responses.

## [0.4.0] – [0.4.70] - 2026-12-21 to 2026-12-23

### Added

- Multiple accounts per provider and shared concurrency limits for keys drawing on the same quota.
- Built-in Qwen Token Plan profiles for Global and CN, plus quota reporting for Command Code and Synthetic custom hosts.
- Load-based concurrency adjustment, automatic subscription-only cache warming and three context compaction presets — **Compact 256k**, **Balanced 512k** and **Long 1M**.

## [0.3.0] – [0.3.17] - 2026-12-17 to 2026-12-21

### Added

- Non-blocking quota polling and four queue priorities (0–3). The scheduler protects the last slot for foreground chats when capacity permits.
- Opt-in DeepSeek Official Balance, off by default, with a `paid-steps.jsonl` write-ahead log and safeguards against billing through unsaved account bindings.

## [0.2.0] – [0.2.27] - 2026-12-16 to 2026-12-17

### Added

- **Flash 1214 · Smart Subscription** unified routing across OpenCode Go and Ollama Cloud.
- `AsyncLocalStorage` tracks each streaming attempt so eligible failures can switch routes silently before the first useful output.
- A read-only `smartFlashSubscriptions` view (`apiVersion: 1`) for external task bridges.
