import { isDeepStrictEqual as same } from 'node:util'
import { getHarness } from '../../subscription/harness/templates/catalog.mjs'
import { communityIntent, renderCommunityClient } from '../../subscription/harness/templates/community-plan.mjs'
import { settingsFor } from '../../subscription/harness/templates/providers.mjs'
import { communityTarget } from './community-targets.mjs'
import { appendClientArray } from './config-arrays.mjs'
import { parseOctofriend } from './octofriend-json.mjs'
import { consistent, mapping, parseToml, parseYaml, settled } from './config-blocks.mjs'
import { formats, requireOption } from './usage.mjs'

const own = (value, key) => mapping(value) && Object.hasOwn(value, key)
const field = (value, key) => own(value, key) ? value[key] : undefined
const pos = value => Number.isSafeInteger(value) && value > 0 ? value : undefined

// Render again from the fixed templates. An injected recipe can never supply a different value.
function trusted(id, { lang, wire, port, model, shell, tokenEnvVar, contextWindow, maxOutputTokens, images }) {
  const options = { lang, wire, port, model, shell, tokenEnvVar, contextWindow, maxOutputTokens, images }
  return renderCommunityClient(settingsFor(getHarness(id), options))
}

/** Paths for the write report. A whole new file has none. */
export function communityPaths(id, settings) {
  const { ownedPath, value } = trusted(id, settings)
  if (ownedPath === '$root') return ['[' + value.name + ']']
  return ownedPath === '$file' ? [] : ownedPath in value ? topTables(value) : [ownedPath]
}

// A subtable belongs to the entry of its parent.
const topTables = value => Object.keys(value).filter((path, _, all) => !all.some(other => path.startsWith(other + '.')))

export function communityNotes(id, settings) {
  const { lang, tokenEnvVar } = settings
  const { instructions = [] } = trusted(id, settings)
  // VS Code asks for the token itself.
  if (id === 'copilot-byok') return instructions
  return [
    lang === 'zh' ? '启动客户端前，先设置环境变量 ' + tokenEnvVar + '。' : 'Set ' + tokenEnvVar + ' before starting the client.', ...instructions,
  ]
}

// Vibe needs [[tables]], which the TOML subset cannot read. Its file is ours alone, so compare the text.
const wholeText = source => ({ root: { text: source.replaceAll('\r\n', '\n').trimEnd() } })
export const communityParser = id => id === 'mistral-vibe' ? wholeText : undefined

// Kilo and MiMo can hide a provider by name. An entry that stays invisible is not a successful write.
function visible(root) {
  const { enabled_providers: on, disabled_providers: off } = root
  return (on === undefined || (Array.isArray(on) && on.includes('smart_flash'))) &&
    (off === undefined || (Array.isArray(off) && !off.includes('smart_flash')))
}

function wholeFile(id, root, value, snippet, format, nl, fresh) {
  // The name of its provider in Cline is fixed. Compare only that entry, because Cline adds others to the file.
  if (id === 'cline' && !fresh) return consistent(same(settled(id, at(root, clineEntry)), settled(id, at(value, clineEntry))))
  const content = typeof value === 'string' ? { text: value } : value
  if (!fresh) return consistent(same(root, content))
  Object.assign(root, content)
  const text = typeof value === 'string' ? value : format === 'yaml' ? snippet : ''
  return { offset: 0, text: text ? text.replaceAll('\n', nl) + nl : '' }
}

/** Where Cline keeps the one service it calls "OpenAI Compatible". */
export const clineEntry = 'providers.openai-compatible'
const at = (root, path) => path.split('.').reduce(field, root)

function appendTables({ root, offset }, { value, snippet }, nl) {
  const entries = {}, tops = topTables(value)
  const place = (target, path, fields) => {
    const keys = path.split('.'), last = keys.pop()
    keys.reduce((box, key) => { consistent(!Object.hasOwn(box, key) || mapping(box[key])); return box[key] ??= {} }, target)[last] = fields
  }
  for (const [path, fields] of Object.entries(value)) place(entries, path, { ...fields })
  if (tops.some(path => at(root, path) !== undefined)) return consistent(tops.every(path => same(at(root, path), at(entries, path))))
  for (const path of tops) place(root, path, at(entries, path))
  return { offset, text: snippet.replaceAll('\n', nl) + nl }
}


/** Return one insertion, or undefined if the exact entry already exists. Everything else conflicts. */
export function communityEdit(document, id, settings, nl, fresh, insertProvider) {
  const recipe = trusted(id, settings), { ownedPath, value, snippet } = recipe
  const { operation, format } = communityIntent(id, recipe)
  if (id === 'cline' && !fresh && !at(document.root, clineEntry)) return insertProvider(document, clineEntry, at(value, clineEntry), nl)
  if (operation === 'create-file') return wholeFile(id, document.root, value, snippet, format, nl, fresh)
  if (operation === 'append-tables') return appendTables(document, recipe, nl)
  if (operation === 'append-item') return appendClientArray(document, id, ownedPath, value, nl)
  if (id === 'kilo-code' || id === 'mimo-code') consistent(visible(document.root))
  return insertProvider(document, ownedPath, value, nl)
}

