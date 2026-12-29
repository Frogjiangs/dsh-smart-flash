import { launch, renderAgentLaunch } from './launchers.mjs'
import { compatibleProvider, json } from './providers.mjs'

const nest = (path, leaf) => path.split('.').reduceRight((inner, key) => ({ [key]: inner }), leaf)
const file = value => ({ snippet: json(value), ownedPath: '$file', value })
const entry = (ownedPath, value) => ({ snippet: json(nest(ownedPath, value)), ownedPath, value })
const item = (ownedPath, value) => ({ snippet: json(nest(ownedPath, [value])), ownedPath, value })
// For clients that need a limit when the model has published none.
const outputLimit = ({ contextWindow, maxOutputTokens }) => maxOutputTokens ?? Math.min(8192, Math.ceil(contextWindow / 2))
const conservative = zh => zh ? 'limit.output 是保守值，请改为该模型公布的输出上限。'
  : 'limit.output is conservative. Change it to the published output limit of the model.'
const choose = (zh, name) => zh ? '在模型列表中选择 ' + name + '。' : 'Select ' + name + ' in the model picker.'

function goose({ wire, base, endpoint, model, tokenEnv, contextWindow, images }) {
  const messages = wire === 'messages'
  return {
    ...file({
      name: 'smart_flash', engine: messages ? 'anthropic' : 'openai', display_name: 'Smart Flash',
      description: 'Smart Flash', api_key_env: tokenEnv, base_url: messages ? base : endpoint,
      models: [{ name: model, context_limit: contextWindow, ...(images && { supports_vision: true }) }], supports_streaming: true, requires_auth: true,
    }),
    launch: 'goose session --provider smart_flash --model ' + model,
  }
}

function junie({ wire, endpoint, model, tokenEnv, contextWindow }) {
  return {
    ...file({
      id: model, displayName: 'Smart Flash', baseUrl: endpoint,
      apiType: { chat: 'OpenAICompletion', responses: 'OpenAIResponses' }[wire],
      apiKey: '${' + tokenEnv + '}', maxContextLength: contextWindow,
    }),
    launch: 'junie --model custom:smart-flash',
  }
}

// Kilo and MiMo require context and output together. The gateway rejects a request above its output limit.
function kilo(options, zh) {
  const { model, contextWindow, maxOutputTokens } = options
  const value = compatibleProvider(options)
  value.models[model].limit = { context: contextWindow, output: outputLimit(options) }
  return {
    ...entry('provider.smart_flash', value),
    instructions: [
      choose(zh, 'smart_flash/' + model),
      ...(maxOutputTokens ? [] : [conservative(zh)]),
    ],
  }
}

function mimo(options, zh) {
  const { model, contextWindow, knownWindow, maxOutputTokens } = options
  const { options: connection, models, ...provider } = compatibleProvider(options)
  // One number alone is not accepted. Without both MiMo Code sends up to 1M, more than most other models take.
  if (maxOutputTokens || knownWindow) models[model].limit = { context: contextWindow, output: outputLimit(options) }
  return {
    ...entry('provider.smart_flash', { ...provider, only_configured_models: true, options: connection, models }),
    instructions: [
      choose(zh, 'smart_flash/' + model),
      ...(maxOutputTokens ? [] : [knownWindow ? conservative(zh) : zh
        ? '未设置 limit 时，MiMo Code 按 100 万上下文和 128000 输出发送请求。模型上限较低时，请同时设置 limit.context 和 limit.output。'
        : 'Without limit, MiMo Code assumes a 1M context and requests 128000 output tokens. For a smaller model set both limit.context and limit.output.']),
    ],
  }
}

function commandCode({ wire, base, model, tokenEnv, contextWindow }, zh) {
  return {
    ...entry('provider.smart-flash', {
      name: 'Smart Flash', api: { chat: 'openai-completions', responses: 'openai-responses' }[wire],
      baseURL: base, apiKey: '$' + tokenEnv, models: { [model]: { contextWindow } },
    }),
    instructions: [
      choose(zh, 'smart-flash/' + model),
      zh ? '若曾在 /connect 中为 smart-flash 保存密钥，请先清除，它会优先于环境变量。'
        : 'Clear any key saved for smart-flash in /connect. It takes precedence over the environment variable.',
    ],
  }
}

