import { json, compatibleProvider, modelProvider } from './providers.mjs'
import { launch, renderAgentLaunch, renderCodexLaunch } from './launchers.mjs'

export function codexLines(value) {
  return [
    '[model_providers.smart_flash]',
    ...Object.entries(value).flatMap(([key, v]) => v && typeof v === 'object' && !Array.isArray(v)
      ? Object.entries(v).map(([sub, val]) => key + '.' + sub + ' = ' + JSON.stringify(val))
      : [key + ' = ' + JSON.stringify(v)]),
  ]
}

function codex(options) {
  const { base, model, tokenEnv, lang } = options
  const value = {
    name: 'Smart Flash', base_url: base, env_key: tokenEnv,
    wire_api: 'responses', supports_standalone_web_search: false,
    capabilities: { remote_compaction: 'unsupported', external_web_access: false },
    supports_websockets: false,
  }
  const snippet = [
    (lang === 'zh' ? '# 启动时选择模型 ' : '# Model selected at launch: ') + model,
    ...codexLines(value),
  ].join('\n')
  return { snippet, launch: renderCodexLaunch(options), ownedPath: 'model_providers.smart_flash', value }
}

function opencode(options) {
  const { wire, base, model, tokenEnv, opencodeVersion, knownWindow, maxOutputTokens, images, lang } = options
  const legacy = opencodeVersion === 1
  const key = legacy ? 'provider' : 'providers'
  const pkg = { chat: 'openai-compatible', responses: 'openai-compatible/responses', messages: 'anthropic' }[wire]
  // OpenCode takes both numbers together. Without them it assumes 200000 and 32000.
  const limit = knownWindow && { limit: { context: knownWindow, output: maxOutputTokens ?? Math.min(32000, Math.ceil(knownWindow / 2)) } }
  const former = legacy && compatibleProvider(options)
  const capabilities = { input: images ? ['text', 'image'] : ['text'], output: ['text'] }
  const value = legacy ? { ...former, name: 'Smart Flash (OpenCode v1)', models: { [model]: { ...former.models[model], ...limit } } } : {
    name: 'Smart Flash (OpenCode v2)',
    package: '@opencode/ai/providers/' + pkg, settings: { baseURL: wire === 'messages' ? base + '/v1' : base },
    env: [tokenEnv], models: { [model]: { name: model, capabilities, ...limit } },
  }
  return {
    snippet: json({ [key]: { smart_flash: value } }),
    instructions: [(lang === 'zh' ? '选择模型 ' : 'Select ') + 'smart_flash/' + model],
    ownedPath: key + '.smart_flash', value,
  }
}

function pi(options) {
  const provider = modelProvider(options, true)
  if (options.id === 'oh-my-pi') {
    const { baseUrl, api, models: [entry] } = provider
    // Avoid OMP's automatic reasoning-probe POST and implicit Anthropic OAuth.
    const value = { baseUrl, api, apiKey: options.tokenEnv, auth: 'apiKey',
      models: [{ ...entry, reasoning: false }] }
    const snippet = ['providers:', ...yamlProvider('smart-flash', value)].join('\n')
    return { snippet, ownedPath: 'providers.smart-flash', value }
  }
  return {
    snippet: json({ $schema: 'https://pi.dev/schemas/models.schema.json', providers: { 'smart-flash': provider } }),
    ownedPath: 'providers.smart-flash', value: provider,
  }
}

// A list of plain words, as people write it. The parser of the writer reads no quotes in there.
const yamlValue = v => Array.isArray(v) ? '[' + v.join(', ') + ']' : JSON.stringify(v)
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v)

function yamlEntry(k, v, pad, firstPad = pad) {
  if (!isObj(v)) return [firstPad + k + ': ' + yamlValue(v)]
  const entries = Object.entries(v)
  if (!entries.length) return [firstPad + k + ': {}']
  return [firstPad + k + ':', ...entries.flatMap(([ck, cv]) => yamlEntry(ck, cv, pad + '  '))]
}

