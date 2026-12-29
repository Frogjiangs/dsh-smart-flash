import { json, manualProfile, modelProvider } from './providers.mjs'
import { renderAgentLaunch, renderSdkLaunch } from './launchers.mjs'

function zed({ wire, model, contextWindow, base, tokenEnv, images = false, lang }) {
  const messages = wire === 'messages'
  const bucket = messages ? 'anthropic_compatible' : 'openai_compatible'
  const capabilities = messages
    ? { tools: true, images, prompt_caching: false }
    : { tools: true, images, ...(wire === 'responses' && { chat_completions: false }) }
  const provider = {
    api_url: base,
    available_models: [{ name: model, display_name: model, max_tokens: contextWindow, capabilities }],
  }
  return {
    snippet: json({ language_models: { [bucket]: { smart_flash: provider } } }),
    instructions: [lang === 'zh' ? '仅在 Zed 子进程内从 ' + tokenEnv + ' 设置 SMART_FLASH_API_KEY。' :
      'Set SMART_FLASH_API_KEY from ' + tokenEnv + ' only in the Zed child process.'],
  }
}

// Bridge lists Auggie CLI apart from the Augment extension. Keep the name that was asked for.
export function bridgeClient(id, requested) {
  return id === 'augment' && /^\s*(?:auggie|augment-cli)\s*$/i.test(requested) ? 'auggie' : id
}

export function renderLocalHandoff({ id, lang }) {
  const zh = lang === 'zh'
  if (id === 't3-code' || id === 'qoder' || id === 'toad') {
    const location = id === 't3-code' ? 'T3 Code > Settings > Providers > Add provider'
      : id === 'qoder' ? 'Qoder CLI > ACP' : 'Toad (ACP TUI)'
    return { snippet: [location, zh
      ? '用已配置的本机 ACP 子进程运行任务，或通过本机 Harness Bridge MCP 的 stdio 连接交接任务。'
      : 'Run a configured local ACP child or hand off tasks through local Harness Bridge MCP over stdio.',
    ].join('\n') }
  }
  const client = id === 'augment-cli' ? 'auggie' : id
  const preview = 'node dsh-bridge.mjs init --client ' + client + ' --lang ' + lang
  const extra = id === 'augment'
    ? [
      zh ? '若使用 Auggie CLI，请用：' : 'For Auggie CLI, use:',
      'node dsh-bridge.mjs init --client auggie --lang ' + lang,
    ]
    : []
  return { snippet: [
    zh ? '在本机 Harness Bridge MCP 连接器目录中预览 stdio 配置。'
      : 'Preview the stdio settings in the local Harness Bridge MCP connector directory.',
    preview,
    ...extra,
    zh ? '合并连接器生成的 command 和 args，选择已授权的本机工作区后派发任务。'
      : 'Merge the generated command and args. Select an authorized local workspace and dispatch the task.',
  ].join('\n') }
}

function manualKey({ lang, tokenEnv }) {
  return lang === 'zh' ? '只在进程内通过 ' + tokenEnv + ' 传入密钥。若要求保存密钥，请跳过。'
    : 'Supply the key from ' + tokenEnv + ' in memory. Skip versions requiring a stored key.'
}

function nanoclaw({ wire, base, model, contextWindow, maxOutputTokens, images, tokenEnv, lang }) {
  const zh = lang === 'zh'
  const lines = wire === 'messages'
    ? ['ANTHROPIC_BASE_URL=' + base, 'ANTHROPIC_MODEL=' + model]
    : [
      'OPENCODE_PROVIDER=openai', 'OPENCODE_BASE_URL=' + base, 'OPENCODE_MODEL=openai/' + model,
      'OPENCODE_MODEL_CONTEXT_LIMIT=' + contextWindow,
      ...(maxOutputTokens ? ['OPENCODE_MODEL_OUTPUT_LIMIT=' + maxOutputTokens] : []),
      'OPENCODE_MODEL_INPUT_MODALITIES=' + (images ? 'image' : 'text'),
    ]
  return {
    snippet: lines.join('\n'),
    instructions: [zh
      ? '适用于 nanocoai/nanoclaw v2：在宿主机凭证代理（OneCLI / Iron Vault）绑定 ' + tokenEnv + '，容器隔离网络下将 127.0.0.1 改为 host.docker.internal。'
      : 'For nanocoai/nanoclaw v2: bind ' + tokenEnv + ' in the host credential vault (OneCLI / Iron Vault). Replace 127.0.0.1 with host.docker.internal when containers are network-isolated.'],
  }
}

