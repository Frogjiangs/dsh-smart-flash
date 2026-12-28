# 支持的订阅和计费规则

[English](./PROVIDERS.md) · **简体中文** · [回到主页](../README.zh-CN.md)

先看你的套餐能用到哪一步，再看下面的细节。能读到余量，不等于能拿来跑对话：要先确认它不会另外扣钱。

| 套餐 | 看余量 | DSH 对话 | 其他编程工具 |
| --- | :---: | :---: | :---: |
| OpenCode Go | ✅ | ✅ | ✅ 要先确认超额扣费已关 |
| Ollama Cloud | ✅ | ✅ | ✅ 要先确认超额扣费已关 |
| NanoGPT 订阅 | ✅ | ✅ 核实后 | ✅ 核实后 |
| 小米 MiMo 中国区个人版 | ✅ | ✅ MiMo 模型 | ✅ MiMo 模型 |
| Command Code | ✅ | ✅ | — |
| Synthetic | ✅ | ✅ | — |
| 阶跃星辰 Step Plan 中国区 | ✅ | ✅ | ✅ |
| Chutes 订阅 | ✅ | ✅ 核实后 | ✅ 核实后 |
| MiniMax M（中国区、国际区） | ✅ | ✅ 你确认后 | ✅ 同一次确认 |
| 腾讯云 Token Plan 个人版 | — | ✅ 你确认后 | ✅ 同一次确认 |
| Kimi Code（中国区、国际区） | ✅ | — | — |
| 通义千问 Token Plan、百炼、火山方舟、百度千帆 | — | — | — |
| 阶跃星辰 Step Plan 国际区 | — | — | — |
| 小米 MiMo 新加坡、阿姆斯特丹 | — | — | — |

「—」表示查不到，或者能认出这份套餐但现在不用它。NanoGPT、小米 MiMo、Synthetic、阶跃星辰、Chutes、MiniMax 和腾讯云是照官方文档接的，还没用真账号验过。智谱 GLM Coding Plan 只允许在指定工具里用，DSH 不在名单里，所以没有加入。没列出来的按量计费接口也不会参与选路。

## 每家要注意什么

### OpenCode Go

- 新账号要在控制台 `Settings › Privacy › Regions` 选上 `Global`，才能用 Flash 1214。
- 额度有三道：5 小时、每周、每月，用完任何一道都得等。
- 要关的超额扣费开关叫 `Use balance`，在控制台的 Go 订阅页。它开着时，额度用完会改扣余额。Go Teams 默认是开着的。
- 几个 Go 账号共用一份缓存，换账号基本不影响。

### Ollama Cloud

