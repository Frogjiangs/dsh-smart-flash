# Subscriptions and billing rules

**English** · [简体中文](./PROVIDERS.zh-CN.md) · [Back to the home page](../README.md)

Find your plan and region below. Quota checks, DSH chats and other tools have separate requirements. Even when a quota reading is available, check your overage settings in the provider console.

| Plan | Quota reading | DSH chats | Other coding tools |
| --- | :---: | :---: | :---: |
| OpenCode Go | ✅ | ✅ | ✅ after you confirm overage is off |
| Ollama Cloud | ✅ | ✅ | ✅ after you confirm overage is off |
| NanoGPT subscription | ✅ | ✅ when verified | ✅ when verified |
| Xiaomi MiMo Personal (CN) | ✅ | ✅ MiMo models | ✅ MiMo models |
| Xiaomi MiMo Personal (SGP / AMS) | Unverified | MiMo models with available quota confirmed | Same check |
| Command Code (GOAT+) | ✅ | ✅ | — |
| Synthetic | ✅ | ✅ | — |
| StepFun Step Plan CN | ✅ | ✅ | ✅ |
| Chutes subscription | ✅ | ✅ when verified | ✅ when verified |
| Venice.ai (Pro Plus / Max / DIEM) | ✅ | ✅ when verified | ✅ when verified |
| MiniMax M (CN and Global) | ✅ | ✅ after you confirm | ✅ same confirmation |
| Tencent Cloud Token Plan Personal | — | ✅ after you confirm | ✅ same confirmation |
| Alibaba Bailian / Qwen Token Plan Personal (CN and Global) | — | ✅ after you confirm | ✅ same confirmation |
| Baidu Qianfan Token Plan Personal | — | Select a model after confirming | Same confirmation, select a model |
| ZenMux Builder Plan | Optional management key | ✅ after you confirm | ✅ same confirmation |
| Kimi Code (CN and Global) | ✅ | — | — |
| Qwen / Bailian Team, Bailian Coding | — | — | — |
| Volcengine Ark Coding Plan | — | — | — |
| Volcengine Ark Agent Plan | — | — | — |
| StepFun Step Plan Global | Account type only | ✅ prepaid + confirmation | ✅ same checks |

A dash means it cannot be read, or the plan is recognised but not used for now. NanoGPT, Xiaomi MiMo (CN/SGP/AMS), Synthetic, StepFun, Chutes, Venice.ai, MiniMax, Tencent Cloud, Alibaba Bailian Personal, Baidu Qianfan Personal and ZenMux are based on the references bundled with this release. These plans have yet to be tested with live accounts. The GLM Coding Plan may only be used in listed tools and DSH is not one of them, so it is not included. Pay-as-you-go endpoints that are not listed here never take part in routing.

## Notes for each provider

### OpenCode Go

- New accounts must select `Global` under `Settings › Privacy › Regions` in the console before they can use Flash 1214.
- There are three limits: 5 hours, weekly and monthly. Reaching any of them means waiting.
- The overage switch is `Use balance`, on the Go subscription page of the console. While it is on, usage beyond the plan is charged to your balance. It starts on for Go Teams.
- Go accounts share one cache, so moving between them makes little difference.

### Ollama Cloud

