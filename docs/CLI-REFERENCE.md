# Command-line reference

**English** · [简体中文](./CLI-REFERENCE.zh-CN.md) · [Back to the home page](../README.md)

You normally do not need this page. [Clicking in the panel](./CLIENTS.md) is enough to connect a tool. Read on if you want to script things, configure many machines or simply prefer commands.

## Where the command is

Installing the DSH plugin does **not** add a `smart-flash` command to your computer. There are three ways to use it:

- **Copy a command from the panel.** It includes the full path, so you can paste and run it.
- **Run the copy inside the plugin.** Nothing else to install, and the same line works in PowerShell and in macOS or Linux terminals. Replace `scan` with the command you need:

```sh
node "$HOME/.dsh/profiles/desktop/node_modules/dsh-smart-flash/scripts/smart-flash-cli.mjs" scan
```

- **Install a separate copy.** To type `smart-flash` anywhere, install it globally:

```sh
npm install -g --ignore-scripts --legacy-peer-deps https://github.com/Frogjiangs/dsh-smart-flash/releases/download/v0.9.18/dsh-smart-flash-0.9.18.tgz
```

npm only does the installing here. The file comes from GitHub Releases, and this project is not on npm.

The last two need Node.js 24.x from `24.22.3`, or `26.13.1` and later. Keep `--legacy-peer-deps`, otherwise npm looks for packages that exist only inside DSH. This copy is the command line only and does not touch the plugin in DSH. Install it again after you update the plugin.

The rest of this page writes `smart-flash`. Every command accepts `--lang zh` for Chinese, `--json` for scripts and `--help`. The exit code is `0` on success and `1` on failure.

> [!IMPORTANT]
> Put only the names of environment variables on the command line, never a token or key.

## Overview

| Command | What it does | Changes files? |
| --- | --- | --- |
| `scan` | Lists the tools installed on this computer | No |
| `init` | Shows or writes the config for a tool | Only with `--write` |
| `remove` | Takes out what was written | Yes, after a backup |
| `doctor` | Checks one tool's config and connection | No |
| `status` | Checks the gateway and token | No |
| `probe` | Shows what is left on a subscription | No |
| `caps` | Limits a single tool | Listing is read-only. Edits write the limits file. Resetting a damaged file also creates a backup |
| `diag` | Creates a report you can paste into an issue | No |
| `completion` | Prints a shell completion script | No |
| `paths` | Shows the config, state and log folders | No |

None of them sends a chat or uses quota. `probe` goes online to read quota, `status` and `doctor` talk to this computer only, and the rest stay offline.

## Connect a tool by hand

Using Pi as an example: turn on the local gateway in DSH and issue a token for Pi. Then put it into the current terminal:

```powershell
# Windows PowerShell, input stays hidden
$v = Read-Host 'Smart Flash token' -AsSecureString
Set-Item Env:SMART_FLASH_TOKEN ([Net.NetworkCredential]::new('', $v).Password); Remove-Variable v
```

```sh
# macOS and Linux, input stays hidden
read -r -s -p 'Smart Flash token: ' SMART_FLASH_TOKEN; printf '\n'; export SMART_FLASH_TOKEN
```

Write the config and check it:

```sh
smart-flash init pi --write --dry-run
smart-flash init pi --write
smart-flash doctor pi
```

When you are done with it, run `smart-flash remove pi` and revoke the token in DSH.

## init

```sh
smart-flash init --list [--category cli|ext|ide|framework|mcp]
smart-flash init <tool> [--wire chat|responses|messages|gemini] [--port PORT] [--model ID]
  [--token-env NAME] [--shell sh|pwsh] [--opencode-version 1|2]
  [--context-window TOKENS] [--max-output-tokens TOKENS] [--images] [--write [--dry-run]]
```

Without `--write` it only shows the config and steps. Defaults: port `18432`, model `deepseek-v4.1-flash-1214`, variable `SMART_FLASH_TOKEN`.

- **Several tools at once:** each tool has its own token, so give each a different variable with `--token-env`. Nanocoder and OpenClaw need upper-case names.
- **Before writing** it checks the path. It stops at links, conflicting settings and an existing `.bak`. Clicking **Connect** in the panel is not bound by this and keeps the 3 latest backups.
- Set `--context-window` to the model's published context size. **Connect** fills in known limits automatically so tools such as Claude Code can compact the chat early. Codex can lower its default window but cannot raise it. Gemini CLI and OpenHands have no window setting.
- `--max-output-tokens` reserves up to half the window for output. It works with Claude Code, OpenCode, Pi, Oh My Pi, Hermes, Continue, Qwen Code, CodeBuddy, Kimi Code, Codewhale, Kilo Code, MiMo Code, Droid, Copilot BYOK, Copilot CLI, Zed, OpenClaw, nanobot, ZeroClaw and Aider. Crush and Deep Agents support it only over Messages. Run `smart-flash init --help` for the client IDs.
- `--images` tells the tool that the model takes pictures. Flash 1214 does. **Connect** sets it automatically.

## remove

```sh
smart-flash remove <tool> [--dry-run]
```

Removes only the section Smart Flash added. Models and MCP settings you added later stay. The previous file is saved as `.remove.bak`. For Zed, OpenClaw, nanobot, ZeroClaw and Aider, repeat the options you used with `init`, or you will get `CONFIG_CONFLICT`.

## doctor

```sh
smart-flash doctor [tool] [--offline] [--wire ...] [--port PORT] [--model ID] [--token-env NAME]
```

