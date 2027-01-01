import { get } from 'node:http'
import { configTarget, snapshot } from './config-targets.mjs'
import { planPatch } from './config-patch.mjs'
import { skipCode, variants, verdict } from './doctor-skip-policy.mjs'
import { DEFAULT_MODEL, DEFAULT_PORT, DEFAULT_TOKEN_ENV, errorText, formats, publicCode } from './usage.mjs'

const STATE_ZH = { pass: '通过', fail: '失败', skip: '跳过' }

const advice = {
  TOKEN_MISSING: ['Set the selected token variable for this session.', '请为本次会话设置指定的令牌变量。'],
  TOKEN_INVALID: ['Request a fresh temporary gateway token.', '请重新获取临时网关令牌。'],
  GATEWAY_OFF: ['Start the shared pool owner. Standalone serve only prints help.', '请启动共享池所有者。独立运行 serve 只会显示帮助。'],
  GATEWAY_TIMEOUT: ['The local gateway did not respond within two seconds. Check its status and retry.',
    '本机网关在两秒内没有响应。请检查运行状态后重试。'],
  WRONG_SERVICE: ['Confirm the local gateway port with the owner.', '请向所有者确认本机网关端口。'],
  AUTH_FAILED: ['Check the temporary token and client scope.', '请核对临时令牌和客户端授权。'],
  NO_MODELS: ['No models are authorized for this client.', '此客户端没有获授权的模型。'],
  MODEL_UNAVAILABLE: ['Check the selected model ID and authorization.', '请检查所选模型标识和授权。'],
  WIRE_UNAVAILABLE: ['Check the selected wire for this model.', '请核对模型支持的协议。'],
  TOOLS_UNAVAILABLE: ['Check tool support on this wire.', '请检查此协议上的工具支持。'],
  CONFIG_MISSING: ['Preview the client configuration with init.', '请先用 init 预览客户端配置。'],
  CONFIG_OLD: ['Written by an older version, where Codex gives up at the first busy answer. Update it with init codex-cli --write.',
    '这份配置是旧版写的，遇到繁忙 Codex 会直接报错。运行 init codex-cli --write 即可更新。'],
  CONFIG_UNCHECKED: ['This configuration location was not checked. Run doctor with the client name for details.',
    '未检查此客户端的配置位置。请运行 doctor 并指定客户端名称查看原因。'],
  CAPABILITY_UNKNOWN: ['This gateway did not report the model capability.', '此网关未报告模型能力。'],
}

function request(port, path, headers) {
  return new Promise((resolve, reject) => {
    const req = get({ host: '127.0.0.1', family: 4, port, path, headers, agent: false,
      signal: AbortSignal.timeout(2000) }, res => {
      const chunks = []
      let size = 0
      res.on('error', reject)
      res.on('data', chunk => {
        size += chunk.length
        if (size > 1024 * 1024) res.destroy(new Error('limit'))
        else chunks.push(chunk)
      })
      res.on('end', () => {
        let body
        try { body = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(Buffer.concat(chunks))) }
        catch { /* A missing JSON envelope cannot validate a listener. */ }
        resolve({ status: res.statusCode, body })
      })
    })
    req.on('error', reject)
  })
}

function auth(row, wire, token) {
  if (wire === 'gemini') return { 'x-goog-api-key': token }
  if (wire === 'messages' && row?.id !== 'claude-code') return { 'x-api-key': token }
  return { Authorization: 'Bearer ' + token }
}

const array = value => Array.isArray(value) && value.every(item => typeof item === 'string')
function capabilitiesValid(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    (value.toolsSupported === undefined || typeof value.toolsSupported === 'boolean') &&
    (value.wires === undefined || array(value.wires)) && (value.toolWires === undefined || array(value.toolWires))
}

