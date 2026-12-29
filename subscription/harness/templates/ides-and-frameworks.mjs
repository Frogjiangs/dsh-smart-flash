import { json, manualProfile, modelProvider } from './providers.mjs'
import { renderSdkLaunch } from './launchers.mjs'

function zed({ wire, model, contextWindow, base, tokenEnv, images = false, lang }) {
  const provider = {
    api_url: base,
    available_models: [{ name: model, max_tokens: contextWindow, capabilities: { tools: true, images } }],
  }
  const chat = wire === 'chat'
  const key = chat ? 'SMART_FLASH_API_KEY' : 'ANTHROPIC_API_KEY'
  return {
    snippet: json({ language_models: chat ? { openai_compatible: { smart_flash: provider } } : { anthropic: provider } }),
    instructions: [lang === 'zh' ? '仅在 Zed 子进程内从 ' + tokenEnv + ' 设置 ' + key + '。' :
      'Set ' + key + ' from ' + tokenEnv + ' only in the Zed child process.'],
  }
}

// Bridge lists Auggie CLI apart from the Augment extension. Keep the name that was asked for.
export function bridgeClient(id, requested) {
  return id === 'augment' && /^\s*(?:auggie|augment-cli)\s*$/i.test(requested) ? 'auggie' : id
}

export function renderLocalHandoff({ id, lang }) {
  const zh = lang === 'zh'
  if (id === 't3-code' || id === 'qoder') {
    const location = id === 't3-code' ? 'T3 Code > Settings > Providers > Add provider' : 'Qoder CLI > ACP'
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
    case 'openclaw':
      return { snippet: json({ models: { mode: 'merge', providers: { 'smart-flash': modelProvider(options) } } }) }
    case 'nanoclaw':
      return { snippet: [
        'OPENCODE_PROVIDER=openai', 'OPENCODE_BASE_URL=' + base, 'OPENCODE_MODEL=openai/' + model,
        ...(options.images ? ['OPENCODE_MODEL_INPUT_MODALITIES=image'] : []),
      ].join('\n'), instructions: [manualKey(options)] }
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
