# 支持的订阅和计费规则

[English](./PROVIDERS.md) · **简体中文** · [回到主页](../README.zh-CN.md)

先在表里找套餐和地区。查余量、在 DSH 里对话、给其他工具用，各有条件。查到余量也请核对控制台里的超额计费设置。

| 套餐 | 看余量 | DSH 对话 | 其他编程工具 |
| --- | :---: | :---: | :---: |
| OpenCode Go | ✅ | ✅ | ✅ 要先确认超额扣费已关 |
| Ollama Cloud | ✅ | ✅ | ✅ 要先确认超额扣费已关 |
| NanoGPT 订阅 | ✅ | ✅ 核实后 | ✅ 核实后 |
| 小米 MiMo 个人版（中国区） | ✅ | ✅ MiMo 模型 | ✅ MiMo 模型 |
| 小米 MiMo 个人版（新加坡、阿姆斯特丹） | 未核实 | 读到可用余量后可用 MiMo | 同样查验 |
| Command Code（GOAT 及以上） | ✅ | ✅ | — |
| Synthetic | ✅ | ✅ | — |
| 阶跃星辰 Step Plan 中国区 | ✅ | ✅ | ✅ |
| Chutes 订阅 | ✅ | ✅ 核实后 | ✅ 核实后 |
| Venice.ai 订阅（Pro Plus / Max / DIEM） | ✅ | ✅ 核实后 | ✅ 核实后 |
| MiniMax M（中国区、国际区） | ✅ | ✅ 你确认后 | ✅ 同一次确认 |
| 腾讯云 Token Plan 个人版 | — | ✅ 你确认后 | ✅ 同一次确认 |
| 阿里云百炼 / Qwen Token Plan 个人版（中国区、国际区） | — | ✅ 你确认后 | ✅ 同一次确认 |
| 百度千帆 Token Plan 个人版 | — | 确认后手选模型 | 同一次确认，需选模型 |
| ZenMux Builder Plan | 可选管理密钥 | ✅ 你确认后 | ✅ 同一次确认 |
| Kimi Code（中国区、国际区） | ✅ | — | — |
| 千问 / 百炼团队版、百炼 Coding | — | — | — |
| 火山方舟 Coding Plan | — | — | — |
| 火山方舟 Agent Plan | — | — | — |
| 阶跃星辰 Step Plan 国际区 | 只查账号类型 | ✅ 预付费且已确认 | ✅ 同样查验 |

「—」表示查不到，或者能认出这份套餐但现在不用它。NanoGPT、小米 MiMo（中国区/新加坡/阿姆斯特丹）、Synthetic、阶跃星辰、Chutes、Venice.ai、MiniMax、腾讯云、阿里云百炼个人版、百度千帆个人版和 ZenMux 的接入依据是随版本整理的资料，还没用真账号验过。智谱 GLM Coding Plan 只允许在指定工具里用，DSH 不在名单里，所以没有加入。没列出来的按量计费接口也不会参与选路。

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

### 小米 MiMo 个人版（中国区、新加坡、阿姆斯特丹）

- 中国区只扣套餐额度，用完就停。
- 只收 `tp-` 开头的个人版密钥，拒收 `ttp-` 团队密钥、`sk-` 按量密钥和按量域 `api.xiaomimimo.com`。
- 不提供 Flash 1214，只跑 MiMo V2.6 模型（支持图片），要在模型菜单里手动选。在 DSH 自带入口里只填密钥的个人版账号会自动只读继承本机 DSH 的内置 MiMo 型号目录，不改写用户配置；目录读不到时安全停用并给出说明。
- 新加坡（SGP）和阿姆斯特丹（AMS）尝试用 `/v1/platform/token_plan` 查余量。现有说明只写了中国区，海外接口和用完后的计费规则都还没核实。查不到可用余量就不会发消息。使用前请在当地控制台核对扣费规则。

### Command Code

