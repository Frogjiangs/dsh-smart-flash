import { createInterface } from 'node:readline'
import { DEFAULT_MODEL, categories, config, errorText, formats, positive, requireOption } from './usage.mjs'
import { writeConfig } from './atomic-write.mjs'
import { communityNotes } from './community-write.mjs'
import { EOL_IDS } from './scan-catalog.mjs'
import { windowsCommand } from './scan-cmd.mjs'
import { powerShellLaunch } from '../../subscription/harness/templates/launchers.mjs'
import { isCommunity, isWrite30, takesContextWindow, takesOutputLimit } from '../../subscription/harness/templates/index.mjs'

export function settingsFor(row, values, lang) {
  const wire = values.wire ?? row.wires[0]
  if (wire !== undefined) requireOption(row.wires.includes(wire), 'UNSUPPORTED_WIRE')
  const model = values.model ?? DEFAULT_MODEL
  requireOption(wire !== 'gemini' || !model.includes('/'))
  if (row.transport !== 'http') requireOption(!values.port && !values.model && !values['token-env'])
  const settings = { ...config(values), model, wire, lang }
  // Nanocoder sends a reference to any other name as literal text.
  if (row.id === 'nanocoder') requireOption(/^[A-Z_][A-Z0-9_]*$/.test(settings.tokenEnvVar))
  if (values.shell) {
    requireOption(row.shells?.includes(values.shell))
    settings.shell = values.shell
  }
  if (values['opencode-version']) {
    requireOption(row.id === 'opencode' && ['1', '2'].includes(values['opencode-version']))
    settings.opencodeVersion = Number(values['opencode-version'])
    requireOption(settings.opencodeVersion === 2 || wire === 'chat', 'UNSUPPORTED_WIRE')
  }
  if (values['context-window']) {
    requireOption(takesContextWindow(row.id))
    settings.contextWindow = positive(values['context-window'])
  }
  if (values['max-output-tokens']) {
    requireOption(takesOutputLimit(row.id, wire))
    settings.maxOutputTokens = positive(values['max-output-tokens'])
  }
  if (values.images) {
    requireOption(row.transport === 'http')
    settings.images = true
  }
  return settings
}

async function select(clients, lang, input, output) {
  const rl = createInterface({ input, output, terminal: true })
  rl.once('SIGINT', () => rl.close())
  const lines = rl[Symbol.asyncIterator]()
  const zh = lang === 'zh'
  async function choose(title, choices) {
    output.write(title + '\n' + choices.map((item, i) => (i + 1) + '. ' + item).join('\n') + '\n> ')
    const { value } = await lines.next()
    requireOption(value && /^[1-9]\d*$/.test(value) && Number(value) <= choices.length, 'harness')
    return Number(value) - 1
  }
  try {
    const rows = clients.list(lang)
    const groups = categories.filter(key => rows.some(row => row.category === key))
    const category = groups[await choose(zh ? '选择类别' : 'Choose a category', groups)]
    const available = rows.filter(row => row.category === category)
    const row = available[await choose(zh ? '选择客户端' : 'Choose a client', available.map(item => item.label))]
    const wire = row.wires.length ? row.wires[await choose(zh ? '选择协议' : 'Choose a wire', row.wires)] : undefined
    return { id: row.id, wire }
  } finally { rl.close() }
}

