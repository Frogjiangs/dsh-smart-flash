<div align="center">
  <img src="./docs/assets/logo.svg" width="84" height="84" alt="DSH Smart Flash logo" />
  <h1>DSH Smart Flash</h1>
  <p><strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a></p>
  <h3>Use all your coding plans as one, inside DSH</h3>
  <p>
    <a href="https://github.com/Frogjiangs/dsh-smart-flash/releases/latest"><img src="https://img.shields.io/badge/download-v0.9.1-2563eb?style=flat-square" alt="Latest release" /></a>
    <a href="./docs/INSTALL.md"><img src="https://img.shields.io/badge/DSH-0.3_%7C_0.4-0ea5e9?style=flat-square" alt="Works with DSH 0.3 and 0.4" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-noncommercial-64748b?style=flat-square" alt="Personal, noncommercial license" /></a>
  </p>
  <p><a href="#install">Install</a> · <a href="#which-plans-work">Plans</a> · <a href="#which-coding-tools-connect">Coding tools</a> · <a href="#can-it-cost-me-extra">Cost</a> · <a href="#what-doesnt-work-yet">What doesn’t work yet</a></p>
</div>

DeepSeek Harness (DSH) is a desktop coding tool, and this is a free, noncommercial plugin for it, with its source in the open. You add the monthly plans you already have. The plugin picks one for each chat and carries on with the next when that runs out. While you are away it keeps the provider’s saved copy of your chat alive, so coming back doesn’t mean rereading everything. Claude Code, Codex and other tools can use the same plans.

You need DSH 0.3 or 0.4 for Windows and at least one plan. In DSH, open **Plugins → Add plugin** and paste this:

```text
https://github.com/Frogjiangs/dsh-smart-flash/releases/download/v0.9.1/dsh-smart-flash-0.9.1.tgz
```

## What changes once it is installed

### After an hour away, the chat isn’t read from the top

Every question sends the whole chat to the provider again. What it has just read stays in a cache for a while, and reading from there counts as 1/50 of reading it fresh. After too long, it is cleared.

<p align="center">
  <picture>
    <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="./docs/assets/en/idle-phone-dark.svg" />
    <source media="(max-width: 600px)" srcset="./docs/assets/en/idle-phone-light.svg" />
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/en/idle-mid-dark.svg" />
    <img src="./docs/assets/en/idle-mid-light.svg" width="100%" alt="Two chats of the same length, both left at 8:12 and both asked one more question at 9:18. With keep-warm on it was refreshed twice and 34,560 of 34,775 tokens came from cache. With it off all 34,914 tokens were read again. Below, how often the cache was gone after this long: up to 20 min 0/177, 30 min 1/80, 45 min 2/42, 60 min 6/52, 75 min 2/9, 90 min 2/18, 120 min 7/8, 3 hours or more 30/30" />
  </picture>
  <br />
  <sub>December 28, on a real OpenCode Go account. Of three pairs like this, all three chats with keep-warm on were still cached. One of the three without it was gone, and that is the pair shown. Tokens are how models count text.</sub>
</p>

So the plugin refreshes an idle OpenCode Go chat every 30 minutes, for up to 3 hours. Each refresh asks for a single token back and uses about 1/50 of a full reread. You won’t see it in the chat, and you can turn it off in the panel. We haven’t measured other providers yet, so their chats are refreshed every 4 minutes.

### A chat stays with the account that knows it

The cache belongs to one account, so a chat keeps using that account until it is full. We logged 1,162 steps of our own work: 97.9% of the input came from cache, and the first word usually took 0.8 to 1.7 seconds.

Twice, a chat landed on an account that had never seen it. One had to reread 196,000 tokens, and the first word took 18.9 seconds. The other reread 438,000 and took 86.6 seconds. Both times include queueing and retries.

### The panel shows what is left and what you saved