- Go 套餐（$1）不支持 Provider API（会返回 `403 upgrade_required`），需要 GOAT（$10）及以上套餐。
- 请求必须携带 Session ID（`CommandCode-Session-Id`），Smart Flash 会自动透传。
- 请在控制台关掉 `Auto reload`（自动充值），并保持无预充余额。套餐取消了，或者只剩充值余额时，都按额度用完处理，不会动充值的钱。
- 首选 Flash 模型 ID 为 `deepseek/deepseek-v4.1-flash`（继续兼容旧 ID `deepseek/deepseek-v4.1-flash-1214`）。

### Synthetic

每次最多输出 65,536 token。每周的额度会慢慢恢复，每 202 分钟回 2%。

### 阶跃星辰 Step Plan 中国区

- Flash 每月最多用套餐总额度的 10%。用满后当天不再用这个账号跑 Flash，第二天再试，别的模型照常。
- 套餐自己的额度用完就停，不会去用加油包。不过你另买的加油包如果比套餐先到期，阶跃会先扣它。
- 每把密钥都要先查到有效的个人套餐和剩余额度。企业账号可能后付费，不能使用。查量失败、套餐到期或读数超过两分钟，就会停发，直到重新查到可用额度。

### 阶跃星辰 Step Plan 国际区

- 对话只用 `https://api.stepfun.ai/step_plan/v1`，拒绝按量地址 `https://api.stepfun.ai/v1`。
- Smart Flash 通过 `GET https://api.stepfun.ai/v1/accounts` 核实预付费账号，还需要你在账号卡片逐号确认。后付费、未查验、查验失败或结果过期时，对话、保温和网关都停用。停用插件时不会自动切回这个套餐。
- 接口查不到套餐余量和加油包。先到期的加油包可能先扣。Flash 每月限用套餐额度的 10%，用满只停 Flash。 `step-5` 最多输出 65,536 个 token。尚未用真实海外账号实测。

### Chutes 订阅

- 月费满 10 美元、预充余额是 0、没开后付费账单，而且密钥能读账户信息，四样都符合才用。缺一样就拦住，并写明原因。
- 如果中途充了值，最多两分钟后才会发现。

### Venice.ai 订阅（Pro Plus / Max / DIEM）

- 用普通推理密钥调 `GET /api/v1/api_keys/rate_limits` 查余量。支持 `deepseek-v4-1-flash-1214`（看图、1M 上下文、262K 输出、零数据留存）及套餐内其他视觉模型。
- 必须同时满足 `accessPermitted === true`、密钥未过期、**预充 `balances.USD === 0`**、`BUNDLED_CREDITS` 与 `DIEM` 均不为负且合计至少 `$1`，并且 `nextEpochBegins` 为有效的未来时间才放行；只要账户有预充 USD（`> 0`）、欠费或负余额（`< 0`）或字段缺失/过期一律直接拦住。
- 尚未用真实付费账号实测。

### MiniMax M

- 默认不用。套餐额度用完后，MiniMax 会接着扣你买的积分包，这里查不到有没有关掉。先到 MiniMax 后台关掉自动扣除，再到「管理线路和账号」，在它的账号卡片里打勾确认。
- 确认按账号记，重启后仍有效。换密钥或服务商要重新确认，取消打勾马上停用。
- 要选对地区，中国区和国际区的密钥不能混用。
- `DeepSeek-Flash` 支持图片输入并遵循 DeepSeek 标准峰时；网关会自动限制为 `response_format: text`、`tool_choice: auto` 且不发 `parallel_tool_calls`。

### 腾讯云 Token Plan 个人版

- 只支持中国区通用 Token Plan 的个人版。企业版可以开超额按量付费，地址和密钥都一样，分不出来，所以要你在账号卡片里确认是个人版。
- 它没有查余量的接口，剩多少请到腾讯云控制台看。

### 阿里云百炼 / Qwen Token Plan 个人版（中国区、国际区）

