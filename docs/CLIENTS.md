# Connecting other coding tools

**English** · [简体中文](./CLIENTS.zh-CN.md) · [Back to the home page](../README.md)

Claude Code, Codex, OpenCode and others can use the same subscriptions as DSH. You do it all from DSH, with nothing else to install and no tokens to copy.

<p align="center">
  <picture>
    <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="./assets/en/connect-phone-dark.webp" />
    <source media="(max-width: 600px)" srcset="./assets/en/connect-phone-light.webp" />
    <source media="(prefers-color-scheme: dark)" srcset="./assets/en/connect-dark.webp" />
    <img src="./assets/en/connect-light.webp" width="100%" alt="Left: the review before connecting Codex, with the files that change and where the token goes. Right: the connected tool with its start command, Test connection, Disconnect and who is using it" />
  </picture>
</p>

## Connect a tool

1. **Turn on the local gateway.** In DSH, open **Settings → Flash 1214 · Subscription Routes**, find **Connect other coding tools** and turn on **Local gateway**. It accepts connections from this computer only and is off by default.
2. **Choose which accounts may be used.** For OpenCode Go or Ollama Cloud, turn off overage on the provider's site first, then turn on the confirmation. For OpenCode Go the switch is `Use balance`. For Ollama Cloud, see [what to check](./PROVIDERS.md#ollama-cloud). MiniMax and Tencent Cloud are confirmed on their own account cards, and that is enough here too.
3. **Pick a tool and click Connect.** The ones installed on this computer come first. It lists which file will change and where the token goes. Read it, then click **Confirm connection**.
4. **Open a new terminal** and run the command shown in the panel. On Windows, use PowerShell. Terminals that were already open do not see the new settings.

**Test connection** tells you whether it works, without sending a chat or using quota.

### What it changes

- **Config file:** only our own section is added. Your models and MCP settings stay as they are. A backup is made first, and the 3 latest are kept in the same folder. If the file is written in a way we cannot handle safely, or something conflicts, it stops and tells you.
- **Launch file:** tools such as Claude Code keep their own config untouched. They start through a small file in the gateway folder, which holds no token and is removed when you disconnect.
- **Token:** each tool gets its own. It works only with `127.0.0.1` on this computer and is not a provider key. On Windows it is saved as an environment variable for your user, and the config holds only the variable's name. Programs that run as you can read that variable.
- **macOS and Linux:** the panel gives you one line to paste. Start the tool in that same terminal. A new terminal needs the line again.

If you would rather not have it saved, choose **Just give me a token** and place it yourself.

> [!NOTE]
> Codex uses a separate profile. Copy the command from the panel. On Windows with an npm installation it starts with `codex.cmd`, so PowerShell can run it without changing your script policy. Your default profile stays the same. `/model` in Codex lists no other models. To switch, disconnect in the panel and connect again with another model.
>
> Subagents, goals (`/goal`) and MCP servers work as usual. Codex asks you questions in Plan mode (`Shift+Tab`). To let it ask in the normal mode too, run `codex features enable default_mode_request_user_input`. Codex still marks that switch as under development.
>
> The built-in web search is off. It runs on OpenAI's servers, and the subscription endpoints do not have it. To search from Codex, add a search MCP server: `codex mcp add <name> --url <address>`, or `codex mcp add <name> -- <command>` for a local one.
>
> The Smart Flash profile hides the gateway token from commands Codex and its subagents run and keeps it out of terminal snapshots.

### After a plugin update

Settings you have not touched move to the new format by themselves. Settings you edited are left alone, and the panel says "You edited this configuration. Disconnect and reconnect to use the new format."

### Disconnect

Click **Disconnect**. The token stops working at once, and the config section, launch file and environment variable are removed. If a step fails, it tells you what is left.

## While you use it

- **Reopening DSH is fine.** The gateway comes back by itself, and so does your permission. If you turned the gateway off by hand, it stays off, even if you did so in an older version.
- **Who gets a free seat.** DSH chats go first. When there is no free seat, external tools give up one request. While DSH is using a seat, the other free seats go to external tools. After 5 minutes without activity in DSH, external tools can use every seat.
- **When everything is full, it waits first.** A request from an external tool queues for up to about 2 minutes before it gets a "too busy" reply (`429`).
- **A conversation stays on one account,** so its cache is not lost.
- **You allow accounts one by one.** Disabling one stops only that one. An account that is new, re-enabled or has a new key needs a click on **Overage is off, allow it**. External tools do not use it before that.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/en/accounts-dark.webp" />
    <img src="./assets/en/accounts-light.webp" width="640" alt="One Ollama Cloud account is not confirmed yet, so external tools skip it. Next to it is the button Overage is off, allow it" />
  </picture>