function crush({ wire, base, model, tokenEnv, contextWindow, maxOutputTokens, images }, zh) {
  const messages = wire === 'messages'
  // Older versions know only these type names. Current versions convert them in memory.
  // The Anthropic SDK appends /v1/messages, so its base must not include /v1.
  return {
    ...entry('providers.smart-flash', {
      name: 'Smart Flash', type: messages ? 'anthropic' : 'openai-compat', base_url: base, api_key: '$' + tokenEnv,
      ...(messages && { extra_headers: { 'anthropic-version': '2023-06-01' } }),
      models: [{
        id: model, name: model, context_window: contextWindow, ...(images && { supports_attachments: true }),
        ...(messages && maxOutputTokens && { default_max_tokens: maxOutputTokens }),
      }],
    }),
    instructions: [
      choose(zh, 'smart-flash/' + model),
      (zh ? '单次任务可运行 ' : 'For one task run ') + 'crush run --model smart-flash/' + model + (zh ? ' "任务"。' : ' "task".'),
      ...(messages && !maxOutputTokens ? [zh
        ? '未设置 default_max_tokens 时，Crush 每次最多输出 4096 个词元。请按模型公布的输出上限设置。'
        : 'Without default_max_tokens, Crush limits each reply to 4096 tokens. Set it to the published output limit of the model.'] : []),
    ],
  }
}