- 套餐里的额度用美元算，先用套餐自带的，用完接着用你另外买的余额。官网没有写个人版的单独开关。
- 团队版可以开 `Auto-reload`（自动充值），在 [ollama.com/dashboard](https://ollama.com/dashboard) 查看和关掉。
- 给其他工具用时，套餐自带的额度至少要剩 1 美元。
- 各账号的缓存不相通，所以老对话会先等原账号。

### NanoGPT 订阅

每次都会核实：订阅有效，而且没有开超额扣费。核实不了，或者结果过期了，就不用它。

### 小米 MiMo 中国区个人版

- 套餐用完就停，不会另外扣费。
- 不提供 Flash 1214，只跑 MiMo 自己的模型，要在模型菜单里手动选。

### Command Code

套餐取消了，或者只剩充值余额时，都按额度用完处理，不会去动充值的钱。预约到期取消、但还在有效期内的，可以继续用。

### Synthetic

每次最多输出 65,536 token。每周的额度会慢慢恢复，每 202 分钟回 2%。

### 阶跃星辰 Step Plan 中国区

- Flash 每月最多用套餐总额度的 10%。用满后当天不再用这个账号跑 Flash，第二天再试，别的模型照常。
- 套餐自己的额度用完就停，不会去用加油包。不过你另买的加油包如果比套餐先到期，阶跃会先扣它。
- 只认个人账号的密钥。企业密钥可以后付费，会被拦住。
- 国际区没有公开查余量的接口，所以不用。

### Chutes 订阅

- 月费满 10 美元、预充余额是 0、没开后付费账单，而且密钥能读账户信息，四样都符合才用。缺一样就拦住，并写明原因。
- 如果中途充了值，最多两分钟后才会发现。

### MiniMax M

- 默认不用。套餐额度用完后，MiniMax 会接着扣你买的积分包，这里查不到有没有关掉。先到 MiniMax 后台关掉自动扣除，再到「管理线路和账号」，在它的账号卡片里打勾确认。
- 确认按账号记，重启后仍有效。换密钥或服务商要重新确认，取消打勾马上停用。
- 要选对地区，中国区和国际区的密钥不能混用。

### 腾讯云 Token Plan 个人版

- 只支持中国区通用 Token Plan 的个人版。企业版可以开超额按量付费，地址和密钥都一样，分不出来，所以要你在账号卡片里确认是个人版。
- 它没有查余量的接口，剩多少请到腾讯云控制台看。

### Kimi Code

只看余量。它的接口没有说明额外用量是不是关着，所以不拿来跑对话。

### 通义千问、百炼、火山方舟和百度千帆

- **通义千问和百炼 Token Plan** 可能自动扣已购的加油包。
- **百炼 Coding Plan** 用完即停，但只允许在交互式编程工具里用，也不含 Flash 1214。
- **火山方舟 Coding Plan** 用完后，同一把密钥可能转为后付费。
- **百度千帆 Token Plan 个人版** 不含 Flash 1214，也查不到余量。

前三家现在都没有接口能查清楚，所以先不用。

## 怎么保证不会多扣钱

Smart Flash 按套餐的性质，把它们分成五类：

| 性质 | 怎么处理 | 有哪些 |
| --- | --- | --- |
| 用完就停 | 直接可用 | 小米 MiMo 中国区、阶跃星辰中国区 |
| 能当场查清楚 | 查到「没开超额」才用 | NanoGPT、Chutes |
| 可能超额，但能自己关 | DSH 对话可用。给其他工具用之前，要你确认已经关掉 | OpenCode Go、Ollama Cloud |
| 可能超额，查不到关没关 | 你在账号卡片里确认后才用。确认一次，DSH 对话和其他工具都算数 | MiniMax M、腾讯云个人版 |
| 查不清楚 | 不用，或只看余量 | Kimi Code、千问、百炼、方舟 |

给其他工具用时，还会多查几件事：

1. 余量读数必须是 2 分钟以内的，过期、读失败或用完都不行。腾讯云查不到余量，只看你的确认和它返回的报错。
2. 你的同意按账号算。新加、重新启用或换过密钥的账号，要单独确认，确认前不会用它。停用一个账号，只停这一个，其他的照常。重开 DSH 后，同意仍然有效。
3. 发出前再核对一遍账号、密钥和余量。一次放行只发一次，不会自动重发，也不跟随跳转。

> [!NOTE]
> 这些检查管得住 Smart Flash，管不住服务商。超额扣费和自动充值的开关在服务商网站上，请在那边关掉。最后以服务商的账单为准。

## 哪些请求能用 DeepSeek 官方余额

| 请求 | 能不能用 |
| --- | --- |
| DSH 里的普通对话和它的子任务 | 你打开以后才行，发送前输入框会亮出「官方」 |
| 其他编程工具、Harness Bridge、别的软件（如 T3 Code）派来的任务 | 不行 |
| 起标题等辅助请求、缓存保温、额外添加的模型 | 不行 |

官方余额和本机网关是两个独立的开关，关掉一个不会影响另一个。

## 同一家开多个账号

Smart Flash 主要是把**不同服务商**的订阅合在一起。在同一家开几个账号之前，请先看它的条款。下面是 2026 年 12 月 28 日看到的内容，以官网现在的版本为准：

| 服务商 | 条款怎么说 |
| --- | --- |
| [OpenCode](https://opencode.ai/legal/terms-of-service) | 不许用多个账号绕开用量限制。违反的话可能停用，剩余余额可能不退 |
| [NanoGPT](https://nano-gpt.com/legal/terms-of-service) | 一人一个账号。用多个账号绕开限制或多拿订阅，可能停用所有相关账号 |
| [Command Code](https://commandcode.ai/terms) | 一人只能有一个账号。多开可能被永久封禁 |
| [Ollama](https://ollama.com/terms) | 不许用多个账号绕开限制 |
| [Chutes](https://chutes.ai/terms/) | 不许用多个账号或多份订阅绕开限制，不得共享账号或密钥。订阅只供直接交互和少量 API 调用 |
| [阶跃星辰](https://platform.stepfun.com/docs/zh/agreement/step-plan) | 套餐只限本账户自用。不得用脚本、代理、令牌轮换或批量注册绕过限额 |
| [腾讯云](https://cloud.tencent.com/document/product/1823/130060) | 只限订阅人本人在 AI 工具里用，严禁账号共享。禁止用于自动化脚本、应用后端或非交互式批量调用 |

Synthetic 的条款要登录才能看，MiniMax 的用户协议页打不开，这两家我们没有核对。

## 高峰时段

有些套餐在高峰时段按双倍计量。面板上会标出来，新任务会尽量避开。

| 套餐 | 高峰时段（UTC，周一到周五） | 换成北京时间 |
| --- | --- | --- |
| OpenCode Go、Command Code、阶跃星辰、腾讯云、DeepSeek 官方 | 01:00–04:00、06:00–10:00 | 09:00–12:00、14:00–18:00 |
| Ollama Cloud | 12:00–18:00 | 20:00–次日 02:00 |

DeepSeek 官方的高峰不含中国法定节假日。时段由服务商决定，可能会调整。

## 参考：地址和密钥格式

从 ⚡ →「加账号」里选的套餐，地址会自动填好。自己在 DSH「设置 → 模型」里填时，要和下面完全一致，都用 OpenAI Chat 兼容接口。

| 套餐 | 地址 | 密钥开头 |
| --- | --- | --- |
| OpenCode Go | `https://opencode.ai/inference/go/openai/v1` | 不限 |
| Ollama Cloud | `https://ollama.com/v1` | 不限 |
| NanoGPT 订阅 | `https://api.nano-gpt.com/api/v1` | 不限 |
| 小米 MiMo 中国区 | `https://token-plan-cn.xiaomimimo.com/v1` | `tp-` |
| Command Code | `https://api.commandcode.ai/provider/v1` | 不限 |
| Synthetic | `https://api.synthetic.new/v1` | 不限 |
| 阶跃星辰中国区 | `https://api.stepfun.com/step_plan/v1` | 不限 |
| Chutes 订阅 | `https://llm.chutes.ai/v1` | 不限 |
| 腾讯云个人版 | `https://tokenhub.tencentmaas.com/plan/v3` | `sk-tp-` |
| Kimi Code 中国区 | `https://api.kimi.com/coding/v1` | `sk-kimi-` |
| Kimi Code 国际区 | `https://api.kimi.ai/coding/v1` | `sk-kimi-` |
| MiniMax M 中国区 | `https://api.minimax.cn/v1` | `sk-cp-` |
| MiniMax M 国际区 | `https://api.minimax.io/v1` | `sk-cp-` |

想先试试密钥能不能读到余量，到 DSH「设置 → 模型」，在那家的卡片上点「测试额度读取」。它只查余量，不发对话。命令行里也有同样的功能，见[命令行参考](./CLI-REFERENCE.zh-CN.md#probe)。
