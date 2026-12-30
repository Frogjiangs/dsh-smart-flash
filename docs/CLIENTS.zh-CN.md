# 接入其他编程工具

[English](./CLIENTS.md) · **简体中文** · [回到主页](../README.zh-CN.md)

Claude Code、Codex、OpenCode 这些工具，可以和 DSH 用同一批订阅。全程在 DSH 里点，不用另外装东西，也不用自己复制令牌。

<p align="center">
  <picture>
    <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="./assets/zh/gateway-phone-dark.webp" />
    <source media="(max-width: 600px)" srcset="./assets/zh/gateway-phone-light.webp" />
    <source media="(prefers-color-scheme: dark)" srcset="./assets/zh/gateway-dark.webp" />
    <img src="./assets/zh/gateway-light.webp" width="100%" alt="左边是接好 Codex 之前的确认：要改哪个文件、令牌放在哪；右边是接好以后：启动命令、测一下、断开，以及谁在用" />
  </picture>
</p>

## 接一个工具

1. **打开本机网关。** 在 DSH「设置 → Flash 1214 · 订阅线路」里找到「给其他编程工具用」，打开「本机网关」。它只接受这台电脑的连接，平时是关着的。
2. **允许用哪些账号。** 用的是 OpenCode Go 或 Ollama Cloud 时，先到服务商网站关掉超额扣费，再回来打开那一项确认。OpenCode Go 的开关叫 `Use balance`，Ollama Cloud 看[这里](./PROVIDERS.zh-CN.md#ollama-cloud)。MiniMax、腾讯云、百炼、百度千帆、ZenMux 和阶跃星辰国际区在自己的账号卡片里确认过，就不用再来一遍。
3. **选工具，点「接好」。** 这台电脑上已经装了的排在前面。它先列出要改哪个文件、令牌放在哪。看清楚了，点「确认接好」。
4. **新开一个终端，** 运行面板给出的那一行命令。Windows 上要用 PowerShell。旧终端读不到新设置，一定要新开。

点「测一下」能确认有没有通，不发对话，也不用额度。

### 它改了什么

- **配置文件**：只加我们自己的一段，你原来的模型和 MCP 设置都不动。改之前会备份，同一个文件夹里留最近 3 份。遇到看不懂的写法或者有冲突，会停下来告诉你，不会硬写。
- **启动文件**：Claude Code 这类工具不改它自己的配置，而是在网关的文件夹里放一个小启动文件，里面没有令牌。断开时一起删掉。
- **令牌**：每个工具一个，只能连这台电脑的 `127.0.0.1`，不是服务商的密钥。Windows 上存进当前用户的环境变量，配置里只写变量名。用你的账户运行的程序读得到这个变量。
- **macOS 和 Linux**：面板会给一行设置命令，粘贴到终端，再在同一个终端里启动工具。换一个终端就要再设一次。

不想让它保存，可以选「只给我令牌」，自己安排。

> [!NOTE]
> Codex 用单独一份设置，照面板给的命令启动即可。Windows 上用 npm 安装的 Codex，命令以 `codex.cmd` 开头，不用改 PowerShell 的脚本执行策略。平时的默认设置不变。Codex 里的 `/model` 不列别的模型，要换模型就在面板里断开，选好再接一次。
>
> 子代理、目标（`/goal`）和 MCP 照常用。Codex 在计划模式（`Shift+Tab`）里会中途问你。想让它在普通模式也问，运行 `codex features enable default_mode_request_user_input`，Codex 自己还把这个开关标为开发中。
>
> 自带的联网搜索是关着的，它在 OpenAI 的服务器上运行，订阅接口没有。要在 Codex 里搜索，加一个搜索 MCP：`codex mcp add <名字> --url <地址>`，本机程序用 `codex mcp add <名字> -- <命令>`。
>
> 这份设置会让 Codex 和它的子代理执行的命令看不到网关令牌，避免令牌写进终端快照。

### 插件更新以后

没改过的配置，会自动换成新写法。你自己改过的不动，面板会写「你改过这份配置，要用新写法请断开重接」。

Docker Agent、OpenClaude 和 mini-SWE-agent 的旧 Gemini 连接已停用。请先断开，再用 Chat、Responses 或 Messages 接入。其他工具的 Gemini 连接不受影响。

**Hermes 换令牌后报 401** 时，后台进程可能还在用旧令牌。等正在跑的任务结束，运行 `hermes gateway stop`，再在有新令牌的终端里执行面板给的启动命令。保留 Hermes 的 `config.yaml.lock`，Smart Flash 会用自己的锁文件。

Hermes 1.1.2 对不认识的模型默认请求 128,000 个 Messages 输出 token。网关取请求值、模型上限和你指定的上限中最小的值。降低上限后，如果原思考预算占满了可用输出，网关会把预算降到新上限的一半。若这一半不足 1,024 个 token，本次关闭思考。Chat 和 Responses 直接在请求中设置上限。Messages 的自动标题请求可能失败，不影响正文。

### 断开

点「断开」后，面板会确认令牌是否已失效，并报告需要你核对的文件。插件清理它创建的启动文件、环境变量和能确认归属的配置。接入前已有的条目保持原样。若先回退再升级，旧版的写入记录可能不完整。Zed 和 OpenClaw 会显示需要核对的具体条目。请保留自己的改动。

在新版中为 Zed 或 OpenClaw 开启图片输入时，只调整对应的模型配置。Zed 的注释和相邻设置会保留。如果需要退回旧版，先断开已接入的工具，回退后再接入。

## 用的时候

- **重开 DSH，不用重接。** 网关会自己恢复，之前的同意也还在。你手动关掉的，就一直关着，在旧版本里关掉的也一样。
- **谁先用空位。** DSH 里的对话先拿空位。真没空位，外部工具让出一个请求。DSH 已经占着座位时，剩下的空位给外部工具。DSH 5 分钟没人说话，外部可以用满。
- **满了会先等。** 外部工具的请求会排队等空位，最多约 2 分钟，等不到才返回「太忙」（`429`）。
- **长对话尽量沿用同一个账号。** 开着「缓存保温」时，符合条件的 Claude Code 和 Codex 交互对话会用 OpenCode Go 订阅在空闲约 30、60 和 90 分钟时各续一次。[哪些对话算](./HOW-IT-WORKS.zh-CN.md#缓存保温)
- **同意按账号算。** 停用谁只停谁，其他账号照常。新加、重新启用或换过密钥的账号，要在面板里点「已关闭超额扣费，允许使用」，确认前外部工具不会用它。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/zh/accounts-dark.webp" />
    <img src="./assets/zh/accounts-light.webp" width="640" alt="一个 Ollama Cloud 账号还没确认，外部工具暂时不用它，旁边有「已关闭超额扣费，允许使用」按钮" />
  </picture>
</p>

- **在哪看用了没有。** 外部工具的请求显示在网关那一页的「谁在用」里，不会出现在 ⚡ 的「本会话」里。
- **这个月谁用了多少。** 在「谁在用」下面，或者点开 ⚡ 面板里的「本月命中缓存」。每个工具一行，写着今天和本月的 token、缓存命中率、约合多少钱，点开能看到走了哪些账号。DSH 里的对话和已断开的工具也各占一行。钱是按 DeepSeek Flash 官方非高峰价折算的，不是花费。
- **只用订阅。** 外部工具永远用不到 DeepSeek 官方余额。
- **哪些订阅能用**：OpenCode Go、Ollama Cloud、NanoGPT 订阅、小米 MiMo 个人版、阶跃星辰（中国区和预付费国际区）、Chutes、Venice.ai、MiniMax M、腾讯云个人版、百炼 / 千问个人版、百度千帆个人版和 ZenMux Builder，一共 12 家。原因见[计费规则](./PROVIDERS.zh-CN.md)。
- **一次提问可能不止一个请求。** 有些工具会另外起标题、做小总结，这些也算额度。

## 真用起来怎么样

2026 年 12 月 28 日，用一个真实的 OpenCode Go 账号，在 Windows 上让四个工具各做三段编程任务，每次两个工具同时跑。第三段之前歇了 6 分钟。

| 工具 | 来回次数 | 第二个来回起，来自缓存 | 歇 6 分钟后第一句 |
| --- | ---: | ---: | ---: |
| Claude Code | 28 | 97.6% | 98.7% |
| Codex | 47 | 98.0% | 98.5% |
| OpenCode | 25 | 96.4% | 97.5% |
| Pi | 23 | 93.9% | 97.0% |

干到一半把网关关掉 10 秒再打开，四个工具都自己接着干完了。关得更久时，Pi 大约 14 秒后就不再重试，要跟它说一句「继续」。[测试条件](./TESTING.zh-CN.md#其他编程工具)

## 工具自带的功能还能用吗

2026 年 12 月 28 日，用官方程序在 Linux 上试了 Claude Code、Codex、OpenCode、Pi、Gemini CLI、Qwen Code 和 Cline，回答是模拟的。读文件、子代理、MCP、压缩对话、接着上次聊、打断后重说，这些工具原来有的，接上以后都能用。

图片可以贴进对话，也可以让工具自己去读，Flash 1214 都看得到。服务商不收某张图时，比如 SVG 或者坏掉的图，只去掉那一张，对话照常继续。工具每次都会把整段对话连图一起重发，一次最多 64 MB。

有三处不一样：

- **看不了 PDF。** 工具打开 PDF 时，模型收到的是一句说明，对话照常继续。可以让它用 `pdftotext` 这类命令取出文字。
- **Claude Code、Codex、Gemini CLI 自带的联网搜索用不了。** 搜索在它们自家的服务器上运行，套餐的接口没有。要搜索，给工具加一个搜索 MCP。Claude Code 和 Gemini CLI 照样能打开你给的网址。
- **子代理和主对话用同一个模型。** 你在 Claude Code 的子代理文件或终端变量里指定过别的模型的话，用面板的命令启动时不生效。平时直接打开的 Claude Code 不受影响。

<a id="点一下就写好配置的-30-个"></a>

<a name="点一下就写好配置的-30-个"></a>

## 点一下就写好配置的 35 个

「测过的版本」列出用官方程序连过网关的版本。⭐ 表示还用真实的 OpenCode Go 账号跑过对话，其他测试用模拟回复。标了「仅核对文档/源码」的接入方式，还没有用官方程序跑通对话。

| 工具 | 接口 | 测过的版本 | 要注意什么 |
| --- | --- | --- | --- |
| Codex CLI | Responses | 0.180.0 ⭐ | `agents.default_subagent_model` 需要 Codex 0.145+。你自己加的 MCP 工具照样能用。已写 `capabilities.remote_compaction = "unsupported"`、关闭独立联网搜索，并按模型是否看图切换 `features.view_image` |
| OpenCode | Chat、Responses、Messages | 2.6.7 ⭐、1.19.6 | 启动命令只适用 2.x，显式声明 `capabilities`（`input` / `output`），打开后只列出 Smart Flash 的模型。装了 Oh My OpenAgent 插件时，也要把它的角色模型改成 `smart_flash/<model>`。1.x 的配置不一样，看步骤 |
| Pi | 四种都行 | 1.12.0 ⭐ | 对应 `@earendil-works/pi-coding-agent`（`~/.pi/agent/models.json`） |
| Oh My Pi | 四种都行 | 19.8.15 | 默认工具设置下，8 次读文件有 5 次没拿到结果 |
| Hermes Agent | Chat、Responses、Messages | 1.1.2、0.19.0（三种接口），1.1.1（Chat） | 选择 `custom:smart_flash`。如果 `auxiliary` 或 `fallback_providers` 里指定了其他服务，小任务或重试仍会交给它们。面板会列出这些设置。要看图，请把 Smart Flash 设成默认模型 |
| Continue | Chat、Messages | 1.5.47 | 测的是命令行版 `cn`。面板的命令让它读一份只含这个模型的文件，所以你自己 config.yaml 里的 MCP 服务和规则在这里不会加载 |
| Crush | Chat、Messages | 1.2.1 | 一次做一件事，任务写在命令后面。有时会多发一次请求来起标题 |
| Goose | Chat、Messages | 1.64.0 | 有时会多发一次请求来起标题 |
| Qwen Code | Chat、Messages、Gemini | 0.32.0 | 有时会追加请求 |
| Factory Droid | Chat、Responses、Messages | 1.42.0 | 一次做一件事，任务写在命令后面。全屏界面要先登录 Factory 账号 |
| Mistral Vibe | Chat | 3.2.9 | |
| Kimi Code CLI | Chat | 2.11.1 | |
| CodeBuddy CLI | Chat | 2.192.0 | 全屏界面要先登录 CodeBuddy 账号，命令后加 `-p "任务"` 不用 |
| Kilo Code | Chat、Messages | 7.11.3 | 照面板的命令打开时，只列出 Smart Flash 的模型 |
| Junie CLI | Chat、Responses | 26.12.2 | 每次会多发 2 到 3 个辅助请求 |
| Command Code CLI | Chat、Responses | 1.100.3 | 第一次启动会要求登录，按 Ctrl+O 跳过 |
| MiMo Code | Chat、Messages | 0.1.18 | 照面板的命令打开时，只列出 Smart Flash 的模型。自定义配置目录时，有一次没拿到回答 |
| Grok Build | Chat | 1.0.116 | |
| Codewhale | Chat、Responses、Messages | 0.10.5 | 一次做一件事，任务写在命令后面 |
| Nanocoder | Chat | 1.32.0 | |
| OpenClaw | 四种都行 | 2026.12.22 | 一次做一件事，任务写在命令后面。先清掉用不到的云端密钥，免得它去联网搜索 |
| nanobot | Chat | 0.5.1 | 面板的命令让它读单独一份设置，所以你自己 config.json 里的 MCP 服务在这里不会加载 |
| ZeroClaw | Chat | 0.9.1 | 启动命令自带一个临时智能体，不动你已有的。你自己的 ZeroClaw 正开着时，它不让再开一个 |
| Aider | Chat | 0.86.2 | 用面板给的命令启动就能看图片。自己另外启动的话，要在 `~/.aider.model.metadata.json` 里加一行，内容见 `smart-flash init aider --images` |
| VS Code 里的 Copilot | Chat、Responses、Messages | 1.151.1 | 会自动合并开启 `chat.agentHost.byokModels.enabled`，不动你的其他设置。令牌粘贴一次，见下 |
| Cline CLI | Chat | 3.0.77 | 单独用一份设置，不动你原来的 Cline。编辑器里的 Cline 扩展会明文存密钥，不替你设 |
| Open Interpreter | Chat、Responses | 0.0.71 | |
| Deep Agents Code | Chat、Messages | 0.2.30 | |
| jcode | Chat | 1.12.0 | |
| Zed | Chat、Responses、Messages | 1.33.0（Linux） | 在 Agent 面板里选 Smart Flash 的模型。用 Minimal 配置测过三种接口的文本对话。如果旧配置提示缺少 `parallel_tool_calls`，重启网关即可更新面板写入的原始配置。命令行用户可运行 `smart-flash doctor zed --offline`，用 Responses 时加 `--wire responses` |
| Gajae-Code（`gjc`） | 四种都行 | 0.24.1（Windows） | 写入 `~/.gjc/agent/models.yml`，只保存环境变量名。若改过配置目录，请在实际使用的目录里手动接入 |
| Docker Agent | Chat、Responses、Messages | 1.174.0（Windows、Linux） | 支持独立的 `docker-agent`。在 `~/.config/cagent/config.yaml` 中用 `token_key` 引用环境变量。旧版的 Gemini 连接可以断开，重新接入时请选择表中协议。要让摘要也走本地网关，请一并设置 `compaction_model` |
| Octofriend（`octo`） | Chat、Responses、Messages | 0.0.60（Linux） | 模型列表里选 Smart Flash。首次创建 `~/.config/octofriend/octofriend.json5` 时，`yourName` 用占位名 `unknown`。已有名字会保留。程序首次运行改写文件后，仍可检查和断开连接 |
| mini-SWE-agent（`mini`） | Chat、Responses、Messages | 3.1.0（Windows） | 在 `~/.config/mini-swe-agent/smart-flash.yaml` 分别设置上下文窗口和输出上限，启动时传入密钥。旧 Gemini 连接请断开，改用表中的协议 |
| NullClaw | Messages | 2026.5.29（Linux） | 在 `~/.nullclaw/config.json` 中只写本地地址，启动时传入 `ANTHROPIC_API_KEY`。若使用自定义端口，命令行断开时请加 `--port` 并指定原端口 |

**VS Code 里的 Copilot 怎么接**

1. 在面板里点「接好」（或运行 `smart-flash init copilot-byok --write`）。它会在 `Code/User/chatLanguageModels.json` 写入 Smart Flash，并自动把 `"chat.agentHost.byokModels.enabled": true` 合并进 `Code/User/settings.json`，不改你的其他设置。
2. 运行面板给的命令。VS Code 会打开，令牌已经在剪贴板里。
3. 按 `Ctrl+Shift+P`，运行 `Chat: Manage Language Models`。
4. 右键 **Smart Flash**，选 **Update API Key**，粘贴。
5. 保持默认的 **Copilot** 模式（微软计划在 2027 年 2 月移除旧版 **Local** 模式），直接选 Smart Flash 的模型即可。

令牌由 VS Code 加密保存。换过令牌后，第 4 步要再做一次。在面板里点断开会移除 Smart Flash，并只清理面板自己写入的 `chat.agentHost.byokModels.enabled`，保留你的其他设置和注释；命令行运行 `smart-flash remove copilot-byok` 时只移除 `chatLanguageModels.json` 里的条目，保留 `settings.json` 不动并给出提示。

## 点一下、用启动文件接的 7 个

这七个入口包括六款工具和一个通用 SDK 模板。

Claude Code（2.1.358 ⭐；启动命令启用 `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`，会从钩子和 MCP 子进程中清除形如密钥的变量如 `NPM_TOKEN`，且 Linux 上 Bash 里的 `ps`/`kill` 看不到宿主进程）、Gemini CLI（0.74.1 测过）、Copilot CLI（1.0.129 测过）、OpenHands（1.16.0 测过）、OpenClaude（`@twigpine/openclaude` 0.40.0，Linux 实测 Messages、Chat 和 Responses，设置与 `~/.claude` 分开）、IronClaw（仅核对文档/源码，支持 Chat 和 Messages，需先备好本机数据库），以及各种 OpenAI、Anthropic、Gemini SDK。它们只认启动时的设置，所以不改它们的配置，只放一个启动文件。

## 给步骤的 14 个

其中 13 款可以按步骤直连本机网关。Warp 不接受本机地址，下面单独说明。

这些工具要么只能在自己的界面里设置、需要自行核对占位符展开，要么会把密钥明文写进文件，所以我们不替你改它们的配置。

- **命令行**：ForgeCode（2.14.0 测过，见下）、Letta Code（0.34.127 测过，它会把令牌明文存在本机）
- **编辑器和终端**：Zoo Code（仅核对文档/源码，Roo Code 的社区继任者，在侧边栏粘贴令牌以存入 VS Code 加密存储，切勿用明文自动导入 JSON）、JetBrains AI（只能在它的设置界面里填）、Avante、CodeCompanion、gptel（保留清晰配置片段，不改你的 `init.lua`/`init.el`）、Trae、Warp（不接受这台电脑的地址）
- **其他**：QwenPaw / 原 CoPaw（仅核对文档/源码，自定义提供商密钥明文存在 `~/.qwenpaw.secret`，也支持走 ACP / Bridge MCP）、WorkBuddy（仅核对文档/源码，`~/.workbuddy/models.json`，请先在桌面版核对 `${SMART_FLASH_TOKEN}` 展开）、Cherry Studio（会把令牌明文存在本机）、PicoClaw（0.3.1 测过）、NanoClaw（已更新至 `nanocoai/nanoclaw` v2，用宿主机 OneCLI / Iron Vault 配合 Claude 和 OpenCode 后端）

ForgeCode 能用 Chat 和 Responses，但答完以后常常卡几秒到半分钟，然后异常退出，这是它自己的问题。它的 Messages 接口连不上。

## 已停用的 4 个

iFlow（2026 年 4 月停止服务）、Roo Code（2026 年 5 月归档，建议改用 Zoo Code）、Plandex（云端服务已停）、旧版 Void。面板里平时不显示，搜名字或者电脑上装了才出现，步骤还能看。

## 走 ACP 或 Harness Bridge 的 12 个

这些工具不直接用我们的模型接口，而是把任务交给 DSH，要另外装 [Harness Bridge](https://github.com/Frogjiangs/harness-bridge)。

- **ACP**：T3 Code、Qoder、Toad（仅核对文档/源码）
- **MCP**：Cursor、Windsurf、Claude Desktop、Amp、Augment、Kiro、Antigravity、Rovo Dev、Amazon Q

ACP 和 MCP 都是让编程工具互相调用的通用接口。Smart Flash 和 Harness Bridge 改的是配置文件里不同的段落，可以一起用。

同一个工具可能两边都有，比如 Factory Droid 和 Zoo Code。在 Smart Flash 里接，是让它用你的订阅模型。在 Harness Bridge 里接，是让它把任务交给 DSH。可以只接一边，也可以都接。

Bridge 支持的工具比这里列的多，比如 LM Studio，以它自己的名单为准。两边命令行认的工具短名也不完全一样。

## 没列出来的工具

只要它能改接口地址，大多也能接。选「通用」，拿到地址和令牌后填进去：

| 接口 | 地址 |
| --- | --- |
| OpenAI Chat、Responses | `http://127.0.0.1:18432/v1` |
| Anthropic Messages、Gemini | `http://127.0.0.1:18432` |

请写 `127.0.0.1`，不要写 `localhost`。连不上时看[排障手册](./TROUBLESHOOTING.zh-CN.md#其他编程工具连不上)。喜欢用命令行，或者想写脚本，看[命令行参考](./CLI-REFERENCE.zh-CN.md)。
