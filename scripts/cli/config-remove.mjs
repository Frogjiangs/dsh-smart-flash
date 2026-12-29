import { isDeepStrictEqual as same } from 'node:util'
import { consistent, mapping, parseToml, parseYaml, safeKey, settled, sorted, tomlKeys, tomlRows, valid } from './config-blocks.mjs'
import { maxBytes } from './config-patch.mjs'
import { parseOctofriend } from './octofriend-json.mjs'
import { CliError, formats, requireOption } from './usage.mjs'

const own = (value, key) => mapping(value) && Object.hasOwn(value, key)

// Everything init --write can add, for every wire and version. Each client is in exactly one of these groups.
const maps = {
  opencode: ['provider.smart_flash', 'providers.smart_flash'], 'codex-cli': ['model_providers.smart_flash'],
  hermes: ['providers.smart_flash'], pi: ['providers.smart-flash'], 'oh-my-pi': ['providers.smart-flash'],
  'kilo-code': ['provider.smart_flash'], 'mimo-code': ['provider.smart_flash'], 'command-code': ['provider.smart-flash'],
  crush: ['providers.smart-flash'], codewhale: ['providers.smart-flash'], 'grok-build': ['model.smart-flash'],
  'kimi-cli': ['providers.smart-flash', 'models.smart-flash'],
  'open-interpreter': ['model_providers.smart_flash'], cline: ['providers.openai-compatible'], deepagents: ['models.providers.smart_flash'], jcode: ['providers.smart-flash'],
  'gajae-code': ['providers.smart-flash'], 'docker-agent': ['providers.smart_flash'], nullclaw: ['models.providers.anthropic'],
}
const lists = {
  continue: ['models'], droid: ['customModels'], codebuddy: ['models'], nanocoder: ['nanocoder.providers', 'providers'],
  'qwen-code': ['modelProviders.openai', 'modelProviders.anthropic', 'modelProviders.gemini'],
  // The file itself is the list.
  'copilot-byok': [''],
  octofriend: ['models'],
}
// The whole file belongs to Smart Flash, but only while its content still says so.
const files = {
  goose: root => root.name === 'smart_flash' && local(root),
  'junie-cli': root => root.displayName === 'Smart Flash' && local(root),
  'mistral-vibe': ({ providers, models, ...rest }) => same(rest, {}) && [providers, models].every(list => Array.isArray(list) && list.length === 1) &&
    providers[0].name === 'smart-flash' && local(providers[0]) && models[0].provider === 'smart-flash',
  'mini-swe-agent': ({ model, ...rest }) => same(rest, {}) && mapping(model) && model.cost_tracking === 'ignore_errors' && local(model.model_kwargs),
}
export const removable = Object.freeze([...Object.keys(maps), ...Object.keys(lists), ...Object.keys(files)])

// The gateway only listens on loopback. Any other address means the user reused the name for something else.
function local(entry) {
  const models = Array.isArray(entry?.models) ? entry.models : []
  const urls = [entry, entry?.options, entry?.settings, ...models].filter(mapping)
    .flatMap(item => ['base_url', 'baseUrl', 'baseURL', 'apiBase', 'api_base', 'url'].map(key => item[key]))
    .filter(url => url !== undefined)
  return urls.length > 0 && urls.every(url => /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(url))
}

const named = (id, item) => mapping(item) && (id === 'copilot-byok' ? item.name === 'Smart Flash'
  : id === 'octofriend' ? item.nickname === 'Smart Flash'
    : item.id === 'custom:smart-flash' || [item.name, item.displayName].some(name =>
      name === 'Smart Flash' || (id === 'nanocoder' && typeof name === 'string' && name.toLowerCase() === 'smart flash')))

/** The next Smart Flash entry with the path of its container and its key or index there. */
function find(root, id, port) {
  for (const path of maps[id] ?? []) {
    const keys = path.split('.'), entry = keys.reduce((box, key) => own(box, key) ? box[key] : undefined, root), key = keys.pop()
    if (entry === undefined) continue
    // The Kimi model table names its provider instead of an address.
    consistent(path === 'models.smart-flash' ? entry?.provider === key : local(entry))
    // A key typed into our entry is the user's.
    consistent(id !== 'cline' || !own(entry.settings, 'apiKey'))
    // NullClaw shares the generic "anthropic" name: require an exact base_url-only loopback entry on our port.
    consistent(id !== 'nullclaw' || (mapping(entry) && Object.keys(entry).length === 1 &&
      entry.base_url === 'http://127.0.0.1:' + (port ?? 18432)))
    return { path: keys, key, label: path, entry }
  }
  for (const path of lists[id] ?? []) {
    const keys = path ? path.split('.') : [], list = keys.reduce((box, key) => own(box, key) ? box[key] : undefined, root)
    const key = Array.isArray(list) ? list.findIndex(item => named(id, item)) : -1
    if (key === -1) continue
    consistent(local(list[key]))
    // Octofriend needs the models array even when its last model is disconnected.
    const keepList = id === 'octofriend' && typeof root.yourName === 'string'
    return { path: keys, key, label: path + '[Smart Flash]', entry: list[key], keepList }
  }
}

