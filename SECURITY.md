# Security and Billing Safety — DSH Smart Flash

This policy covers **DSH Smart Flash `v0.6.13`** (`@personal/dsh-smart-flash`) on DeepSeek Harness (DSH) Desktop **0.3** (`0.3.0-rc.2+`) and **0.4** (`0.4.0-rc.1+`). See the [Installation Guide](./docs/INSTALL.md) for setup and removal, and [Architecture](./docs/ARCHITECTURE.md) for module-level design.

## Bilingual UI Control Labels (EN / 中文)

DSH Smart Flash supports live **`EN / 中文`** switching. The key billing and background controls appear under the following labels:

| Control / Indicator | English UI | 中文界面 | Where to find it & behavior |
| --- | --- | --- | --- |
| Metered fallback switch | **`Official Balance`** (`Off, no charges` when off) | **`官方余额`**（关闭时显示「没开，不扣费」） | Lightning panel bottom-left footer and `Manage routes & accounts` / `管理线路和账号`. **Off by default.** Yellow **`Official Balance` / `官方余额`** tag marks paid receipts under **`This chat` / `本会话`**. |
| Pre-send composer badge | **`Official`** (or live balance when directly picked) | **`官方`**（直选官方线路时显示余额） | Input bar next to the ⚡ trigger whenever the next or in-flight request will use Official Balance; remains pinned even at `360 px` narrow widths. |
| Idle cache keep-warm toggle | **`Auto cache keep-warm`** (`Auto cache keep-warm (all sessions)` / home shortcut `Cache keep-warm`) | **`全会话自动缓存保温`**（首页快捷开关「缓存保温」） | `Manage routes & accounts → Background options` / `管理线路和账号 → 后台选项` (and panel home bar). **Subscription-only**; never charges Official Balance. |

---

## 4 Hard Financial & Privacy Guarantees

DSH Smart Flash enforces billing isolation and credential privacy in code below the UI layer rather than relying on a single toggle.

### 1. `AsyncLocalStorage` Dual Request Gates & Durable `paid-steps.jsonl` WAL

- **Per-attempt `AsyncLocalStorage` isolation (`send-gate.ts`)**: Every physical upstream attempt executes inside its own `AsyncLocalStorage` (`LiveAttempt`) context and must pass a synchronous pre-dispatch gate right before network I/O:
  - **API Key gate (`llm-pi-ai/request-headers`, `prepend: true`)**: Verifies single-send-per-attempt, open attempt lifecycle, strict `baseURL` allowlist match against the approved channel, matching `sessionId`, opaque SHA-256 `x-opencode-session` injection (raw local session IDs never leave the host), and final router `lease.admit()`.
  - **DeepSeek Wallet gate (`MessagesGate`: `prepare` + `header`)**: Validates host (`api.deepseek.com`), `model`, `stream: true`, reasoning effort, and safe integer output bounds `1 <= max_tokens <= want.maxTokens` (accepting DSH 0.4 host-narrowed output budgets while refusing any increase, zero, or non-integer), then confirms `prepare` passed once and `lease.admit()` succeeds before `fetch()`.
- **Durable fsync WAL (`paid-steps.jsonl`, `paid-steps.ts`)**: Before either gate releases a paid request, DSH Smart Flash appends the `(sessionId, stepKey)` record to `paid-steps.jsonl` and syncs it to disk (`fdatasyncSync` with `fsyncSync` fallback). If the write fails, nothing is sent. If DSH retries an interrupted step, the gate rejects a second paid dispatch for that step; a mark is removed only when the upstream confirms the send was not taken.

### 2. Default-OFF Metered Billing & Bidirectional Wallet / API-Key Source Lock

- **Off by default (`Official Balance` / `官方余额`)**: DeepSeek Official Balance starts disabled (`enabled: false`), excludes metered billing from routing even when every subscription is exhausted, and turns itself off automatically on HTTP `402` insufficient balance. Check the switch after an upgrade or reinstall because saved settings can survive removal.
- **Bidirectional Wallet / API-Key source lock (`account-line.ts`, `host-providers.ts`)**: Once you enable **`Official Balance` / `官方余额`**, DSH Smart Flash locks the selected payment source in both directions:
  - Choosing the **signed-in DeepSeek wallet** prevents adding a DeepSeek API key or signing out from silently redirecting charges to an API key.
  - Choosing a **DeepSeek API key** prevents deleting that provider from silently falling back to the signed-in wallet.
  - Cold-start protection (`rows === undefined`) avoids false source locking before host provider rows finish loading.
  - To change billing sources, restore the chosen source or turn off **`Official Balance` / `官方余额`** and explicitly select another provider.