function checkModels(body, health, row, { model, wire }, check) {
  if (body?.object !== 'list' || !Array.isArray(body.data) ||
      !body.data.every(item => typeof item?.id === 'string' && item.id && (item.object === undefined || item.object === 'model')) ||
      new Set(body.data.map(item => item.id)).size !== body.data.length) return check('models', 'fail', 'WRONG_SERVICE')
  if (!body.data.length) return check('models', 'fail', 'NO_MODELS')
  const selected = body.data.find(item => item.id === model)
  if (!selected) return check('models', 'fail', 'MODEL_UNAVAILABLE')
  check('models', 'pass', 'OK')
  const caps = selected.capabilities
  if ([caps, body.capabilities].some(info => info !== undefined && !capabilitiesValid(info))) return check('wire', 'fail', 'WRONG_SERVICE')
  if (!caps?.wires) check('wire', 'skip', 'CAPABILITY_UNKNOWN')
  else if (!caps.wires.includes(wire)) return check('wire', 'fail', 'WIRE_UNAVAILABLE')
  else check('wire', 'pass', 'OK')
  const available = [health, body.capabilities, caps].map(item => item?.toolWires).filter(item => item !== undefined)
  if (available.some(wires => !wires.includes(wire))) {
    return check('tools', row && row.id !== 'generic' ? 'fail' : 'skip', 'TOOLS_UNAVAILABLE')
  }
  if (!caps?.toolWires) return check('tools', 'skip', 'CAPABILITY_UNKNOWN')
  check('tools', 'pass', 'OK')
}

async function network(row, settings, token, check) {
  const { port, wire } = settings
  let stage = 'listener'
  try {
    const probe = await request(port, '/healthz')
    if (probe.status !== 401 || probe.body?.error?.code !== 'UNAUTHORIZED') return check(stage, 'fail', 'WRONG_SERVICE')
    check(stage, 'pass', 'OK')
    if (!token) return check('auth', 'skip', 'TOKEN_REQUIRED')
    const headers = auth(row, wire, token)
    stage = 'auth'
    const health = await request(port, '/healthz', headers)
    if ([401, 403].includes(health.status)) return check(stage, 'fail', 'AUTH_FAILED')
    const { ok, mode, capabilities } = health.body ?? {}
    if (health.status !== 200 || ok !== true || mode !== 'loopback' ||
        !capabilitiesValid(capabilities) || !array(capabilities.toolWires)) {
      return check(stage, 'fail', 'WRONG_SERVICE')
    }
    check(stage, 'pass', 'OK')
    stage = 'models'
    const models = await request(port, '/v1/models', headers)
    if ([401, 403].includes(models.status)) return check(stage, 'fail', 'AUTH_FAILED')
    if (models.status !== 200) return check(stage, 'fail', 'WRONG_SERVICE')
    checkModels(models.body, capabilities, row, settings, check)
  } catch (error) {
    check(stage, 'fail', error.code === 'ABORT_ERR' ? 'GATEWAY_TIMEOUT'
      : ['ECONNREFUSED', 'ECONNRESET'].includes(error.code) ? 'GATEWAY_OFF' : 'WRONG_SERVICE')
  }
}

