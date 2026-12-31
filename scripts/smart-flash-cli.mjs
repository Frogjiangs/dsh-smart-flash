#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import { parseArgs } from 'node:util'
import { resolveSmartFlashPaths } from './xplat-cli-paths.mjs'
import { getCatalogProfile } from '../subscription/profiles/catalog-0615.mjs'
import { formatQuotaProbeResult, PROBE_I18N } from '../subscription/probe-format-i18n.mjs'
import { categories, config, envName, positive, CliError, OFF, errorText, publicCode, requireOption, usage } from './cli/usage.mjs'
import { registry } from './cli/registry.mjs'
import { init, settingsFor } from './cli/init.mjs'
import { removeCommand, recipeFlags } from './cli/remove-25-bridge.mjs'
import { runCaps } from './cli/caps-cmd.mjs'
import { runCompletion } from './cli/completion-cmd.mjs'
import { buildDiagBundle } from './cli/diag-bundle.mjs'
import { runScan } from './cli/scan-cmd.mjs'
import { runStatus } from './cli/status-cmd.mjs'
import { doctor } from './cli/doctor.mjs'

const RESERVED_MODELS = new Set(['__proto__', 'prototype', 'constructor', 'true', 'false', 'null'])
const MODEL_SECRET_RE = /^(?:sk[-_](?:(?:sp|ss-v1|mg-v1|ai-v1|tp|kimi|cp|nano|proj|ant)[-_][a-z0-9._-]{4,}|[a-z0-9._-]{16,})|(?:pk|rk)_(?:live|test)_[a-z0-9._-]{8,}|(?:gh[pousr]|github_pat|whsec|npm|gsk)_[a-z0-9._-]{8,}|(?:glpat|xox[abprs])-[a-z0-9._-]{8,}|hf_[a-z0-9]{16,}|xai-[a-z0-9]{20,}|oc_sk_[a-z0-9._-]{6,}|cpk_[a-z0-9._-]{8,}|(?:syn|cmd)_(?=[a-z0-9._-]*\d)[a-z0-9._-]{8,}|t?tp-(?=[a-z0-9]*\d)[a-z0-9]{16,}|eyj[\w-]{8,}|(?:akia|asia)[a-z0-9]{12,}|aiza[a-z0-9_-]{10,}|[a-f0-9]{32}\.)/i

const options = {
  help: { type: 'boolean', short: 'h' }, json: { type: 'boolean' }, lang: { type: 'string' },
  'probe-wires': { type: 'boolean' }, all: { type: 'boolean' },
  images: { type: 'boolean' }, list: { type: 'boolean' }, write: { type: 'boolean' }, offline: { type: 'boolean' },
  'dry-run': { type: 'boolean' }, 'format-sample': { type: 'boolean' },
}
const flags = {
  help: [],
  paths: [],
  status: ['port', 'token-env', 'probe-wires'],
  scan: ['all'],
  diag: [],
  caps: ['max-concurrent', 'max-per-window', 'all'],
  completion: [],
  doctor: ['wire', 'port', 'model', 'token-env', 'offline'],
  init: ['list', 'category', 'write', 'dry-run', 'wire', 'shell', 'port', 'model', 'token-env', 'opencode-version', 'context-window', 'max-output-tokens', 'images'],
  remove: ['dry-run', ...recipeFlags],
  serve: ['port', 'token-env', 'pool-db', 'dry-run'],
  probe: ['adapter', 'model', 'key-env', 'timeout-ms', 'format-sample'],
}
for (const key of Object.values(flags).flat()) options[key] ??= { type: 'string' }

function unavailable() { throw new CliError('missing') }

function paths(lang, deps) {
  const paths = resolveSmartFlashPaths({ platform: deps.platform, env: deps.env, homedir: deps.homedir })
  const labels = lang === 'zh' ? ['独立配置目录', '宿主数据目录', '状态目录', '日志目录']
    : ['Standalone configuration', 'DSH home', 'State', 'Logs']
  const text = Object.values(paths).map((path, i) => labels[i] + PROBE_I18N[lang].colon + path).join('\n')
  return { ok: true, ...paths, text }
}

const sample = {
  ok: true, adapterId: 'nanogpt', billingGuard: 'subscription-only', httpStatus: 200, latencyMs: 382,
  redactedEndpoint: 'https://example.invalid/quota',
  windows: [{ key: 'daily', status: 'ok', percent: 25 }, { key: 'weekly', status: 'ok', percent: 40 }],
}