- Plan quota is counted in US dollars. Included credit is used first, then credit you bought. Its site names no separate switch for personal plans.
- Team plans can turn on `Auto-reload`, which buys credit automatically. Check it at [ollama.com/dashboard](https://ollama.com/dashboard).
- For other coding tools, at least $1 of included credit must be left.
- Accounts do not share a cache, so an existing chat waits for its own account first.

### NanoGPT subscription

Every use is checked: the subscription must be active and overage must be off. If that cannot be confirmed, or the check has expired, the account is not used.

### Xiaomi MiMo Personal (CN, SGP and AMS)

- In China, only plan quota is used. Requests stop when it runs out.
- Only personal `tp-` keys are accepted (`ttp-` team keys, `sk-` keys and the pay-as-you-go domain `api.xiaomimimo.com` are rejected).
- It does not include Flash 1214. Select a MiMo V2.6 model (supports images) in the model menu. Bare built-in MiMo Personal accounts in DSH inherit DSH's installed MiMo model catalog read-only without editing your settings, and fail closed with a notice if the catalog cannot be read.
- For Singapore (SGP) and Amsterdam (AMS), Smart Flash tries `/v1/platform/token_plan`. The available instructions cover China only. Both the quota check and billing after exhaustion are unverified overseas. Smart Flash skips the account unless it can confirm available quota. Check the terms in your regional console before use.

### Command Code

- Go ($1) does not support the Provider API (`403 upgrade_required`); GOAT ($10) or higher is required.
- Requests require a Session ID (`CommandCode-Session-Id`), which Smart Flash forwards automatically.
- Turn off `Auto reload` in the console and keep purchased balance at $0. A cancelled plan, or one with only top-up money left, is treated as used up, so your top-up is not touched.
- Preferred Flash model ID is `deepseek/deepseek-v4.1-flash` (older `deepseek/deepseek-v4.1-flash-1214` stays compatible).

### Synthetic

Output is limited to 65,536 tokens per request. Weekly quota comes back gradually, 2% every 202 minutes.

### StepFun Step Plan CN

- Flash can use up to 10% of the monthly plan. At that point the account stops running Flash for the day and tries again the next day. Other models carry on.
- It stops when the plan's own credits are used up and does not move on to add-on packs. If a pack you bought expires before the plan does, though, StepFun takes from the pack first.
- Each key needs a valid personal plan with credits left. Enterprise accounts may be postpaid, so they are blocked. If a check fails, the plan expires or the reading is over two minutes old, requests pause until a new check confirms usable credits.

### StepFun Step Plan Global

- Use `https://api.stepfun.ai/step_plan/v1` for chat. The pay-as-you-go base `https://api.stepfun.ai/v1` is rejected.
- Smart Flash checks `GET https://api.stepfun.ai/v1/accounts` for a prepaid account and requires confirmation on each account card. A postpaid, missing, failed or expired check blocks chat, cache warming and gateway requests. Disabling the plugin does not restore this plan as the default.
- The check cannot show plan credits or add-on packs. Packs that expire first may be charged first. Flash has the same 10% monthly cap as in China. Hitting it pauses only Flash. `step-5` output is limited to 65,536 tokens. We have not tested this with a live Global account.

### Chutes subscription

- Four things must be true: the plan costs $10 a month or more, the prepaid balance is $0, invoice billing is off, and the key can read the account. If one is missing, the account is blocked and the reason is shown.
- If you top up later, it can take up to two minutes to notice.

### Venice.ai (Pro Plus / Max / DIEM)

- Reads `GET /api/v1/api_keys/rate_limits` with a normal inference key. Supports `deepseek-v4-1-flash-1214` (vision, 1M context, 262K output, zero data retention) and other vision models in the plan.
- Admitted only when `accessPermitted` is true, the key is not expired, **prepaid `balances.USD` is exactly `0`**, neither `BUNDLED_CREDITS` nor `DIEM` is negative, `BUNDLED_CREDITS + DIEM` is at least `$1`, and `nextEpochBegins` is a valid future timestamp. Any positive USD balance (`USD > 0`), negative debt (`USD < 0`), missing USD/reset field, or negative balance is blocked immediately so prepaid USD is never touched.
- Not yet tested with a live paid account.

### MiniMax M

- Off by default. Once the plan is used up, MiniMax goes on to deduct credit packs you bought, and the plugin cannot see whether that is off. Turn off automatic deduction in MiniMax settings, then tick the confirmation on the account's card under **Manage routes and accounts**.
- The confirmation is kept per account and survives a restart. A new key or provider needs a new one. Untick it and the account is no longer used, right away.
- Choose the right region. CN and Global keys are not interchangeable.
- `DeepSeek-Flash` supports vision input, follows standard DeepSeek peak hours, and is capped to `response_format: text`, `tool_choice: auto` and no `parallel_tool_calls` in the gateway.

### Tencent Cloud Token Plan Personal

- Only the Personal edition of the general Token Plan in China is supported. Enterprise plans can bill for overage and use the same address and keys, so you confirm on the account's card that yours is Personal.
- Tencent Cloud has no way to read quota here. Check it in the Tencent Cloud console.

### Alibaba Bailian / Qwen Token Plan Personal (CN and Global)

- Only `sk-sp-` keys and the dedicated Token Plan URLs are accepted (`dashscope.aliyuncs.com` and `coding*` URLs are rejected). Supports `deepseek-v4.1-flash-1214` with vision and standard DeepSeek peak hours. Bare built-in Bailian Personal accounts in DSH inherit DSH's installed model catalog read-only (including `deepseek-v4.1-flash-1017`, not `1214`) without editing your settings, and fail closed with a notice if the catalog cannot be read.
- Never falls back to pay-as-you-go (`429 insufficient_quota` stops the account), but purchased add-on packs auto-deduct with no toggle, and Personal shares URLs with Team plans. Confirm each account as Personal under **Manage routes and accounts** before use.
- Quota cannot be read with a `sk-sp-` key; check the Bailian / Model Studio console. Team Token Plans and Bailian Coding Plan stay disabled. Not yet tested with a live account.

### Baidu Qianfan Token Plan Personal

- Only the Personal endpoint (`/v2/tokenplan/personal`) is accepted. Enterprise (`/v2/tokenplan/team`) and pay-as-you-go (`/v2`) addresses are rejected. Check quota, add-ons and overage terms under **My Subscriptions** in Qianfan, then confirm each account under **Manage routes and accounts**. No live account test yet.
- Our references confirm Flash 1017. Support for 1214 is unverified. New accounts start with `deepseek-v4.1-flash-1017`. Upgrades preserve your configuration. If you configured only 1214 and your plan includes 1017, add the model above in DSH **Settings → Models** and select it manually. A 1214 request never goes to Qianfan or automatically switches to 1017.

### ZenMux Builder Plan

- Chat accepts only `sk-ss-v1-` subscription keys. Pay-as-you-go (`sk-ai-v1-`) and management (`sk-mg-v1-`) keys are rejected for chat. Supports `deepseek/deepseek-v4.1-flash` (vision) and classifies `402 quote_exceeded` and `404 model_not_available`.
- Turn off **Extra Usage (Automatic overage switching)** at `zenmux.ai/platform/subscription`, then confirm each account under **Manage routes and accounts** before use. Even a management key cannot verify this switch.
- For optional 5-hour and 7-day usage, create a management key (`sk-mg-v1-`) at `zenmux.ai/platform/management` on the same account. Set, replace or clear it on the account card. DSH stores it separately from the chat key. Without it, confirmed accounts rely on upstream errors.
- With a management key, either empty window, a suspended account, HTTP 422 or a failed read pauses routing. For a read-only CLI check, set `ZENMUX_MANAGEMENT_KEY` and run `smart-flash probe zenmux`, or select another variable with `--key-env NAME`. We have not tested this with a live account.

### Kimi Code

Quota reading only. Its API does not say whether extra usage is off, so it is not used for chats.

### Qwen / Bailian Team, Bailian Coding and Volcengine Ark

- **Qwen and Bailian Team Token Plans** stay disabled (select Personal instead if you have a Personal plan).
- **Bailian Coding Plan** stops when it is used up, but it may only be used in interactive coding tools and does not include Flash 1214.
- **Volcengine Ark Coding Plan (`/api/coding/v3`)** is reported to pause at the limit. Overage terms remain unverified and Smart Flash cannot read its quota. It is listed for reference only.
- **Volcengine Ark Agent Plan (`/api/plan/v3`)** pauses at the limit by default. If you enable postpaid overage in the console, the same key can incur charges. Smart Flash cannot see that setting and quota checks require IAM credentials. Chats skip this plan.

## How Smart Flash checks for overage charges

Some checks run automatically. Others require you to review the plan in the provider console.

| Kind of plan | What happens | Which ones |
| --- | --- | --- |
| Stops at the limit | No additional confirmation needed | Xiaomi MiMo CN, StepFun CN |
| Overseas terms unverified | Check billing in the console. Smart Flash only checks for available quota | Xiaomi MiMo SGP / AMS |
| Can be checked on the spot | Used only when overage is confirmed off | NanoGPT, Chutes, Venice.ai |
| May go over, but you can turn that off | Used for DSH chats. For other tools, you first confirm it is off | OpenCode Go, Ollama Cloud |
| May go over, and we cannot see whether that is off | Used only after you confirm on the account card. One confirmation covers DSH chats and other tools | MiniMax M, Tencent Cloud Personal, Bailian Personal, Baidu Qianfan Personal, ZenMux Builder, StepFun Global |
| Cannot be checked | Not used, or quota reading only | Kimi Code, Qwen/Bailian Team, Bailian Coding, Volcengine Ark Coding/Agent |

For other coding tools there are a few more checks:

1. The quota reading must be less than 2 minutes old. Expired, failed or empty readings do not count. Unmetered 4-tier plans (Tencent Cloud, Bailian Personal, Baidu Qianfan Personal, ZenMux Builder without a management key) rely on your per-account confirmation and upstream error replies.
2. You allow accounts one by one. An account that is new, re-enabled or has a new key needs its own confirmation and is not used before that. Disabling one account stops only that one. Your permission is kept when DSH restarts.
3. Account, key and quota are checked again right before sending. One approval sends one request. It is not resent automatically and does not follow redirects.

> [!NOTE]
> These checks control Smart Flash, not the provider. The switches for overage and auto top-up are on the provider's site, so turn them off there. The provider's bill is always the final word.

## Who can use DeepSeek Official Balance

| Request | Allowed |
| --- | --- |
| Normal DSH chats and their subtasks | Only after you turn it on. The composer shows **Official** before you send |
| Other coding tools, Harness Bridge, tasks sent in by other apps such as T3 Code | No |
| Helper requests such as titles, cache warming, extra models | No |

Official Balance and the local gateway are separate switches. Turning one off does not affect the other.

## Several accounts from one provider

Two names for the same key do not give you extra slots. If a saved DSH account uses the same key reference and model, open the existing entry. Routes for different models can share a key. Once Smart Flash identifies a shared key, the routes share a cooldown and use the lower concurrency limit. Each account keeps its own settings.

Smart Flash is mainly for combining plans from **different providers**. Before you use several accounts from one provider, read its terms. This is what they said on December 28, 2026. The provider's current page always wins:

| Provider | What the terms say |
| --- | --- |
| [OpenCode](https://opencode.ai/legal/terms-of-service) | No multiple accounts to get around usage limits. Accounts that do may be closed, and remaining balance may not be refunded |
| [NanoGPT](https://nano-gpt.com/legal/terms-of-service) | One account per person. Using several to get around limits or hold more subscriptions can suspend all of them |
| [Command Code](https://commandcode.ai/terms) | Only one account per person. Having more can lead to a permanent ban |
| [Ollama](https://ollama.com/terms) | No multiple accounts to get around restrictions |
| [Chutes](https://chutes.ai/terms/) | No multiple accounts or subscriptions to get around limits, and no sharing accounts or keys. Subscriptions are for direct, interactive use and low-volume API use |
| [StepFun](https://platform.stepfun.com/docs/zh/agreement/step-plan) | For the subscribing account only. No scripts, proxies, token rotation or bulk sign-ups to get around limits |
| [Tencent Cloud](https://cloud.tencent.com/document/product/1823/130060) | For the subscriber in AI tools only. No account sharing, automation scripts, app backends or non-interactive batch calls |
| [Venice.ai](https://venice.ai/legal/tos) | Allows personal and third-party API use with zero data retention (no training); no abusing or bypassing limits; bundled credits are non-refundable |
| [Xiaomi MiMo](https://mimo.mi.com/docs/en/price/token-plan) | Coding tools and development assistance only; no automated non-coding scripts or app backends |
| [Alibaba Bailian](https://bailian.console.aliyun.com/cn-beijing/subscription/token-plan/personal) | Supported in DeepSeek Harness and coding tools; personal plans must not be redistributed or used as an unauthorized backend |
| [Baidu Qianfan](https://console.bce.baidu.com/qianfan/) | Personal plan is for interactive use in compatible AI tools only; no automation scripts, app backends or non-interactive batch calls |
| [ZenMux](https://zenmux.ai/docs/terms-of-service.html) | Personal development, learning and non-commercial use only; no production, commercial products, multi-account pooling or account sharing |

Synthetic shows its terms only after signing in, and the MiniMax user agreement page did not open, so we have not checked those two.

## Peak hours

The panel uses the system clock and the schedule bundled for each plan. It shows the next change in local time. New tasks try to avoid double rates. The table covers common DeepSeek models. Check the plan card when changing models or regions.

With **Auto** selected, the open panel refreshes the next route when the rate period changes. While it shows **Updating the next route** or **Cannot read the next route**, the previous prediction is hidden. The next successful check restores the preview. Replies in progress continue, and you can still review past requests in **This chat**.

Each release includes plan details and their individual verification dates. The panel does not fetch prices on demand. It can show a verified multiplier even when a unit price is missing or out of date. In that case it skips the conversion. A monthly fee, plan allowance and usage charge are separate amounts. Unavailable usage does not mean zero. Check the provider’s bill for actual charges.

| Plan | Peak hours (UTC, Monday to Friday) |
| --- | --- |
| OpenCode Go, Command Code, StepFun, MiniMax, Tencent Cloud, Bailian Personal, DeepSeek official | 01:00–04:00 and 06:00–10:00 |
| Ollama Cloud | 12:00–18:00 |

Chinese public holiday exceptions apply to DeepSeek’s own service and the documented DeepSeek models on StepFun, MiniMax Global and eligible Bailian or Qwen plans. Step 5 has separate rules, and older StepFun China plans may differ. The panel identifies estimates or missing information for uncertain holiday and regional exceptions.

**Estimate your own usage.** Expand **Subscription chat** under **Recent requests** and enter a plan allowance. Smart Flash computes separate results for OpenCode Go’s `deepseek-v4.1-flash` and Ollama Cloud’s `deepseek-v4.1-flash:1214`. The rates below were checked on December 15, 2026 for Go and December 28, 2026 for Ollama Cloud. Amounts are in US dollars of allowance per million tokens.

| Period | Uncached input | Cache read | Output |
| --- | ---: | ---: | ---: |
| Off-peak | 0.15 | 0.003 | 0.60 |
| Peak | 0.30 | 0.006 | 1.20 |

Input totals already include cache reads. [See a worked example](./INSTALL.md#estimate-tokens-for-a-plan-allowance). Rates and schedules ship with each version. Check your provider’s records for actual usage.

## Reference: endpoints and key formats

Plans you pick under ⚡ → **Add account** get their address filled in. If you enter one yourself in DSH under **Settings → Models**, it must match exactly. All of them use the OpenAI Chat compatible API.

| Plan | Address | Key starts with |
| --- | --- | --- |
| OpenCode Go | `https://opencode.ai/inference/go/openai/v1` | any |
| Ollama Cloud | `https://ollama.com/v1` | any |
| NanoGPT subscription | `https://api.nano-gpt.com/api/v1` | any |
| Xiaomi MiMo CN | `https://token-plan-cn.xiaomimimo.com/v1` | `tp-` |
| Xiaomi MiMo SGP | `https://token-plan-sgp.xiaomimimo.com/v1` | `tp-` |
| Xiaomi MiMo AMS | `https://token-plan-ams.xiaomimimo.com/v1` | `tp-` |
| Command Code | `https://api.commandcode.ai/provider/v1` | any |
| Synthetic | `https://api.synthetic.new/v1` | any |
| StepFun CN | `https://api.stepfun.com/step_plan/v1` | any |
| StepFun Global | `https://api.stepfun.ai/step_plan/v1` | any (prepaid accounts only) |
| Chutes subscription | `https://llm.chutes.ai/v1` | any |
| Venice.ai subscription | `https://api.venice.ai/api/v1` | any |
| Tencent Cloud Personal | `https://tokenhub.tencentmaas.com/plan/v3` | `sk-tp-` |
| Bailian Personal CN | `https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1` | `sk-sp-` |
| Bailian Personal Global | `https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1` | `sk-sp-` |
| Baidu Qianfan Personal | `https://qianfan.baidubce.com/v2/tokenplan/personal` | any |
| ZenMux Builder Plan | `https://zenmux.ai/api/v1` | `sk-ss-v1-` |
| Kimi Code CN | `https://api.kimi.com/coding/v1` | `sk-kimi-` |
| Kimi Code Global | `https://api.kimi.ai/coding/v1` | `sk-kimi-` |
| MiniMax M CN | `https://api.minimax.cn/v1` | `sk-cp-` |
| MiniMax M Global | `https://api.minimax.io/v1` | `sk-cp-` |

To see whether a key can read its quota, open **Settings → Models** in DSH and click **Test Quota Read** on that provider's card. It checks quota only and sends no chat. The command line has the same check, see the [command-line reference](./CLI-REFERENCE.md#probe).