async function local(row, settings, required, deps, clients, check) {
  try {
    const code = !required && skipCode(() => configTarget(row.id, deps), snapshot, settings.port)
    if (code) return check(row.id, 'skip', code)
    const { bytes } = snapshot(configTarget(row.id, deps))
    if (!bytes) return check(row.id, required ? 'fail' : 'skip', 'CONFIG_MISSING')
    if (required && deps.verifyEntry) return deps.verifyEntry(bytes)
      ? check(row.id, 'pass', 'OK') : check(row.id, 'fail', 'CONFIG_CHANGED')
    // Nanocoder only recognizes uppercase env var names; a lowercase --token-env cannot match a valid entry.
    if (row.id === 'nanocoder' && !/^[A-Z_][A-Z0-9_]*$/.test(settings.tokenEnvVar)) {
      return check(row.id, 'fail', 'CONFIG_CONFLICT')
    }
    // A profile can exist before Smart Flash is added. With no client selected
    // accept any configured wire, but still report mismatching owned entries.
    const wires = required ? [settings.wire] : row.wires, results = []
    for (const wire of wires) {
      if (wire === 'gemini' && settings.model.includes('/')) continue
      for (const opts of variants(row.id, { ...settings, wire }, bytes)) {
        try {
          const { patch } = await clients.plan(row, opts)
          const plan = planPatch(bytes, row.id, patch, opts)
          if (plan.old) {
            // Replay the selected connection, including its limits. Never copy a token value.
            const command = 'init ' + row.id + ' --write' + (wire === row.wires[0] ? '' : ' --wire ' + wire) +
              (opts.port && opts.port !== DEFAULT_PORT ? ' --port ' + opts.port : '') +
              (opts.model && opts.model !== DEFAULT_MODEL ? ' --model ' + opts.model : '') +
              (opts.tokenEnvVar && opts.tokenEnvVar !== DEFAULT_TOKEN_ENV ? ' --token-env ' + opts.tokenEnvVar : '') +
              (opts.images ? ' --images' : '') +
              (opts.contextWindow ? ' --context-window ' + opts.contextWindow : '') + (opts.maxOutputTokens ? ' --max-output-tokens ' + opts.maxOutputTokens : '')
            const action = row.id === 'codex-cli'
              ? (settings.lang === 'zh'
                ? '这份配置是旧版写的，遇到繁忙 Codex 会直接报错。运行 ' + command + ' 即可更新。'
                : 'Written by an older version, where Codex gives up at the first busy answer. Update it with ' + command + '.')
              : (settings.lang === 'zh'
                ? '这份配置是旧版写的。运行 ' + command + ' 即可更新。'
                : 'Written by an older version. Update it with ' + command + '.')
            return check(row.id, 'pass', 'CONFIG_OLD', action)
          }
          if (plan.status === 'unchanged') return check(row.id, 'pass', 'OK')
          results.push('missing')
        } catch (error) {
          if (!['CONFIG_CONFLICT', 'INVALID_TOKEN_ENV'].includes(publicCode(error))) throw error
          results.push('conflict')
        }
      }
    }
    check(row.id, ...verdict(row.id, results, required))
  } catch (error) { check(row.id, 'fail', publicCode(error, 'CONFIG_INVALID')) }
}

export async function doctor(row, settings, offline, deps, clients) {
  const { lang, tokenEnvVar } = settings, zh = lang === 'zh'
  const checks = []
  function check(id, state, code, action = advice[code]?.[zh ? 1 : 0]) {
    if (state === 'fail' && !action) action = errorText(code, lang)
    checks.push({ id, state, code, ...(action && code !== 'OK' ? { action } : {}) })
  }
  const http = !row || row.transport === 'http'
  if (http) {
    const token = (deps.env ?? process.env)[tokenEnvVar]
    const valid = typeof token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(token)
    check('token', valid ? 'pass' : 'fail', valid ? 'OK' : token ? 'TOKEN_INVALID' : 'TOKEN_MISSING')
    if (!offline) await network(row, settings, valid ? token : undefined, check)
    else check('network', 'skip', 'OFFLINE')
  } else {
    check('token', 'skip', 'NOT_HTTP')
    check('network', 'skip', 'NOT_HTTP')
  }
  if (row && !Object.hasOwn(formats, row.id)) {
    const url = 'http://127.0.0.1:' + settings.port + (['chat', 'responses'].includes(settings.wire) ? '/v1' : '')
    const action = http ? [zh ? '核对本机接入设置' : 'Check local settings', url, settings.wire, settings.model, tokenEnvVar].join(' · ')
      : row.transport === 'acp' ? (zh ? '检查本机 ACP 子进程。' : 'Check the local ACP child process.')
        : (zh ? '检查本机 Bridge MCP 标准输入输出配置。' : 'Check local Bridge MCP stdio settings.')
    check(row.id, 'skip', 'manual_check', row.note ? row.note + ' ' + action : action)
  } else if (row) await local(row, settings, true, deps, clients, check)
  else {
    const targets = clients.list(lang).filter(item => Object.hasOwn(formats, item.id))
    for (const item of targets) await local(clients.get(item.id), settings, false, deps, clients, check)
  }
  const error = checks.find(item => item.state === 'fail')?.code
  const lines = checks.map(({ id, state, code, action }) =>
    [id, zh ? STATE_ZH[state] : state, code, action].filter(Boolean).join(' · '))
  const text = [zh ? '本机接入检查' : 'Local setup checks', ...lines].join('\n')
  return { ok: !error, ...(error ? { error } : {}), checks, text }
}