It opens from the ⚡ at the bottom right of the message box.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/en/panel-dark.webp" />
    <img src="./docs/assets/en/panel-light.webp" width="400" alt="The plugin’s panel: what is left of each plan for 5 hours, the week and the month, cache hits and time to first token, savings this month, and the Official Balance switch" />
  </picture>
  <br />
  <sub>Sample accounts and numbers.</sub>
</p>

- When a plan runs out, your next message goes to another one. You don’t switch anything or send it twice.
- However many background tasks are running, the chat you are typing in goes first.
- “Saved” is what the cached reading would have cost at DeepSeek’s off-peak list price, minus the cost of keeping chats warm.

## Which plans work

“Chat” is chatting in DSH. “Tools” is Claude Code, Codex and the others.

| Plan | Chat | Tools | What to do first |
| --- | :---: | :---: | --- |
| **OpenCode Go** | Yes | Yes | On a new account, select `Global` under `Settings › Privacy › Regions` in the console. Turn off `Use balance` before other tools use it |
| **Ollama Cloud** | Yes | Yes | Before other tools use it, make sure overage is off and at least $1 of included credit is left |
| **NanoGPT subscription** * | Yes | Yes | Keep overage off. It is checked every time |
| **Xiaomi MiMo** CN Personal * | Yes | Yes | Pick a MiMo model in the model menu. This plan has no Flash 1214 |
| **StepFun Step Plan** CN * | Yes | Yes | Use a key from a personal account. Flash can take up to 10% of the plan each month |
| **Chutes subscription** * | Yes | Yes | $10 a month or more, prepaid balance at $0, invoice billing off |
| **MiniMax M** CN and Global * | Yes | Yes | Turn off automatic credit pack deduction, then tick the box on the account card |
| **Tencent Cloud Token Plan** Personal * | Yes | Yes | Confirm on the account card that it is the Personal edition |
| **Command Code** | Yes | No | |
| **Synthetic** * | Yes | No | |
| Kimi Code | Quota only | No | Its API doesn’t say whether going over the plan costs extra |
| Qwen Token Plan, Bailian, Volcengine Ark | No | No | No way to tell whether they keep charging after the plan runs out |
| Baidu Qianfan Token Plan Personal | No | No | No Flash 1214, and its quota can’t be read |
| GLM Coding Plan | No | No | Only allowed in listed tools, and DSH isn’t one of them |

\* Built from the official docs and not checked with a real account yet. Addresses, key formats and billing rules are in the [notes on each provider](./docs/PROVIDERS.md).