// Qwen Code adds enable_thinking to Chat requests for these models. The gateway accepts that boolean on Chat, but refuses
// it beside a conflicting reasoning_effort. This profile sends reasoning_effort alone, limited to the levels the gateway accepts.
const QWEN_DEEPSEEK = /(?:^|\/)deepseek-v4/i
const effortOnly = { reasoning: { profile: 'openai-effort', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' } }

function qwen({ wire, base, model, tokenEnv, contextWindow, maxOutputTokens, images }, zh) {
  const protocol = { chat: 'openai', messages: 'anthropic', gemini: 'gemini' }[wire]
  return {
    ...item('modelProviders.' + protocol, {
      id: model, name: 'Smart Flash', baseUrl: base, envKey: tokenEnv,
      ...(wire === 'chat' && QWEN_DEEPSEEK.test(model) && { capabilities: effortOnly }),
      generationConfig: {
        contextWindowSize: contextWindow,
        // It goes by the name of the model otherwise, and counts every DeepSeek but one as text only.
        ...(images && { modalities: { image: true } }),
        // Qwen Code asks for up to 64000. A model with a lower limit has to say so.
        ...(maxOutputTokens < 64000 && { samplingParams: { max_tokens: maxOutputTokens } }),
        // An explicit Google header stops Qwen Code from adding a second authentication header.
        ...(wire === 'gemini' && { customHeaders: { 'x-goog-api-key': '${' + tokenEnv + '}' } }),
      },
    }),
    instructions: [zh ? '项目设置中的 modelProviders 会整体替换用户设置。若看不到该模型，请检查项目设置。'
      : 'A modelProviders section in project settings replaces the user section. Check it if the model is missing.'],
    launch: 'qwen --auth-type ' + protocol + ' --model ' + model,
  }
}

function droid({ wire, base, model, tokenEnv, contextWindow, maxOutputTokens, images }, zh) {
  return {
    ...item('customModels', {
      id: 'custom:smart-flash', model, displayName: 'Smart Flash', baseUrl: base, apiKey: '${' + tokenEnv + '}',
      provider: { chat: 'generic-chat-completion-api', responses: 'openai', messages: 'anthropic' }[wire],
      maxContextLimit: contextWindow,
      // Without it Droid requests 131072, which the gateway refuses for a model with a lower limit.
      ...(maxOutputTokens && { maxOutputTokens }),
      ...(images && { noImageSupport: false }),
    }),
    launch: 'droid exec --model custom:smart-flash',
    instructions: [choose(zh, 'Smart Flash'), zh ? '在启动命令后加上双引号括起来的任务。'
      : 'Append the task in double quotes to the launch command.'],
  }
}

function codebuddy(options, zh) {
  const { endpoint, model, tokenEnv, contextWindow, maxOutputTokens, images } = options
  return {
    ...item('models', {
      id: model, name: 'Smart Flash', vendor: 'OpenAI', url: endpoint, apiKey: '${' + tokenEnv + '}',
      maxInputTokens: contextWindow, ...(maxOutputTokens && { maxOutputTokens }), supportsToolCall: true, ...(images && { supportsImages: true }),
    }),
    instructions: [zh ? '若内置模型使用相同标识，此条目会替换它。'
      : 'This entry replaces a built-in model with the same ID.'],
    // Otherwise CodeBuddy writes a copy of the token to ~/.codebuddy/shell-snapshots.
    launch: launch(options, 'codebuddy --model ' + model, undefined, { CODEBUDDY_DISABLE_SHELL_SNAPSHOT: '1' }),
  }
}

function nanocoder({ base, model, tokenEnv, contextWindow }, zh) {
  if (!/^[A-Z_][A-Z0-9_]*$/.test(tokenEnv)) {
    throw new TypeError(zh ? 'Nanocoder 只识别全大写的环境变量名。' : 'Nanocoder requires an uppercase environment variable name')
  }
  return {
    ...item('nanocoder.providers', {
      name: 'Smart Flash', baseUrl: base, apiKey: '${' + tokenEnv + '}', models: [model], contextWindow,
    }),
    instructions: [zh ? '用 /model 选择 Smart Flash 下的 ' + model + '。' : 'Use /model to select ' + model + ' under Smart Flash.'],
  }
}

// Checked with Cline CLI 3.0.77. It asks for at most 32000 output tokens and ignores a limit in this file. The file belongs to a data folder that only our launch command names.
// Without a saved key Cline reads the variable of the provider, which the launch command sets.
function cline(options) {
  const { base, model, contextWindow } = options, provider = 'openai-compatible'
  return {
    ...file({
      version: 1, lastUsedProvider: provider, modes: {},
      providers: { [provider]: {
        settings: { provider, model, contextWindow, baseUrl: base },
        // Cline requires a date and replaces it on every run.
        updatedAt: '2026-01-01T00:00:00.000Z', tokenSource: 'manual',
      } },
    }),
    launch: renderAgentLaunch(options),
  }
}

/** VS Code keeps the key in its encrypted storage. It replaces this name with its own once the key is entered. */
export const EDITOR_SECRET = '${input:chat.lm.secret.smart-flash}'

// Checked with VS Code 1.151.1. Input and output together must not exceed the context window.
function copilot(options, zh) {
  const { wire, endpoint, model, contextWindow, tokenEnv, images = false } = options, output = outputLimit(options)
  const value = {
    name: 'Smart Flash', vendor: 'customendpoint', apiKey: EDITOR_SECRET, apiType: wire === 'chat' ? 'chat-completions' : wire,
    models: [{
      id: model, name: 'Smart Flash', url: endpoint, toolCalling: true, vision: images, streaming: true,
      ...(wire === 'responses' && { statefulResponses: false }),
      contextWindow, maxInputTokens: contextWindow - output, maxOutputTokens: output,
    }],
  }
  return {
    snippet: json([value]), ownedPath: '$root', value,
    instructions: zh ? [
      '在 VS Code 中运行 Chat: Manage Language Models，右键 Smart Flash，选 Update API Key，粘贴 ' + tokenEnv + ' 的值。只需一次，换令牌后再粘贴。',
      '保持默认的 Copilot 模式，确认 VS Code settings.json 已启用 "chat.agentHost.byokModels.enabled": true（一键写入会自动合并），再选择 Smart Flash 模型。',
    ] : [
      'In VS Code run Chat: Manage Language Models, right-click Smart Flash, choose Update API Key and paste the value of ' + tokenEnv + '. Do this once, and again after rotating the token.',
      'Keep the default Copilot harness, confirm "chat.agentHost.byokModels.enabled": true in VS Code settings.json (merged automatically by --write), then select the Smart Flash model.',
    ],
  }
}

export function renderJsonClient(options) {
  const zh = options.lang === 'zh'
  switch (options.id) {
    case 'goose': return goose(options)
    case 'junie-cli': return junie(options)
    case 'kilo-code': return kilo(options, zh)
    case 'mimo-code': return mimo(options, zh)
    case 'command-code': return commandCode(options, zh)
    case 'crush': return crush(options, zh)
    case 'qwen-code': return qwen(options, zh)
    case 'droid': return droid(options, zh)
    case 'codebuddy': return codebuddy(options, zh)
    case 'nanocoder': return nanocoder(options, zh)
    case 'cline': return cline(options)
    case 'copilot-byok': return copilot(options, zh)
  }
}
