// Browser-safe 0.6.19 auto-write recipes. Credentials stay in the environment.
import { launch, renderAgentLaunch } from './launchers.mjs'

export const WRITE30_FORMATS = Object.freeze({
  zed: 'json', openclaw: 'json', nanobot: 'json', zeroclaw: 'toml', aider: 'yaml',
})

export const WRITE30_WIRES = Object.freeze({
  zed: Object.freeze(['chat', 'responses', 'messages']),
  openclaw: Object.freeze(['chat', 'responses', 'messages', 'gemini']),
  nanobot: Object.freeze(['chat']),
  zeroclaw: Object.freeze(['chat']),
  aider: Object.freeze(['chat']),
})

export const WRITE30_IDS = Object.freeze(Object.keys(WRITE30_FORMATS))
export const isWrite30 = id => typeof id === 'string' && Object.hasOwn(WRITE30_FORMATS, id)
export const write30Wires = id => isWrite30(id) ? WRITE30_WIRES[id] : undefined
export const write30TakesOutputLimit = (id, wire) => isWrite30(id) && WRITE30_WIRES[id].includes(wire)

const RESERVED_MODELS = new Set(['__proto__', 'prototype', 'constructor', 'true', 'false', 'null', '<<'])
const RAW_SECRET_RE = /^(?:sk-(?:proj-|ant-|kimi-|cp-)?[A-Za-z0-9_-]{20,}|tp-[\w.-]{10,}|(?:gh[pousr]|gsk)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{35}|(?:AKIA|ASIA)[A-Z0-9]{16})$/i
const OPENCLAW_API = Object.freeze({
  chat: 'openai-completions', responses: 'openai-responses',
  messages: 'anthropic-messages', gemini: 'google-generative-ai',
})
const json = value => JSON.stringify(value, null, 2)

function fail(code, message) {
  return Object.assign(new RangeError(code + ': ' + message), { code })
}

// Always a child shell. A variable set in the user's own window would outlive the client and reach the next tool.
const shellExport = (varName, tokenEnv, command, shell, lang) => launch({ shell, tokenEnv, lang }, command, varName)

export function normalizeWrite30Options(id, opts = {}) {
  if (!isWrite30(id)) throw fail('WRITE_UNSUPPORTED', 'Unsupported write30 target')
  const lang = opts.lang === 'zh' ? 'zh' : 'en'
  const wire = opts.wire ?? WRITE30_WIRES[id][0]
  if (!WRITE30_WIRES[id].includes(wire)) throw fail('UNSUPPORTED_WIRE', 'Unsupported wire for ' + id)
  const shell = opts.shell ?? 'sh'
  if (shell !== 'sh' && shell !== 'pwsh') throw fail('args', 'Invalid shell')
  const port = opts.port ?? 18432
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw fail('args', 'Invalid port')
  const model = opts.model ?? 'deepseek-v4.1-flash-1214'
  if (typeof model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9.:_+/-]{0,127}$/.test(model) ||
      /^[a-zA-Z0-9_-]{43}$/.test(model) || RAW_SECRET_RE.test(model) || RESERVED_MODELS.has(model.toLowerCase())) {
    throw fail('args', 'Invalid or reserved model ID')
  }
  if (wire === 'gemini' && model.includes('/')) throw fail('args', 'Gemini model ID cannot contain "/"')
  const tokenEnv = opts.tokenEnv ?? opts.tokenEnvVar ?? 'SMART_FLASH_TOKEN'
  if (typeof tokenEnv !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(tokenEnv) ||
      tokenEnv.length === 43 || tokenEnv.length > 128 || RAW_SECRET_RE.test(tokenEnv)) {
    throw fail('args', 'Invalid token environment variable name')
  }
  if (id === 'openclaw' && !/^[A-Z][A-Z0-9_]{0,127}$/.test(tokenEnv)) {
    throw fail('INVALID_TOKEN_ENV', 'OpenClaw SecretRef requires an uppercase environment variable name')
  }
  const contextWindow = opts.contextWindow ?? opts.maxContextTokens ?? 128000
  if (!Number.isSafeInteger(contextWindow) || contextWindow < 1) throw fail('args', 'Invalid context window')
  const rawOutput = opts.maxOutputTokens
  if (rawOutput !== undefined && (!Number.isSafeInteger(rawOutput) || rawOutput < 1)) {
    throw fail('args', 'Invalid maxOutputTokens')
  }
  // F-03: always clamp output tokens to at most half the context window.
  const maxOutputTokens = rawOutput === undefined ? undefined : Math.min(rawOutput, Math.ceil(contextWindow / 2))
  const origin = 'http://127.0.0.1:' + port
  const base = wire === 'chat' || wire === 'responses' ? origin + '/v1' : origin
  return Object.freeze({
    id, lang, wire, shell, port, model, tokenEnv, contextWindow, origin, base, images: opts.images === true,
    ...(maxOutputTokens !== undefined && { maxOutputTokens }),
  })
}