function grokTarget({ p, root, env }) {
  // GROK_CONFIG and GROK_CONFIG_PATH are merged over config.toml.
  requireOption(!env.GROK_HOME && !env.GROK_CONFIG && !env.GROK_CONFIG_PATH, 'CONFIG_CONFLICT')
  return { directory: p.join(root, '.grok'), name: 'config.toml', display: '~/.grok/' }
}

/**
 * Pick the file to extend. `competing` files must not exist, `legacy` files must not exist while the
 * target is missing, and `guards` must not contain settings that would override the new entry.
 */
export function communityLocation(id, context, exists) {
  const { p } = context
  const target = id === 'grok-build' ? grokTarget(context) : communityTarget(id, context)
  const { directory, display, alternatives = [], competing = [], guardFiles = [] } = target
  const names = [target.name, ...alternatives]
  const name = names.find(file => exists(p.join(directory, file))) ?? target.name
  // Two existing files are merged by the client. Never choose between them.
  const others = names.filter(file => file !== name).map(file => p.join(directory, file))
  // Creating the first new file would hide or bypass settings in an old one. Once the new file exists,
  // Codewhale ignores the old file, while Kilo still merges it.
  const legacy = id === 'codewhale' ? guardFiles : id === 'kilo-code' ? competing : []
  return {
    directory, display, name, legacy, competing: [...competing.filter(file => !legacy.includes(file)), ...others],
    guards: id === 'codewhale' ? [] : id === 'kilo-code' ? [...guardFiles, ...legacy] : guardFiles,
  }
}

const unreadable = {
  'kilo-code': /"smart_flash"\s*:|(?:en|dis)abled_providers/, 'mimo-code': /"smart_flash"\s*:|(?:en|dis)abled_providers/,
  crush: /"smart-flash"\s*:/, droid: /"customModels"/,
}

