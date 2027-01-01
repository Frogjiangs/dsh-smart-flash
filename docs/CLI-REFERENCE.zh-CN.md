# 命令行参考

[English](./CLI-REFERENCE.md) · **简体中文** · [回到主页](../README.zh-CN.md)

平时用不到这一页，[在面板里点](./CLIENTS.zh-CN.md)就能接好工具。想写脚本、批量配置，或者喜欢敲命令，再往下看。

## 命令在哪

装好 DSH 插件以后，电脑上**不会**多出 `smart-flash` 这个命令。有三种用法：

- **直接复制面板里的命令。** 面板给出的命令带着完整路径，粘贴就能跑。
- **直接跑插件里的那份。** 不用另外装，PowerShell 和 macOS、Linux 的终端都能用。把最后的 `scan` 换成你要的命令：

```sh
node "$HOME/.dsh/profiles/desktop/node_modules/dsh-smart-flash/scripts/smart-flash-cli.mjs" scan
```

- **单独装一份。** 想在任何地方敲 `smart-flash`，装到全局：

```sh
npm install -g --ignore-scripts --legacy-peer-deps https://github.com/Frogjiangs/dsh-smart-flash/releases/download/v0.9.18/dsh-smart-flash-0.9.18.tgz
```

这里只是用 npm 来安装，文件来自 GitHub Releases（发布页）。本项目不在 npm 上。

后两种都需要 Node.js `24.22.3` 以上的 24.x，或 `26.13.1` 以上。`--legacy-peer-deps` 不能省，不然 npm 会去找只有 DSH 里才有的包。这份只有命令行，不会改动 DSH 里的插件。以后插件升级了，这份也要重新装。

下面都用 `smart-flash` 来写。每个命令都能加 `--lang zh` 显示中文、`--json` 输出给脚本用、`--help` 看说明。成功时退出码是 `0`，失败是 `1`。

> [!IMPORTANT]
> 命令行里只写环境变量的名字，不要把令牌或密钥直接写进命令。

## 一览

| 命令 | 做什么 | 会改文件吗 |
| --- | --- | --- |
| `scan` | 看这台电脑装了哪些工具 | 不会 |
| `init` | 生成或写入一个工具的配置 | 加 `--write` 才会 |
| `remove` | 撤掉写进去的那一段 | 会，先留备份 |
| `doctor` | 检查一个工具的配置和连接 | 不会 |
| `status` | 检查网关和令牌 | 不会 |
| `probe` | 看一份订阅还剩多少 | 不会 |
| `caps` | 给某个工具设上限 | 查看时不写入。编辑时写限流文件，重置损坏文件前会备份原件 |
| `diag` | 生成可以贴到 issue 的报告 | 不会 |
| `completion` | 输出命令补全脚本 | 不会 |
| `paths` | 显示配置、状态和日志目录 | 不会 |

这些命令都不发对话，也不用额度。`probe` 会联网查余量，`status` 和 `doctor` 只连本机，其他的不联网。

## 手动接一个工具

以 Pi 为例。先在 DSH 里打开本机网关，给 Pi 签发一个令牌，然后把它放进当前终端：

```powershell
# Windows PowerShell，输入时不显示
$v = Read-Host 'Smart Flash token' -AsSecureString
Set-Item Env:SMART_FLASH_TOKEN ([Net.NetworkCredential]::new('', $v).Password); Remove-Variable v
```

```sh
# macOS、Linux，输入时不显示
read -r -s -p 'Smart Flash token: ' SMART_FLASH_TOKEN; printf '\n'; export SMART_FLASH_TOKEN
```

再写配置、检查：

```sh
smart-flash init pi --write --dry-run
smart-flash init pi --write
smart-flash doctor pi
```

不用了就 `smart-flash remove pi`，再到 DSH 里撤销令牌。

## init

```sh
smart-flash init --list [--category cli|ext|ide|framework|mcp]
smart-flash init <工具> [--wire chat|responses|messages|gemini] [--port 端口] [--model 模型]
  [--token-env 变量名] [--shell sh|pwsh] [--opencode-version 1|2]
  [--context-window 数字] [--max-output-tokens 数字] [--images] [--write [--dry-run]]
```