// Both the preview and writer use the client's model shape (an OMP/Gajae list, a Hermes map, or a plain provider map).
export function yamlProvider(name, value, indent = '  ') {
  const { models, ...fields } = value
  const lines = [name + ':', ...Object.entries(fields).flatMap(([k, v]) => yamlEntry(k, v, '  '))]
  if (models !== undefined) {
    lines.push('  models:')
    if (Array.isArray(models)) {
      for (const item of models) {
        lines.push(...Object.entries(item).flatMap(([k, v], i) => yamlEntry(k, v, '      ', i ? '      ' : '    - ')))
      }
    } else {
      for (const [model, item] of Object.entries(models)) {
        const rows = Object.entries(item).flatMap(([k, v]) => yamlEntry(k, v, '      '))
        lines.push('    ' + JSON.stringify(model) + (rows.length ? ':' : ': {}'), ...rows)
      }
    }
  }
  return lines.map(line => indent + line)
}

function hermes(options) {
  const { wire, base, model, tokenEnv, knownWindow, maxOutputTokens, images, lang } = options
  const api_mode = { chat: 'chat_completions', responses: 'codex_responses', messages: 'anthropic_messages' }[wire]
  const value = { base_url: base, key_env: tokenEnv, api_mode,
    ...(maxOutputTokens && wire !== 'messages' && { extra_body: { [wire === 'responses' ? 'max_output_tokens' : 'max_tokens']: maxOutputTokens } }),
    // The Messages adapter ignores extra_body. Send a ceiling to the local gateway only.
    ...(maxOutputTokens && wire === 'messages' && { extra_headers: { 'x-smart-flash-max-output-tokens': String(maxOutputTokens) } }),
    models: { [model]: { ...(knownWindow && { context_length: knownWindow }), ...(images && { supports_vision: true }) } } }
  // Model selection is a preview for manual setup. The writer owns only the provider.
  const snippet = [
    'providers:', ...yamlProvider('smart_flash', value),
    'model:', '  default: "' + model + '"', '  provider: "custom:smart_flash"',
  ].join('\n')
  // Older releases read HERMES_MAX_TOKENS. Hermes 1.1.2 uses extra_body for OpenAI requests.
  const start = launch(options, 'hermes chat --provider custom:smart_flash --model ' + model, undefined, {
    // On a new computer it asks for its setup and quits. This key counts as a finished one. It is for LM Studio, which Hermes
    // uses only when chosen, and a key in the terminal or in Hermes' own .env file stays in force.
    LM_API_KEY: { keep: 'unused' },
    ...(maxOutputTokens < 65536 && { HERMES_MAX_TOKENS: String(maxOutputTokens) }),
  })
  return { snippet, launch: start, ownedPath: 'providers.smart_flash', value,
    // With --provider it looks up supports_vision at the provider in its settings, not at the one it runs on.
    ...(images && { instructions: [lang === 'zh' ? '只有把 Smart Flash 设为 Hermes 的默认模型，它才会发图片。'
      : 'Hermes sends pictures only when Smart Flash is its default model.'] }) }
}

export function renderCliAgent(options) {
  const { id, model, tokenEnv, base, contextWindow, lang } = options
  switch (id) {
    case 'claude-code':
    case 'gemini-cli':
    case 'aider':
    case 'openhands':
    case 'copilot-cli':
    case 'openclaude':
      return { snippet: renderAgentLaunch(options) }
    case 'letta-code':
      return {
        snippet: 'letta connect openai-compatible --backend local --base-url ' + base + ' --api-key <' + tokenEnv + '>',
        instructions: [lang === 'zh'
          ? '此命令会把令牌明文存盘，介意请勿使用。运行时换成 ' + tokenEnv + ' 的值，不用时在 Smart Flash 中撤销令牌。启动用 letta --backend local。'
          : 'This command saves the token as plain text. Skip it if that is not acceptable. Replace the placeholder with the value of ' + tokenEnv +
            ' and revoke the token in Smart Flash when you are done. Start with letta --backend local.'],
      }
    case 'codex-cli': return codex(options)
    case 'opencode': return opencode(options)
    case 'pi':
    case 'oh-my-pi': return pi(options)
    case 'plandex':
      return { snippet: json({
        providers: [{ name: 'smart-flash', baseUrl: base, apiKeyEnvVar: tokenEnv }],
        models: [{ name: model, provider: 'smart-flash', contextWindow }],
      }) }
    case 'hermes': return hermes(options)
    case 'forgecode':
      return { snippet: ['OpenAI Chat', 'base_url = ' + base, 'model = ' + model, 'env = ' + tokenEnv].join('\n') }
    case 'iflow':
      return { snippet: json({
        selectedAuthType: 'openai-compatible', baseUrl: base, modelName: model, apiKey: '$' + tokenEnv,
      }) }
  }
}