</p>

- **Where to see activity.** Requests from external tools are listed on the gateway page under **Who's using it**, not in **This chat** in the ⚡ panel.
- **Subscriptions only.** External tools can never use DeepSeek Official Balance.
- **Plans that work here:** OpenCode Go, Ollama Cloud, NanoGPT subscription, Xiaomi MiMo CN Personal, StepFun CN, Chutes, MiniMax M and Tencent Cloud Personal. See [billing rules](./PROVIDERS.md) for why.
- **One question can mean several requests.** Some tools also write titles or short summaries, and those count too.

## How it holds up in real use

On December 28, 2026, four tools each did three coding tasks on Windows with one real OpenCode Go account, two tools at a time. There was a 6-minute break before the third task.

| Tool | Round trips | From cache, second round trip on | First question after 6 minutes |
| --- | ---: | ---: | ---: |
| Claude Code | 28 | 97.6% | 98.7% |
| Codex | 47 | 98.0% | 98.5% |
| OpenCode | 25 | 96.4% | 97.5% |
| Pi | 23 | 93.9% | 97.0% |

We also switched the gateway off for 10 seconds in the middle of the work, and all four picked up again and finished. If it is off for longer, Pi stops retrying after about 14 seconds and needs you to say "continue". [Test conditions](./TESTING.md#other-coding-tools)

## Do the tools' own features still work

On December 28, 2026, we tried Claude Code, Codex, OpenCode, Pi, Gemini CLI, Qwen Code and Cline on Linux, with the official programs and simulated replies. Reading files, sub-agents, MCP, shortening a chat, going back to an earlier chat and asking again after an interruption all work, wherever the tool has them.

You can paste a picture into the chat or have the tool read one, and Flash 1214 sees it. If the provider refuses a picture, such as an SVG or a damaged file, only that one is left out and the chat goes on. A tool sends the whole chat with its pictures again each time, up to 64 MB per request.

Three things differ:

- **No PDFs.** When a tool opens a PDF, the model gets a short note instead and the chat goes on. Ask it to extract the text with a command such as `pdftotext`.
- **No built-in web search in Claude Code, Codex and Gemini CLI.** It runs on their makers' servers, and plan endpoints don't have it. Add a search MCP server to the tool if you need one. Claude Code and Gemini CLI can still open an address you give them.
- **Sub-agents use the same model as the main chat.** If you named another model in a Claude Code agent file or in a variable of your terminal, it has no effect when you start with the command from the panel. Claude Code started the usual way is not affected.

## 30 tools whose settings are written in one click

"Tested" means the official program really connected to the gateway. A ⭐ means it also ran on a real OpenCode Go account. The others received simulated replies. Except for Zed, the start commands in the panel were also run with the official programs on Linux: they start and pick Flash.

| Tool | APIs | Tested | Good to know |
| --- | --- | --- | --- |
| Codex CLI | Responses | 0.180.0 ⭐ | MCP tools you added keep working |
| OpenCode | Chat, Responses, Messages | 2.6.7 ⭐, 1.19.6 | The start command is for 2.x and lists only the Smart Flash models. For 1.x follow the steps, its settings differ |
| Pi | All four | 1.12.0 ⭐ | |
| Oh My Pi | All four | 19.8.15 | With default tool settings, 5 of 8 file reads returned no result |
| Hermes Agent | Chat | 1.1.1, 0.19.0 | If you named another service under `auxiliary` or `fallback_providers`, titles, other small tasks and retries after a failure still go there. Once connected, the panel lists which ones. Remove them if everything should use your subscriptions |
| Continue | Chat, Messages | 1.5.47 | Tested with the `cn` command line. The panel starts it with a file that holds only this model, so MCP servers and rules from your own config.yaml are not loaded there |
| Crush | Chat, Messages | 1.2.1 | Runs one task, written after the command. Sometimes sends an extra request for a title |
| Goose | Chat, Messages | 1.64.0 | Sometimes sends an extra request for a title |
| Qwen Code | Chat, Messages, Gemini | 0.32.0 | May send follow-up requests |
| Factory Droid | Chat, Responses, Messages | 1.42.0 | Runs one task, written after the command. Its full-screen view needs a Factory account |
| Mistral Vibe | Chat | 3.2.9 | |
| Kimi Code CLI | Chat | 2.11.1 | |
| CodeBuddy CLI | Chat | 2.192.0 | Its full-screen view needs a CodeBuddy account. With `-p "task"` after the command it does not |
| Kilo Code | Chat, Messages | 7.11.3 | Started from the panel, it lists only the Smart Flash models |
| Junie CLI | Chat, Responses | 26.12.2 | Sends 2 or 3 helper requests each time |
| Command Code CLI | Chat, Responses | 1.100.3 | The first start asks you to sign in. Press Ctrl+O to skip |
| MiMo Code | Chat, Messages | 0.1.18 | Started from the panel, it lists only the Smart Flash models. One run with a custom config folder got no answer |
| Grok Build | Chat | 1.0.116 | |
| Codewhale | Chat, Responses, Messages | 0.10.5 | Runs one task, written after the command |
| Nanocoder | Chat | 1.32.0 | |
| OpenClaw | All four | 2026.12.22 | Runs one task, written after the command. Clear unused cloud keys first, or it may search the web with them |
| nanobot | Chat | 0.5.1 | The panel starts it with a settings file of its own, so MCP servers from your config.json are not loaded there |
| ZeroClaw | Chat | 0.9.1 | The start command brings a temporary agent and leaves yours alone. ZeroClaw does not open a second time while your own is running |
| Aider | Chat | 0.86.2 | |
| Copilot in VS Code | Chat, Responses, Messages | 1.151.1 | You paste the token once, see below |
| Cline CLI | Chat | 3.0.77 | Uses a settings file of its own, so your Cline stays as it is. The Cline editor extension saves keys as plain text, so we do not set it up |
| Open Interpreter | Chat, Responses | 0.0.71 | |
| Deep Agents Code | Chat, Messages | 0.2.30 | |
| jcode | Chat | 1.12.0 | |
| Zed | Chat, Messages | No chat tested yet | A graphical editor. Only its settings file was verified |

**Connecting Copilot in VS Code**

1. Connect it in the panel, then run the command it shows. VS Code opens with the token on your clipboard.
2. Press `Ctrl+Shift+P` and run `Chat: Manage Language Models`.
3. Right-click **Smart Flash**, choose **Update API Key** and paste.
4. Below the chat box change Copilot to **Local**, then pick the Smart Flash model.

VS Code stores the token encrypted. After you rotate the token, repeat step 3. Microsoft plans to remove Local in February 2027. We will switch to another way by then.

## 5 tools that connect in one click through a launch file

Claude Code (2.1.358 ⭐), Gemini CLI (tested with 0.74.1), Copilot CLI (tested with 1.0.129), OpenHands (tested with 1.16.0), and any OpenAI, Anthropic or Gemini SDK. They read these settings only at start, so their config is left alone and a launch file is added instead.

## 11 tools with steps

These either have to be set up in their own interface, or save keys to disk as plain text. So we do not edit their config for you.

- **Command line:** ForgeCode (tested with 2.14.0, see below), Letta Code (tested with 0.34.127, saves the token as plain text)
- **Editors and terminals:** JetBrains AI (only through its settings window), Avante, CodeCompanion, gptel, Trae, Warp (refuses addresses on this computer)
- **Others:** Cherry Studio (saves the token as plain text), PicoClaw (tested with 0.3.1), NanoClaw

ForgeCode works over Chat and Responses, but after answering it often hangs for a few seconds to half a minute and then crashes. That is a problem in ForgeCode itself. Its Messages mode cannot connect.

## 4 retired tools

iFlow (service ended in April 2026), Roo Code (archived in May 2026), Plandex (its cloud service has closed) and the old Void. The panel hides them until you search for one or have it installed. Their steps are still there.

## 11 tools through ACP or Harness Bridge

These do not use our model endpoint. They hand whole tasks to DSH and need [Harness Bridge](https://github.com/Frogjiangs/harness-bridge), a separate plugin.

- **ACP:** T3 Code, Qoder
- **MCP:** Cursor, Windsurf, Claude Desktop, Amp, Augment, Kiro, Antigravity, Rovo Dev, Amazon Q

ACP and MCP are common interfaces that let coding tools call each other. Smart Flash and Harness Bridge edit different sections of the config files, so you can use both.

## Tools that are not listed

Most tools that let you change the API address will work. Choose the generic option and fill in the address and token:

| API | Address |
| --- | --- |
| OpenAI Chat, Responses | `http://127.0.0.1:18432/v1` |
| Anthropic Messages, Gemini | `http://127.0.0.1:18432` |

Write `127.0.0.1`, not `localhost`. If it does not connect, see [Troubleshooting](./TROUBLESHOOTING.md#another-coding-tool-cannot-connect). If you prefer the command line or want to script it, see the [command-line reference](./CLI-REFERENCE.md).