function qwenpaw(options) {
  const zh = options.lang === 'zh'
  return {
    snippet: manualProfile(options),
    instructions: [zh
      ? '在 QwenPaw Settings > Models > Add Provider 中填入上述地址与模型（并检查 Default models 中的 Decision model 槽位避免回落云端）；若不愿明文存盘，也可改用 ACP / Bridge MCP 交接。'
      : 'Enter these values in QwenPaw Settings > Models > Add Provider and check the Decision model slot under Default models so review and compaction stay local. Use ACP / Bridge MCP if you prefer not to store a key on disk.'],
  }
}

function workbuddy({ endpoint, model, tokenEnv, contextWindow, maxOutputTokens, images = false, lang }) {
  const zh = lang === 'zh'
  return {
    snippet: json({
      models: [{
        id: model, name: 'Smart Flash (' + model + ')', vendor: 'Custom', url: endpoint,
        apiKey: '${' + tokenEnv + '}', maxInputTokens: contextWindow,
        ...(maxOutputTokens && { maxOutputTokens }), supportsToolCall: true, supportsImages: images,
      }],
      availableModels: [model],
    }),
    instructions: [zh
      ? '合并到 ~/.workbuddy/models.json（url 需为完整 /v1/chat/completions），并确认当前桌面版正确展开 ${' + tokenEnv + '}。'
      : 'Merge into ~/.workbuddy/models.json with the full /v1/chat/completions URL, and verify your desktop build expands ${' + tokenEnv + '}.'],
  }
}

export function renderIdeOrFramework(options) {
  const { id, base, model, tokenEnv } = options
  switch (id) {
    case 'zed': return zed(options)
    case 'void':
    case 'warp': return { snippet: manualProfile(options) }
    // Both have a switch for it in the settings of the model, which is off for a name they do not know.
    case 'trae':
    case 'cherry-studio': return { snippet: manualProfile(options) +
      (options.images ? options.lang === 'zh' ? '\n图片输入 = 开启' : '\nImage input = on' : '') }
    case 'generic': return { snippet: renderSdkLaunch(options) }
    case 'ironclaw': return { snippet: renderAgentLaunch(options) }
    case 'openclaw':
      return { snippet: json({ models: { mode: 'merge', providers: { 'smart-flash': modelProvider(options) } } }) }
    case 'nanoclaw': return nanoclaw(options)
    case 'qwenpaw': return qwenpaw(options)
    case 'workbuddy': return workbuddy(options)
    case 'zeroclaw':
      return { snippet: [
        'default_model = "' + model + '"', '', '[model_providers.smart_flash]', 'base_url = "' + base + '"',
      ].join('\n'), instructions: [manualKey(options)] }
    case 'nanobot':
      return { snippet: json({
        providers: { custom: { apiBase: base, apiKey: '${' + tokenEnv + '}' } },
        modelPresets: { smart_flash: { provider: 'custom', model } },
        agents: { defaults: { modelPreset: 'smart_flash' } },
      }) }
    case 'picoclaw':
      return {
        snippet: json({ version: 3, model_list: [{ model_name: 'smart-flash', provider: 'openai', model, api_base: base }] }),
        instructions: [manualKey(options)],
      }
  }
}