- 只收 `sk-sp-` 密钥和专属 Token Plan 地址（拒收 `dashscope.aliyuncs.com` 按量域和 `coding*` 域）。支持 `deepseek-v4.1-flash-1214`（看图）与标准峰时。在 DSH 自带入口里只填密钥的百炼个人版账号会自动只读继承本机 DSH 的内置型号目录（含 `deepseek-v4.1-flash-1017`，不含 `1214`），不改写用户配置；目录读不到时安全停用并给出说明。
- 用完不会静默转按量（返回 `429 insufficient_quota`），但已购用量包会自动抵扣且无开关，且个人版与团队版共用地址。加完后到「管理线路和账号」逐号确认是个人版才会启用。
- `sk-sp-` 查不到余量，请到百炼控制台看；团队版和 Coding Plan 继续停用。尚未用真实账号实测。

### 百度千帆 Token Plan 个人版

- 只收个人版专属地址（`/v2/tokenplan/personal`），拒收企业版（`/v2/tokenplan/team`）和按量地址（`/v2`）。在千帆控制台「我的订阅」核对余量、加油包和超额计费规则，再到「管理线路和账号」逐号确认。尚未用真实账号实测。
- 现有资料确认了 Flash 1017，尚未核实 1214。新账号预填 `deepseek-v4.1-flash-1017`。升级会保留原配置。若只配过 1214，且你的套餐含 1017，请到 DSH「设置 → 模型」添加上面的型号，再手动选用。请求 1214 时不会发给千帆，也不会自动换成 1017。

### ZenMux Builder Plan

- 对话只收 `sk-ss-v1-` 订阅密钥，拒收 `sk-ai-v1-` 按量密钥和 `sk-mg-v1-` 管理密钥。支持 `deepseek/deepseek-v4.1-flash`（看图），识别 `402 quote_exceeded` 和 `404 model_not_available`。
- 请先到 `zenmux.ai/platform/subscription` 关掉 **Extra Usage（Automatic overage switching）**，再到「管理线路和账号」逐号确认才会启用。即使配了管理密钥，也查不到这个开关。
- 想看 5 小时和 7 天用量，可用同一账号到 `zenmux.ai/platform/management` 创建管理密钥（`sk-mg-v1-`），在账号卡片配置、更换或清除。DSH 凭据库分开保存两把密钥。不配管理密钥也能在确认后使用，靠服务商返回的错误停用。
- 配置后，任一窗口耗尽、账号冻结、接口返回 422 或读取失败时都会停用。命令行可设置环境变量 `ZENMUX_MANAGEMENT_KEY`，再运行 `smart-flash probe zenmux`，也可用 `--key-env NAME` 指定其他变量。尚未用真实账号实测。

### Kimi Code

只看余量。它的接口没有说明额外用量是不是关着，所以不拿来跑对话。

### 百炼团队版、百炼 Coding 与火山方舟

- **千问 / 百炼团队版 Token Plan** 继续停用（个人账号请选用个人版）。
- **百炼 Coding Plan** 用完即停，但只允许在交互式编程工具里用，也不含 Flash 1214。
- **火山方舟 Coding Plan（`/api/coding/v3`）** 现有资料称用完会暂停。超额后付费规则尚未核实，Smart Flash 也查不到余量，只列出套餐供参考。
- **火山方舟 Agent Plan（`/api/plan/v3`）** 默认用完暂停。如果在控制台打开「超额后付费」，同一把密钥会继续产生费用。这里看不到开关状态，查余量还需要 IAM 密钥，所以不用于对话。

## 怎么判断超额扣费风险

下表列出 Smart Flash 能查到什么、哪些需要你先核实。

