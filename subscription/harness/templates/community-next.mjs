import { yamlProvider } from './cli-agents.mjs'
import { dockerLaunch, launch } from './launchers.mjs'
import { json } from './providers.mjs'

const API_IDS = Object.freeze({
  chat: 'openai-completions', responses: 'openai-responses',
  messages: 'anthropic-messages', gemini: 'google-generative-ai',
})

function gajae({ wire, base, model, tokenEnv, contextWindow, maxOutputTokens, images }, zh) {
  const value = {
    baseUrl: wire === 'gemini' ? base + '/v1beta' : base,
    api: API_IDS[wire],
    apiKey: tokenEnv,
    auth: 'apiKey',
    models: [{
      id: model, name: model, reasoning: false,
      input: images ? ['text', 'image'] : ['text'],
      contextWindow,
      ...(maxOutputTokens && { maxTokens: maxOutputTokens }),
      compat: { supportsStore: false },
    }],
  }
  return {
    snippet: ['providers:', ...yamlProvider('smart-flash', value)].join('\n'),
    ownedPath: 'providers.smart-flash',
    value,
    launch: 'gjc --model smart-flash/' + model,
    instructions: [zh
      ? '在 ~/.gjc/agent/config.yml 中将 modelBindings.modelRoles 指向 smart-flash/' + model + '，避免辅助角色回落到云端模型。'
      : 'Point modelBindings.modelRoles in ~/.gjc/agent/config.yml to smart-flash/' + model + ' so helper roles stay local.'],
  }
}

function dockerAgent(options, zh) {
  const { wire, base, model, tokenEnv, maxOutputTokens } = options
  const api_type = wire === 'chat' ? 'openai_chatcompletions' : wire === 'responses' ? 'openai_responses' : undefined
  if (!api_type && wire !== 'messages') return
  const value = {
    provider: api_type ? 'openai' : 'anthropic',
    ...(api_type && { api_type }),
    base_url: base,
    token_key: tokenEnv,
    ...(maxOutputTokens && { max_tokens: maxOutputTokens }),
    provider_opts: { replay_reasoning: false },
  }
  return {
    snippet: ['providers:', ...yamlProvider('smart_flash', value)].join('\n'),
    ownedPath: 'providers.smart_flash',
    value,
    launch: dockerLaunch(options),
    instructions: [zh
      ? '在智能体 YAML 中将 compaction_model 设为 smart_flash/' + model + '，避免压缩摘要走云端模型。'
      : 'Set compaction_model: smart_flash/' + model + ' in your agent YAML so compaction stays local.'],
  }
}

// Required by Octofriend even for non-interactive prompts. Never copy a local login name.
export const OCTO_DEFAULT_NAME = 'unknown'

function octofriend({ wire, base, model, tokenEnv, contextWindow, images }, zh) {
  const value = {
    type: { chat: 'standard', responses: 'openai-responses', messages: 'anthropic' }[wire],
    nickname: 'Smart Flash',
    baseUrl: base,
    auth: { type: 'env', name: tokenEnv },
    model,
    context: contextWindow,
    modalities: {
      image: images
        ? { enabled: true, maxSizeMB: 10, acceptedMimeTypes: ['image/jpeg', 'image/png', 'image/gif', 'image/webp'] }
        : { enabled: false, maxSizeMB: 10, acceptedMimeTypes: [] },
    },
  }
  return {
    snippet: json({ yourName: OCTO_DEFAULT_NAME, models: [value] }),
    ownedPath: 'models',
    value,
    launch: 'octo',
    instructions: [zh ? '在模型列表中选择 Smart Flash。' : 'Select Smart Flash in the model picker.'],
  }
}

