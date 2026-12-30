import { PROBE_I18N } from '../../subscription/probe-format-i18n.mjs'
import { WRITE30_FORMATS } from '../../subscription/harness/templates/write30-recipes.mjs'
import { Write30Error } from './write30-parse.mjs'
import { COMMUNITY_FORMATS } from '../../subscription/harness/templates/community-plan.mjs'
import { HARNESS_IDS, HARNESS_ROWS, takesContextWindow, takesOutputLimit } from '../../subscription/harness/templates/index.mjs'

export const LEGACY_IDS = Object.freeze([
  'claude-code', 'codex-cli', 'opencode', 'cline', 'aider', 'continue',
  'zed', 'roo-code', 'cursor', 'windsurf', 't3-code', 'generic',
])
export const DEFAULT_PORT = 18432
export const DEFAULT_MODEL = 'deepseek-v4.1-flash-1214'
export const DEFAULT_TOKEN_ENV = 'SMART_FLASH_TOKEN'
export const OFF = {
  en: 'Gateway OFF by default. Only 127.0.0.1 is allowed. Starting requires the shared pool owner.',
  zh: '网关默认关闭，只允许监听本机回环地址 127.0.0.1。启动需要共享池的所有者。',
}

export const categories = ['cli', 'ext', 'ide', 'framework', 'mcp']
export const formats = Object.freeze({
  opencode: 'json', 'codex-cli': 'toml', continue: 'yaml', hermes: 'yaml', pi: 'json', 'oh-my-pi': 'yaml', ...COMMUNITY_FORMATS, ...WRITE30_FORMATS,
})
export class CliError extends Error {}
export function requireOption(valid, code = 'args') {
  if (!valid) throw new CliError(code)
}

