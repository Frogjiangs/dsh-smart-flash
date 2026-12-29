import { manualProfile } from './providers.mjs'

/** The rows of one model, which starts a list item. The preview and the writer print the same. */
export function continueRows(value) {
  return Object.entries(value).flatMap(([key, v]) => {
    if (Array.isArray(v)) return ['  ' + key + ':', ...v.map(name => '    - ' + name)]
    if (typeof v === 'object') return ['  ' + key + ':', ...Object.entries(v).map(([name, n]) => '    ' + name + ': ' + n)]
    return [(key === 'name' ? '- ' : '  ') + key + ': ' + (key === 'model' || key === 'apiBase' ? JSON.stringify(v) : v)]
  })
}

function continueCli({ wire, model, base, tokenEnv, knownWindow, maxOutputTokens, images }) {
  const apiBase = wire === 'messages' ? base + '/v1' : base
  const value = {
    name: 'Smart Flash', provider: wire === 'chat' ? 'openai' : 'anthropic', model, apiBase,
    apiKey: '${{ secrets.' + tokenEnv + ' }}', ...(wire === 'chat' && { useResponsesApi: false }),
    // A list without tool_use would switch the tools off.
    ...(images && { capabilities: ['tool_use', 'image_input'] }),
    ...((knownWindow || maxOutputTokens) && { defaultCompletionOptions: {
      ...(knownWindow && { contextLength: knownWindow }), ...(maxOutputTokens && { maxTokens: maxOutputTokens }),
    } }),
  }
  const snippet = [
    'name: Smart Flash', 'version: 1.0.0', 'schema: v1', 'models:',
    ...continueRows(value).map(row => '  ' + row),
  ].join('\n')
  return { snippet, ownedPath: 'models[Smart Flash]', value }
}

function avante({ wire, base, model, tokenEnv }) {
  const parent = wire === 'chat' ? 'openai' : 'claude'
  return [
    'require("avante").setup({', '  provider = "smart_flash",', '  providers = {', '    smart_flash = {',
    '      __inherited_from = "' + parent + '",', '      endpoint = "' + base + '",',
    '      model = "' + model + '",', '      api_key_name = "' + tokenEnv + '",', '    },', '  },', '})',
  ].join('\n')
}

function codeCompanion({ wire, base, model, tokenEnv }) {
  const parent = wire === 'chat' ? 'openai_compatible' : 'anthropic'
  return [
    'local adapters = require("codecompanion.adapters")',
    'require("codecompanion").setup({', '  adapters = { http = {', '    smart_flash = function()',
    '      return adapters.extend("' + parent + '", {',
    '        env = { url = "' + base + '", api_key = "' + tokenEnv + '" },',
    ...(wire === 'messages' ? ['        url = "' + base + '/v1/messages",'] : []),
    '        schema = { model = { default = "' + model + '" } },',
    '      })', '    end,', '  } },', '})',
  ].join('\n')
}

function gptel({ wire, endpoint, model, origin, tokenEnv, images }) {
  const entry = images ? '(' + model + ' :capabilities (media tool-use)\n             :mime-types ("image/jpeg" "image/png" "image/gif" "image/webp"))' : '"' + model + '"'
  const name = wire === 'chat' ? 'openai' : 'anthropic'
  return [
    '(gptel-make-' + name + ' "SmartFlash"', '  :host "' + origin.slice('http://'.length) + '"',
    '  :protocol "http"', '  :endpoint "' + endpoint.slice(origin.length) + '"',
    '  :key (lambda () (getenv "' + tokenEnv + '"))', '  :stream t', '  :models \'(' + entry + '))',
  ].join('\n')
}

function zooCode(options) {
  const { lang, images } = options, zh = lang === 'zh'
  const imageLine = zh ? 'Image Support = ' + (images ? '开启' : '关闭') : 'Image Support = ' + (images ? 'on' : 'off')
  return {
    snippet: manualProfile(options) + '\n' + imageLine,
    instructions: [zh
      ? '在 VS Code / Cursor 的 Zoo Code 侧边栏 Settings > Providers 粘贴令牌（由 VS Code SecretStorage 加密保存），切勿使用明文自动导入 JSON（roo-cline.autoImportSettingsPath）。'
      : 'Paste the token in the Zoo Code sidebar under Settings > Providers so VS Code saves it in SecretStorage. Never place a token in auto-import JSON (roo-cline.autoImportSettingsPath).'],
  }
}

export function renderExtension(options) {
  switch (options.id) {
    case 'roo-code':
    case 'jetbrains-ai': return { snippet: manualProfile(options) }
    case 'zoo-code': return zooCode(options)
    case 'continue': return continueCli(options)
    case 'avante-nvim': return { snippet: avante(options) }
    case 'codecompanion-nvim': return { snippet: codeCompanion(options) }
    case 'gptel': return { snippet: gptel(options) }
  }
}
