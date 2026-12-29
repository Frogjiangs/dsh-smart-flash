import { isDeepStrictEqual as same } from 'node:util'
import { consistent, mapping, settled, valid } from './config-blocks.mjs'

const paths = {
  'qwen-code': ['modelProviders.openai', 'modelProviders.anthropic', 'modelProviders.gemini'],
  droid: ['customModels'],
  codebuddy: ['models'],
  nanocoder: ['nanocoder.providers', 'providers'],
  'copilot-byok': ['$root'],
  octofriend: ['models'],
}

const label = text => typeof text === 'string' && text.trim().length > 0

function matches(id, item, value) {
  consistent(mapping(item))
  if (id === 'nanocoder') {
    consistent(label(item.name) && Array.isArray(item.models) && item.models.every(label))
    return item.name.toLowerCase() === value.name.toLowerCase()
  }
  // VS Code lists its other providers here too. Some have no name.
  if (id === 'copilot-byok') return item.name === value.name
  if (id === 'octofriend') {
    consistent(label(item.nickname))
    return item.nickname === value.nickname
  }
  if (id === 'droid') {
    // Older entries can omit both id and displayName. The upstream model need not be unique.
    consistent(label(item.model) && (item.id === undefined || label(item.id)) &&
      (item.displayName === undefined || label(item.displayName)))
    return item.id === value.id || (item.displayName ?? item.model) === value.displayName
  }
  consistent(label(item.id) && (item.name === undefined || label(item.name)))
  return item.id === value.id || (item.name !== undefined && item.name === value.name)
}

function insert(offsets, parent, addition, depth, nl) {
  const offset = offsets.get(parent)
  valid(Number.isInteger(offset))
  const array = Array.isArray(parent)
  const comma = (array ? parent.length : Object.keys(parent).length) ? ',' : ''
  const body = JSON.stringify(addition, null, 2).slice(1, -1).replaceAll('\n', nl + '  '.repeat(depth))
  if (array) parent.push(...addition)
  else Object.assign(parent, addition)
  return { offset, text: comma + body }
}

function append(offsets, entries, id, value, depth, nl) {
  consistent(Array.isArray(entries))
  let found = false
  for (const item of entries) {
    if (!matches(id, item, value)) continue
    consistent(!found && same(settled(id, item), settled(id, value)))
    found = true
  }
  if (!found) return insert(offsets, entries, [value], depth, nl)
}

export function appendClientArray({ root, offsets }, id, ownedPath, value, nl) {
  valid(Object.hasOwn(paths, id) && paths[id].includes(ownedPath))
  valid(mapping(value) && label(value.id ?? value.name ?? value.nickname))
  if (ownedPath === '$root') return append(offsets, root, id, value, 0, nl)
  consistent(mapping(root))
  if (id === 'codebuddy' && Object.hasOwn(root, 'availableModels')) {
    const list = root.availableModels
    consistent(Array.isArray(list) && list.every(label) && (!list.length || list.includes(value.id)))
  }
  if (id === 'nanocoder') {
    // Creating a nested list would hide an active top-level list. Never switch paths silently.
    if (Object.hasOwn(root, 'nanocoder')) consistent(mapping(root.nanocoder))
    const legacy = Object.hasOwn(root, 'providers') && !Object.hasOwn(root.nanocoder ?? {}, 'providers')
    consistent(legacy === (ownedPath === 'providers'))
  }

  const [first, second] = ownedPath.split('.')
  if (second && !Object.hasOwn(root, first)) {
    return insert(offsets, root, { [first]: { [second]: [value] } }, 0, nl)
  }
  const parent = second ? root[first] : root
  const key = second ?? first
  consistent(mapping(parent))
  if (!Object.hasOwn(parent, key)) {
    return insert(offsets, parent, { [key]: [value] }, second ? 1 : 0, nl)
  }
  return append(offsets, parent[key], id, value, second ? 2 : 1, nl)
}