export function usage(command, lang, ids = LEGACY_IDS) {
  const zh = lang === 'zh'
  const d = PROBE_I18N[lang]
  const output = HARNESS_ROWS.filter(r => r.wires.length && r.wires.every(wire => takesOutputLimit(r.id, wire))).map(r => r.id)
  const lines = {
    help: [
      zh ? 'Smart Flash 使用指南' : 'Smart Flash usage',
      '  smart-flash probe <adapter>   ' + (zh ? '只读测试额度接口' : 'Test a quota meter without sending a chat request'),
      '  smart-flash init <harness>    ' + (zh ? '生成本地接入配置' : 'Print local client configuration'),
      '  smart-flash init --list       ' + (zh ? '列出接入方式' : 'List available integrations'),
      '  smart-flash remove <harness>  ' + (zh ? '移除 init --write 添加的配置' : 'Remove what init --write added'),
      '  smart-flash doctor [harness]  ' + (zh ? '只读检查本机接入' : 'Check local setup without making changes'),
      '  smart-flash status            ' + (zh ? '检查运行中的网关，不消耗额度' : 'Check the running gateway without using quota'),
      '  smart-flash scan [--all]      ' + (zh ? `只读扫描本机已安装的 ${HARNESS_IDS.length} 个客户端` : `Discover installed harnesses (read-only, all ${HARNESS_IDS.length})`),
      '  smart-flash completion <shell> ' + (zh ? '输出命令行补全脚本' : 'Print a shell completion script'),
      '  smart-flash diag [--json]     ' + (zh ? '生成脱敏诊断摘要' : 'Print a redacted diagnostic report'),
      '  smart-flash caps list|set|clear ' + (zh ? '管理客户端限流规则' : 'Manage optional client limits'),
      '  smart-flash paths [--json]    ' + (zh ? '查看本机配置、状态和日志目录' : 'Show local configuration, state and log directories'),
      '  smart-flash serve             ' + (zh ? '查看网关用法与安全设置' : 'Show gateway usage and safety settings'),
      zh ? '在子命令后加 --help 查看详细说明。' : 'Use --help after a command for details.',
    ],
    paths: [
      '  smart-flash paths [--json]',
      zh ? '只显示本机目录，不读取配置或写入文件。' : 'Show directories without reading settings or writing files.',
    ],
    init: [
      zh ? '默认只预览。直接运行 init 可在终端中选择。' : 'Preview by default. Run init in a terminal for guided setup.',
      '  smart-flash init --list [--category cli|ext|ide|framework|mcp]',
      '  smart-flash init <harness> [--port PORT] [--model ID] [--token-env NAME]',
      '    [--opencode-version 1|2] [--context-window TOKENS] [--shell sh|pwsh]',
      '    [--max-output-tokens TOKENS] [--images] [--wire chat|responses|messages|gemini] [--write [--dry-run]]',
      zh ? '按模型公布的数值填写。输出上限最多取窗口的一半。' : 'Use the limits published for the model. At most half the window is reserved for output.',
      '--context-window' + d.colon + HARNESS_IDS.filter(takesContextWindow).join(d.sep),
      '--max-output-tokens' + d.colon + output.join(d.sep) + (zh ? '。crush 和 deepagents 仅支持 messages。' : '. For crush and deepagents, use messages only.'),
      '--images' + d.colon + (zh ? '模型能看图片时加上，工具才会把图片发过来。' : 'for a model that takes pictures, so that the client sends them.'),
      (zh ? '支持 --write 的客户端' : 'Clients that support --write') + d.colon + Object.keys(formats).join(d.sep),
      zh ? '写入前请先关闭编辑器，妥善保管可能含密钥的 .bak 备份。'
        : 'Close editors before writing. Keep .bak files private as they may contain keys.',
      zh ? '支持终端命令的客户端默认使用 sh。PowerShell 用户请加 --shell pwsh。'
        : 'Shell recipes use sh by default. For PowerShell add --shell pwsh.',
      (zh ? '可选客户端' : 'Supported clients') + d.colon + ids.join(d.sep),
      (zh ? '默认值' : 'Defaults') + d.colon + DEFAULT_PORT + d.sep + DEFAULT_MODEL + d.sep + DEFAULT_TOKEN_ENV,
      d.securityNote,
    ],
    remove: [
      '  smart-flash remove <harness> [--dry-run]',
      zh ? '只移除 Smart Flash 的条目，之后添加的其他模型和 MCP 服务都会保留。--dry-run 只预览。'
        : 'Removes only the Smart Flash entry. Other models and MCP servers stay, even if added later. --dry-run only previews.',
      zh ? '请先关闭客户端。修改前的文件会存为 .remove.bak，其中可能含密钥，请妥善保管。'
        : 'Close the client first. The previous file is saved as .remove.bak. Keep it private as it may contain keys.',
      (zh ? '支持的客户端' : 'Supported clients') + d.colon + Object.keys(formats).join(d.sep),
      zh ? '仅 zed、openclaw、nanobot、zeroclaw 和 aider 支持以下选项。请重复使用 init 时指定的值。'
        : 'Only zed, openclaw, nanobot, zeroclaw and aider accept these options. Repeat any overrides used with init.',
      '    --wire --model --port --token-env --context-window --max-output-tokens --images',
    ],
    doctor: [
      '  smart-flash doctor [harness] [--offline] [--port PORT] [--token-env NAME]',
      '    [--model ID] [--wire chat|responses|messages|gemini]',
      zh ? '只读检查本机配置。--offline 跳过网络检查。' : 'Read-only checks. --offline skips network checks.',
      zh ? '仅使用网关所有者提供的端口。服务响应无法证明身份。' : 'Use the owner’s port. A matching response cannot prove identity.',
      OFF[lang],
    ],
    status: [
      '  smart-flash status [--port PORT] [--token-env NAME] [--probe-wires]',
      zh ? '检查网关和令牌，并列出可用模型。只读，不调用模型，也不消耗额度。'
        : 'Check the gateway and token, then list the models. Read-only. No model is called and no quota is used.',
      zh ? '--probe-wires 还会检查本机 token 计数、x-api-key 请求头，以及错误令牌是否被拒绝。'
        : '--probe-wires also checks local token counting, the x-api-key header and that a wrong token is refused.',
      OFF[lang],
    ],
    scan: [
      '  smart-flash scan [--all] [--json] [--lang en|zh]',
      zh ? `只读扫描本机 $PATH 与 $HOME 内配置，识别已安装的 ${HARNESS_IDS.length} 个客户端及 Bridge MCP 共存状态。`
        : `Read-only discovery over $PATH and $HOME-contained configs across all ${HARNESS_IDS.length} harnesses and Bridge MCP.`,
      zh ? `--all 列出全部 ${HARNESS_IDS.length} 个客户端（含未检测到项）。不修改文件、不执行程序、不发起网络请求。`
        : `--all lists all ${HARNESS_IDS.length} harnesses including not-detected. Zero file writes, zero binary exec, zero network.`,
    ],
    completion: [
      '  smart-flash completion bash|zsh|pwsh|fish',
      zh ? '将输出保存为脚本，在对应的 Shell 中加载。升级后请重新生成。'
        : 'Save the output and source it in the matching shell. Regenerate after upgrades.',
    ],
    diag: [
      '  smart-flash diag [--json] [--lang en|zh]',
      zh ? '只读扫描本机，输出脱敏的 Markdown 或 JSON。不会连接网关。分享前请检查报告。'
        : 'Scan locally and print redacted Markdown or JSON without contacting the gateway. Review before sharing.',
    ],
    caps: [
      '  smart-flash caps list',
      '  smart-flash caps set <client> [--max-concurrent 1..32] [--max-per-window 1..600]',
      '  smart-flash caps clear <client> | --all',
      zh ? '客户端名或授权 UUID 均可。请至少设置一项上限。未配置的客户端不限流。修改后请重启网关。'
        : 'Use a client name or grant UUID and set at least one limit. Unconfigured clients are uncapped. Restart the gateway after edits.',
    ],
    serve: [
      OFF[lang],
      '  smart-flash serve --dry-run [--port PORT] [--token-env NAME] [--pool-db PATH]',
      zh ? '预览配置不会监听端口、读取令牌或打开数据库。' : 'Preview only. No listener, token lookup or database access.',
      zh ? '仅填写令牌的环境变量名。' : 'Supply the environment variable name only.',
      d.securityNote,
    ],
    probe: [
      d.probeTitle + ' · ' + d.readOnlyNote,
      '  smart-flash probe <adapter> [--key-env NAME] [--model ID] [--timeout-ms MS]',
      '  smart-flash probe --format-sample',
      zh ? 'ZenMux 请用 ZENMUX_MANAGEMENT_KEY 或 --key-env 指定管理密钥（sk-mg-v1-）。'
        : 'For ZenMux, set ZENMUX_MANAGEMENT_KEY or use --key-env for a management key (sk-mg-v1-).',
      zh ? '示例：smart-flash probe nanogpt --key-env NANO_KEY' : 'Example: smart-flash probe nanogpt --key-env NANO_KEY',
      zh ? '其他线路默认从 SMART_FLASH_API_KEY 读取。不要把密钥写在命令行。' : 'Other routes read SMART_FLASH_API_KEY by default. Keep keys off the command line.',
      zh ? '--format-sample 仅显示离线样例。' : '--format-sample formats an offline example.',
    ],
  }
  return [...lines[command], '', (zh ? '通用选项' : 'Global options') + d.colon + '--lang en|zh  --json  --help'].join('\n')
}