Checks the config, the token format, whether the gateway is on, and whether the model and API are allowed. `--offline` skips only the local `127.0.0.1` network probe; it still checks the token environment variable and your local config files (when the token is unset, each config line still reports pass or fail as usual — copy and set `SMART_FLASH_TOKEN` from the Smart Flash panel to clear `TOKEN_MISSING`). If it says the Codex entry is in an older form, run `smart-flash init codex-cli --write` once more to update it.

## status

```sh
smart-flash status [--port PORT] [--token-env NAME] [--probe-wires]
```

First tries without the token to make sure the gateway is really on the other end, then sends it and lists the available models with their output limits. It connects directly and ignores system proxies. `--probe-wires` adds a few checks, including that a wrong token is refused.

## scan

```sh
smart-flash scan [--all]
```

Read-only check of client configs and Smart Flash or Bridge markers inside your home folder (without following links). It changes no files, runs no programs and does not go online. `--all` also lists tools that are not installed.

## probe

```sh
smart-flash probe <plan> [--key-env NAME]
smart-flash probe --format-sample
```

Plans: `go`, `ollama`, `nanogpt`, `mimo`, `command-code`, `synthetic`, `stepfun`, `stepfun-global`, `zenmux`, `chutes`, `kimi-code-plan-cn`, `kimi-code-plan-global`, `minimax-m-plan-cn`, `minimax-m-plan-global`. The default variable is `SMART_FLASH_API_KEY`. Keep provider keys separate from the gateway token. `--format-sample` works offline.

- `smart-flash probe stepfun-global` checks whether the account is prepaid. It cannot show remaining credits.
- `smart-flash probe zenmux` reads `ZENMUX_MANAGEMENT_KEY` and shows the 5-hour and 7-day windows. Use a management key from the same account. `--key-env NAME` selects a different variable. A chat key cannot read usage.

## caps

```sh
smart-flash caps list
smart-flash caps set openclaw --max-concurrent 1 --max-per-window 20
smart-flash caps clear openclaw
```

Limits how many requests a tool can run at once (1 to 32) and how many it can start in 10 seconds (1 to 600). Without a setting there is no limit. Restart the gateway after a change. Chats in DSH are not affected.

Run `smart-flash paths --json` to locate `stateDir`. Limits are stored in `gateway/client-caps.v1.json` under that directory. Update any separately installed global CLI first. Older versions can reset limits without saving a backup.

- **Home-folder boundary.** For safety, `smart-flash caps` only reads and writes `gateway/client-caps.v1.json` inside your home folder without symlinks or hard links. Even when `DSH_HOME` points outside your home folder (which `smart-flash paths` still displays), `caps` refuses it with `CONFIG_UNSAFE`.
- **Unsupported format or over 64 entries.** For `STORE_UNSUPPORTED`, keep the original file. Use the version that saved it or upgrade Smart Flash. Some limits may not apply. The current CLI refuses to rewrite the file.
- **Damaged file.** `smart-flash caps list --json` can succeed with `"unreadable": true`. Check that field in scripts. Repair the file manually, or run `smart-flash caps clear --all` only if you want to reset every limit. The current CLI first saves `client-caps.v1.json.<id>.bak` in the same folder. If backup fails, the original stays intact.
- **Clearing readable settings.** `smart-flash caps clear --all` removes only the limits this version recognises. Make your own backup first if you want to undo the change.

## diag

```sh
smart-flash diag
```

Creates a report of up to 8 KB with tokens, email addresses, paths and user names removed. Read it once yourself before you share it.

## completion

```sh
eval "$(smart-flash completion bash)"                                  # Bash
eval "$(smart-flash completion zsh)"                                   # Zsh
smart-flash completion fish | source                                   # Fish
smart-flash completion pwsh | Out-String | Invoke-Expression           # PowerShell
```

## Common error codes

| Code | Meaning | What to do |
| --- | --- | --- |
| `CONFIG_CONFLICT` | A different entry with the same name exists, or `remove` got other options than `init` | Compare with the preview and resolve it by hand, or repeat the original options |
| `CONFIG_INVALID` | The file cannot be edited safely as written | Add the previewed section yourself |
| `CONFIG_UNSAFE` | The path is a link, leads outside your home folder (including `DSH_HOME` outside `$HOME` for `caps`), or is not writable | Keep the file inside your home folder without links and check its permissions |
| `BACKUP_EXISTS` | An earlier backup is still there | Move the old `.bak` or `.remove.bak` away |
| `WRITE_UNSUPPORTED` | This tool cannot be configured automatically | Follow the steps from `init` |
| `INVALID_TOKEN_ENV` | The variable name must be upper case | Use an upper-case name |
| `GATEWAY_OFF` | The local gateway is off | Turn it on in DSH |
| `TOKEN_MISSING`, `TOKEN_INVALID` | No token found, or it has the wrong format | Open a new terminal or set the variable again |
| `STORE_CORRUPT` | The limits file is damaged | See [repair and backup options](#caps) |
| `STORE_UNSUPPORTED` | This version cannot read the format or number of entries | Keep the file. Use a compatible version and restart the gateway |
| `STORE_BUSY` | Another process has the limits file open | Retry shortly. After all Smart Flash processes exit, remove only a stale `gateway/client-caps.v1.json.lock` |

For the fields of `--json`, see [JSON and storage formats](./SCHEMA-CONTRACTS-V1.md).