function zedRecipe({ wire, base, model, tokenEnv, contextWindow, maxOutputTokens, images, shell, lang }) {
  const bucket = wire === 'messages' ? 'anthropic_compatible' : 'openai_compatible'
  const ownedPath = 'language_models.' + bucket + '.smart_flash'
  const capabilities = wire === 'messages'
    ? { tools: true, images, prompt_caching: false }
    : { tools: true, images, ...(wire === 'responses' && { chat_completions: false }) }
  const entry = {
    name: model, display_name: model, max_tokens: contextWindow,
    ...(maxOutputTokens !== undefined && { max_output_tokens: maxOutputTokens }), capabilities,
  }
  const value = { api_url: base, available_models: [entry] }
  return {
    operation: 'insert-nested', ownedPath, ownedPaths: [ownedPath], value,
    snippet: json({ language_models: { [bucket]: { smart_flash: value } } }),
    launch: shellExport('SMART_FLASH_API_KEY', tokenEnv, 'zed', shell, lang),
    instructions: [lang === 'zh'
      ? `不要把密钥写入 settings.json；仅在 Zed 子进程内从 ${tokenEnv} 导出 SMART_FLASH_API_KEY。`
      : `Never store a key in settings.json; export SMART_FLASH_API_KEY from ${tokenEnv} in the Zed child process only.`],
  }
}

function openclawRecipe({ wire, base, model, tokenEnv, contextWindow, maxOutputTokens, images, lang }) {
  const ownedPath = 'models.providers.smart-flash'
  const value = {
    baseUrl: wire === 'gemini' ? base + '/v1beta' : base,
    api: OPENCLAW_API[wire],
    apiKey: { source: 'env', provider: 'default', id: tokenEnv },
    models: [{
      id: model, name: model, reasoning: false, input: images ? ['text', 'image'] : ['text'], contextWindow,
      ...(maxOutputTokens !== undefined && { maxTokens: maxOutputTokens }),
    }],
  }
  return {
    operation: 'insert-nested', ownedPath, ownedPaths: [ownedPath], value,
    snippet: json({ models: { providers: { 'smart-flash': value } } }),
    launch: `openclaw agent exec --model smart-flash/${model}`,
    instructions: lang === 'zh' ? [
      `启动前导出 ${tokenEnv}。OpenClaw 通过 SecretRef 从环境变量读取密钥。`,
      '严格离线时，请取消设置未使用的 OPENAI_API_KEY 和 GEMINI_API_KEY，以免 OpenClaw 自动启用云端 web_search。',
    ] : [
      `Export ${tokenEnv} before starting OpenClaw. SecretRef reads the key from the environment.`,
      'For air-gapped sessions, unset unused OPENAI_API_KEY and GEMINI_API_KEY variables so OpenClaw does not automatically enable cloud web_search.',
    ],
  }
}

function nanobotRecipe({ base, model, tokenEnv, contextWindow, maxOutputTokens, lang }) {
  const providerValue = { apiBase: base, apiKey: '${' + tokenEnv + '}' }
  const presetValue = {
    provider: 'smart_flash', model, contextWindowTokens: contextWindow,
    ...(maxOutputTokens !== undefined && { maxTokens: maxOutputTokens }),
  }
  const ownedPaths = ['providers.smart_flash', 'modelPresets.smart_flash']
  return {
    operation: 'insert-multi', ownedPath: ownedPaths[0], ownedPaths,
    value: { 'providers.smart_flash': providerValue, 'modelPresets.smart_flash': presetValue },
    snippet: json({ providers: { smart_flash: providerValue }, modelPresets: { smart_flash: presetValue } }),
    instructions: [lang === 'zh'
      ? `启动 nanobot 前导出 ${tokenEnv}。启动 nanobot agent 后，在对话中输入 /model smart_flash 切换预设。原有 providers.custom 和默认预设保持不变。`
      : `Export ${tokenEnv} before starting nanobot agent. Type /model smart_flash in chat to select the preset. Existing providers.custom and defaults stay untouched.`],
  }
}