async function probe(id, values, lang, deps) {
  if (values['format-sample']) {
    requireOption(!id && !values.adapter && !values['key-env'] && !values.model && !values['timeout-ms'])
    const formatted = formatQuotaProbeResult(sample, lang)
    return { sample: true, ...formatted, text: (lang === 'zh' ? '离线样例' : 'Offline sample') + '\n' + formatted.text }
  }
  const adapterId = id ?? values.adapter
  requireOption(!(id && values.adapter) && adapterId && /^[a-z0-9][a-z0-9._-]*$/i.test(adapterId))
  const quotaKey = getCatalogProfile(adapterId)?.quotaCredential
  const variable = envName(values['key-env'] ?? quotaKey?.env ?? 'SMART_FLASH_API_KEY')
  const apiKey = (deps.env ?? process.env)[variable]
  requireOption((quotaKey?.optional && values['key-env'] === undefined && apiKey === undefined) || (typeof apiKey === 'string' && apiKey.trim()), 'key')
  const timeoutMs = values['timeout-ms'] === undefined ? undefined : positive(values['timeout-ms'], 10000)
  const runQuotaReadProbe = deps.runQuotaReadProbe ??
    (await import('../subscription/quota-probe.mjs').catch(unavailable)).runQuotaReadProbe
  const result = await runQuotaReadProbe({
    adapterId, apiKey, timeoutMs, signal: deps.signal,
    config: values.model ? { model: values.model } : {},
  })
  // Only emit the formatter's public fields. Never log thrown diagnostics or rawSummary.
  const formatted = formatQuotaProbeResult({ ...result, accountName: undefined }, lang)
  requireOption(!apiKey || !JSON.stringify(formatted).includes(apiKey), 'failed')
  return formatted
}

// The local owner supplies its existing engine and authorized model list. No CLI pool writer.
export async function openOwnerGateway(owner, port) {
  const { createGateway, createFullGatewayOptions } =
    await import('../subscription/harness/gateway-server.mjs').catch(unavailable)
  const gemini = await import('../subscription/harness/gemini-generate.mjs').catch(unavailable)
  const codecs = { ...createFullGatewayOptions().codecs, gemini }
  return createGateway(owner.engine, createFullGatewayOptions(codecs, { port, listModels: owner.listModels }))
}

async function serve(values, lang, deps) {
  const poolDb = values['pool-db']
  requireOption(poolDb === undefined || (poolDb.trim() && !/[\r\n\0]/.test(poolDb)))
  const preview = { host: '127.0.0.1', ...config(values), poolDb, dryRun: !!values['dry-run'] }
  if (!preview.dryRun && deps.owner) {
    const gateway = await openOwnerGateway(deps.owner, preview.port)
    try {
      await deps.owner.onGateway(gateway, preview)
      return { ok: true, running: true, ...preview, text: PROBE_I18N[lang].gwRunning + ' · ' + gateway.baseUrl }
    } catch (error) {
      await gateway.close()
      throw error
    }
  }
  const text = preview.dryRun
    ? [OFF[lang], 'http://127.0.0.1:' + preview.port, '--token-env ' + preview.tokenEnvVar,
        ...(poolDb ? ['--pool-db ' + poolDb] : []), PROBE_I18N[lang].securityNote].join('\n')
    : usage('serve', lang)
  return { ok: true, running: false, ...preview, text }
}

function scan(values, lang, deps) {
  return runScan({ all: !!values.all, json: !!values.json, lang, env: deps.env,
    home: deps.homedir, platform: deps.platform, pathEntries: deps.pathEntries })
}

function diag(values, lang, deps) {
  const { username, homedir } = userInfo()
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const text = buildDiagBundle({
    version, platform: deps.platform ?? process.platform, arch: process.arch, nodeVersion: process.version,
    scanResult: scan({ json: true }, lang, deps), statusResult: deps.statusResult, telemetrySnapshot: deps.telemetrySnapshot,
    lang, format: values.json ? 'json' : 'markdown', home: deps.homedir ?? homedir, username,
  })
  return { ok: true, text }
}