function miniSweAgent(options, zh) {
  const { wire, base, model, contextWindow, maxOutputTokens } = options
  // No Gemini: LiteLLM sends the history of tool calls with field names only Google itself accepts, and no setting changes them.
  const [prefix, provider, modelClass, keyVar, clear] = {
    chat: ['openai/', 'openai', 'litellm', 'OPENAI_API_KEY', ['OPENAI_BASE_URL']],
    responses: ['openai/', 'openai', 'litellm_response', 'OPENAI_API_KEY', ['OPENAI_BASE_URL']],
    messages: ['anthropic/', 'anthropic', 'litellm', 'ANTHROPIC_API_KEY', ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL']],
  }[wire]
  // Its Responses class drops the Chat name of the limit without a word.
  const limit = wire === 'responses' ? 'max_output_tokens' : 'max_tokens'
  const value = {
    model: {
      model_name: prefix + model,
      model_class: modelClass,
      cost_tracking: 'ignore_errors',
      // It looks the window up by name and quits before the first request if it does not know the model.
      context_window: contextWindow,
      model_kwargs: {
        api_base: base,
        custom_llm_provider: provider,
        ...(maxOutputTokens && { [limit]: maxOutputTokens }),
      },
    },
  }
  const snippet = [
    'model:',
    '  model_name: ' + JSON.stringify(value.model.model_name),
    '  model_class: ' + JSON.stringify(value.model.model_class),
    '  cost_tracking: "ignore_errors"',
    '  context_window: ' + contextWindow,
    '  model_kwargs:',
    '    api_base: ' + JSON.stringify(base),
    '    custom_llm_provider: ' + JSON.stringify(provider),
    ...(maxOutputTokens ? ['    ' + limit + ': ' + maxOutputTokens] : []),
  ].join('\n')
  const configArg = options.shell === 'pwsh'
    ? "(Join-Path $HOME '.config/mini-swe-agent/smart-flash.yaml')"
    : '"$HOME/.config/mini-swe-agent/smart-flash.yaml"'
  return {
    snippet,
    ownedPath: '$file',
    value,
    launch: launch(options, 'mini -c mini.yaml -c ' + configArg, keyVar, {
      MSWEA_CONFIGURED: 'true',
      MSWEA_COST_TRACKING: 'ignore_errors',
    }, [...clear, 'MSWEA_MINI_CONFIG_PATH']),
    instructions: [zh
      ? '配置文件不含密钥；启动命令叠加内置 mini.yaml 与本机配置，设置 MSWEA_CONFIGURED=true 跳过首次向导（避免把令牌明文写入 .env），并忽略未知模型定价。'
      : 'The YAML file holds no key; the launch command overlays built-in mini.yaml with this file, sets MSWEA_CONFIGURED=true to skip the first-run wizard (avoiding plaintext .env saves), and ignores unknown model pricing.'],
  }
}

function nullclaw(options, zh) {
  const { base, model } = options
  const value = { base_url: base }
  return {
    snippet: json({ models: { providers: { anthropic: value } } }),
    ownedPath: 'models.providers.anthropic',
    value,
    launch: launch(options, 'nullclaw agent', 'ANTHROPIC_API_KEY', {
      NULLCLAW_PROVIDER: 'anthropic',
      NULLCLAW_MODEL: model,
    }, ['ANTHROPIC_AUTH_TOKEN']),
    instructions: [zh
      ? '配置文件不保存密钥。请用启动命令通过 ANTHROPIC_API_KEY 传入令牌，并避免在 model_routes 中配置额外的 vision 路由。'
      : 'No key is saved in config.json. Use the launch command to pass ANTHROPIC_API_KEY and leave vision unset in model_routes.'],
  }
}

export function renderNextCommunityClient(options) {
  const zh = options.lang === 'zh'
  switch (options.id) {
    case 'gajae-code': return gajae(options, zh)
    case 'docker-agent': return dockerAgent(options, zh)
    case 'octofriend': return octofriend(options, zh)
    case 'mini-swe-agent': return miniSweAgent(options, zh)
    case 'nullclaw': return nullclaw(options, zh)
  }
}
