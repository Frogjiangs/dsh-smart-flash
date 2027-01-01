# Testing and data

**English** · [简体中文](./TESTING.zh-CN.md) · [Back to the home page](../README.md)

For every number on the home page, this page says which version it came from and under what conditions. Simulated and real results are kept apart.

## From real use

Recorded on our own development computer on December 17, 2026: about 5 hours, 1,162 steps and 19 multi-step chats over OpenCode Go and Ollama Cloud.

| Measure | Result |
| --- | --- |
| Share of input that came from cache | 97.9% (OpenCode Go 97.7%, Ollama Cloud 98.1%) |
| Total cost at DeepSeek list prices | $2.41 |
| The same requests with no cache at all | $41.53 |
| Time to first token with a cache | Median 0.8 to 1.7 seconds |
| Moved to a route with no cache, 195,548 tokens to reread | 18.9 seconds to first token |
| Moved to a route with no cache, 438,022 tokens to reread | 86.6 seconds to first token |

Please keep in mind:

- This is one computer and one way of working. Your share will differ.
- The last two times include queueing and retries, not only rereading.
- $41.53 is what it would cost with no cache at all, not without this plugin. Providers cache on their own. The plugin's job is to make that cache break less often.

**Providers used with a real account.** OpenCode Go, Ollama Cloud and Command Code, all on our own computer. NanoGPT, Xiaomi MiMo, Synthetic, StepFun, Chutes, Venice.ai, MiniMax, Tencent Cloud, Alibaba Cloud Bailian, Baidu Qianfan and ZenMux were built from the official docs and tested with simulated replies only. They have not been checked with a real account yet.

## The 66-minute chart

December 28, 2026, DSH 0.4.0-rc.1, a development build of 0.9.0 and one real OpenCode Go account. Two copies of DSH ran side by side, one with Cache keep-warm on and one with it off. Each held three chats of about 34,700 tokens and was then left alone.

| Idle for | Keep-warm on, from cache | Refreshes | Keep-warm off, from cache |
| --- | ---: | ---: | ---: |
| 66 minutes | 99.2% | 2 | 99.2% |
| 66 minutes (the pair in the chart) | 99.4% (34,560 of 34,775) | 2 | 0% (all 34,914 read again) |
| 107 minutes | 99.1% | 3 | 99.2% |