**Thinking of two accounts with one provider? Read its terms first.** OpenCode, NanoGPT, Command Code, Ollama and Chutes forbid using several accounts to get around usage limits, and breaking that can get an account closed. The plugin is meant for plans from different providers. [What each one says](./docs/PROVIDERS.md#several-accounts-from-one-provider)

## Which coding tools connect

In DSH, open **Settings → Flash 1214 · Subscription Routes** and turn on **Connect other coding tools**. Pick a tool, click **Connect**, check which files it will change, then run the command it gives you in a new terminal. **Disconnect** removes everything it wrote.

**One click, 35 of them.** The four in bold have run on a real account.

<table>
<tr><td><b>Claude Code</b></td><td><b>Codex CLI</b></td><td><b>OpenCode</b></td></tr>
<tr><td><b>Pi</b></td><td>Gemini CLI</td><td>Copilot CLI</td></tr>
<tr><td>Copilot in VS Code</td><td>Cline CLI</td><td>Hermes Agent</td></tr>
<tr><td>OpenClaw</td><td>OpenHands</td><td>Qwen Code</td></tr>
<tr><td>Kimi Code CLI</td><td>CodeBuddy CLI</td><td>MiMo Code</td></tr>
<tr><td>Goose</td><td>Aider</td><td>Continue</td></tr>
<tr><td>Crush</td><td>Zed</td><td>Kilo Code</td></tr>
<tr><td>Factory Droid</td><td>Junie CLI</td><td>Mistral Vibe</td></tr>
<tr><td>Grok Build</td><td>Command Code CLI</td><td>Open Interpreter</td></tr>
<tr><td>Deep Agents Code</td><td>Oh My Pi</td><td>Codewhale</td></tr>
<tr><td>Nanocoder</td><td>nanobot</td><td>ZeroClaw</td></tr>
<tr><td>jcode</td><td>SDKs (OpenAI, Anthropic, Gemini)</td></tr>
</table>

**Fill it in yourself with our steps, 11.**

<table>
<tr><td>JetBrains AI</td><td>Trae</td><td>Warp</td></tr>
<tr><td>Cherry Studio</td><td>ForgeCode</td><td>Letta Code</td></tr>
<tr><td>Avante</td><td>CodeCompanion</td><td>gptel</td></tr>
<tr><td>PicoClaw</td><td>NanoClaw</td></tr>
</table>

**Needs [Harness Bridge](https://github.com/Frogjiangs/harness-bridge) as well, 11.**

<table>
<tr><td>Cursor</td><td>Windsurf</td><td>Claude Desktop</td></tr>
<tr><td>Kiro</td><td>Antigravity</td><td>Amp</td></tr>
<tr><td>Augment</td><td>Amazon Q</td><td>Rovo Dev</td></tr>
<tr><td>T3 Code</td><td>Qoder</td></tr>
</table>

Anything else that lets you change its API address will probably work too. The [full list](./docs/CLIENTS.md) has the version we tested and what to watch for.

Four tools did three coding jobs each on one real OpenCode Go account:

| Tool | Round trips | From cache (second turn on) | From cache (after 6 idle min) |
| --- | ---: | ---: | ---: |
| Claude Code | 28 | 97.6% | 98.7% |
| Codex | 47 | 98.0% | 98.5% |
| OpenCode | 25 | 96.4% | 97.5% |
| Pi | 23 | 93.9% | 97.0% |

Halfway through we switched the DSH side off for 10 seconds. All four picked up where they were and finished.

## Install

1. In DSH, click **Plugins** on the left, then **Add plugin** at the top right. Paste this address and click **Install**:

   ```text
   https://github.com/Frogjiangs/dsh-smart-flash/releases/download/v0.9.1/dsh-smart-flash-0.9.1.tgz
   ```

   <picture>
   <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/en/step-add-dark.webp" />
   <img src="./docs/assets/en/step-add-light.webp" width="560" alt="The Add plugin window in DSH with the address pasted in" />
   </picture>

2. When it says **Installed**, click **Enable now**.
3. Click **New Session**. No restart is needed. Click ⚡ at the bottom right of the message box, then **Add account**. Choose your plan and paste its key. You create the key on the provider’s site. For OpenCode Go that is `opencode.ai/console`.
4. Click **Select** and send a message. Open ⚡ again and scroll down. **This chat** shows which account answered.

- **Update:** when there is a new version, the top of the ⚡ panel says so. Click **Update** and it switches over, usually without a restart, then says which version you are on. Pasting the new version’s address as in step 1 works too. Versions up to 0.8.0 had a different name, so uninstall those first, keep the data, then install.
- **Uninstall:** remove it under **Plugins**. New chats go back to your old default model if that was a subscription. In older chats that used it, click **Select model** and pick one to carry on. [Removing every trace](./docs/INSTALL.md#disable-or-uninstall)

## Can it cost me extra?

When every plan is used up, your message waits for quota to come back, and a line above the message box says when that is. It waits up to 6 hours, and you can stop it at any time. It does not turn to your DeepSeek balance on its own. That switch is off until you turn it on. After that, the message box tells you before a message that would be charged:

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/en/composer-dark.webp" />
    <img src="./docs/assets/en/composer-light.webp" width="420" alt="The upper message box lists several plans. The lower one says Official and shows the balance" />
  </picture>
</p>

The plugin can’t see or turn off overage and automatic top-ups on the provider’s site. If you only want to pay the monthly fee, turn them off there.

## Keys and chats

- Keys stay in DSH under **Settings → Models**. The plugin keeps no copy.
- A chat goes only to the provider picked for that message.
- The log on your computer has times, usage and account names, but no chats and no keys. It is kept for up to 14 days.
- Other tools connect to an address that only this computer can reach. Each gets its own token, which you can take back at any time. They never see your keys.

## What doesn’t work yet

- We haven’t tried it on a Mac.
- NanoGPT, Xiaomi MiMo, Synthetic, StepFun, Chutes, MiniMax and Tencent Cloud haven’t been checked with a real account.
- Cache lifetime is only measured for OpenCode Go.
- Claude Code, Codex and Gemini CLI lose their built-in web search when connected. It runs on their makers’ servers, and plan endpoints don’t have it. Add a search MCP server to the tool if you need one.
- Connected tools can show the model pictures, but not PDFs. A short note takes the place of a PDF and the chat goes on.
- If you named another service inside Hermes, titles, other small tasks and retries after a failure still go there. Once connected, the panel lists which ones. [How to change that](./docs/CLIENTS.md#30-tools-whose-settings-are-written-in-one-click)
- For Zed we only checked the settings. Nobody has chatted from it yet.

## Releases

| Version | Date | What changed |
| --- | --- | --- |
| **0.9.1** | Dec&nbsp;28 | Connected tools can show pictures to the model; Codex subagents, goals and questions work; disabling safely restores your previous subscription model |
| **0.9.0** | Dec&nbsp;28 | One click connects other coding tools, and they stay connected after DSH restarts. StepFun, Chutes, MiniMax and Tencent Cloud added |
| **0.8.0** | Dec&nbsp;28 | Retried requests from other tools go to a healthy account that has just become free |
| **0.6.19** | Dec&nbsp;28 | One command connects any of 25 tools |
| **0.6.17** | Dec&nbsp;27 | Other coding tools can use the same plans |
| **0.6.13** | Dec&nbsp;27 | First public release, with the panel in English and Chinese |
| **0.6.11** | Dec&nbsp;26 | DSH 0.4 supported. New chats start on the account that answers fastest |
| **0.6.0** | Dec&nbsp;23 | New panel, with a record of every step |
| **0.4.0** | Dec&nbsp;21 | Chats are kept warm and long ones are compacted |
| **0.3.0** | Dec&nbsp;17 | The chat you are typing in goes first |
| **0.2.0** | Dec&nbsp;16 | OpenCode Go and Ollama Cloud become one model |

[Full changelog](./CHANGELOG.md) · [What’s next](./docs/ROADMAP.md)

## More

[Install and uninstall](./docs/INSTALL.md) · [How it works](./docs/HOW-IT-WORKS.md) · [Plans and billing](./docs/PROVIDERS.md) · [Connecting tools](./docs/CLIENTS.md) · [Command line](./docs/CLI-REFERENCE.md) · [Troubleshooting](./docs/TROUBLESHOOTING.md) · [How these numbers were measured](./docs/TESTING.md)

If something is off, or you want another plan or tool supported, [open an issue](https://github.com/Frogjiangs/dsh-smart-flash/issues). Read the [contributing guide](./CONTRIBUTING.md) before changing code, and report security problems privately as described in [SECURITY](./SECURITY.md).

[Personal, noncommercial license](./LICENSE): use it, change it and pass it on, but do not sell it or build a paid service on it. AI crawlers, Claude's included, may not collect it or train on it. Connecting tools such as Claude Code to it is fine. Versions up to 0.6.13 were under the MIT license.

Started from [@liyuk/dsh-quota-router 2.0.1](https://github.com/Liyuk/dsh-quota-router/tree/387ebe64c140e273e731c68c4b965a82b53c62ef), with thanks to its author.
