<div align="center">
  <img src="./docs/assets/logo.svg" width="84" height="84" alt="DSH Smart Flash 图标" />
  <h1>DSH Smart Flash</h1>
  <p><a href="./README.md">English</a> · <strong>简体中文</strong></p>
  <h3>几份编程套餐，在 DSH 里合成一份用</h3>
  <p>
    <a href="https://github.com/Frogjiangs/dsh-smart-flash/releases/latest"><img src="https://img.shields.io/badge/%E4%B8%8B%E8%BD%BD-v0.9.1-2563eb?style=flat-square" alt="最新版" /></a>
    <a href="./docs/INSTALL.zh-CN.md"><img src="https://img.shields.io/badge/DSH-0.3_%7C_0.4-0ea5e9?style=flat-square" alt="支持 DSH 0.3 和 0.4" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/%E8%AE%B8%E5%8F%AF-%E9%9D%9E%E5%95%86%E7%94%A8-64748b?style=flat-square" alt="个人非商用许可" /></a>
  </p>
  <p><a href="#安装">安装</a> · <a href="#哪些套餐能用">哪些套餐能用</a> · <a href="#哪些编程工具能接">哪些编程工具能接</a> · <a href="#会不会多花钱">会不会多花钱</a> · <a href="#现在还不行的">现在还不行的</a></p>
</div>

DeepSeek Harness（简称 DSH）是一个桌面编程工具，这是它的插件，免费，源码公开，不能商用。你把手里的包月套餐都加进来，聊天时它挑一份用，用完了接着用下一份。你走开一阵再回来，服务商那边存着的前文还在，不用从头读。Claude Code、Codex 这些工具也能用上同一批套餐。

要 Windows 版 DSH 0.3 或 0.4，加至少一份套餐。在 DSH 里点「插件 → 添加插件」，贴上这行：

```text
https://github.com/Frogjiangs/dsh-smart-flash/releases/download/v0.9.1/dsh-smart-flash-0.9.1.tgz
```

## 装上以后有什么不一样

### 走开一个小时再回来，不用从头读

你每问一句，整段对话都要重新发给服务商。刚读过的前文它会存一阵子，这叫缓存，从缓存里读只算重新读的 1/50。放久了就清掉了。

<p align="center">
  <picture>
    <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="./docs/assets/zh/idle-phone-dark.svg" />
    <source media="(max-width: 600px)" srcset="./docs/assets/zh/idle-phone-light.svg" />
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/zh/idle-mid-dark.svg" />
    <img src="./docs/assets/zh/idle-mid-light.svg" width="100%" alt="两段一样长的对话，8:12 同时放下，9:18 各问一句。开着保温的续过两次，34,775 token 里 34,560 来自缓存；关掉的 34,914 token 全部重读。下面是走开多久缓存丢了几次：20 分钟以内 0/177，30 分钟 1/80，45 分钟 2/42，60 分钟 6/52，75 分钟 2/9，90 分钟 2/18，120 分钟 7/8，3 小时以上 30/30" />
  </picture>
  <br />
  <sub>12 月 28 日，真实的 OpenCode Go 账号。同样的对照做了三组，开着的三次都还在，关着的三次丢了一次，图上画的是丢的那组。<br />token 是模型计字数的单位。</sub>
</p>

所以 OpenCode Go 的对话闲着时，插件每 30 分钟续一次，最多 3 小时。续一次只要模型回 1 个 token，花的额度约是重读一遍的 1/50。聊天记录里看不到它，面板上能关。别家的缓存能放多久还没量过，先每 4 分钟续一次。

### 老对话不乱换账号

缓存存在哪个账号，老对话就一直用哪个账号，满了才换。我们记过 1,162 步真实开发，97.9% 的输入来自缓存，第一个字通常等 0.8 到 1.7 秒。

其中两次换到了没存过这段对话的账号：一次重读 19.6 万 token，第一个字等了 18.9 秒；一次重读 43.8 万，等了 86.6 秒。这两个时间含排队和重试。

### 还剩多少、省了多少，面板上都有