function parse(args) {
  let parsed
  try { parsed = parseArgs({ args, options, allowPositionals: true, tokens: true }) }
  catch { throw new CliError('args') }
  const seen = new Set()
  for (const token of parsed.tokens) {
    requireOption(token.kind !== 'option-terminator')
    if (token.kind !== 'option') continue
    requireOption(!seen.has(token.name) && token.value !== '')
    seen.add(token.name)
  }
  const { values, positionals } = parsed
  requireOption(values.lang === undefined || ['en', 'zh'].includes(values.lang))
  requireOption(!(values.help && positionals[0] === 'help'))
  const help = values.help || positionals[0] === 'help'
  if (positionals[0] === 'help') positionals.shift()
  const [action = 'help', id, extra] = positionals
  const maxPos = action === 'caps' ? 3 : ['init', 'remove', 'probe', 'doctor', 'completion'].includes(action) ? 2 : 1
  requireOption(Object.hasOwn(flags, action) && positionals.length <= maxPos)
  const allowed = values.list ? ['list', 'category'] : flags[action]
  for (const key of seen) requireOption(['lang', 'json', 'help', ...allowed].includes(key))
  requireOption(!values.list || (action === 'init' && id === undefined))
  requireOption(id !== '')
  requireOption(!values.category || (values.list && categories.includes(values.category)))
  requireOption(!values['dry-run'] || ['serve', 'remove'].includes(action) || values.write)
  requireOption(!help || (!values.write && !values.offline && !values['dry-run']))
  if (values.model) {
    requireOption(!RESERVED_MODELS.has(values.model) && !/^[a-z]:\//i.test(values.model) &&
      /^[a-zA-Z0-9][a-zA-Z0-9.:_+/-]{0,127}$/.test(values.model) &&
      !values.model.split('/').some(part => !part || part === '.' || part === '..' || /^[\w-]{43}$/.test(part) || MODEL_SECRET_RE.test(part)))
  }
  return { action, id, extra, values, help }
}

function commandOnArgumentError(args) {
  // Match the command position without treating a string option's value as a command.
  let helpPrefix = false
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (typeof arg !== 'string' || arg === '--') break
    if (arg.startsWith('-') && arg !== '-') {
      const next = args[index + 1]
      if (arg.startsWith('--') && options[arg.slice(2)]?.type === 'string' &&
          typeof next === 'string' && (next === '-' || !next.startsWith('-'))) index++
      continue
    }
    if (arg === 'help' && !helpPrefix) {
      helpPrefix = true
      continue
    }
    return Object.hasOwn(flags, arg) ? arg : 'help'
  }
  return 'help'
}

export async function runCli(args, deps = {}) {
  let lang = args.includes('--lang=zh') || args.some((v, i) => v === '--lang' && args[i + 1] === 'zh') ? 'zh' : 'en'
  let command
  let clients
  try {
    const { action, id, extra, values, help } = parse(args)
    lang = values.lang ?? 'en'
    command = action
    if (['init', 'remove', 'doctor'].includes(command)) clients = await registry(deps)
    if (help || command === 'help' || (command === 'probe' && !id && !flags.probe.some(key => Object.hasOwn(values, key)))) {
      return { command, lang, ok: true, text: usage(command, lang, clients?.list(lang).map(row => row.id)) }
    }
    let result
    switch (command) {
      case 'paths': result = paths(lang, deps); break
      case 'init': result = await init(id, values, lang, deps, clients); break
      case 'doctor': {
        const row = clients.get(id ?? 'generic', lang)
        const settings = settingsFor(row, values, lang)
        result = await doctor(id && row, settings, values.offline, deps, clients)
        break
      }
      case 'remove': result = await removeCommand(id, values, lang, deps, clients); break
      case 'status': {
        const { port, tokenEnvVar } = config(values)
        result = await runStatus({ port, tokenEnvVar, token: (deps.env ?? process.env)[tokenEnvVar], lang,
          json: values.json, probeWires: values['probe-wires'], fetchImpl: deps.fetchImpl })
        break
      }
      case 'scan': result = scan(values, lang, deps); break
      case 'completion': result = runCompletion(id, lang); break
      case 'diag': result = diag(values, lang, deps); break
      case 'caps':
        result = runCaps({ action: id, client: extra, maxConcurrent: values['max-concurrent'],
          maxPerWindow: values['max-per-window'], all: !!values.all, json: !!values.json,
          lang, home: deps.homedir, env: deps.env, platform: deps.platform })
        break
      case 'probe': result = await probe(id, values, lang, deps); break
      case 'serve': result = await serve(values, lang, deps); break
      default: throw new CliError('args')
    }
    return { command, lang, ...result }
  } catch (error) {
    const code = publicCode(error)
    const suffix = code === 'harness' ? clients.list(lang).map(row => row.id).join(PROBE_I18N[lang].sep) : ''
    return { command: command ?? commandOnArgumentError(args), lang, ok: false, error: code, text: errorText(code, lang) + suffix }
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const result = await runCli(args)
  if (args.includes('--json')) {
    const report = result.ok && result.command === 'diag' && !args.some(arg => ['help', '--help', '-h'].includes(arg))
    console.log(report ? result.text : JSON.stringify(result))
  } else if (result.ok) console.log(result.text)
  else console.error(result.text)
  process.exitCode = result.ok ? 0 : 1
}