不加 `--write` 只显示配置和步骤。默认端口 `18432`，模型 `deepseek-v4.1-flash-1214`，变量名 `SMART_FLASH_TOKEN`。

- **同时接几个工具，** 每个工具的令牌不同，用 `--token-env` 给它们不同的变量名。Nanocoder 和 OpenClaw 要求全大写。
- **写之前**会检查路径。遇到快捷方式一类的链接、有冲突的配置，或者已经存在的 `.bak`，都会停下。面板里点「接好」不受这条限制，它自己留最近 3 份备份。
- `--context-window` 填模型公布的上下文窗口。面板里点「接好」会自动填入已知的上限，Claude Code 等工具就能提前压缩对话。Codex 的窗口只能调小。Gemini CLI 和 OpenHands 没有窗口设置。
- `--max-output-tokens` 填模型的输出上限，最多取窗口的一半。支持 Claude Code、OpenCode、Pi、Oh My Pi、Hermes、Continue、Qwen Code、CodeBuddy、Kimi Code、Codewhale、Kilo Code、MiMo Code、Droid、Copilot BYOK、Copilot CLI、Zed、OpenClaw、nanobot、ZeroClaw 和 Aider。Crush 和 Deep Agents 只在 Messages 下支持。运行 `smart-flash init --help` 可查看工具标识。
- `--images` 告诉工具这个模型能看图片。Flash 1214 能看。面板里点「接好」会自动带上。

## remove

```sh
smart-flash remove <工具> [--dry-run]
```

只删 Smart Flash 加进去的那一段，后来加的模型和 MCP 设置都留着。原文件另存为 `.remove.bak`。Zed、OpenClaw、nanobot、ZeroClaw 和 Aider 要带上当初 `init` 用过的参数，不然会报 `CONFIG_CONFLICT`。

## doctor

```sh
smart-flash doctor [工具] [--offline] [--wire ...] [--port 端口] [--model 模型] [--token-env 变量名]
```

检查配置写得对不对、令牌格式、网关开没开、模型和接口有没有授权。`--offline` 仅跳过本机 `127.0.0.1` 网络探测，仍会核对令牌环境变量与本机配置文件（缺令牌时配置行照常输出通过或失败，只需从闪电面板复制并设置 `SMART_FLASH_TOKEN` 即可消除 `TOKEN_MISSING`）。如果提示 Codex 的配置是旧写法，再跑一次 `smart-flash init codex-cli --write` 就会更新。

## status

```sh
smart-flash status [--port 端口] [--token-env 变量名] [--probe-wires]
```

先不带令牌试一次，确认对面真是网关，再发令牌，然后列出能用的模型和各自的输出上限。它直接连本机，不走系统代理。加 `--probe-wires` 会多查几样，包括错误的令牌是不是真的被拒绝。

## scan

```sh
smart-flash scan [--all]
```

只读检查用户主目录内的客户端配置与 Smart Flash、Bridge 标记（不跟随链接）。不修改文件，不运行任何程序，也不联网。`--all` 会连没装的也列出来。

## probe

```sh
smart-flash probe <套餐> [--key-env 变量名]
smart-flash probe --format-sample
```

套餐可以写 `go`、`ollama`、`nanogpt`、`mimo`、`command-code`、`synthetic`、`stepfun`、`stepfun-global`、`zenmux`、`chutes`、`kimi-code-plan-cn`、`kimi-code-plan-global`、`minimax-m-plan-cn`、`minimax-m-plan-global`。服务商的密钥默认从 `SMART_FLASH_API_KEY` 读，别和本机网关的令牌混在一起。`--format-sample` 用示例数据演示，不联网。

- `smart-flash probe stepfun-global` 查国际区账号是否预付费，查不到套餐余量。
- `smart-flash probe zenmux` 从 `ZENMUX_MANAGEMENT_KEY` 读取同一账号的管理密钥，显示 5 小时和 7 天用量。用 `--key-env 变量名` 可以指定另一个变量。对话用的订阅密钥不能查余量。