/** True if another settings file of the same client overrides or hides the entry. A saved selection does not. */
export function overridesEntry(id, text) {
  if (id === 'mistral-vibe') return /(?:^|[\s,{])(?:name|alias)\s*=\s*["']smart-flash["']/.test(text)
  let root
  try { root = JSON.parse(text.replace(/^\uFEFF/, '')) }
  catch { return unreadable[id].test(text) }
  if (!mapping(root)) return false
  if (id === 'droid') return Object.hasOwn(root, 'customModels')
  if (id === 'crush') return own(root.providers, 'smart-flash')
  return own(root.provider, 'smart_flash') || own(root.providers, 'smart_flash') || !visible(root)
}

const contextKey = 'context_limit|max_context_length|maxContextLength|context|contextWindow|context_window|' +
  'max_context_size|contextWindowSize|maxContextLimit|maxInputTokens|max_input_tokens'

function sizes(bytes, keys) {
  const found = bytes.toString('utf8').matchAll(new RegExp('\\b(?:' + keys + ')"?\\s*[:=]\\s*([1-9]\\d{0,15})\\b', 'g'))
  return [...new Set([...found].map(match => Number(match[1])).filter(Number.isSafeInteger))]
}

/** doctor has no size options. Offer the sizes found in the file, each of which must still match exactly. */
export const contextWindows = bytes => sizes(bytes, contextKey)
export const outputLimits = bytes => sizes(bytes, 'output|default_max_tokens|maxOutputTokens|max_tokens')

function pair(contextWindow, maxOutputTokens) {
  const c = pos(contextWindow), o = pos(maxOutputTokens)
  return c === undefined && o === undefined ? [] : [{ ...(c && { contextWindow: c }), ...(o && { maxOutputTokens: o }) }]
}

/** Extract candidate sizes only from Smart Flash's own entry so unrelated models cannot blow up doctor. */
export function ownedSizes(id, { wire, model } = {}, bytes) {
  if (!bytes) return []
  if (id === 'mistral-vibe') return pair(sizes(bytes, 'max_context_length')[0])
  const text = bytes.toString('utf8').replace(/^\uFEFF/, '')
  let root
  try { root = id === 'octofriend' ? parseOctofriend(text).root
    : formats[id] === 'json' ? JSON.parse(text) : (formats[id] === 'yaml' ? parseYaml : parseToml)(text, id).root }
  catch { return [] }
  if (id === 'copilot-byok') {
    const model = Array.isArray(root) ? field(root.find(item => field(item, 'name') === 'Smart Flash'), 'models')?.[0] : undefined
    const input = pos(field(model, 'maxInputTokens')), output = pos(field(model, 'maxOutputTokens'))
    return pair(input && output && input + output, output)
  }
  if (!mapping(root)) return []
  switch (id) {
    case 'opencode': {
      const models = at(root, 'providers.smart_flash.models') ?? at(root, 'provider.smart_flash.models'), limit = field(field(models, model), 'limit')
      return pair(field(limit, 'context'), field(limit, 'output'))
    }
    case 'pi':
    case 'oh-my-pi': {
      const item = at(root, 'providers.smart-flash.models')?.[0]
      return pair(field(item, 'contextWindow'), field(item, 'maxTokens'))
    }
    case 'hermes': {
      const provider = at(root, 'providers.smart_flash')
      const output = wire === 'messages' ? Number(at(provider, 'extra_headers.x-smart-flash-max-output-tokens'))
        : field(field(provider, 'extra_body'), wire === 'responses' ? 'max_output_tokens' : 'max_tokens')
      return pair(field(field(field(provider, 'models'), model), 'context_length'), output)
    }
    case 'continue': {
      const list = field(root, 'models'), item = Array.isArray(list) ? list.find(m => field(m, 'name') === 'Smart Flash') : undefined
      const options = field(item, 'defaultCompletionOptions')
      return pair(field(options, 'contextLength'), field(options, 'maxTokens'))
    }
    case 'goose': {
      const list = field(root, 'models')
      const item = Array.isArray(list) ? list.find(m => mapping(m) && m.name === model) : undefined
      return pair(field(item, 'context_limit'))
    }
    case 'junie-cli': return pair(field(root, 'maxContextLength'))
    case 'kilo-code':
    case 'mimo-code': {
      const lim = field(field(field(field(field(root, 'provider'), 'smart_flash'), 'models'), model), 'limit')
      return pair(field(lim, 'context'), field(lim, 'output'))
    }
    case 'command-code':
      return pair(field(field(field(field(field(root, 'provider'), 'smart-flash'), 'models'), model), 'contextWindow'))
    case 'crush': {
      const list = field(field(field(root, 'providers'), 'smart-flash'), 'models')
      const item = Array.isArray(list) ? list.find(m => mapping(m) && m.id === model) : undefined
      return pair(field(item, 'context_window'), wire === 'messages' ? field(item, 'default_max_tokens') : undefined)
    }
    case 'cline': return pair(field(field(at(root, clineEntry), 'settings'), 'contextWindow'))
    case 'deepagents': {
      const entry = at(root, 'models.providers.smart_flash')
      return pair(field(field(entry, 'profile'), 'max_input_tokens'), field(field(entry, 'params'), 'max_tokens'))
    }
    case 'jcode': return pair(field(at(root, 'providers.smart-flash.models')?.[0], 'context_window'))
    case 'kimi-cli': {
      const item = at(root, 'models.smart-flash')
      return pair(field(item, 'max_context_size'), field(item, 'max_output_size'))
    }
    case 'grok-build': return pair(field(field(field(root, 'model'), 'smart-flash'), 'context_window'))
    case 'codewhale': return pair(field(field(field(root, 'providers'), 'smart-flash'), 'context_window'))
    case 'qwen-code': {
      const proto = { chat: 'openai', messages: 'anthropic', gemini: 'gemini' }[wire]
      const list = field(field(root, 'modelProviders'), proto)
      const item = Array.isArray(list) ? list.find(m => mapping(m) && (m.id === model || m.name === 'Smart Flash')) : undefined
      const config = field(item, 'generationConfig')
      return pair(field(config, 'contextWindowSize'), field(field(config, 'samplingParams'), 'max_tokens'))
    }
    case 'droid': {
      const list = field(root, 'customModels')
      const item = Array.isArray(list)
        ? list.find(m => mapping(m) && (m.id === 'custom:smart-flash' || (m.displayName ?? m.model) === 'Smart Flash'))
        : undefined
      return pair(field(item, 'maxContextLimit'), field(item, 'maxOutputTokens'))
    }
    case 'codebuddy': {
      const list = field(root, 'models')
      const item = Array.isArray(list) ? list.find(m => mapping(m) && (m.id === model || m.name === 'Smart Flash')) : undefined
      return pair(field(item, 'maxInputTokens'), field(item, 'maxOutputTokens'))
    }
    case 'nanocoder': {
      const list = field(field(root, 'nanocoder'), 'providers') ?? field(root, 'providers')
      const item = Array.isArray(list)
        ? list.find(m => mapping(m) && typeof m.name === 'string' && m.name.toLowerCase() === 'smart flash')
        : undefined
      return pair(field(item, 'contextWindow'))
    }
    case 'gajae-code': {
      const item = at(root, 'providers.smart-flash.models')?.[0]
      return pair(field(item, 'contextWindow'), field(item, 'maxTokens'))
    }
    case 'docker-agent':
      return pair(undefined, field(at(root, 'providers.smart_flash'), 'max_tokens'))
    case 'octofriend': {
      const list = field(root, 'models')
      const item = Array.isArray(list) ? list.find(m => mapping(m) && m.nickname === 'Smart Flash') : undefined
      return pair(field(item, 'context'))
    }
    case 'mini-swe-agent': {
      const kwargs = at(root, 'model.model_kwargs')
      return pair(at(root, 'model.context_window'), field(kwargs, 'max_output_tokens') ?? field(kwargs, 'max_tokens'))
    }
    default: return []
  }
}