- **Pre-send visibility**: The composer displays **`Official` / `官方`** whenever a paid request is next or in-flight. Turning the switch off stops future paid dispatches but cannot reverse a request already sent.

### 3. Structural Subscription-Only Isolation & Provider Cash-Only / SSRF Guards

- **Hard subscription-only isolation**: The router and adapters structurally forbid Official Balance on:
  - **External T3 work sessions, bridge-marked requests, and their child tasks** — DSH Smart Flash also reports `officialBalanceServesT3: false` on its read-only projection port regardless of the user's `Official Balance` / `官方余额` toggle.
  - **DSH Smart Flash auxiliary requests** — titles, summaries, and compaction requests run on subscriptions only.
  - **`Auto cache keep-warm` / `全会话自动缓存保温`** — runs behind its own `AsyncLocalStorage` subscription-only `request-headers` gate (`session-warmer.ts`), skips accounts below 5% remaining quota, writes zero chat history to disk, and never touches Official Balance.
  - **Extra subscription multi-model menu entries** — optional pooled models (`GLM 5.2`, `Kimi K3`, `Qwen4 Coder`) route to configured subscriptions only.
  - *(Exception: ordinary DSH child tasks spawned by a normal user chat can inherit a paid route or use paid fallback when **`Official Balance` / `官方余额`** is explicitly enabled. Leave the switch off to prevent this.)*
- **Command Code cash-only guard (`quota-adapters/readers.mjs`)**: If a Command Code account has no active monthly plan (nor free credits) and only purchased top-up credits, the quota reader flags `cashOnly` and treats the account as exhausted so cash top-ups are never spent as subscription quota.
- **Unrecognized custom hosts & SSRF guard (`profiles/builtin.ts`, `channels.ts`)**: Only the 3 built-in subscription profiles (OpenCode Go, Ollama Cloud, Qwen Token Plan Global/CN) and recognized custom quota-aware hosts (Command Code, Synthetic) can join subscription pooling. Unrecognized custom OpenAI-compatible providers stay classified as metered (`payg`) and excluded from automatic routing, fallback, and keep-warm. Custom endpoints reject plaintext `http://`, loopback, private-network, and cloud-metadata addresses.
- **Provider billing boundary**: DSH Smart Flash cannot control third-party provider billing rules. To stay strictly within subscription allowances, disable overage billing and automatic top-ups at each provider; actual charges always follow provider statements.

### 4. Zero Project Telemetry & Automatic Secret Redaction in Logs and Diagnostics

- **No telemetry**: DSH Smart Flash sends no analytics or usage telemetry to the project. DSH sends model requests and context only to the chosen provider; key checks and quota refreshes contact only configured providers. Automatic routing can change which enabled provider receives context—enable only providers you trust.
- **Automatic credential & pattern scrubbing (`hide-keys.ts`, `secret-shape.ts`)**: DSH Smart Flash collects active keys for managed providers (across both `llm-pi-ai` and standalone provider rows, refreshing dynamically on credential or settings updates) and strips both exact known keys and recognizable secret shapes—including `Bearer` tokens, `sk-`, `oc_sk_`, `syn_`, `cmd_`, `oc_`, `AIza`, JWT, Ollama hex keys, `Authorization` / `x-api-key` headers, URL credentials, and high-entropy tokens—from upstream errors, panel diagnostics, and run logs.
- **Redacted, bounded local run log (`run-log.ts`)**: Records only timestamps, request purpose, sanitized account labels, route, closed failure codes, token counts, and an irreversible SHA-256 session hash. Prompts, answers, tool arguments, API keys, URLs, IP addresses, and local file paths are excluded or redacted. Logs rotate automatically at **14 days or 64 MiB total**, whichever limit is reached first.

---

## Request Billing Matrix