/** A copy without the entry and without containers left empty. Without a key only the containers are dropped. */
function without(root, { path, key, keepList }) {
  const copy = structuredClone(root), chain = [copy]
  for (const part of path) if (own(chain.at(-1), part)) chain.push(chain.at(-1)[part])
  const box = chain.at(-1)
  if (key !== undefined) Array.isArray(box) ? box.splice(key, 1) : delete box[key]
  if (keepList) return copy
  for (let i = chain.length - 1; i && !Object.keys(chain[i] ?? {}).length; i--) delete chain[i - 1][path[i - 1]]
  return copy
}

// The same checks as the writer, plus the position of every member so that one can be cut out of the text.
function parseJson(source, id) {
  let root
  try { root = JSON.parse(source) } catch (e) {
    if (id === 'octofriend') return parseOctofriend(source)
    throw e
  }
  const nodes = new WeakMap()
  valid(id === 'copilot-byok' ? Array.isArray(root) : mapping(root))
  const tokens = source.matchAll(/"(?:[^"\\]|\\.)*"|[^\s,:\[\]{}"]+|[\[\]{}]/g)
  function visit(value, { 0: text, index: open }, depth) {
    valid(depth < 80 && (typeof value !== 'number' || Number.isFinite(value)))
    if (text !== '[' && text !== '{') return open + text.length
    const kids = new Map(), array = text === '['
    let token = tokens.next().value
    for (; token[0] !== (array ? ']' : '}'); token = tokens.next().value) {
      const key = array ? kids.size : JSON.parse(token[0])
      if (!array) { safeKey(key); valid(!kids.has(key)) }
      kids.set(key, { start: token.index, end: visit(value[key], array ? token : tokens.next().value, depth + 1) })
    }
    nodes.set(value, { open, close: token.index, kids })
    return token.index + 1
  }
  visit(root, tokens.next().value, 0)
  valid(tokens.next().done)
  return { root, nodes }
}

function cutJson(source, { root, nodes, json5 }, { path, key, keepList }) {
  const chain = [root], keys = [...path, key]
  for (const part of path) chain.push(chain.at(-1)[part])
  let i = path.length
  // A container that is now empty goes too, unless init found it empty. Its closing brace then starts a line.
  for (; i && !keepList; i--) {
    const { close, kids } = nodes.get(chain[i])
    if (kids.size > 1 || (mapping(chain[i]) && source.slice(kids.get(keys[i]).end, close).endsWith('\n'))) break
  }
  const { open, close, kids } = nodes.get(chain[i]), spans = [...kids.values()], at = [...kids.keys()].indexOf(keys[i])
  const { start, end } = spans[at]
  if (json5) {
    const prev = spans[at - 1], before = prev?.end ?? open + 1
    const comma = spans[at].comma
    if (at === spans.length - 1 && /^,?\s*$/.test(source.slice(before, start))) {
      const own = { start: before, end }
      return !at && comma !== undefined ? [own, { start: comma, end: comma + 1 }] : [own]
    }
    return comma === undefined ? [{ start, end }] : [{ start, end }, { start: comma, end: comma + 1 }]
  }
  if (at < spans.length - 1) return [{ start, end: spans[at + 1].start }]
  if (!at) return [{ start: open + 1, end: close }]
  // init puts its comma after the original line break, or right after the value if everything was on one line.
  const last = spans[at - 1].end, comma = source.indexOf(',', last)
  const inline = !source.slice(open, spans[0].start).includes('\n')
  return [{ start: comma, end: comma > last || inline ? close : end }]
}

/** Lines with content. Comments and blank lines outside the entry stay where they are. */
function contentLines(source) {
  let next = 0
  return source.split('\n').map(raw => {
    const start = next
    next += raw.length + 1
    return { start, end: Math.min(next, source.length), depth: raw.search(/\S/), body: raw.trim() }
  }).filter(({ body }) => body && !body.startsWith('#'))
}

