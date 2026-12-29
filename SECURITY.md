# Security policy

**English** · [简体中文](#安全说明)

## Report a problem

Please do not open a public issue for leaked keys, unexpected charges or other security problems. Use **Security → Advisories → Report a vulnerability** in this repository instead.

Include your Smart Flash version, your system and the steps to reproduce it. The output of `smart-flash diag` helps and leaves out private details. Never include API keys, gateway tokens, credential files or raw logs.

We aim to reply within 72 hours and to reproduce the problem within 7 days. Details are published after a fix is available.

## Supported versions

Only the latest public release gets security fixes. Please update before you report.

## What the plugin promises

A way around any of these counts as a security problem:

- **No surprise spending.** When subscription quota runs out, requests wait or are refused. They never move to pay-as-you-go on their own. DeepSeek Official Balance is off by default. External tools, Harness Bridge, tasks from T3, titles and cache warming can never use it.
- **Unclear plans stay unused.** If a provider's API cannot show whether extra charges are off, the plan is not used for chats. Plans that ask for your confirmation on the account card are the exception. Each account is used only after you confirm what the card says about extra charges. A new key, or turning the account off and on again, needs a new confirmation, and unticking it stops the account at once.
- **Only this computer.** The local gateway is off by default and listens on `127.0.0.1` only. Requests from web pages and other machines are refused.
- **The gateway does not store readable tokens.** It keeps a fingerprint and a short prefix. When you connect a tool on Windows, the token goes straight into a user environment variable and is not shown. A token you ask for yourself is shown once.
- **Config files stay yours.** Tools are configured without writing secrets into their files. Existing files are backed up first, links are refused, and only our own section is changed or removed.
- **No usage data.** The plugin collects no statistics and reports nothing to its author.
- **Update checks ask only GitHub.** Once a day it looks at which release of this repository is the latest and sends nothing about you. You can switch this off in the panel. A new version is installed only if it matches its checksum.
- **Quota checks go to fixed addresses.** They use HTTPS, follow no redirects and never include your chats.

## What it cannot control

- Overage and auto top-up are switches on the provider's site. The plugin cannot see or change them.
- A tool that is given a provider key may contact that provider directly, without passing through Smart Flash.
- Other programs running under your user account can read your environment variables. On Windows, that includes the local gateway token of a connected tool. It works only on this computer and stops working when you disconnect the tool.

## Check your download

Install only from the address in the [install guide](./docs/INSTALL.md#install-inside-dsh) or from this repository's releases. The project is not on npm, so a package with this name there is not ours. Package files are not code-signed, so compare them with `SHA256SUMS`, as shown in the [install guide](./docs/INSTALL.md#verify-and-install-with-powershell). Decline install scripts. The plugin has none.

---

## 安全说明

**发现问题。** 密钥泄露、多扣钱这类安全问题，请不要发公开 issue。在本仓库点 **Security → Advisories → Report a vulnerability** 私下报告，写明版本、系统和复现步骤。可以附上 `smart-flash diag` 的输出，不要附密钥、令牌、凭据文件或日志原文。我们尽量在 72 小时内回复，7 天内复现，修好以后再公开。

**支持的版本。** 只有最新的公开版本会得到安全修复，报告前请先升级。

**插件保证的事：**

- 订阅额度用完就等待或拒绝，不会自动转成按量付费。官方余额默认关闭，外部工具、Harness Bridge、T3 派来的任务、起标题和保温永远用不到它。
- 查不清会不会另外扣费的套餐，不拿来跑对话。要你在账号卡片里确认的套餐例外：每个账号都要你看过卡片上的扣费说明、打勾确认才用。换了密钥，或者停用后再打开，要重新确认。取消打勾马上停用。
- 本机网关默认关闭，只接受这台电脑的连接，拒绝网页和其他机器。
- 网关只存令牌的指纹和开头几位。在 Windows 上点「接好」时，令牌直接存进用户环境变量，不显示出来；你自己要的令牌只显示一次。
- 给其他工具写配置时，不把密钥写进文件。改之前先备份，不碰链接文件，只动自己那一段。
- 不收集使用统计，也不向作者上报任何信息。
- 查新版只问 GitHub：每天看一次本仓库最新是哪一版，不带你的任何信息，在面板里能关。下载的新版和校验值对得上才装。
- 查余量只访问固定的官方地址，不跟随跳转，不带你的对话。

**它管不到的事：**

- 服务商网站上的超额扣费和自动充值。
- 工具自己拿着服务商密钥直接连云端。
- 同一个系统用户下的其他程序能读到你的环境变量，在 Windows 上也包括已接好的工具的本机令牌。这个令牌只在这台电脑上有效，断开后立刻作废。

**核对下载。** 只用[安装说明](./docs/INSTALL.zh-CN.md#在-dsh-里安装)里的网址，或者只从本仓库的发布页下载。本项目不在 npm 上，那里要是有同名的包，不是我们的。安装包没有代码签名，请[核对 SHA256SUMS](./docs/INSTALL.zh-CN.md#用-powershell-核对并安装)。遇到要求允许安装脚本的提示请拒绝，本插件没有安装脚本。