function writeReport(result, id, settings, { launch, steps }, dryRun) {
  const { lang, model } = settings, zh = lang === 'zh'
  const { write, error } = result
  const status = zh ? { created: '已创建', updated: '已更新', unchanged: '无需更改', 'dry-run': '预览', failed: '失败' }[write.status] : write.status
  const lines = [status + ' · ' + write.target, ...write.paths]
  if (write.action) lines.push(zh ? (write.action === 'created' ? '将创建文件' : '将添加配置') : write.action)
  if (error) lines.unshift(errorText(error, lang))
  if (write.backup) lines.push((zh ? '请妥善保管备份 ' : 'Keep this backup private ') + write.backup)
  if (write.extraBackup) lines.push((zh ? '请妥善保管备份 ' : 'Keep this backup private ') + write.extraBackup)
  if (write.published && error) lines.push(zh ? '文件已发布，请手动核对后恢复。' : 'File published. Compare before restoring manually.')
  // Version 1 ignores the v2 entry, and one file cannot hold both. Say so before and after the write.
  if (!error && id === 'opencode' && settings.opencodeVersion !== 1) lines.push(zh
    ? '此配置用于 OpenCode v2。使用 v1 时请加 --opencode-version 1。若已写入 v2 配置，请先移除它。'
    : 'This entry is for OpenCode v2. For v1 add --opencode-version 1. Remove a v2 entry first if it was already written.')
  if (!error && !dryRun) {
    if (isWrite30(id)) lines.push(...steps)
    if (isCommunity(id)) lines.push(...communityNotes(id, settings))
    if (id === 'opencode') lines.push((zh ? '选择 ' : 'Select ') + 'smart_flash/' + model)
    if (id === 'codex-cli') lines.push(zh ? '以下命令仅为本次运行关闭自带的联网搜索。'
      : 'This command turns off the built-in web search for this run only.')
    if (id === 'hermes') lines.push(zh ? '在 Hermes 中选择 custom:smart_flash。首次配置时，可运行以下命令将它设为默认模型。'
      : 'Select custom:smart_flash in Hermes. For a new profile, these commands save it as the default model.',
      'hermes config set model.provider custom:smart_flash', 'hermes config set model.default ' + model)
    if (id === 'pi' || id === 'oh-my-pi') lines.push((zh ? '选择 ' : 'Select ') + 'smart-flash/' + model)
    if (id === 'continue') lines.push(zh ? '在 CLI 中选择 Smart Flash。IDE 需要独立配置密钥。'
      : 'Select Smart Flash in the CLI. The IDE resolves secrets separately.')
    if (launch) lines.push(launch)
  }
  return { ...result, text: lines.join('\n') }
}

// PowerShell guides run the client in a child shell. Other clients publish just a single command.
function localGuide(guide, deps) {
  if ((deps.platform ?? process.platform) !== 'win32') return guide
  const field = guide.launch ? 'launch' : 'snippet', original = guide[field]
  if (!original || (!guide.launch && !original.includes('pwsh -NoProfile'))) return guide
  // A preview has no need for the environment that holds the user's gateway credentials.
  const directories = deps.pathEntries ?? (process.env.PATH ?? '').split(';')
  const command = powerShellLaunch(original, line => windowsCommand(line, directories))
  return command === original ? guide : { ...guide, [field]: command, text: guide.text.replace(original, () => command) }
}

export async function init(id, values, lang, deps, clients) {
  if (values.list) {
    const harnesses = clients.list(lang, values.category)
    const line = row => [row.category, row.id, row.label, row.transport, row.wires.join('/'), row.status].filter(Boolean).join(' · ')
    const old = harnesses.filter(row => EOL_IDS.includes(row.id))
    const text = [lang === 'zh' ? '可用客户端' : 'Available clients', ...harnesses.filter(row => !old.includes(row)).map(line),
      ...(old.length ? [lang === 'zh' ? '已停用，仅供已安装的人使用' : 'Retired, for existing installations only', ...old.map(line)] : [])]
    return { ok: true, harnesses, text: text.join('\n') }
  }
  if (!id) {
    requireOption(Object.keys(values).every(key => ['json', 'lang'].includes(key)), 'harness')
    requireOption(!values.json, 'harness')
    const input = deps.stdin ?? process.stdin, output = deps.stderr ?? process.stderr
    requireOption(input.isTTY && output.isTTY, 'harness')
    const choice = await select(clients, lang, input, output)
    id = choice.id
    values = { ...values, wire: choice.wire }
  }
  const row = clients.get(id, lang)
  if (values.write) requireOption(Object.hasOwn(formats, row.id), 'WRITE_UNSUPPORTED')
  const settings = settingsFor(row, values, lang)
  const { guide: rendered, patch } = await clients.plan(row, settings, id)
  const guide = localGuide(rendered, deps)
  const { snippet, launch, steps, text, mode } = guide
  const identity = { clientId: row.id, wire: settings.wire ?? null, transport: row.transport }
  if (!values.write) return { ok: true, ...identity, mode, snippet, launch, steps, text }
  requireOption(patch, 'WRITE_UNSUPPORTED')
  const result = await writeConfig(row.id, patch, settings, values['dry-run'], deps)
  const report = writeReport(result, row.id, settings, guide, values['dry-run'])
  return { ...identity, ...report, ...(report.ok && !values['dry-run'] && launch ? { launch } : {}) }
}
