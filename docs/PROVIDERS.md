# Subscriptions and billing rules

**English** · [简体中文](./PROVIDERS.zh-CN.md) · [Back to the home page](../README.md)

Check how far your plan is supported first, then read the details below. Being able to read a plan's quota does not mean it can be used for chats. It must also be clear that it will not charge extra.

| Plan | Quota reading | DSH chats | Other coding tools |
| --- | :---: | :---: | :---: |
| OpenCode Go | ✅ | ✅ | ✅ after you confirm overage is off |
| Ollama Cloud | ✅ | ✅ | ✅ after you confirm overage is off |
| NanoGPT subscription | ✅ | ✅ when verified | ✅ when verified |
| Xiaomi MiMo CN Personal | ✅ | ✅ MiMo models | ✅ MiMo models |
| Command Code | ✅ | ✅ | — |
| Synthetic | ✅ | ✅ | — |
| StepFun Step Plan CN | ✅ | ✅ | ✅ |
| Chutes subscription | ✅ | ✅ when verified | ✅ when verified |
| MiniMax M (CN and Global) | ✅ | ✅ after you confirm | ✅ same confirmation |
| Tencent Cloud Token Plan Personal | — | ✅ after you confirm | ✅ same confirmation |
| Kimi Code (CN and Global) | ✅ | — | — |
| Qwen Token Plan, Bailian, Volcengine Ark, Baidu Qianfan | — | — | — |
| StepFun Step Plan Global | — | — | — |
| Xiaomi MiMo Singapore and Amsterdam | — | — | — |

A dash means it cannot be read, or the plan is recognised but not used for now. NanoGPT, Xiaomi MiMo, Synthetic, StepFun, Chutes, MiniMax and Tencent Cloud were built from the official docs and have not been checked with a real account yet. The GLM Coding Plan may only be used in listed tools and DSH is not one of them, so it is not included. Pay-as-you-go endpoints that are not listed here never take part in routing.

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

### Xiaomi MiMo CN Personal

- The plan simply stops when it is used up.
- It does not include Flash 1214. Select a MiMo model in the model menu.

### Command Code

A cancelled plan, or one with only top-up money left, is treated as used up, so your top-up is not touched. A plan that is set to cancel at the end of its period keeps working until then.

### Synthetic

Output is limited to 65,536 tokens per request. Weekly quota comes back gradually, 2% every 202 minutes.

### StepFun Step Plan CN

- Flash can use up to 10% of the monthly plan. At that point the account stops running Flash for the day and tries again the next day. Other models carry on.
- It stops when the plan's own credits are used up and does not move on to add-on packs. If a pack you bought expires before the plan does, though, StepFun takes from the pack first.
- Only keys from personal accounts are accepted. Enterprise keys can be postpaid and are refused.
- StepFun Global has no public way to read quota, so it is not used.

### Chutes subscription

- Four things must be true: the plan costs $10 a month or more, the prepaid balance is $0, invoice billing is off, and the key can read the account. If one is missing, the account is blocked and the reason is shown.
- If you top up later, it can take up to two minutes to notice.

### MiniMax M

- Off by default. Once the plan is used up, MiniMax goes on to deduct credit packs you bought, and the plugin cannot see whether that is off. Turn off automatic deduction in MiniMax settings, then tick the confirmation on the account's card under **Manage routes and accounts**.
- The confirmation is kept per account and survives a restart. A new key or provider needs a new one. Untick it and the account is no longer used, right away.
- Choose the right region. CN and Global keys are not interchangeable.

### Tencent Cloud Token Plan Personal

- Only the Personal edition of the general Token Plan in China is supported. Enterprise plans can bill for overage and use the same address and keys, so you confirm on the account's card that yours is Personal.
- Tencent Cloud has no way to read quota here. Check it in the Tencent Cloud console.

### Kimi Code

Quota reading only. Its API does not say whether extra usage is off, so it is not used for chats.

### Qwen, Bailian, Volcengine Ark and Baidu Qianfan

- **Qwen and Bailian Token Plans** may deduct purchased add-on packs automatically.
- **Bailian Coding Plan** stops when it is used up, but it may only be used in interactive coding tools and does not include Flash 1214.
- **Volcengine Ark Coding Plan** can switch the same key to postpaid billing once the plan runs out.
- **Baidu Qianfan Token Plan Personal** does not include Flash 1214, and its quota cannot be read.

For the first three, no API can settle these questions today, so they stay unused.

## How extra charges are avoided

Smart Flash sorts plans into five groups:

| Kind of plan | What happens | Which ones |
| --- | --- | --- |
| Stops when used up | Used directly | Xiaomi MiMo CN, StepFun CN |
| Can be checked on the spot | Used only when overage is confirmed off | NanoGPT, Chutes |
| May go over, but you can turn that off | Used for DSH chats. For other tools, you first confirm it is off | OpenCode Go, Ollama Cloud |
| May go over, and we cannot see whether that is off | Used only after you confirm on the account card. One confirmation covers DSH chats and other tools | MiniMax M, Tencent Cloud Personal |
| Cannot be checked | Not used, or quota reading only | Kimi Code, Qwen, Bailian, Ark |

For other coding tools there are a few more checks:

1. The quota reading must be less than 2 minutes old. Expired, failed or empty readings do not count. Tencent Cloud quota cannot be read, so your confirmation and its error replies decide.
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

Synthetic shows its terms only after signing in, and the MiniMax user agreement page did not open, so we have not checked those two.

## Peak hours

Some plans count double at peak times. The panel marks these hours, and new tasks avoid them when they can.

| Plan | Peak hours (UTC, Monday to Friday) |
| --- | --- |
| OpenCode Go, Command Code, StepFun, Tencent Cloud, DeepSeek official | 01:00–04:00 and 06:00–10:00 |
| Ollama Cloud | 12:00–18:00 |

DeepSeek's own peak hours exclude Chinese public holidays. Providers set these hours and may change them.

## Reference: endpoints and key formats

Plans you pick under ⚡ → **Add account** get their address filled in. If you enter one yourself in DSH under **Settings → Models**, it must match exactly. All of them use the OpenAI Chat compatible API.

| Plan | Address | Key starts with |
| --- | --- | --- |
| OpenCode Go | `https://opencode.ai/inference/go/openai/v1` | any |
| Ollama Cloud | `https://ollama.com/v1` | any |
| NanoGPT subscription | `https://api.nano-gpt.com/api/v1` | any |
| Xiaomi MiMo CN | `https://token-plan-cn.xiaomimimo.com/v1` | `tp-` |
| Command Code | `https://api.commandcode.ai/provider/v1` | any |
| Synthetic | `https://api.synthetic.new/v1` | any |
| StepFun CN | `https://api.stepfun.com/step_plan/v1` | any |
| Chutes subscription | `https://llm.chutes.ai/v1` | any |
| Tencent Cloud Personal | `https://tokenhub.tencentmaas.com/plan/v3` | `sk-tp-` |
| Kimi Code CN | `https://api.kimi.com/coding/v1` | `sk-kimi-` |
| Kimi Code Global | `https://api.kimi.ai/coding/v1` | `sk-kimi-` |
| MiniMax M CN | `https://api.minimax.cn/v1` | `sk-cp-` |
| MiniMax M Global | `https://api.minimax.io/v1` | `sk-cp-` |

To see whether a key can read its quota, open **Settings → Models** in DSH and click **Test Quota Read** on that provider's card. It checks quota only and sends no chat. The command line has the same check, see the [command-line reference](./CLI-REFERENCE.md#probe).