| 性质 | 怎么处理 | 有哪些 |
| --- | --- | --- |
| 用完就停 | 无需另外勾选确认 | 小米 MiMo 中国区、阶跃星辰中国区 |
| 海外计费规则未核实 | 先在控制台核实费用。Smart Flash 只检查还有没有可用余量 | 小米 MiMo 新加坡 / 阿姆斯特丹 |
| 能当场查清楚 | 查到「没开超额」才用 | NanoGPT、Chutes、Venice.ai |
| 可能超额，但能自己关 | DSH 对话可用。给其他工具用之前，要你确认已经关掉 | OpenCode Go、Ollama Cloud |
| 可能超额，查不到关没关 | 你在账号卡片里确认后才用。确认一次，DSH 对话和其他工具都算数 | MiniMax M、腾讯云个人版、百炼个人版、百度千帆个人版、ZenMux Builder、阶跃星辰国际区 |
| 查不清楚 | 不用，或只看余量 | Kimi Code、千问/百炼团队版、百炼 Coding、火山方舟 Coding/Agent |

给其他工具用时，还会多查几件事：

1. 余量读数必须是 2 分钟以内的，过期、读失败或用完都不行。腾讯云、百炼个人版、百度千帆个人版和未配管理密钥的 ZenMux Builder 查不到余量，只看你的逐号确认和它们返回的报错。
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