// All tables of one client go together, with their subtables and any blank lines between them.
function cutToml(source, id, managed) {
  const cuts = []
  let header = [], wholeTable = false
  const ours = path => maps[id].some(name => name.split('.').every((key, i) => key === path[i]))
  for (const { start, end, body, comments } of tomlRows(source)) {
    const table = body.startsWith('[')
    const [keys] = tomlKeys(table ? body.slice(body.startsWith('[[') ? 2 : 1) : body)
    if (table) { header = keys; wholeTable = ours(header) }
    if (!wholeTable && (table || !ours([...header, ...keys]))) continue
    const last = cuts.at(-1)
    // The CLI removes a named table. Panel receipts cover values only, never the user's comments.
    const text = managed ? comments : ''
    if (last && ((!managed && wholeTable && last.header === header) || !source.slice(last.end, start).trim())) {
      Object.assign(last, { end, header, text: last.text + text })
    } else cuts.push({ start, end, header, text })
  }
  // Never retry the same document when our entry shares an inline table with siblings.
  consistent(cuts.length)
  return cuts
}

const keyOf = body => /^"?([\w.-]+)"?:/.exec(body)?.[1]
const isItem = ({ body }) => /^-(?: |$)/.test(body)

function cutYaml(source, { root }, { path: [group], key }) {
  const lines = contentLines(source), list = Array.isArray(root[group])
  const head = lines.findIndex(line => !line.depth && keyOf(line.body) === group)
  let stop = head + 1
  while (lines[stop] && (lines[stop].depth || (list && isItem(lines[stop])))) stop++
  const block = lines.slice(head + 1, stop), first = block.filter(line => line.depth === block[0].depth)
  const at = list ? key : first.findIndex(line => keyOf(line.body) === key)
  const last = at + 1 < first.length ? block[block.indexOf(first[at + 1]) - 1] : block.at(-1)
  const cut = { start: first[at].start, end: last.end }
  if (first.length > 1) return [cut]
  // init adds a bare header, or takes {} out of an existing one and leaves its space or comment behind.
  const { start, end } = lines[head], colon = source.indexOf(':', start) + 1, rest = source.slice(colon, end)
  if (/^\r?\n$/.test(rest) || (list && !rest.trim())) return [{ start, end }, cut]
  if (list) return [{ start, end: colon + rest.search(/\S/) }, cut]
  return [{ start: colon + 1, end: colon + 1, text: rest[1] === '#' ? '{} ' : '{}' }, cut]
}

const apply = (source, cuts) => cuts.toReversed().reduce((text, cut) =>
  text.slice(0, cut.start) + (cut.text ?? '') + text.slice(cut.end), source)

// init writes these three fields only into a config.yaml it creates itself.
const ownContinue = ({ models, ...rest }, source) => models.length === 1 && !source.includes('#') &&
  same(rest, { name: 'Smart Flash', version: '1.0.0', schema: 'v1' })

/**
 * Plan the removal without touching the disk. Bytes outside the entry never change, and any doubt is an error.
 * `record` gets the meaning of the entry, not its text: some clients write the whole file anew, which is no edit by the user.
 */
export function planRemoval(target, existingBytes, record) {
  const { id, port } = target
  requireOption(removable.includes(id), 'WRITE_UNSUPPORTED')
  const absent = { status: 'absent', nextBytes: existingBytes, changed: false, paths: [] }
  const whole = { status: 'would-delete-whole-file', nextBytes: undefined, changed: true, paths: [] }
  if (existingBytes === undefined) return absent
  try {
    valid(existingBytes.length <= maxBytes)
    const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(existingBytes)
    const bom = raw.startsWith('\uFEFF') ? '\uFEFF' : ''
    let source = raw.slice(bom.length)
    valid(!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\uFEFF]|\r(?!\n)/.test(source))
    const format = formats[id], hits = []
    const parse = text => format === 'json' ? parseJson(text, id) : format === 'toml' ? parseToml(text) : parseYaml(text)
    let document = parse(source), expected = document.root
    if (files[id]) {
      consistent(files[id](expected))
      record?.(id, sorted(expected))
      return whole
    }
    for (let hit; (hit = find(expected, id, port)); hits.push(hit)) expected = without(expected, hit)
    if (!hits.length) return absent
    for (const { label, entry } of hits) record?.(label, sorted(settled(id, entry)))
    if (id === 'continue' && ownContinue(document.root, source)) return whole
    if (id === 'cline' && same(expected, { version: 1, lastUsedProvider: 'openai-compatible', modes: {} })) return whole
    for (let hit; (hit = find(document.root, id, port)); document = parse(source)) {
      source = apply(source, format === 'json' ? cutJson(source, document, hit)
        : format === 'toml' ? cutToml(source, id, record) : cutYaml(source, document, hit))
    }
    // Read the result again. Apart from the entry it must hold exactly what the original held.
    valid(same(hits.reduce((root, { path, keepList }) => without(root, { path, keepList }), document.root), expected))
    return { status: 'removed', nextBytes: Buffer.from(bom + source), changed: true, paths: hits.map(hit => hit.label) }
  } catch (error) {
    if (error instanceof CliError) throw error
    throw new CliError('CONFIG_INVALID')
  }
}