export const ERRORS = {
  args: ['Invalid arguments. See smart-flash --help.', '参数无效，请查看 smart-flash --help。'],
  harness: ['Unknown client. Choose one with smart-flash init --list. ', '未知客户端，请用 smart-flash init --list 选择。'],
  UNSUPPORTED_WIRE: ['This client does not support that wire.', '此客户端不支持所选协议。'],
  WRITE_UNSUPPORTED: ['Preview with init and apply the guide manually.', '请用 init 预览并按指南手动配置。'],
  INVALID_TOKEN_ENV: ['OpenClaw requires an uppercase environment variable name starting with a letter.', 'OpenClaw 需要以字母开头的大写环境变量名。'],
  CONFIG_INVALID: ['The file may be valid, but automatic setup does not support its syntax. Preview with init and copy the entry manually.',
    '文件可能没有问题，但自动写入不支持其中的写法。请用 init 预览，再手动复制配置。'],
  CONFIG_CONFLICT: ['Conflicting settings. Compare the local configuration with the preview.', '配置冲突，请对照预览检查本机配置。'],
  CONFIG_CHANGED: ['Configuration changed or is locked. Close editors and retry.', '配置已更改或被锁定，请关闭编辑器后重试。'],
  CONFIG_UNSAFE: ['Check the private client directory, permissions and links.', '请检查客户端私有目录、权限及链接。'],
  BACKUP_EXISTS: ['An existing .bak prevents this write. Preserve it before retrying.', '已有 .bak 备份，请妥善保存后重试。'],
  WRITE_FAILED: ['Could not complete the write. Check permissions and compare the files manually.', '写入未完成，请检查权限并手动核对文件。'],
  missing: ['This build lacks the required Smart Flash module.', '当前版本缺少此命令所需的 Smart Flash 模块。'],
  key: ['Set the API key in the selected environment variable.', '请在指定的环境变量中设置 API 密钥。'],
  failed: ['Command failed. Check the local configuration.', '命令执行失败，请检查本地配置。'],
}

export function withWriteErrors(action) {
  try { return action() }
  catch (error) {
    if ((error instanceof Write30Error || error instanceof RangeError) && Object.hasOwn(ERRORS, error.code)) {
      throw new CliError(error.code)
    }
    throw error
  }
}

export function publicCode(error, fallback = 'failed') {
  return error instanceof CliError && Object.hasOwn(ERRORS, error.message) ? error.message : fallback
}

export function errorText(code, lang) {
  return ERRORS[code][lang === 'zh' ? 1 : 0]
}

export function positive(raw, max = Number.MAX_SAFE_INTEGER) {
  const number = Number(raw)
  requireOption(/^\d+$/.test(raw) && Number.isSafeInteger(number) && number > 0 && number <= max)
  return number
}
const ENV_SECRET_RE = /^(?:(?:syn|cmd)_(?=[a-zA-Z0-9_]*\d)[a-zA-Z0-9_]{8,}|oc_sk_[a-zA-Z0-9_]{6,}|cpk_[a-zA-Z0-9_]{8,}|(?:sk|pk|rk)_(?:live|test)_[a-zA-Z0-9_]{8,}|(?:gh[pousr]|github_pat|whsec|npm|gsk)_[a-zA-Z0-9_]{8,}|hf_[a-zA-Z0-9]{16,})$/
export function envName(name) {
  requireOption(/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !ENV_SECRET_RE.test(name))
  return name
}
export function config(values) {
  const port = values.port === undefined ? DEFAULT_PORT : positive(values.port, 65535)
  const tokenEnvVar = envName(values['token-env'] ?? DEFAULT_TOKEN_ENV)
  requireOption(tokenEnvVar.length !== 43) // T3 reserves this length for gateway token values.
  return { port, tokenEnvVar }
}