给同一份密钥起两个名字不会增加并发名额。已保存的账号如果引用同一密钥、又有相同模型，请直接打开已接入的账号。使用不同模型的线路可以共用密钥。识别出共用密钥后，线路共享限流恢复时间，并发上限按较小的设置执行。各账号原来的设置都会保留。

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
| [Venice.ai](https://venice.ai/legal/tos) | 允许个人和第三方 API 接入，承诺零数据留存（不用于训练）；禁止滥用或绕过限制，打包额度不可退现 |
| [小米 MiMo](https://mimo.mi.com/docs/zh-CN/price/token-plan) | 套餐额度仅限编程工具与开发辅助场景使用，禁止用于自动化非编程脚本和应用后端 |
| [阿里云百炼](https://bailian.console.aliyun.com/cn-beijing/subscription/token-plan/personal) | 支持在 DeepSeek Harness 等编程工具中使用；个人版不得违规分发或用作非授权后端 |
| [百度千帆](https://console.bce.baidu.com/qianfan/) | 个人版仅限在兼容 AI 工具内交互式使用，禁止用于自动化脚本、应用后端或非交互式批量调用 |
| [ZenMux](https://zenmux.ai/docs/terms-of-service.html) | 仅限个人开发、学习与非商业项目；严禁生产环境、商业产品、多账号轮换与多人共享账号 |

Synthetic 的条款要登录才能看，MiniMax 的用户协议页打不开，这两家我们没有核对。

## 高峰时段

面板用系统时钟和随包的套餐时段表判断忙闲，下一次变化按本机时间显示。新任务会尽量避开双倍时段。下面是常用 DeepSeek 型号的时段，换型号或地区时请以对应的套餐卡片为准。

在「自动」模式下，打开的面板会在时段切换时更新下一条线路。看到「正在更新下一条线路」或「暂时查不到下一条线路」时，旧预测已撤下，面板会在下次读取成功后显示新预测。正在生成的回复会继续，已经发出的请求仍可在「本会话」核对。

套餐资料随版本提供，面板不会临时上网查价。核对日期按每条资料单独记录。只有时段依据时，可以显示倍率。单价缺失或已过期时，面板会停用相应的换算。月费、套餐额度和按量付费是三件事，查不到用量不代表用量为零。实际扣费请看供应商账单。

| 套餐 | 高峰时段（UTC，周一到周五） | 换成北京时间 |
| --- | --- | --- |
| OpenCode Go、Command Code、阶跃星辰、MiniMax、腾讯云、百炼个人版、DeepSeek 官方 | 01:00–04:00、06:00–10:00 | 09:00–12:00、14:00–18:00 |
| Ollama Cloud | 12:00–18:00 | 20:00–次日 02:00 |

中国法定节假日的例外适用于 DeepSeek 官方，以及本版已核实的阶跃星辰 DeepSeek 型号、MiniMax 国际区和百炼或千问对应的 DeepSeek 型号。阶跃的 Step 5 另算，中国区旧套餐可能不同。对调休和未核实的地区例外，面板会标明估计或资料不足。

**按自己的用量试算。** 在「最近的请求」里展开「订阅对话」，输入套餐额度。OpenCode Go 的 `deepseek-v4.1-flash` 与 Ollama Cloud 的 `deepseek-v4.1-flash:1214` 分开算。下表列出每百万 token 消耗的美元额度。Go 的单价核对于 2026 年 12 月 15 日，Ollama Cloud 的单价核对于 12 月 28 日。

| 时段 | 未命中输入 | 缓存读取 | 输出 |
| --- | ---: | ---: | ---: |
| 闲时 | 0.15 | 0.003 | 0.60 |
| 高峰 | 0.30 | 0.006 | 1.20 |

缓存读取已经包含在输入总数中。[查看试算例子](./INSTALL.zh-CN.md#同一份套餐额度能用多少-token)。时段和单价随版本更新，实际扣额请查看服务商的用量记录。

## 参考：地址和密钥格式

从 ⚡ →「加账号」里选的套餐，地址会自动填好。自己在 DSH「设置 → 模型」里填时，要和下面完全一致，都用 OpenAI Chat 兼容接口。

| 套餐 | 地址 | 密钥开头 |
| --- | --- | --- |
| OpenCode Go | `https://opencode.ai/inference/go/openai/v1` | 不限 |
| Ollama Cloud | `https://ollama.com/v1` | 不限 |
| NanoGPT 订阅 | `https://api.nano-gpt.com/api/v1` | 不限 |
| 小米 MiMo 中国区 | `https://token-plan-cn.xiaomimimo.com/v1` | `tp-` |
| 小米 MiMo 新加坡 | `https://token-plan-sgp.xiaomimimo.com/v1` | `tp-` |
| 小米 MiMo 阿姆斯特丹 | `https://token-plan-ams.xiaomimimo.com/v1` | `tp-` |
| Command Code | `https://api.commandcode.ai/provider/v1` | 不限 |
| Synthetic | `https://api.synthetic.new/v1` | 不限 |
| 阶跃星辰中国区 | `https://api.stepfun.com/step_plan/v1` | 不限 |
| 阶跃星辰国际区 | `https://api.stepfun.ai/step_plan/v1` | 不限（仅预付费） |
| Chutes 订阅 | `https://llm.chutes.ai/v1` | 不限 |
| Venice.ai 订阅 | `https://api.venice.ai/api/v1` | 不限 |
| 腾讯云个人版 | `https://tokenhub.tencentmaas.com/plan/v3` | `sk-tp-` |
| 阿里云百炼个人版（中国区） | `https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1` | `sk-sp-` |
| 阿里云百炼个人版（国际区） | `https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1` | `sk-sp-` |
| 百度千帆个人版 | `https://qianfan.baidubce.com/v2/tokenplan/personal` | 不限 |
| ZenMux Builder Plan | `https://zenmux.ai/api/v1` | `sk-ss-v1-` |
| Kimi Code 中国区 | `https://api.kimi.com/coding/v1` | `sk-kimi-` |
| Kimi Code 国际区 | `https://api.kimi.ai/coding/v1` | `sk-kimi-` |
| MiniMax M 中国区 | `https://api.minimax.cn/v1` | `sk-cp-` |
| MiniMax M 国际区 | `https://api.minimax.io/v1` | `sk-cp-` |

想先试试密钥能不能读到余量，到 DSH「设置 → 模型」，在那家的卡片上点「测试额度读取」。它只查余量，不发对话。命令行里也有同样的功能，见[命令行参考](./CLI-REFERENCE.zh-CN.md#probe)。
