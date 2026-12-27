# Changelog

Notable changes to **DSH Smart Flash** follow [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/). Early versions are grouped by milestone.

## [Unreleased]

## [0.6.13] - 2026-12-27

First public standalone open-source release of DSH Smart Flash for DeepSeek Harness Desktop (DSH). See the [release notes](./dist/RELEASE_NOTES.md) for downloads, verification and upgrade instructions.

### Added

- The interface detects the DSH language and switches live with **EN / 中文**. CLI diagnostics support both languages, with `--lang=en` for English.
- The subscription view exposes `accounts[].endpointIds`, non-blocking `refresh()` and `officialBalanceServesT3: false`. Harness Bridge v0.4.102 can match routes to account names and request fresh quota readings.
- Quota readings for legacy Ollama session and weekly balance windows.

### Changed

- Requests within each of the four priority levels now run in arrival order. Repeated silent timeouts on background requests trigger backoff intervals of 1, 2 and 4 minutes. In [300 simulated workdays with a slow provider](./docs/BENCHMARKS.md), the longest background wait fell from 158.8 minutes on 0.6.12 to 102.3 minutes on 0.6.13.
- Balance mode now rotates accounts with weekly-only or unmetered plans.
- The DSH 0.4 send gate accepts a reduced `max_tokens` when it is a safe integer from 1 through the approved limit.

### Fixed

- The composer keeps the **Official** badge visible at 360 px. Pending receipts explain retries, fresh quota readings clear stale errors and Settings finishes loading on cold starts.
- The scheduler no longer wakes 100 times per second when exhausted routes are excluded.
- Startup preserves the saved configuration when the endpoint store is unreadable.
- Command Code `403` content-policy responses no longer pause a healthy account for a permission error. Known Cloudflare gateway errors no longer trigger upstream difference reports.

### Security

- Official Balance stays locked to the selected **Login Wallet** or **API Key**. Losing access to one source cannot silently shift charges to the other.
- The router treats Command Code accounts marked `cashOnly` as out of subscription quota.
- Key redaction now covers standalone provider rows and the `oc_sk_`, `oc_`, `syn_` and `cmd_` prefixes.

## [0.6.12] - 2026-12-27

### Added

- Before the first useful output, eligible `400`, `413` and `422` responses can trigger a retry with another subscription provider. This fallback excludes Official Balance. The panel explains when alternatives are full, paused or unavailable.
- OpenCode Go `400` and `403` responses about the missing **Global** region now point to **Settings → Privacy → Regions** in the OpenCode console.

### Changed

- Failed requests show the cause first. New-chat hints explain which account is likely to answer and how speed influenced the choice.

## [0.6.11] - 2026-12-26

### Added

- Support for DSH `0.4.0-rc.1` and in-place upgrades from DSH 0.3. Smart Flash keeps titles, timelines and other auxiliary requests on subscriptions.

### Changed

- New chats favor faster accounts. An existing chat can move off a persistently slow route when the user sends another message.
- Improved shutdown speed. In [four runs per host](./docs/BENCHMARKS.md), DSH exited in **263–292 ms** on `0.3.0-rc.2` and **422–466 ms** on `0.4.0-rc.1`.

## [0.6.5] - 2026-12-26

### Changed

- Custom concurrency caps and exhausted account states survive restarts.
- Cost warnings include a one-click Official Balance switch. Keep-awake controls can prevent sleep during active work.
- Automatic concurrency recovers one slot at a time after enough healthy completions at full load and an initial five-minute wait. Repeated drops can extend the wait to 60 minutes. Recovery stops at the configured cap.

## [0.6.0] - 2026-12-23

### Added

- Three account strategies in the lightning panel — **Balance by monthly quota**, **Custom ratio** and **Priority order**.
- Additional models in the subscription menu share the router and queue. These models use subscriptions only.
- Per-request receipts show which account answered and how the request ended. Upstream difference reports flag unexpected provider responses.

## [0.4.0] - 2026-12-21

Includes changes through 0.4.70 (2026-12-23).

### Added

- Multiple accounts per provider and shared concurrency limits for keys drawing on the same quota.
- Built-in Qwen Token Plan profiles for Global and CN, plus quota reporting for Command Code and Synthetic custom hosts.
- Adaptive concurrency based on real request outcomes, with no synthetic load probes.
- Automatic subscription-only cache warming for idle chats and three compaction presets — **Compact 256k**, **Balanced 512k** and **Long 1M**.

## [0.3.0] - 2026-12-17

Includes changes through 0.3.17 (2026-12-21).

### Added

- Non-blocking quota polling and a four-tier priority queue. The scheduler protects the last slot for foreground chats when capacity permits.
- Opt-in DeepSeek Official Balance, off by default. A write-ahead log (`paid-steps.jsonl`) records paid steps before dispatch. Unsaved account bindings cannot authorize paid sends.

## [0.2.0] - 2026-12-16

Includes changes through 0.2.27 (2026-12-17).

### Added

- **Flash 1214 · Smart Subscription** pools OpenCode Go and Ollama Cloud accounts behind one model.
- `AsyncLocalStorage` tracks each streaming attempt. Eligible failures can switch routes silently before the first useful text, reasoning or tool output.
- A read-only `smartFlashSubscriptions` view (`apiVersion: 1`) for external task bridges.