点输入框右下角的 ⚡ 打开它。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/zh/panel-dark.webp" />
    <img src="./docs/assets/zh/panel-light.webp" width="400" alt="插件的面板：每份套餐的 5 小时、本周、本月余量，缓存命中和首字时间，本月省了多少，官方余额开关" />
  </picture>
  <br />
  <sub>账号和数字是示例。</sub>
</p>

- 一份套餐用完，下一句自动换到别的套餐，不用你切，也不用重发。
- 后台任务再多，你正在聊的这条排最前面。
- 「省约」是把从缓存读的部分按 DeepSeek 官方非高峰价折算的，保温花掉的已经减了。

## 哪些套餐能用

「聊天」是在 DSH 里聊，「别的工具」是 Claude Code、Codex 这些。

| 套餐 | 聊天 | 别的工具 | 先要做什么 |
| --- | :---: | :---: | --- |
| **OpenCode Go** | 能 | 能 | 新账号在控制台 `Settings › Privacy › Regions` 选 `Global`。给别的工具用之前关掉 `Use balance` |
| **Ollama Cloud** | 能 | 能 | 给别的工具用之前，确认没开超额扣费，自带额度至少剩 1 美元 |
| **NanoGPT 订阅** * | 能 | 能 | 别开超额扣费，每次用之前它会自己查 |
| **小米 MiMo** 中国区个人版 * | 能 | 能 | 在模型菜单里选 MiMo 的模型，这份套餐没有 Flash 1214 |
| **阶跃星辰 Step Plan** 中国区 * | 能 | 能 | 用个人账号的密钥。Flash 每月最多用套餐的 10% |
| **Chutes 订阅** * | 能 | 能 | 月费满 10 美元，预充余额是 0，没开后付费 |
| **MiniMax M** 中国区、国际区 * | 能 | 能 | 先关掉积分包自动扣除，再到账号卡片里打勾 |
| **腾讯云 Token Plan** 个人版 * | 能 | 能 | 在账号卡片里确认是个人版 |
| **Command Code** | 能 | 不能 | |
| **Synthetic** * | 能 | 不能 | |
| Kimi Code | 只看余量 | 不能 | 接口没写清楚超出套餐会不会另外扣钱 |
| 通义千问 Token Plan、百炼、火山方舟 | 不能 | 不能 | 查不到用完以后会不会接着扣钱 |
| 百度千帆 Token Plan 个人版 | 不能 | 不能 | 没有 Flash 1214，也查不到余量 |
| 智谱 GLM Coding Plan | 不能 | 不能 | 只许在它指定的工具里用，DSH 不在名单里 |

\* 照官方文档接的，还没用真账号验过。地址、密钥格式和计费规则见[每家的说明](./docs/PROVIDERS.zh-CN.md)。