| Request Type | Can DSH Smart Flash use `Official Balance` / `官方余额`? |
| --- | --- |
| Flash 1214 in an ordinary DSH conversation | Only when **`Official Balance` / `官方余额`** is explicitly enabled. Auto mode prefers available subscriptions; selecting **`Official` / `官方`** directly can incur charges immediately. |
| Ordinary DSH child tasks | May inherit a paid route or use paid fallback when **`Official Balance` / `官方余额`** is explicitly enabled. Leave the switch off to prevent this. |
| T3 work sessions, bridge-marked requests, and their child tasks | **Never.** Structurally locked to subscriptions (`officialBalanceServesT3: false`) even when `Official Balance` / `官方余额` is enabled. |
| DSH Smart Flash auxiliary requests (titles, compaction) | **Never.** Restricted to subscriptions only. |
| `Auto cache keep-warm` / `全会话自动缓存保温` | **Never.** Subscription-only (`AsyncLocalStorage` gate); resends context (`maxTokens: 1`) to a subscription provider and uses subscription quota. |
| Extra subscription multi-model entries (`GLM 5.2`, `Kimi K3`, `Qwen4 Coder`) | **Never.** Subscription-only pooling; never uses Official Balance. |
| Command Code accounts with purchased top-up credits only (`cashOnly`) | **Blocked from subscription pooling.** Treated as exhausted without an active monthly plan or free credits. |
| Unrecognized custom providers | **Classified as metered (`payg`) and isolated.** Excluded from automatic routing, fallback, and keep-warm. |

> **DSH 0.4 users:** After disabling or removing DSH Smart Flash, check **`Settings → Models → Auxiliary model`** (**设置 → 模型 → 辅助模型**). DSH defaults may resume using your signed-in DeepSeek balance for titles, timelines, or translations. Any separately selected DSH model outside DSH Smart Flash follows its own billing settings.

---

## Data Flow, Storage & Retention

| Data | Storage and controls |
| --- | --- |
| API keys | Managed by DSH under **`Settings → Models`** (**设置 → 模型**). Removing a route or uninstalling DSH Smart Flash leaves DSH credentials in place. Revoke compromised keys directly with the provider. |
| Provider errors & diagnostics | DSH Smart Flash masks known provider keys and recognizable secret patterns (headers, URL credentials, vendor prefixes, high-entropy strings) before displaying errors or writing logs. |
| Local run log | Stored under `state/smart-flash-subscriptions/logs/` in the DSH data directory (`run-YYYY-MM-DD.jsonl`). Keeps timestamps, purpose, sanitized labels, route, closed codes, token counts, and a hashed session tag; excludes prompts, answers, tool arguments, keys, URLs, and local paths. Rotates at **14 days or 64 MiB total**, whichever comes first. |
| Durable paid-step WAL | Stored as `paid-steps.jsonl` under `state/smart-flash-subscriptions/` in the DSH data directory. Stores only `(sessionId, stepKey)` operation marks and timestamps—no prompts or credentials. |
| Local plugin settings | Stored under `state/smart-flash-subscriptions/` (and `state/smart-flash-v2/` for cache keep-warm preferences) in the DSH data directory. These two directories can survive uninstallation. |

The panel's recent-request list clears on DSH restart. The retention limits above apply to DSH Smart Flash run logs; DSH chat history and provider-side records follow their own retention policies. To erase plugin state, quit DSH completely and delete **only** the two plugin directories listed above (never delete the whole `.dsh` directory).

---

## Report a Vulnerability or Unexpected Charge

1. **Contain the issue.** Stop pending work, turn off **`Official Balance` / `官方余额`**, and inspect provider usage. Revoke any exposed credential. If needed, switch affected conversations back to another model and disable the plugin.
2. **Report privately.** In this repository, open **Security → Advisories → Report a vulnerability** if available. If private reporting is unavailable, open a public issue requesting a private channel and omit sensitive details.
3. **Include a minimal example.** Provide the DSH Smart Flash and DSH versions, operating system, request type, `Official Balance` / `官方余额` switch state, expected route, and observed result. Use invented account labels. For a billing issue, include the approximate time and time zone, and avoid repeating a charge to reproduce it.

Never post credentials, raw logs, conversation text, local paths, billing identifiers, or unredacted screenshots. Review diagnostic text before sharing it, especially account labels and custom provider errors.