function zeroclawRecipe({ base, model, tokenEnv, contextWindow, maxOutputTokens, shell, lang }) {
  const ownedPath = 'providers.models.custom.smart_flash'
  const value = {
    uri: base, model, wire_api: 'chat_completions', native_tools: true, context_window: contextWindow,
    ...(maxOutputTokens !== undefined && { max_tokens: maxOutputTokens }),
  }
  const command = `zeroclaw agent -a smart_flash -p custom.smart_flash --model '${model}'`
  const envVar = 'ZEROCLAW_providers__models__custom__smart_flash__api_key'
  const rows = Object.entries(value).map(([k, v]) => k + ' = ' + JSON.stringify(v))
  return {
    operation: 'append-table', ownedPath, ownedPaths: [ownedPath], value,
    snippet: ['schema_version = 4', '', '[providers.models.custom.smart_flash]', ...rows].join('\n'),
    // An agent for this run only. ZeroClaw refuses to start without one, and quickstart would pick another provider.
    launch: launch({ shell, tokenEnv, lang }, command, envVar, {
      ZEROCLAW_agents__smart_flash__model_provider: 'custom.smart_flash', ZEROCLAW_agents__smart_flash__risk_profile: 'smart_flash',
      ZEROCLAW_risk_profiles__smart_flash__level: 'supervised',
    }),
    instructions: lang === 'zh' ? [
      '启动命令会带一个只在本次运行有效的智能体 smart_flash，不改你已有的智能体。想用自己的，把 -a smart_flash 换成它的别名。',
      `请勿把密钥写入 config.toml。启动命令只在子进程内传递密钥。切换提供商时请保留 --model，否则沿用旧模型会导致 403 model_denied。`,
    ] : [
      'The launch command brings an agent named smart_flash for this run only and leaves your own agents alone. To use one of yours, put its alias in place of smart_flash after -a.',
      `Keep the key out of config.toml. The launch command passes the key only to the child process. Keep --model when switching providers to avoid reusing the old model and getting 403 model_denied.`,
    ],
  }
}

function aiderRecipe({ base, model, tokenEnv, maxOutputTokens, images, shell, lang }) {
  const name = 'openai/' + model
  const extra_params = { api_base: base, ...(maxOutputTokens !== undefined && { max_tokens: maxOutputTokens }) }
  // Aider looks this up in a file of its own, never in the settings of the model.
  const beside = images ? JSON.stringify({ [name]: { supports_vision: true } }) : undefined
  const value = { name, edit_format: 'diff', use_repo_map: true, extra_params }
  const lines = [
    '- name: ' + JSON.stringify(name),
    '  edit_format: "diff"',
    '  use_repo_map: true',
    '  extra_params:',
    '    api_base: ' + JSON.stringify(base),
    ...(maxOutputTokens !== undefined ? ['    max_tokens: ' + maxOutputTokens] : []),
  ]
  return {
    operation: 'append-yaml-item', ownedPath: 'models[' + name + ']', ownedPaths: ['models[' + name + ']'],
    value, snippet: lines.join('\n'),
    launch: renderAgentLaunch({ id: 'aider', wire: 'chat', base, model, tokenEnv, shell, lang }), ...(beside && { beside }),
    instructions: [lang === 'zh'
      ? `~/.aider.model.settings.yml 不保存密钥。请用启动命令运行，它只在子进程里把 ${tokenEnv} 传给 OPENAI_API_KEY。`
      : `No key is written to ~/.aider.model.settings.yml. Use the launch command. It passes ${tokenEnv} as OPENAI_API_KEY in a child process only.`,
    ...(beside ? [(lang === 'zh' ? '要让 Aider 看图片，再把这一行写进 ~/.aider.model.metadata.json：' : 'To let Aider look at pictures, also put this line into ~/.aider.model.metadata.json: ') + beside] : [])],
  }
}

export function renderWrite30Recipe(id, opts = {}) {
  const settings = normalizeWrite30Options(id, opts)
  const builders = {
    zed: zedRecipe, openclaw: openclawRecipe, nanobot: nanobotRecipe, zeroclaw: zeroclawRecipe, aider: aiderRecipe,
  }
  const built = builders[id](settings)
  return { id, format: WRITE30_FORMATS[id], wire: settings.wire, settings, ...built }
}

export function write30Intent(id, recipe) {
  if (!isWrite30(id)) throw fail('WRITE_UNSUPPORTED', 'Unsupported write30 target')
  return Object.freeze({
    targetId: id, format: WRITE30_FORMATS[id], operation: recipe.operation,
    ownedPath: recipe.ownedPath, ownedPaths: Object.freeze([...recipe.ownedPaths]), value: recipe.value,
  })
}