**同一家想开两个账号，先看它的条款。** OpenCode、NanoGPT、Command Code、Ollama 和 Chutes 都不许靠多个账号绕开用量限制，违反了账号可能被停。这个插件是给不同家的套餐合着用的。[各家条款怎么写](./docs/PROVIDERS.zh-CN.md#同一家开多个账号)

## 哪些编程工具能接

在 DSH「设置 → Flash 1214 · 订阅线路」里打开「给其他编程工具用」，选工具，点「接好」，确认要改的文件，再到新终端里运行它给的命令。点「断开」会把写进去的一起删掉。

**点一下就能接，35 个。** 加粗的四个用真账号跑过。

<table>
<tr><td><b>Claude Code</b></td><td><b>Codex CLI</b></td><td><b>OpenCode</b></td></tr>
<tr><td><b>Pi</b></td><td>Gemini CLI</td><td>Copilot CLI</td></tr>
<tr><td>VS Code 里的 Copilot</td><td>Cline CLI</td><td>Hermes Agent</td></tr>
<tr><td>OpenClaw</td><td>OpenHands</td><td>Qwen Code</td></tr>
<tr><td>Kimi Code CLI</td><td>CodeBuddy CLI</td><td>MiMo Code</td></tr>
<tr><td>Goose</td><td>Aider</td><td>Continue</td></tr>
<tr><td>Crush</td><td>Zed</td><td>Kilo Code</td></tr>
<tr><td>Factory Droid</td><td>Junie CLI</td><td>Mistral Vibe</td></tr>
<tr><td>Grok Build</td><td>Command Code CLI</td><td>Open Interpreter</td></tr>
<tr><td>Deep Agents Code</td><td>Oh My Pi</td><td>Codewhale</td></tr>
<tr><td>Nanocoder</td><td>nanobot</td><td>ZeroClaw</td></tr>
<tr><td>jcode</td><td>三家的 SDK（OpenAI、Anthropic、Gemini）</td></tr>
</table>

**照着步骤自己填，11 个。**

<table>
<tr><td>JetBrains AI</td><td>Trae</td><td>Warp</td></tr>
<tr><td>Cherry Studio</td><td>ForgeCode</td><td>Letta Code</td></tr>
<tr><td>Avante</td><td>CodeCompanion</td><td>gptel</td></tr>
<tr><td>PicoClaw</td><td>NanoClaw</td></tr>
</table>

**要另外装 [Harness Bridge](https://github.com/Frogjiangs/harness-bridge)，11 个。**

<table>
<tr><td>Cursor</td><td>Windsurf</td><td>Claude Desktop</td></tr>
<tr><td>Kiro</td><td>Antigravity</td><td>Amp</td></tr>
<tr><td>Augment</td><td>Amazon Q</td><td>Rovo Dev</td></tr>
<tr><td>T3 Code</td><td>Qoder</td></tr>
</table>

没列出来的，只要能改接口地址，多半也能接。每个工具测过哪个版本、有什么要注意，看[完整名单](./docs/CLIENTS.zh-CN.md)。

四个工具用一个真实的 OpenCode Go 账号，各做了三段编程活：

| 工具 | 来回 | 来自缓存（第二句起） | 来自缓存（歇 6 分钟后） |
| --- | ---: | ---: | ---: |
| Claude Code | 28 | 97.6% | 98.7% |
| Codex | 47 | 98.0% | 98.5% |
| OpenCode | 25 | 96.4% | 97.5% |
| Pi | 23 | 93.9% | 97.0% |

做到一半把 DSH 这头关了 10 秒再打开，四个都自己接着做完了。

## 安装

1. 在 DSH 左边点「插件」，再点右上角「添加插件」。贴上这行网址，点「安装」：

   ```text
   https://github.com/Frogjiangs/dsh-smart-flash/releases/download/v0.9.1/dsh-smart-flash-0.9.1.tgz
   ```

   <picture>
   <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/zh/step-add-dark.webp" />
   <img src="./docs/assets/zh/step-add-light.webp" width="560" alt="DSH 的「添加插件」窗口，网址已经贴好" />
   </picture>

2. 看到「已安装」，点「立即启用」。
3. 点「新会话」，不用重启。点输入框右下角的 ⚡，再点「加账号」，选套餐，贴密钥。密钥在服务商网站上建，OpenCode Go 的在 `opencode.ai/console`。
4. 点「选用」，发一句话。再点 ⚡ 往下翻，「本会话」里写着这句是哪个账号答的。

- **更新**：有新版时，⚡ 面板顶上会提示，点「更新」就换好，一般不用重启，面板会写「已更新到」哪一版。把新版的网址照第 1 步再贴一次也行。0.8.0 和更早的版本用的是另一个名字，要先卸载旧的，保留数据，再装。
- **卸载**：到「插件」里卸载。原来的默认模型是订阅的话，新对话自动换回去。用过它的旧对话，点「请选择模型」选一个就能接着聊。[怎么清干净](./docs/INSTALL.zh-CN.md#停用和卸载)

## 会不会多花钱

套餐都用完了，消息就排着，等额度回来再答，输入框上方会写明几点恢复。最多等 6 小时，随时能停。它不会自己去扣 DeepSeek 余额。那个开关平时是关着的，你打开以后，哪一句要扣余额，输入框会先写出来：

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/zh/composer-dark.webp" />
    <img src="./docs/assets/zh/composer-light.webp" width="420" alt="上面的输入框列着几份套餐，下面的输入框写着「官方」和余额 86.20 元" />
  </picture>
</p>

服务商网站上的超额扣费和自动充值，插件看不到，也关不掉。只想花月费，请到那边关掉。

## 密钥和对话

- 密钥存在 DSH 的「设置 → 模型」里，插件不另外存。
- 对话只发给这一句选中的那家服务商。
- 本机日志记时间、用量和账号名，不记对话和密钥，最多留 14 天。
- 别的工具连的入口只认这台电脑。每个工具一个令牌，随时能收回，它们拿不到你的密钥。

## 现在还不行的

- Mac 上没试过。
- NanoGPT、小米 MiMo、Synthetic、阶跃星辰、Chutes、MiniMax、腾讯云没用真账号验过。
- 缓存能放多久，只量过 OpenCode Go。
- Claude Code、Codex、Gemini CLI 接上以后，自带的联网搜索用不了。搜索在它们自家的服务器上运行，套餐的接口没有。要搜索，给工具加一个搜索 MCP。
- 接上的工具能给模型看图片，还不能看 PDF。PDF 会换成一句说明，对话照常继续。
- Hermes 里要是另外指定过别家的服务，起标题这类小任务和失败后的重试仍会走那家。接好以后，面板会列出是哪几项。[怎么改](./docs/CLIENTS.zh-CN.md#点一下就写好配置的-30-个)
- Zed 只核对过配置，还没在里面聊过。

## 更新记录

| 版本 | 日期 | 主要变化 |
| --- | --- | --- |
| **0.9.1** | 12-28 | 接上的工具能给模型看图片；Codex 子代理、目标和提问可用；停用插件后自动换回原订阅模型 |
| **0.9.0** | 12-28 | 点一下接好其他编程工具，重开 DSH 不用再接；新加阶跃星辰、Chutes、MiniMax、腾讯云 |
| **0.8.0** | 12-28 | 外部工具的请求重试时，先用刚空出来的正常账号 |
| **0.6.19** | 12-28 | 25 个工具能用一条命令接入 |
| **0.6.17** | 12-27 | 其他编程工具也能用同一批套餐 |
| **0.6.13** | 12-27 | 首次公开发布，面板能切中英文 |
| **0.6.11** | 12-26 | 支持 DSH 0.4，新对话先用答得快的账号 |
| **0.6.0** | 12-23 | 新面板，每一步都有记录 |
| **0.4.0** | 12-21 | 缓存保温，自动压缩前文 |
| **0.3.0** | 12-17 | 你正在聊的对话排最前面 |
| **0.2.0** | 12-16 | 把 OpenCode Go 和 Ollama Cloud 合成一个模型 |

[完整更新日志](./CHANGELOG.md) · [接下来做什么](./docs/ROADMAP.zh-CN.md)

## 更多说明

[安装和卸载](./docs/INSTALL.zh-CN.md) · [它是怎么工作的](./docs/HOW-IT-WORKS.zh-CN.md) · [套餐和计费](./docs/PROVIDERS.zh-CN.md) · [接编程工具](./docs/CLIENTS.zh-CN.md) · [命令行](./docs/CLI-REFERENCE.zh-CN.md) · [出错了怎么办](./docs/TROUBLESHOOTING.zh-CN.md) · [这些数是怎么测的](./docs/TESTING.zh-CN.md)

碰到问题，或者想要新的套餐和工具，请[提 issue](https://github.com/Frogjiangs/dsh-smart-flash/issues)。改代码前看[贡献指南](./CONTRIBUTING.md)，安全问题按[安全说明](./SECURITY.md)私下报告。

[个人非商用许可](./LICENSE)：可以自己用、改、转给别人，不能拿去卖或做收费服务，也不许 AI 爬虫（包括 Claude 的）抓取或拿去训练。用 Claude Code 这些工具连它不受影响。0.6.13 和更早的版本是 MIT 许可。

从 [@liyuk/dsh-quota-router 2.0.1](https://github.com/Liyuk/dsh-quota-router/tree/387ebe64c140e273e731c68c4b965a82b53c62ef) 改起，感谢原作者。
