import { launch, renderAgentLaunch } from './launchers.mjs'

// Settings are validated before rendering, so JSON strings are valid in TOML too.
const table = (header, fields) =>
  [header, ...Object.entries(fields).map(([key, value]) => key + ' = ' + JSON.stringify(value))].join('\n')

// The keys of value are table paths. Every table belongs to the same all-or-nothing edit.
// A list of objects becomes an array of tables below its own table.
function tables(value) {
  const list = v => Array.isArray(v) && typeof v[0] === 'object'
  const snippet = Object.entries(value).flatMap(([path, fields]) => {
    const rows = Object.entries(fields)
    return [table('[' + path + ']', Object.fromEntries(rows.filter(([, v]) => !list(v)))),
      ...rows.filter(([, v]) => list(v)).flatMap(([key, items]) => items.map(item => table('[[' + path + '.' + key + ']]', item)))]
  }).join('\n\n')
  return { snippet, ownedPath: Object.keys(value)[0], value }
}

function vibe({ base, model, tokenEnv, contextWindow, images, lang }) {
  const value = [
    table('[[providers]]', {
      name: 'smart-flash', api_base: base, api_key_env_var: tokenEnv, api_style: 'openai', backend: 'generic',
    }),
    table('[[models]]', {
      name: model, provider: 'smart-flash', alias: 'smart-flash', max_context_length: contextWindow, ...(images && { supports_images: true }),
    }),
  ].join('\n\n')
  return {
    snippet: value, ownedPath: '$file', value,
    instructions: [lang === 'zh'
      ? '需要 Vibe 3.2.4 或更高版本。在模型列表中选择 smart-flash，或在启动前设置 VIBE_ACTIVE_MODEL=smart-flash。'
      : 'Requires Vibe 3.2.4 or later. Select smart-flash in the model picker or set VIBE_ACTIVE_MODEL=smart-flash before starting.'],
  }
}

function kimi(options) {
  const { base, model, tokenEnv, contextWindow, maxOutputTokens, images, lang } = options
  return {
    ...tables({
      'providers.smart-flash': { type: 'openai', base_url: base, api_key_env: tokenEnv },
      'models.smart-flash': {
        provider: 'smart-flash', model, max_context_size: contextWindow, ...(maxOutputTokens && { max_output_size: maxOutputTokens }),
        ...(images && { capabilities: ['image_in'] }),
      },
    }),
    instructions: [lang === 'zh'
      ? '需要 Kimi Code 2.0.1 或更高版本。两张表都添加后运行 kimi -m smart-flash。下方启动命令只影响当前会话，不需要这两张表。'
      : 'Requires Kimi Code 2.0.1 or later. Add both tables, then run kimi -m smart-flash. The launch command below is for one session and does not need the tables.'],
    launch: renderAgentLaunch(options),
  }
}

function codewhale(options) {
  const { wire, base, model, tokenEnv, contextWindow, maxOutputTokens, lang } = options
  // Chat is the default. Codewhale adds /v1/messages to an unversioned base.
  const api = { responses: 'responses', messages: 'anthropic' }[wire]
  return {
    ...tables({
      'providers.smart-flash': {
        kind: 'openai-compatible', base_url: base, api_key_env: tokenEnv, model,
        ...(api && { wire: api }), context_window: contextWindow,
      },
    }),
    instructions: [lang === 'zh'
      ? 'Codewhale 仅在 exec、fleet 等子命令中支持自定义 --provider。交互式会话请直接运行 codewhale，再用 /model 或 F3 选择 smart-flash（或在 ~/.codewhale/config.toml 中设置 provider = "smart-flash"）。'
      : 'Codewhale accepts custom --provider only on subcommands such as exec or fleet. For interactive TUI sessions, run codewhale and pick smart-flash via /model or F3 (or set provider = "smart-flash" in ~/.codewhale/config.toml).'],
    // From the terminal these replace the address and the model of any provider.
    // It asks for 32768 output tokens and has only this variable to lower that.
    launch: launch(options, 'codewhale --provider smart-flash exec task', undefined,
      maxOutputTokens < 32768 ? { CODEWHALE_MAX_OUTPUT_TOKENS: String(maxOutputTokens) } : {},
      ['DEEPSEEK', 'CODEWHALE'].flatMap(name => [name + '_BASE_URL', name + '_MODEL'])),
  }
}

// Checked with Open Interpreter 0.0.71, a fork of Codex. A bare word after -c is read as a string, so no shell can drop its quotes.
function interpreter({ wire, base, model, tokenEnv, contextWindow, lang }) {
  const settings = ['model_provider=smart_flash', 'model_context_window=' + contextWindow,
    // For some model names it picks another harness, which cannot use a custom provider.
    'harness=',
    // A snapshot copies every variable, including the token, into ~/.openinterpreter.
    'features.shell_snapshot=false', 'web_search=disabled', 'features.multi_agent=false', 'features.goals=false']
  return {
    ...tables({ 'model_providers.smart_flash': { name: 'Smart Flash', base_url: base, env_key: tokenEnv, wire_api: wire } }),
    instructions: [lang === 'zh'
      ? '请用下方命令启动。它仅为本次运行选择模型，并关闭终端快照、网页搜索、子智能体和目标。'
      : 'Use the command below. For this run only it selects the model and turns off shell snapshots, web search, subagents and goals.'],
    launch: 'interpreter -m ' + model + settings.map(item => ' -c ' + item).join(''),
  }
}

// Checked with Deep Agents Code 0.2.30. class_path gives Smart Flash a provider of its own, beside the built-in OpenAI and Anthropic ones.
function deepagents({ wire, base, model, tokenEnv, contextWindow, maxOutputTokens, lang }) {
  const messages = wire === 'messages', path = 'models.providers.smart_flash'
  const params = messages ? maxOutputTokens && { max_tokens: maxOutputTokens } : { use_responses_api: false }
  return {
    ...tables({
      [path]: { class_path: messages ? 'langchain_anthropic:ChatAnthropic' : 'langchain_openai:ChatOpenAI',
        base_url: base, api_key_env: tokenEnv, models: [model] },
      ...(params && { [path + '.params']: params }),
      [path + '.profile']: { tool_calling: true, max_input_tokens: contextWindow },
    }),
    instructions: [lang === 'zh' ? '也可以在运行中用 /model 选择 smart_flash:' + model + '。' : 'You can also select smart_flash:' + model + ' with /model.'],
    launch: 'dcode --model smart_flash:' + model,
  }
}

// Checked with jcode 1.12.0. Its full-screen view ignores a profile of the Anthropic type, so only Chat is offered.
function jcode({ base, model, tokenEnv, contextWindow, lang }) {
  return {
    ...tables({ 'providers.smart-flash': {
      type: 'openai-compatible', base_url: base,
      api_key_env: tokenEnv, default_model: model, models: [{ id: model, context_window: contextWindow }],
    } }),
    instructions: [lang === 'zh' ? '下方命令只在本次运行中使用 Smart Flash。jcode 已经开着时，先运行 jcode server stop，否则它会继续用原来的服务。'
      : 'The command below uses Smart Flash for this run only. If jcode is already open, run "jcode server stop" first. Otherwise it stays with its earlier service.'],
    launch: 'jcode --provider-profile smart-flash',
  }
}

export function renderTomlClient(options) {
  switch (options.id) {
    case 'mistral-vibe': return vibe(options)
    case 'kimi-cli': return kimi(options)
    case 'codewhale': return codewhale(options)
    case 'open-interpreter': return interpreter(options)
    case 'deepagents': return deepagents(options)
    case 'jcode': return jcode(options)
  }
}