- Three pairs is a small sample. The lower half of the chart rests on many more, see [how long the cache really lasts](./HOW-IT-WORKS.md#cache-warming).
- At this length, losing the cache did not slow the first word down. The difference is in quota.
- This was the official DSH program with a headless browser, not the installed window.

## Two hours away in Claude Code and Codex

December 28, 2026, a development build of 0.9.2, two real OpenCode Go accounts shared by both groups, and Flash 1214. Claude Code 2.1.358 and Codex CLI 0.180.0 each opened four interactive chats, two with Cache keep-warm on and two with it off. Each chat got its own material and two questions, was left alone for about 127 minutes, then got a third. The table shows how much of that third question's input came from cache.

| Chat | Keep-warm on | Keep-warm off | Account changed with keep-warm off |
| --- | ---: | ---: | --- |
| Claude Code 1 | 99.0% (33,792 of 34,145) | 0% (0 of 34,129) | Yes |
| Claude Code 2 | 99.0% (33,792 of 34,130) | 0% (0 of 34,138) | Yes |
| Codex 1 | 98.7% (22,016 of 22,302) | 16.1% (3,584 of 22,278) | No |
| Codex 2 | 98.8% (22,016 of 22,292) | 98.8% (22,016 of 22,287) | No |
| All four, by tokens | **98.9%** (111,616 of 112,869) | **22.7%** (25,600 of 112,832) | 2 of 4 |

- Each chat with keep-warm on was refreshed three times, after about 30, 60 and 90 minutes, 12 in total. The other group had none.
- Both Claude Code chats without keep-warm came back on the other account, so waiting may not be the only reason they dropped to 0%. Of the two Codex chats that kept their account, one lost its cache and one did not. The 3,584 tokens left in Codex 1 are an opening that all Codex chats share.
- Eight chats in one run is a small sample. Other providers, other tools and longer breaks were not tested.
- Replies were not faster: 0.9 to 1.5 seconds with keep-warm on, 0.9 to 1.4 with it off. All 48 requests ran on the subscriptions at no extra cost, but refreshes do use quota.

### A second run on a single account

Two chats switched accounts in the first run. On December 29, 2026 we repeated the eight chats on one OpenCode Go account, using the same tools and model with a development build of 0.9.2. All eight received a reply to the third question after a break of 126.8 to 126.9 minutes.

| Cached / total input tokens on the third question | Keep-warm on | Keep-warm off |
| --- | ---: | ---: |
| Claude Code, two chats per group | 72,192 / 72,683 (99.3%) | 0 / 72,638 (0%) |
| Codex CLI, two chats per group | 44,032 / 44,585 (98.8%) | 7,168 / 44,636 (16.1%) |
| Total, four chats per group | 116,224 / 117,268 (99.1%) | 7,168 / 117,274 (6.1%) |

Each warmed chat made three extra requests. Together they used 350,133 input tokens, including 346,368 cache hits, and 12 output tokens. Counting the 3,765 extra misses, the warmed group still used 105,297 fewer uncached input tokens. The four control chats and two separate one-shot calls triggered no refreshes.

All 48 requests ran on the subscription. Refreshes use quota, so the cache hit rates cannot tell you how much money you would save. This sample covers one account and two tools.

## What one more question on 200,000 tokens is worth

One more question on a 200,000-token chat, input only. Prices are from the [DeepSeek pricing page](https://api-docs.deepseek.com/quick_start/pricing) on December 28, 2026, off-peak, per 1 million tokens: $0.003 for a cache hit and $0.15 for a miss.

- Everything reread: 200,000 × 0.15 ÷ 1,000,000 = **$0.0300**
- 97.9% from cache: 4,200 × 0.15 ÷ 1,000,000 + 195,800 × 0.003 ÷ 1,000,000 = **$0.0012**

The savings line in the panel uses the same idea: cached tokens × (miss price − hit price), minus the cost of warming. It uses off-peak prices, so it does not overstate. Subscriptions do not charge per token, so the figure shows roughly what the saved quota is worth.

## Automated tests

Version 0.9.0, December 28, 2026, on Linux.

| Check | Result |
| --- | --- |
| Tests on DSH 0.4.0-rc.1 | Over 8,100 passed, 0 failed, 13 skipped |
| Tests on DSH 0.3.0-rc.2 | Over 8,100 passed, 0 failed, 13 skipped |
| Interface checks in both languages, light and dark, wide and narrow | All 344 passed |

Of the 13 skipped tests, 9 are cases that do not apply to some APIs. The other 4 need PowerShell and were run on Windows.

**First full round for 0.9.2.** December 28, 2026, on Linux, with the 0.9.2 development code. Changes made after this round are not covered.

| Check | Result |
| --- | --- |
| Tests on DSH 0.4.0-rc.1, 596 files | 8,725 passed, 0 failed, 13 skipped |
| Separate offline tests that do not need DSH | 2,690 passed, 0 failed, 7 skipped |
| DSH 0.3.0-rc.2 | Type checks passed. The full tests were not run in this round |

**Usage by tool, in a real window.** December 28, 2026, a development build of 0.9.2 in a real DSH 0.4.0-rc.1 window on Linux, with simulated replies. DSH, Claude Code and OpenCode each sent requests. All 64 checks passed, 32 in each language: every token was counted once, the rows added up to the monthly total, and the numbers were the same after a restart.

**0.9.4 development dual-host full suite and real-window first-use tests.** December 29, 2026, with simulated replies (real-account coverage remains the 3 providers listed above).

| Check | Result |
| --- | --- |
| DSH 0.4.0-rc.1 full suite + dual type checks | 9,557 passed, 0 failed, 13 skipped |
| DSH 0.3.0-rc.2 full suite + dual type checks | 9,557 passed, 0 failed, 13 skipped |
| Separate offline tests (57 files) | 2,809 passed, 0 failed, 7 skipped |
| Interface checks (EN/ZH, light/dark, narrow/wide) | 344 passed, 0 browser errors |
| DSH 0.4.0-rc.1 real desktop window first-use setup (Saved / Presets / Custom) | 152 passed (75 ZH + 75 EN independent validation, 40 screenshots, 48 layouts) |
| 0.9.3 ↔ 0.9.4 upgrade/rollback, multi-key, local gateway & CLI cross-host audit (Windows, DSH 0.3 & 0.4) | 572 scenarios per host; spend safety 796/796, multi-key 667/667, upgrade/rollback 3,186/3,186 each |
| Panel update and recovery on Windows (DSH 0.4.0-rc.1) | 66 checks passed across 6 cases covering open files, a terminal in the folder, a failed download, a successful update, offline rollback after activation failure and inconsistent version records |

These tests used successive 0.9.4 development builds. The full suites ran before the last changes to update protection. Recovery tests used the real DSH package manager with a local release server and simulated model replies. A URL installation may still check its old source before replacement. In a separate test, losing connectivity then prevented the update and left the old version usable. Power loss during replacement may still require [manual recovery from the backup](./TROUBLESHOOTING.md#the-plugin-is-gone-after-an-update).

**December 30, 2026 retest.** On both DSH 0.3 and 0.4 the 0.9.4 release candidate passed 9,559 checks with 13 skipped, zero failures and both type checks passing. The separate offline suite passed 2,833 with seven skipped. In eight Windows tests another process created a file with the same name while an update was staging a recovery archive. The revised updater preserved that file every time.

For 0.9.5 development builds we compared token estimates with independent integer calculations on 40,000 synthetic chat histories and another 40,000 with background requests included. We checked rate changes over 90 days in New York, Shanghai, Kiritimati and UTC. Three gateway versions ran 70 isolated Zed and OpenClaw configuration scenarios covering connections, upgrades, rollbacks and disconnections. All 84 disconnects rejected subsequent requests using the old token. These checks used the actual gateway modules, simulated model replies and temporary settings files. They did not launch the editors.

On Windows we ran DSH 0.4.0-rc.1 with a local update server. We ended the test process after the installation record changed while the original files were still intact. On restart, the 0.9.5 development build repaired the record offline through the host command. A second window cleared its warning without another click, and both could answer. We used a stand-in for the next release. The interrupted upgrade from 0.9.4 required the documented manual recovery steps. We did not test a physical power loss.

**0.9.5 release candidate.** On December 30 we ran 651 test files each on DSH 0.3.0-rc.2 and 0.4.0-rc.1. Each run passed 9,746 tests, skipped 13 and failed none. Another 2,895 offline tests passed and 7 were skipped.

**During 0.9.6 development.** These checks used different development builds, temporary data and simulated providers.

- We replayed 1,120 long-chat turns across DSH 0.3.0-rc.2 and 0.4.0-rc.2. Of these, 984 finished normally, 126 hit the output limit and 10 exceeded the context window. The new messages left sends and usage unchanged for every turn. We also checked eight turns that recovered after an intermediate limit. None retained a warning.
- In an early development build, 64 DSH launches covered 16 URL upgrade and rollback cases. After a URL conflict, all eight cases with Official Balance enabled switched to the simulated official route. None of the eight with the balance off did. This led us to check the address when choosing a route and again before sending.
- After the fix, we repeated the 64 launches with the same two hosts, two subscription providers, two URL problems and balance settings. All 16 cases blocked the request with the conflicting URL. None tried the official route. Chats continued on a healthy subscription, after fixing the URL and after rolling back. Balance settings stayed unchanged.
- We checked 400 views using responses from both hosts and the packaged UI in English and Chinese, light and dark modes, and five widths down to 280 pixels. We fixed a payment badge that forced the provider name onto several lines.

**During 0.9.7 development.** We used simulated accounts, the actual host and a temporary SQLite database. With US$11 remaining, two replies contributed to the estimate. After switching to another account with the same name and US$7 remaining, earlier requests stopped contributing. A separate test linked two configurations to one allowance and showed one estimate for four requests. No messages went to live providers.

We checked 12 Chromium layouts at 280, 360 and 480 pixels in English and Chinese, using light and dark themes. None had horizontal overflow or overlapping text. Four more cases checked vertical scrolling at 280 × 816 pixels.

**During 0.9.8 and 0.9.9 development.** We added and reused simulated accounts that require billing consent. Cases included two accounts with the same name, a key change in another window and an account deleted and recreated with the same ID. Opening the billing settings selected the account without sending a consent command. When the list lagged behind, a second click checked the account again. A replacement account could not inherit the selection.

Using synthetic addresses, we checked that a token value in the URL path stayed out of both the custom form and the saved provider settings. We also checked ordinary paths and long tenant IDs.

We checked the Go and Ollama quota schedules in Chromium at 240, 300, 360 and 460 pixels in English and Chinese. All 16 layouts fit without clipping or overlap. We also checked date changes and daylight saving time across five time zones. A simulated Tencent TokenHub request on New Year’s Day confirmed that receipts leave unverified holiday rates out of the estimate.

**During 0.9.10 development.** We checked 49 name queries, 30 website domains, 24 API domains and 26 full HTTPS endpoints offline. The two domain lists overlapped, with 51 distinct domains in total. A domain showed candidates for selection. A full URL could be carried over to custom setup.

In Chrome we tested Add account in English and Chinese at widths of 280 and 360 pixels. The 24 scenarios covered mouse and keyboard selection, clearing a draft key when switching domains, scrolling to the buttons and preserving full URLs. Another 16 scenarios covered a failed Step Plan Global prepaid check. Holding Enter or double-clicking Add left the result open. An explicit undo ran once. The tests used simulated accounts and local files without sending requests to providers.

**During 0.9.11 development.** None of the 99 provider and key pages checked became a chat endpoint. We also checked 30 API URLs. In Chrome, 42 English and Chinese scenarios at widths of 280, 360 and 1024 pixels covered accounts with identical names, the actual settings saved, clearing draft keys and revealing custom details.

We alternated older and newer readers of simulated payment logs at the sign-in and API key entry points. An unreadable log allowed only available subscriptions to take over. We also changed limits for one client through the CLI and the internal interface, then compared the other clients’ long IDs and precise decimals byte for byte.

**During 0.9.12 development.** We pasted 30 API URLs. Of these, 26 matched existing presets. The other four did not select a subscription. We checked 52 choices in Chinese and English. Using synthetic accounts created by 0.9.9, we verified retention, copying, renaming, changing keys and removal with isolated DSH 0.3.0-rc.2 and 0.4.0-rc.2 components. Keys stayed in test memory and no real provider requests were sent.

We restored two sets of test files from interrupted payment writes and started three separate processes for each set. Each set allowed one new request and blocked all repeats of recorded steps. We also tested upgrades, downgrades and hot reloads with the internal 0.6.18 package. An old instance running alongside a newer one can miss a payment. Quit and reopen all DSH instances after an update.

**During 0.9.14 development.** Two local processes used SQLite with real clocks. We ran 73 trials on Windows and 73 in each of two isolated Linux environments with DSH 0.3.0-rc.2 and 0.4.0-rc.2 components. The mock provider received no requests in 60 cancellation trials and 54 other blocked trials. It received exactly one request in each of the remaining 105 trials. These tests covered a busy record at the start and just before sending.

We checked six combinations of cancellations, routine compaction and compaction after a torn record using the 0.9.9 package and synthetic payments. In the two cases where compaction removed the cancellation history, Smart Flash blocked new payments and preserved the files. After two, three or six brief lock conflicts, it sent one request to the mock provider. Stopping, switching off Official Balance or recording the same step in another window during the wait prevented the send.

We used synthetic accounts on the same endpoint to check failover after a rate limit, removal and repeated renames. We compared the receipt with the account that actually handled each local request. We also checked the 14 OpenCode Go models offered by the installed DSH catalog in this fixture. A model entered by the user needs an exact catalog match to appear on the receipt.

**During 0.9.15 development.** Three save paths in 0.9.9 produced legacy Team routes. We reopened 14 synthetic databases in separate processes and compared the files byte for byte. All were unchanged. We also checked the copy form, separate billing confirmation and two requests sharing a timestamp and sequence number. Schedule tests used simulated sleep and clock changes.

**During 0.9.16 development.** Two local instances shared state and picked different subscription routes before restarting with subscriptions exhausted and Official Balance on; manual picks survived with zero unexpected paid requests. We also tested torn SQLite reads, incomplete store recovery, 60 unauthorized 3–10 MB gateway requests (all returning 401), 500 randomized 30-item receipt eviction steps, 48 narrow-window Chromium checks for model-aware peak notices and MiMo region labels, popover Shift+Tab across links, 8-locale Settings dialog scoping, and synthetic CLI ACL/outside-home/large-config scans.

**During 0.9.17 development.** We benchmarked the paid-step ledger at 1,000, 10,000 and 50,000 entries with zero warm full-file reads while preserving byte-exact checkpoint parity with 0.9.15/0.9.16 (including 3,600 alternating cross-version reads and writes). We verified fail-closed mark retention across all statusless transport failures, lock-contention deferred cancellations for outright HTTP refusals with per-mark timestamp guards, random atomic temp cleanup, 2,000-pick deleted-first eviction with real JSONL persistence fixtures, DSH 0.4 settings navigation confirmation across 8 locales, 6-day/30-min-and-60-min DST/cross-year timestamps across 5 time zones, `/v1/models` read-only pagination and request-level error hints, UTF-16 LE/BE BOM CLI scanning, and headless Chromium checks covering 280 px headers, 400% zoom (`320×256`) footer scrolling with focus preservation, 24 px interactive targets, and unique accessible labels.

**During 0.9.18 development.** We isolated cross-timezone DST tests in dedicated child processes (verified across four host time zones under Linux `worker_threads`) and added compact UTC offsets to queued countdown clocks; benchmarked the `status` model filter across 758,000 synthetic credential tokens (0 leaks) alongside all 69 catalog and 20 mixed-case or slash-path custom model IDs (100% pass); and verified in offline headless Chromium that restoring footer focus at 300%–400% zoom scrolls the control strictly inside `.sfl-body` without moving the outer host page or disturbing non-footer focus.

## Simulated workdays

We built a simulator that creates a busy day: a few main chats and a batch of background tasks, with per-minute rate limits, a used-up 5-hour quota, a route that is down for 20 minutes, 5 minutes without network and an expired key. Time is virtual and answers are fake. Routing, queueing and billing run the real code.

| Version | Conditions | Result |
| --- | --- | --- |
| 0.9.0 | 300 days | No routing or billing rule broken |
| 0.6.14 | 300 days with Go at half speed, compared with 0.6.13 | Main-chat replies in double-rate hours fell from 24.9% to 17.5% |
| 0.6.13 | 300 days with a slow provider, compared with 0.6.12 | Longest background wait fell from 158.8 to 102.3 minutes |

A simulation shows that the rules are right. It does not predict your everyday speed.

## Memory and exit time

**A full day without closing it.** December 28, 2026, version 0.9.0 in a real DSH 0.4.0-rc.1 window with simulated replies. A day's work was squeezed into about 60 minutes: over 270 chats, over 2,100 turns and about 1,400 requests from external tools, with network loss, rate limits and used-up quota along the way. DSH without the plugin did a similar amount of work for comparison.

| Measure | With the plugin | Without |
| --- | ---: | ---: |
| Main process memory, start → end | 109 → 300 MB | 104 → 291 MB |
| Open handles, start → end | 41 → 305 | 30 → 316 |
| CPU when nothing happens (share of one core) | 0.23% | 0.19%–0.22% |

Memory grows because DSH keeps past chats in memory. It does so with or without the plugin.

**Other numbers.** Version 0.6.13, December 27, 2026: 0.204 MB growth per 1,000 steps in the second half of 5,000 steps in a row. Quitting DSH took 263 to 466 milliseconds (4 times on each of two versions).

## Other coding tools

**Real account.** December 28, 2026, on Windows, with a development build of 0.9.0, one real OpenCode Go account and Flash 1214. Claude Code 2.1.358, Codex CLI 0.180.0, OpenCode 2.6.7 and Pi 1.12.0 each did three coding tasks, two tools at a time, with a 6-minute break before the third. All 15 acceptance checks passed for the four tools.

| Tool | Round trips | From cache, second round trip on | First question after 6 minutes | Median first token |
| --- | ---: | ---: | ---: | ---: |
| Claude Code | 28 | 97.6% | 98.7% | 1.3 s |
| Codex | 47 | 98.0% | 98.5% | 1.2 s |
| OpenCode | 25 | 96.4% | 97.5% | 1.3 s |
| Pi | 23 | 93.9% | 97.0% | 1.1 s |

- **Changing accounts:** three moves between two Go accounts. The step right after each move still got 98% to 99% from cache.
- **Gateway off for 10 seconds:** all four tools picked up again and finished. With simulated replies we also tried longer breaks. Pi gives up at 20 seconds, the other three still recover after 40.
- **Billing:** of 264 requests, 262 billing records were checked and all showed no extra cost. The other 2 were cut off when we switched the gateway off, before a record arrived.
- None of this was clicked in a real DSH window: switching the gateway off meant rebuilding it. In that 0.9.0 build, cache warming covered DSH chats only, so it had no part in the 6-minute result. From 0.9.2 it also covers [eligible Claude Code and Codex chats](#two-hours-away-in-claude-code-and-codex).
- OpenCode used the settings written by **Connect**, but its start command was typed by hand.

**Simulated replies:**

- Three accounts and two external conversations of 30 rounds each: account changes fell from 29 to 0.
- Eight requests at once: 7 used to get "too busy". Now all of them wait for a seat.
- While DSH wrote one long 8-second answer, requests finished by an external tool on the free seat next to it rose from 1 to 11.

**Connection tests.** An earlier series connected 29 official command-line tools to the local gateway on Linux, in several batches with simulated replies.

On December 29, 2026 we used a development build of 0.9.3 with the official clients and simulated model replies. Docker Agent connected over Chat, Responses and Messages on both Windows and Linux. We tested Gajae-Code, mini-SWE-agent and Hermes 0.19.0 on Windows, and Octofriend, NullClaw and OpenClaude on Linux. Hermes 1.1.2 also passed all three APIs on Windows with a test substitute for the Windows service lookup. The [client list](./CLIENTS.md) gives the versions and protocols.

In the Zed 1.33.0 editor on Linux, we selected the model and saw a reply in the Agent panel on Chat, Responses and Messages. We used the Minimal profile with no tools. Each connection passed its checks after Zed saved its settings, and the gateway rejected each old token after disconnect.

**Real Windows and macOS.** December 28, 2026, version 0.9.1 with the real DSH 0.4.0-rc.1 desktop app and real command-line tools, on hosted test machines with simulated replies. All 36 checks passed on Windows Server 2025, and all 39 on macOS 26.7.3 with Apple silicon. They cover installing, updating from 0.9.0, connecting and chatting in Claude Code 2.1.358, Codex CLI 0.180.0 and OpenCode 2.6.7, reopening DSH, disconnecting, disabling and going back to 0.9.0.

For each tool's version and notes, see [Connecting other coding tools](./CLIENTS.md).

## Not tested yet

- Intel Macs, DSH 0.3 on a Mac, and real provider accounts on a Mac.
- Tool calls and live provider accounts in Zed.
- Real accounts for Kimi Code and for the 11 providers listed as unchecked under [From real use](#from-real-use). Quota readings and error handling follow the official documentation and were checked against simulated replies.
- Long-term data from other people's computers.

## Run it yourself

You need Node.js 24 and pnpm.

```sh
pnpm install --ignore-scripts
pnpm check                                   # type checks
pnpm test                                    # all tests
node scripts/l1-micro-probes.mjs --repo .    # quick checks, a few seconds
node scripts/ci-hygiene.mjs                  # repository rules
```