## caps

```sh
smart-flash caps list
smart-flash caps set openclaw --max-concurrent 1 --max-per-window 20
smart-flash caps clear openclaw
```

限制某个工具同时最多几条（1 到 32），以及 10 秒内最多几次（1 到 600）。不设就不限。改完要重启网关。DSH 里的对话不受影响。

用 `smart-flash paths --json` 查到状态目录 `stateDir`，限流文件在其下的 `gateway/client-caps.v1.json`。如果单独安装了全局命令行，请先同步升级。旧版清空限流时可能不留备份。

- **主目录边界**。出于安全限制，`smart-flash caps` 只读写用户主目录内且不含符号链接或硬链接的 `gateway/client-caps.v1.json`。即使 `DSH_HOME` 指向主目录外（`smart-flash paths` 会照常显示该目录），`caps` 仍会返回 `CONFIG_UNSAFE`。
- **格式不支持或超过 64 条**。出现 `STORE_UNSUPPORTED` 时请保留原件，换回保存它的版本或升级 Smart Flash。部分限流可能未生效。当前版会拒绝改写原件。
- **文件损坏**。`smart-flash caps list --json` 可能返回成功且带有 `"unreadable": true`，脚本请同时检查这个字段。可以手动修复。确认要重置全部限流时才运行 `smart-flash caps clear --all`。当前版会先在同目录保存 `client-caps.v1.json.<id>.bak`，备份失败时保留原件。
- **正常清空**。对可读的文件，`smart-flash caps clear --all` 只移除当前版认识的限流字段。需要回退时请先自行备份。

## diag

```sh
smart-flash diag
```

生成一份 8 KB 以内的报告，去掉了令牌、邮箱、路径和用户名。发出去之前请自己再看一眼。

## completion

```sh
eval "$(smart-flash completion bash)"                                  # Bash
eval "$(smart-flash completion zsh)"                                   # Zsh
smart-flash completion fish | source                                   # Fish
smart-flash completion pwsh | Out-String | Invoke-Expression           # PowerShell
```

## 常见错误码

| 错误码 | 意思 | 怎么办 |
| --- | --- | --- |
| `CONFIG_CONFLICT` | 已经有同名但不一样的配置，或者 `remove` 的参数和当初不同 | 看预览，手动处理冲突，或带上原来的参数 |
| `CONFIG_INVALID` | 配置文件的写法没法安全修改 | 照着预览自己加 |
| `CONFIG_UNSAFE` | 路径是链接、跑到了用户目录外面（含 `caps` 遇到主目录外 `DSH_HOME`），或者没有写权限 | 请保留在用户主目录内且不使用链接，并检查目录权限 |
| `BACKUP_EXISTS` | 上次的备份还在 | 把旧的 `.bak` 或 `.remove.bak` 移走 |
| `WRITE_UNSUPPORTED` | 这个工具不能自动写入 | 按 `init` 给的步骤做 |
| `INVALID_TOKEN_ENV` | 变量名要全大写 | 换一个全大写的名字 |
| `GATEWAY_OFF` | 本机网关没开 | 到 DSH 里打开 |
| `TOKEN_MISSING`、`TOKEN_INVALID` | 没读到令牌，或者格式不对 | 新开终端，或重新设置变量 |
| `STORE_CORRUPT` | 限流文件损坏 | 见[手动修复和备份重置](#caps) |
| `STORE_UNSUPPORTED` | 当前版本不支持该格式或条目数 | 保留原件，使用能读取它的版本，再重启网关 |
| `STORE_BUSY` | 限流文件正被另一个进程占用 | 稍后重试。确认所有 Smart Flash 进程已退出后，只可清理遗留的 `gateway/client-caps.v1.json.lock` |

`--json` 的字段见 [JSON 与存储格式](./SCHEMA-CONTRACTS-V1.md)（英文）。
